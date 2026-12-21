import { Router, Request, Response, NextFunction } from 'express';
import { RateLimitRequestHandler } from 'express-rate-limit';
import { z } from 'zod';
import { MarineService } from '../services/marineService';
import { validateQuery } from '../middlewares/validationMiddleware';
import {
  marineForecastRateLimiter,
  marineTidesRateLimiter,
} from '../middlewares/rateLimiter';
import { isValidCalendarUtcIso } from '../services/hydrographic/validationStatistics';

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidTideDateParam(value: string): boolean {
  if (DATE_ONLY_REGEX.test(value)) {
    return isValidCalendarUtcIso(`${value}T00:00:00Z`);
  }
  return isValidCalendarUtcIso(value);
}

const forecastQuerySchema = z.object({
  latitude: z.coerce.number().min(-90).max(90),
  longitude: z.coerce.number().min(-180).max(180),
  days: z.coerce.number().min(1).max(7).optional(),
});

const tidesQuerySchema = z.object({
  latitude: z.coerce.number().min(-90).max(90),
  longitude: z.coerce.number().min(-180).max(180),
  date: z
    .string()
    .refine(isValidTideDateParam, {
      message: 'Date must be a valid calendar date in YYYY-MM-DD or ISO 8601 UTC format ending in Z',
    })
    .optional(),
});

export function createMarineRouter(options?: {
  forecastRateLimiter?: RateLimitRequestHandler;
  tidesRateLimiter?: RateLimitRequestHandler;
}): Router {
  const router = Router();
  const forecastLimiter = options?.forecastRateLimiter ?? marineForecastRateLimiter;
  const tidesLimiter = options?.tidesRateLimiter ?? marineTidesRateLimiter;

  router.get(
    '/forecast',
    forecastLimiter,
    validateQuery(forecastQuerySchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const forecast = await MarineService.getForecast(req.query as any);
        res.json(forecast);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/tides',
    tidesLimiter,
    validateQuery(tidesQuerySchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { latitude, longitude, date } = req.query as unknown as z.infer<typeof tidesQuerySchema>;
        const tides = await MarineService.getTides(latitude, longitude, date);
        res.json(tides);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

export default createMarineRouter();
