import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { UserRole, UserStatus, VerificationStatus } from '@prisma/client';

export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string | null;
  phone: string | null;
  role: UserRole;
  status: UserStatus;
  hasPin?: boolean;
  bikerVerificationStatus?: VerificationStatus | null;
  studentVerificationStatus?: VerificationStatus | null;
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedUser => {
    const req = ctx.switchToHttp().getRequest<{ user: AuthenticatedUser }>();
    return req.user;
  },
);
