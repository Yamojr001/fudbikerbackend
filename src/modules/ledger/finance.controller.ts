import { Controller, Get, Header, Ip, Post } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { SettlementService } from './settlement.service';

@Controller('admin/finance')
export class FinanceController {
  constructor(private readonly settlementService: SettlementService) {}

  @Roles(UserRole.SUPER_ADMIN, UserRole.SECURITY)
  @Get('settlement')
  getFinanceOverview() {
    return this.settlementService.getFinanceOverview();
  }

  @Roles(UserRole.SUPER_ADMIN, UserRole.SECURITY)
  @Get('export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="fud-bike-settlements.csv"')
  exportCsv() {
    return this.settlementService.exportSettlementCsv();
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Post('settle-now')
  settleNow(@CurrentUser() actor: AuthenticatedUser, @Ip() ip: string) {
    return this.settlementService.runDailySettlement(actor.id, ip);
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Post('reconcile')
  reconcileNow(@CurrentUser() actor: AuthenticatedUser, @Ip() ip: string) {
    return this.settlementService.runNightlyReconciliation(actor.id, ip);
  }
}
