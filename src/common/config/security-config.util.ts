import { ConfigService } from '@nestjs/config';

const REQUIRED_MIN_SECRET_LENGTH = 32;

/**
 * Prevents booting in production with placeholder, empty, or weak cryptographic secrets.
 */
export function assertProductionSecrets(config: Pick<ConfigService, 'get'>): void {
  const nodeEnv = (config.get<string>('NODE_ENV') ?? 'development').trim().toLowerCase();
  if (nodeEnv !== 'production') {
    return;
  }

  const requiredSecrets = [
    'JWT_ACCESS_SECRET',
    'JWT_REFRESH_SECRET',
    'FILE_SIGNING_SECRET',
    'PAYSTACK_WEBHOOK_SECRET',
  ];

  const violations: string[] = [];

  for (const key of requiredSecrets) {
    const value = (config.get<string>(key) ?? '').trim();
    if (!value) {
      violations.push(`${key} is missing`);
      continue;
    }
    if (value.toLowerCase().includes('change-me') || value.toLowerCase().includes('dev-secret')) {
      violations.push(`${key} still contains a development placeholder`);
      continue;
    }
    if (key !== 'PAYSTACK_WEBHOOK_SECRET' && value.length < REQUIRED_MIN_SECRET_LENGTH) {
      violations.push(`${key} must be at least ${REQUIRED_MIN_SECRET_LENGTH} characters`);
    }
  }

  const corsOrigins = (config.get<string>('CORS_ORIGINS') ?? '').trim();
  if (!corsOrigins || corsOrigins.includes('*')) {
    violations.push('CORS_ORIGINS must list explicit trusted origins (wildcards are forbidden)');
  }

  if (violations.length > 0) {
    throw new Error(
      `Production security configuration check failed:\n- ${violations.join('\n- ')}`,
    );
  }
}
