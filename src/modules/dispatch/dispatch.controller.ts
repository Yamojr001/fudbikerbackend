import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query } from '@nestjs/common';
import { UserRole, VehicleType } from '@prisma/client';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { DispatchGateway } from './dispatch.gateway';
import { BatchMotionSamplesDto, BikerAvailabilityReason, GoOfflineDto, GoOnlineDto } from './dto/telemetry.dto';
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
  async goOnline(@CurrentUser() user: AuthenticatedUser, @Body() dto: GoOnlineDto) {
    const res = await this.motionTelemetry.goBikerOnline(user, dto);
    this.dispatchGateway.notifyChanged(['live-map', 'overview']);
    this.dispatchGateway.server?.to(`role:${UserRole.STUDENT}`).emit('bikes:changed', {
      at: new Date().toISOString(),
    });
    return res;
  }

  @Roles(UserRole.BIKER)
  @Post('biker/offline')
  @HttpCode(HttpStatus.OK)
  goOffline(@CurrentUser() user: AuthenticatedUser, @Body() dto?: GoOfflineDto) {
    const res = this.motionTelemetry.goBikerOffline(
      user.id,
      dto?.reason ?? BikerAvailabilityReason.OFFLINE,
      dto?.note,
    );
    this.dispatchGateway.notifyChanged(['live-map', 'overview']);
    this.dispatchGateway.server?.to(`role:${UserRole.STUDENT}`).emit('bikes:changed', {
      at: new Date().toISOString(),
    });
    return res;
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
  getNearbyBikes(
    @Query('lat') lat?: string,
    @Query('lng') lng?: string,
    @Query('vehicleType') vehicleType?: string,
  ) {
    const parsedLat = lat ? Number(lat) : 11.707;
    const parsedLng = lng ? Number(lng) : 9.367;
    const parsedVehicle =
      vehicleType === VehicleType.MOTORCYCLE || vehicleType === VehicleType.TRICYCLE
        ? (vehicleType as VehicleType)
        : undefined;
    return this.motionTelemetry.getNearbyAnonymizedBikes(parsedLat, parsedLng, parsedVehicle);
  }

  @Roles(UserRole.STUDENT, UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('campus/candidate-bikers')
  getCandidateBikers(
    @Query('lat') lat?: string,
    @Query('lng') lng?: string,
    @Query('limit') limit?: string,
    @Query('vehicleType') vehicleType?: string,
  ) {
    const parsedLat = lat ? Number(lat) : 11.707;
    const parsedLng = lng ? Number(lng) : 9.367;
    const parsedLimit = limit ? Number.parseInt(limit, 10) : 5;
    const parsedVehicle =
      vehicleType === VehicleType.MOTORCYCLE || vehicleType === VehicleType.TRICYCLE
        ? (vehicleType as VehicleType)
        : undefined;
    return this.motionTelemetry.getCandidateBikersForStudent(
      parsedLat,
      parsedLng,
      Number.isFinite(parsedLimit) ? parsedLimit : 5,
      parsedVehicle,
    );
  }

  @Roles(UserRole.BIKER, UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('biker/demand-heatmap')
  getDemandHeatmap() {
    return this.motionTelemetry.getCampusDemandHeatmap();
  }
}
