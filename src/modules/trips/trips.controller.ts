import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import {
  CancelTripDto,
  CreateTripDto,
  RateTripDto,
  RemindBikerDto,
  VerifyPinDto,
} from './dto/trips.dto';
import { TripsService } from './trips.service';

@Controller('trips')
export class TripsController {
  constructor(private readonly tripsService: TripsService) {}

  @Roles(UserRole.STUDENT)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  createTrip(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateTripDto) {
    return this.tripsService.createTrip(user, dto);
  }

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Get('active')
  getActiveTrip(@CurrentUser() user: AuthenticatedUser) {
    return this.tripsService.getActiveTrip(user);
  }

  @Roles(UserRole.BIKER)
  @Get('pending-offer')
  getPendingOffer(@CurrentUser() user: AuthenticatedUser) {
    return this.tripsService.getPendingOfferForBiker(user.id);
  }

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Get('history')
  getHistory(@CurrentUser() user: AuthenticatedUser) {
    return this.tripsService.getHistory(user);
  }

  @Public()
  @Get('share/:shareToken')
  getSharedTrip(@Param('shareToken') shareToken: string) {
    return this.tripsService.getSharedLiveTrip(shareToken);
  }

  @Roles(UserRole.BIKER)
  @Post(':tripId/accept')
  @HttpCode(HttpStatus.OK)
  acceptTrip(@CurrentUser() user: AuthenticatedUser, @Param('tripId') tripId: string) {
    return this.tripsService.acceptTrip(user, tripId);
  }

  @Roles(UserRole.BIKER)
  @Post(':tripId/decline')
  @HttpCode(HttpStatus.OK)
  declineTrip(@CurrentUser() user: AuthenticatedUser, @Param('tripId') tripId: string) {
    return this.tripsService.declineTrip(user, tripId);
  }

  @Roles(UserRole.BIKER)
  @Post(':tripId/arrived')
  @HttpCode(HttpStatus.OK)
  markArrived(@CurrentUser() user: AuthenticatedUser, @Param('tripId') tripId: string) {
    return this.tripsService.markArrived(user, tripId);
  }

  @Roles(UserRole.BIKER)
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @Post(':tripId/verify-pin')
  @HttpCode(HttpStatus.OK)
  verifyPin(
    @CurrentUser() user: AuthenticatedUser,
    @Param('tripId') tripId: string,
    @Body() dto: VerifyPinDto,
  ) {
    return this.tripsService.verifyPinAndStart(user, tripId, dto.pinCode);
  }

  @Roles(UserRole.BIKER)
  @Post(':tripId/complete')
  @HttpCode(HttpStatus.OK)
  completeTrip(@CurrentUser() user: AuthenticatedUser, @Param('tripId') tripId: string) {
    return this.tripsService.completeTrip(user, tripId);
  }

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Post(':tripId/cancel')
  @HttpCode(HttpStatus.OK)
  cancelTrip(
    @CurrentUser() user: AuthenticatedUser,
    @Param('tripId') tripId: string,
    @Body() dto: CancelTripDto,
  ) {
    return this.tripsService.cancelTrip(user, tripId, dto);
  }

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Post(':tripId/rate')
  @HttpCode(HttpStatus.OK)
  rateTrip(
    @CurrentUser() user: AuthenticatedUser,
    @Param('tripId') tripId: string,
    @Body() dto: RateTripDto,
  ) {
    return this.tripsService.rateTrip(user, tripId, dto);
  }

  @Roles(UserRole.STUDENT)
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @Post(':tripId/remind-biker')
  @HttpCode(HttpStatus.OK)
  remindBiker(
    @CurrentUser() user: AuthenticatedUser,
    @Param('tripId') tripId: string,
    @Body() dto: RemindBikerDto,
  ) {
    return this.tripsService.remindBiker(user, tripId, dto);
  }
}
