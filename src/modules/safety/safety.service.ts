import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { IncidentSeverity, IncidentStatus } from '@prisma/client';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchGateway } from '../dispatch/dispatch.gateway';
import {
  InspectIncidentTripDto,
  TriggerSosDto,
  UpdateIncidentStatusDto,
} from './dto/safety.dto';

@Injectable()
export class SafetyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly dispatchGateway: DispatchGateway,
  ) {}

  async triggerSos(
    user: AuthenticatedUser,
    tripId: string,
    dto: TriggerSosDto,
    severity: IncidentSeverity = IncidentSeverity.SOS,
    ipAddress?: string,
  ) {
    const trip = await this.prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip) throw new NotFoundException('Trip not found');

    if (trip.studentId !== user.id && trip.bikerId !== user.id) {
      throw new ForbiddenException('You can only file an alert for your own trip');
    }

    const incident = await this.prisma.incident.create({
      data: {
        tripId: trip.id,
        reportedByUserId: user.id,
        severity,
        status: IncidentStatus.OPEN,
        description: dto.description?.trim() ?? 'Emergency Campus Security SOS triggered',
        triggerLat: dto.lat !== undefined ? dto.lat.toFixed(7) : null,
        triggerLng: dto.lng !== undefined ? dto.lng.toFixed(7) : null,
      },
    });

    await this.auditLog.record({
      actorUserId: user.id,
      action: severity === IncidentSeverity.SOS ? 'SOS_TRIGGERED' : 'SAFETY_REPORT_FILED',
      tripId: trip.id,
      incidentId: incident.id,
      reason: incident.description ?? undefined,
      ipAddress,
    });

    this.dispatchGateway.notifyChanged(['incidents', 'overview', 'trips']);
    this.dispatchGateway.emitToAdmins('incident:sos', {
      incidentId: incident.id,
      severity: incident.severity,
      status: incident.status,
      tripId: trip.id,
      pickupLabel: trip.pickupLabel,
      dropoffLabel: trip.dropoffLabel,
      triggerLat: incident.triggerLat ? Number(incident.triggerLat) : null,
      triggerLng: incident.triggerLng ? Number(incident.triggerLng) : null,
      createdAt: incident.createdAt,
    });

    return {
      id: incident.id,
      tripId: incident.tripId,
      severity: incident.severity,
      status: incident.status,
      createdAt: incident.createdAt,
    };
  }

  /**
   * Lists incidents for Security Console WITHOUT exposing full private student routes
   * until Security explicitly invokes Break-Glass inspection.
   */
  async listIncidents(statusFilter?: IncidentStatus) {
    const incidents = await this.prisma.incident.findMany({
      where: statusFilter ? { status: statusFilter } : undefined,
      include: {
        trip: {
          select: {
            id: true,
            status: true,
            pickupLabel: true,
            dropoffLabel: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return incidents.map((inc) => ({
      id: inc.id,
      severity: inc.severity,
      status: inc.status,
      description: inc.description,
      triggerLat: inc.triggerLat ? Number(inc.triggerLat) : null,
      triggerLng: inc.triggerLng ? Number(inc.triggerLng) : null,
      tripSummary: {
        id: inc.trip.id,
        status: inc.trip.status,
        route: `${inc.trip.pickupLabel} → ${inc.trip.dropoffLabel}`,
        createdAt: inc.trip.createdAt,
      },
      createdAt: inc.createdAt,
      resolvedAt: inc.resolvedAt,
    }));
  }

  /**
   * Section 9 Break-Glass Privacy Rule:
   * Security can open individual trip details & full motion trail ONLY via an OPEN/INVESTIGATING
   * incident. Every access writes an immutable row to append-only `audit_logs`.
   */
  async inspectIncidentTrip(
    actor: AuthenticatedUser,
    incidentId: string,
    dto: InspectIncidentTripDto,
    ipAddress?: string,
  ) {
    const incident = await this.prisma.incident.findUnique({
      where: { id: incidentId },
      include: {
        trip: {
          include: {
            student: {
              select: {
                id: true,
                fullName: true,
                email: true,
                phone: true,
                studentProfile: { select: { faculty: true, idType: true, idNumber: true } },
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
            motionLogs: {
              orderBy: { recordedAt: 'asc' },
            },
          },
        },
      },
    });

    if (!incident) throw new NotFoundException('Incident not found');
    if (incident.status === IncidentStatus.RESOLVED) {
      throw new ForbiddenException(
        'Break-glass inspection is locked on resolved incidents. Reopen the incident if required.',
      );
    }

    // Write append-only audit row BEFORE returning any private trip data
    await this.auditLog.record({
      actorUserId: actor.id,
      action: 'BREAK_GLASS_TRIP_INSPECTED',
      tripId: incident.tripId,
      incidentId: incident.id,
      reason: dto.reason.trim(),
      ipAddress,
    });

    const trip = incident.trip;
    return {
      incident: {
        id: incident.id,
        severity: incident.severity,
        status: incident.status,
        description: incident.description,
        triggerLat: incident.triggerLat ? Number(incident.triggerLat) : null,
        triggerLng: incident.triggerLng ? Number(incident.triggerLng) : null,
        createdAt: incident.createdAt,
      },
      trip: {
        id: trip.id,
        status: trip.status,
        pickupLabel: trip.pickupLabel,
        pickupLat: Number(trip.pickupLat),
        pickupLng: Number(trip.pickupLng),
        dropoffLabel: trip.dropoffLabel,
        dropoffLat: Number(trip.dropoffLat),
        dropoffLng: Number(trip.dropoffLng),
        fareKobo: Number(trip.fareKobo),
        paymentMethod: trip.paymentMethod,
        pinVerifiedAt: trip.pinVerifiedAt,
        startedAt: trip.startedAt,
        completedAt: trip.completedAt,
        student: trip.student,
        biker: trip.biker,
      },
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

  async updateIncidentStatus(
    actor: AuthenticatedUser,
    incidentId: string,
    dto: UpdateIncidentStatusDto,
    ipAddress?: string,
  ) {
    const existing = await this.prisma.incident.findUnique({ where: { id: incidentId } });
    if (!existing) throw new NotFoundException('Incident not found');
    if (dto.status === IncidentStatus.OPEN) {
      throw new BadRequestException('Use INVESTIGATING or RESOLVED');
    }

    const updated = await this.prisma.incident.update({
      where: { id: incidentId },
      data: {
        status: dto.status,
        resolvedByUserId: dto.status === IncidentStatus.RESOLVED ? actor.id : null,
        resolutionNote: dto.resolutionNote.trim(),
        resolvedAt: dto.status === IncidentStatus.RESOLVED ? new Date() : null,
      },
    });

    await this.auditLog.record({
      actorUserId: actor.id,
      action: `INCIDENT_${dto.status}`,
      tripId: updated.tripId,
      incidentId: updated.id,
      reason: dto.resolutionNote.trim(),
      ipAddress,
    });

    this.dispatchGateway.notifyChanged(['incidents', 'overview']);

    return updated;
  }

  async listAuditLogs(limit = 100) {
    const safeLimit = Math.min(Math.max(limit, 1), 250);
    const rows = await this.prisma.auditLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: safeLimit,
    });

    return rows.map((row) => ({
      id: row.id.toString(),
      actorUserId: row.actorUserId,
      action: row.action,
      tripId: row.tripId,
      incidentId: row.incidentId,
      targetUserId: row.targetUserId,
      reason: row.reason,
      ipAddress: row.ipAddress,
      createdAt: row.createdAt,
    }));
  }
}
