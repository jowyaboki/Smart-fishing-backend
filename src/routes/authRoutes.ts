import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthService, EmailAlreadyRegisteredError } from '../services/authService';
import { SessionService } from '../services/sessionService';
import { validateBody } from '../middlewares/validationMiddleware';
import { authMiddleware, AuthenticatedRequest, extractAccessTokenSessionId } from '../middlewares/authMiddleware';
import { authRateLimiter, authRefreshRateLimiter, authLogoutRateLimiter } from '../middlewares/rateLimiter';
import { config } from '../config';

const router = Router();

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

const refreshTokenSchema = z.object({
  refreshToken: z.string().trim().min(32, 'Refresh token is required').max(512),
});

const logoutSchema = z.object({
  refreshToken: z.string().trim().min(32).max(512).optional(),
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

router.post('/refresh', authRefreshRateLimiter, validateBody(refreshTokenSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = SessionService.rotateRefreshToken(req.body.refreshToken);
    if (result.status !== 'rotated' || !result.userId || !result.sessionId || !result.refreshToken) {
      res.status(401).json({ error: 'Invalid or expired refresh token' });
      return;
    }

    const user = AuthService.getUserById(result.userId);
    if (!user) {
      SessionService.revokeSession(result.sessionId, 'user_missing');
      res.status(401).json({ error: 'Invalid or expired refresh token' });
      return;
    }

    const token = AuthService.generateAccessToken(user, result.sessionId);
    res.status(200).json({
      token,
      refreshToken: result.refreshToken,
      expiresIn: Math.floor(config.accessTokenTtlMs / 1000),
      refreshExpiresIn: Math.floor(config.refreshTokenTtlMs / 1000),
      user,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', authLogoutRateLimiter, validateBody(logoutSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    let sessionId: string | null = null;

    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      sessionId = extractAccessTokenSessionId(authHeader.substring(7).trim());
    }

    if (!sessionId && typeof req.body?.refreshToken === 'string') {
      sessionId = SessionService.getSessionIdByRefreshToken(req.body.refreshToken);
    }

    if (!sessionId) {
      res.status(401).json({ error: 'Unauthorized: invalid or expired token' });
      return;
    }

    SessionService.revokeSession(sessionId, 'logout');
    res.status(200).json({ revoked: true });
  } catch (err) {
    next(err);
  }
});

router.post('/logout-all', authMiddleware, authLogoutRateLimiter, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const revokedSessions = SessionService.revokeSessionsForUser(req.user!.id, 'logout_all');
    res.status(200).json({ revokedSessions });
  } catch (err) {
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