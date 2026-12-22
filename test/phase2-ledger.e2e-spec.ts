import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { LedgerAccountType, UserRole, UserStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { LedgerService } from '../src/modules/ledger/ledger.service';
import { SettlementService } from '../src/modules/ledger/settlement.service';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { PrismaService } from '../src/prisma/prisma.service';

describe('Phase 2 Double-Entry Kobo Ledger & Idempotent Paystack Webhooks (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ledgerService: LedgerService;
  let settlementService: SettlementService;
  let paymentsService: PaymentsService;

  const webhookSecret = 'whsec_e2e_test_secret_fudbike';
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let studentId: string;
  let bikerId: string;
  const createdPaymentRefs: string[] = [];

  beforeAll(async () => {
    process.env.PAYSTACK_WEBHOOK_SECRET = webhookSecret;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ConfigService)
      .useValue(
        new ConfigService({
          ...process.env,
          PAYSTACK_WEBHOOK_SECRET: webhookSecret,
        }),
      )
      .compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();

    prisma = app.get(PrismaService);
    ledgerService = app.get(LedgerService);
    settlementService = app.get(SettlementService);
    paymentsService = app.get(PaymentsService);

    const student = await prisma.user.create({
      data: {
        email: `student_p2_${suffix}@fud.edu.ng`,
        fullName: 'Phase2 Student',
        role: UserRole.STUDENT,
        status: UserStatus.ACTIVE,
      },
    });
    const biker = await prisma.user.create({
      data: {
        email: `biker_p2_${suffix}@fud.edu.ng`,
        fullName: 'Phase2 Biker',
        role: UserRole.BIKER,
        status: UserStatus.ACTIVE,
      },
    });
    studentId = student.id;
    bikerId = biker.id;
  });

  afterAll(async () => {
    // Clean up test journals, entries, payments, batches, and temporary users so dev DB stays spotless
    const accounts = await prisma.ledgerAccount.findMany({
      where: { ownerUserId: { in: [studentId, bikerId] } },
      select: { id: true },
    });
    const accountIds = accounts.map((a) => a.id);

    const journals = await prisma.ledgerJournal.findMany({
      where: {
        OR: [
          { reference: { in: createdPaymentRefs.map((r) => `paystack:${r}`) } },
          { tripId: { startsWith: `trip_e2e_${suffix}` } },
          { entries: { some: { accountId: { in: accountIds } } } },
        ],
      },
      select: { id: true },
    });
    const journalIds = journals.map((j) => j.id);

    // Also remove any settlement batch created during the test
    const recentBatches = await prisma.settlementBatch.findMany({
      where: { createdAt: { gte: new Date(Date.now() - 120_000) } },
      select: { id: true, journalId: true },
    });
    for (const b of recentBatches) {
      journalIds.push(b.journalId);
    }

    if (recentBatches.length > 0) {
      await prisma.settlementBatch.deleteMany({
        where: { id: { in: recentBatches.map((b) => b.id) } },
      });
    }
    if (journalIds.length > 0) {
      await prisma.ledgerEntry.deleteMany({ where: { journalId: { in: journalIds } } });
      await prisma.ledgerJournal.deleteMany({ where: { id: { in: journalIds } } });
    }
    await prisma.payment.deleteMany({ where: { userId: { in: [studentId, bikerId] } } });
    await prisma.ledgerAccount.deleteMany({ where: { ownerUserId: { in: [studentId, bikerId] } } });
    await prisma.user.deleteMany({ where: { id: { in: [studentId, bikerId] } } });

    // Resync cached balances of system accounts to exact ledger entry sums
    const systemAccounts = await prisma.ledgerAccount.findMany({
      where: { ownerUserId: null },
      select: { id: true },
    });
    for (const acc of systemAccounts) {
      const agg = await prisma.ledgerEntry.aggregate({
        where: { accountId: acc.id },
        _sum: { creditKobo: true, debitKobo: true },
      });
      const exact = (agg._sum.creditKobo ?? 0n) - (agg._sum.debitKobo ?? 0n);
      await prisma.ledgerAccount.update({
        where: { id: acc.id },
        data: { cachedBalanceKobo: exact },
      });
    }

    await app.close();
  });

  function signWebhook(payload: object): { raw: string; sig: string } {
    const raw = JSON.stringify(payload);
    const sig = crypto.createHmac('sha512', webhookSecret).update(raw).digest('hex');
    return { raw, sig };
  }

  it('credits top-up once on duplicate Paystack webhooks, settles wallet+cash trips, runs 35/15/15/35 settlement, and passes reconciliation', async () => {
    // 1. Initialize Student (₦500 = 50000 kobo) & Biker (₦200 = 20000 kobo) top-ups
    const studentInit = await paymentsService.initTopUp(
      {
        id: studentId,
        email: `student_p2_${suffix}@fud.edu.ng`,
        fullName: 'Phase2 Student',
        phone: null,
        role: UserRole.STUDENT,
        status: UserStatus.ACTIVE,
      },
      { amountKobo: 50_000 },
    );
    const bikerInit = await paymentsService.initTopUp(
      {
        id: bikerId,
        email: `biker_p2_${suffix}@fud.edu.ng`,
        fullName: 'Phase2 Biker',
        phone: null,
        role: UserRole.BIKER,
        status: UserStatus.ACTIVE,
      },
      { amountKobo: 20_000 },
    );
    createdPaymentRefs.push(studentInit.reference, bikerInit.reference);

    // 2. Send Student Paystack webhook TWICE — must credit ONCE (idempotency)
    const studentWebhook = signWebhook({
      event: 'charge.success',
      data: { reference: studentInit.reference, amount: 50_000, status: 'success' },
    });

    const first = await request(app.getHttpServer())
      .post('/api/v1/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .set('x-paystack-signature', studentWebhook.sig)
      .send(studentWebhook.raw)
      .expect(200);
    expect(first.body.idempotent).toBe(false);
    expect(first.body.creditedKobo).toBe(50_000);

    const replay = await request(app.getHttpServer())
      .post('/api/v1/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .set('x-paystack-signature', studentWebhook.sig)
      .send(studentWebhook.raw)
      .expect(200);
    expect(replay.body.idempotent).toBe(true);

    // 3. Send Biker Fee Wallet top-up webhook
    const bikerWebhook = signWebhook({
      event: 'charge.success',
      data: { reference: bikerInit.reference, amount: 20_000, status: 'success' },
    });
    await request(app.getHttpServer())
      .post('/api/v1/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .set('x-paystack-signature', bikerWebhook.sig)
      .send(bikerWebhook.raw)
      .expect(200);

    // Verify Student has exactly ₦500 (not ₦1,000!) and Biker has ₦200
    const sSummary1 = await ledgerService.getWalletSummary(studentId, UserRole.STUDENT);
    const bSummary1 = await ledgerService.getWalletSummary(bikerId, UserRole.BIKER);
    expect(sSummary1.balanceKobo).toBe(50_000);
    expect(bSummary1.balanceKobo).toBe(20_000);
    expect(bSummary1.canGoOnlineByWallet).toBe(true);

    // 4. Settle a ₦200 (20000 kobo) Wallet Trip — Biker-charged ₦10 app fee
    await ledgerService.settleWalletTrip({
      tripId: `trip_e2e_${suffix}_wallet`,
      studentId,
      bikerId,
      fareKobo: 20_000n,
      routeLabel: 'Education -> Agriculture',
    });

    const sSummary2 = await ledgerService.getWalletSummary(studentId, UserRole.STUDENT);
    const bSummary2 = await ledgerService.getWalletSummary(bikerId, UserRole.BIKER);
    expect(sSummary2.balanceKobo).toBe(30_000); // ₦500 - ₦200 = ₦300
    expect(bSummary2.balanceKobo).toBe(39_000); // ₦200 + ₦190 net = ₦390

    // 5. Overdraft protection: Student cannot pay ₦500 when balance is ₦300
    await expect(
      ledgerService.settleWalletTrip({
        tripId: `trip_e2e_${suffix}_overdraft`,
        studentId,
        bikerId,
        fareKobo: 50_000n,
      }),
    ).rejects.toThrow('Insufficient wallet balance');

    // 6. Charge a Cash Trip ₦10 (1000 kobo) app fee from Biker Fee Wallet
    await ledgerService.chargeCashTripFee({
      tripId: `trip_e2e_${suffix}_cash`,
      bikerId,
      routeLabel: 'Gate 3 -> Computing',
    });

    const bSummary3 = await ledgerService.getWalletSummary(bikerId, UserRole.BIKER);
    expect(bSummary3.balanceKobo).toBe(38_000); // ₦390 - ₦10 = ₦380

    // 7. Run Daily Settlement — empties 2000 kobo pool into 700 / 300 / 300 / 700
    const settlement = await settlementService.runDailySettlement();
    expect(settlement.settled).toBe(true);
    expect(settlement.totalPoolKobo).toBeGreaterThanOrEqual(2000);
    expect(settlement.batch?.schoolShareKobo).toBe(
      Math.floor((settlement.totalPoolKobo * 35) / 100),
    );
    expect(settlement.batch?.securityShareKobo).toBe(
      Math.floor((settlement.totalPoolKobo * 15) / 100),
    );

    const poolAfter = await ledgerService.ensureSystemAccount(LedgerAccountType.APP_FEE_POOL);
    expect(poolAfter.cachedBalanceKobo).toBe(0n);

    // 8. Run Nightly Reconciliation — ZERO mismatches across entire ledger
    const recon = await settlementService.runNightlyReconciliation();
    expect(recon.mismatchesFound).toBe(0);
    expect(recon.accountsChecked).toBeGreaterThanOrEqual(8);

    // 9. Global double-entry trial balance check: SUM(debit_kobo) === SUM(credit_kobo)
    const totals = await prisma.ledgerEntry.aggregate({
      _sum: { debitKobo: true, creditKobo: true },
    });
    expect(totals._sum.debitKobo).toBe(totals._sum.creditKobo);
  });
});
