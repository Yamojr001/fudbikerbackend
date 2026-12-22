import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import helmet from 'helmet';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { FileStorageService } from '../src/modules/files/file-storage.service';
import { PrismaService } from '../src/prisma/prisma.service';

// Minimal valid 1x1 PNG file header + body for magic-byte upload test
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Phase 8 Security Hardening & Append-Only Audit DB (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fileStorage: FileStorageService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.use(
      helmet({
        crossOriginResourcePolicy: { policy: 'cross-origin' },
      }),
    );
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();

    prisma = app.get(PrismaService);
    fileStorage = app.get(FileStorageService);
  });

  afterAll(async () => {
    await app.close();
  });

  it('sets Helmet security headers on API responses', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
  });

  it('serves valid signed KYC images with cross-origin + nosniff headers and rejects tampered signatures', async () => {
    const saved = await fileStorage.saveVerificationImage(TINY_PNG, 'biker-nin');
    const signed = fileStorage.createSignedUrl(saved.fileKey, 120);

    // Valid signed request succeeds with safe headers
    const okRes = await request(app.getHttpServer()).get(signed.url).expect(200);
    expect(okRes.headers['content-type']).toBe('image/png');
    expect(okRes.headers['x-content-type-options']).toBe('nosniff');
    expect(okRes.headers['cross-origin-resource-policy']).toBe('cross-origin');

    // Tampered signature rejected
    const tamperedUrl = signed.url.replace(/sig=[a-f0-9]+/, 'sig=0000000000000000');
    await request(app.getHttpServer()).get(tamperedUrl).expect(403);
  });

  it('enforces Email OTP rate limiting (max 3 requests per 10 minutes per email/device)', async () => {
    const email = `ratelimit-${Date.now()}@fud.edu.ng`;
    const deviceId = `device-rl-${Date.now()}`;

    await request(app.getHttpServer())
      .post('/api/v1/auth/email/otp/request')
      .send({ email, deviceId })
      .expect(200);
    await request(app.getHttpServer())
      .post('/api/v1/auth/email/otp/request')
      .send({ email, deviceId })
      .expect(200);
    await request(app.getHttpServer())
      .post('/api/v1/auth/email/otp/request')
      .send({ email, deviceId })
      .expect(200);

    // 4th attempt within 10 minutes must be blocked
    await request(app.getHttpServer())
      .post('/api/v1/auth/email/otp/request')
      .send({ email, deviceId })
      .expect(429);
  });

  it('enforces database-level append-only immutability on audit_logs (INSERT OK, UPDATE/DELETE blocked)', async () => {
    const inserted = await prisma.auditLog.create({
      data: {
        action: 'PHASE8_IMMUTABILITY_DRILL',
        reason: 'Automated Phase 8 append-only verification check',
        ipAddress: '127.0.0.1',
      },
    });
    expect(inserted.id).toBeTruthy();

    await expect(
      prisma.$executeRaw`UPDATE audit_logs SET reason = 'tampered' WHERE id = ${inserted.id}`,
    ).rejects.toThrow();

    await expect(
      prisma.$executeRaw`DELETE FROM audit_logs WHERE id = ${inserted.id}`,
    ).rejects.toThrow();
  });
});
