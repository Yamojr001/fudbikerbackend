import { Controller, Get } from '@nestjs/common';
import { UserRole } from '@prisma/client';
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
  @Get('live-map')
  getLiveMap() {
    return this.analytics.getLiveMapSnapshot();
  }
}
