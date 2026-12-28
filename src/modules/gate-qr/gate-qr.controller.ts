import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { GateDirection, QrTagStatus, UserRole } from '@prisma/client';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import {
  AssignQrTagDto,
  GenerateQrTagsDto,
  RecordGateLogDto,
  RevokeQrTagDto,
  ScanQrTagDto,
  UpdateGateOfficerProfileDto,
} from './dto/gate-qr.dto';
import { GateQrService } from './gate-qr.service';

@Controller()
export class GateQrController {
  constructor(private readonly gateQrService: GateQrService) {}

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('admin/qr-tags/generate')
  generateBatch(@CurrentUser() user: AuthenticatedUser, @Body() dto: GenerateQrTagsDto) {
    return this.gateQrService.generateBatch(user, dto.count, dto.batchName);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN, UserRole.GATE_SECURITY)
  @Get('admin/qr-tags')
  listTags(
    @Query('status') status?: QrTagStatus,
    @Query('q') q?: string,
    @Query('batchCode') batchCode?: string,
  ) {
    return this.gateQrService.listTags({ status, query: q, batchCode });
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN, UserRole.GATE_SECURITY)
  @Get('admin/bikers/search')
  searchBikers(@Query('q') q?: string) {
    return this.gateQrService.searchBikers(q);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN, UserRole.GATE_SECURITY)
  @Post('admin/qr-tags/:tagId/assign')
  @HttpCode(HttpStatus.OK)
  assignTag(
    @CurrentUser() user: AuthenticatedUser,
    @Param('tagId') tagId: string,
    @Body() dto: AssignQrTagDto,
  ) {
    return this.gateQrService.assignTag(user, tagId, dto);
  }

  @Roles(UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('admin/qr-tags/:tagId/revoke')
  @HttpCode(HttpStatus.OK)
  revokeTag(
    @CurrentUser() user: AuthenticatedUser,
    @Param('tagId') tagId: string,
    @Body() dto: RevokeQrTagDto,
  ) {
    return this.gateQrService.revokeTag(user, tagId, dto);
  }

  @Roles(UserRole.GATE_SECURITY, UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('gate/scan')
  @HttpCode(HttpStatus.OK)
  scanQrTag(@Body() dto: ScanQrTagDto) {
    return this.gateQrService.scanQrTag(dto.codeOrToken);
  }

  @Roles(UserRole.GATE_SECURITY, UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Post('gate/logs')
  recordGateLog(@CurrentUser() user: AuthenticatedUser, @Body() dto: RecordGateLogDto) {
    return this.gateQrService.recordGateLog(user, dto);
  }

  @Roles(UserRole.GATE_SECURITY, UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Get('gate/logs')
  listGateLogs(@Query('direction') direction?: GateDirection, @Query('limit') limit?: string) {
    const parsedLimit = limit ? Number.parseInt(limit, 10) : 80;
    return this.gateQrService.listGateLogs({
      direction,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : 80,
    });
  }

  @Roles(UserRole.GATE_SECURITY, UserRole.SECURITY, UserRole.SUPER_ADMIN)
  @Patch('gate/profile')
  updateOfficerProfile(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateGateOfficerProfileDto,
  ) {
    return this.gateQrService.updateGateOfficerProfile(user, dto);
  }
}
