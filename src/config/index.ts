import dotenv from 'dotenv';
import { isIP } from 'net';
import { z } from 'zod';

dotenv.config();

const KNOWN_INSECURE_SECRETS = new Set([
  'smart-fishing-morocco-secret-key-12345',
  'supersecretkey_change_in_production',
  'secret',
  'jwt_secret',
  'changeme',
  'password',
  '12345678',
  '1234567890',
  'replace_with_a_secure_random_32_chars_secret_in_production',
]);

const TRUST_PROXY_PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal']);

const DURATION_PATTERN = /^(\d+)([smhdwy])$/i;

export function parseDurationToMs(value: string): number {
  const raw = value.trim();
  const match = DURATION_PATTERN.exec(raw);
  if (match) {
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const multipliers: Record<string, number> = {
      s: 1000,
      m: 60 * 1000,
      h: 60 * 60 * 1000,
      d: 24 * 60 * 60 * 1000,
      w: 7 * 24 * 60 * 60 * 1000,
      y: 365 * 24 * 60 * 60 * 1000,
    };
    return amount * multipliers[unit];
  }

  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(`Invalid duration: ${value}`);
  }
  return Math.floor(seconds * 1000);
}

export function parseDurationToSeconds(value: string): number {
  return Math.floor(parseDurationToMs(value) / 1000);
}

function isValidTrustProxyToken(token: string): boolean {
  if (TRUST_PROXY_PRESETS.has(token.toLowerCase())) {
    return true;
  }
  if (isIP(token) !== 0) {
    return true;
  }
  const slashIdx = token.indexOf('/');
  if (slashIdx !== -1 && token.indexOf('/', slashIdx + 1) === -1) {
    const addr = token.slice(0, slashIdx);
    const prefixStr = token.slice(slashIdx + 1);
    const ipVersion = isIP(addr);
    if (ipVersion === 0 || !/^\d+$/.test(prefixStr)) {
      return false;
    }
    const prefix = Number(prefixStr);
    const maxPrefix = ipVersion === 4 ? 32 : 128;
    return prefix >= 0 && prefix <= maxPrefix;
  }
  return false;
}

function hasWildcardToken(corsValue: string | undefined): boolean {
  if (!corsValue) return false;
  const tokens = corsValue.split(',').map((t) => t.trim());
  return tokens.includes('*');
}

const envSchema = z
  .object({
    PORT: z
      .string()
      .default('3000')
      .transform((val, ctx) => {
        const port = parseInt(val, 10);
        if (isNaN(port) || port <= 0 || port > 65535) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Invalid PORT value: ${val}. Must be an integer between 1 and 65535.`,
          });
          return z.NEVER;
        }
        return port;
      }),
    NODE_ENV: z
      .string()
      .optional()
      .transform((val, ctx) => {
        if (!val || val.trim() === '') {
          return 'production'; // Fail-closed standard
        }
        const lower = val.trim().toLowerCase();
        if (!['development', 'test', 'production'].includes(lower)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Invalid NODE_ENV value: "${val}". Expected "development", "test", or "production".`,
          });
          return z.NEVER;
        }
        return lower as 'development' | 'test' | 'production';
      }),
    JWT_SECRET: z
      .string()
      .optional()
      .transform((val) => {
        if (val === undefined) return undefined;
        const trimmed = val.trim();
        return trimmed === '' ? undefined : trimmed;
      }),
    JWT_EXPIRES_IN: z
      .string()
      .default('15m')
      .refine((val) => /^(\d+([smhdwy])|\d+)$/.test(val.trim()), {
        message: 'Invalid JWT_EXPIRES_IN format (expected e.g. 15m, 7d, 3600)',
      }),
    ACCESS_TOKEN_TTL: z
      .string()
      .optional()
      .transform((val) => (val === undefined ? undefined : val.trim()))
      .refine((val) => val === undefined || /^(\d+([smhdwy])|\d+)$/.test(val), {
        message: 'Invalid ACCESS_TOKEN_TTL format (expected e.g. 15m, 7d, 3600)',
      }),
    REFRESH_TOKEN_TTL: z
      .string()
      .default('7d')
      .refine((val) => /^(\d+([smhdwy])|\d+)$/.test(val.trim()), {
        message: 'Invalid REFRESH_TOKEN_TTL format (expected e.g. 7d, 30d, 3600)',
      }),
    AUTH_ISSUER: z.string().min(1).default('smart-fishing-backend'),
    AUTH_AUDIENCE: z.string().min(1).default('smart-fishing-client'),
    REFRESH_REPLAY_GRACE_MS: z.coerce.number().int().min(0).default(5000),
    DATABASE_PATH: z.string().min(1).optional(),
    GEMINI_API_KEY: z.string().default(''),
    CORS_ORIGIN: z.string().optional(),
    TRUST_PROXY: z
      .string()
      .default('false')
      .transform((val, ctx) => {
        if (val === '' || val !== val.trim()) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Invalid TRUST_PROXY value: "${val}". Expected "true", "false", a non-negative integer, or a valid IP/CIDR/preset list without leading or trailing whitespace.`,
          });
          return z.NEVER;
        }
        const lower = val.toLowerCase();
        if (lower === 'true') return true;
        if (lower === 'false') return false;
        if (/^\d+$/.test(val)) {
          const hopCount = Number(val);
          if (!Number.isSafeInteger(hopCount)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Invalid TRUST_PROXY hop count: "${val}".`,
            });
            return z.NEVER;
          }
          return hopCount;
        }
        const tokens = val.split(',').map((t) => t.trim());
        if (tokens.length > 0 && tokens.every((t) => t.length > 0 && isValidTrustProxyToken(t))) {
          return val;
        }
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid TRUST_PROXY value: "${val}". Expected "true", "false", a non-negative integer, or a valid IP/CIDR/preset list.`,
        });
        return z.NEVER;
      }),
    WORMS_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(4000),
    WORMS_MAX_RESPONSE_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(10 * 1024 * 1024)
      .default(1_048_576),
    WORMS_MIN_INTERVAL_MS: z.coerce.number().int().min(0).max(10_000).default(250),
    WORMS_CACHE_TTL_SECONDS: z.coerce.number().int().min(60).max(31_536_000).default(86_400),
    ASFIS_MAX_ZIP_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(200 * 1024 * 1024)
      .default(26_214_400),
    ASFIS_MAX_UNCOMPRESSED_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(500 * 1024 * 1024)
      .default(104_857_600),
  })
  .superRefine((data, ctx) => {
    const isProd = data.NODE_ENV === 'production';
    const isTest = data.NODE_ENV === 'test';
    const secret = data.JWT_SECRET;
    const cors = data.CORS_ORIGIN;

    if (isProd) {
      if (!secret) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_SECRET'],
          message: 'JWT_SECRET is mandatory in production environment',
        });
      } else {
        const nonWhitespaceLength = secret.replace(/\s+/g, '').length;
        if (secret.length < 32 || nonWhitespaceLength < 32) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['JWT_SECRET'],
            message: 'JWT_SECRET must be at least 32 characters long in production',
          });
        }

        if (KNOWN_INSECURE_SECRETS.has(secret)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['JWT_SECRET'],
            message: 'JWT_SECRET cannot use a known default or insecure development value',
          });
        }
      }

      if (!cors || cors.trim() === '' || hasWildcardToken(cors)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CORS_ORIGIN'],
          message: 'Unrestricted wildcard CORS_ORIGIN ("*") is prohibited in production. Specify exact trusted origin(s).',
        });
      }
    } else if (isTest) {
      if (hasWildcardToken(cors)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CORS_ORIGIN'],
          message: 'Wildcard CORS_ORIGIN ("*") is prohibited in test mode. Use a deterministic test origin.',
        });
      }
    } else {
      // Development mode
      if (!secret) {
        console.warn(
          '[SECURITY WARNING] JWT_SECRET is not set in development mode. Using a temporary dev secret. DO NOT USE IN PRODUCTION!'
        );
      } else if (
        KNOWN_INSECURE_SECRETS.has(secret) ||
        secret.length < 32 ||
        secret.replace(/\s+/g, '').length < 32
      ) {
        console.warn(
          '[SECURITY WARNING] Using a weak or well-known JWT_SECRET in development mode. Please set a strong secret.'
        );
      }
    }
  });

export type AppConfig = {
  port: number;
  nodeEnv: 'development' | 'test' | 'production';
  jwtSecret: string;
  jwtExpiresIn: string;
  accessTokenTtl: string;
  accessTokenTtlMs: number;
  refreshTokenTtl: string;
  refreshTokenTtlMs: number;
  authIssuer: string;
  authAudience: string;
  refreshReplayGraceMs: number;
  databasePath: string;
  geminiApiKey: string;
  corsOrigin: string;
  trustProxy: boolean | number | string;
  wormsTimeoutMs: number;
  wormsMaxResponseBytes: number;
  wormsMinIntervalMs: number;
  wormsCacheTtlSeconds: number;
  asfisMaxZipBytes: number;
  asfisMaxUncompressedBytes: number;
};

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const errorDetails = result.error.errors
      .map((err) => `  - ${err.path.join('.') || 'configuration'}: ${err.message}`)
      .join('\n');
    throw new Error(`Configuration validation failed:\n${errorDetails}`);
  }

  const data = result.data;
  let finalSecret = data.JWT_SECRET;
  let finalCors = data.CORS_ORIGIN;

  if (data.NODE_ENV === 'test') {
    if (!finalSecret) {
      finalSecret = 'test-environment-jwt-secret-key-32chars!!';
    }
    if (!finalCors || finalCors.trim() === '') {
      finalCors = 'http://localhost:3000';
    }
  } else if (data.NODE_ENV === 'development') {
    if (!finalSecret) {
      finalSecret = 'dev-temporary-jwt-secret-do-not-use-in-prod-32chars!';
    }
    if (!finalCors || finalCors.trim() === '') {
      finalCors = '*';
    }
  } else {
    // Production: JWT_SECRET and CORS_ORIGIN are strictly validated by superRefine and cannot be fallback-populated
    if (!finalSecret) {
      throw new Error('Configuration validation failed:\n  - JWT_SECRET: JWT_SECRET is mandatory in production environment');
    }
  }

  const finalDatabasePath =
    data.DATABASE_PATH ?? (data.NODE_ENV === 'test' ? ':memory:' : 'smart_fishing.db');

  const accessTokenTtl = data.ACCESS_TOKEN_TTL ?? data.JWT_EXPIRES_IN;

  return {
    port: data.PORT,
    nodeEnv: data.NODE_ENV,
    jwtSecret: finalSecret!,
    jwtExpiresIn: accessTokenTtl,
    accessTokenTtl,
    accessTokenTtlMs: parseDurationToMs(accessTokenTtl),
    refreshTokenTtl: data.REFRESH_TOKEN_TTL,
    refreshTokenTtlMs: parseDurationToMs(data.REFRESH_TOKEN_TTL),
    authIssuer: data.AUTH_ISSUER,
    authAudience: data.AUTH_AUDIENCE,
    refreshReplayGraceMs: data.REFRESH_REPLAY_GRACE_MS,
    databasePath: finalDatabasePath,
    geminiApiKey: data.GEMINI_API_KEY,
    corsOrigin: finalCors!,
    trustProxy: data.TRUST_PROXY,
    wormsTimeoutMs: data.WORMS_TIMEOUT_MS,
    wormsMaxResponseBytes: data.WORMS_MAX_RESPONSE_BYTES,
    wormsMinIntervalMs: data.WORMS_MIN_INTERVAL_MS,
    wormsCacheTtlSeconds: data.WORMS_CACHE_TTL_SECONDS,
    asfisMaxZipBytes: data.ASFIS_MAX_ZIP_BYTES,
    asfisMaxUncompressedBytes: data.ASFIS_MAX_UNCOMPRESSED_BYTES,
  };
}

export const config = loadConfig();
