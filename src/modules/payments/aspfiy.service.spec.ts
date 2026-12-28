import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { PaymentStatus, UserRole } from '@prisma/client';
import * as crypto from 'crypto';
import { AspfiyService, parseNairaStringToKobo } from './aspfiy.service';

describe('AspfiyService', () => {
  const secretKey = 'aspfiy_test_secret_key_for_hmac_verification';

  function createService(overrides?: { env?: Record<string, string | undefined> }) {
    const env: Record<string, string | undefined> = {
      ASPFIY_SECRET_KEY: secretKey,
      ASPFIY_ALLOW_LEGACY_MD5: 'false',
      ...(overrides?.env ?? {}),
    };

    const tx = {
      payment: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
    };

    const prisma = {
      virtualAccount: {
        findUnique: jest.fn(),
        create: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
      },
      $transaction: jest.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    };

    const ledgerService = {
      ensureSystemAccount: jest.fn().mockResolvedValue({ id: 'acc_aspfiy_clearing' }),
      ensureUserWallet: jest.fn().mockResolvedValue({ id: 'acc_student_wallet' }),
      postJournal: jest.fn().mockResolvedValue({ journal: { id: 'jrnl_aspfiy_1' }, idempotentReplay: false }),
      getWalletSummary: jest.fn().mockResolvedValue({ balanceKobo: 50_000 }),
    };

    const dispatchGateway = {
      emitToUser: jest.fn(),
      notifyChanged: jest.fn(),
    };

    const configService = {
      get: jest.fn((key: string) => env[key]),
    };

    const service = new AspfiyService(
      prisma as never,
      configService as never,
      ledgerService as never,
      dispatchGateway as never,
    );

    return { service, prisma, tx, ledgerService, dispatchGateway };
  }

  it('parses Naira decimal strings to exact integer BigInt kobo without floating-point drift', () => {
    expect(parseNairaStringToKobo('25000.00')).toBe(2_500_000n);
    expect(parseNairaStringToKobo('200.5')).toBe(20_050n);
    expect(parseNairaStringToKobo('1,500.75')).toBe(150_075n);
    expect(parseNairaStringToKobo('100')).toBe(10_000n);
    expect(() => parseNairaStringToKobo('0.00')).toThrow(BadRequestException);
    expect(() => parseNairaStringToKobo('12.345')).toThrow(BadRequestException);
  });

  it('verifies HMAC-SHA256 webhook, accepts Aspfiy event typo, credits ledger once, and is idempotent on replay', async () => {
    const { service, prisma, tx, ledgerService, dispatchGateway } = createService();

    prisma.virtualAccount.findUnique.mockResolvedValue({
      id: 'va_1',
      merchantReference: 'fud-va-stu_1',
      accountNumber: '8104227791',
      user: { id: 'stu_1', role: UserRole.STUDENT, email: 'student@fud.edu.ng' },
    });

    const payload = {
      event: 'PAYMENT_NOTIFIFICATION', // Aspfiy official docs typo variant
      data: {
        type: 'RESERVED_ACCOUNT_TRANSACTION',
        reference: 'R-99102',
        merchant_reference: 'fud-va-stu_1',
        wiaxy_ref: 'PLM-551234',
        amount: '500.00',
        account: { account_number: '8104227791', bank_name: 'PalmPay' },
        payer: { account_name: 'YUSUF MUSA' },
      },
    };

    const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sig256 = crypto
      .createHmac('sha256', secretKey)
      .update(`${timestamp}.${rawBody.toString('utf8')}`)
      .digest('hex');

    // First delivery: not yet processed
    tx.payment.findUnique.mockResolvedValueOnce(null);
    tx.payment.create.mockResolvedValueOnce({
      id: 'pay_aspfiy_1',
      status: PaymentStatus.SUCCEEDED,
      amountKobo: 50_000n,
    });

    const first = await service.handleWebhook(rawBody, {
      signature256: sig256,
      timestamp,
    });
    expect(first).toEqual({
      received: true,
      alreadyProcessed: false,
      reference: 'aspfiy:R-99102',
      creditedKobo: 50_000,
    });
    expect(ledgerService.postJournal).toHaveBeenCalledTimes(1);
    expect(dispatchGateway.emitToUser).toHaveBeenCalledWith(
      'stu_1',
      'wallet:updated',
      expect.objectContaining({ balanceKobo: 50_000, deltaKobo: 50_000 }),
    );

    // Second delivery (duplicate retry): strictly idempotent no-op
    tx.payment.findUnique.mockResolvedValueOnce({
      id: 'pay_aspfiy_1',
      status: PaymentStatus.SUCCEEDED,
      amountKobo: 50_000n,
    });

    const replay = await service.handleWebhook(rawBody, {
      signature256: sig256,
      timestamp,
    });
    expect(replay.alreadyProcessed).toBe(true);
    expect(ledgerService.postJournal).toHaveBeenCalledTimes(1);
  });

  it('rejects tampered HMAC-SHA256 signature', async () => {
    const { service } = createService();
    const rawBody = Buffer.from(JSON.stringify({ event: 'PAYMENT_NOTIFICATION' }), 'utf8');
    const timestamp = String(Math.floor(Date.now() / 1000));

    await expect(
      service.handleWebhook(rawBody, {
        signature256: '0'.repeat(64),
        timestamp,
      }),
    ).rejects.toThrow(UnauthorizedException);
  });
});
