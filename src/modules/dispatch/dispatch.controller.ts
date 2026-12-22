import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { DispatchGateway } from './dispatch.gateway';
import { BatchMotionSamplesDto, GoOnlineDto } from './dto/telemetry.dto';
import { MotionTelemetryService } from './motion-telemetry.service';

@Controller()
export class DispatchController {
  constructor(
    private readonly motionTelemetry: MotionTelemetryService,
    private readonly dispatchGateway: DispatchGateway,
  ) {}

  @Roles(UserRole.BIKER)
  @Post('biker/online')
  @HttpCode(HttpStatus.OK)
  goOnline(@CurrentUser() user: AuthenticatedUser, @Body() dto: GoOnlineDto) {
    return this.motionTelemetry.goBikerOnline(user, dto);
  }

  @Roles(UserRole.BIKER)
  @Post('biker/offline')
  @HttpCode(HttpStatus.OK)
  goOffline(@CurrentUser() user: AuthenticatedUser) {
    return this.motionTelemetry.goBikerOffline(user.id);
  }

  @Roles(UserRole.BIKER, UserRole.STUDENT)
  @Post('telemetry/motion')
  @HttpCode(HttpStatus.OK)
  async recordMotionBatch(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: BatchMotionSamplesDto,
  ) {
    const result = await this.motionTelemetry.recordSamples(user, dto.samples);
    if (result.activeTripBroadcast) {
      this.dispatchGateway.emitToUser(result.activeTripBroadcast.studentId, 'trip:biker_location', {
        tripId: result.activeTripBroadcast.tripId,
        lat: result.activeTripBroadcast.lat,
        lng: result.activeTripBroadcast.lng,
        headingDeg: result.activeTripBroadcast.headingDeg,
        speedMps: result.activeTripBroadcast.speedMps,
        accuracyMeters: result.activeTripBroadcast.accuracyMeters,
        motionState: result.activeTripBroadcast.motionState,
        etaMinutes: result.activeTripBroadcast.etaMinutes,
      });
    }
    return {
      recordedCount: result.recordedCount,
      totalDistanceDeltaMeters: result.totalDistanceDeltaMeters,
      latestMotionState: result.latestMotionState,
    };
  }

  @Public()
  @Get('campus/nearby-bikes')
  getNearbyBikes(@Query('lat') lat?: string, @Query('lng') lng?: string) {
    const parsedLat = lat ? Number(lat) : 11.7104;
    const parsedLng = lng ? Number(lng) : 9.3826;
    return this.motionTelemetry.getNearbyAnonymizedBikes(parsedLat, parsedLng);
  }

  @Roles(UserRole.BIKER, UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('biker/demand-heatmap')
  getDemandHeatmap() {
    return this.motionTelemetry.getCampusDemandHeatmap();
  }
}
