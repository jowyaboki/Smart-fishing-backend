import { rateLimit, ipKeyGenerator, RateLimitRequestHandler } from 'express-rate-limit';
import { Request, Response } from 'express';
import { AuthenticatedRequest } from './authMiddleware';

export function createAuthRateLimiter(options?: {
  windowMs?: number;
  max?: number;
  skipInTests?: boolean;
}): RateLimitRequestHandler {
  const windowMs = options?.windowMs ?? 15 * 60 * 1000; // 15 minutes
  const max = options?.max ?? 10; // 10 attempts
  const skipInTests = options?.skipInTests ?? true;

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true, // Return standard `RateLimit-*` headers
    legacyHeaders: false, // Disable the `X-RateLimit-*` headers
    validate: { xForwardedForHeader: false }, // Prevent unhandled exceptions when clients send spoofed headers
    message: {
      error: 'Too many authentication attempts from this IP, please try again after 15 minutes',
    },
    skip: (_req: Request, _res: Response) => {
      if (skipInTests && process.env.NODE_ENV === 'test') {
        return true;
      }
      return false;
    },
  });
}

export const authRateLimiter = createAuthRateLimiter();

export const HYDROGRAPHIC_VALIDATION_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const HYDROGRAPHIC_VALIDATION_RATE_LIMIT_MAX = 10; // 10 validation runs per 15-minute window

export function createHydrographicValidationRateLimiter(options?: {
  windowMs?: number;
  max?: number;
  skipInTests?: boolean;
}): RateLimitRequestHandler {
  const windowMs = options?.windowMs ?? HYDROGRAPHIC_VALIDATION_RATE_LIMIT_WINDOW_MS;
  const max = options?.max ?? HYDROGRAPHIC_VALIDATION_RATE_LIMIT_MAX;
  const skipInTests = options?.skipInTests ?? false;

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
    keyGenerator: (req: AuthenticatedRequest) => {
      if (req.user?.id && typeof req.user.id === 'string' && req.user.id.trim() !== '') {
        return `user:${req.user.id}`;
      }
      return ipKeyGenerator(req.ip || '127.0.0.1');
    },
    message: {
      error: 'Too many hydrographic validation requests. Please try again later.',
    },
    skip: (_req: Request, _res: Response) => {
      if (skipInTests && process.env.NODE_ENV === 'test') {
        return true;
      }
      return false;
    },
  });
}

export const hydrographicValidationRateLimiter = createHydrographicValidationRateLimiter();

export const AI_ASSISTANT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const AI_ASSISTANT_RATE_LIMIT_MAX = 10; // 10 requests per IP per 15-minute window
export const AI_ASSISTANT_UNKNOWN_IP_KEY = 'ai-assistant:unknown-ip';

export function createAiAssistantRateLimiter(options?: {
  windowMs?: number;
  max?: number;
  skipInTests?: boolean;
}): RateLimitRequestHandler {
  const windowMs = options?.windowMs ?? AI_ASSISTANT_RATE_LIMIT_WINDOW_MS;
  const max = options?.max ?? AI_ASSISTANT_RATE_LIMIT_MAX;
  const skipInTests = options?.skipInTests ?? false;

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    keyGenerator: (req: Request) => {
      const rawIp =
        typeof req.ip === 'string' && req.ip.trim() !== ''
          ? req.ip.trim()
          : typeof req.socket?.remoteAddress === 'string' && req.socket.remoteAddress.trim() !== ''
            ? req.socket.remoteAddress.trim()
            : undefined;

      if (!rawIp) {
        return AI_ASSISTANT_UNKNOWN_IP_KEY;
      }

      return ipKeyGenerator(rawIp);
    },
    message: {
      error: 'Too many AI fishing assistant requests from this IP, please try again after 15 minutes',
    },
    skip: (_req: Request, _res: Response) => {
      if (skipInTests && process.env.NODE_ENV === 'test') {
        return true;
      }
      return false;
    },
  });
}

export const aiAssistantRateLimiter = createAiAssistantRateLimiter();

export const authRefreshRateLimiter = createAuthRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  skipInTests: true,
});

export const authLogoutRateLimiter = createAuthRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  skipInTests: true,
});

export const MARINE_FORECAST_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
export const MARINE_FORECAST_RATE_LIMIT_MAX = 30; // 30 requests per IP per minute
export const MARINE_FORECAST_UNKNOWN_IP_KEY = 'marine-forecast:unknown-ip';

export const MARINE_TIDES_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
export const MARINE_TIDES_RATE_LIMIT_MAX = 60; // 60 requests per IP per minute
export const MARINE_TIDES_UNKNOWN_IP_KEY = 'marine-tides:unknown-ip';

export const FISHING_SCORE_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
export const FISHING_SCORE_RATE_LIMIT_MAX = 60; // 60 requests per IP per minute
export const FISHING_SCORE_UNKNOWN_IP_KEY = 'fishing-score:unknown-ip';

export const HYDROGRAPHIC_READ_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
export const HYDROGRAPHIC_READ_RATE_LIMIT_MAX = 60; // 60 requests per IP per minute
export const HYDROGRAPHIC_READ_UNKNOWN_IP_KEY = 'hydrographic-read:unknown-ip';

export const ENCYCLOPEDIA_SEARCH_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
export const ENCYCLOPEDIA_SEARCH_RATE_LIMIT_MAX = 60; // 60 requests per IP per minute
export const ENCYCLOPEDIA_SEARCH_UNKNOWN_IP_KEY = 'encyclopedia-search:unknown-ip';

export interface PublicRateLimiterOptions {
  windowMs?: number;
  max?: number;
  skipInTests?: boolean;
}

function createPublicIpRateLimiter(config: {
  defaultWindowMs: number;
  defaultMax: number;
  unknownIpKey: string;
  errorMessage: string;
  options?: PublicRateLimiterOptions;
}): RateLimitRequestHandler {
  const windowMs = config.options?.windowMs ?? config.defaultWindowMs;
  const max = config.options?.max ?? config.defaultMax;
  const skipInTests = config.options?.skipInTests ?? false;

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    keyGenerator: (req: Request) => {
      const rawIp =
        typeof req.ip === 'string' && req.ip.trim() !== ''
          ? req.ip.trim()
          : typeof req.socket?.remoteAddress === 'string' && req.socket.remoteAddress.trim() !== ''
            ? req.socket.remoteAddress.trim()
            : undefined;

      if (!rawIp) {
        return config.unknownIpKey;
      }

      return ipKeyGenerator(rawIp);
    },
    message: {
      error: config.errorMessage,
    },
    skip: (_req: Request, _res: Response) => {
      if (skipInTests && process.env.NODE_ENV === 'test') {
        return true;
      }
      return false;
    },
  });
}

export function createMarineForecastRateLimiter(
  options?: PublicRateLimiterOptions
): RateLimitRequestHandler {
  return createPublicIpRateLimiter({
    defaultWindowMs: MARINE_FORECAST_RATE_LIMIT_WINDOW_MS,
    defaultMax: MARINE_FORECAST_RATE_LIMIT_MAX,
    unknownIpKey: MARINE_FORECAST_UNKNOWN_IP_KEY,
    errorMessage: 'Too many marine forecast requests from this IP, please try again shortly',
    options,
  });
}

export function createMarineTidesRateLimiter(
  options?: PublicRateLimiterOptions
): RateLimitRequestHandler {
  return createPublicIpRateLimiter({
    defaultWindowMs: MARINE_TIDES_RATE_LIMIT_WINDOW_MS,
    defaultMax: MARINE_TIDES_RATE_LIMIT_MAX,
    unknownIpKey: MARINE_TIDES_UNKNOWN_IP_KEY,
    errorMessage: 'Too many tide prediction requests from this IP, please try again shortly',
    options,
  });
}

export function createFishingScoreRateLimiter(
  options?: PublicRateLimiterOptions
): RateLimitRequestHandler {
  return createPublicIpRateLimiter({
    defaultWindowMs: FISHING_SCORE_RATE_LIMIT_WINDOW_MS,
    defaultMax: FISHING_SCORE_RATE_LIMIT_MAX,
    unknownIpKey: FISHING_SCORE_UNKNOWN_IP_KEY,
    errorMessage: 'Too many fishing score requests from this IP, please try again shortly',
    options,
  });
}

export function createHydrographicReadRateLimiter(
  options?: PublicRateLimiterOptions
): RateLimitRequestHandler {
  return createPublicIpRateLimiter({
    defaultWindowMs: HYDROGRAPHIC_READ_RATE_LIMIT_WINDOW_MS,
    defaultMax: HYDROGRAPHIC_READ_RATE_LIMIT_MAX,
    unknownIpKey: HYDROGRAPHIC_READ_UNKNOWN_IP_KEY,
    errorMessage: 'Too many hydrographic read requests from this IP, please try again shortly',
    options,
  });
}

export function createEncyclopediaSearchRateLimiter(
  options?: PublicRateLimiterOptions
): RateLimitRequestHandler {
  return createPublicIpRateLimiter({
    defaultWindowMs: ENCYCLOPEDIA_SEARCH_RATE_LIMIT_WINDOW_MS,
    defaultMax: ENCYCLOPEDIA_SEARCH_RATE_LIMIT_MAX,
    unknownIpKey: ENCYCLOPEDIA_SEARCH_UNKNOWN_IP_KEY,
    errorMessage: 'Too many encyclopedia search requests from this IP, please try again shortly',
    options,
  });
}

export const marineForecastRateLimiter = createMarineForecastRateLimiter();
export const marineTidesRateLimiter = createMarineTidesRateLimiter();
export const fishingScoreRateLimiter = createFishingScoreRateLimiter();
export const hydrographicReadRateLimiter = createHydrographicReadRateLimiter();
export const encyclopediaSearchRateLimiter = createEncyclopediaSearchRateLimiter();

export const ENCYCLOPEDIA_ADMIN_DISCOVERY_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
export const ENCYCLOPEDIA_ADMIN_DISCOVERY_RATE_LIMIT_MAX = 10; // 10 discovery calls per user per minute

export function createEncyclopediaAdminDiscoveryRateLimiter(options?: {
  windowMs?: number;
  max?: number;
  skipInTests?: boolean;
}): RateLimitRequestHandler {
  const windowMs = options?.windowMs ?? ENCYCLOPEDIA_ADMIN_DISCOVERY_RATE_LIMIT_WINDOW_MS;
  const max = options?.max ?? ENCYCLOPEDIA_ADMIN_DISCOVERY_RATE_LIMIT_MAX;
  const skipInTests = options?.skipInTests ?? false;

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
    keyGenerator: (req: AuthenticatedRequest) => {
      if (req.user?.id && typeof req.user.id === 'string' && req.user.id.trim() !== '') {
        return `user:${req.user.id}`;
      }
      return ipKeyGenerator(req.ip || '127.0.0.1');
    },
    message: {
      error: 'Too many taxonomy discovery requests. Please try again shortly.',
    },
    skip: (_req: Request, _res: Response) => {
      if (skipInTests && process.env.NODE_ENV === 'test') {
        return true;
      }
      return false;
    },
  });
}

export const encyclopediaAdminDiscoveryRateLimiter = createEncyclopediaAdminDiscoveryRateLimiter();

export const ENCYCLOPEDIA_ADMIN_READ_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
export const ENCYCLOPEDIA_ADMIN_READ_RATE_LIMIT_MAX = 60; // 60 candidate reads per user per minute

export const ENCYCLOPEDIA_ADMIN_REVIEW_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
export const ENCYCLOPEDIA_ADMIN_REVIEW_RATE_LIMIT_MAX = 30; // 30 review decisions per user per minute

export const ENCYCLOPEDIA_ADMIN_PUBLISH_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
export const ENCYCLOPEDIA_ADMIN_PUBLISH_RATE_LIMIT_MAX = 15; // 15 publish/withdraw calls per user per minute

function createUserScopedAdminRateLimiter(config: {
  defaultWindowMs: number;
  defaultMax: number;
  errorMessage: string;
  options?: {
    windowMs?: number;
    max?: number;
    skipInTests?: boolean;
  };
}): RateLimitRequestHandler {
  const windowMs = config.options?.windowMs ?? config.defaultWindowMs;
  const max = config.options?.max ?? config.defaultMax;
  const skipInTests = config.options?.skipInTests ?? false;

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
    keyGenerator: (req: AuthenticatedRequest) => {
      if (req.user?.id && typeof req.user.id === 'string' && req.user.id.trim() !== '') {
        return `user:${req.user.id}`;
      }
      return ipKeyGenerator(req.ip || '127.0.0.1');
    },
    message: {
      error: config.errorMessage,
    },
    skip: (_req: Request, _res: Response) => {
      if (skipInTests && process.env.NODE_ENV === 'test') {
        return true;
      }
      return false;
    },
  });
}

export function createEncyclopediaAdminReadRateLimiter(options?: {
  windowMs?: number;
  max?: number;
  skipInTests?: boolean;
}): RateLimitRequestHandler {
  return createUserScopedAdminRateLimiter({
    defaultWindowMs: ENCYCLOPEDIA_ADMIN_READ_RATE_LIMIT_WINDOW_MS,
    defaultMax: ENCYCLOPEDIA_ADMIN_READ_RATE_LIMIT_MAX,
    errorMessage: 'Too many taxonomy candidate read requests. Please try again shortly.',
    options,
  });
}

export function createEncyclopediaAdminReviewRateLimiter(options?: {
  windowMs?: number;
  max?: number;
  skipInTests?: boolean;
}): RateLimitRequestHandler {
  return createUserScopedAdminRateLimiter({
    defaultWindowMs: ENCYCLOPEDIA_ADMIN_REVIEW_RATE_LIMIT_WINDOW_MS,
    defaultMax: ENCYCLOPEDIA_ADMIN_REVIEW_RATE_LIMIT_MAX,
    errorMessage: 'Too many taxonomy review decision requests. Please try again shortly.',
    options,
  });
}

export function createEncyclopediaAdminPublishRateLimiter(options?: {
  windowMs?: number;
  max?: number;
  skipInTests?: boolean;
}): RateLimitRequestHandler {
  return createUserScopedAdminRateLimiter({
    defaultWindowMs: ENCYCLOPEDIA_ADMIN_PUBLISH_RATE_LIMIT_WINDOW_MS,
    defaultMax: ENCYCLOPEDIA_ADMIN_PUBLISH_RATE_LIMIT_MAX,
    errorMessage: 'Too many taxonomy publication or withdrawal requests. Please try again shortly.',
    options,
  });
}

export const encyclopediaAdminReadRateLimiter = createEncyclopediaAdminReadRateLimiter();
export const encyclopediaAdminReviewRateLimiter = createEncyclopediaAdminReviewRateLimiter();
export const encyclopediaAdminPublishRateLimiter = createEncyclopediaAdminPublishRateLimiter();



