import { BadRequestException, Injectable } from '@nestjs/common';
import {
  JournalType,
  LedgerAccount,
  LedgerAccountType,
  PaymentMethod,
  Prisma,
  TripStatus,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  APP_FEE_KOBO,
  BIKER_MIN_ONLINE_BALANCE_KOBO,
  SYSTEM_ACCOUNT_CODES,
} from './ledger.constants';

export interface JournalEntryInput {
  accountId: string;
  debitKobo?: bigint;
  creditKobo?: bigint;
  /** When true, prevents debiting this account below 0 kobo */
  requireNonNegativeBalance?: boolean;
}

export interface PostJournalInput {
  reference: string;
  journalType: JournalType;
  tripId?: string;
  description?: string;
  metadata?: Prisma.InputJsonValue;
  entries: JournalEntryInput[];
}

type DbClient = Prisma.TransactionClient | PrismaService;

@Injectable()
export class LedgerService {
  constructor(private readonly prisma: PrismaService) {}

  async ensureUserWallet(
    userId: string,
    role: UserRole,
    db: DbClient = this.prisma,
  ): Promise<LedgerAccount> {
    const type =
      role === UserRole.BIKER
        ? LedgerAccountType.BIKER_WALLET
        : LedgerAccountType.STUDENT_WALLET;
    const code = `USER:${userId}:${type}`;

    return db.ledgerAccount.upsert({
      where: { code },
      update: {},
      create: {
        code,
        ownerUserId: userId,
        type,
        cachedBalanceKobo: 0n,
      },
    });
  }

  async ensureSystemAccount(
    type: Exclude<LedgerAccountType, 'STUDENT_WALLET' | 'BIKER_WALLET'>,
    db: DbClient = this.prisma,
  ): Promise<LedgerAccount> {
    const code = SYSTEM_ACCOUNT_CODES[type];
    return db.ledgerAccount.upsert({
      where: { code },
      update: {},
      create: {
        code,
        ownerUserId: null,
        type,
        cachedBalanceKobo: 0n,
      },
    });
  }

  validateBalancedEntries(entries: JournalEntryInput[]): {
    totalDebits: bigint;
    totalCredits: bigint;
  } {
    if (entries.length < 2) {
      throw new BadRequestException('A double-entry journal must contain at least 2 entries');
    }

    let totalDebits = 0n;
    let totalCredits = 0n;

    for (const entry of entries) {
      const debit = entry.debitKobo ?? 0n;
      const credit = entry.creditKobo ?? 0n;

      if (debit < 0n || credit < 0n) {
        throw new BadRequestException('Ledger amounts cannot be negative');
      }
      if ((debit === 0n && credit === 0n) || (debit > 0n && credit > 0n)) {
        throw new BadRequestException(
          'Each ledger entry must have strictly one non-zero side (debit or credit)',
        );
      }

      totalDebits += debit;
      totalCredits += credit;
    }

    if (totalDebits <= 0n || totalDebits !== totalCredits) {
      throw new BadRequestException(
        `Unbalanced ledger journal: debits (${totalDebits}) !== credits (${totalCredits})`,
      );
    }

    return { totalDebits, totalCredits };
  }

  /**
   * Atomically posts a balanced double-entry journal using deterministic row locks
   * (`SELECT ... FOR UPDATE`) to prevent overdrafts and deadlocks.
   */
  async postJournal(input: PostJournalInput, existingTx?: Prisma.TransactionClient) {
    this.validateBalancedEntries(input.entries);

    const execute = async (tx: Prisma.TransactionClient) => {
      // Idempotency guard on unique journal reference
      const existingJournal = await tx.ledgerJournal.findUnique({
        where: { reference: input.reference },
        include: { entries: true },
      });
      if (existingJournal) {
        return { journal: existingJournal, idempotentReplay: true };
      }

      // Lock all referenced accounts in deterministic sorted ID order to avoid MySQL deadlocks
      const uniqueAccountIds = Array.from(new Set(input.entries.map((e) => e.accountId))).sort();
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; cached_balance_kobo: bigint }>
      >(
        Prisma.sql`SELECT id, cached_balance_kobo FROM ledger_accounts WHERE id IN (${Prisma.join(uniqueAccountIds)}) ORDER BY id FOR UPDATE`,
      );

      if (lockedRows.length !== uniqueAccountIds.length) {
        throw new BadRequestException('One or more ledger accounts do not exist');
      }

      const balanceMap = new Map<string, bigint>();
      for (const row of lockedRows) {
        balanceMap.set(row.id, BigInt(row.cached_balance_kobo));
      }

      // Compute net balance deltas per account and verify non-negative guards
      const deltaMap = new Map<string, bigint>();
      const nonNegativeSet = new Set<string>();

      for (const entry of input.entries) {
        const debit = entry.debitKobo ?? 0n;
        const credit = entry.creditKobo ?? 0n;
        const currentDelta = deltaMap.get(entry.accountId) ?? 0n;
        deltaMap.set(entry.accountId, currentDelta + credit - debit);
        if (entry.requireNonNegativeBalance) {
          nonNegativeSet.add(entry.accountId);
        }
      }

      for (const accountId of nonNegativeSet) {
        const nextBalance = (balanceMap.get(accountId) ?? 0n) + (deltaMap.get(accountId) ?? 0n);
        if (nextBalance < 0n) {
          throw new BadRequestException('Insufficient wallet balance');
        }
      }

      const journal = await tx.ledgerJournal.create({
        data: {
          reference: input.reference,
          journalType: input.journalType,
          tripId: input.tripId ?? null,
          description: input.description ?? null,
          metadataJson: input.metadata ?? Prisma.JsonNull,
          entries: {
            create: input.entries.map((e) => ({
              accountId: e.accountId,
              debitKobo: e.debitKobo ?? 0n,
              creditKobo: e.creditKobo ?? 0n,
            })),
          },
        },
        include: { entries: true },
      });

      for (const [accountId, delta] of deltaMap.entries()) {
        if (delta === 0n) continue;
        await tx.ledgerAccount.update({
          where: { id: accountId },
          data: { cachedBalanceKobo: { increment: delta } },
        });
      }

      return { journal, idempotentReplay: false };
    };

    if (existingTx) {
      return execute(existingTx);
    }

    return this.prisma.$transaction((tx) => execute(tx), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });
  }

  /**
   * Wallet Trip Settlement (Biker-charged ₦10 app fee):
   * - Debit Student Wallet: fareKobo (student pays exact fixed zone fare)
   * - Credit Biker Wallet: fareKobo - appFeeKobo (net payout)
   * - Credit App Fee Pool: appFeeKobo (1000 kobo)
   */
  async settleWalletTrip(params: {
    tripId: string;
    studentId: string;
    bikerId: string;
    fareKobo: bigint;
    appFeeKobo?: bigint;
    routeLabel?: string;
    tx?: Prisma.TransactionClient;
  }) {
    const appFeeKobo = params.appFeeKobo ?? APP_FEE_KOBO;
    if (params.fareKobo < appFeeKobo) {
      throw new BadRequestException('Trip fare cannot be less than the app fee');
    }
    const bikerNetKobo = params.fareKobo - appFeeKobo;

    const run = async (tx: Prisma.TransactionClient) => {
      const [studentWallet, bikerWallet, appFeePool] = await Promise.all([
        this.ensureUserWallet(params.studentId, UserRole.STUDENT, tx),
        this.ensureUserWallet(params.bikerId, UserRole.BIKER, tx),
        this.ensureSystemAccount(LedgerAccountType.APP_FEE_POOL, tx),
      ]);

      return this.postJournal(
        {
          reference: `trip:wallet:${params.tripId}`,
          journalType: JournalType.WALLET_TRIP,
          tripId: params.tripId,
          description: params.routeLabel ?? 'Campus Wallet Ride',
          metadata: {
            fareKobo: Number(params.fareKobo),
            appFeeKobo: Number(appFeeKobo),
            bikerNetKobo: Number(bikerNetKobo),
          },
          entries: [
            {
              accountId: studentWallet.id,
              debitKobo: params.fareKobo,
              requireNonNegativeBalance: true,
            },
            {
              accountId: bikerWallet.id,
              creditKobo: bikerNetKobo,
            },
            {
              accountId: appFeePool.id,
              creditKobo: appFeeKobo,
            },
          ],
        },
        tx,
      );
    };

    if (params.tx) return run(params.tx);
    return this.prisma.$transaction((tx) => run(tx));
  }

  /**
   * Cash Trip Fee Settlement (Biker-charged ₦10 app fee):
   * Student hands exact fixed fare in cash directly to biker; system debits 1000 kobo
   * from Biker Fee Wallet and credits App Fee Pool.
   */
  async chargeCashTripFee(params: {
    tripId: string;
    bikerId: string;
    appFeeKobo?: bigint;
    routeLabel?: string;
    tx?: Prisma.TransactionClient;
  }) {
    const appFeeKobo = params.appFeeKobo ?? APP_FEE_KOBO;

    const run = async (tx: Prisma.TransactionClient) => {
      const [bikerWallet, appFeePool] = await Promise.all([
        this.ensureUserWallet(params.bikerId, UserRole.BIKER, tx),
        this.ensureSystemAccount(LedgerAccountType.APP_FEE_POOL, tx),
      ]);

      return this.postJournal(
        {
          reference: `trip:cash-fee:${params.tripId}`,
          journalType: JournalType.CASH_TRIP_FEE,
          tripId: params.tripId,
          description: params.routeLabel
            ? `${params.routeLabel} (Cash Trip App Fee)`
            : 'Cash Trip App Fee',
          metadata: {
            appFeeKobo: Number(appFeeKobo),
          },
          entries: [
            {
              accountId: bikerWallet.id,
              debitKobo: appFeeKobo,
            },
            {
              accountId: appFeePool.id,
              creditKobo: appFeeKobo,
            },
          ],
        },
        tx,
      );
    };

    if (params.tx) return run(params.tx);
    return this.prisma.$transaction((tx) => run(tx));
  }

  async getBikerBalanceKobo(bikerId: string): Promise<bigint> {
    const wallet = await this.ensureUserWallet(bikerId, UserRole.BIKER);
    return wallet.cachedBalanceKobo;
  }

  async getWalletSummary(userId: string, role: UserRole) {
    const wallet = await this.ensureUserWallet(userId, role);

    const recentEntries = await this.prisma.ledgerEntry.findMany({
      where: { accountId: wallet.id },
      include: {
        journal: {
          select: {
            id: true,
            reference: true,
            journalType: true,
            tripId: true,
            description: true,
            metadataJson: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const startOfWeek = new Date(startOfToday);
    startOfWeek.setDate(startOfWeek.getDate() - 6);

    const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
    const SHORT_DAY_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;
    const toLocalDateKey = (date: Date) => {
      const y = date.getFullYear();
      const m = String(date.getMonth() + 1).padStart(2, '0');
      const d = String(date.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    };

    let todayCreditsKobo = 0n;
    let weekCreditsKobo = 0n;
    let todayCashEarningsKobo = 0n;
    let weekCashEarningsKobo = 0n;
    let todayCashFeesCount = 0;
    let todayTripsCount = 0;
    let weekTripsCount = 0;
    let weekAppFeesKobo = 0n;

    const dailyBuckets: Array<{
      date: string;
      dayLabel: string;
      shortLabel: string;
      walletNetKobo: bigint;
      cashNetKobo: bigint;
      appFeesKobo: bigint;
      tripsCount: number;
      isToday: boolean;
    }> = [];

    if (role === UserRole.BIKER) {
      const bucketByDate = new Map<string, (typeof dailyBuckets)[number]>();
      for (let i = 0; i < 7; i += 1) {
        const day = new Date(startOfWeek);
        day.setDate(startOfWeek.getDate() + i);
        const key = toLocalDateKey(day);
        const bucket = {
          date: key,
          dayLabel: DAY_LABELS[day.getDay()],
          shortLabel: SHORT_DAY_LABELS[day.getDay()],
          walletNetKobo: 0n,
          cashNetKobo: 0n,
          appFeesKobo: 0n,
          tripsCount: 0,
          isToday: i === 6,
        };
        dailyBuckets.push(bucket);
        bucketByDate.set(key, bucket);
      }

      const [weekEntries, weekCompletedTrips] = await Promise.all([
        this.prisma.ledgerEntry.findMany({
          where: {
            accountId: wallet.id,
            createdAt: { gte: startOfWeek },
            journal: {
              journalType: { in: [JournalType.WALLET_TRIP, JournalType.CASH_TRIP_FEE] },
            },
          },
          include: { journal: { select: { journalType: true } } },
        }),
        this.prisma.trip.findMany({
          where: {
            bikerId: userId,
            status: TripStatus.COMPLETED,
            completedAt: { gte: startOfWeek },
          },
          select: {
            fareKobo: true,
            appFeeKobo: true,
            paymentMethod: true,
            completedAt: true,
            createdAt: true,
          },
        }),
      ]);

      for (const entry of weekEntries) {
        if (entry.journal.journalType === JournalType.WALLET_TRIP) {
          weekCreditsKobo += entry.creditKobo;
          if (entry.createdAt >= startOfToday) {
            todayCreditsKobo += entry.creditKobo;
          }
        } else if (
          entry.journal.journalType === JournalType.CASH_TRIP_FEE &&
          entry.createdAt >= startOfToday
        ) {
          todayCashFeesCount += 1;
        }
      }

      if (weekCompletedTrips.length > 0) {
        for (const trip of weekCompletedTrips) {
          const ts = trip.completedAt ?? trip.createdAt;
          const bucket = bucketByDate.get(toLocalDateKey(ts));
          const netKobo = trip.fareKobo > trip.appFeeKobo ? trip.fareKobo - trip.appFeeKobo : 0n;

          weekTripsCount += 1;
          weekAppFeesKobo += trip.appFeeKobo;
          if (ts >= startOfToday) {
            todayTripsCount += 1;
          }

          if (trip.paymentMethod === PaymentMethod.CASH) {
            weekCashEarningsKobo += netKobo;
            if (ts >= startOfToday) {
              todayCashEarningsKobo += netKobo;
            }
            if (bucket) {
              bucket.cashNetKobo += netKobo;
              bucket.appFeesKobo += trip.appFeeKobo;
              bucket.tripsCount += 1;
            }
          } else if (bucket) {
            bucket.walletNetKobo += netKobo;
            bucket.appFeesKobo += trip.appFeeKobo;
            bucket.tripsCount += 1;
          }
        }
      } else {
        // Fallback if ledger entries exist without matching Trip rows
        for (const entry of weekEntries) {
          const bucket = bucketByDate.get(toLocalDateKey(entry.createdAt));
          if (!bucket) continue;
          if (entry.journal.journalType === JournalType.WALLET_TRIP) {
            bucket.walletNetKobo += entry.creditKobo;
            bucket.appFeesKobo += APP_FEE_KOBO;
            bucket.tripsCount += 1;
            weekTripsCount += 1;
            weekAppFeesKobo += APP_FEE_KOBO;
            if (entry.createdAt >= startOfToday) {
              todayTripsCount += 1;
            }
          } else if (entry.journal.journalType === JournalType.CASH_TRIP_FEE) {
            bucket.appFeesKobo += entry.debitKobo;
            bucket.tripsCount += 1;
            weekTripsCount += 1;
            weekAppFeesKobo += entry.debitKobo;
            if (entry.createdAt >= startOfToday) {
              todayTripsCount += 1;
            }
          }
        }
      }
    }

    return {
      accountId: wallet.id,
      accountType: wallet.type,
      balanceKobo: Number(wallet.cachedBalanceKobo),
      minOnlineBalanceKobo:
        role === UserRole.BIKER ? Number(BIKER_MIN_ONLINE_BALANCE_KOBO) : 0,
      canGoOnlineByWallet:
        role === UserRole.BIKER
          ? wallet.cachedBalanceKobo >= BIKER_MIN_ONLINE_BALANCE_KOBO
          : true,
      appFeePerRideKobo: Number(APP_FEE_KOBO),
      ...(role === UserRole.BIKER
        ? {
            todayWalletEarningsKobo: Number(todayCreditsKobo),
            todayCashEarningsKobo: Number(todayCashEarningsKobo),
            todayTotalEarningsKobo: Number(todayCreditsKobo + todayCashEarningsKobo),
            todayTripsCount,
            weekWalletEarningsKobo: Number(weekCreditsKobo),
            weekCashEarningsKobo: Number(weekCashEarningsKobo),
            weekTotalEarningsKobo: Number(weekCreditsKobo + weekCashEarningsKobo),
            weekTripsCount,
            weekAppFeesKobo: Number(weekAppFeesKobo),
            todayCashFeeDeductionsCount: todayCashFeesCount,
            dailyEarnings: dailyBuckets.map((b) => ({
              date: b.date,
              dayLabel: b.dayLabel,
              shortLabel: b.shortLabel,
              walletNetKobo: Number(b.walletNetKobo),
              cashNetKobo: Number(b.cashNetKobo),
              totalNetKobo: Number(b.walletNetKobo + b.cashNetKobo),
              appFeesKobo: Number(b.appFeesKobo),
              tripsCount: b.tripsCount,
              isToday: b.isToday,
            })),
          }
        : {}),
      transactions: recentEntries.map((entry) => {
        const netKobo = Number(entry.creditKobo - entry.debitKobo);
        return {
          id: entry.id.toString(),
          journalId: entry.journal.id,
          reference: entry.journal.reference,
          type: entry.journal.journalType,
          tripId: entry.journal.tripId,
          description: entry.journal.description,
          amountKobo: netKobo,
          direction: netKobo >= 0 ? 'CREDIT' : 'DEBIT',
          metadata: entry.journal.metadataJson,
          createdAt: entry.createdAt,
        };
      }),
    };
  }

  async listWalletTransactions(
    userId: string,
    role: UserRole,
    filters?: { type?: string; direction?: string; limit?: number },
  ) {
    const wallet = await this.ensureUserWallet(userId, role);
    const take = Math.max(1, Math.min(100, filters?.limit ?? 60));

    const validJournalTypes = new Set<string>(Object.values(JournalType));
    const journalTypeFilter =
      filters?.type && validJournalTypes.has(filters.type.toUpperCase())
        ? (filters.type.toUpperCase() as JournalType)
        : undefined;

    const dir = filters?.direction?.toUpperCase();
    const where: Prisma.LedgerEntryWhereInput = {
      accountId: wallet.id,
      ...(journalTypeFilter ? { journal: { journalType: journalTypeFilter } } : {}),
      ...(dir === 'CREDIT' ? { creditKobo: { gt: 0n } } : {}),
      ...(dir === 'DEBIT' ? { debitKobo: { gt: 0n } } : {}),
    };

    const [entries, totals] = await Promise.all([
      this.prisma.ledgerEntry.findMany({
        where,
        include: {
          journal: {
            select: {
              id: true,
              reference: true,
              journalType: true,
              tripId: true,
              description: true,
              metadataJson: true,
              createdAt: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take,
      }),
      this.prisma.ledgerEntry.aggregate({
        where: { accountId: wallet.id },
        _sum: { creditKobo: true, debitKobo: true },
        _count: { _all: true },
      }),
    ]);

    return {
      accountId: wallet.id,
      accountType: wallet.type,
      balanceKobo: Number(wallet.cachedBalanceKobo),
      totalCreditsKobo: Number(totals._sum.creditKobo ?? 0n),
      totalDebitsKobo: Number(totals._sum.debitKobo ?? 0n),
      totalCount: totals._count._all,
      transactions: entries.map((entry) => {
        const netKobo = Number(entry.creditKobo - entry.debitKobo);
        return {
          id: entry.id.toString(),
          journalId: entry.journal.id,
          reference: entry.journal.reference,
          type: entry.journal.journalType,
          tripId: entry.journal.tripId,
          description: entry.journal.description,
          amountKobo: netKobo,
          direction: netKobo >= 0 ? 'CREDIT' : 'DEBIT',
          metadata: entry.journal.metadataJson,
          createdAt: entry.createdAt,
        };
      }),
    };
  }
}
