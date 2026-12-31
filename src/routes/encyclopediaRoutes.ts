import { Router, Request, Response, NextFunction } from 'express';
import { RateLimitRequestHandler } from 'express-rate-limit';
import { z } from 'zod';
import { EncyclopediaService } from '../services/encyclopediaService';
import { LocalEncyclopediaSearchService } from '../services/encyclopedia/localSearchService';
import { validateQuery } from '../middlewares/validationMiddleware';
import { encyclopediaSearchRateLimiter } from '../middlewares/rateLimiter';

const SPECIES_CATEGORIES = ['rock', 'beach', 'pelagic', 'deep_sea'] as const;
const SEARCH_LANGUAGES = ['all', 'fr', 'en', 'ar', 'ary-Arab', 'ary-Latn', 'la-x-taxon'] as const;

const listSpeciesQuerySchema = z.object({
  category: z.enum(SPECIES_CATEGORIES).optional(),
});

const searchEncyclopediaQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(120),
    lang: z.enum(SEARCH_LANGUAGES).default('all'),
    category: z.enum(SPECIES_CATEGORIES).optional(),
    limit: z
      .string()
      .regex(/^\d+$/, 'limit must be a positive integer')
      .transform((val) => Number(val))
      .pipe(z.number().int().min(1).max(50))
      .optional(),
  })
  .strict();

export interface EncyclopediaRouterOptions {
  searchRateLimiter?: RateLimitRequestHandler;
  searchService?: LocalEncyclopediaSearchService;
}

export function createEncyclopediaRouter(options?: EncyclopediaRouterOptions): Router {
  const router = Router();
  const searchLimiter = options?.searchRateLimiter ?? encyclopediaSearchRateLimiter;
  const searchService = options?.searchService ?? new LocalEncyclopediaSearchService();

  router.get(
    '/search',
    searchLimiter,
    validateQuery(searchEncyclopediaQuerySchema),
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const { q, lang, category, limit } = req.query as unknown as z.infer<
          typeof searchEncyclopediaQuerySchema
        >;
        const result = searchService.search({ q, lang, category, limit });
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get('/species', validateQuery(listSpeciesQuerySchema), (req: Request, res: Response, next: NextFunction) => {
    try {
      const { category } = req.query as z.infer<typeof listSpeciesQuerySchema>;
      const species = EncyclopediaService.getAllSpecies(category);
      res.json({ count: species.length, species });
    } catch (err) {
      next(err);
    }
  });

  router.get('/species/:id', (req: Request, res: Response, next: NextFunction) => {
    try {
      const species = EncyclopediaService.getSpeciesById(req.params.id);
      if (!species) {
        res.status(404).json({ error: 'Species not found' });
        return;
      }
      res.json(species);
    } catch (err) {
      next(err);
    }
  });

  router.get('/knots', (_req: Request, res: Response, next: NextFunction) => {
    try {
      const knots = EncyclopediaService.getAllKnots();
      res.json({ count: knots.length, knots });
    } catch (err) {
      next(err);
    }
  });

  router.get('/knots/:id', (req: Request, res: Response, next: NextFunction) => {
    try {
      const knot = EncyclopediaService.getKnotById(req.params.id);
      if (!knot) {
        res.status(404).json({ error: 'Knot not found' });
        return;
      }
      res.json(knot);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

const router = createEncyclopediaRouter();
export default router;

