import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { authMiddleware, AuthenticatedRequest } from '../middlewares/authMiddleware';
import { requireRole } from '../middlewares/roleMiddleware';
import {
  encyclopediaAdminDiscoveryRateLimiter,
  createEncyclopediaAdminDiscoveryRateLimiter,
} from '../middlewares/rateLimiter';
import { validateBody } from '../middlewares/validationMiddleware';
import { ACTIVE_DISCOVERY_SOURCE_IDS } from '../services/encyclopedia/providers/taxonomyProviderTypes';
import {
  DiscoveryUnavailableError,
  DiscoveryValidationError,
  TaxonomyDiscoveryService,
} from '../services/encyclopedia/taxonomyDiscoveryService';

const activeSourceSchema = z.enum(ACTIVE_DISCOVERY_SOURCE_IDS as [
  'worms',
  'fao-asfis',
]);

export const discoverySearchBodySchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(2, 'query must be at least 2 characters')
      .max(120, 'query must not exceed 120 characters')
      .refine((val) => !/[\u0000-\u001F\u007F<>]/.test(val), {
        message: 'query contains disallowed control or markup characters',
      }),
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

export interface EncyclopediaAdminRouterOptions {
  discoveryService?: TaxonomyDiscoveryService;
  rateLimiter?: ReturnType<typeof createEncyclopediaAdminDiscoveryRateLimiter>;
}

export function createEncyclopediaAdminRouter(
  options: EncyclopediaAdminRouterOptions = {}
): Router {
  const router = Router();
  const injectedService = options.discoveryService;
  const limiter = options.rateLimiter ?? encyclopediaAdminDiscoveryRateLimiter;

  router.post(
    '/discovery/search',
    authMiddleware,
    requireRole('ADMIN'),
    limiter,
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
        const discoveryService = injectedService ?? new TaxonomyDiscoveryService();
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

  return router;
}

const router = createEncyclopediaAdminRouter();
export default router;
