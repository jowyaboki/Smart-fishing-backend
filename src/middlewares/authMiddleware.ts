import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { Role } from '../domain/models';
import { SessionService } from '../services/sessionService';

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    role: Role;
    sessionId: string;
  };
}

interface AccessTokenPayload {
  sub?: unknown;
  sid?: unknown;
  jti?: unknown;
  token_type?: unknown;
}

function parseAccessToken(token: string): AccessTokenPayload | null {
  try {
    const payload = jwt.verify(token, config.jwtSecret, {
      algorithms: ['HS256'],
      issuer: config.authIssuer,
      audience: config.authAudience,
      clockTolerance: 0,
    }) as AccessTokenPayload;

    if (
      !payload ||
      typeof payload !== 'object' ||
      typeof payload.sub !== 'string' ||
      payload.sub.trim() === '' ||
      typeof payload.sid !== 'string' ||
      payload.sid.trim() === '' ||
      typeof payload.jti !== 'string' ||
      payload.jti.trim() === '' ||
      payload.token_type !== 'access'
    ) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

export function extractAccessTokenSessionId(token: string): string | null {
  const payload = parseAccessToken(token);
  if (!payload || typeof payload.sid !== 'string') return null;
  return payload.sid;
}

export function authMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized: missing or invalid authorization header' });
    return;
  }

  const token = authHeader.substring(7).trim();
  if (!token) {
    res.status(401).json({ error: 'Unauthorized: missing or invalid authorization header' });
    return;
  }

  let payload: AccessTokenPayload;
  try {
    payload = jwt.verify(token, config.jwtSecret, {
      algorithms: ['HS256'],
      issuer: config.authIssuer,
      audience: config.authAudience,
      clockTolerance: 0,
    }) as AccessTokenPayload;
  } catch (err: any) {
    if (err instanceof jwt.TokenExpiredError) {
      res.status(401).json({ error: 'Unauthorized: token has expired' });
      return;
    }
    res.status(401).json({ error: 'Unauthorized: invalid or expired token' });
    return;
  }

  if (
    !payload ||
    typeof payload !== 'object' ||
    typeof payload.sub !== 'string' ||
    payload.sub.trim() === '' ||
    typeof payload.sid !== 'string' ||
    payload.sid.trim() === '' ||
    typeof payload.jti !== 'string' ||
    payload.jti.trim() === '' ||
    payload.token_type !== 'access'
  ) {
    res.status(401).json({ error: 'Unauthorized: invalid token claims' });
    return;
  }

  const session = SessionService.getActiveSession(payload.sid);
  if (!session || session.userId !== payload.sub) {
    res.status(401).json({ error: 'Unauthorized: invalid or expired token' });
    return;
  }

  req.user = {
    id: session.userId,
    email: session.email,
    role: session.role,
    sessionId: session.sessionId,
  };
  next();
}