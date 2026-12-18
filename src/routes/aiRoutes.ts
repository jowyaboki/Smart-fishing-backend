import { Router, Request, Response, NextFunction } from 'express';
import { RateLimitRequestHandler } from 'express-rate-limit';
import { z } from 'zod';
import { AiAssistantService } from '../services/aiAssistantService';
import { validateBody } from '../middlewares/validationMiddleware';
import { aiAssistantRateLimiter } from '../middlewares/rateLimiter';

export const aiAdvisorSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(2, 'Query must be at least 2 characters')
      .max(2000, 'Query must not exceed 2000 characters'),
    context: z
      .object({
        location: z
          .object({
            latitude: z
              .number()
              .finite('Latitude must be a finite number')
              .min(-90, 'Latitude must be between -90 and 90')
              .max(90, 'Latitude must be between -90 and 90'),
            longitude: z
              .number()
              .finite('Longitude must be a finite number')
              .min(-180, 'Longitude must be between -180 and 180')
              .max(180, 'Longitude must be between -180 and 180'),
            name: z.string().max(120, 'Location name must not exceed 120 characters').optional(),
          })
          .strict()
          .optional(),
        targetSpecies: z.string().max(120, 'Target species must not exceed 120 characters').optional(),
        tide: z.string().max(200, 'Tide description must not exceed 200 characters').optional(),
        weather: z.string().max(200, 'Weather description must not exceed 200 characters').optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export function createAiRouter(
  rateLimiter: RateLimitRequestHandler = aiAssistantRateLimiter
): Router {
  const router = Router();

  router.post(
    '/fishing-assistant',
    rateLimiter,
    validateBody(aiAdvisorSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const result = await AiAssistantService.askAdvisor(req.body);
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

export default createAiRouter();
