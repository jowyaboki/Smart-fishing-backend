import { Request, Response, NextFunction } from 'express';
import { config } from '../config';

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  const errObj = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : undefined;

  // CORS policy error
  if (errObj && errObj.message === 'Not allowed by CORS') {
    res.status(403).json({ error: 'CORS policy violation: origin not allowed' });
    return;
  }

  // JSON payload limit error
  if (errObj && (errObj.type === 'entity.too.large' || errObj.status === 413)) {
    res.status(413).json({ error: 'Payload too large: maximum allowed size is 1mb' });
    return;
  }

  // Malformed JSON error
  if (err instanceof SyntaxError && errObj && errObj.status === 400 && 'body' in errObj) {
    res.status(400).json({ error: 'Malformed JSON payload' });
    return;
  }

  const rawStatus = errObj?.status;
  const status =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 400 &&
    rawStatus <= 599
      ? rawStatus
      : 500;
  const isServerErr = status >= 500;

  const rawMessage = errObj?.message;
  const safeMessage =
    typeof rawMessage === 'string' && rawMessage.trim() !== ''
      ? rawMessage
      : 'Internal Server Error';

  // In production, never expose raw error messages or stack traces for internal 500 errors
  const message = isServerErr && config.nodeEnv === 'production'
    ? 'Internal Server Error'
    : safeMessage;

  if (isServerErr && config.nodeEnv !== 'test') {
    console.error('Unhandled server error:', err);
  }

  res.status(status).json({
    error: message,
    ...(config.nodeEnv === 'development' && typeof errObj?.stack === 'string' ? { stack: errObj.stack } : {}),
  });
}
