import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  GateDirection,
  IncidentStatus,
  JournalType,
  LedgerAccountType,
  PaymentMethod,
  Prisma,
  TripStatus,
  UserRole,
  UserStatus,
  VerificationStatus,
} from '@prisma/client';
import * as crypto from 'crypto';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchGateway } from '../dispatch/dispatch.gateway';
import { DispatchStoreService } from '../dispatch/dispatch-store.service';
import { MotionTelemetryService } from '../dispatch/motion-telemetry.service';
import { APP_FEE_KOBO } from '../ledger/ledger.constants';
import { LedgerService } from '../ledger/ledger.service';

@Injectable()
export class AdminAnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatchStore: DispatchStoreService,
    private readonly motionTelemetry: MotionTelemetryService,
    private readonly auditLog: AuditLogService,
    @Optional() private readonly dispatchGateway?: DispatchGateway,
    @Optional() private readonly ledgerService?: LedgerService,
  ) {}

  /**
   * Section 9 Privacy Rule: returns strictly aggregated operational metrics & charts.
   * Zero individual student trip records or PII are exposed here.
   */
  async getOverview() {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const startOfYesterday = new Date(startOfToday);
    startOfYesterday.setDate(startOfYesterday.getDate() - 1);

    const [
      todayTrips,
      yesterdayCount,
      verifiedBikersTotal,
      openIncidentsCount,
      verificationQueue,
      presenceSummary,
    ] = await Promise.all([
      this.prisma.trip.findMany({
        where: { createdAt: { gte: startOfToday }, status: TripStatus.COMPLETED },
        select: {
          createdAt: true,
          student: { select: { studentProfile: { select: { faculty: true } } } },
        },
      }),
      this.prisma.trip.count({
        where: {
          createdAt: { gte: startOfYesterday, lt: startOfToday },
          status: TripStatus.COMPLETED,
        },
      }),
      this.prisma.bikerProfile.count({
        where: { verificationStatus: VerificationStatus.VERIFIED },
      }),
      this.prisma.incident.count({
        where: { status: { in: [IncidentStatus.OPEN, IncidentStatus.INVESTIGATING] } },
      }),
      this.prisma.user.findMany({
        where: { role: UserRole.BIKER },
        include: { bikerProfile: true },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      this.resolveActiveUsersPresence(),
    ]);

    const ridesToday = todayTrips.length;
    const hourlyBuckets = new Map<number, number>();
    const facultyCounts = new Map<string, number>();

    for (const trip of todayTrips) {
      const hour = trip.createdAt.getHours();
      hourlyBuckets.set(hour, (hourlyBuckets.get(hour) ?? 0) + 1);

      const faculty = trip.student.studentProfile?.faculty ?? 'Unspecified';
      facultyCounts.set(faculty, (facultyCounts.get(faculty) ?? 0) + 1);
    }

    const ridesPerHour = Array.from({ length: 13 }, (_, idx) => {
      const hour = idx + 7; // 7AM - 7PM
      return { hour, count: hourlyBuckets.get(hour) ?? 0 };
    });

    const ridesByFaculty = Array.from(facultyCounts.entries())
      .map(([faculty, count]) => ({ faculty, count }))
      .sort((a, b) => b.count - a.count);

    return {
      privacyNotice: 'Trip privacy restricted to aggregated metrics',
      kpis: {
        ridesToday,
        ridesYesterday: yesterdayCount,
        activeBikersCount: this.dispatchStore.listOnlineBikers().length,
        activeUsersCount: presenceSummary.activeUsersCount,
        anonymousUsersCount: presenceSummary.anonymousUsers.length,
        verifiedBikersTotal,
        appFeeTodayKobo: ridesToday * Number(APP_FEE_KOBO),
        openIncidentsCount,
      },
      ridesPerHour,
      ridesByFaculty,
      verificationQueue: verificationQueue.map((b) => ({
        id: b.id,
        fullName: b.fullName ?? b.email,
        plateNumber: b.bikerProfile?.plateNumber ?? 'Pending',
        status: b.status,
        verificationStatus: b.bikerProfile?.verificationStatus ?? VerificationStatus.UNSUBMITTED,
      })),
    };
  }

  async getAggregatedTripsSummary() {
    const [byStatus, byPaymentMethod, topZones] = await Promise.all([
      this.prisma.trip.groupBy({
        by: ['status'],
        _count: { _all: true },
        _sum: { fareKobo: true },
      }),
      this.prisma.trip.groupBy({
        by: ['paymentMethod'],
        where: { status: TripStatus.COMPLETED },
        _count: { _all: true },
        _sum: { fareKobo: true, appFeeKobo: true },
      }),
      this.prisma.trip.groupBy({
        by: ['originZoneId', 'destinationZoneId'],
        where: { status: TripStatus.COMPLETED },
        _count: { _all: true },
        orderBy: { _count: { originZoneId: 'desc' } },
        take: 15,
      }),
    ]);

    const zones = await this.prisma.campusZone.findMany({
      select: { id: true, name: true, code: true },
    });
    const zoneNameById = new Map(zones.map((z) => [z.id, z.name]));

    return {
      privacyNotice:
        'Aggregated route metrics with audited Security access to inspect any individual trip.',
      byStatus: byStatus.map((row) => ({
        status: row.status,
        count: row._count._all,
        totalFareKobo: Number(row._sum.fareKobo ?? 0n),
      })),
      byPaymentMethod: byPaymentMethod.map((row) => ({
        paymentMethod: row.paymentMethod,
        count: row._count._all,
        totalFareKobo: Number(row._sum.fareKobo ?? 0n),
        totalAppFeeKobo: Number(row._sum.appFeeKobo ?? 0n),
      })),
      topRoutes: topZones.map((row) => ({
        originZone: zoneNameById.get(row.originZoneId) ?? row.originZoneId,
        destinationZone: zoneNameById.get(row.destinationZoneId) ?? row.destinationZoneId,
        completedRides: row._count._all,
      })),
    };
  }

  /**
   * Resolves live active mobile users (students + logged-in bikers not currently online as dispatch pins)
   * by merging in-memory presence with recent database telemetry & active sessions (60 min window)
   * so Security's live view survives server restarts and stationary devices.
   * Returned dots strictly strip all PII (no userId, name, email, or phone).
   */
  private async resolveActiveUsersPresence() {
    const ACTIVE_WINDOW_MS = 60 * 60 * 1000; // 60 minutes
    const cutoff = new Date(Date.now() - ACTIVE_WINDOW_MS);

    const onlineBikerIds = new Set(this.dispatchStore.listOnlineBikers().map((b) => b.bikerId));
    const connectedUserIds = this.dispatchStore.listConnectedUserIds();

    const dotByUserId = new Map<
      string,
      {
        lat: number;
        lng: number;
        accuracyMeters: number;
        motionState: string;
        onTrip: boolean;
        lastSeenAt: Date;
      }
    >();

    for (const [userId, dot] of this.dispatchStore.listActiveUserEntries(ACTIVE_WINDOW_MS)) {
      if (onlineBikerIds.has(userId)) continue;
      dotByUserId.set(userId, dot);
    }

    const [recentTelemetry, recentSessions] = await Promise.all([
      this.prisma.motionTelemetryLog.findMany({
        where: {
          role: { in: [UserRole.STUDENT, UserRole.BIKER] },
          OR: [
            { recordedAt: { gte: cutoff } },
            ...(connectedUserIds.length > 0 ? [{ userId: { in: connectedUserIds } }] : []),
          ],
        },
        orderBy: { recordedAt: 'desc' },
        take: 300,
        select: {
          userId: true,
          lat: true,
          lng: true,
          accuracyMeters: true,
          motionState: true,
          tripId: true,
          recordedAt: true,
        },
      }),
      this.prisma.refreshToken.findMany({
        where: {
          revokedAt: null,
          expiresAt: { gt: new Date() },
          createdAt: { gte: cutoff },
          user: { role: { in: [UserRole.STUDENT, UserRole.BIKER] } },
        },
        distinct: ['userId'],
        select: { userId: true },
      }),
    ]);

    for (const row of recentTelemetry) {
      if (onlineBikerIds.has(row.userId)) continue;
      const existing = dotByUserId.get(row.userId);
      if (existing && existing.lastSeenAt.getTime() >= row.recordedAt.getTime()) {
        continue;
      }
      dotByUserId.set(row.userId, {
        lat: Number(row.lat),
        lng: Number(row.lng),
        accuracyMeters: Number(row.accuracyMeters),
        motionState: row.motionState,
        onTrip: row.tripId !== null,
        lastSeenAt: row.recordedAt,
      });
    }

    // Active non-admin mobile user count = union of live dots, recent sessions, online bikers, and live mobile sockets
    const activeUserIdSet = new Set<string>([
      ...dotByUserId.keys(),
      ...recentSessions.map((s) => s.userId),
      ...onlineBikerIds,
    ]);

    // Strictly strip every userId and identifier before returning
    const anonymousUsers = Array.from(dotByUserId.values()).map((u) => ({
      lat: u.lat,
      lng: u.lng,
      accuracyMeters: u.accuracyMeters,
      motionState: u.motionState,
      onTrip: u.onTrip,
      lastSeenAt: u.lastSeenAt,
    }));

    return {
      activeUsersCount: activeUserIdSet.size,
      anonymousUsers,
    };
  }

  async getLiveMapSnapshot() {
    const [onlineBikers, presence, demandHeatmap] = await Promise.all([
      Promise.resolve(this.dispatchStore.listOnlineBikers()),
      this.resolveActiveUsersPresence(),
      this.motionTelemetry.getCampusDemandHeatmap(),
    ]);

    return {
      onlineBikersCount: onlineBikers.length,
      onlineBikers: onlineBikers.map((b) => ({
        bikerId: b.bikerId,
        fullName: b.fullName,
        plateNumber: b.plateNumber,
        lat: b.lat,
        lng: b.lng,
        headingDeg: b.headingDeg,
        speedMps: b.speedMps,
        accuracyMeters: b.accuracyMeters,
        motionState: b.motionState,
        onTrip: b.activeTripId !== null,
        lastSeenAt: b.lastSeenAt,
      })),
      // Strictly anonymous dots only: zero name, email, phone, or userId
      activeUsersCount: presence.activeUsersCount,
      anonymousUsersCount: presence.anonymousUsers.length,
      anonymousUsers: presence.anonymousUsers,
      demandHeatmap,
    };
  }

  /**
   * Lists individual trips for Security & Super Admin oversight with status,
   * payment method, and text search filters.
   */
  async listTrips(filters?: {
    status?: TripStatus;
    paymentMethod?: PaymentMethod;
    search?: string;
    limit?: number;
  }) {
    const safeLimit = Math.min(Math.max(filters?.limit ?? 50, 1), 150);
    const trimmedSearch = filters?.search?.trim();

    const where: Prisma.TripWhereInput = {
      ...(filters?.status ? { status: filters.status } : {}),
      ...(filters?.paymentMethod ? { paymentMethod: filters.paymentMethod } : {}),
      ...(trimmedSearch
        ? {
            OR: [
              { id: { contains: trimmedSearch } },
              { pickupLabel: { contains: trimmedSearch } },
              { dropoffLabel: { contains: trimmedSearch } },
              { student: { fullName: { contains: trimmedSearch } } },
              { student: { email: { contains: trimmedSearch } } },
              { biker: { fullName: { contains: trimmedSearch } } },
              { biker: { bikerProfile: { plateNumber: { contains: trimmedSearch } } } },
            ],
          }
        : {}),
    };

    const [totalCount, trips] = await Promise.all([
      this.prisma.trip.count({ where }),
      this.prisma.trip.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: safeLimit,
        include: {
          student: {
            select: {
              fullName: true,
              email: true,
              studentProfile: { select: { faculty: true } },
            },
          },
          biker: {
            select: {
              fullName: true,
              bikerProfile: { select: { plateNumber: true, securityBadgeNo: true } },
            },
          },
          _count: {
            select: {
              motionLogs: true,
              incidents: true,
            },
          },
        },
      }),
    ]);

    return {
      totalCount,
      trips: trips.map((trip) => ({
        id: trip.id,
        status: trip.status,
        pickupLabel: trip.pickupLabel,
        dropoffLabel: trip.dropoffLabel,
        pickupLat: Number(trip.pickupLat),
        pickupLng: Number(trip.pickupLng),
        dropoffLat: Number(trip.dropoffLat),
        dropoffLng: Number(trip.dropoffLng),
        fareKobo: Number(trip.fareKobo),
        appFeeKobo: Number(trip.appFeeKobo),
        paymentMethod: trip.paymentMethod,
        estMinutes: trip.estMinutes,
        studentRating: trip.studentRating,
        createdAt: trip.createdAt,
        startedAt: trip.startedAt,
        completedAt: trip.completedAt,
        cancelledAt: trip.cancelledAt,
        cancelReason: trip.cancelReason,
        student: {
          fullName: trip.student.fullName,
          email: trip.student.email,
          faculty: trip.student.studentProfile?.faculty ?? null,
        },
        biker: trip.biker
          ? {
              fullName: trip.biker.fullName,
              plateNumber: trip.biker.bikerProfile?.plateNumber ?? null,
              securityBadgeNo: trip.biker.bikerProfile?.securityBadgeNo ?? null,
            }
          : null,
        motionPointsCount: trip._count.motionLogs,
        incidentsCount: trip._count.incidents,
      })),
    };
  }

  /**
   * Allows Security & Super Admin to inspect any individual trip and its full
   * recorded GPS motion trail. Every view writes an immutable row to `audit_logs`.
   */
  async inspectAnyTrip(
    actor: AuthenticatedUser,
    tripId: string,
    reason?: string,
    ipAddress?: string,
  ) {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      include: {
        student: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
            studentProfile: {
              select: { faculty: true, idType: true, idNumber: true, verificationStatus: true },
            },
            trustedContacts: { select: { name: true, relationship: true, phone: true } },
          },
        },
        biker: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
            bikerProfile: {
              select: { plateNumber: true, securityBadgeNo: true, verificationStatus: true },
            },
          },
        },
        incidents: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            severity: true,
            status: true,
            description: true,
            triggerLat: true,
            triggerLng: true,
            createdAt: true,
            resolvedAt: true,
          },
        },
        motionLogs: {
          orderBy: { recordedAt: 'asc' },
          take: 2000,
        },
      },
    });

    if (!trip) {
      throw new NotFoundException('Trip not found');
    }

    const zones = await this.prisma.campusZone.findMany({
      where: { id: { in: [trip.originZoneId, trip.destinationZoneId] } },
      select: { id: true, code: true, name: true },
    });
    const zoneById = new Map(zones.map((z) => [z.id, z]));

    await this.auditLog.record({
      actorUserId: actor.id,
      action: 'ADMIN_TRIP_VIEWED',
      tripId: trip.id,
      reason: reason?.trim() || 'Direct Security/Admin trip inspection',
      ipAddress,
    });

    return {
      trip: {
        id: trip.id,
        status: trip.status,
        pickupLabel: trip.pickupLabel,
        pickupLat: Number(trip.pickupLat),
        pickupLng: Number(trip.pickupLng),
        dropoffLabel: trip.dropoffLabel,
        dropoffLat: Number(trip.dropoffLat),
        dropoffLng: Number(trip.dropoffLng),
        originZone: zoneById.get(trip.originZoneId) ?? null,
        destinationZone: zoneById.get(trip.destinationZoneId) ?? null,
        fareKobo: Number(trip.fareKobo),
        appFeeKobo: Number(trip.appFeeKobo),
        estMinutes: trip.estMinutes,
        paymentMethod: trip.paymentMethod,
        studentRating: trip.studentRating,
        studentRatingNote: trip.studentRatingNote,
        cancelReason: trip.cancelReason,
        createdAt: trip.createdAt,
        matchedAt: trip.matchedAt,
        arrivedAt: trip.arrivedAt,
        pinVerifiedAt: trip.pinVerifiedAt,
        startedAt: trip.startedAt,
        completedAt: trip.completedAt,
        cancelledAt: trip.cancelledAt,
        student: trip.student,
        biker: trip.biker,
      },
      incidents: trip.incidents.map((inc) => ({
        id: inc.id,
        severity: inc.severity,
        status: inc.status,
        description: inc.description,
        triggerLat: inc.triggerLat ? Number(inc.triggerLat) : null,
        triggerLng: inc.triggerLng ? Number(inc.triggerLng) : null,
        createdAt: inc.createdAt,
        resolvedAt: inc.resolvedAt,
      })),
      motionReplay: trip.motionLogs.map((pt) => ({
        id: pt.id.toString(),
        userId: pt.userId,
        role: pt.role,
        lat: Number(pt.lat),
        lng: Number(pt.lng),
        accuracyMeters: Number(pt.accuracyMeters),
        speedMps: Number(pt.speedMps),
        headingDeg: Number(pt.headingDeg),
        distanceDeltaMeters: Number(pt.distanceDeltaMeters),
        motionState: pt.motionState,
        batteryPct: pt.batteryPct,
        recordedAt: pt.recordedAt,
      })),
    };
  }

  /**
   * Users Management directory: total users by role & status, plus searchable table.
   */
  async listUsers(params?: { role?: UserRole; status?: UserStatus; search?: string }) {
    const q = params?.search?.trim();
    const where: Prisma.UserWhereInput = {
      ...(params?.role ? { role: params.role } : {}),
      ...(params?.status ? { status: params.status } : {}),
      ...(q
        ? {
            OR: [
              { fullName: { contains: q } },
              { email: { contains: q } },
              { phone: { contains: q } },
              { bikerProfile: { plateNumber: { contains: q } } },
            ],
          }
        : {}),
    };

    const [
      users,
      totalUsers,
      studentsCount,
      bikersCount,
      gateSecurityCount,
      securityCount,
      superAdminCount,
      activeUsers,
      suspendedUsers,
    ] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          email: true,
          fullName: true,
          phone: true,
          role: true,
          status: true,
          pinHash: true,
          createdAt: true,
          studentProfile: {
            select: { faculty: true, idNumber: true, verificationStatus: true },
          },
          bikerProfile: {
            select: {
              plateNumber: true,
              securityBadgeNo: true,
              verificationStatus: true,
              ratingAvg: true,
              completedTripsCount: true,
            },
          },
          ledgerAccounts: {
            where: {
              type: { in: [LedgerAccountType.STUDENT_WALLET, LedgerAccountType.BIKER_WALLET] },
            },
            select: { type: true, cachedBalanceKobo: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 150,
      }),
      this.prisma.user.count(),
      this.prisma.user.count({ where: { role: UserRole.STUDENT } }),
      this.prisma.user.count({ where: { role: UserRole.BIKER } }),
      this.prisma.user.count({ where: { role: UserRole.GATE_SECURITY } }),
      this.prisma.user.count({ where: { role: UserRole.SECURITY } }),
      this.prisma.user.count({ where: { role: UserRole.SUPER_ADMIN } }),
      this.prisma.user.count({ where: { status: UserStatus.ACTIVE } }),
      this.prisma.user.count({ where: { status: UserStatus.SUSPENDED } }),
    ]);

    return {
      totals: {
        totalUsers,
        studentsCount,
        bikersCount,
        gateSecurityCount,
        staffCount: securityCount + superAdminCount,
        activeUsers,
        suspendedUsers,
      },
      users: users.map((u) => ({
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        phone: u.phone,
        role: u.role,
        status: u.status,
        hasPin: Boolean(u.pinHash),
        createdAt: u.createdAt,
        faculty: u.studentProfile?.faculty ?? null,
        idNumber: u.studentProfile?.idNumber ?? null,
        plateNumber: u.bikerProfile?.plateNumber ?? null,
        securityBadgeNo: u.bikerProfile?.securityBadgeNo ?? null,
        verificationStatus:
          u.bikerProfile?.verificationStatus ?? u.studentProfile?.verificationStatus ?? null,
        ratingAvg: u.bikerProfile ? Number(u.bikerProfile.ratingAvg) : null,
        completedTripsCount: u.bikerProfile?.completedTripsCount ?? 0,
        walletBalanceKobo:
          u.role === UserRole.STUDENT || u.role === UserRole.BIKER
            ? Number(u.ledgerAccounts?.[0]?.cachedBalanceKobo ?? 0n)
            : null,
      })),
    };
  }

  /**
   * Invite-only creation of a Gate Security Officer account by Admin or Security Division.
   */
  async inviteGateSecurityOfficer(
    actor: AuthenticatedUser,
    dto: { email: string; fullName?: string; phone?: string; role?: 'GATE_SECURITY' | 'SECURITY' },
  ) {
    const email = dto.email.trim().toLowerCase();
    const targetRole =
      dto.role === UserRole.SECURITY ? UserRole.SECURITY : UserRole.GATE_SECURITY;

    if (targetRole === UserRole.SECURITY && actor.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only Super Admin can authorize Security Division accounts.');
    }

    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new ConflictException(`An account with ${email} already exists (${existing.role})`);
    }

    const created = await this.prisma.user.create({
      data: {
        email,
        fullName: dto.fullName?.trim() || null,
        phone: dto.phone?.trim() || null,
        role: targetRole,
        status: UserStatus.ACTIVE,
      },
      select: {
        id: true,
        email: true,
        fullName: true,
        phone: true,
        role: true,
        status: true,
        createdAt: true,
      },
    });

    await this.auditLog.record({
      actorUserId: actor.id,
      targetUserId: created.id,
      action: targetRole === UserRole.SECURITY ? 'SECURITY_ADMIN_INVITED' : 'GATE_SECURITY_INVITED',
      reason: `Authorized ${targetRole === UserRole.SECURITY ? 'Security Division' : 'Gate Security'} account ${email}`,
    });

    this.dispatchGateway?.notifyChanged(['users', 'overview']);
    return created;
  }

  async updateOwnAdminEmail(actor: AuthenticatedUser, rawNewEmail: string) {
    const newEmail = rawNewEmail.trim().toLowerCase();
    const current = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { id: true, email: true, role: true },
    });
    if (!current) {
      throw new NotFoundException('Account not found');
    }
    if (current.email.toLowerCase() === newEmail) {
      throw new ConflictException('New email is the same as your current email');
    }

    const taken = await this.prisma.user.findUnique({ where: { email: newEmail } });
    if (taken) {
      throw new ConflictException(`Email ${newEmail} is already in use by another account`);
    }

    const updated = await this.prisma.user.update({
      where: { id: actor.id },
      data: { email: newEmail },
      select: {
        id: true,
        email: true,
        fullName: true,
        phone: true,
        role: true,
        status: true,
      },
    });

    await this.auditLog.record({
      actorUserId: actor.id,
      targetUserId: actor.id,
      action: 'ADMIN_EMAIL_CHANGED',
      reason: `Changed ${current.role} login email from ${current.email} to ${newEmail}`,
    });

    this.dispatchGateway?.notifyChanged(['users']);
    return updated;
  }

  async updateUserStatus(
    actor: AuthenticatedUser,
    userId: string,
    status: UserStatus,
    reason?: string,
  ) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { status },
      select: { id: true, email: true, fullName: true, role: true, status: true },
    });

    if (status === UserStatus.SUSPENDED) {
      await this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      this.dispatchStore.setBikerOffline(userId);
    }

    await this.auditLog.record({
      actorUserId: actor.id,
      targetUserId: userId,
      action: status === UserStatus.SUSPENDED ? 'USER_SUSPENDED' : 'USER_STATUS_UPDATED',
      reason: reason?.trim() || `Status changed to ${status}`,
    });

    this.dispatchGateway?.notifyChanged(['users', 'bikers', 'overview'], [userId]);
    return updated;
  }

  /**
   * Super Admin manual wallet credit (for testing or verified support adjustments).
   * Posts a balanced double-entry ledger journal, writes an immutable audit log,
   * and emits real-time `wallet:updated` to the user's app.
   */
  async creditUserWallet(
    actor: AuthenticatedUser,
    userId: string,
    dto: { amountNaira: number; note?: string },
  ) {
    if (actor.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only Super Admin can credit user wallets.');
    }
    if (!this.ledgerService) {
      throw new BadRequestException('Ledger service is unavailable.');
    }

    const target = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, fullName: true, role: true },
    });
    if (!target) {
      throw new NotFoundException('User not found');
    }
    if (target.role !== UserRole.STUDENT && target.role !== UserRole.BIKER) {
      throw new BadRequestException('Only Student and Biker accounts have wallets.');
    }

    const amountKobo = BigInt(Math.round(dto.amountNaira * 100));
    if (amountKobo < 1_000n || amountKobo > 10_000_000n) {
      throw new BadRequestException('Credit amount must be between ₦10 and ₦100,000.');
    }

    const reference = `ADMIN-CREDIT-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const description =
      dto.note?.trim() ||
      `Manual wallet credit (₦${dto.amountNaira.toFixed(0)}) by ${actor.email}`;

    const [walletAccount, clearingAccount] = await Promise.all([
      this.ledgerService.ensureUserWallet(target.id, target.role),
      this.ledgerService.ensureSystemAccount(LedgerAccountType.ASPFIY_CLEARING),
    ]);

    const posted = await this.ledgerService.postJournal({
      journalType: JournalType.ADJUSTMENT,
      reference,
      description,
      entries: [
        { accountId: clearingAccount.id, debitKobo: amountKobo },
        { accountId: walletAccount.id, creditKobo: amountKobo },
      ],
    });

    const refreshedWallet = await this.prisma.ledgerAccount.findUnique({
      where: { id: walletAccount.id },
      select: { cachedBalanceKobo: true },
    });
    const newBalanceKobo = Number(
      refreshedWallet?.cachedBalanceKobo ?? walletAccount.cachedBalanceKobo + amountKobo,
    );

    await this.auditLog.record({
      actorUserId: actor.id,
      targetUserId: target.id,
      action: 'ADMIN_WALLET_CREDIT',
      reason: `${description} [ref=${reference}, creditedKobo=${Number(amountKobo)}, newBalanceKobo=${newBalanceKobo}]`,
    });

    this.dispatchGateway?.emitToUser(target.id, 'wallet:updated', {
      deltaKobo: Number(amountKobo),
      balanceKobo: newBalanceKobo,
      reason: 'ADMIN_CREDIT',
      reference,
    });
    this.dispatchGateway?.notifyChanged(['users', 'finance', 'overview'], [target.id]);

    return {
      userId: target.id,
      email: target.email,
      role: target.role,
      creditedKobo: Number(amountKobo),
      newBalanceKobo,
      reference,
    };
  }

  /**
   * Rich operational Usage Analytics for FUD Bike Super Admin & Security Division.
   */
  async getUsageAnalytics() {
    const now = new Date();
    const fourteenDaysAgo = new Date(now);
    fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 13);
    fourteenDaysAgo.setHours(0, 0, 0, 0);

    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);

    const [
      allTripsRecent,
      totalTrips,
      completedTrips,
      cancelledTrips,
      walletTrips,
      cashTrips,
      grossAgg,
      ratingAgg,
      ratingBuckets,
      zones,
      gateLogsRecent,
      gateScansToday,
    ] = await Promise.all([
      this.prisma.trip.findMany({
        where: { createdAt: { gte: fourteenDaysAgo } },
        select: {
          status: true,
          fareKobo: true,
          originZoneId: true,
          createdAt: true,
        },
      }),
      this.prisma.trip.count(),
      this.prisma.trip.count({ where: { status: TripStatus.COMPLETED } }),
      this.prisma.trip.count({ where: { status: TripStatus.CANCELLED } }),
      this.prisma.trip.count({
        where: { status: TripStatus.COMPLETED, paymentMethod: PaymentMethod.WALLET },
      }),
      this.prisma.trip.count({
        where: { status: TripStatus.COMPLETED, paymentMethod: PaymentMethod.CASH },
      }),
      this.prisma.trip.aggregate({
        where: { status: TripStatus.COMPLETED },
        _sum: { fareKobo: true, appFeeKobo: true },
        _avg: { fareKobo: true },
      }),
      this.prisma.trip.aggregate({
        where: { studentRating: { not: null } },
        _avg: { studentRating: true },
        _count: { studentRating: true },
      }),
      this.prisma.trip.groupBy({
        by: ['studentRating'],
        where: { studentRating: { not: null } },
        _count: { _all: true },
      }),
      this.prisma.campusZone.findMany({ select: { id: true, name: true } }),
      this.prisma.bikerGateLog.findMany({
        where: { scannedAt: { gte: fourteenDaysAgo } },
        select: { direction: true, scannedAt: true, bikerUserId: true },
        orderBy: { scannedAt: 'desc' },
      }),
      this.prisma.bikerGateLog.count({ where: { scannedAt: { gte: startOfToday } } }),
    ]);

    const zoneNameById = new Map(zones.map((z) => [z.id, z.name]));

    const dailyMap = new Map<
      string,
      { date: string; trips: number; completed: number; grossKobo: number; gateScans: number }
    >();
    for (let i = 0; i < 14; i++) {
      const d = new Date(fourteenDaysAgo);
      d.setDate(fourteenDaysAgo.getDate() + i);
      const key = d.toISOString().slice(0, 10);
      dailyMap.set(key, { date: key, trips: 0, completed: 0, grossKobo: 0, gateScans: 0 });
    }

    const hourlyCounts = Array.from({ length: 24 }, (_, hour) => ({ hour, trips: 0 }));
    const zoneCounts = new Map<string, number>();

    for (const t of allTripsRecent) {
      const key = t.createdAt.toISOString().slice(0, 10);
      const bucket = dailyMap.get(key);
      if (bucket) {
        bucket.trips += 1;
        if (t.status === TripStatus.COMPLETED) {
          bucket.completed += 1;
          bucket.grossKobo += Number(t.fareKobo);
        }
      }
      hourlyCounts[t.createdAt.getHours()].trips += 1;
      zoneCounts.set(t.originZoneId, (zoneCounts.get(t.originZoneId) ?? 0) + 1);
    }

    const seenBikers = new Set<string>();
    let currentlyInsideCampus = 0;
    for (const log of gateLogsRecent) {
      const key = log.scannedAt.toISOString().slice(0, 10);
      const bucket = dailyMap.get(key);
      if (bucket) bucket.gateScans += 1;
      if (!seenBikers.has(log.bikerUserId)) {
        seenBikers.add(log.bikerUserId);
        if (log.direction === GateDirection.ENTRY) currentlyInsideCampus += 1;
      }
    }

    const topZones = Array.from(zoneCounts.entries())
      .map(([zoneId, trips]) => ({
        zoneId,
        zoneName: zoneNameById.get(zoneId) ?? 'Campus Zone',
        trips,
      }))
      .sort((a, b) => b.trips - a.trips)
      .slice(0, 8);

    const ratingDistMap = new Map(
      ratingBuckets.map((b) => [b.studentRating ?? 0, b._count._all]),
    );
    const ratingDistribution = [5, 4, 3, 2, 1].map((stars) => ({
      stars,
      count: ratingDistMap.get(stars) ?? 0,
    }));

    const paymentTotal = walletTrips + cashTrips;
    const completionRatePct =
      totalTrips > 0 ? Math.round((completedTrips / totalTrips) * 1000) / 10 : 0;

    return {
      kpis: {
        totalTrips,
        completedTrips,
        cancelledTrips,
        completionRatePct,
        totalGrossVolumeKobo: Number(grossAgg._sum.fareKobo ?? 0n),
        totalAppFeesKobo: Number(grossAgg._sum.appFeeKobo ?? 0n),
        avgFareKobo: Math.round(Number(grossAgg._avg.fareKobo ?? 0)),
        walletTrips,
        cashTrips,
        walletSharePct:
          paymentTotal > 0 ? Math.round((walletTrips / paymentTotal) * 1000) / 10 : 0,
        cashSharePct: paymentTotal > 0 ? Math.round((cashTrips / paymentTotal) * 1000) / 10 : 0,
        avgRiderRating: Number((ratingAgg._avg.studentRating ?? 5).toFixed(2)),
        ratedTripsCount: ratingAgg._count.studentRating,
        gateScansToday,
        currentlyInsideCampus,
      },
      dailyTrend: Array.from(dailyMap.values()),
      hourlyPeak: hourlyCounts,
      topZones,
      ratingDistribution,
    };
  }
}
