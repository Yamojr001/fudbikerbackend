import { ForbiddenException, HttpException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserRole, UserStatus, VerificationStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthService } from './auth.service';
import { EmailService } from './email.service';
import { GoogleTokenVerifier } from './google-token.verifier';

describe('AuthService', () => {
  let service: AuthService;
  let prisma: {
    emailOtp: { count: jest.Mock; create: jest.Mock; findFirst: jest.Mock; update: jest.Mock };
    user: { findUnique: jest.Mock; create: jest.Mock; update: jest.Mock };
    bikerProfile: { findUnique: jest.Mock };
    studentProfile: { findUnique: jest.Mock };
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
      bikerProfile: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      studentProfile: {
        findUnique: jest.fn().mockResolvedValue(null),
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

  it('enforces 5 OTP requests per 10 minutes per email or device', async () => {
    prisma.emailOtp.findFirst.mockResolvedValueOnce(null);
    prisma.emailOtp.count.mockResolvedValueOnce(5).mockResolvedValueOnce(0);

    await expect(
      service.requestEmailOtp({ email: 'yusuf@fud.edu.ng', deviceId: 'dev-1' }),
    ).rejects.toThrow(HttpException);
    expect(emailService.sendOtpEmail).not.toHaveBeenCalled();
  });

  it('blocks OTP resend within 60 seconds and allows resend after 1 minute', async () => {
    // 25 seconds ago -> must wait
    prisma.emailOtp.findFirst.mockResolvedValueOnce({
      createdAt: new Date(Date.now() - 25_000),
    });

    await expect(
      service.requestEmailOtp({ email: 'yusuf@fud.edu.ng', deviceId: 'dev-1' }),
    ).rejects.toThrow(/Please wait \d+s before requesting another OTP/);
    expect(emailService.sendOtpEmail).not.toHaveBeenCalled();

    // 65 seconds ago -> allowed
    prisma.emailOtp.findFirst.mockResolvedValueOnce({
      createdAt: new Date(Date.now() - 65_000),
    });
    prisma.emailOtp.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    prisma.emailOtp.create.mockResolvedValueOnce({ id: BigInt(2) });

    const res = await service.requestEmailOtp({ email: 'yusuf@fud.edu.ng', deviceId: 'dev-1' });
    expect(res.resendAfterSeconds).toBe(60);
    expect(emailService.sendOtpEmail).toHaveBeenCalledTimes(1);
  });

  it('creates OTP and sends email when under rate limit', async () => {
    prisma.emailOtp.findFirst.mockResolvedValueOnce(null);
    prisma.emailOtp.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    prisma.emailOtp.create.mockResolvedValueOnce({ id: BigInt(1) });

    const res = await service.requestEmailOtp({ email: 'Yusuf@FUD.edu.ng', deviceId: 'dev-1' });
    expect(res.expiresInSeconds).toBe(600);
    expect(res.resendAfterSeconds).toBe(60);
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

  it('issues a 2-hour refresh token for staff and a long-lived one for mobile users', async () => {
    prisma.refreshToken.create.mockResolvedValue({ id: 'rt' });
    const baseUser = {
      id: 'u1',
      email: 'x@fud.edu.ng',
      fullName: null,
      phone: null,
      status: UserStatus.ACTIVE,
      pinHash: null,
      googleSub: 's-existing',
    };

    prisma.user.findUnique.mockResolvedValueOnce({ ...baseUser, role: UserRole.SECURITY });
    googleVerifier.verify.mockResolvedValueOnce({ sub: 's1', email: 'x@fud.edu.ng', fullName: 'X' });
    await service.signInWithGoogle({ idToken: 'valid-google-id-token-string' });
    const staffExpiry = prisma.refreshToken.create.mock.calls[0][0].data.expiresAt as Date;
    expect(staffExpiry.getTime() - Date.now()).toBeLessThanOrEqual(2 * 60 * 60 * 1000);
    expect(staffExpiry.getTime() - Date.now()).toBeGreaterThan(2 * 60 * 60 * 1000 - 60_000);

    prisma.user.findUnique.mockResolvedValueOnce({ ...baseUser, role: UserRole.STUDENT });
    googleVerifier.verify.mockResolvedValueOnce({ sub: 's2', email: 'x@fud.edu.ng', fullName: 'X' });
    await service.signInWithGoogle({ idToken: 'valid-google-id-token-string' });
    const studentExpiry = prisma.refreshToken.create.mock.calls[1][0].data.expiresAt as Date;
    expect(studentExpiry.getTime() - Date.now()).toBeGreaterThan(24 * 60 * 60 * 1000);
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

  it('sets a salted Login PIN and logs in a verified biker with bikerVerificationStatus intact', async () => {
    let savedPinHash = '';
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'b_1',
      email: 'jymungogo@gmail.com',
      pinHash: null,
      status: UserStatus.ACTIVE,
      role: UserRole.BIKER,
    });
    prisma.user.update.mockImplementationOnce(async ({ data }: { data: { pinHash: string } }) => {
      savedPinHash = data.pinHash;
      return { id: 'b_1', pinHash: savedPinHash };
    });

    const setRes = await service.setUserPin('b_1', { pin: '2468' });
    expect(setRes.hasPin).toBe(true);
    expect(savedPinHash).toContain(':');

    // Account check reports existing account with PIN
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'b_1',
      status: UserStatus.ACTIVE,
      pinHash: savedPinHash,
    });
    const check = await service.checkAccount({ email: 'jymungogo@gmail.com' });
    expect(check).toEqual({ exists: true, hasPin: true });

    // PIN login returns bikerVerificationStatus: VERIFIED so biker never sees onboarding again
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'b_1',
      email: 'jymungogo@gmail.com',
      fullName: 'Jamila Yusuf Musa',
      phone: '09018710083',
      role: UserRole.BIKER,
      status: UserStatus.ACTIVE,
      pinHash: savedPinHash,
      pinFailedAttempts: 0,
      pinLockedUntil: null,
    });
    prisma.bikerProfile.findUnique.mockResolvedValueOnce({
      verificationStatus: VerificationStatus.VERIFIED,
    });
    prisma.refreshToken.create.mockResolvedValueOnce({ id: 'rt_pin' });

    const loginRes = await service.loginWithPin({
      email: 'jymungogo@gmail.com',
      pin: '2468',
      deviceId: 'dev-1',
    });
    expect(loginRes.user.hasPin).toBe(true);
    expect(loginRes.user.bikerVerificationStatus).toBe(VerificationStatus.VERIFIED);

    // Wrong PIN is rejected
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'b_1',
      email: 'jymungogo@gmail.com',
      role: UserRole.BIKER,
      status: UserStatus.ACTIVE,
      pinHash: savedPinHash,
      pinFailedAttempts: 0,
      pinLockedUntil: null,
    });
    prisma.user.update.mockResolvedValueOnce({});
    await expect(
      service.loginWithPin({ email: 'jymungogo@gmail.com', pin: '9999' }),
    ).rejects.toThrow(UnauthorizedException);
  });
});
