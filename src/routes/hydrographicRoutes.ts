import { Router, Request, Response, NextFunction } from 'express';
import { RateLimitRequestHandler } from 'express-rate-limit';
import { z } from 'zod';
import { HydrographicService } from '../services/hydrographicService';
import { validateQuery, validateBody } from '../middlewares/validationMiddleware';
import { authMiddleware } from '../middlewares/authMiddleware';
import { requireRole } from '../middlewares/roleMiddleware';
import {
  hydrographicReadRateLimiter,
  hydrographicValidationRateLimiter,
} from '../middlewares/rateLimiter';
import { isValidCalendarUtcIso } from '../services/hydrographic/validationStatistics';

const DEFAULT_PREDICTION_RESOLUTION_MINUTES = 10;
const MAX_PREDICTION_POINTS = 50000;

function getHydroService(): HydrographicService {
  return new HydrographicService();
}

const utcIsoDateSchema = z.string().refine((val) => isValidCalendarUtcIso(val), {
  message: 'Timestamp must be a valid ISO 8601 UTC string ending in Z (e.g. 2026-11-08T00:00:00Z)',
});

const validateTideSchema = z
  .object({
    startDateUtc: utcIsoDateSchema.optional(),
    endDateUtc: utcIsoDateSchema.optional(),
    allowMarginalData: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.startDateUtc !== undefined && data.endDateUtc !== undefined) {
      const startMs = new Date(data.startDateUtc).getTime();
      const endMs = new Date(data.endDateUtc).getTime();

      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['startDateUtc'],
          message: 'startDateUtc must not be later than endDateUtc',
        });
        return;
      }

      const stepMs = DEFAULT_PREDICTION_RESOLUTION_MINUTES * 60 * 1000;
      const estimatedPoints = Math.floor((endMs - startMs) / stepMs) + 1;
      if (!Number.isFinite(estimatedPoints) || estimatedPoints > MAX_PREDICTION_POINTS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['endDateUtc'],
          message: `Validation period exceeds maximum allowed workload of ${MAX_PREDICTION_POINTS} prediction points`,
        });
      }
    }
  });

const listValidationsSchema = z.object({
  limit: z.coerce.number().min(1).max(100).optional(),
});

export function createHydrographicRouter(options?: {
  readRateLimiter?: RateLimitRequestHandler;
  validationRateLimiter?: RateLimitRequestHandler;
}): Router {
  const router = Router();
  const readLimiter = options?.readRateLimiter ?? hydrographicReadRateLimiter;
  const validationLimiter = options?.validationRateLimiter ?? hydrographicValidationRateLimiter;

  /**
   * GET /api/v1/hydrographic/stations
   * List all hydrographic stations (static local read)
   */
  router.get('/stations', (_req: Request, res: Response, next: NextFunction) => {
    try {
      const stations = getHydroService().getStations();
      res.json({ count: stations.length, stations });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/v1/hydrographic/stations/:stationId
   * Get station detail (single PK read)
   */
  router.get('/stations/:stationId', (req: Request, res: Response, next: NextFunction) => {
    try {
      const station = getHydroService().getStation(req.params.stationId);
      if (!station) {
        return res.status(404).json({ error: `Station not found: '${req.params.stationId}'` });
      }
      res.json(station);
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/v1/hydrographic/stations/:stationId/quality
   * Get station data quality and calibration readiness report
   */
  router.get(
    '/stations/:stationId/quality',
    readLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const report = getHydroService().getStationQualityReport(req.params.stationId);
        res.json(report);
      } catch (err: unknown) {
        if (err instanceof Error && err.message.startsWith('Station not found:')) {
          return res.status(404).json({ error: err.message });
        }
        next(err);
      }
    }
  );

  /**
   * POST /api/v1/hydrographic/stations/:stationId/validate
   * Run empirical validation for station (authenticated & rate-limited)
   */
  router.post(
    '/stations/:stationId/validate',
    authMiddleware,
    requireRole('ADMIN'),
    validationLimiter,
    validateBody(validateTideSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { stationId } = req.params;
        const { startDateUtc, endDateUtc, allowMarginalData } = req.body;

        const result = await getHydroService().runValidation({
          stationId,
          startDateUtc,
          endDateUtc,
          allowMarginalData,
        });

        res.status(200).json(result);
      } catch (err: any) {
        if (err?.message && err.message.includes('Station not found')) {
          return res.status(404).json({ error: err.message });
        }
        if (
          err?.message &&
          (err.message.includes('Excessive prediction workload') ||
            err.message.includes('Invalid prediction period bounds'))
        ) {
          return res.status(400).json({ error: 'Invalid validation period or excessive workload' });
        }
        next(err);
      }
    }
  );

  /**
   * GET /api/v1/hydrographic/stations/:stationId/validations
   * List historical validation runs for a station
   */
  router.get(
    '/stations/:stationId/validations',
    readLimiter,
    validateQuery(listValidationsSchema),
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const { stationId } = req.params;
        const limit = req.query.limit ? Number(req.query.limit) : 50;
        const service = getHydroService();

        const station = service.getStation(stationId);
        if (!station) {
          return res.status(404).json({ error: `Station not found: '${stationId}'` });
        }

        const runs = service.getValidationRuns(stationId, limit);
        res.json({ count: runs.length, stationId, runs });
      } catch (err) {
        next(err);
      }
    }
  );

  /**
   * GET /api/v1/hydrographic/validations/:id
   * Retrieve a single validation run by ID
   */
  router.get(
    '/validations/:id',
    readLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = getHydroService().getValidationRun(req.params.id);
        if (!run) {
          return res.status(404).json({ error: `Validation run not found: '${req.params.id}'` });
        }
        res.json(run);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

export default createHydrographicRouter();
