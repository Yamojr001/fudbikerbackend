import {
  Body,
  Controller,
  Delete,
  Get,
  Ip,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { UserRole, VehicleType } from '@prisma/client';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import {
  BulkUpsertFaresDto,
  CreateCampusPlaceDto,
  CreateCampusZoneDto,
  UpdateCampusPlaceDto,
  UpdateCampusZoneDto,
} from './dto/places.dto';
import { DispatchGateway } from '../dispatch/dispatch.gateway';
import { PlacesService } from './places.service';

@Controller()
export class PlacesController {
  constructor(
    private readonly placesService: PlacesService,
    private readonly dispatchGateway: DispatchGateway,
  ) {}

  /** Tells every connected mobile app to re-fetch zones, places and fares immediately. */
  private async notifyCatalogChanged<T>(
    change: 'zone' | 'place' | 'fare',
    action: 'created' | 'updated' | 'deleted',
    work: Promise<T>,
  ): Promise<T> {
    const result = await work;
    this.dispatchGateway.broadcastCatalogUpdated(change, action);
    this.dispatchGateway.notifyChanged(['places', 'live-map']);
    return result;
  }

  // --- Mobile & Public Campus Catalog ---
  @Public()
  @Get('campus/zones')
  listActiveZones() {
    return this.placesService.listZones(false);
  }

  @Public()
  @Get('campus/places')
  listActivePlaces(@Query('q') q?: string, @Query('quickOnly') quickOnly?: string) {
    return this.placesService.listPlaces({
      q,
      quickOnly: quickOnly === 'true',
      includeInactive: false,
    });
  }

  @Public()
  @Get('campus/places/nearest')
  findNearestPlace(@Query('lat') lat: string, @Query('lng') lng: string) {
    return this.placesService.findNearestCampusPlace(Number(lat), Number(lng));
  }

  @Public()
  @Get('campus/fares/quote')
  getFareQuote(
    @Query('originZoneId') originZoneId?: string,
    @Query('destinationZoneId') destinationZoneId?: string,
    @Query('originPlaceId') originPlaceId?: string,
    @Query('destinationPlaceId') destinationPlaceId?: string,
    @Query('vehicleType') vehicleType?: string,
  ) {
    const parsedVehicle =
      vehicleType === VehicleType.MOTORCYCLE || vehicleType === VehicleType.TRICYCLE
        ? (vehicleType as VehicleType)
        : VehicleType.MOTORCYCLE;
    return this.placesService.getFareQuote({
      originZoneId,
      destinationZoneId,
      originPlaceId,
      destinationPlaceId,
      vehicleType: parsedVehicle,
    });
  }

  // --- Super Admin Campus Map & Zone Fare Management ---
  @Roles(UserRole.SUPER_ADMIN, UserRole.SECURITY)
  @Get('admin/zones')
  listAdminZones() {
    return this.placesService.listZones(true);
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Post('admin/zones')
  createZone(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: CreateCampusZoneDto,
    @Ip() ip: string,
  ) {
    return this.notifyCatalogChanged('zone', 'created', this.placesService.createZone(actor.id, dto, ip));
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Patch('admin/zones/:zoneId')
  updateZone(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('zoneId') zoneId: string,
    @Body() dto: UpdateCampusZoneDto,
    @Ip() ip: string,
  ) {
    return this.notifyCatalogChanged('zone', 'updated', this.placesService.updateZone(actor.id, zoneId, dto, ip));
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Delete('admin/zones/:zoneId')
  deleteZone(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('zoneId') zoneId: string,
    @Ip() ip: string,
  ) {
    return this.notifyCatalogChanged('zone', 'deleted', this.placesService.deleteZone(actor.id, zoneId, ip));
  }

  @Roles(UserRole.SUPER_ADMIN, UserRole.SECURITY)
  @Get('admin/places')
  listAdminPlaces(@Query('q') q?: string) {
    return this.placesService.listPlaces({ q, includeInactive: true });
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Post('admin/places')
  createPlace(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: CreateCampusPlaceDto,
    @Ip() ip: string,
  ) {
    return this.notifyCatalogChanged('place', 'created', this.placesService.createPlace(actor.id, dto, ip));
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Patch('admin/places/:placeId')
  updatePlace(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('placeId') placeId: string,
    @Body() dto: UpdateCampusPlaceDto,
    @Ip() ip: string,
  ) {
    return this.notifyCatalogChanged('place', 'updated', this.placesService.updatePlace(actor.id, placeId, dto, ip));
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Delete('admin/places/:placeId')
  disablePlace(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('placeId') placeId: string,
    @Ip() ip: string,
  ) {
    return this.notifyCatalogChanged('place', 'deleted', this.placesService.disablePlace(actor.id, placeId, ip));
  }

  @Roles(UserRole.SUPER_ADMIN, UserRole.SECURITY)
  @Get('admin/fares')
  listFareMatrix() {
    return this.placesService.listFareMatrix();
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Put('admin/fares')
  bulkUpsertFares(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: BulkUpsertFaresDto,
    @Ip() ip: string,
  ) {
    return this.notifyCatalogChanged('fare', 'updated', this.placesService.bulkUpsertFares(actor.id, dto, ip));
  }
}
