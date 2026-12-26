import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  GateDirection,
  QrTagStatus,
  UserRole,
  UserStatus,
  VerificationStatus,
} from '@prisma/client';
import * as crypto from 'crypto';
import { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DispatchGateway } from '../dispatch/dispatch.gateway';
import { FileStorageService } from '../files/file-storage.service';
import {
  AssignQrTagDto,
  RecordGateLogDto,
  RevokeQrTagDto,
  UpdateGateOfficerProfileDto,
} from './dto/gate-qr.dto';

@Injectable()
export class GateQrService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly fileStorage: FileStorageService,
    private readonly dispatchGateway: DispatchGateway,
  ) {}

  async generateBatch(actor: AuthenticatedUser, count: number, batchNameInput?: string) {
    const [existingCount, existingBatches] = await Promise.all([
      this.prisma.bikerQrTag.count(),
      this.prisma.bikerQrTag.findMany({
        where: { batchCode: { not: null } },
        distinct: ['batchCode'],
        select: { batchCode: true },
      }),
    ]);

    const nextBatchSeq = existingBatches.length + 1;
    const batchCode = `BATCH-${String(nextBatchSeq).padStart(3, '0')}`;
    const batchName = batchNameInput?.trim() || `Batch ${String(nextBatchSeq).padStart(3, '0')}`;

    const created: Array<{
      id: string;
      batchCode: string | null;
      batchName: string | null;
      code: string;
      qrToken: string;
      status: QrTagStatus;
    }> = [];

    for (let i = 0; i < count; i++) {
      const seq = existingCount + i + 1;
      const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
      const code = `FUD-QR-${String(seq).padStart(4, '0')}-${suffix}`;
      const qrToken = `fudqr_${crypto.randomBytes(18).toString('hex')}`;
      const tag = await this.prisma.bikerQrTag.create({
        data: {
          batchCode,
          batchName,
          code,
          qrToken,
          status: QrTagStatus.UNASSIGNED,
          createdByUserId: actor.id,
        },
        select: { id: true, batchCode: true, batchName: true, code: true, qrToken: true, status: true },
      });
      created.push(tag);
    }

    await this.auditLog.record({
      actorUserId: actor.id,
      action: 'QR_TAGS_GENERATED',
      reason: `Generated ${count} campus biker QR sticker tags in ${batchCode} (${batchName})`,
    });

    this.dispatchGateway.notifyChanged(['gate-qr', 'overview']);
    return { batchCode, batchName, generatedCount: created.length, tags: created };
  }

  async listTags(params?: { status?: QrTagStatus; query?: string; batchCode?: string }) {
    const q = params?.query?.trim();
    const batchCode = params?.batchCode?.trim();
    const where: Record<string, unknown> = {};
    if (params?.status) where.status = params.status;
    if (batchCode) where.batchCode = batchCode;
    if (q) {
      where.OR = [
        { code: { contains: q } },
        { batchCode: { contains: q } },
        { batchName: { contains: q } },
        { biker: { fullName: { contains: q } } },
        { biker: { phone: { contains: q } } },
        { biker: { bikerProfile: { plateNumber: { contains: q } } } },
        { biker: { bikerProfile: { ninNumber: { contains: q } } } },
      ];
    }

    const [tags, allBatchRows, total, unassigned, assigned, revoked] = await Promise.all([
      this.prisma.bikerQrTag.findMany({
        where,
        include: {
          biker: {
            select: {
              id: true,
              fullName: true,
              phone: true,
              email: true,
              status: true,
              bikerProfile: {
                select: {
                  plateNumber: true,
                  securityBadgeNo: true,
                  ninNumber: true,
                  verificationStatus: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 250,
      }),
      this.prisma.bikerQrTag.findMany({
        select: {
          batchCode: true,
          batchName: true,
          status: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.bikerQrTag.count(),
      this.prisma.bikerQrTag.count({ where: { status: QrTagStatus.UNASSIGNED } }),
      this.prisma.bikerQrTag.count({ where: { status: QrTagStatus.ASSIGNED } }),
      this.prisma.bikerQrTag.count({ where: { status: QrTagStatus.REVOKED } }),
    ]);

    const batchMap = new Map<
      string,
      {
        batchCode: string;
        batchName: string;
        total: number;
        unassigned: number;
        assigned: number;
        revoked: number;
        createdAt: Date;
      }
    >();

    for (const row of allBatchRows) {
      const code = row.batchCode ?? 'BATCH-001';
      const name = row.batchName ?? code;
      const existing = batchMap.get(code) ?? {
        batchCode: code,
        batchName: name,
        total: 0,
        unassigned: 0,
        assigned: 0,
        revoked: 0,
        createdAt: row.createdAt,
      };
      existing.total += 1;
      if (row.status === QrTagStatus.UNASSIGNED) existing.unassigned += 1;
      else if (row.status === QrTagStatus.ASSIGNED) existing.assigned += 1;
      else if (row.status === QrTagStatus.REVOKED) existing.revoked += 1;
      if (row.createdAt > existing.createdAt) existing.createdAt = row.createdAt;
      batchMap.set(code, existing);
    }

    const batches = Array.from(batchMap.values()).sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );

    return {
      summary: { total, unassigned, assigned, revoked },
      batches,
      tags: tags.map((t) => ({
        id: t.id,
        batchCode: t.batchCode ?? 'BATCH-001',
        batchName: t.batchName ?? t.batchCode ?? 'Batch 001',
        code: t.code,
        qrToken: t.qrToken,
        status: t.status,
        assignedAt: t.assignedAt,
        revokedReason: t.revokedReason,
        createdAt: t.createdAt,
        biker: t.biker
          ? {
              id: t.biker.id,
              fullName: t.biker.fullName,
              phone: t.biker.phone,
              email: t.biker.email,
              status: t.biker.status,
              plateNumber: t.biker.bikerProfile?.plateNumber ?? null,
              securityBadgeNo: t.biker.bikerProfile?.securityBadgeNo ?? null,
              ninNumber: t.biker.bikerProfile?.ninNumber ?? null,
              verificationStatus: t.biker.bikerProfile?.verificationStatus ?? null,
            }
          : null,
      })),
    };
  }

  async searchBikers(query?: string) {
    const q = query?.trim();
    const bikers = await this.prisma.user.findMany({
      where: {
        role: UserRole.BIKER,
        ...(q
          ? {
              OR: [
                { fullName: { contains: q } },
                { phone: { contains: q } },
                { email: { contains: q } },
                { bikerProfile: { plateNumber: { contains: q } } },
                { bikerProfile: { ninNumber: { contains: q } } },
                { bikerProfile: { securityBadgeNo: { contains: q } } },
              ],
            }
          : {}),
      },
      include: {
        bikerProfile: true,
        bikerQrTags: {
          where: { status: QrTagStatus.ASSIGNED },
          select: { id: true, code: true, assignedAt: true },
          take: 1,
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });

    return bikers.map((u) => ({
      id: u.id,
      fullName: u.fullName ?? 'Unnamed Biker',
      email: u.email,
      phone: u.phone,
      status: u.status,
      plateNumber: u.bikerProfile?.plateNumber ?? null,
      ninNumber: u.bikerProfile?.ninNumber ?? null,
      securityBadgeNo: u.bikerProfile?.securityBadgeNo ?? null,
      verificationStatus: u.bikerProfile?.verificationStatus ?? VerificationStatus.UNSUBMITTED,
      ratingAvg: Number(u.bikerProfile?.ratingAvg ?? 5),
      completedTripsCount: u.bikerProfile?.completedTripsCount ?? 0,
      activeQrTag: u.bikerQrTags[0] ?? null,
    }));
  }

  async assignTag(actor: AuthenticatedUser, tagId: string, dto: AssignQrTagDto) {
    const tag = await this.prisma.bikerQrTag.findUnique({ where: { id: tagId } });
    if (!tag) throw new NotFoundException('QR tag not found');
    if (tag.status !== QrTagStatus.UNASSIGNED) {
      throw new ConflictException(`QR tag ${tag.code} is already ${tag.status.toLowerCase()}`);
    }

    const biker = await this.prisma.user.findFirst({
      where: { id: dto.bikerUserId, role: UserRole.BIKER },
      include: { bikerProfile: true },
    });
    if (!biker) throw new NotFoundException('Biker account not found');

    const existingActive = await this.prisma.bikerQrTag.findFirst({
      where: { bikerUserId: biker.id, status: QrTagStatus.ASSIGNED },
    });
    if (existingActive) {
      if (!dto.replaceExisting) {
        throw new ConflictException(
          `Biker already has active QR tag ${existingActive.code}. Pass replaceExisting=true to replace it.`,
        );
      }
      await this.prisma.bikerQrTag.update({
        where: { id: existingActive.id },
        data: {
          status: QrTagStatus.REVOKED,
          revokedReason: `Replaced by ${tag.code}`,
        },
      });
    }

    const updated = await this.prisma.bikerQrTag.update({
      where: { id: tag.id },
      data: {
        status: QrTagStatus.ASSIGNED,
        bikerUserId: biker.id,
        assignedByUserId: actor.id,
        assignedAt: new Date(),
      },
    });

    await this.auditLog.record({
      actorUserId: actor.id,
      targetUserId: biker.id,
      action: 'QR_TAG_ASSIGNED',
      reason: `Linked QR ${tag.code} to biker ${biker.fullName ?? biker.email} (${biker.bikerProfile?.plateNumber ?? 'no plate'})`,
    });

    this.dispatchGateway.notifyChanged(['gate-qr', 'overview']);
    return {
      id: updated.id,
      code: updated.code,
      status: updated.status,
      bikerUserId: biker.id,
      assignedAt: updated.assignedAt,
    };
  }

  async revokeTag(actor: AuthenticatedUser, tagId: string, dto: RevokeQrTagDto) {
    const tag = await this.prisma.bikerQrTag.findUnique({ where: { id: tagId } });
    if (!tag) throw new NotFoundException('QR tag not found');

    const updated = await this.prisma.bikerQrTag.update({
      where: { id: tag.id },
      data: {
        status: QrTagStatus.REVOKED,
        revokedReason: dto.reason.trim(),
      },
    });

    await this.auditLog.record({
      actorUserId: actor.id,
      targetUserId: tag.bikerUserId ?? undefined,
      action: 'QR_TAG_REVOKED',
      reason: `Revoked QR ${tag.code}: ${dto.reason.trim()}`,
    });

    this.dispatchGateway.notifyChanged(['gate-qr', 'overview']);
    return { id: updated.id, code: updated.code, status: updated.status };
  }

  async scanQrTag(codeOrToken: string) {
    const cleaned = codeOrToken.trim();
    const tag = await this.prisma.bikerQrTag.findFirst({
      where: {
        OR: [{ qrToken: cleaned }, { code: cleaned.toUpperCase() }],
      },
      include: {
        biker: {
          include: { bikerProfile: true },
        },
      },
    });

    if (!tag) {
      throw new NotFoundException('QR sticker is not recognized in the FUD Security registry');
    }

    let clearance:
      | 'CLEARED'
      | 'BLOCKED_SUSPENDED'
      | 'UNVERIFIED'
      | 'UNASSIGNED'
      | 'REVOKED' = 'UNASSIGNED';

    if (tag.status === QrTagStatus.REVOKED) {
      clearance = 'REVOKED';
    } else if (!tag.biker) {
      clearance = 'UNASSIGNED';
    } else if (tag.biker.status !== UserStatus.ACTIVE) {
      clearance = 'BLOCKED_SUSPENDED';
    } else if (tag.biker.bikerProfile?.verificationStatus !== VerificationStatus.VERIFIED) {
      clearance = 'UNVERIFIED';
    } else {
      clearance = 'CLEARED';
    }

    const lastGateLog = tag.bikerUserId
      ? await this.prisma.bikerGateLog.findFirst({
          where: { bikerUserId: tag.bikerUserId },
          orderBy: { scannedAt: 'desc' },
          include: { scannedBy: { select: { fullName: true, email: true } } },
        })
      : null;

    const suggestedDirection: GateDirection =
      lastGateLog?.direction === GateDirection.ENTRY ? GateDirection.EXIT : GateDirection.ENTRY;

    const profile = tag.biker?.bikerProfile;
    const ninPhotoUrl = profile?.ninPhotoKey
      ? this.fileStorage.createSignedUrl(profile.ninPhotoKey, 600).url
      : null;
    const papersPhotoUrl = profile?.papersPhotoKey
      ? this.fileStorage.createSignedUrl(profile.papersPhotoKey, 600).url
      : null;
    const clearancePhotoUrl = profile?.clearancePhotoKey
      ? this.fileStorage.createSignedUrl(profile.clearancePhotoKey, 600).url
      : null;

    return {
      clearance,
      tag: {
        id: tag.id,
        code: tag.code,
        status: tag.status,
        revokedReason: tag.revokedReason,
        assignedAt: tag.assignedAt,
      },
      biker: tag.biker
        ? {
            id: tag.biker.id,
            fullName: tag.biker.fullName ?? 'Verified Biker',
            phone: tag.biker.phone,
            email: tag.biker.email,
            status: tag.biker.status,
            plateNumber: profile?.plateNumber ?? null,
            securityBadgeNo: profile?.securityBadgeNo ?? null,
            ninNumber: profile?.ninNumber ?? null,
            verificationStatus: profile?.verificationStatus ?? VerificationStatus.UNSUBMITTED,
            ratingAvg: Number(profile?.ratingAvg ?? 5),
            completedTripsCount: profile?.completedTripsCount ?? 0,
            ninPhotoUrl,
            papersPhotoUrl,
            clearancePhotoUrl,
          }
        : null,
      lastGateLog: lastGateLog
        ? {
            id: lastGateLog.id,
            direction: lastGateLog.direction,
            gateName: lastGateLog.gateName,
            scannedAt: lastGateLog.scannedAt,
            officerName: lastGateLog.scannedBy.fullName ?? lastGateLog.scannedBy.email,
          }
        : null,
      suggestedDirection,
    };
  }

  async recordGateLog(actor: AuthenticatedUser, dto: RecordGateLogDto) {
    const cleaned = dto.codeOrToken.trim();
    const tag = await this.prisma.bikerQrTag.findFirst({
      where: { OR: [{ qrToken: cleaned }, { code: cleaned.toUpperCase() }] },
      include: { biker: { include: { bikerProfile: true } } },
    });
    if (!tag || !tag.bikerUserId || !tag.biker) {
      throw new BadRequestException('QR tag must be linked to a biker before logging gate access');
    }
    if (tag.status !== QrTagStatus.ASSIGNED) {
      throw new BadRequestException(`Cannot log gate access: QR tag is ${tag.status}`);
    }

    const log = await this.prisma.bikerGateLog.create({
      data: {
        qrTagId: tag.id,
        bikerUserId: tag.bikerUserId,
        direction: dto.direction,
        gateName: dto.gateName.trim(),
        scannedByUserId: actor.id,
        note: dto.note?.trim() || null,
      },
    });

    this.dispatchGateway.notifyChanged(['gate-qr', 'overview']);
    return {
      id: log.id,
      direction: log.direction,
      gateName: log.gateName,
      scannedAt: log.scannedAt,
      bikerName: tag.biker.fullName ?? tag.biker.email,
      plateNumber: tag.biker.bikerProfile?.plateNumber ?? null,
      qrCode: tag.code,
    };
  }

  async listGateLogs(params?: { direction?: GateDirection; limit?: number }) {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const [logs, entriesToday, exitsToday, latestPerBiker] = await Promise.all([
      this.prisma.bikerGateLog.findMany({
        where: params?.direction ? { direction: params.direction } : undefined,
        include: {
          qrTag: { select: { code: true } },
          biker: {
            select: {
              id: true,
              fullName: true,
              phone: true,
              bikerProfile: { select: { plateNumber: true, securityBadgeNo: true } },
            },
          },
          scannedBy: { select: { fullName: true, email: true } },
        },
        orderBy: { scannedAt: 'desc' },
        take: params?.limit ?? 80,
      }),
      this.prisma.bikerGateLog.count({
        where: { direction: GateDirection.ENTRY, scannedAt: { gte: startOfToday } },
      }),
      this.prisma.bikerGateLog.count({
        where: { direction: GateDirection.EXIT, scannedAt: { gte: startOfToday } },
      }),
      this.prisma.bikerGateLog.findMany({
        orderBy: { scannedAt: 'desc' },
        select: { bikerUserId: true, direction: true },
        take: 1000,
      }),
    ]);

    const seen = new Set<string>();
    let currentlyInsideCount = 0;
    for (const row of latestPerBiker) {
      if (seen.has(row.bikerUserId)) continue;
      seen.add(row.bikerUserId);
      if (row.direction === GateDirection.ENTRY) currentlyInsideCount += 1;
    }

    return {
      summary: {
        entriesToday,
        exitsToday,
        currentlyInsideCount,
      },
      logs: logs.map((l) => ({
        id: l.id,
        direction: l.direction,
        gateName: l.gateName,
        scannedAt: l.scannedAt,
        note: l.note,
        qrCode: l.qrTag.code,
        bikerId: l.biker.id,
        bikerName: l.biker.fullName ?? 'Verified Biker',
        bikerPhone: l.biker.phone,
        plateNumber: l.biker.bikerProfile?.plateNumber ?? null,
        securityBadgeNo: l.biker.bikerProfile?.securityBadgeNo ?? null,
        officerName: l.scannedBy.fullName ?? l.scannedBy.email,
      })),
    };
  }

  async updateGateOfficerProfile(actor: AuthenticatedUser, dto: UpdateGateOfficerProfileDto) {
    const updated = await this.prisma.user.update({
      where: { id: actor.id },
      data: {
        fullName: dto.fullName.trim(),
        phone: dto.phone.trim(),
      },
      select: {
        id: true,
        email: true,
        fullName: true,
        phone: true,
        role: true,
        status: true,
        pinHash: true,
      },
    });
    return {
      id: updated.id,
      email: updated.email,
      fullName: updated.fullName,
      phone: updated.phone,
      role: updated.role,
      status: updated.status,
      hasPin: Boolean(updated.pinHash),
    };
  }
}
