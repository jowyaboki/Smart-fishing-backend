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
