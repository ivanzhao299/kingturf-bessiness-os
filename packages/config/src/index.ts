import { parseLoginRateLimitEnvironment, type LoginRateLimitConfig } from './login-rate-limit.ts';
import { parseCspEnforce } from './csp.ts';
import { parseBrowserSessionEnvironment, type BrowserSessionConfig } from './browser-session.ts';
export { DEFAULT_BROWSER_SESSION, canonicalSessionOrigin } from './browser-session.ts';
export type { BrowserSessionConfig } from './browser-session.ts';
export { CONTENT_SECURITY_POLICY } from './csp.ts';
export { DEFAULT_LOGIN_RATE_LIMIT } from './login-rate-limit.ts';
export { canonicalIp } from './ip-address.ts';
export { COMMON_PASSWORDS } from './common-passwords.ts';
export type { LoginRateLimitConfig } from './login-rate-limit.ts';

export const DEFAULT_API_PORT = 3000;

export type AppConfig = Readonly<{
  nodeEnv: 'development' | 'test' | 'production';
  databaseUrl: string;
  api: Readonly<{ host: string; port: number }>;
  session: Readonly<{ secret: string; ttlSeconds: number; idleSeconds: number }>;
  password: Readonly<{
    saltBytes: number;
    keyLength: number;
    cost: number;
    blockSize: number;
    parallelization: number;
  }>;
  attachmentStorage: Readonly<{ adapter: 'local'; directory: string }>;
  websiteLeadIngestSecret: string | null;
  loginRateLimit: LoginRateLimitConfig;
  cspEnforce: boolean;
  browserSession: BrowserSessionConfig;
}>;

export class ConfigurationError extends Error {}

export type EnvironmentRecord = Readonly<Record<string, string | undefined>>;

const PLACEHOLDERS = new Set([
  'change-me',
  'changeme',
  'placeholder',
  'secret',
  'local-development-only',
]);

// Split at the path boundary before inspecting userinfo. The former single
// expression could repeatedly retry the entire host at each possible '@'.
function isPostgresAddress(address: string): boolean {
  const authority = /^postgres(?:ql)?:\/\/([^\s/?#]+)\/[^\s/?#]+(?:\?[^\s#]*)?(?:#\S*)?$/iu.exec(
    address,
  )?.[1];
  if (!authority) return false;
  const colon = authority.lastIndexOf(':');
  const hostPart =
    colon >= 0 && /^[0-9]+$/u.test(authority.slice(colon + 1))
      ? authority.slice(0, colon)
      : authority;
  // Keep the existing grammar: userinfo and host must both be nonempty.
  // An '@' at either end can only belong to the host or userinfo itself.
  const separator = hostPart.lastIndexOf('@', hostPart.length - 2);
  const host = separator > 0 ? hostPart.slice(separator + 1) : hostPart;
  return host.length > 0 && (!host.includes(':') || /^\[[0-9a-f:]+\]$/iu.test(host));
}

function required(env: EnvironmentRecord, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new ConfigurationError(`${key} is required`);
  return value;
}
function integer(env: EnvironmentRecord, key: string, minimum: number, maximum: number): number {
  const value = Number(required(env, key));
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new ConfigurationError(
      `${key} must be an integer between ${String(minimum)} and ${String(maximum)}`,
    );
  }
  return value;
}

export function parseEnvironment(env: EnvironmentRecord): AppConfig {
  const nodeEnv = required(env, 'NODE_ENV');
  if (!['development', 'test', 'production'].includes(nodeEnv))
    throw new ConfigurationError('NODE_ENV is invalid');
  const databaseUrl = required(env, 'DATABASE_URL');
  if (!isPostgresAddress(databaseUrl)) {
    throw new ConfigurationError('DATABASE_URL must use PostgreSQL');
  }
  const secret = required(env, 'SESSION_SECRET');
  if (PLACEHOLDERS.has(secret.toLowerCase()))
    throw new ConfigurationError('SESSION_SECRET must not be a placeholder');
  if (nodeEnv === 'production' && secret.length < 32)
    throw new ConfigurationError(
      'SESSION_SECRET must contain at least 32 characters in production',
    );
  if (nodeEnv === 'production' && /[?&]sslmode=disable(?:&|#|$)/iu.test(databaseUrl)) {
    throw new ConfigurationError('DATABASE_URL must not disable TLS in production');
  }
  const attachmentAdapter = required(env, 'ATTACHMENT_STORAGE_ADAPTER');
  if (attachmentAdapter !== 'local')
    throw new ConfigurationError('ATTACHMENT_STORAGE_ADAPTER is unsupported');
  if (
    nodeEnv === 'production' &&
    !required(env, 'ATTACHMENT_LOCAL_DIRECTORY').startsWith('/var/lib/kingturf/')
  )
    throw new ConfigurationError('Production local attachment storage must use /var/lib/kingturf/');
  const sessionTtlSeconds = integer(env, 'SESSION_TTL_SECONDS', 60, 2_592_000);
  const config: Omit<AppConfig, 'loginRateLimit' | 'cspEnforce' | 'browserSession'> = {
    nodeEnv: nodeEnv as AppConfig['nodeEnv'],
    databaseUrl,
    api: { host: required(env, 'API_HOST'), port: integer(env, 'API_PORT', 1, 65_535) },
    session: {
      secret,
      ttlSeconds: sessionTtlSeconds,
      // A2-F5: idle sessions expire after this window of inactivity (default 12h);
      // the effective window never exceeds the absolute session TTL.
      idleSeconds: Math.min(
        env.SESSION_IDLE_WINDOW_SECONDS === undefined
          ? 43_200
          : integer(env, 'SESSION_IDLE_WINDOW_SECONDS', 60, 2_592_000),
        sessionTtlSeconds,
      ),
    },
    password: {
      saltBytes: integer(env, 'PASSWORD_SALT_BYTES', 16, 64),
      keyLength: integer(env, 'PASSWORD_KEY_LENGTH', 32, 128),
      cost: integer(env, 'PASSWORD_SCRYPT_COST', 16_384, 1_048_576),
      blockSize: integer(env, 'PASSWORD_SCRYPT_BLOCK_SIZE', 8, 32),
      parallelization: integer(env, 'PASSWORD_SCRYPT_PARALLELIZATION', 1, 16),
    },
    attachmentStorage: {
      adapter: 'local',
      directory: required(env, 'ATTACHMENT_LOCAL_DIRECTORY'),
    },
    websiteLeadIngestSecret: env.WEBSITE_LEAD_INGEST_SECRET?.trim() ?? null,
  };
  if (
    nodeEnv === 'production' &&
    (!config.websiteLeadIngestSecret || config.websiteLeadIngestSecret.length < 32)
  )
    throw new ConfigurationError(
      'WEBSITE_LEAD_INGEST_SECRET must contain at least 32 characters in production',
    );
  return Object.freeze({
    ...config,
    loginRateLimit: parseLoginRateLimitEnvironment(
      env,
      (key, fallback, minimum, maximum) =>
        integer({ [key]: env[key] ?? String(fallback) }, key, minimum, maximum),
      (message) => {
        throw new ConfigurationError(message);
      },
    ),
    cspEnforce: parseCspEnforce(env, (message) => {
      throw new ConfigurationError(message);
    }),
    browserSession: parseBrowserSessionEnvironment(
      env,
      config.nodeEnv,
      config.session.ttlSeconds,
      (message) => {
        throw new ConfigurationError(message);
      },
    ),
    api: Object.freeze(config.api),
    session: Object.freeze(config.session),
    password: Object.freeze(config.password),
    attachmentStorage: Object.freeze(config.attachmentStorage),
  });
}
