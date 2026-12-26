import {
  BadRequestException,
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
  CheckAccountDto,
  GoogleAuthDto,
  LogoutDto,
  PinLoginDto,
  RefreshTokenDto,
  RequestEmailOtpDto,
  SelfSignupRole,
  SetPinDto,
  VerifyEmailOtpDto,
} from './dto/auth.dto';
import { EmailService } from './email.service';
import { GoogleTokenVerifier } from './google-token.verifier';

const OTP_WINDOW_MINUTES = 10;
const OTP_MAX_REQUESTS_PER_WINDOW = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const OTP_MAX_VERIFY_ATTEMPTS = 5;
const PIN_MAX_FAILED_ATTEMPTS = 5;
const PIN_LOCK_MINUTES = 15;
/** Staff consoles (Security / Super Admin) keep a short 2-hour sliding refresh window. */
const STAFF_REFRESH_TTL_HOURS = 2;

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
    hasPin: boolean;
    bikerVerificationStatus: VerificationStatus | null;
    studentVerificationStatus: VerificationStatus | null;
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

  async requestEmailOtp(
    dto: RequestEmailOtpDto,
  ): Promise<{ message: string; expiresInSeconds: number; resendAfterSeconds: number }> {
    const email = dto.email.trim().toLowerCase();
    const deviceId = dto.deviceId.trim();

    // Invite-only gate security login: NO self-signup allowed
    if (dto.intendedRole === 'GATE_SECURITY') {
      const existing = await this.prisma.user.findUnique({
        where: { email },
        select: { id: true, role: true, status: true },
      });
      if (
        !existing ||
        (existing.role !== UserRole.GATE_SECURITY &&
          existing.role !== UserRole.SECURITY &&
          existing.role !== UserRole.SUPER_ADMIN)
      ) {
        throw new ForbiddenException(
          'This email is not authorized for Gate Security. Ask FUD Security Division or Admin to add your email.',
        );
      }
      if (existing.status !== UserStatus.ACTIVE) {
        throw new ForbiddenException('Your Gate Security account is not active.');
      }
    }

    const windowStart = new Date(Date.now() - OTP_WINDOW_MINUTES * 60 * 1000);

    // Enforce 1-minute resend cooldown per email address
    const latestForEmail = await this.prisma.emailOtp.findFirst({
      where: { email },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (latestForEmail) {
      const elapsedSeconds = Math.floor((Date.now() - latestForEmail.createdAt.getTime()) / 1000);
      const remainingSeconds = OTP_RESEND_COOLDOWN_SECONDS - elapsedSeconds;
      if (remainingSeconds > 0) {
        throw new HttpException(
          `Please wait ${remainingSeconds}s before requesting another OTP.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    // Enforce rate limit: max 5 OTP requests per 10 min per email AND per device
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
      resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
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

    if (dto.intendedRole === 'GATE_SECURITY') {
      const existing = await this.prisma.user.findUnique({ where: { email } });
      if (
        !existing ||
        (existing.role !== UserRole.GATE_SECURITY &&
          existing.role !== UserRole.SECURITY &&
          existing.role !== UserRole.SUPER_ADMIN)
      ) {
        throw new ForbiddenException(
          'This email is not authorized for Gate Security. Contact FUD Security Division.',
        );
      }
      this.assertUserAllowed(existing);
      return this.issueSessionTokens(existing, dto.deviceId);
    }

    const user = await this.findOrCreateUser({
      email,
      intendedRole: dto.intendedRole === 'BIKER' ? 'BIKER' : 'STUDENT',
    });

    return this.issueSessionTokens(user, dto.deviceId);
  }

  async signInWithGoogle(dto: GoogleAuthDto): Promise<AuthTokenResponse> {
    const verified = await this.googleTokenVerifier.verify(dto.idToken);
    const user = await this.findOrCreateUser({
      email: verified.email,
      googleSub: verified.sub,
      fullName: verified.fullName,
      intendedRole: dto.intendedRole === 'BIKER' ? 'BIKER' : 'STUDENT',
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

  async checkAccount(dto: CheckAccountDto): Promise<{
    exists: boolean;
    hasPin: boolean;
  }> {
    const email = dto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, status: true, pinHash: true },
    });

    if (!user) {
      return { exists: false, hasPin: false };
    }

    this.assertUserAllowed(user);
    return {
      exists: true,
      hasPin: Boolean(user.pinHash),
    };
  }

  async loginWithPin(dto: PinLoginDto): Promise<AuthTokenResponse> {
    const email = dto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email } });

    if (!user || !user.pinHash) {
      throw new UnauthorizedException(
        'No Login PIN is configured for this account. Sign in with Email OTP first and set a PIN.',
      );
    }

    this.assertUserAllowed(user);

    const now = new Date();
    if (user.pinLockedUntil && user.pinLockedUntil > now) {
      const waitMins = Math.max(
        1,
        Math.ceil((user.pinLockedUntil.getTime() - now.getTime()) / 60_000),
      );
      throw new HttpException(
        `Too many incorrect PIN attempts. Try again in ${waitMins} min or use Email OTP.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const valid = this.verifyPinHash(dto.pin, user.pinHash);
    if (!valid) {
      const nextAttempts = user.pinFailedAttempts + 1;
      const lockedUntil =
        nextAttempts >= PIN_MAX_FAILED_ATTEMPTS
          ? new Date(now.getTime() + PIN_LOCK_MINUTES * 60 * 1000)
          : null;
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          pinFailedAttempts: lockedUntil ? 0 : nextAttempts,
          pinLockedUntil: lockedUntil,
        },
      });
      throw new UnauthorizedException('Incorrect Login PIN.');
    }

    if (user.pinFailedAttempts > 0 || user.pinLockedUntil) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { pinFailedAttempts: 0, pinLockedUntil: null },
      });
    }

    return this.issueSessionTokens(user, dto.deviceId);
  }

  async setUserPin(userId: string, dto: SetPinDto): Promise<{ hasPin: true }> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('Account not found');

    if (user.pinHash && dto.currentPin !== undefined) {
      if (!this.verifyPinHash(dto.currentPin, user.pinHash)) {
        throw new BadRequestException('Current PIN is incorrect');
      }
    }

    const pinHash = this.createPinHash(dto.pin);
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        pinHash,
        pinFailedAttempts: 0,
        pinLockedUntil: null,
      },
    });

    return { hasPin: true };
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
    // 90-day sliding refresh window so users stay logged in across device power-off & restarts
    const refreshTtlDays = Number(this.configService.get<string>('JWT_REFRESH_TTL_DAYS') ?? 90);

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
    const isStaff = user.role === UserRole.SECURITY || user.role === UserRole.SUPER_ADMIN;
    const refreshTtlMs = isStaff
      ? STAFF_REFRESH_TTL_HOURS * 60 * 60 * 1000
      : refreshTtlDays * 24 * 60 * 60 * 1000;
    const expiresAt = new Date(Date.now() + refreshTtlMs);

    const [, bikerProfile, studentProfile] = await Promise.all([
      this.prisma.refreshToken.create({
        data: {
          userId: user.id,
          tokenHash,
          familyId,
          deviceId: deviceId ?? null,
          expiresAt,
        },
      }),
      this.prisma.bikerProfile?.findUnique
        ? this.prisma.bikerProfile.findUnique({
            where: { userId: user.id },
            select: { verificationStatus: true },
          })
        : Promise.resolve(null),
      this.prisma.studentProfile?.findUnique
        ? this.prisma.studentProfile.findUnique({
            where: { userId: user.id },
            select: { verificationStatus: true },
          })
        : Promise.resolve(null),
    ]);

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
        hasPin: Boolean(user.pinHash),
        bikerVerificationStatus: bikerProfile?.verificationStatus ?? null,
        studentVerificationStatus: studentProfile?.verificationStatus ?? null,
      },
    };
  }

  private createPinHash(pin: string): string {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(pin, salt, 32).toString('hex');
    return `${salt}:${derived}`;
  }

  private verifyPinHash(pin: string, storedHash: string): boolean {
    const parts = storedHash.split(':');
    if (parts.length !== 2) return false;
    const [salt, expectedHex] = parts;
    const actualHex = crypto.scryptSync(pin, salt, 32).toString('hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const actualBuf = Buffer.from(actualHex, 'hex');
    return expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  private hashSecret(value: string): string {
    const pepper = this.configService.get<string>('JWT_REFRESH_SECRET') ?? 'fud-bike-dev-pepper';
    return crypto.createHmac('sha256', pepper).update(value).digest('hex');
  }
}
