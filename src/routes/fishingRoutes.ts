import { Router, Request, Response, NextFunction } from 'express';
import { RateLimitRequestHandler } from 'express-rate-limit';
import { z } from 'zod';
import { SmartFishingScoreEngine } from '../domain/scoringEngine';
import { validateBody } from '../middlewares/validationMiddleware';
import { fishingScoreRateLimiter } from '../middlewares/rateLimiter';

const MIN_WATER_TEMP_C = -5;
const MAX_WATER_TEMP_C = 50;

const calculateScoreSchema = z
  .object({
    waveHeightMeters: z.number().finite().min(0).max(30),
    windSpeedKmh: z.number().finite().min(0).max(200),
    pressureHpa: z.number().finite().min(800).max(1100).default(1015),
    tideType: z.enum(['Rising', 'High', 'Falling', 'Low']),
    solunarRating: z.number().finite().min(0).max(100).default(70),
    timeOfDayHours: z.number().finite().min(0).max(24).default(12),
    targetSpeciesOptimalTide: z.enum(['Rising', 'High', 'Falling', 'Low']).optional(),
    targetSpeciesOptimalWindMax: z.number().finite().min(0).max(200).optional(),
    waterTemperature: z.number().finite().min(MIN_WATER_TEMP_C).max(MAX_WATER_TEMP_C).optional(),
    targetSpeciesOptimalWaterTempMin: z.number().finite().min(MIN_WATER_TEMP_C).max(MAX_WATER_TEMP_C).optional(),
    targetSpeciesOptimalWaterTempMax: z.number().finite().min(MIN_WATER_TEMP_C).max(MAX_WATER_TEMP_C).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.targetSpeciesOptimalWaterTempMin !== undefined &&
      data.targetSpeciesOptimalWaterTempMax !== undefined &&
      data.targetSpeciesOptimalWaterTempMin > data.targetSpeciesOptimalWaterTempMax
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetSpeciesOptimalWaterTempMin'],
        message: 'targetSpeciesOptimalWaterTempMin must not exceed targetSpeciesOptimalWaterTempMax',
      });
    }
  });

export function createFishingRouter(
  rateLimiter: RateLimitRequestHandler = fishingScoreRateLimiter
): Router {
  const router = Router();

  router.post('/score', rateLimiter, validateBody(calculateScoreSchema), (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = SmartFishingScoreEngine.calculate(req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export default createFishingRouter();
