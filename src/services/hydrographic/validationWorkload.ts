import type { HydrographicRepository } from '../../data/hydrographicRepository';
import { parseValidCalendarUtcIsoMs } from '../../utils/utcDate';

export const PREDICTION_RESOLUTION_MINUTES = 10;
export const PREDICTION_RESOLUTION_MS = PREDICTION_RESOLUTION_MINUTES * 60 * 1000;
export const MAX_PREDICTION_POINTS = 50_000;

export interface ValidationWorkloadPlan {
  excessive: boolean;
  reason?: 'observation_count' | 'prediction_points';
  observationCount: number | null;
  effectiveStartUtc: string | null;
  effectiveEndUtc: string | null;
  points: number;
}

export class ValidationWorkloadError extends Error {
  public readonly reason: 'observation_count' | 'prediction_points';
  public readonly observationCount: number | null;
  public readonly points: number;

  constructor(
    reason: 'observation_count' | 'prediction_points',
    observationCount: number | null,
    points: number,
    message: string
  ) {
    super(message);
    this.name = 'ValidationWorkloadError';
    this.reason = reason;
    this.observationCount = observationCount;
    this.points = points;
  }
}

function predictionPoints(
  startMs: number,
  endMs: number,
  resolutionMs: number
): number {
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    startMs > endMs ||
    !Number.isFinite(resolutionMs) ||
    resolutionMs <= 0
  ) {
    return 0;
  }
  return Math.floor((endMs - startMs) / resolutionMs) + 1;
}

function parseStrict(value: string | null): number | null {
  if (value === null) return null;
  return parseValidCalendarUtcIsoMs(value);
}

function invalidWorkloadPlan(): ValidationWorkloadPlan {
  return {
    excessive: true,
    reason: 'prediction_points',
    observationCount: null,
    effectiveStartUtc: null,
    effectiveEndUtc: null,
    points: 0,
  };
}

export function planValidationWorkload(params: {
  repo: Pick<HydrographicRepository, 'getObservationWorkloadBounds'>;
  stationId: string;
  startDateUtc?: string | null;
  endDateUtc?: string | null;
  nowMs?: number;
  predictionResolutionMinutes?: number;
}): ValidationWorkloadPlan {
  const resolutionMinutes =
    params.predictionResolutionMinutes !== undefined &&
    Number.isFinite(params.predictionResolutionMinutes) &&
    params.predictionResolutionMinutes > 0
      ? params.predictionResolutionMinutes
      : PREDICTION_RESOLUTION_MINUTES;
  const resolutionMs = resolutionMinutes * 60 * 1000;
  const nowMs = params.nowMs ?? Date.now();

  const startInput = params.startDateUtc ?? undefined;
  const endInput = params.endDateUtc ?? undefined;
  const hasStart = startInput !== undefined;
  const hasEnd = endInput !== undefined;

  const startMs = hasStart ? parseStrict(startInput) : null;
  const endMs = hasEnd ? parseStrict(endInput) : null;

  if (hasStart && hasEnd) {
    if (startMs === null || endMs === null) return invalidWorkloadPlan();

    const bounds = params.repo.getObservationWorkloadBounds({
      stationId: params.stationId,
      fromTimestampUtc: startInput,
      toTimestampUtc: endInput,
    });

    const observationCount = bounds.observationCount ?? 0;
    const points = predictionPoints(startMs, endMs, resolutionMs);
    const observationExcessive = observationCount > MAX_PREDICTION_POINTS;
    const pointsExcessive = points > MAX_PREDICTION_POINTS;
    const excessive =
      observationExcessive ||
      pointsExcessive ||
      !Number.isFinite(startMs) ||
      !Number.isFinite(endMs) ||
      startMs > endMs;

    return {
      excessive,
      reason: observationExcessive
        ? 'observation_count'
        : pointsExcessive
          ? 'prediction_points'
          : undefined,
      observationCount,
      effectiveStartUtc: startInput,
      effectiveEndUtc: endInput,
      points,
    };
  }

  if ((hasStart && startMs === null) || (hasEnd && endMs === null)) {
    return invalidWorkloadPlan();
  }

  const bounds = params.repo.getObservationWorkloadBounds({
    stationId: params.stationId,
    fromTimestampUtc: startInput,
    toTimestampUtc: endInput,
  });

  const count = bounds.observationCount ?? 0;
  const firstMs = parseStrict(bounds.firstTimestampUtc);
  const lastMs = parseStrict(bounds.lastTimestampUtc);

  if (hasStart) {
    if (startMs === null) return invalidWorkloadPlan();

    const effectiveStartMs = startMs;
    const effectiveEndMs =
      lastMs !== null ? lastMs : effectiveStartMs > nowMs ? effectiveStartMs : nowMs;
    const points = predictionPoints(effectiveStartMs, effectiveEndMs, resolutionMs);
    const observationExcessive = count > MAX_PREDICTION_POINTS;
    const pointsExcessive = points > MAX_PREDICTION_POINTS;

    return {
      excessive: observationExcessive || pointsExcessive,
      reason: observationExcessive
        ? 'observation_count'
        : pointsExcessive
          ? 'prediction_points'
          : undefined,
      observationCount: count,
      effectiveStartUtc: new Date(effectiveStartMs).toISOString(),
      effectiveEndUtc: new Date(effectiveEndMs).toISOString(),
      points,
    };
  }

  if (hasEnd) {
    if (endMs === null) return invalidWorkloadPlan();

    const effectiveEndMs = endMs;
    const effectiveStartMs = firstMs !== null ? firstMs : effectiveEndMs;
    const points = predictionPoints(effectiveStartMs, effectiveEndMs, resolutionMs);
    const observationExcessive = count > MAX_PREDICTION_POINTS;
    const pointsExcessive = points > MAX_PREDICTION_POINTS;

    return {
      excessive: observationExcessive || pointsExcessive,
      reason: observationExcessive
        ? 'observation_count'
        : pointsExcessive
          ? 'prediction_points'
          : undefined,
      observationCount: count,
      effectiveStartUtc: new Date(effectiveStartMs).toISOString(),
      effectiveEndUtc: new Date(effectiveEndMs).toISOString(),
      points,
    };
  }

  const effectiveStartMs = firstMs !== null ? firstMs : nowMs;
  const effectiveEndMs = lastMs !== null ? lastMs : nowMs;
  const points = predictionPoints(effectiveStartMs, effectiveEndMs, resolutionMs);
  const observationExcessive = count > MAX_PREDICTION_POINTS;
  const pointsExcessive = points > MAX_PREDICTION_POINTS;

  return {
    excessive: observationExcessive || pointsExcessive,
    reason: observationExcessive
      ? 'observation_count'
      : pointsExcessive
        ? 'prediction_points'
        : undefined,
    observationCount: count,
    effectiveStartUtc: new Date(effectiveStartMs).toISOString(),
    effectiveEndUtc: new Date(effectiveEndMs).toISOString(),
    points,
  };
}
