import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import { PaymentsService } from './payments.service';

describe('PaymentsService Webhook Signature Guard', () => {
  const config = {
    get: (key: string) =>
      key === 'PAYSTACK_WEBHOOK_SECRET' ? 'whsec_test_secret_123' : undefined,
  } as unknown as ConfigService;

  const service = new PaymentsService(
    {} as unknown as PrismaService,
    config,
    {} as unknown as LedgerService,
  );

  it('rejects webhook when signature header is missing', async () => {
    const raw = Buffer.from(JSON.stringify({ event: 'charge.success' }));
    await expect(service.handlePaystackWebhook(raw, undefined)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('rejects webhook with invalid signature before reading JSON body', async () => {
    const malformedBody = Buffer.from('not-even-valid-json{{{');
    await expect(service.handlePaystackWebhook(malformedBody, 'bad-signature')).rejects.toThrow(
      UnauthorizedException,
    );
  });
});
