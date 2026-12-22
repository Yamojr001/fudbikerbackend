import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditLogService } from '../../common/services/audit-log.service';
import { haversineDistanceMeters, isPointInPolygon } from '../../common/utils/geo.util';
import { PrismaService } from '../../prisma/prisma.service';
import {
  BulkUpsertFaresDto,
  CreateCampusPlaceDto,
  CreateCampusZoneDto,
  LatLngPointDto,
  UpdateCampusPlaceDto,
  UpdateCampusZoneDto,
} from './dto/places.dto';

export const FLAT_APP_FEE_KOBO = 1000; // ₦10 deducted from biker's money

@Injectable()
export class PlacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
  ) {}

  async listZones(includeInactive = false) {
    const zones = await this.prisma.campusZone.findMany({
      where: includeInactive ? undefined : { isActive: true },
      orderBy: { name: 'asc' },
      include: { _count: { select: { places: true } } },
    });

    return zones.map((zone) => this.serializeZone(zone));
  }

  async createZone(actorUserId: string, dto: CreateCampusZoneDto, ipAddress?: string) {
    try {
      const created = await this.prisma.campusZone.create({
        data: {
          code: dto.code.trim().toUpperCase(),
          name: dto.name.trim(),
          centerLat: dto.centerLat.toFixed(7),
          centerLng: dto.centerLng.toFixed(7),
          radiusMeters: dto.radiusMeters ?? 180,
          polygonJson: dto.polygon ? (dto.polygon as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
          createdById: actorUserId,
        },
      });

      await this.auditLog.record({
        actorUserId,
        action: 'CAMPUS_ZONE_CREATED',
        reason: `Created zone ${created.code} (${created.name})`,
        ipAddress,
      });

      return this.serializeZone(created);
    } catch (error: unknown) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new ConflictException('A campus zone with this code or name already exists');
      }
      throw error;
    }
  }

  async updateZone(
    actorUserId: string,
    zoneId: string,
    dto: UpdateCampusZoneDto,
    ipAddress?: string,
  ) {
    const existing = await this.prisma.campusZone.findUnique({ where: { id: zoneId } });
    if (!existing) throw new NotFoundException('Campus zone not found');

    const updated = await this.prisma.campusZone.update({
      where: { id: zoneId },
      data: {
        name: dto.name?.trim(),
        centerLat: dto.centerLat !== undefined ? dto.centerLat.toFixed(7) : undefined,
        centerLng: dto.centerLng !== undefined ? dto.centerLng.toFixed(7) : undefined,
        radiusMeters: dto.radiusMeters,
        polygonJson:
          dto.polygon !== undefined
            ? (dto.polygon as unknown as Prisma.InputJsonValue)
            : undefined,
        isActive: dto.isActive,
      },
    });

    await this.auditLog.record({
      actorUserId,
      action: 'CAMPUS_ZONE_UPDATED',
      reason: `Updated zone ${updated.code}`,
      ipAddress,
    });

    return this.serializeZone(updated);
  }

  async listPlaces(options?: { q?: string; quickOnly?: boolean; includeInactive?: boolean }) {
    const places = await this.prisma.campusPlace.findMany({
      where: {
        isActive: options?.includeInactive ? undefined : true,
        isQuickPick: options?.quickOnly ? true : undefined,
        zone: options?.includeInactive ? undefined : { isActive: true },
      },
      include: {
        zone: {
          select: { id: true, code: true, name: true },
        },
      },
      orderBy: [{ isQuickPick: 'desc' }, { name: 'asc' }],
    });

    const query = options?.q?.trim().toLowerCase();
    const filtered = query
      ? places.filter((place) => {
          const aliases = this.parseAliases(place.aliasesJson);
          return (
            place.name.toLowerCase().includes(query) ||
            place.zone.name.toLowerCase().includes(query) ||
            aliases.some((alias) => alias.toLowerCase().includes(query))
          );
        })
      : places;

    return filtered.map((place) => this.serializePlace(place));
  }

  async createPlace(actorUserId: string, dto: CreateCampusPlaceDto, ipAddress?: string) {
    const zone = await this.prisma.campusZone.findUnique({ where: { id: dto.zoneId } });
    if (!zone) throw new NotFoundException('Target pricing zone not found');

    try {
      const created = await this.prisma.campusPlace.create({
        data: {
          zoneId: dto.zoneId,
          name: dto.name.trim(),
          category: dto.category,
          lat: dto.lat.toFixed(7),
          lng: dto.lng.toFixed(7),
          aliasesJson: dto.aliases ? (dto.aliases as unknown as Prisma.InputJsonValue) : [],
          isQuickPick: dto.isQuickPick ?? false,
          createdById: actorUserId,
        },
        include: { zone: { select: { id: true, code: true, name: true } } },
      });

      await this.auditLog.record({
        actorUserId,
        action: 'CAMPUS_PLACE_CREATED',
        reason: `Added place "${created.name}" (${created.lat}, ${created.lng}) in zone ${zone.code}`,
        ipAddress,
      });

      return this.serializePlace(created);
    } catch (error: unknown) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new ConflictException('A place with this name already exists in the selected zone');
      }
      throw error;
    }
  }

  async updatePlace(
    actorUserId: string,
    placeId: string,
    dto: UpdateCampusPlaceDto,
    ipAddress?: string,
  ) {
    const existing = await this.prisma.campusPlace.findUnique({ where: { id: placeId } });
    if (!existing) throw new NotFoundException('Campus place not found');

    if (dto.zoneId) {
      const zone = await this.prisma.campusZone.findUnique({ where: { id: dto.zoneId } });
      if (!zone) throw new NotFoundException('Target pricing zone not found');
    }

    const updated = await this.prisma.campusPlace.update({
      where: { id: placeId },
      data: {
        zoneId: dto.zoneId,
        name: dto.name?.trim(),
        category: dto.category,
        lat: dto.lat !== undefined ? dto.lat.toFixed(7) : undefined,
        lng: dto.lng !== undefined ? dto.lng.toFixed(7) : undefined,
        aliasesJson:
          dto.aliases !== undefined
            ? (dto.aliases as unknown as Prisma.InputJsonValue)
            : undefined,
        isQuickPick: dto.isQuickPick,
        isActive: dto.isActive,
      },
      include: { zone: { select: { id: true, code: true, name: true } } },
    });

    await this.auditLog.record({
      actorUserId,
      action: 'CAMPUS_PLACE_UPDATED',
      reason: `Updated place "${updated.name}" (${updated.lat}, ${updated.lng})`,
      ipAddress,
    });

    return this.serializePlace(updated);
  }

  async disablePlace(actorUserId: string, placeId: string, ipAddress?: string) {
    const existing = await this.prisma.campusPlace.findUnique({ where: { id: placeId } });
    if (!existing) throw new NotFoundException('Campus place not found');

    await this.prisma.campusPlace.update({
      where: { id: placeId },
      data: { isActive: false },
    });

    await this.auditLog.record({
      actorUserId,
      action: 'CAMPUS_PLACE_DISABLED',
      reason: `Disabled place "${existing.name}"`,
      ipAddress,
    });

    return { id: placeId, isActive: false };
  }

  async findNearestCampusPlace(lat: number, lng: number) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw new BadRequestException('Valid numeric lat and lng coordinates are required');
    }

    const [zones, places] = await Promise.all([
      this.prisma.campusZone.findMany({ where: { isActive: true } }),
      this.prisma.campusPlace.findMany({
        where: { isActive: true, zone: { isActive: true } },
        include: { zone: { select: { id: true, code: true, name: true } } },
      }),
    ]);

    if (places.length === 0) {
      throw new NotFoundException('No active campus places configured');
    }

    // 1. Check polygon containment first for sub-meter campus zone matching
    let matchedZone = zones.find((zone) => {
      const polygon = this.parsePolygon(zone.polygonJson);
      return polygon ? isPointInPolygon(lat, lng, polygon) : false;
    });

    // 2. Find nearest active campus place using Haversine distance
    let nearestPlace = places[0];
    let minDistance = haversineDistanceMeters(lat, lng, Number(places[0].lat), Number(places[0].lng));

    for (let i = 1; i < places.length; i++) {
      const dist = haversineDistanceMeters(lat, lng, Number(places[i].lat), Number(places[i].lng));
      if (dist < minDistance) {
        minDistance = dist;
        nearestPlace = places[i];
      }
    }

    // 3. Fallback zone: containing radius or nearest place's zone
    if (!matchedZone) {
      matchedZone =
        zones.find(
          (zone) =>
            haversineDistanceMeters(lat, lng, Number(zone.centerLat), Number(zone.centerLng)) <=
            zone.radiusMeters,
        ) ?? zones.find((zone) => zone.id === nearestPlace.zoneId);
    }

    return {
      place: this.serializePlace(nearestPlace),
      zone: matchedZone ? this.serializeZone(matchedZone) : null,
      distanceMeters: Math.round(minDistance * 10) / 10,
      insideCampusBounds: minDistance <= 2500,
    };
  }

  async listFareMatrix() {
    const fares = await this.prisma.zoneFare.findMany({
      include: {
        originZone: { select: { id: true, code: true, name: true } },
        destinationZone: { select: { id: true, code: true, name: true } },
      },
      orderBy: [{ originZone: { name: 'asc' } }, { destinationZone: { name: 'asc' } }],
    });

    return fares.map((fare) => this.serializeFare(fare));
  }

  async bulkUpsertFares(actorUserId: string, dto: BulkUpsertFaresDto, ipAddress?: string) {
    const results = await this.prisma.$transaction(async (tx) => {
      const saved = [];
      for (const item of dto.fares) {
        if (item.originZoneId === item.destinationZoneId) {
          throw new BadRequestException('Origin and destination zone must be different');
        }

        const pairs: Array<[string, string]> =
          item.symmetric === false
            ? [[item.originZoneId, item.destinationZoneId]]
            : [
                [item.originZoneId, item.destinationZoneId],
                [item.destinationZoneId, item.originZoneId],
              ];

        for (const [originZoneId, destinationZoneId] of pairs) {
          const fare = await tx.zoneFare.upsert({
            where: {
              originZoneId_destinationZoneId: { originZoneId, destinationZoneId },
            },
            update: {
              fareKobo: BigInt(item.fareKobo),
              estMinutes: item.estMinutes,
              updatedById: actorUserId,
            },
            create: {
              originZoneId,
              destinationZoneId,
              fareKobo: BigInt(item.fareKobo),
              estMinutes: item.estMinutes,
              updatedById: actorUserId,
            },
            include: {
              originZone: { select: { id: true, code: true, name: true } },
              destinationZone: { select: { id: true, code: true, name: true } },
            },
          });
          saved.push(fare);
        }
      }
      return saved;
    });

    await this.auditLog.record({
      actorUserId,
      action: 'ZONE_FARES_UPDATED',
      reason: `Updated ${dto.fares.length} zone fare rule(s)`,
      ipAddress,
    });

    return results.map((fare) => this.serializeFare(fare));
  }

  async getFareQuote(params: {
    originZoneId?: string;
    destinationZoneId?: string;
    originPlaceId?: string;
    destinationPlaceId?: string;
  }) {
    let originZoneId = params.originZoneId;
    let destinationZoneId = params.destinationZoneId;

    if (!originZoneId && params.originPlaceId) {
      const place = await this.prisma.campusPlace.findUnique({
        where: { id: params.originPlaceId },
      });
      if (!place) throw new NotFoundException('Origin place not found');
      originZoneId = place.zoneId;
    }

    if (!destinationZoneId && params.destinationPlaceId) {
      const place = await this.prisma.campusPlace.findUnique({
        where: { id: params.destinationPlaceId },
      });
      if (!place) throw new NotFoundException('Destination place not found');
      destinationZoneId = place.zoneId;
    }

    if (!originZoneId || !destinationZoneId) {
      throw new BadRequestException('Origin and destination zone or place IDs are required');
    }

    if (originZoneId === destinationZoneId) {
      // Short intra-zone campus hop defaults to minimum base fare ₦100 (10000 kobo)
      const fareKobo = 10_000;
      return {
        originZoneId,
        destinationZoneId,
        fareKobo,
        studentTotalKobo: fareKobo,
        appFeeKobo: FLAT_APP_FEE_KOBO,
        bikerNetWalletKobo: fareKobo - FLAT_APP_FEE_KOBO,
        estMinutes: 2,
        feeModel: 'BIKER_CHARGED',
      };
    }

    const fare = await this.prisma.zoneFare.findUnique({
      where: {
        originZoneId_destinationZoneId: { originZoneId, destinationZoneId },
      },
      include: {
        originZone: { select: { id: true, code: true, name: true } },
        destinationZone: { select: { id: true, code: true, name: true } },
      },
    });

    if (!fare) {
      throw new NotFoundException('No fixed fare configured between these campus zones');
    }

    const fareKobo = Number(fare.fareKobo);
    return {
      originZone: fare.originZone,
      destinationZone: fare.destinationZone,
      fareKobo,
      studentTotalKobo: fareKobo,
      appFeeKobo: FLAT_APP_FEE_KOBO,
      bikerNetWalletKobo: fareKobo - FLAT_APP_FEE_KOBO,
      estMinutes: fare.estMinutes,
      feeModel: 'BIKER_CHARGED',
    };
  }

  private parseAliases(json: Prisma.JsonValue | null): string[] {
    if (!Array.isArray(json)) return [];
    return json.filter((item): item is string => typeof item === 'string');
  }

  private parsePolygon(json: Prisma.JsonValue | null): LatLngPointDto[] | null {
    if (!Array.isArray(json)) return null;
    const pts = json.filter(
      (pt): pt is { lat: number; lng: number } =>
        typeof pt === 'object' &&
        pt !== null &&
        typeof (pt as { lat?: unknown }).lat === 'number' &&
        typeof (pt as { lng?: unknown }).lng === 'number',
    );
    return pts.length >= 3 ? pts : null;
  }

  private serializeZone(zone: {
    id: string;
    code: string;
    name: string;
    centerLat: Prisma.Decimal;
    centerLng: Prisma.Decimal;
    radiusMeters: number;
    polygonJson: Prisma.JsonValue | null;
    isActive: boolean;
    updatedAt: Date;
    _count?: { places: number };
  }) {
    return {
      id: zone.id,
      code: zone.code,
      name: zone.name,
      centerLat: Number(zone.centerLat),
      centerLng: Number(zone.centerLng),
      radiusMeters: zone.radiusMeters,
      polygon: this.parsePolygon(zone.polygonJson),
      isActive: zone.isActive,
      placesCount: zone._count?.places,
      updatedAt: zone.updatedAt,
    };
  }

  private serializePlace(place: {
    id: string;
    zoneId: string;
    name: string;
    category: string;
    aliasesJson: Prisma.JsonValue | null;
    lat: Prisma.Decimal;
    lng: Prisma.Decimal;
    isQuickPick: boolean;
    isActive: boolean;
    updatedAt: Date;
    zone?: { id: string; code: string; name: string };
  }) {
    return {
      id: place.id,
      zoneId: place.zoneId,
      zone: place.zone,
      name: place.name,
      category: place.category,
      aliases: this.parseAliases(place.aliasesJson),
      lat: Number(place.lat),
      lng: Number(place.lng),
      isQuickPick: place.isQuickPick,
      isActive: place.isActive,
      updatedAt: place.updatedAt,
    };
  }

  private serializeFare(fare: {
    id: string;
    originZoneId: string;
    destinationZoneId: string;
    fareKobo: bigint;
    estMinutes: number;
    updatedAt: Date;
    originZone?: { id: string; code: string; name: string };
    destinationZone?: { id: string; code: string; name: string };
  }) {
    const fareKobo = Number(fare.fareKobo);
    return {
      id: fare.id,
      originZoneId: fare.originZoneId,
      destinationZoneId: fare.destinationZoneId,
      originZone: fare.originZone,
      destinationZone: fare.destinationZone,
      fareKobo,
      appFeeKobo: FLAT_APP_FEE_KOBO,
      bikerNetWalletKobo: fareKobo - FLAT_APP_FEE_KOBO,
      estMinutes: fare.estMinutes,
      updatedAt: fare.updatedAt,
    };
  }
}
