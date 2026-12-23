import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import { PaymentMethod, TripStatus, UserRole } from '@prisma/client';
import { Request } from 'express';
import { AuthenticatedUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AdminAnalyticsService } from './admin-analytics.service';

@Controller('admin')
export class AdminAnalyticsController {
  constructor(private readonly analytics: AdminAnalyticsService) {}

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('overview')
  getOverview() {
    return this.analytics.getOverview();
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
