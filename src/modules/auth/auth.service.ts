import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { User, UserRole, UserStatus, VerificationStatus } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import {
  GoogleAuthDto,
  LogoutDto,
  RefreshTokenDto,
  RequestEmailOtpDto,
  SelfSignupRole,
  VerifyEmailOtpDto,
} from './dto/auth.dto';
import { EmailService } from './email.service';
import { GoogleTokenVerifier } from './google-token.verifier';

const OTP_WINDOW_MINUTES = 10;
const OTP_MAX_REQUESTS_PER_WINDOW = 3;
const OTP_MAX_VERIFY_ATTEMPTS = 5;

export interface AuthTokenResponse {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  user: {
    id: string;
    email: string;
    fullName: string | null;
    phone: string | null;
    role: UserRole;
    status: UserStatus;
  };
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly emailService: EmailService,
    private readonly googleTokenVerifier: GoogleTokenVerifier,
  ) {}

  async requestEmailOtp(dto: RequestEmailOtpDto): Promise<{ message: string; expiresInSeconds: number }> {
    const email = dto.email.trim().toLowerCase();
    const deviceId = dto.deviceId.trim();
    const windowStart = new Date(Date.now() - OTP_WINDOW_MINUTES * 60 * 1000);

    // Enforce rate limit: max 3 OTP requests per 10 min per email AND per device
    const [emailCount, deviceCount] = await Promise.all([
      this.prisma.emailOtp.count({
        where: { email, createdAt: { gte: windowStart } },
      }),
      this.prisma.emailOtp.count({
        where: { deviceId, createdAt: { gte: windowStart } },
      }),
    ]);

    if (emailCount >= OTP_MAX_REQUESTS_PER_WINDOW || deviceCount >= OTP_MAX_REQUESTS_PER_WINDOW) {
      throw new HttpException(
        'Too many OTP requests. Please wait 10 minutes before requesting another code.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const code = crypto.randomInt(100_000, 1_000_000).toString();
    const codeHash = this.hashSecret(code);
    const expiresAt = new Date(Date.now() + OTP_WINDOW_MINUTES * 60 * 1000);

    await this.prisma.emailOtp.create({
      data: {
        email,
        codeHash,
        deviceId,
        expiresAt,
      },
    });

    await this.emailService.sendOtpEmail(email, code, OTP_WINDOW_MINUTES);

    return {
      message: 'Verification code sent to your email address.',
      expiresInSeconds: OTP_WINDOW_MINUTES * 60,
    };
  }

  async verifyEmailOtp(dto: VerifyEmailOtpDto): Promise<AuthTokenResponse> {
    const email = dto.email.trim().toLowerCase();
    const now = new Date();

    const latestOtp = await this.prisma.emailOtp.findFirst({
      where: {
        email,
        consumedAt: null,
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!latestOtp) {
      throw new UnauthorizedException('Invalid or expired OTP code');
    }

    if (latestOtp.attempts >= OTP_MAX_VERIFY_ATTEMPTS) {
      throw new UnauthorizedException('OTP locked due to too many failed attempts');
    }

    const expectedHash = this.hashSecret(dto.code);
    const matches =
      latestOtp.codeHash.length === expectedHash.length &&
      crypto.timingSafeEqual(Buffer.from(latestOtp.codeHash), Buffer.from(expectedHash));

    if (!matches) {
      await this.prisma.emailOtp.update({
        where: { id: latestOtp.id },
        data: { attempts: { increment: 1 } },
      });
      throw new UnauthorizedException('Invalid or expired OTP code');
    }

    await this.prisma.emailOtp.update({
      where: { id: latestOtp.id },
      data: { consumedAt: now },
    });

    const user = await this.findOrCreateUser({
      email,
      intendedRole: dto.intendedRole,
    });

    return this.issueSessionTokens(user, dto.deviceId);
  }

  async signInWithGoogle(dto: GoogleAuthDto): Promise<AuthTokenResponse> {
    const verified = await this.googleTokenVerifier.verify(dto.idToken);
    const user = await this.findOrCreateUser({
      email: verified.email,
      googleSub: verified.sub,
      fullName: verified.fullName,
      intendedRole: dto.intendedRole,
    });

    return this.issueSessionTokens(user, dto.deviceId);
  }

  async refreshTokens(dto: RefreshTokenDto): Promise<AuthTokenResponse> {
    const tokenHash = this.hashSecret(dto.refreshToken);
    const existing = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!existing) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Reuse detection: if an already-revoked refresh token is presented, revoke the whole family
    if (existing.revokedAt) {
      await this.prisma.refreshToken.updateMany({
        where: { familyId: existing.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      throw new UnauthorizedException('Refresh token reuse detected. Please sign in again.');
    }

    if (existing.expiresAt <= new Date()) {
      throw new UnauthorizedException('Refresh token expired');
    }

    this.assertUserAllowed(existing.user);

    // Atomic conditional rotation prevents concurrent refresh races from double-issuing tokens
    const revoked = await this.prisma.refreshToken.updateMany({
      where: { id: existing.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    if (revoked.count === 0) {
      await this.prisma.refreshToken.updateMany({
        where: { familyId: existing.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      throw new UnauthorizedException('Refresh token reuse detected. Please sign in again.');
    }

    return this.issueSessionTokens(
      existing.user,
      dto.deviceId ?? existing.deviceId ?? undefined,
      existing.familyId,
    );
  }

  async logout(dto: LogoutDto): Promise<{ success: true }> {
    const tokenHash = this.hashSecret(dto.refreshToken);
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { success: true };
  }

  private async findOrCreateUser(params: {
    email: string;
    googleSub?: string;
    fullName?: string | null;
    intendedRole?: SelfSignupRole;
  }): Promise<User> {
    let user = await this.prisma.user.findUnique({ where: { email: params.email } });

    if (user) {
      this.assertUserAllowed(user);
      if (params.googleSub && !user.googleSub) {
        user = await this.prisma.user.update({
          where: { id: user.id },
          data: {
            googleSub: params.googleSub,
            fullName: user.fullName ?? params.fullName ?? null,
          },
        });
      }
      return user;
    }

    // Self-registration is strictly limited to STUDENT or BIKER
    const role: UserRole = params.intendedRole === 'BIKER' ? UserRole.BIKER : UserRole.STUDENT;
    const status: UserStatus = role === UserRole.BIKER ? UserStatus.PENDING : UserStatus.ACTIVE;

    return this.prisma.user.create({
      data: {
        email: params.email,
        googleSub: params.googleSub ?? null,
        fullName: params.fullName ?? null,
        role,
        status,
        studentProfile:
          role === UserRole.STUDENT
            ? { create: { verificationStatus: VerificationStatus.UNSUBMITTED } }
            : undefined,
        bikerProfile:
          role === UserRole.BIKER
            ? { create: { verificationStatus: VerificationStatus.UNSUBMITTED } }
            : undefined,
      },
    });
  }

  private assertUserAllowed(user: Pick<User, 'status'>): void {
    if (user.status === UserStatus.SUSPENDED) {
      throw new ForbiddenException('Account is suspended by FUD Security');
    }
    if (user.status === UserStatus.REJECTED) {
      throw new ForbiddenException('Account verification was rejected');
    }
  }

  private async issueSessionTokens(
    user: User,
    deviceId?: string,
    existingFamilyId?: string,
  ): Promise<AuthTokenResponse> {
    const accessTtlSeconds = Number(this.configService.get<string>('JWT_ACCESS_TTL_SECONDS') ?? 900);
    const refreshTtlDays = Number(this.configService.get<string>('JWT_REFRESH_TTL_DAYS') ?? 30);

    const accessToken = await this.jwtService.signAsync(
      {
        sub: user.id,
        email: user.email,
        role: user.role,
      },
      {
        secret: this.configService.get<string>('JWT_ACCESS_SECRET'),
        expiresIn: accessTtlSeconds,
      },
    );

    const rawRefreshToken = crypto.randomBytes(48).toString('base64url');
    const tokenHash = this.hashSecret(rawRefreshToken);
    const familyId = existingFamilyId ?? crypto.randomUUID();
    const expiresAt = new Date(Date.now() + refreshTtlDays * 24 * 60 * 60 * 1000);

    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash,
        familyId,
        deviceId: deviceId ?? null,
        expiresAt,
      },
    });

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      expiresInSeconds: accessTtlSeconds,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        phone: user.phone,
        role: user.role,
        status: user.status,
      },
    };
  }

  private hashSecret(value: string): string {
    const pepper = this.configService.get<string>('JWT_REFRESH_SECRET') ?? 'fud-bike-dev-pepper';
    return crypto.createHmac('sha256', pepper).update(value).digest('hex');
  }
}
