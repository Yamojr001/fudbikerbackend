import { Body, Controller, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { PaymentMethod, TripStatus, UserRole, UserStatus } from '@prisma/client';
import {
  IsEmail,
  IsEnum,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Request } from 'express';
import { AuthenticatedUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AdminAnalyticsService } from './admin-analytics.service';

class InviteGateOfficerDto {
  @IsEmail()
  @MaxLength(191)
  email: string;

  @IsOptional()
  @IsIn([UserRole.GATE_SECURITY, UserRole.SECURITY])
  role?: 'GATE_SECURITY' | 'SECURITY';

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  fullName?: string;

  @IsOptional()
  @IsString()
  @MinLength(10)
  @MaxLength(32)
  phone?: string;
}

class UpdateAdminEmailDto {
  @IsEmail()
  @MaxLength(191)
  newEmail: string;
}

class UpdateUserStatusDto {
  @IsEnum(UserStatus)
  status: UserStatus;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}

class CreditUserWalletDto {
  @IsNumber()
  @Min(10)
  @Max(100000)
  amountNaira: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

@Controller('admin')
export class AdminAnalyticsController {
  constructor(private readonly analytics: AdminAnalyticsService) {}

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('overview')
  getOverview() {
    return this.analytics.getOverview();
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('usage-analytics')
  getUsageAnalytics() {
    return this.analytics.getUsageAnalytics();
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('users')
  listUsers(
    @Query('role') role?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    const validRole =
      role && Object.values(UserRole).includes(role as UserRole)
        ? (role as UserRole)
        : undefined;
    const validStatus =
      status && Object.values(UserStatus).includes(status as UserStatus)
        ? (status as UserStatus)
        : undefined;
    return this.analytics.listUsers({ role: validRole, status: validStatus, search });
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('users/gate-security')
  inviteGateSecurityOfficer(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: InviteGateOfficerDto,
  ) {
    return this.analytics.inviteGateSecurityOfficer(actor, dto);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('users/security-staff')
  inviteSecurityStaff(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: InviteGateOfficerDto,
  ) {
    return this.analytics.inviteGateSecurityOfficer(actor, dto);
  }

  @Roles(UserRole.SUPER_ADMIN, UserRole.SECURITY)
  @Patch('account/email')
  updateOwnAdminEmail(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: UpdateAdminEmailDto,
  ) {
    return this.analytics.updateOwnAdminEmail(actor, dto.newEmail);
  }

  @Roles(UserRole.SUPER_ADMIN, UserRole.SECURITY)
  @Patch('users/:userId/status')
  updateUserStatus(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('userId') userId: string,
    @Body() dto: UpdateUserStatusDto,
  ) {
    return this.analytics.updateUserStatus(actor, userId, dto.status, dto.reason);
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Post('users/:userId/wallet-credit')
  creditUserWallet(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('userId') userId: string,
    @Body() dto: CreditUserWalletDto,
  ) {
    return this.analytics.creditUserWallet(actor, userId, dto);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('trips/summary')
  getTripsSummary() {
    return this.analytics.getAggregatedTripsSummary();
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('trips')
  listTrips(
    @Query('status') status?: string,
    @Query('paymentMethod') paymentMethod?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
  ) {
    const validStatus =
      status && Object.values(TripStatus).includes(status as TripStatus)
        ? (status as TripStatus)
        : undefined;
    const validPayment =
      paymentMethod && Object.values(PaymentMethod).includes(paymentMethod as PaymentMethod)
        ? (paymentMethod as PaymentMethod)
        : undefined;
    const parsedLimit = limit ? Number.parseInt(limit, 10) : undefined;

    return this.analytics.listTrips({
      status: validStatus,
      paymentMethod: validPayment,
      search,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('trips/:tripId')
  inspectAnyTrip(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('tripId') tripId: string,
    @Query('reason') reason: string | undefined,
    @Req() req: Request,
  ) {
    return this.analytics.inspectAnyTrip(actor, tripId, reason, req.ip);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('live-map')
  getLiveMap() {
    return this.analytics.getLiveMapSnapshot();
  }
}
