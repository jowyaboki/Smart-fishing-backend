import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { JournalService } from '../services/journalService';
import { authMiddleware, AuthenticatedRequest } from '../middlewares/authMiddleware';
import { validateBody, validateQuery } from '../middlewares/validationMiddleware';
import { parseInstantUtc } from '../utils/temporal';
import { runIdempotent } from '../services/idempotencyService';

const router = Router();

// Require auth for all journal & catch actions
router.use(authMiddleware);

const MAX_SHORT_TEXT_LENGTH = 200;
const MAX_SPECIES_NAME_LENGTH = 120;
const MAX_NOTES_LENGTH = 2000;
const MAX_SESSION_ID_LENGTH = 128;
const MAX_PHOTO_URL_LENGTH = 2048;
const MIN_WATER_TEMP_C = -5;
const MAX_WATER_TEMP_C = 50;
const MAX_CATCH_WEIGHT_KG = 1000;
const MAX_CATCH_LENGTH_CM = 1000;
const MAX_DEPTH_METERS = 11000;

const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/;

function isSafeHttpPhotoUrl(value: string): boolean {
  if (value.length === 0 || value.length > MAX_PHOTO_URL_LENGTH) {
    return false;
  }
  if (value !== value.trim() || CONTROL_CHARS_REGEX.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

const isoTimestampSchema = z.string().refine((value) => parseInstantUtc(value) !== null, {
  message: 'Timestamp must be a valid ISO 8601 date-time with an explicit UTC offset or Z suffix (e.g. 2026-12-18T06:30:00Z or +01:00)',
});

const safePhotoUrlSchema = z.string().refine(isSafeHttpPhotoUrl, {
  message: `Photo URL must be a valid http or https URL without control characters or surrounding whitespace (max ${MAX_PHOTO_URL_LENGTH} characters)`,
});

// Keep default strip behavior (not .strict()) so spoofed userId payloads remain safely ignored as verified by journal isolation tests.
const createSessionSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, 'Title is required')
      .max(MAX_SHORT_TEXT_LENGTH, `Title must not exceed ${MAX_SHORT_TEXT_LENGTH} characters`),
    spotName: z
      .string()
      .trim()
      .min(1, 'Spot name is required')
      .max(MAX_SHORT_TEXT_LENGTH, `Spot name must not exceed ${MAX_SHORT_TEXT_LENGTH} characters`),
    latitude: z.number().finite('Latitude must be a finite number').min(-90).max(90),
    longitude: z.number().finite('Longitude must be a finite number').min(-180).max(180),
    startTime: isoTimestampSchema,
    endTime: isoTimestampSchema.optional(),
    waterTemperature: z
      .number()
      .finite('Water temperature must be a finite number')
      .min(MIN_WATER_TEMP_C, `Water temperature must be at least ${MIN_WATER_TEMP_C}°C`)
      .max(MAX_WATER_TEMP_C, `Water temperature must not exceed ${MAX_WATER_TEMP_C}°C`)
      .optional(),
    notes: z.string().max(MAX_NOTES_LENGTH, `Notes must not exceed ${MAX_NOTES_LENGTH} characters`).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.endTime !== undefined) {
      const startMs = new Date(data.startTime).getTime();
      const endMs = new Date(data.endTime).getTime();
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['endTime'],
          message: 'endTime must not be earlier than startTime',
        });
      }
    }
  });

const createCatchSchema = z.object({
  sessionId: z
    .string()
    .trim()
    .min(1, 'Session ID is required')
    .max(MAX_SESSION_ID_LENGTH, `Session ID must not exceed ${MAX_SESSION_ID_LENGTH} characters`),
  speciesName: z
    .string()
    .trim()
    .min(1, 'Species name is required')
    .max(MAX_SPECIES_NAME_LENGTH, `Species name must not exceed ${MAX_SPECIES_NAME_LENGTH} characters`),
  weightKg: z
    .number()
    .finite('Weight must be a finite number')
    .positive('Weight must be greater than 0')
    .max(MAX_CATCH_WEIGHT_KG, `Weight must not exceed ${MAX_CATCH_WEIGHT_KG} kg`)
    .optional(),
  lengthCm: z
    .number()
    .finite('Length must be a finite number')
    .positive('Length must be greater than 0')
    .max(MAX_CATCH_LENGTH_CM, `Length must not exceed ${MAX_CATCH_LENGTH_CM} cm`)
    .optional(),
  baitUsed: z
    .string()
    .trim()
    .max(MAX_SHORT_TEXT_LENGTH, `Bait used must not exceed ${MAX_SHORT_TEXT_LENGTH} characters`)
    .optional(),
  depthMeters: z
    .number()
    .finite('Depth must be a finite number')
    .positive('Depth must be greater than 0')
    .max(MAX_DEPTH_METERS, `Depth must not exceed ${MAX_DEPTH_METERS} meters`)
    .optional(),
  caughtAt: isoTimestampSchema.optional(),
  notes: z.string().max(MAX_NOTES_LENGTH, `Notes must not exceed ${MAX_NOTES_LENGTH} characters`).optional(),
  photoUrl: safePhotoUrlSchema.optional(),
});

const journalPeriodQuerySchema = z
  .object({
    from: isoTimestampSchema.optional(),
    to: isoTimestampSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const fromParsed = parseInstantUtc(data.from);
    const toParsed = parseInstantUtc(data.to);
    if (fromParsed && toParsed && toParsed.epochMs <= fromParsed.epochMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'to must be after from',
      });
    }
  });

const updateSessionSchema = z
  .object({
    startTime: isoTimestampSchema.optional(),
    endTime: isoTimestampSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.startTime === undefined && data.endTime === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: 'Provide at least one of startTime or endTime',
      });
    }
  });

const updateCatchSchema = z
  .object({
    caughtAt: isoTimestampSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.caughtAt === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: 'Provide caughtAt',
      });
    }
  });

function getAuthenticatedUserId(req: AuthenticatedRequest, res: Response): string | null {
  const userId = req.user?.id;
  if (!userId || typeof userId !== 'string' || userId.trim() === '') {
    res.status(401).json({ error: 'Unauthorized: missing authenticated user context' });
    return null;
  }
  return userId;
}

router.post('/sessions', validateBody(createSessionSchema), (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const userId = getAuthenticatedUserId(req, res);
    if (!userId) return;

    const key = (req.headers['idempotency-key'] as string | undefined)?.trim() || undefined;
    const idem = runIdempotent(userId, 'journal.sessions.create', key, req.body, () =>
      JournalService.createSession(userId, req.body)
    );
    if (idem) {
      res.status(idem.status).json(idem.body);
      return;
    }

    const session = JournalService.createSession(userId, req.body);
    res.status(201).json(session);
  } catch (err) {
    next(err);
  }
});

router.get('/sessions', validateQuery(journalPeriodQuerySchema), (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const userId = getAuthenticatedUserId(req, res);
    if (!userId) return;

    const { from, to } = req.query as { from?: string; to?: string };
    const sessions = JournalService.getSessions(userId, { fromIso: from, toIso: to });
    res.json({ sessions });
  } catch (err) {
    next(err);
  }
});

router.get('/sessions/:id', (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const userId = getAuthenticatedUserId(req, res);
    if (!userId) return;

    const session = JournalService.getSessionById(userId, req.params.id);
    if (!session) {
      res.status(404).json({ error: 'Fishing session not found' });
      return;
    }
    res.json(session);
  } catch (err) {
    next(err);
  }
});

router.post('/catches', validateBody(createCatchSchema), (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const userId = getAuthenticatedUserId(req, res);
    if (!userId) return;

    const key = (req.headers['idempotency-key'] as string | undefined)?.trim() || undefined;
    const idem = runIdempotent(userId, 'journal.catches.create', key, req.body, () =>
      JournalService.addCatch(userId, req.body)
    );
    if (idem) {
      if (idem.status === 404) {
        res.status(404).json(idem.body);
        return;
      }
      res.status(idem.status).json(idem.body);
      return;
    }

    const catchRecord = JournalService.addCatch(userId, req.body);
    res.status(201).json(catchRecord);
  } catch (err: any) {
    if (err instanceof Error && err.message === 'Session not found or does not belong to user') {
      res.status(404).json({ error: err.message });
      return;
    }
    next(err);
  }
});

router.get('/catches', validateQuery(journalPeriodQuerySchema), (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const userId = getAuthenticatedUserId(req, res);
    if (!userId) return;

    const { from, to } = req.query as { from?: string; to?: string };
    const catches = JournalService.getCatches(userId, { fromIso: from, toIso: to });
    res.json({ catches });
  } catch (err) {
    next(err);
  }
});

router.patch('/sessions/:id', validateBody(updateSessionSchema), (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const userId = getAuthenticatedUserId(req, res);
    if (!userId) return;

    const session = JournalService.updateSession(userId, req.params.id, {
      startTime: req.body.startTime,
      endTime: req.body.endTime,
    });
    if (!session) {
      res.status(404).json({ error: 'Fishing session not found' });
      return;
    }
    res.json(session);
  } catch (err: any) {
    if (err instanceof Error && err.message === 'endTime must not be earlier than startTime') {
      res.status(400).json({ error: 'Validation failed', details: [{ field: 'endTime', message: err.message }] });
      return;
    }
    next(err);
  }
});

router.patch('/catches/:id', validateBody(updateCatchSchema), (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const userId = getAuthenticatedUserId(req, res);
    if (!userId) return;

    const catchRecord = JournalService.updateCatch(userId, req.params.id, {
      caughtAt: req.body.caughtAt,
    });
    if (!catchRecord) {
      res.status(404).json({ error: 'Catch record not found' });
      return;
    }
    res.json(catchRecord);
  } catch (err) {
    next(err);
  }
});

export default router;
