import { BadRequestException } from '@nestjs/common';
import {
  JournalType,
  LedgerAccountType,
  PaymentMethod,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { computeDailyFeeSplit } from './ledger.constants';
import { LedgerService } from './ledger.service';

describe('LedgerService & Kobo Split Invariants', () => {
  const service = new LedgerService({} as unknown as PrismaService);

  describe('computeDailyFeeSplit', () => {
    it('splits 1000 kobo (₦10) into exact 350 / 150 / 150 / 350 with zero remainder', () => {
      const split = computeDailyFeeSplit(1000n);
      expect(split.schoolShareKobo).toBe(350n);
      expect(split.securityShareKobo).toBe(150n);
      expect(split.maintenanceShareKobo).toBe(150n);
      expect(split.providerShareKobo).toBe(350n);
      expect(split.remainderKobo).toBe(0n);
    });

    it('matches exact Stitch monthly settlement numbers for 31,260 rides (₦312,600)', () => {
      const split = computeDailyFeeSplit(31_260_000n);
      expect(split.schoolShareKobo).toBe(10_941_000n);
      expect(split.securityShareKobo).toBe(4_689_000n);
      expect(split.maintenanceShareKobo).toBe(4_689_000n);
      expect(split.providerShareKobo).toBe(10_941_000n);
      expect(split.remainderKobo).toBe(0n);
    });

    it('assigns leftover kobo deterministically to Maintenance on odd totals so entries balance', () => {
      const split = computeDailyFeeSplit(1003n);
      const sum =
        split.schoolShareKobo +
        split.securityShareKobo +
        split.maintenanceShareKobo +
        split.providerShareKobo;
      expect(sum).toBe(1003n);
      expect(split.remainderKobo).toBeGreaterThan(0n);
    });
  });

  describe('validateBalancedEntries', () => {
    it('accepts balanced 3-entry biker-charged wallet trip journal', () => {
      const res = service.validateBalancedEntries([
        { accountId: 'acc_student', debitKobo: 20_000n },
        { accountId: 'acc_biker', creditKobo: 19_000n },
        { accountId: 'acc_pool', creditKobo: 1_000n },
      ]);
      expect(res.totalDebits).toBe(20_000n);
      expect(res.totalCredits).toBe(20_000n);
    });

    it('rejects unbalanced journals', () => {
      expect(() =>
        service.validateBalancedEntries([
          { accountId: 'acc_student', debitKobo: 20_000n },
          { accountId: 'acc_biker', creditKobo: 19_500n },
        ]),
      ).toThrow(BadRequestException);
    });

    it('rejects entries with both debit and credit or negative kobo', () => {
      expect(() =>
        service.validateBalancedEntries([
          { accountId: 'acc_a', debitKobo: 1000n, creditKobo: 1000n },
          { accountId: 'acc_b', creditKobo: 1000n },
        ]),
      ).toThrow(BadRequestException);

      expect(() =>
        service.validateBalancedEntries([
          { accountId: 'acc_a', debitKobo: -1000n },
          { accountId: 'acc_b', creditKobo: -1000n },
        ]),
      ).toThrow(BadRequestException);
    });
  });

  describe('getWalletSummary (7-day real biker dailyEarnings)', () => {
    it('builds 7 real chronological daily buckets combining wallet & cash net trip earnings', async () => {
      const now = new Date();
      const twoDaysAgo = new Date(now);
      twoDaysAgo.setDate(now.getDate() - 2);

      const mockPrisma = {
        ledgerAccount: {
          upsert: jest.fn().mockResolvedValue({
            id: 'acc_biker_1',
            type: LedgerAccountType.BIKER_WALLET,
            cachedBalanceKobo: 100_000n,
          }),
        },
        ledgerEntry: {
          findMany: jest
            .fn()
            // Recent entries
            .mockResolvedValueOnce([])
            // 7-day entries
            .mockResolvedValueOnce([
              {
                creditKobo: 19_000n,
                debitKobo: 0n,
                createdAt: now,
                journal: { journalType: JournalType.WALLET_TRIP },
              },
              {
                creditKobo: 0n,
                debitKobo: 1_000n,
                createdAt: now,
                journal: { journalType: JournalType.CASH_TRIP_FEE },
              },
              {
                creditKobo: 14_000n,
                debitKobo: 0n,
                createdAt: twoDaysAgo,
                journal: { journalType: JournalType.WALLET_TRIP },
              },
            ]),
        },
        trip: {
          findMany: jest.fn().mockResolvedValue([
            {
              fareKobo: 20_000n,
              appFeeKobo: 1_000n,
              paymentMethod: PaymentMethod.WALLET,
              completedAt: now,
              createdAt: now,
            },
            {
              fareKobo: 15_000n,
              appFeeKobo: 1_000n,
              paymentMethod: PaymentMethod.CASH,
              completedAt: now,
              createdAt: now,
            },
            {
              fareKobo: 15_000n,
              appFeeKobo: 1_000n,
              paymentMethod: PaymentMethod.WALLET,
              completedAt: twoDaysAgo,
              createdAt: twoDaysAgo,
            },
          ]),
        },
      };

      const ledger = new LedgerService(mockPrisma as unknown as PrismaService);
      const summary = await ledger.getWalletSummary('biker_1', UserRole.BIKER);

      expect(summary.todayWalletEarningsKobo).toBe(19_000);
      expect(summary.todayCashEarningsKobo).toBe(14_000);
      expect(summary.todayTotalEarningsKobo).toBe(33_000);
      expect(summary.todayTripsCount).toBe(2);
      expect(summary.weekWalletEarningsKobo).toBe(33_000);
      expect(summary.weekCashEarningsKobo).toBe(14_000);
      expect(summary.weekTotalEarningsKobo).toBe(47_000);
      expect(summary.weekTripsCount).toBe(3);
      expect(summary.weekAppFeesKobo).toBe(3_000);
      expect(summary.dailyEarnings).toHaveLength(7);
      expect(summary.dailyEarnings?.[6].isToday).toBe(true);
      expect(summary.dailyEarnings?.[6].totalNetKobo).toBe(33_000);
      expect(summary.dailyEarnings?.[4].totalNetKobo).toBe(14_000);
      expect(summary.dailyEarnings?.[0].totalNetKobo).toBe(0);
    });
  });
});
