import { Prisma } from '@prisma/client';
import { AuditLogService } from '../../common/services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { FLAT_APP_FEE_KOBO, PlacesService } from './places.service';

describe('PlacesService', () => {
  let service: PlacesService;
  let prisma: {
    campusZone: { findMany: jest.Mock };
    campusPlace: { findMany: jest.Mock };
    zoneFare: { findUnique: jest.Mock };
  };

  beforeEach(() => {
    prisma = {
      campusZone: { findMany: jest.fn() },
      campusPlace: { findMany: jest.fn() },
      zoneFare: { findUnique: jest.fn() },
    };
    const auditLog = { record: jest.fn() } as unknown as AuditLogService;
    service = new PlacesService(prisma as unknown as PrismaService, auditLog);
  });

  it('returns biker-charged ₦10 app fee breakdown on fixed zone fare quote', async () => {
    prisma.zoneFare.findUnique.mockResolvedValueOnce({
      id: 'zf_1',
      originZoneId: 'z_comp',
      destinationZoneId: 'z_edu',
      fareKobo: BigInt(15000),
      estMinutes: 4,
      updatedAt: new Date(),
      originZone: { id: 'z_comp', code: 'COMPUTING', name: 'Faculty of Computing' },
      destinationZone: { id: 'z_edu', code: 'EDUCATION', name: 'Faculty of Education' },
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
});
