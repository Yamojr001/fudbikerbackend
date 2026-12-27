import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CampusPlaceCategory, Prisma, TripStatus, VehicleType } from '@prisma/client';
import { AuditLogService } from '../../common/services/audit-log.service';
import {
  computePolygonAreaSqMeters,
  computePolygonBounds,
  haversineDistanceMeters,
  isPointInPolygon,
} from '../../common/utils/geo.util';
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
      const hasPolygon = Array.isArray(dto.polygon) && dto.polygon.length >= 3;
      const polyBounds = hasPolygon ? computePolygonBounds(dto.polygon!) : null;
      const centerLat = polyBounds ? polyBounds.centerLat : dto.centerLat;
      const centerLng = polyBounds ? polyBounds.centerLng : dto.centerLng;
      const radiusMeters = dto.radiusMeters ?? polyBounds?.radiusMeters ?? 180;

      const created = await this.prisma.campusZone.create({
        data: {
          code: dto.code.trim().toUpperCase(),
          name: dto.name.trim(),
          centerLat: centerLat.toFixed(7),
          centerLng: centerLng.toFixed(7),
          radiusMeters,
          polygonJson: hasPolygon
            ? (dto.polygon as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
          createdById: actorUserId,
        },
      });

      // Automatically register a default center CampusPlace so every new Circle/Polygon
      // zone immediately appears in Places Directory and Student pickup/drop-off pickers.
      await this.prisma.campusPlace.create({
        data: {
          zoneId: created.id,
          name: created.name,
          category: CampusPlaceCategory.OTHER,
          aliasesJson: [created.code],
          lat: centerLat.toFixed(7),
          lng: centerLng.toFixed(7),
          isQuickPick: true,
          isActive: true,
          createdById: actorUserId,
        },
      });

      await this.auditLog.record({
        actorUserId,
        action: 'CAMPUS_ZONE_CREATED',
        reason: `Created ${hasPolygon ? `polygon (${dto.polygon!.length} pts)` : `circle (${radiusMeters}m)`} zone ${created.code} (${created.name})`,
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

    const hasNewPolygon = Array.isArray(dto.polygon) && dto.polygon.length >= 3;
    const polyBounds = hasNewPolygon ? computePolygonBounds(dto.polygon!) : null;
    const nextCenterLat =
      dto.centerLat !== undefined ? dto.centerLat : polyBounds?.centerLat;
    const nextCenterLng =
      dto.centerLng !== undefined ? dto.centerLng : polyBounds?.centerLng;
    const nextRadius =
      dto.radiusMeters !== undefined ? dto.radiusMeters : polyBounds?.radiusMeters;

    const updated = await this.prisma.campusZone.update({
      where: { id: zoneId },
      data: {
        name: dto.name?.trim(),
        centerLat: nextCenterLat !== undefined ? nextCenterLat.toFixed(7) : undefined,
        centerLng: nextCenterLng !== undefined ? nextCenterLng.toFixed(7) : undefined,
        radiusMeters: nextRadius,
        polygonJson:
          dto.polygon === null
            ? Prisma.JsonNull
            : dto.polygon !== undefined
              ? (dto.polygon as unknown as Prisma.InputJsonValue)
              : undefined,
        isActive: dto.isActive,
      },
    });

    await this.auditLog.record({
      actorUserId,
      action: 'CAMPUS_ZONE_UPDATED',
      reason: `Updated zone ${updated.code} (${hasNewPolygon ? 'POLYGON' : dto.polygon === null ? 'CIRCLE' : 'METADATA'})`,
      ipAddress,
    });

    return this.serializeZone(updated);
  }

  async deleteZone(actorUserId: string, zoneId: string, ipAddress?: string) {
    const existing = await this.prisma.campusZone.findUnique({
      where: { id: zoneId },
      include: { places: { select: { id: true } } },
    });
    if (!existing) throw new NotFoundException('Campus zone not found');

    const placeIds = existing.places.map((p) => p.id);
    const referencedTripsCount = await this.prisma.trip.count({
      where: {
        OR: [
          { originZoneId: zoneId },
          { destinationZoneId: zoneId },
          ...(placeIds.length > 0
            ? [{ originPlaceId: { in: placeIds } }, { destinationPlaceId: { in: placeIds } }]
            : []),
        ],
      },
    });

    if (referencedTripsCount > 0) {
      await this.prisma.$transaction([
        this.prisma.campusZone.update({
          where: { id: zoneId },
          data: { isActive: false },
        }),
        this.prisma.campusPlace.updateMany({
          where: { zoneId },
          data: { isActive: false },
        }),
      ]);

      await this.auditLog.record({
        actorUserId,
        action: 'CAMPUS_ZONE_ARCHIVED',
        reason: `Archived zone ${existing.code} (${existing.name}) because ${referencedTripsCount} historical trip(s) reference it`,
        ipAddress,
      });

      return {
        id: zoneId,
        deleted: false,
        archived: true,
        isActive: false,
        mode: 'ARCHIVED' as const,
      };
    }

    await this.prisma.$transaction([
      this.prisma.zoneFare.deleteMany({
        where: { OR: [{ originZoneId: zoneId }, { destinationZoneId: zoneId }] },
      }),
      this.prisma.campusPlace.deleteMany({ where: { zoneId } }),
      this.prisma.campusZone.delete({ where: { id: zoneId } }),
    ]);

    await this.auditLog.record({
      actorUserId,
      action: 'CAMPUS_ZONE_DELETED',
      reason: `Deleted zone ${existing.code} (${existing.name}) and ${placeIds.length} child place(s)`,
      ipAddress,
    });

    return {
      id: zoneId,
      deleted: true,
      archived: false,
      mode: 'DELETED' as const,
    };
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

    const referencedTripsCount = await this.prisma.trip.count({
      where: { OR: [{ originPlaceId: placeId }, { destinationPlaceId: placeId }] },
    });

    if (referencedTripsCount > 0) {
      await this.prisma.campusPlace.update({
        where: { id: placeId },
        data: { isActive: false },
      });

      await this.auditLog.record({
        actorUserId,
        action: 'CAMPUS_PLACE_DISABLED',
        reason: `Archived place "${existing.name}" (${referencedTripsCount} trip(s) reference it)`,
        ipAddress,
      });

      return { id: placeId, deleted: false, isActive: false, mode: 'ARCHIVED' as const };
    }

    await this.prisma.campusPlace.delete({ where: { id: placeId } });

    await this.auditLog.record({
      actorUserId,
      action: 'CAMPUS_PLACE_DELETED',
      reason: `Deleted place "${existing.name}"`,
      ipAddress,
    });

    return { id: placeId, deleted: true, isActive: false, mode: 'DELETED' as const };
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

    // 1. Check polygon containment first (supports both on-campus & off-campus custom polygons).
    // If nested/overlapping polygons match, prefer the smallest-area polygon.
    const containingPolygons = zones
      .map((zone) => ({ zone, polygon: this.parsePolygon(zone.polygonJson) }))
      .filter(
        (entry): entry is { zone: (typeof zones)[number]; polygon: LatLngPointDto[] } =>
          entry.polygon !== null && isPointInPolygon(lat, lng, entry.polygon),
      )
      .sort(
        (a, b) =>
          computePolygonAreaSqMeters(a.polygon) - computePolygonAreaSqMeters(b.polygon),
      );

    let matchedZone: (typeof zones)[number] | undefined = containingPolygons[0]?.zone;
    let matchedInsideExplicitZone = Boolean(matchedZone);

    // 2. If not inside a polygon, check containing circle zones (smallest radius / closest center wins)
    if (!matchedZone) {
      const containingCircles = zones
        .filter((zone) => !this.parsePolygon(zone.polygonJson))
        .map((zone) => ({
          zone,
          dist: haversineDistanceMeters(lat, lng, Number(zone.centerLat), Number(zone.centerLng)),
        }))
        .filter((entry) => entry.dist <= entry.zone.radiusMeters)
        .sort((a, b) => a.zone.radiusMeters - b.zone.radiusMeters || a.dist - b.dist);

      if (containingCircles[0]) {
        matchedZone = containingCircles[0].zone;
        matchedInsideExplicitZone = true;
      }
    }

    // 3. Prefer nearest active place inside the matched zone (if any); else nearest active place overall
    const matchedZoneId = matchedZone?.id;
    const candidatePlaces = matchedZoneId
      ? places.filter((p) => p.zoneId === matchedZoneId)
      : [];
    const searchPool = candidatePlaces.length > 0 ? candidatePlaces : places;

    let nearestPlace = searchPool[0];
    let minDistance = haversineDistanceMeters(
      lat,
      lng,
      Number(searchPool[0].lat),
      Number(searchPool[0].lng),
    );

    for (let i = 1; i < searchPool.length; i++) {
      const dist = haversineDistanceMeters(
        lat,
        lng,
        Number(searchPool[i].lat),
        Number(searchPool[i].lng),
      );
      if (dist < minDistance) {
        minDistance = dist;
        nearestPlace = searchPool[i];
      }
    }

    // 4. Fallback zone: nearest place's zone
    if (!matchedZone) {
      matchedZone = zones.find((zone) => zone.id === nearestPlace.zoneId);
    }

    return {
      place: this.serializePlace(nearestPlace),
      zone: matchedZone ? this.serializeZone(matchedZone) : null,
      distanceMeters: Math.round(minDistance * 10) / 10,
      // Supports both on-campus and off-campus student residences across Dutse (within any marked zone or <= 15 km)
      insideCampusBounds: matchedInsideExplicitZone || minDistance <= 15_000,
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
          const tricycleVal =
            item.tricycleFareKobo !== undefined ? BigInt(item.tricycleFareKobo) : undefined;
          const safeEstMinutes = item.estMinutes ?? 5;
          const fare = await tx.zoneFare.upsert({
            where: {
              originZoneId_destinationZoneId: { originZoneId, destinationZoneId },
            },
            update: {
              fareKobo: BigInt(item.fareKobo),
              ...(tricycleVal !== undefined ? { tricycleFareKobo: tricycleVal } : {}),
              ...(item.estMinutes !== undefined ? { estMinutes: item.estMinutes } : {}),
              updatedById: actorUserId,
            },
            create: {
              originZoneId,
              destinationZoneId,
              fareKobo: BigInt(item.fareKobo),
              tricycleFareKobo: tricycleVal ?? null,
              estMinutes: safeEstMinutes,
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
    vehicleType?: VehicleType;
  }) {
    const vehicleType = params.vehicleType ?? VehicleType.MOTORCYCLE;
    let originZoneId = params.originZoneId;
    let destinationZoneId = params.destinationZoneId;
    let originCoords: { lat: number; lng: number } | null = null;
    let destCoords: { lat: number; lng: number } | null = null;

    if (params.originPlaceId) {
      const place = await this.prisma.campusPlace.findUnique({
        where: { id: params.originPlaceId },
      });
      if (!place) throw new NotFoundException('Origin place not found');
      originZoneId = originZoneId ?? place.zoneId;
      originCoords = { lat: Number(place.lat), lng: Number(place.lng) };
    }

    if (params.destinationPlaceId) {
      const place = await this.prisma.campusPlace.findUnique({
        where: { id: params.destinationPlaceId },
      });
      if (!place) throw new NotFoundException('Destination place not found');
      destinationZoneId = destinationZoneId ?? place.zoneId;
      destCoords = { lat: Number(place.lat), lng: Number(place.lng) };
    }

    if (!originZoneId || !destinationZoneId) {
      throw new BadRequestException('Origin and destination zone or place IDs are required');
    }

    if (originZoneId === destinationZoneId) {
      // Short intra-zone campus hop defaults to minimum base fare ₦100 (10000 kobo)
      const fareKobo = 10_000;
      const mapEta = await this.computeMapEtaMinutes(originCoords, destCoords, vehicleType, 2);
      return {
        originZoneId,
        destinationZoneId,
        vehicleType,
        fareKobo,
        motorcycleFareKobo: fareKobo,
        tricycleFareKobo: fareKobo,
        studentTotalKobo: fareKobo,
        appFeeKobo: FLAT_APP_FEE_KOBO,
        bikerNetWalletKobo: fareKobo - FLAT_APP_FEE_KOBO,
        estMinutes: mapEta.estMinutes,
        etaSource: mapEta.source,
        etaSampleCount: 0,
        feeModel: 'BIKER_CHARGED',
      };
    }

    const fare = await this.prisma.zoneFare.findUnique({
      where: {
        originZoneId_destinationZoneId: { originZoneId, destinationZoneId },
      },
      include: {
        originZone: { select: { id: true, code: true, name: true, centerLat: true, centerLng: true } },
        destinationZone: { select: { id: true, code: true, name: true, centerLat: true, centerLng: true } },
      },
    });

    if (!fare) {
      throw new NotFoundException('No fixed fare configured between these campus zones');
    }

    originCoords = originCoords ?? {
      lat: Number(fare.originZone.centerLat),
      lng: Number(fare.originZone.centerLng),
    };
    destCoords = destCoords ?? {
      lat: Number(fare.destinationZone.centerLat),
      lng: Number(fare.destinationZone.centerLng),
    };

    const motorcycleFareKobo = Number(fare.fareKobo);
    const tricycleFareKobo =
      fare.tricycleFareKobo !== null && fare.tricycleFareKobo !== undefined
        ? Number(fare.tricycleFareKobo)
        : motorcycleFareKobo;
    const fareKobo =
      vehicleType === VehicleType.TRICYCLE ? tricycleFareKobo : motorcycleFareKobo;
    const mapEta = await this.computeMapEtaMinutes(originCoords, destCoords, vehicleType, 3);
    return {
      originZone: {
        id: fare.originZone.id,
        code: fare.originZone.code,
        name: fare.originZone.name,
      },
      destinationZone: {
        id: fare.destinationZone.id,
        code: fare.destinationZone.code,
        name: fare.destinationZone.name,
      },
      vehicleType,
      fareKobo,
      motorcycleFareKobo,
      tricycleFareKobo,
      studentTotalKobo: fareKobo,
      appFeeKobo: FLAT_APP_FEE_KOBO,
      bikerNetWalletKobo: fareKobo - FLAT_APP_FEE_KOBO,
      estMinutes: mapEta.estMinutes,
      etaSource: mapEta.source,
      etaSampleCount: 0,
      feeModel: 'BIKER_CHARGED',
    };
  }

  private readonly mapEtaCache = new Map<string, { minutes: number; source: 'MAP_OSRM' | 'MAP_DISTANCE'; expiresAt: number }>();

  /**
   * Computes live Map ETA directly from OSRM road routing between origin & destination
   * coordinates (never relying on static admin-typed minutes), with an automatic
   * road-distance Haversine fallback when offline.
   */
  private async computeMapEtaMinutes(
    origin: { lat: number; lng: number } | null,
    dest: { lat: number; lng: number } | null,
    vehicleType: VehicleType,
    fallbackMinutes: number,
  ): Promise<{ estMinutes: number; source: 'MAP_OSRM' | 'MAP_DISTANCE' }> {
    if (
      !origin ||
      !dest ||
      !Number.isFinite(origin.lat) ||
      !Number.isFinite(origin.lng) ||
      !Number.isFinite(dest.lat) ||
      !Number.isFinite(dest.lng)
    ) {
      return { estMinutes: fallbackMinutes, source: 'MAP_DISTANCE' };
    }

    const cacheKey = `${origin.lat.toFixed(4)},${origin.lng.toFixed(4)}->${dest.lat.toFixed(4)},${dest.lng.toFixed(4)}:${vehicleType}`;
    const cached = this.mapEtaCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { estMinutes: cached.minutes, source: cached.source };
    }

    const speedMps = vehicleType === VehicleType.TRICYCLE ? 5.2 : 6.8;
    const directMeters = haversineDistanceMeters(origin.lat, origin.lng, dest.lat, dest.lng);
    let minutes = Math.max(1, Math.ceil((directMeters * 1.3) / speedMps / 60));
    let source: 'MAP_OSRM' | 'MAP_DISTANCE' = 'MAP_DISTANCE';

    if (process.env.NODE_ENV !== 'test') {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);
        const url = `https://router.project-osrm.org/route/v1/driving/${origin.lng},${origin.lat};${dest.lng},${dest.lat}?overview=false`;
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);
        if (res.ok) {
          const body = (await res.json()) as {
            routes?: Array<{ duration?: number; distance?: number }>;
          };
          const route = body.routes?.[0];
          if (route?.distance && route.distance > 0) {
            const roadSec = route.duration ?? route.distance / speedMps;
            const adjustedSec =
              vehicleType === VehicleType.TRICYCLE ? roadSec * 1.25 : roadSec;
            minutes = Math.max(1, Math.ceil(adjustedSec / 60));
            source = 'MAP_OSRM';
          }
        }
      } catch {
        // Offline or OSRM slow — use Haversine road-factor estimate cleanly
      }
    }

    if (this.mapEtaCache.size > 200) this.mapEtaCache.clear();
    this.mapEtaCache.set(cacheKey, {
      minutes,
      source,
      expiresAt: Date.now() + 10 * 60_000,
    });

    return { estMinutes: minutes, source };
  }

  /**
   * Computes ride duration from the historical average completed trip times of bikers
   * on the same route (or reverse direction if needed), falling back to the configured
   * route estimate only when no completed rides exist yet.
   */
  private async getAverageBikerTripMinutes(
    originZoneId: string,
    destinationZoneId: string,
    fallbackMinutes: number,
  ): Promise<{ estMinutes: number; sampleCount: number; source: 'BIKER_AVERAGE' | 'DEFAULT_ESTIMATE' }> {
    const completed = await this.prisma.trip.findMany({
      where: {
        status: TripStatus.COMPLETED,
        startedAt: { not: null },
        completedAt: { not: null },
        OR: [
          { originZoneId, destinationZoneId },
          { originZoneId: destinationZoneId, destinationZoneId: originZoneId },
        ],
      },
      select: { startedAt: true, completedAt: true },
      orderBy: { completedAt: 'desc' },
      take: 50,
    });

    let totalMinutes = 0;
    let count = 0;
    for (const trip of completed) {
      if (!trip.startedAt || !trip.completedAt) continue;
      const mins = (trip.completedAt.getTime() - trip.startedAt.getTime()) / 60_000;
      if (mins >= 0.5 && mins <= 90) {
        totalMinutes += mins;
        count += 1;
      }
    }

    if (count === 0) {
      return {
        estMinutes: fallbackMinutes,
        sampleCount: 0,
        source: 'DEFAULT_ESTIMATE',
      };
    }

    return {
      estMinutes: Math.max(1, Math.round(totalMinutes / count)),
      sampleCount: count,
      source: 'BIKER_AVERAGE',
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
    const polygon = this.parsePolygon(zone.polygonJson);
    return {
      id: zone.id,
      code: zone.code,
      name: zone.name,
      centerLat: Number(zone.centerLat),
      centerLng: Number(zone.centerLng),
      radiusMeters: zone.radiusMeters,
      polygon,
      shapeType: polygon ? 'POLYGON' : 'CIRCLE',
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
    tricycleFareKobo?: bigint | null;
    estMinutes: number;
    updatedAt: Date;
    originZone?: { id: string; code: string; name: string };
    destinationZone?: { id: string; code: string; name: string };
  }) {
    const fareKobo = Number(fare.fareKobo);
    const tricycleFareKobo =
      fare.tricycleFareKobo !== null && fare.tricycleFareKobo !== undefined
        ? Number(fare.tricycleFareKobo)
        : fareKobo;
    return {
      id: fare.id,
      originZoneId: fare.originZoneId,
      destinationZoneId: fare.destinationZoneId,
      originZone: fare.originZone,
      destinationZone: fare.destinationZone,
      fareKobo,
      tricycleFareKobo,
      appFeeKobo: FLAT_APP_FEE_KOBO,
      bikerNetWalletKobo: fareKobo - FLAT_APP_FEE_KOBO,
      tricycleBikerNetWalletKobo: tricycleFareKobo - FLAT_APP_FEE_KOBO,
      estMinutes: fare.estMinutes,
      updatedAt: fare.updatedAt,
    };
  }
}
