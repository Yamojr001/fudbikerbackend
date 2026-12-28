import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  RawBodyRequest,
  Req,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { Request } from 'express';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { LedgerService } from '../ledger/ledger.service';
import { AspfiyService } from './aspfiy.service';
import { InitTopUpDto } from './dto/payments.dto';
import { PaymentsService } from './payments.service';

@Controller()
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly aspfiyService: AspfiyService,
    private readonly ledgerService: LedgerService,
  ) {}

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Get('wallet/summary')
  getWalletSummary(@CurrentUser() user: AuthenticatedUser) {
    return this.ledgerService.getWalletSummary(user.id, user.role);
  }

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Get('wallet/transactions')
  getWalletTransactions(
    @CurrentUser() user: AuthenticatedUser,
    @Query('type') type?: string,
    @Query('direction') direction?: string,
    @Query('limit') limit?: string,
  ) {
    return this.ledgerService.listWalletTransactions(user.id, user.role, {
      type,
      direction,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Get('wallet/payments')
  listPayments(@CurrentUser() user: AuthenticatedUser) {
    return this.paymentsService.listUserPayments(user.id);
  }

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Post('wallet/topup/init')
  initTopUp(@CurrentUser() user: AuthenticatedUser, @Body() dto: InitTopUpDto) {
    return this.paymentsService.initTopUp(user, dto);
  }

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Get('wallet/virtual-account')
  getVirtualAccount(@CurrentUser() user: AuthenticatedUser) {
    return this.aspfiyService.getVirtualAccount(user.id);
  }

  @Roles(UserRole.STUDENT, UserRole.BIKER)
  @Post('wallet/virtual-account')
  provisionVirtualAccount(@CurrentUser() user: AuthenticatedUser) {
    return this.aspfiyService.getOrCreatePalmPayVirtualAccount(user);
  }

  @Public()
  @Post('webhooks/paystack')
  @HttpCode(HttpStatus.OK)
  handlePaystackWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-paystack-signature') signature?: string,
  ) {
    return this.paymentsService.handlePaystackWebhook(req.rawBody, signature);
  }

  @Public()
  @Post('webhooks/aspfiy')
  @HttpCode(HttpStatus.OK)
  handleAspfiyWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-wiaxy-signature-256') signature256?: string,
    @Headers('x-wiaxy-timestamp') timestamp?: string,
    @Headers('x-wiaxy-signature') legacySignature?: string,
  ) {
    return this.aspfiyService.handleWebhook(req.rawBody, {
      signature256,
      timestamp,
      legacySignature,
    });
  }

  @Public()
  @Post('webhooks/aspfiy/:token')
  @HttpCode(HttpStatus.OK)
  handleAspfiyTokenWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Param('token') token: string,
    @Headers('x-wiaxy-signature-256') signature256?: string,
    @Headers('x-wiaxy-timestamp') timestamp?: string,
    @Headers('x-wiaxy-signature') legacySignature?: string,
  ) {
    return this.aspfiyService.handleWebhook(
      req.rawBody,
      { signature256, timestamp, legacySignature },
      token,
    );
  }
}
