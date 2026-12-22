import { ForbiddenException, HttpException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserRole, UserStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthService } from './auth.service';
import { EmailService } from './email.service';
import { GoogleTokenVerifier } from './google-token.verifier';

describe('AuthService', () => {
  let service: AuthService;
  let prisma: {
    emailOtp: { count: jest.Mock; create: jest.Mock; findFirst: jest.Mock; update: jest.Mock };
    user: { findUnique: jest.Mock; create: jest.Mock; update: jest.Mock };
    refreshToken: { create: jest.Mock; findUnique: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
  };
  let emailService: { sendOtpEmail: jest.Mock };
  let googleVerifier: { verify: jest.Mock };
  let jwtService: { signAsync: jest.Mock };

  beforeEach(() => {
    prisma = {
      emailOtp: {
        count: jest.fn(),
        create: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      refreshToken: {
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    emailService = { sendOtpEmail: jest.fn().mockResolvedValue(undefined) };
    googleVerifier = { verify: jest.fn() };
    jwtService = { signAsync: jest.fn().mockResolvedValue('signed-jwt-access') };

    const config = {
      get: (key: string) => {
        const map: Record<string, string> = {
          JWT_ACCESS_SECRET: 'test-access-secret',
          JWT_REFRESH_SECRET: 'test-refresh-secret',
          JWT_ACCESS_TTL_SECONDS: '900',
          JWT_REFRESH_TTL_DAYS: '30',
        };
        return map[key];
      },
    } as unknown as ConfigService;

    service = new AuthService(
      prisma as unknown as PrismaService,
      jwtService as unknown as JwtService,
      config,
      emailService as unknown as EmailService,
      googleVerifier as unknown as GoogleTokenVerifier,
    );
  });

  it('enforces 3 OTP requests per 10 minutes per email or device', async () => {
    prisma.emailOtp.count.mockResolvedValueOnce(3).mockResolvedValueOnce(0);

    await expect(
      service.requestEmailOtp({ email: 'yusuf@fud.edu.ng', deviceId: 'dev-1' }),
    ).rejects.toThrow(HttpException);
    expect(emailService.sendOtpEmail).not.toHaveBeenCalled();
  });

  it('creates OTP and sends email when under rate limit', async () => {
    prisma.emailOtp.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    prisma.emailOtp.create.mockResolvedValueOnce({ id: BigInt(1) });

    const res = await service.requestEmailOtp({ email: 'Yusuf@FUD.edu.ng', deviceId: 'dev-1' });
    expect(res.expiresInSeconds).toBe(600);
    expect(emailService.sendOtpEmail).toHaveBeenCalledWith(
      'yusuf@fud.edu.ng',
      expect.stringMatching(/^\d{6}$/),
      10,
    );
  });

  it('signs in verified Google student and issues JWT + refresh token', async () => {
    googleVerifier.verify.mockResolvedValueOnce({
      sub: 'google-sub-1',
      email: 'yusuf@fud.edu.ng',
      fullName: 'Yusuf Musa',
    });
    prisma.user.findUnique.mockResolvedValueOnce(null);
    prisma.user.create.mockResolvedValueOnce({
      id: 'usr_1',
      email: 'yusuf@fud.edu.ng',
      fullName: 'Yusuf Musa',
      phone: null,
      role: UserRole.STUDENT,
      status: UserStatus.ACTIVE,
    });
    prisma.refreshToken.create.mockResolvedValueOnce({ id: 'rt_1' });

    const result = await service.signInWithGoogle({ idToken: 'valid-google-id-token-string' });
    expect(result.accessToken).toBe('signed-jwt-access');
    expect(result.refreshToken.length).toBeGreaterThan(20);
    expect(result.user.role).toBe(UserRole.STUDENT);
  });

  it('blocks suspended user immediately on Google sign-in', async () => {
    googleVerifier.verify.mockResolvedValueOnce({
      sub: 'google-sub-biker',
      email: 'biker@fud.edu.ng',
      fullName: 'Musa Danladi',
    });
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'usr_2',
      email: 'biker@fud.edu.ng',
      role: UserRole.BIKER,
      status: UserStatus.SUSPENDED,
    });

    await expect(
      service.signInWithGoogle({ idToken: 'valid-google-id-token-string' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('revokes entire token family on refresh token reuse', async () => {
    prisma.refreshToken.findUnique.mockResolvedValueOnce({
      id: 'rt_old',
      familyId: 'fam_1',
      revokedAt: new Date(Date.now() - 10_000),
      expiresAt: new Date(Date.now() + 60_000),
      user: { id: 'usr_1', status: UserStatus.ACTIVE },
    });

    await expect(
      service.refreshTokens({ refreshToken: 'replayed-refresh-token-value' }),
    ).rejects.toThrow(UnauthorizedException);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { familyId: 'fam_1', revokedAt: null } }),
    );
  });
});
