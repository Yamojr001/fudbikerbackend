import { Injectable } from '@nestjs/common';
import { IncidentStatus, TripStatus, UserRole, VerificationStatus } from '@prisma/client';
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
      privacyNotice: 'Aggregated route and payment summaries only; individual trips require an open incident',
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

  async getLiveMapSnapshot() {
    const [onlineBikers, demandHeatmap] = await Promise.all([
      Promise.resolve(this.dispatchStore.listOnlineBikers()),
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
      demandHeatmap,
    };
  }
}
