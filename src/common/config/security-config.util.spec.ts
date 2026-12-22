import { assertProductionSecrets } from './security-config.util';

describe('assertProductionSecrets', () => {
  const makeConfig = (values: Record<string, string | undefined>) => ({
    get: <T = string>(key: string): T | undefined => values[key] as T | undefined,
  });

  it('allows development defaults when NODE_ENV is not production', () => {
    expect(() =>
      assertProductionSecrets(
        makeConfig({
          NODE_ENV: 'development',
          JWT_ACCESS_SECRET: 'change-me-dev',
        }),
      ),
    ).not.toThrow();
  });

  it('rejects missing, short, or placeholder secrets and wildcard CORS in production', () => {
    expect(() =>
      assertProductionSecrets(
        makeConfig({
          NODE_ENV: 'production',
          JWT_ACCESS_SECRET: 'change-me-access-secret-min-32-chars',
          JWT_REFRESH_SECRET: 'short',
          FILE_SIGNING_SECRET: '',
          PAYSTACK_WEBHOOK_SECRET: '',
          CORS_ORIGINS: '*',
        }),
      ),
    ).toThrow(/Production security configuration check failed/);
  });

  it('passes when all production secrets and explicit CORS origins are properly configured', () => {
    expect(() =>
      assertProductionSecrets(
        makeConfig({
          NODE_ENV: 'production',
          JWT_ACCESS_SECRET: 'a'.repeat(48),
          JWT_REFRESH_SECRET: 'b'.repeat(48),
          FILE_SIGNING_SECRET: 'c'.repeat(48),
          PAYSTACK_WEBHOOK_SECRET: 'sk_live_verified_webhook_secret_key',
          CORS_ORIGINS: 'https://admin.fudbike.edu.ng',
        }),
      ),
    ).not.toThrow();
  });
});
