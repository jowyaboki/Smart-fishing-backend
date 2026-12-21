import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';

declare global {
  namespace Express {
    interface Request {
      id?: string;
    }
  }
}

/**
 * Assigns a unique, server-generated UUID to each incoming HTTP request.
 * Prevents client-supplied X-Request-ID spoofing by always generating
 * a trusted identifier on the server side using crypto.randomUUID().
 * Sets the identifier on req.id and the X-Request-ID response header.
 */
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const requestId = crypto.randomUUID();
  req.id = requestId;
  res.setHeader('X-Request-ID', requestId);
  next();
}
