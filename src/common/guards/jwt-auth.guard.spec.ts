import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { UserRole, UserStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtAuthGuard } from './jwt-auth.guard';

describe('JwtAuthGuard', () => {
  it('immediately blocks a suspended biker even when JWT is still valid', async () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector;
    const jwtService = {
      verifyAsync: jest.fn().mockResolvedValue({
        sub: 'biker_1',
        email: 'sadiq@fud.edu.ng',
        role: UserRole.BIKER,
      }),
    } as unknown as JwtService;
    const configService = { get: jest.fn().mockReturnValue('secret') } as unknown as ConfigService;
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'biker_1',
          email: 'sadiq@fud.edu.ng',
          fullName: 'Sadiq Abubakar',
          phone: '08012345678',
          role: UserRole.BIKER,
          status: UserStatus.SUSPENDED,
          bikerProfile: { verificationStatus: 'VERIFIED' },
          studentProfile: null,
        }),
      },
    } as unknown as PrismaService;

    const guard = new JwtAuthGuard(reflector, jwtService, configService, prisma);
    const ctx = {
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({
        getRequest: () => ({ headers: { authorization: 'Bearer valid-jwt' } }),
      }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });
});
