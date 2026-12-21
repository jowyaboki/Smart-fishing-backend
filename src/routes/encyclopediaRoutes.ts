import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { EncyclopediaService } from '../services/encyclopediaService';
import { validateQuery } from '../middlewares/validationMiddleware';

const router = Router();

const SPECIES_CATEGORIES = ['rock', 'beach', 'pelagic', 'deep_sea'] as const;

const listSpeciesQuerySchema = z.object({
  category: z.enum(SPECIES_CATEGORIES).optional(),
});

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

export default router;
