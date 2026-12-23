import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { assertProductionSecrets } from './common/config/security-config.util';

async function bootstrap() {
  // rawBody: true ensures Paystack webhook HMAC verification inspects the exact raw bytes
  const app = await NestFactory.create(AppModule, { rawBody: true });
  const config = app.get(ConfigService);

  assertProductionSecrets(config);

  // Resolve real client IPs behind Nginx/Caddy/Cloudflare for per-IP throttling and audit_logs
  const trustProxyHops = Number(config.get<string>('TRUST_PROXY_HOPS') ?? 1);
  if (trustProxyHops > 0) {
    const httpInstance = app.getHttpAdapter().getInstance() as {
      set?: (setting: string, val: unknown) => void;
    };
    httpInstance.set?.('trust proxy', trustProxyHops);
  }

  app.use(
    helmet({
      // Allows Admin Web Console to display expiring HMAC-signed KYC images across origins
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  const corsOrigins = (config.get<string>('CORS_ORIGINS') ?? 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.enableCors({
    origin: corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-paystack-signature'],
    credentials: true,
  });

  // Reject unknown fields on every incoming DTO
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.setGlobalPrefix('api/v1');
  app.enableShutdownHooks();

  const port = Number(config.get<string>('PORT') ?? 4000);
  await app.listen(port, '0.0.0.0');
}

bootstrap();
