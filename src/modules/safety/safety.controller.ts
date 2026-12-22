import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IncidentSeverity, IncidentStatus, UserRole } from '@prisma/client';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import {
  InspectIncidentTripDto,
  TriggerSosDto,
  UpdateIncidentStatusDto,
} from './dto/safety.dto';
import { SafetyService } from './safety.service';

@Controller()
export class SafetyController {
  constructor(private readonly safetyService: SafetyService) {}

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('trips/:tripId/sos')
  @HttpCode(HttpStatus.CREATED)
  triggerSos(
    @CurrentUser() user: AuthenticatedUser,
    @Param('tripId') tripId: string,
    @Body() dto: TriggerSosDto,
    @Ip() ip: string,
  ) {
    return this.safetyService.triggerSos(user, tripId, dto, IncidentSeverity.SOS, ip);
  }

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('trips/:tripId/report')
  @HttpCode(HttpStatus.CREATED)
  fileSafetyReport(
    @CurrentUser() user: AuthenticatedUser,
    @Param('tripId') tripId: string,
    @Body() dto: TriggerSosDto,
    @Ip() ip: string,
  ) {
    return this.safetyService.triggerSos(user, tripId, dto, IncidentSeverity.SAFETY_REPORT, ip);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('admin/incidents')
  listIncidents(@Query('status') status?: IncidentStatus) {
    return this.safetyService.listIncidents(status);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('admin/incidents/:incidentId/inspect-trip')
  @HttpCode(HttpStatus.OK)
  inspectIncidentTrip(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('incidentId') incidentId: string,
    @Body() dto: InspectIncidentTripDto,
    @Ip() ip: string,
  ) {
    return this.safetyService.inspectIncidentTrip(actor, incidentId, dto, ip);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Patch('admin/incidents/:incidentId/status')
  updateIncidentStatus(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('incidentId') incidentId: string,
    @Body() dto: UpdateIncidentStatusDto,
    @Ip() ip: string,
  ) {
    return this.safetyService.updateIncidentStatus(actor, incidentId, dto, ip);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('admin/audit-logs')
  listAuditLogs(@Query('limit') limit?: string) {
    return this.safetyService.listAuditLogs(limit ? Number(limit) : 100);
  }
}
