import { Injectable, NotFoundException } from '@nestjs/common';
import {
  IncidentStatus,
  PaymentMethod,
  Prisma,
  TripStatus,
  UserRole,
  VerificationStatus,
} from '@prisma/client';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchStoreService } from '../dispatch/dispatch-store.service';
import { MotionTelemetryService } from '../dispatch/motion-telemetry.service';
import { APP_FEE_KOBO } from '../ledger/ledger.constants';

@Injectable()
export class AdminAnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatchStore: DispatchStoreService,
    private readonly motionTelemetry: MotionTelemetryService,
    private readonly auditLog: AuditLogService,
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
}
