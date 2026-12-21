import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthService, EmailAlreadyRegisteredError } from '../services/authService';
import { validateBody } from '../middlewares/validationMiddleware';
import { authMiddleware, AuthenticatedRequest } from '../middlewares/authMiddleware';
import { authRateLimiter } from '../middlewares/rateLimiter';

const router = Router();

/**
 * bcryptjs@3.0.3 silently truncates passwords longer than 72 UTF-8 bytes.
 * Reject oversized passwords during request validation before reaching bcrypt.
 */
const MAX_PASSWORD_BYTES = 72;

function isWithinPasswordByteLimit(password: string): boolean {
  return Buffer.byteLength(password, 'utf8') <= MAX_PASSWORD_BYTES;
}

const registerSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email('Invalid email address'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .refine(isWithinPasswordByteLimit, {
      message: `Password must not exceed ${MAX_PASSWORD_BYTES} bytes`,
    }),
  name: z.string().trim().min(1, 'Name is required'),
  preferredRegion: z.string().trim().optional(),
});

const loginSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email('Invalid email address'),
  password: z
    .string()
    .min(1, 'Password is required')
    .refine(isWithinPasswordByteLimit, {
      message: `Password must not exceed ${MAX_PASSWORD_BYTES} bytes`,
    }),
});

router.post('/register', authRateLimiter, validateBody(registerSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await AuthService.register(req.body);
    res.status(201).json(result);
  } catch (err: unknown) {
    if (err instanceof EmailAlreadyRegisteredError) {
      res.status(409).json({ error: err.message });
      return;
    }
    next(err);
  }
});

router.post('/login', authRateLimiter, validateBody(loginSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await AuthService.login(req.body);
    res.json(result);
  } catch (err: any) {
    if (err.message === 'Invalid email or password') {
      res.status(401).json({ error: err.message });
      return;
    }
    next(err);
  }
});

router.get('/me', authMiddleware, (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const user = AuthService.getUserById(req.user!.id);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    res.json({ user });
  } catch (err) {
    next(err);
  }
});

export default router;
