import {
  CampusPlaceCategory,
  LedgerAccountType,
  PrismaClient,
  UserRole,
  UserStatus,
} from '@prisma/client';

const prisma = new PrismaClient();

const ZONES = [
  {
    code: 'GATE_3',
    name: 'Gate 3',
    centerLat: '11.7042000',
    centerLng: '9.3646000',
    radiusMeters: 160,
    place: {
      name: 'Gate 3',
      category: CampusPlaceCategory.GATE,
      aliases: ['Main Gate 3', 'Gate Three', 'Gate 3 Okada Stand'],
      isQuickPick: true,
    },
  },
  {
    code: 'COMPUTING',
    name: 'Faculty of Computing',
    centerLat: '11.7070000',
    centerLng: '9.3670000',
    radiusMeters: 180,
    place: {
      name: 'Faculty of Computing',
      category: CampusPlaceCategory.FACULTY,
      aliases: ['Computing', 'Computer Science', 'Software Engineering', 'Cyber Security', 'IT'],
      isQuickPick: true,
    },
  },
  {
    code: 'MAIN_LIBRARY',
    name: 'Main Library',
    centerLat: '11.7082000',
    centerLng: '9.3658000',
    radiusMeters: 150,
    place: {
      name: 'Main Library',
      category: CampusPlaceCategory.LIBRARY,
      aliases: ['Library', 'FUD Library', 'Central Library'],
      isQuickPick: true,
    },
  },
  {
    code: 'EDUCATION',
    name: 'Faculty of Education',
    centerLat: '11.7096000',
    centerLng: '9.3694000',
    radiusMeters: 200,
    place: {
      name: 'Faculty of Education',
      category: CampusPlaceCategory.FACULTY,
      aliases: ['Education', 'Faculty of Educ.', 'Educ'],
      isQuickPick: true,
    },
  },
  {
    code: 'AGRICULTURE',
    name: 'Faculty of Agriculture',
    centerLat: '11.7124000',
    centerLng: '9.3728000',
    radiusMeters: 240,
    place: {
      name: 'Faculty of Agriculture',
      category: CampusPlaceCategory.FACULTY,
      aliases: ['Agriculture', 'Agric', 'Farm'],
      isQuickPick: true,
    },
  },
  {
    code: 'BASIC_MED',
    name: 'Basic Medical Sciences',
    centerLat: '11.7109000',
    centerLng: '9.3673000',
    radiusMeters: 200,
    place: {
      name: 'Faculty of Basic Medical Sciences',
      category: CampusPlaceCategory.FACULTY,
      aliases: ['Basic Medical Sci.', 'BMS', 'Medicine', 'Clinical'],
      isQuickPick: false,
    },
  },
  {
    code: 'VAC_SITE',
    name: 'VAC Site',
    centerLat: '11.7056000',
    centerLng: '9.3692000',
    radiusMeters: 180,
    place: {
      name: 'VAC Site',
      category: CampusPlaceCategory.ADMIN,
      aliases: ['VAC', 'New Site', 'VAC Junction'],
      isQuickPick: false,
    },
  },
];

// Bidirectional fixed campus fare rules in integer kobo (₦100 = 10000, ₦150 = 15000, ₦200 = 20000)
const FARE_PAIRS: Array<[string, string, number, number]> = [
  ['GATE_3', 'COMPUTING', 10000, 3],
  ['GATE_3', 'MAIN_LIBRARY', 10000, 3],
  ['GATE_3', 'VAC_SITE', 10000, 3],
  ['GATE_3', 'EDUCATION', 15000, 5],
  ['GATE_3', 'BASIC_MED', 15000, 5],
  ['GATE_3', 'AGRICULTURE', 20000, 6],
  ['COMPUTING', 'MAIN_LIBRARY', 10000, 2],
  ['COMPUTING', 'VAC_SITE', 10000, 3],
  ['COMPUTING', 'EDUCATION', 15000, 4],
  ['COMPUTING', 'BASIC_MED', 15000, 4],
  ['COMPUTING', 'AGRICULTURE', 20000, 6],
  ['MAIN_LIBRARY', 'VAC_SITE', 10000, 3],
  ['MAIN_LIBRARY', 'EDUCATION', 15000, 4],
  ['MAIN_LIBRARY', 'BASIC_MED', 15000, 4],
  ['MAIN_LIBRARY', 'AGRICULTURE', 20000, 6],
  ['EDUCATION', 'VAC_SITE', 15000, 5],
  ['EDUCATION', 'BASIC_MED', 10000, 3],
  ['EDUCATION', 'AGRICULTURE', 20000, 6],
  ['VAC_SITE', 'BASIC_MED', 15000, 4],
  ['VAC_SITE', 'AGRICULTURE', 20000, 6],
  ['BASIC_MED', 'AGRICULTURE', 15000, 4],
];

async function main() {
  const superAdmin = await prisma.user.upsert({
    where: { email: 'superadmin@fudbike.edu.ng' },
    update: { role: UserRole.SUPER_ADMIN, status: UserStatus.ACTIVE },
    create: {
      email: 'superadmin@fudbike.edu.ng',
      fullName: 'FUD Mobility Super Admin',
      phone: '+2348000000001',
      role: UserRole.SUPER_ADMIN,
      status: UserStatus.ACTIVE,
    },
  });

  await prisma.user.upsert({
    where: { email: 'security@fudbike.edu.ng' },
    update: { role: UserRole.SECURITY, status: UserStatus.ACTIVE },
    create: {
      email: 'security@fudbike.edu.ng',
      fullName: 'Amina Bello',
      phone: '+2348000000002',
      role: UserRole.SECURITY,
      status: UserStatus.ACTIVE,
    },
  });

  const zoneIdByCode = new Map<string, string>();

  for (const item of ZONES) {
    const zone = await prisma.campusZone.upsert({
      where: { code: item.code },
      update: {
        name: item.name,
        centerLat: item.centerLat,
        centerLng: item.centerLng,
        radiusMeters: item.radiusMeters,
        isActive: true,
      },
      create: {
        code: item.code,
        name: item.name,
        centerLat: item.centerLat,
        centerLng: item.centerLng,
        radiusMeters: item.radiusMeters,
        isActive: true,
        createdById: superAdmin.id,
      },
    });
    zoneIdByCode.set(item.code, zone.id);

    await prisma.campusPlace.upsert({
      where: {
        zoneId_name: {
          zoneId: zone.id,
          name: item.place.name,
        },
      },
      update: {
        category: item.place.category,
        aliasesJson: item.place.aliases,
        lat: item.centerLat,
        lng: item.centerLng,
        isQuickPick: item.place.isQuickPick,
        isActive: true,
      },
      create: {
        zoneId: zone.id,
        name: item.place.name,
        category: item.place.category,
        aliasesJson: item.place.aliases,
        lat: item.centerLat,
        lng: item.centerLng,
        isQuickPick: item.place.isQuickPick,
        isActive: true,
        createdById: superAdmin.id,
      },
    });
  }

  for (const [originCode, destCode, fareKobo, estMinutes] of FARE_PAIRS) {
    const originZoneId = zoneIdByCode.get(originCode);
    const destinationZoneId = zoneIdByCode.get(destCode);
    if (!originZoneId || !destinationZoneId) continue;

    // Seed both directions symmetrically
    for (const [a, b] of [
      [originZoneId, destinationZoneId],
      [destinationZoneId, originZoneId],
    ]) {
      await prisma.zoneFare.upsert({
        where: {
          originZoneId_destinationZoneId: {
            originZoneId: a,
            destinationZoneId: b,
          },
        },
        update: {
          fareKobo: BigInt(fareKobo),
          estMinutes,
          updatedById: superAdmin.id,
        },
        create: {
          originZoneId: a,
          destinationZoneId: b,
          fareKobo: BigInt(fareKobo),
          estMinutes,
          updatedById: superAdmin.id,
        },
      });
    }
  }

  const systemAccounts: Array<{ code: string; type: LedgerAccountType }> = [
    { code: 'SYSTEM:APP_FEE_POOL', type: LedgerAccountType.APP_FEE_POOL },
    { code: 'SYSTEM:SCHOOL_SHARE', type: LedgerAccountType.SCHOOL_SHARE },
    { code: 'SYSTEM:SECURITY_SHARE', type: LedgerAccountType.SECURITY_SHARE },
    { code: 'SYSTEM:MAINTENANCE_SHARE', type: LedgerAccountType.MAINTENANCE_SHARE },
    { code: 'SYSTEM:PROVIDER_SHARE', type: LedgerAccountType.PROVIDER_SHARE },
    { code: 'SYSTEM:PAYSTACK_CLEARING', type: LedgerAccountType.PAYSTACK_CLEARING },
  ];

  for (const acc of systemAccounts) {
    await prisma.ledgerAccount.upsert({
      where: { code: acc.code },
      update: {},
      create: {
        code: acc.code,
        type: acc.type,
        ownerUserId: null,
        cachedBalanceKobo: BigInt(0),
      },
    });
  }

  console.log(
    `Seeded ${ZONES.length} FUD campus zones/places, ${FARE_PAIRS.length * 2} directed zone fares, 2 admin users, and ${systemAccounts.length} system ledger accounts.`,
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
