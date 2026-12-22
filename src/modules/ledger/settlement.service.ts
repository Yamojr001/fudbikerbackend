import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { JournalType, LedgerAccountType, Prisma } from '@prisma/client';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { computeDailyFeeSplit } from './ledger.constants';
import { LedgerService } from './ledger.service';

@Injectable()
export class SettlementService {
  private readonly logger = new Logger(SettlementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledgerService: LedgerService,
    private readonly auditLog: AuditLogService,
  ) {}

  /**
   * Daily Settlement Job (00:05 daily): empties SYSTEM:APP_FEE_POOL into the
   * 4 agreed shares (35% School, 15% Security, 15% Maintenance, 35% Provider).
   */
  @Cron('5 0 * * *')
  async scheduledDailySettlement(): Promise<void> {
    try {
      const result = await this.runDailySettlement();
      this.logger.log(
        `Daily settlement complete: settled=${result.settled}, totalPoolKobo=${result.totalPoolKobo}`,
      );
    } catch (error) {
      this.logger.error('Daily settlement job failed', (error as Error).stack);
    }
  }

  async runDailySettlement(actorUserId?: string, ipAddress?: string) {
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const [pool, school, security, maintenance, provider] = await Promise.all([
        this.ledgerService.ensureSystemAccount(LedgerAccountType.APP_FEE_POOL, tx),
        this.ledgerService.ensureSystemAccount(LedgerAccountType.SCHOOL_SHARE, tx),
        this.ledgerService.ensureSystemAccount(LedgerAccountType.SECURITY_SHARE, tx),
        this.ledgerService.ensureSystemAccount(LedgerAccountType.MAINTENANCE_SHARE, tx),
        this.ledgerService.ensureSystemAccount(LedgerAccountType.PROVIDER_SHARE, tx),
      ]);

      // Lock pool account before reading available balance
      const lockedPool = await tx.$queryRaw<Array<{ cached_balance_kobo: bigint }>>(
        Prisma.sql`SELECT cached_balance_kobo FROM ledger_accounts WHERE id = ${pool.id} FOR UPDATE`,
      );
      const poolBalance = BigInt(lockedPool[0]?.cached_balance_kobo ?? 0n);

      if (poolBalance <= 0n) {
        return {
          settled: false,
          totalPoolKobo: 0,
          batch: null,
        };
      }

      const split = computeDailyFeeSplit(poolBalance);
      const reference = `settlement:${now.toISOString()}`;

      const { journal } = await this.ledgerService.postJournal(
        {
          reference,
          journalType: JournalType.DAILY_SETTLEMENT,
          description: `Daily ₦10 app fee 4-way settlement (${now.toISOString().slice(0, 10)})`,
          metadata: {
            totalPoolKobo: Number(split.totalPoolKobo),
            schoolShareKobo: Number(split.schoolShareKobo),
            securityShareKobo: Number(split.securityShareKobo),
            maintenanceShareKobo: Number(split.maintenanceShareKobo),
            providerShareKobo: Number(split.providerShareKobo),
            remainderKobo: Number(split.remainderKobo),
          },
          entries: [
            { accountId: pool.id, debitKobo: split.totalPoolKobo, requireNonNegativeBalance: true },
            { accountId: school.id, creditKobo: split.schoolShareKobo },
            { accountId: security.id, creditKobo: split.securityShareKobo },
            { accountId: maintenance.id, creditKobo: split.maintenanceShareKobo },
            { accountId: provider.id, creditKobo: split.providerShareKobo },
          ],
        },
        tx,
      );

      const batch = await tx.settlementBatch.create({
        data: {
          journalId: journal.id,
          settlementDate: now,
          totalPoolKobo: split.totalPoolKobo,
          schoolShareKobo: split.schoolShareKobo,
          securityShareKobo: split.securityShareKobo,
          maintenanceShareKobo: split.maintenanceShareKobo,
          providerShareKobo: split.providerShareKobo,
          remainderKobo: split.remainderKobo,
        },
      });

      return {
        settled: true,
        totalPoolKobo: Number(split.totalPoolKobo),
        batch: this.serializeBatch(batch),
      };
    });

    if (result.settled) {
      await this.auditLog.record({
        actorUserId,
        action: 'DAILY_SETTLEMENT_EXECUTED',
        reason: `Settled ${result.totalPoolKobo} kobo from APP_FEE_POOL into 4 revenue share accounts`,
        ipAddress,
      });
    }

    return result;
  }

  /**
   * Nightly Reconciliation Job (00:30 daily): verifies every cached wallet balance
   * matches SUM(credit_kobo - debit_kobo) from immutable ledger_entries.
   */
  @Cron('30 0 * * *')
  async scheduledNightlyReconciliation(): Promise<void> {
    try {
      const report = await this.runNightlyReconciliation();
      if (report.mismatchesFound > 0) {
        this.logger.error(
          `CRITICAL: Ledger reconciliation found ${report.mismatchesFound} mismatched account(s)!`,
        );
      } else {
        this.logger.log(
          `Nightly ledger reconciliation passed (${report.accountsChecked} accounts verified, 0 mismatches).`,
        );
      }
    } catch (error) {
      this.logger.error('Nightly reconciliation job failed', (error as Error).stack);
    }
  }

  async runNightlyReconciliation(actorUserId?: string, ipAddress?: string) {
    const accounts = await this.prisma.ledgerAccount.findMany({
      select: { id: true, code: true, type: true, cachedBalanceKobo: true },
    });

    const sums = await this.prisma.$queryRaw<
      Array<{ account_id: string; computed_balance_kobo: bigint | string | number }>
    >(
      Prisma.sql`SELECT account_id, COALESCE(SUM(credit_kobo - debit_kobo), 0) AS computed_balance_kobo FROM ledger_entries GROUP BY account_id`,
    );

    const computedByAccount = new Map<string, bigint>();
    for (const row of sums) {
      computedByAccount.set(row.account_id, BigInt(row.computed_balance_kobo));
    }

    const mismatches: Array<{
      accountId: string;
      code: string;
      cachedBalanceKobo: number;
      computedBalanceKobo: number;
      deltaKobo: number;
    }> = [];

    for (const account of accounts) {
      const computed = computedByAccount.get(account.id) ?? 0n;
      const cached = account.cachedBalanceKobo;
      if (computed !== cached) {
        mismatches.push({
          accountId: account.id,
          code: account.code,
          cachedBalanceKobo: Number(cached),
          computedBalanceKobo: Number(computed),
          deltaKobo: Number(cached - computed),
        });
      }
    }

    const run = await this.prisma.reconciliationRun.create({
      data: {
        accountsChecked: accounts.length,
        mismatchesFound: mismatches.length,
        detailsJson: mismatches as unknown as Prisma.InputJsonValue,
      },
    });

    if (mismatches.length > 0) {
      await this.auditLog.record({
        actorUserId,
        action: 'LEDGER_RECONCILIATION_MISMATCH',
        reason: `Found ${mismatches.length} account mismatch(es) across ${accounts.length} ledger accounts`,
        ipAddress,
      });
    }

    return {
      runId: run.id,
      accountsChecked: run.accountsChecked,
      mismatchesFound: run.mismatchesFound,
      mismatches,
      ranAt: run.ranAt,
    };
  }

  async getFinanceOverview() {
    const [pool, school, security, maintenance, provider, batches, latestReconciliation] =
      await Promise.all([
        this.ledgerService.ensureSystemAccount(LedgerAccountType.APP_FEE_POOL),
        this.ledgerService.ensureSystemAccount(LedgerAccountType.SCHOOL_SHARE),
        this.ledgerService.ensureSystemAccount(LedgerAccountType.SECURITY_SHARE),
        this.ledgerService.ensureSystemAccount(LedgerAccountType.MAINTENANCE_SHARE),
        this.ledgerService.ensureSystemAccount(LedgerAccountType.PROVIDER_SHARE),
        this.prisma.settlementBatch.findMany({
          orderBy: { settlementDate: 'desc' },
          take: 30,
        }),
        this.prisma.reconciliationRun.findFirst({
          orderBy: { ranAt: 'desc' },
        }),
      ]);

    return {
      feeModel: 'BIKER_CHARGED',
      appFeePerRideKobo: 1000,
      unsettledPoolKobo: Number(pool.cachedBalanceKobo),
      shares: {
        school: { percent: 35, perRideKobo: 350, balanceKobo: Number(school.cachedBalanceKobo) },
        security: {
          percent: 15,
          perRideKobo: 150,
          balanceKobo: Number(security.cachedBalanceKobo),
        },
        maintenance: {
          percent: 15,
          perRideKobo: 150,
          balanceKobo: Number(maintenance.cachedBalanceKobo),
        },
        provider: {
          percent: 35,
          perRideKobo: 350,
          balanceKobo: Number(provider.cachedBalanceKobo),
        },
      },
      recentBatches: batches.map((b) => this.serializeBatch(b)),
      latestReconciliation: latestReconciliation
        ? {
            id: latestReconciliation.id,
            accountsChecked: latestReconciliation.accountsChecked,
            mismatchesFound: latestReconciliation.mismatchesFound,
            ranAt: latestReconciliation.ranAt,
          }
        : null,
    };
  }

  async exportSettlementCsv(): Promise<string> {
    const batches = await this.prisma.settlementBatch.findMany({
      orderBy: { settlementDate: 'desc' },
    });

    const header = [
      'batch_id',
      'settlement_date',
      'total_pool_kobo',
      'school_35pct_kobo',
      'security_15pct_kobo',
      'maintenance_15pct_kobo',
      'provider_35pct_kobo',
      'remainder_kobo',
    ].join(',');

    const rows = batches.map((b) =>
      [
        b.id,
        b.settlementDate.toISOString(),
        b.totalPoolKobo.toString(),
        b.schoolShareKobo.toString(),
        b.securityShareKobo.toString(),
        b.maintenanceShareKobo.toString(),
        b.providerShareKobo.toString(),
        b.remainderKobo.toString(),
      ].join(','),
    );

    return [header, ...rows].join('\n');
  }

  private serializeBatch(batch: {
    id: string;
    journalId: string;
    settlementDate: Date;
    totalPoolKobo: bigint;
    schoolShareKobo: bigint;
    securityShareKobo: bigint;
    maintenanceShareKobo: bigint;
    providerShareKobo: bigint;
    remainderKobo: bigint;
    createdAt: Date;
  }) {
    return {
      id: batch.id,
      journalId: batch.journalId,
      settlementDate: batch.settlementDate,
      totalPoolKobo: Number(batch.totalPoolKobo),
      schoolShareKobo: Number(batch.schoolShareKobo),
      securityShareKobo: Number(batch.securityShareKobo),
      maintenanceShareKobo: Number(batch.maintenanceShareKobo),
      providerShareKobo: Number(batch.providerShareKobo),
      remainderKobo: Number(batch.remainderKobo),
      createdAt: batch.createdAt,
    };
  }
}
