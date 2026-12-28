import { Router, Request, Response, NextFunction } from 'express';
import { RateLimitRequestHandler, rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { HydrographicService } from '../services/hydrographicService';
import { HydrographicValidationJobWorker } from '../services/hydrographic/validationJobWorker';
import { ValidationJobRepository } from '../data/validationJobRepository';
import { validateQuery, validateBody } from '../middlewares/validationMiddleware';
import { authMiddleware } from '../middlewares/authMiddleware';
import { requireRole } from '../middlewares/roleMiddleware';
import {
  hydrographicReadRateLimiter,
  hydrographicValidationRateLimiter,
} from '../middlewares/rateLimiter';
import {
  HYDROGRAPHIC_VALIDATION_JOB_STATUSES,
  toValidationJobApi,
  ValidationJobApiResponse,
  ValidationJobListFilters,
} from '../domain/validationJob';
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

const listJobsSchema = z.object({
  status: z.enum(HYDROGRAPHIC_VALIDATION_JOB_STATUSES as unknown as [string, ...string[]]).optional(),
  stationId: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(100000).optional(),
});

export const HYDROGRAPHIC_JOB_READ_RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const HYDROGRAPHIC_JOB_READ_RATE_LIMIT_MAX = 120;

export function createHydrographicJobReadRateLimiter(options?: {
  windowMs?: number;
  max?: number;
  skipInTests?: boolean;
}): RateLimitRequestHandler {
  const windowMs = options?.windowMs ?? HYDROGRAPHIC_JOB_READ_RATE_LIMIT_WINDOW_MS;
  const max = options?.max ?? HYDROGRAPHIC_JOB_READ_RATE_LIMIT_MAX;

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
    keyGenerator: (req: Request) => {
      const user = req as Request & { user?: { id?: unknown } };
      if (user.user?.id && typeof user.user.id === 'string' && user.user.id.trim() !== '') {
        return `user:${user.user.id}`;
      }
      return ipKeyGenerator(req.ip || '127.0.0.1');
    },
    message: {
      error: 'Too many hydrographic job requests. Please try again later.',
    },
    skip: (_req: Request, _res: Response) => {
      if (options?.skipInTests && process.env.NODE_ENV === 'test') return true;
      return false;
    },
  });
}

export const hydrographicJobReadRateLimiter = createHydrographicJobReadRateLimiter();

export function createHydrographicRouter(options?: {
  readRateLimiter?: RateLimitRequestHandler;
  validationRateLimiter?: RateLimitRequestHandler;
  jobReadRateLimiter?: RateLimitRequestHandler;
  jobWorker?: HydrographicValidationJobWorker | null;
}): Router {
  const router = Router();
  const readLimiter = options?.readRateLimiter ?? hydrographicReadRateLimiter;
  const validationLimiter = options?.validationRateLimiter ?? hydrographicValidationRateLimiter;
  const jobReadLimiter =
    options?.jobReadRateLimiter ?? hydrographicJobReadRateLimiter;
  const jobWorker = options?.jobWorker ?? null;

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
   * Enqueue an empirical validation job and return HTTP 202 immediately.
   */
  router.post(
    '/stations/:stationId/validate',
    authMiddleware,
    requireRole('ADMIN'),
    validationLimiter,
    validateBody(validateTideSchema),
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const { stationId } = req.params;
        const { startDateUtc, endDateUtc, allowMarginalData } = req.body;

        const station = getHydroService().getStation(stationId);
        if (!station) {
          return res.status(404).json({ error: `Station not found: '${stationId}'` });
        }

if (!jobWorker) {
          return res.status(503).json({ error: 'Hydrographic validation job worker is unavailable' });
        }

        if (jobWorker && !jobWorker.isAcceptingJobs()) {
          return res.status(503).json({ error: 'Hydrographic validation job worker is shutting down' });
        }

        const hasStart = startDateUtc !== undefined;
        const hasEnd = endDateUtc !== undefined;
        if (hasStart !== hasEnd) {
          const nowMs = Date.now();
          const startMs = hasStart ? new Date(startDateUtc as string).getTime() : nowMs;
          const endMs = hasEnd ? new Date(endDateUtc as string).getTime() : nowMs;
          const stepMs = DEFAULT_PREDICTION_RESOLUTION_MINUTES * 60 * 1000;
          const estimatedPoints =
            startMs <= endMs ? Math.floor((endMs - startMs) / stepMs) + 1 : 0;
          if (
            startMs <= endMs &&
            (!Number.isFinite(estimatedPoints) || estimatedPoints > MAX_PREDICTION_POINTS)
          ) {
            return res
              .status(400)
              .json({ error: 'Invalid validation period or excessive workload' });
          }
        }

        const jobRepository =
          jobWorker && typeof jobWorker.getRepository === 'function'
            ? jobWorker.getRepository()
            : new ValidationJobRepository();

        const jobId = randomUUID();
        const createdAtUtc = new Date().toISOString();
        const parameters = {
          startDateUtc,
          endDateUtc,
          allowMarginalData,
        };

        jobRepository.createJob({
          id: jobId,
          stationId,
          parameters,
          createdAtUtc,
        });

        jobWorker?.enqueue(jobId);

        res.status(202).json({
          jobId,
          id: jobId,
          stationId,
          status: 'QUEUED',
          statusUrl: `/api/v1/hydrographic/validation-jobs/${jobId}`,
          createdAtUtc,
        });
      } catch (err) {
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

  /**
   * GET /api/v1/hydrographic/validation-jobs/:jobId
   * Retrieve the persisted state and safe result/error metadata of a validation job (ADMIN)
   */
  router.get(
    '/validation-jobs/:jobId',
    authMiddleware,
    requireRole('ADMIN'),
    jobReadLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const jobRepository =
          jobWorker && typeof jobWorker.getRepository === 'function'
            ? jobWorker.getRepository()
            : new ValidationJobRepository();

        const job = jobRepository.getJob(req.params.jobId);
        if (!job) {
          return res
            .status(404)
            .json({ error: `Validation job not found: '${req.params.jobId}'` });
        }
        res.json(toValidationJobApi(job));
      } catch (err) {
        next(err);
      }
    }
  );

  /**
   * GET /api/v1/hydrographic/validation-jobs
   * List validation jobs with bounded pagination and optional filters (ADMIN)
   */
  router.get(
    '/validation-jobs',
    authMiddleware,
    requireRole('ADMIN'),
    jobReadLimiter,
    validateQuery(listJobsSchema),
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const query = req.query as {
          status?: (typeof HYDROGRAPHIC_VALIDATION_JOB_STATUSES)[number];
          stationId?: string;
          limit?: number;
          offset?: number;
        };
        const filters: ValidationJobListFilters = {};
        if (query.status) filters.status = query.status;
        if (query.stationId) filters.stationId = query.stationId;

        const limit = query.limit ?? 50;
        const offset = query.offset ?? 0;
        const jobRepository =
          jobWorker && typeof jobWorker.getRepository === 'function'
            ? jobWorker.getRepository()
            : new ValidationJobRepository();
        const page = jobRepository.listJobs(filters, limit, offset);

        const body: {
          count: number;
          total: number;
          limit: number;
          offset: number;
          jobs: ValidationJobApiResponse[];
        } = {
          count: page.jobs.length,
          total: page.total,
          limit: page.limit,
          offset: page.offset,
          jobs: page.jobs.map(toValidationJobApi),
        };
        res.json(body);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

export default createHydrographicRouter();
