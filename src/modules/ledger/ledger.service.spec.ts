import { BadRequestException } from '@nestjs/common';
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
});
