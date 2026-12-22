import { Request, Response, NextFunction } from 'express';
import { metricsService } from '../services/observability/metricsService';

/**
 * Express middleware to record completed HTTP request metrics.
 * - Captures monotonic high-resolution duration via process.hrtime.bigint()
 * - Hooks res.once('finish') to count each completed response exactly once
 * - Skips /metrics endpoint to prevent self-measuring loops
 * - Does not count aborted/interrupted requests that do not finish sending responses
 * - Operates with zero URL/user/IP cardinality to prevent unbounded memory growth
 */
export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  // Exclude /metrics from its own HTTP counters to avoid self-reinforcing loops
  const rawPath = req.path || req.originalUrl?.split('?')[0] || '';
  if (rawPath === '/metrics') {
    next();
    return;
  }

  const startHrTime = process.hrtime.bigint();
  let recorded = false;

  res.once('finish', () => {
    if (recorded) {
      return;
    }
    recorded = true;

    const durationNs = Number(process.hrtime.bigint() - startHrTime);
    const durationMs = durationNs / 1_000_000;

    metricsService.recordCompletedRequest({
      method: req.method,
      statusCode: res.statusCode,
      durationMs,
    });
  });

  next();
}
