import { Prisma } from '@prisma/client';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { FLAT_APP_FEE_KOBO, PlacesService } from './places.service';

describe('PlacesService', () => {
  let service: PlacesService;
  let prisma: {
    campusZone: { findMany: jest.Mock; findUnique: jest.Mock; delete: jest.Mock; update: jest.Mock };
    campusPlace: { findMany: jest.Mock; deleteMany: jest.Mock; updateMany: jest.Mock };
    zoneFare: { findUnique: jest.Mock; deleteMany: jest.Mock };
    trip: { count: jest.Mock; findMany: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(() => {
    prisma = {
      campusZone: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        delete: jest.fn(),
        update: jest.fn(),
      },
      campusPlace: {
        findMany: jest.fn(),
        deleteMany: jest.fn(),
        updateMany: jest.fn(),
      },
      zoneFare: { findUnique: jest.fn(), deleteMany: jest.fn() },
      trip: { count: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
    };
    const auditLog = { record: jest.fn() } as unknown as AuditLogService;
    service = new PlacesService(prisma as unknown as PrismaService, auditLog);
  });

  it('returns biker-charged ₦10 app fee breakdown and live Map ETA on fixed zone fare quote', async () => {
    prisma.zoneFare.findUnique.mockResolvedValueOnce({
      id: 'zf_1',
      originZoneId: 'z_comp',
      destinationZoneId: 'z_edu',
      fareKobo: BigInt(15000),
      tricycleFareKobo: BigInt(12000),
      estMinutes: 4,
      updatedAt: new Date(),
      originZone: {
        id: 'z_comp',
        code: 'COMPUTING',
        name: 'Faculty of Computing',
        centerLat: 11.7102,
        centerLng: 9.3824,
      },
      destinationZone: {
        id: 'z_edu',
        code: 'EDUCATION',
        name: 'Faculty of Education',
        centerLat: 11.7192,
        centerLng: 9.3885,
      },
    });

    const quote = await service.getFareQuote({
      originZoneId: 'z_comp',
      destinationZoneId: 'z_edu',
    });

    expect(quote.fareKobo).toBe(15000);
    expect(quote.studentTotalKobo).toBe(15000);
    expect(quote.appFeeKobo).toBe(FLAT_APP_FEE_KOBO);
    expect(quote.bikerNetWalletKobo).toBe(14000);
    expect(quote.feeModel).toBe('BIKER_CHARGED');
    expect(quote.estMinutes).toBeGreaterThanOrEqual(1);
    expect(['MAP_OSRM', 'MAP_DISTANCE']).toContain(quote.etaSource);
  });

  it('uses separate tricycle fare and computes Map ETA independent of static admin minutes', async () => {
    prisma.zoneFare.findUnique.mockResolvedValueOnce({
      id: 'zf_2',
      originZoneId: 'z_comp',
      destinationZoneId: 'z_edu',
      fareKobo: BigInt(20000),
      tricycleFareKobo: BigInt(15000),
      estMinutes: 99, // static admin number should be ignored in favor of Map ETA
      updatedAt: new Date(),
      originZone: {
        id: 'z_comp',
        code: 'COMPUTING',
        name: 'Faculty of Computing',
        centerLat: 11.7102,
        centerLng: 9.3824,
      },
      destinationZone: {
        id: 'z_edu',
        code: 'EDUCATION',
        name: 'Faculty of Education',
        centerLat: 11.7192,
        centerLng: 9.3885,
      },
    });

    const quote = await service.getFareQuote({
      originZoneId: 'z_comp',
      destinationZoneId: 'z_edu',
      vehicleType: 'TRICYCLE',
    });

    expect(quote.fareKobo).toBe(15000);
    expect(quote.estMinutes).toBeLessThan(15);
    expect(['MAP_OSRM', 'MAP_DISTANCE']).toContain(quote.etaSource);
  });

  it('snaps high-precision GPS coordinates to the nearest FUD campus place', async () => {
    const now = new Date();
    prisma.campusZone.findMany.mockResolvedValueOnce([
      {
        id: 'z_gate3',
        code: 'GATE_3',
        name: 'Gate 3',
        centerLat: new Prisma.Decimal('11.7072000'),
        centerLng: new Prisma.Decimal('9.3798000'),
        radiusMeters: 160,
        polygonJson: null,
        isActive: true,
        updatedAt: now,
      },
      {
        id: 'z_comp',
        code: 'COMPUTING',
        name: 'Faculty of Computing',
        centerLat: new Prisma.Decimal('11.7104000'),
        centerLng: new Prisma.Decimal('9.3826000'),
        radiusMeters: 180,
        polygonJson: null,
        isActive: true,
        updatedAt: now,
      },
    ]);

    prisma.campusPlace.findMany.mockResolvedValueOnce([
      {
        id: 'p_gate3',
        zoneId: 'z_gate3',
        name: 'Gate 3',
        category: 'GATE',
        aliasesJson: ['Main Gate 3'],
        lat: new Prisma.Decimal('11.7072000'),
        lng: new Prisma.Decimal('9.3798000'),
        isQuickPick: true,
        isActive: true,
        updatedAt: now,
        zone: { id: 'z_gate3', code: 'GATE_3', name: 'Gate 3' },
      },
      {
        id: 'p_comp',
        zoneId: 'z_comp',
        name: 'Faculty of Computing',
        category: 'FACULTY',
        aliasesJson: ['CS', 'Computing'],
        lat: new Prisma.Decimal('11.7104000'),
        lng: new Prisma.Decimal('9.3826000'),
        isQuickPick: true,
        isActive: true,
        updatedAt: now,
        zone: { id: 'z_comp', code: 'COMPUTING', name: 'Faculty of Computing' },
      },
    ]);

    const nearest = await service.findNearestCampusPlace(11.71042, 9.38259);
    expect(nearest.place.name).toBe('Faculty of Computing');
    expect(nearest.zone?.code).toBe('COMPUTING');
    expect(nearest.distanceMeters).toBeLessThan(10);
    expect(nearest.insideCampusBounds).toBe(true);
  });

  it('matches an off-campus student inside an admin-drawn polygon zone even without pins inside it', async () => {
    const now = new Date();
    prisma.campusZone.findMany.mockResolvedValueOnce([
      {
        id: 'z_gate3',
        code: 'GATE_3',
        name: 'Gate 3',
        centerLat: new Prisma.Decimal('11.7042000'),
        centerLng: new Prisma.Decimal('9.3646000'),
        radiusMeters: 200,
        polygonJson: null,
        isActive: true,
        updatedAt: now,
      },
      {
        id: 'z_yalwawa',
        code: 'YALWAWA_OFFCAMPUS',
        name: 'Yalwawa Off-Campus Lodges',
        centerLat: new Prisma.Decimal('11.7350000'),
        centerLng: new Prisma.Decimal('9.3450000'),
        radiusMeters: 800,
        polygonJson: [
          { lat: 11.730, lng: 9.340 },
          { lat: 11.730, lng: 9.350 },
          { lat: 11.740, lng: 9.350 },
          { lat: 11.740, lng: 9.340 },
        ],
        isActive: true,
        updatedAt: now,
      },
    ]);

    prisma.campusPlace.findMany.mockResolvedValueOnce([
      {
        id: 'p_gate3',
        zoneId: 'z_gate3',
        name: 'Gate 3',
        category: 'GATE',
        aliasesJson: [],
        lat: new Prisma.Decimal('11.7042000'),
        lng: new Prisma.Decimal('9.3646000'),
        isQuickPick: true,
        isActive: true,
        updatedAt: now,
        zone: { id: 'z_gate3', code: 'GATE_3', name: 'Gate 3' },
      },
    ]);

    const nearest = await service.findNearestCampusPlace(11.735, 9.345);
    expect(nearest.zone?.code).toBe('YALWAWA_OFFCAMPUS');
    expect(nearest.zone?.shapeType).toBe('POLYGON');
    expect(nearest.insideCampusBounds).toBe(true);
  });

  it('hard-deletes an unused area zone and archives one referenced by historical trips', async () => {
    prisma.campusZone.findUnique.mockResolvedValueOnce({
      id: 'z_tmp',
      code: 'TMP_AREA',
      name: 'Temp Area',
      places: [{ id: 'p_tmp' }],
    });
    prisma.trip.count.mockResolvedValueOnce(0);
    prisma.zoneFare.deleteMany.mockResolvedValueOnce({ count: 2 });
    prisma.campusPlace.deleteMany.mockResolvedValueOnce({ count: 1 });
    prisma.campusZone.delete.mockResolvedValueOnce({ id: 'z_tmp' });

    const delRes = await service.deleteZone('admin_1', 'z_tmp');
    expect(delRes.deleted).toBe(true);
    expect(delRes.mode).toBe('DELETED');

    prisma.campusZone.findUnique.mockResolvedValueOnce({
      id: 'z_used',
      code: 'GATE_3',
      name: 'Gate 3',
      places: [],
    });
    prisma.trip.count.mockResolvedValueOnce(5);
    prisma.campusZone.update.mockResolvedValueOnce({ id: 'z_used', isActive: false });
    prisma.campusPlace.updateMany.mockResolvedValueOnce({ count: 0 });

    const archRes = await service.deleteZone('admin_1', 'z_used');
    expect(archRes.deleted).toBe(false);
    expect(archRes.mode).toBe('ARCHIVED');
  });
});
