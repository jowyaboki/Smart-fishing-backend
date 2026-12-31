import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { authMiddleware, AuthenticatedRequest } from '../middlewares/authMiddleware';
import { requireRole } from '../middlewares/roleMiddleware';
import {
  encyclopediaAdminDiscoveryRateLimiter,
  createEncyclopediaAdminDiscoveryRateLimiter,
  encyclopediaAdminReadRateLimiter,
  createEncyclopediaAdminReadRateLimiter,
  encyclopediaAdminReviewRateLimiter,
  createEncyclopediaAdminReviewRateLimiter,
  encyclopediaAdminPublishRateLimiter,
  createEncyclopediaAdminPublishRateLimiter,
} from '../middlewares/rateLimiter';
import { validateBody, validateQuery } from '../middlewares/validationMiddleware';
import { ACTIVE_DISCOVERY_SOURCE_IDS } from '../services/encyclopedia/providers/taxonomyProviderTypes';
import {
  DiscoveryUnavailableError,
  DiscoveryValidationError,
  TaxonomyDiscoveryService,
} from '../services/encyclopedia/taxonomyDiscoveryService';
import {
  ReviewConflictError,
  ReviewNotFoundError,
  ReviewValidationError,
  TaxonomyReviewService,
} from '../services/encyclopedia/taxonomyReviewService';
import {
  TAXONOMY_CANDIDATE_STATUSES,
  TAXONOMY_DUPLICATE_REASON_CODES,
  TAXONOMY_REJECT_REASON_CODES,
  TAXONOMY_REOPEN_REASON_CODES,
  TAXONOMY_WITHDRAW_REASON_CODES,
  TaxonomyCandidateStatus,
  TaxonomyDuplicateReasonCode,
  TaxonomyRejectReasonCode,
  TaxonomyReopenReasonCode,
  TaxonomyWithdrawReasonCode,
} from '../domain/taxonomyModels';

const CANDIDATE_ID_REGEX = /^tc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPECIES_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DISALLOWED_CONTROL_OR_MARKUP_REGEX = /[\u0000-\u001F\u007F<>]/;

const safeText = (min: number, max: number, fieldName: string) =>
  z
    .string()
    .trim()
    .min(min, `${fieldName} must be at least ${min} characters`)
    .max(max, `${fieldName} must not exceed ${max} characters`)
    .refine((val) => !DISALLOWED_CONTROL_OR_MARKUP_REGEX.test(val), {
      message: `${fieldName} contains disallowed control or markup characters`,
    });

const activeSourceSchema = z.enum(ACTIVE_DISCOVERY_SOURCE_IDS as ['worms', 'fao-asfis']);

export const discoverySearchBodySchema = z
  .object({
    query: safeText(2, 120, 'query'),
    queryType: z.enum(['scientific', 'vernacular', 'external_id']),
    sources: z
      .array(activeSourceSchema)
      .min(1, 'sources must contain at least one enabled source')
      .max(2)
      .optional(),
    externalSource: activeSourceSchema.optional(),
    marineOnly: z.boolean().optional(),
    persistCandidates: z.boolean().default(false),
    limit: z.number().int().min(1).max(20).default(10),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.queryType === 'external_id' && !data.externalSource) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['externalSource'],
        message: 'externalSource is required when queryType is external_id',
      });
    }
  });

export type DiscoverySearchBody = z.infer<typeof discoverySearchBodySchema>;

export const candidateIdParamsSchema = z
  .object({
    candidateId: z.string().regex(CANDIDATE_ID_REGEX, 'candidateId must be a valid tc-<uuid> identifier'),
  })
  .strict();

export const listCandidatesQuerySchema = z
  .object({
    status: z
      .enum(
        TAXONOMY_CANDIDATE_STATUSES as unknown as [
          TaxonomyCandidateStatus,
          ...TaxonomyCandidateStatus[],
        ]
      )
      .optional(),
    hasConflict: z.enum(['true', 'false']).optional(),
    minScore: z.coerce.number().min(0).max(100).optional(),
    sourceId: z.enum(['worms', 'fao-asfis', 'fishbase']).optional(),
    q: safeText(1, 120, 'q').optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).max(10000).default(0),
  })
  .strict();

const editorialDraftSchema = z
  .object({
    commonName: safeText(2, 120, 'commonName').optional(),
    moroccanName: safeText(1, 120, 'moroccanName').optional(),
    category: z.enum(['rock', 'beach', 'pelagic', 'deep_sea']).optional(),
    preferredBait: z.array(safeText(1, 60, 'preferredBait')).min(1).max(12).optional(),
    optimalTide: z.enum(['Rising', 'High', 'Falling', 'Low']).optional(),
    optimalWaterTempMin: z.number().finite().min(0).max(40).optional(),
    optimalWaterTempMax: z.number().finite().min(0).max(40).optional(),
    optimalWindMaxKmh: z.number().finite().min(0).max(120).optional(),
    description: safeText(10, 2000, 'description').optional(),
    minLegalSizeCm: z.number().finite().min(1).max(500).optional(),
    minLegalSizeReference: safeText(3, 500, 'minLegalSizeReference').optional(),
  })
  .strict();

export const approveBodySchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    note: safeText(1, 2000, 'note').optional(),
    conflictResolutionNote: safeText(15, 2000, 'conflictResolutionNote').optional(),
    editorialDraft: editorialDraftSchema.optional(),
  })
  .strict();

export const rejectBodySchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    reasonCode: z.enum(
      TAXONOMY_REJECT_REASON_CODES as unknown as [
        TaxonomyRejectReasonCode,
        ...TaxonomyRejectReasonCode[],
      ]
    ),
    note: safeText(5, 2000, 'note'),
  })
  .strict();

export const duplicateBodySchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    duplicateOfCandidateId: z
      .string()
      .regex(CANDIDATE_ID_REGEX, 'duplicateOfCandidateId must be a valid tc-<uuid> identifier')
      .optional(),
    duplicateOfSpeciesId: z
      .string()
      .min(2)
      .max(80)
      .regex(SPECIES_SLUG_REGEX, 'duplicateOfSpeciesId must be a valid slug')
      .optional(),
    reasonCode: z
      .enum(
        TAXONOMY_DUPLICATE_REASON_CODES as unknown as [
          TaxonomyDuplicateReasonCode,
          ...TaxonomyDuplicateReasonCode[],
        ]
      )
      .optional(),
    note: safeText(5, 2000, 'note'),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasCandidate = Boolean(data.duplicateOfCandidateId);
    const hasSpecies = Boolean(data.duplicateOfSpeciesId);
    if (hasCandidate === hasSpecies) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['duplicateOfCandidateId'],
        message: 'Provide exactly one of duplicateOfCandidateId or duplicateOfSpeciesId',
      });
    }
  });

export const fishingProfileSchema = z
  .object({
    commonName: safeText(2, 120, 'commonName'),
    moroccanName: safeText(1, 120, 'moroccanName').optional(),
    category: z.enum(['rock', 'beach', 'pelagic', 'deep_sea']),
    preferredBait: z.array(safeText(1, 80, 'preferredBait')).min(1).max(20),
    optimalTide: z.enum(['Rising', 'High', 'Falling', 'Low']),
    optimalWaterTempMin: z.number().finite().min(-2).max(40),
    optimalWaterTempMax: z.number().finite().min(-2).max(40),
    optimalWindMaxKmh: z.number().finite().min(0).max(200),
    description: safeText(20, 2000, 'description'),
    minLegalSizeCm: z.number().finite().positive().max(500).optional(),
    minLegalSizeReference: safeText(5, 300, 'minLegalSizeReference').optional(),
  })
  .strict()
  .superRefine((profile, ctx) => {
    if (profile.optimalWaterTempMin > profile.optimalWaterTempMax) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['optimalWaterTempMin'],
        message: 'optimalWaterTempMin must be less than or equal to optimalWaterTempMax',
      });
    }
    if (
      profile.minLegalSizeCm !== undefined &&
      (!profile.minLegalSizeReference || profile.minLegalSizeReference.trim().length < 5)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['minLegalSizeReference'],
        message: 'minLegalSizeReference is required when minLegalSizeCm is provided',
      });
    }
  });

export const publishBodySchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    speciesId: z
      .string()
      .min(2)
      .max(80)
      .regex(SPECIES_SLUG_REGEX, 'speciesId must be lowercase alphanumeric words separated by hyphens'),
    fishingProfile: fishingProfileSchema,
    editorialConfirmation: z.literal(true),
    note: safeText(1, 2000, 'note').optional(),
  })
  .strict();

export const withdrawBodySchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    reasonCode: z.enum(
      TAXONOMY_WITHDRAW_REASON_CODES as unknown as [
        TaxonomyWithdrawReasonCode,
        ...TaxonomyWithdrawReasonCode[],
      ]
    ),
    note: safeText(10, 2000, 'note'),
  })
  .strict();

export const reopenBodySchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    reasonCode: z
      .enum(
        TAXONOMY_REOPEN_REASON_CODES as unknown as [
          TaxonomyReopenReasonCode,
          ...TaxonomyReopenReasonCode[],
        ]
      )
      .optional(),
    note: safeText(5, 2000, 'note'),
  })
  .strict();

function validateParams<T extends z.ZodTypeAny>(schema: T) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const parsed = schema.safeParse(req.params);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
        })),
      });
      return;
    }
    req.params = parsed.data as Request['params'];
    next();
  };
}

function extractIdempotencyKey(
  req: Request,
  res: Response
): { ok: true; key?: string } | { ok: false } {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) {
    return { ok: true, key: undefined };
  }
  if (Array.isArray(raw)) {
    res.status(400).json({
      error: 'Validation failed',
      details: [{ field: 'Idempotency-Key', message: 'Multiple Idempotency-Key headers are not allowed' }],
    });
    return { ok: false };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    res.status(400).json({
      error: 'Validation failed',
      details: [
        {
          field: 'Idempotency-Key',
          message: 'Idempotency-Key must be a non-empty string up to 128 printable characters',
        },
      ],
    });
    return { ok: false };
  }
  return { ok: true, key: trimmed };
}

function handleReviewError(err: unknown, res: Response, next: NextFunction): void {
  if (
    err instanceof ReviewNotFoundError ||
    err instanceof ReviewValidationError ||
    err instanceof ReviewConflictError
  ) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  next(err);
}

export interface EncyclopediaAdminRouterOptions {
  discoveryService?: TaxonomyDiscoveryService;
  reviewService?: TaxonomyReviewService;
  rateLimiter?: ReturnType<typeof createEncyclopediaAdminDiscoveryRateLimiter>;
  readRateLimiter?: ReturnType<typeof createEncyclopediaAdminReadRateLimiter>;
  reviewRateLimiter?: ReturnType<typeof createEncyclopediaAdminReviewRateLimiter>;
  publishRateLimiter?: ReturnType<typeof createEncyclopediaAdminPublishRateLimiter>;
}

export function createEncyclopediaAdminRouter(
  options: EncyclopediaAdminRouterOptions = {}
): Router {
  const router = Router();
  const injectedDiscoveryService = options.discoveryService;
  const injectedReviewService = options.reviewService;
  const discoveryLimiter = options.rateLimiter ?? encyclopediaAdminDiscoveryRateLimiter;
  const readLimiter = options.readRateLimiter ?? encyclopediaAdminReadRateLimiter;
  const reviewLimiter = options.reviewRateLimiter ?? encyclopediaAdminReviewRateLimiter;
  const publishLimiter = options.publishRateLimiter ?? encyclopediaAdminPublishRateLimiter;

  const getReviewService = () => injectedReviewService ?? new TaxonomyReviewService();
  const getActor = (req: AuthenticatedRequest) => ({
    userId: req.user!.id,
    role: req.user!.role,
    requestId: req.id ?? null,
  });

  // ---------------------------------------------------------------------------
  // Discovery (ENC-03)
  // ---------------------------------------------------------------------------
  router.post(
    '/discovery/search',
    authMiddleware,
    requireRole('ADMIN'),
    discoveryLimiter,
    validateBody(discoverySearchBodySchema),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
      const abortController = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on('close', onClose);

      try {
        const discoveryService = injectedDiscoveryService ?? new TaxonomyDiscoveryService();
        const body = req.body as DiscoverySearchBody;
        const result = await discoveryService.search({
          query: body.query,
          queryType: body.queryType,
          sources: body.sources,
          externalSource: body.externalSource,
          marineOnly: body.marineOnly,
          persistCandidates: body.persistCandidates,
          limit: body.limit,
          actorUserId: req.user?.id ?? null,
          actorRole: req.user?.role ?? null,
          requestId: req.id ?? null,
          signal: abortController.signal,
        });

        res.status(200).json(result);
      } catch (err) {
        if (err instanceof DiscoveryValidationError) {
          res.status(400).json({ error: err.message });
          return;
        }
        if (err instanceof DiscoveryUnavailableError) {
          res.status(503).json({
            error: err.message,
            sources: err.sources,
          });
          return;
        }
        next(err);
      } finally {
        res.off('close', onClose);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Candidate Queue Reads (ENC-04)
  // ---------------------------------------------------------------------------
  router.get(
    '/candidates',
    authMiddleware,
    requireRole('ADMIN'),
    readLimiter,
    validateQuery(listCandidatesQuerySchema),
    (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      try {
        const query = req.query as unknown as z.infer<typeof listCandidatesQuerySchema>;
        const result = getReviewService().listCandidates({
          status: query.status,
          hasProviderConflict:
            query.hasConflict !== undefined ? query.hasConflict === 'true' : undefined,
          minScore: query.minScore,
          primarySourceId: query.sourceId,
          q: query.q,
          limit: query.limit,
          offset: query.offset,
        });
        res.status(200).json(result);
      } catch (err) {
        handleReviewError(err, res, next);
      }
    }
  );

  router.get(
    '/candidates/:candidateId',
    authMiddleware,
    requireRole('ADMIN'),
    readLimiter,
    validateParams(candidateIdParamsSchema),
    (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      try {
        const { candidateId } = req.params as z.infer<typeof candidateIdParamsSchema>;
        const detail = getReviewService().getCandidateDetail(candidateId);
        res.status(200).json(detail);
      } catch (err) {
        handleReviewError(err, res, next);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Review Decisions (ENC-04)
  // ---------------------------------------------------------------------------
  router.post(
    '/candidates/:candidateId/approve',
    authMiddleware,
    requireRole('ADMIN'),
    reviewLimiter,
    validateParams(candidateIdParamsSchema),
    validateBody(approveBodySchema),
    (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      const idem = extractIdempotencyKey(req, res);
      if (!idem.ok) return;

      try {
        const { candidateId } = req.params as z.infer<typeof candidateIdParamsSchema>;
        const body = req.body as z.infer<typeof approveBodySchema>;
        const outcome = getReviewService().approve({
          candidateId,
          expectedVersion: body.expectedVersion,
          note: body.note,
          conflictResolutionNote: body.conflictResolutionNote,
          editorialDraft: body.editorialDraft,
          actor: getActor(req),
          idempotencyKey: idem.key,
        });
        res.status(outcome.status).json(outcome.body);
      } catch (err) {
        handleReviewError(err, res, next);
      }
    }
  );

  router.post(
    '/candidates/:candidateId/reject',
    authMiddleware,
    requireRole('ADMIN'),
    reviewLimiter,
    validateParams(candidateIdParamsSchema),
    validateBody(rejectBodySchema),
    (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      const idem = extractIdempotencyKey(req, res);
      if (!idem.ok) return;

      try {
        const { candidateId } = req.params as z.infer<typeof candidateIdParamsSchema>;
        const body = req.body as z.infer<typeof rejectBodySchema>;
        const outcome = getReviewService().reject({
          candidateId,
          expectedVersion: body.expectedVersion,
          reasonCode: body.reasonCode,
          note: body.note,
          actor: getActor(req),
          idempotencyKey: idem.key,
        });
        res.status(outcome.status).json(outcome.body);
      } catch (err) {
        handleReviewError(err, res, next);
      }
    }
  );

  router.post(
    '/candidates/:candidateId/duplicate',
    authMiddleware,
    requireRole('ADMIN'),
    reviewLimiter,
    validateParams(candidateIdParamsSchema),
    validateBody(duplicateBodySchema),
    (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      const idem = extractIdempotencyKey(req, res);
      if (!idem.ok) return;

      try {
        const { candidateId } = req.params as z.infer<typeof candidateIdParamsSchema>;
        const body = req.body as z.infer<typeof duplicateBodySchema>;
        const outcome = getReviewService().markDuplicate({
          candidateId,
          expectedVersion: body.expectedVersion,
          duplicateOfCandidateId: body.duplicateOfCandidateId,
          duplicateOfSpeciesId: body.duplicateOfSpeciesId,
          reasonCode: body.reasonCode,
          note: body.note,
          actor: getActor(req),
          idempotencyKey: idem.key,
        });
        res.status(outcome.status).json(outcome.body);
      } catch (err) {
        handleReviewError(err, res, next);
      }
    }
  );

  router.post(
    '/candidates/:candidateId/reopen',
    authMiddleware,
    requireRole('ADMIN'),
    reviewLimiter,
    validateParams(candidateIdParamsSchema),
    validateBody(reopenBodySchema),
    (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      const idem = extractIdempotencyKey(req, res);
      if (!idem.ok) return;

      try {
        const { candidateId } = req.params as z.infer<typeof candidateIdParamsSchema>;
        const body = req.body as z.infer<typeof reopenBodySchema>;
        const outcome = getReviewService().reopen({
          candidateId,
          expectedVersion: body.expectedVersion,
          reasonCode: body.reasonCode,
          note: body.note,
          actor: getActor(req),
          idempotencyKey: idem.key,
        });
        res.status(outcome.status).json(outcome.body);
      } catch (err) {
        handleReviewError(err, res, next);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Controlled Publication & Withdrawal (ENC-04)
  // ---------------------------------------------------------------------------
  router.post(
    '/candidates/:candidateId/publish',
    authMiddleware,
    requireRole('ADMIN'),
    publishLimiter,
    validateParams(candidateIdParamsSchema),
    validateBody(publishBodySchema),
    (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      const idem = extractIdempotencyKey(req, res);
      if (!idem.ok) return;

      try {
        const { candidateId } = req.params as z.infer<typeof candidateIdParamsSchema>;
        const body = req.body as z.infer<typeof publishBodySchema>;
        const outcome = getReviewService().publish({
          candidateId,
          expectedVersion: body.expectedVersion,
          speciesId: body.speciesId,
          fishingProfile: body.fishingProfile,
          editorialConfirmation: body.editorialConfirmation,
          note: body.note,
          actor: getActor(req),
          idempotencyKey: idem.key,
        });
        res.status(outcome.status).json(outcome.body);
      } catch (err) {
        handleReviewError(err, res, next);
      }
    }
  );

  router.post(
    '/candidates/:candidateId/withdraw',
    authMiddleware,
    requireRole('ADMIN'),
    publishLimiter,
    validateParams(candidateIdParamsSchema),
    validateBody(withdrawBodySchema),
    (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      const idem = extractIdempotencyKey(req, res);
      if (!idem.ok) return;

      try {
        const { candidateId } = req.params as z.infer<typeof candidateIdParamsSchema>;
        const body = req.body as z.infer<typeof withdrawBodySchema>;
        const outcome = getReviewService().withdraw({
          candidateId,
          expectedVersion: body.expectedVersion,
          reasonCode: body.reasonCode,
          note: body.note,
          actor: getActor(req),
          idempotencyKey: idem.key,
        });
        res.status(outcome.status).json(outcome.body);
      } catch (err) {
        handleReviewError(err, res, next);
      }
    }
  );

  return router;
}

const router = createEncyclopediaAdminRouter();
export default router;
