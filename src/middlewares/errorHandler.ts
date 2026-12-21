import { Request, Response, NextFunction } from 'express';
import { config } from '../config';

function redactSecrets(text: string): string {
  let sanitized = text;
  const geminiKey = typeof config.geminiApiKey === 'string' ? config.geminiApiKey.trim() : '';
  if (geminiKey) {
    sanitized = sanitized.split(geminiKey).join('[REDACTED]');
  }
  return sanitized
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(x-goog-api-key\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[^\s,;]+/gi, '$1[REDACTED]');
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const reqObj = typeof req === 'object' && req !== null ? (req as unknown as Record<string, unknown>) : undefined;
  const requestId =
    typeof reqObj?.id === 'string' && reqObj.id.trim() !== ''
      ? (reqObj.id as string)
      : typeof res.getHeader === 'function' && typeof res.getHeader('x-request-id') === 'string'
        ? (res.getHeader('x-request-id') as string)
        : undefined;

  if (requestId && typeof res.setHeader === 'function' && typeof res.getHeader === 'function' && !res.getHeader('x-request-id')) {
    res.setHeader('X-Request-ID', requestId);
  }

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
      ? redactSecrets(rawMessage)
      : 'Internal Server Error';

  // In production, never expose raw error messages or stack traces for internal 500 errors
  const message = isServerErr && config.nodeEnv === 'production'
    ? 'Internal Server Error'
    : safeMessage;

  if (isServerErr && config.nodeEnv !== 'test') {
    const errName =
      typeof errObj?.name === 'string' && errObj.name.trim() !== '' ? errObj.name : 'Error';
    console.error('Unhandled server error:', {
      ...(requestId ? { requestId } : {}),
      status,
      name: errName,
      message: safeMessage,
    });
  }

  res.status(status).json({
    error: message,
    ...(config.nodeEnv === 'development' && typeof errObj?.stack === 'string'
      ? { stack: redactSecrets(errObj.stack) }
      : {}),
  });
}
