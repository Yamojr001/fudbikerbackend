import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';

describe('Phase 1 Live API & XAMPP MySQL (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /api/v1/health confirms live MySQL connectivity', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.database).toBe('up');
  });

  it('GET /api/v1/campus/places searches seeded FUD places by alias', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/campus/places?q=Software%20Engineering')
      .expect(200);

    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.some((p: { name: string }) => p.name === 'Faculty of Computing')).toBe(true);
  });

  it('GET /api/v1/campus/places/nearest snaps GPS coordinates and quotes biker-charged fixed fare', async () => {
    const nearestRes = await request(app.getHttpServer())
      .get('/api/v1/campus/places/nearest?lat=11.71042&lng=9.38259')
      .expect(200);

    expect(nearestRes.body.place.name).toBe('Faculty of Computing');
    expect(nearestRes.body.insideCampusBounds).toBe(true);

    const zonesRes = await request(app.getHttpServer()).get('/api/v1/campus/zones').expect(200);
    const comp = zonesRes.body.find((z: { code: string }) => z.code === 'COMPUTING');
    const edu = zonesRes.body.find((z: { code: string }) => z.code === 'EDUCATION');

    const quoteRes = await request(app.getHttpServer())
      .get(`/api/v1/campus/fares/quote?originZoneId=${comp.id}&destinationZoneId=${edu.id}`)
      .expect(200);

    expect(quoteRes.body.fareKobo).toBe(15000);
    expect(quoteRes.body.studentTotalKobo).toBe(15000);
    expect(quoteRes.body.appFeeKobo).toBe(1000);
    expect(quoteRes.body.bikerNetWalletKobo).toBe(14000);
  });

  it('POST /api/v1/auth/email/otp/request rejects unknown DTO fields with 400', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/auth/email/otp/request')
      .send({
        email: 'student@fud.edu.ng',
        deviceId: 'device-test-1234',
        unexpectedField: 'should-be-rejected',
      })
      .expect(400);
  });

  it('GET /api/v1/auth/me blocks unauthenticated requests with 401', async () => {
    await request(app.getHttpServer()).get('/api/v1/auth/me').expect(401);
  });
});
