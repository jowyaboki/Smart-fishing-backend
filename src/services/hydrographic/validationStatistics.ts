import {
  MatchedTidalPeak,
  PeakValidationMetrics,
  StatisticalMetrics,
  ValidationObservationPair,
} from '../../domain/tideValidationModels';
import { isValidCalendarUtcIso, parseValidCalendarUtcIsoMs } from '../../utils/utcDate';

export { isValidCalendarUtcIso, parseValidCalendarUtcIsoMs };

/**
 * Calculates statistical metrics (Bias, MAE, RMSE, StdDev, MaxAbsError, MinAbsError)
 * for a collection of observation-prediction pairs.
 *
 * Residual defined as e_i = predicted - observed:
 * - Bias (Mean Error): (1/N) * sum(e_i)
 * - MAE: (1/N) * sum(|e_i|)
 * - RMSE: sqrt((1/N) * sum(e_i^2))
 * - Standard Deviation: sqrt((1/N) * sum((e_i - Bias)^2))
 * - Max Absolute Error: max(|e_i|)
 * - Min Absolute Error: min(|e_i|)
 */
export function calculateStatisticalMetrics(
  pairs: ValidationObservationPair[]
): StatisticalMetrics {
  if (!Array.isArray(pairs)) {
    throw new Error('Input pairs must be an array');
  }

  const n = pairs.length;
  if (n === 0) {
    throw new Error('Cannot calculate statistical metrics for an empty dataset');
  }

  // Pre-validate all input numeric values with Number.isFinite()
  for (let i = 0; i < n; i++) {
    const p = pairs[i];
    if (!p || typeof p !== 'object') {
      throw new Error(`Invalid observation pair at index ${i}`);
    }
    if (
      typeof p.predictedWaterLevelMeters !== 'number' ||
      !Number.isFinite(p.predictedWaterLevelMeters)
    ) {
      throw new Error(`Non-finite predicted water level at index ${i}: ${p.predictedWaterLevelMeters}`);
    }
    if (
      typeof p.observedWaterLevelMeters !== 'number' ||
      !Number.isFinite(p.observedWaterLevelMeters)
    ) {
      throw new Error(`Non-finite observed water level at index ${i}: ${p.observedWaterLevelMeters}`);
    }
  }

  let sumError = 0;
  let sumAbsError = 0;
  let sumSquaredError = 0;
  let maxAbs = -Infinity;
  let minAbs = Infinity;

  const errors: number[] = new Array(n);

  for (let i = 0; i < n; i++) {
    const p = pairs[i];
    const err = p.predictedWaterLevelMeters - p.observedWaterLevelMeters;
    if (!Number.isFinite(err)) {
      throw new Error(`Non-finite residual calculated at index ${i}`);
    }
    errors[i] = err;

    const absErr = Math.abs(err);
    if (!Number.isFinite(absErr)) {
      throw new Error(`Non-finite absolute residual calculated at index ${i}`);
    }

    const sqErr = err * err;
    if (!Number.isFinite(sqErr) || sqErr > Number.MAX_VALUE) {
      throw new Error(`Arithmetic overflow in squared error calculation at index ${i}`);
    }

    sumError += err;
    sumAbsError += absErr;
    sumSquaredError += sqErr;

    if (!Number.isFinite(sumError) || !Number.isFinite(sumAbsError) || !Number.isFinite(sumSquaredError)) {
      throw new Error(`Arithmetic overflow in running sums accumulation at index ${i}`);
    }

    if (absErr > maxAbs) maxAbs = absErr;
    if (absErr < minAbs) minAbs = absErr;
  }

  const bias = sumError / n;
  const mae = sumAbsError / n;
  const meanSquaredError = sumSquaredError / n;

  if (!Number.isFinite(bias) || !Number.isFinite(mae) || !Number.isFinite(meanSquaredError)) {
    throw new Error('Arithmetic overflow in mean error calculation');
  }

  const rmse = Math.sqrt(meanSquaredError);
  if (!Number.isFinite(rmse)) {
    throw new Error('Arithmetic overflow in RMSE square root calculation');
  }

  // Standard deviation of errors relative to the mean error (bias)
  let sumSquaredDeviation = 0;
  for (let i = 0; i < n; i++) {
    const diff = errors[i] - bias;
    const diffSq = diff * diff;
    if (!Number.isFinite(diffSq)) {
      throw new Error(`Arithmetic overflow in squared deviation at index ${i}`);
    }
    sumSquaredDeviation += diffSq;
    if (!Number.isFinite(sumSquaredDeviation)) {
      throw new Error(`Arithmetic overflow in sum of squared deviations at index ${i}`);
    }
  }

  const standardDeviation = Math.sqrt(sumSquaredDeviation / n);

  if (
    !Number.isFinite(standardDeviation) ||
    !Number.isFinite(maxAbs) ||
    !Number.isFinite(minAbs)
  ) {
    throw new Error('Statistical calculation produced non-finite metric output');
  }

  // Round metrics to 4 decimal places for clean floating point representation
  const roundedBias = Math.round(bias * 10000) / 10000;
  const roundedMae = Math.round(mae * 10000) / 10000;
  const roundedRmse = Math.round(rmse * 10000) / 10000;
  const roundedStdDev = Math.round(standardDeviation * 10000) / 10000;
  const roundedMaxAbs = Math.round(maxAbs * 10000) / 10000;
  const roundedMinAbs = Math.round(minAbs * 10000) / 10000;

  if (
    !Number.isFinite(roundedBias) ||
    !Number.isFinite(roundedMae) ||
    !Number.isFinite(roundedRmse) ||
    !Number.isFinite(roundedStdDev) ||
    !Number.isFinite(roundedMaxAbs) ||
    !Number.isFinite(roundedMinAbs)
  ) {
    throw new Error('Rounding produced non-finite metric output');
  }

  return {
    totalPairs: n,
    biasMeters: roundedBias,
    maeMeters: roundedMae,
    rmseMeters: roundedRmse,
    standardDeviationMeters: roundedStdDev,
    maxAbsoluteErrorMeters: roundedMaxAbs,
    minAbsoluteErrorMeters: roundedMinAbs,
  };
}

export interface DiscreteWaterLevelPoint {
  timestampUtc: string;
  timeMs: number;
  heightMeters: number;
}

export interface ExtremaPoint {
  type: 'High' | 'Low';
  timestampUtc: string;
  timeMs: number;
  heightMeters: number;
}

/**
 * Detects local extrema (high and low peaks) from discrete water level time-series.
 * Replaces permissive filtering with an explicit deterministic validation policy:
 * - Validates every supplied point BEFORE returning any result (including empty or short datasets of 1 or 2 points).
 * - Validates strict ISO 8601 UTC timestamp syntax via regex and Date parsing.
 * - Enforces Number.isFinite() on timeMs and heightMeters.
 * - Verifies exact millisecond synchronization between timestampUtc and timeMs.
 * - Detects duplicate timestamps by normalized millisecond timestamp (timeMs), catching equivalent ISO string variants.
 * - Sorting Policy: Points may be provided in arbitrary order; the function explicitly and deterministically
 *   sorts points in ascending chronological order ([...points].sort((a, b) => a.timeMs - b.timeMs)) prior to extrema evaluation.
 * - Valid short-series behavior: Valid datasets with fewer than 3 points return [] only after all points pass validation.
 * Throws explicit descriptive errors on any invalid point rather than silently corrupting results.
 */
export function detectLocalExtrema(points: DiscreteWaterLevelPoint[]): ExtremaPoint[] {
  if (!Array.isArray(points)) {
    throw new Error('Points must be an array');
  }

  const seenTimestampsMs = new Set<number>();

  // Explicit deterministic validation of every single point before checking dataset length
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p || typeof p !== 'object') {
      throw new Error(`Invalid water level point at index ${i}`);
    }

    const parsedMs = parseValidCalendarUtcIsoMs(p.timestampUtc);
    if (parsedMs === null) {
      throw new Error(`Invalid ISO 8601 UTC timestamp at index ${i}: '${p?.timestampUtc}'`);
    }

    if (typeof p.timeMs !== 'number' || !Number.isFinite(p.timeMs)) {
      throw new Error(`Non-finite timeMs at index ${i}: ${p.timeMs}`);
    }

    if (p.timeMs !== parsedMs) {
      throw new Error(
        `Desynchronized point at index ${i}: timestampUtc '${p.timestampUtc}' (${parsedMs}ms) !== timeMs (${p.timeMs}ms)`
      );
    }

    if (typeof p.heightMeters !== 'number' || !Number.isFinite(p.heightMeters)) {
      throw new Error(`Non-finite heightMeters at index ${i}: ${p.heightMeters}`);
    }

    if (seenTimestampsMs.has(p.timeMs)) {
      throw new Error(`Duplicate timestamp detected in point series at index ${i}: timeMs=${p.timeMs} ('${p.timestampUtc}')`);
    }
    seenTimestampsMs.add(p.timeMs);
  }

  // Preserve valid short-series behavior: return empty extrema array only after full validation
  if (points.length < 3) {
    return [];
  }

  // Ensure chronological order deterministically without mutating input with tie-breaker
  const sorted = [...points].sort((a, b) => {
    if (a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
    return a.timestampUtc < b.timestampUtc ? -1 : a.timestampUtc > b.timestampUtc ? 1 : 0;
  });
  const extrema: ExtremaPoint[] = [];

  let i = 0;
  while (i < sorted.length) {
    let start = i;
    let end = i;
    while (end + 1 < sorted.length && sorted[end + 1].heightMeters === sorted[start].heightMeters) {
      end++;
    }

    const val = sorted[start].heightMeters;
    const leftVal = start > 0 ? sorted[start - 1].heightMeters : undefined;
    const rightVal = end < sorted.length - 1 ? sorted[end + 1].heightMeters : undefined;

    let isMax = false;
    let isMin = false;

    if (leftVal !== undefined && rightVal !== undefined) {
      if (val > leftVal && val > rightVal) isMax = true;
      else if (val < leftVal && val < rightVal) isMin = true;
    } else if (leftVal !== undefined && rightVal === undefined) {
      if (end > start && val > leftVal) isMax = true;
      else if (end > start && val < leftVal) isMin = true;
    } else if (leftVal === undefined && rightVal !== undefined) {
      if (end > start && val > rightVal) isMax = true;
      else if (end > start && val < rightVal) isMin = true;
    }

    if (isMax || isMin) {
      const midIdx = Math.floor((start + end) / 2);
      extrema.push({
        type: isMax ? 'High' : 'Low',
        timestampUtc: sorted[midIdx].timestampUtc,
        timeMs: sorted[midIdx].timeMs,
        heightMeters: val,
      });
    }

    i = end + 1;
  }

  return extrema;
}

/**
 * Calculates peak validation metrics by comparing observed peaks and independently detected
 * predicted peaks within a matching tolerance window (e.g. ±180 minutes).
 */
export function calculatePeakValidationMetrics(
  observedPoints: DiscreteWaterLevelPoint[],
  predictedPoints: DiscreteWaterLevelPoint[],
  options: {
    maxMatchingWindowMinutes?: number;
    medianObsIntervalMinutes?: number;
  } = {}
): PeakValidationMetrics {
  const maxMatchingWindowMinutes = options.maxMatchingWindowMinutes ?? 180;
  // Protect matching window arithmetic: window must be finite, positive, and <= 1440 min (24 hours)
  if (
    typeof maxMatchingWindowMinutes !== 'number' ||
    !Number.isFinite(maxMatchingWindowMinutes) ||
    maxMatchingWindowMinutes <= 0 ||
    maxMatchingWindowMinutes > 1440
  ) {
    throw new Error(`Invalid maxMatchingWindowMinutes (must be finite positive <= 1440m): ${maxMatchingWindowMinutes}`);
  }

  const maxWindowMs = maxMatchingWindowMinutes * 60 * 1000;
  if (!Number.isFinite(maxWindowMs) || maxWindowMs <= 0) {
    throw new Error(`Arithmetic overflow in maxWindowMs calculation: ${maxWindowMs}`);
  }

  if (
    options.medianObsIntervalMinutes !== undefined &&
    (typeof options.medianObsIntervalMinutes !== 'number' ||
      !Number.isFinite(options.medianObsIntervalMinutes) ||
      options.medianObsIntervalMinutes <= 0)
  ) {
    throw new Error(`Invalid medianObsIntervalMinutes: ${options.medianObsIntervalMinutes}`);
  }

  const observedExtrema = detectLocalExtrema(observedPoints);
  const predictedExtrema = detectLocalExtrema(predictedPoints);

  // Compute observed sampling interval if not provided (examining all points without 50-point limit)
  let samplingIntervalMinutes = options.medianObsIntervalMinutes ?? 60;
  if (observedPoints && observedPoints.length >= 2 && !options.medianObsIntervalMinutes) {
    const validObs = observedPoints.filter(
      (p) => p && typeof p.timeMs === 'number' && Number.isFinite(p.timeMs)
    );
    if (validObs.length >= 2) {
      const diffs: number[] = [];
      const sortedObs = [...validObs].sort((a, b) => a.timeMs - b.timeMs);
      for (let idx = 1; idx < sortedObs.length; idx++) {
        const diffMin = (sortedObs[idx].timeMs - sortedObs[idx - 1].timeMs) / (60 * 1000);
        if (Number.isFinite(diffMin) && diffMin > 0) {
          diffs.push(diffMin);
        }
      }
      if (diffs.length > 0) {
        diffs.sort((a, b) => a - b);
        samplingIntervalMinutes = diffs[Math.floor(diffs.length / 2)] || 60;
      }
    }
  }

  if (!Number.isFinite(samplingIntervalMinutes) || samplingIntervalMinutes <= 0) {
    samplingIntervalMinutes = 60;
  }

  const isTimingResolutionScientificallyDefensible = samplingIntervalMinutes <= 15;
  const timingResolutionDisclaimer = isTimingResolutionScientificallyDefensible
    ? undefined
    : `Observation temporal resolution (${samplingIntervalMinutes}m) exceeds recommended threshold (<=15m). Peak timing errors reflect discrete sampling quantization rather than true harmonic model phase divergence.`;

  const matchedPeaks: MatchedTidalPeak[] = [];

  let highMatchedCount = 0;
  let lowMatchedCount = 0;

  const usedPredictedIndices = new Set<number>();

  for (const obs of observedExtrema) {
    let bestPredIndex = -1;
    let minTimeDiffMs = Infinity;

    for (let j = 0; j < predictedExtrema.length; j++) {
      if (usedPredictedIndices.has(j)) continue;

      const pred = predictedExtrema[j];
      if (pred.type !== obs.type) continue;

      const timeDiffMs = Math.abs(pred.timeMs - obs.timeMs);
      if (Number.isFinite(timeDiffMs) && timeDiffMs <= maxWindowMs && timeDiffMs < minTimeDiffMs) {
        minTimeDiffMs = timeDiffMs;
        bestPredIndex = j;
      }
    }

    if (bestPredIndex !== -1) {
      usedPredictedIndices.add(bestPredIndex);
      const matchedPred = predictedExtrema[bestPredIndex];

      const heightError = matchedPred.heightMeters - obs.heightMeters;
      const timingErrorMinutes = (matchedPred.timeMs - obs.timeMs) / (60 * 1000);

      if (!Number.isFinite(heightError) || !Number.isFinite(timingErrorMinutes)) {
        throw new Error('Non-finite peak height or timing error calculated');
      }

      if (obs.type === 'High') highMatchedCount++;
      if (obs.type === 'Low') lowMatchedCount++;

      const roundedHeightError = Math.round(heightError * 10000) / 10000;
      const roundedTimingError = Math.round(timingErrorMinutes * 100) / 100;

      if (!Number.isFinite(roundedHeightError) || !Number.isFinite(roundedTimingError)) {
        throw new Error('Non-finite rounded peak error output');
      }

      matchedPeaks.push({
        type: obs.type,
        observedTimeUtc: obs.timestampUtc,
        observedHeightMeters: obs.heightMeters,
        predictedTimeUtc: matchedPred.timestampUtc,
        predictedHeightMeters: matchedPred.heightMeters,
        heightErrorMeters: roundedHeightError,
        timingErrorMinutes: roundedTimingError,
      });
    }
  }

  const unmatchedObservedPeaks = observedExtrema.length - matchedPeaks.length;
  const unmatchedPredictedPeaks = predictedExtrema.length - matchedPeaks.length;

  const totalPeaksDetected = observedExtrema.length + predictedExtrema.length;
  const roundedSamplingInterval = Math.round(samplingIntervalMinutes * 10) / 10;

  if (matchedPeaks.length === 0) {
    return {
      totalPeaksDetected,
      observedPeaksDetected: observedExtrema.length,
      predictedPeaksDetected: predictedExtrema.length,
      highTidePeaksMatched: 0,
      lowTidePeaksMatched: 0,
      unmatchedObservedPeaks,
      unmatchedPredictedPeaks,
      meanPeakHeightErrorMeters: 0,
      peakHeightRmseMeters: 0,
      meanPeakTimingErrorMinutes: 0,
      peakTimingRmseMinutes: 0,
      observationSamplingIntervalMinutes: roundedSamplingInterval,
      isTimingResolutionScientificallyDefensible,
      timingResolutionDisclaimer,
      matchedPeaks: [],
    };
  }

  const n = matchedPeaks.length;
  let sumHeightError = 0;
  let sumHeightSqError = 0;
  let sumTimingError = 0;
  let sumTimingSqError = 0;

  for (const peak of matchedPeaks) {
    const hErr = peak.heightErrorMeters;
    const tErr = peak.timingErrorMinutes;

    if (!Number.isFinite(hErr) || !Number.isFinite(tErr)) {
      throw new Error('Non-finite error in matched peak array');
    }

    const hSq = hErr * hErr;
    const tSq = tErr * tErr;

    if (!Number.isFinite(hSq) || !Number.isFinite(tSq)) {
      throw new Error('Overflow in peak squared error calculation');
    }

    sumHeightError += hErr;
    sumHeightSqError += hSq;
    sumTimingError += tErr;
    sumTimingSqError += tSq;

    if (
      !Number.isFinite(sumHeightError) ||
      !Number.isFinite(sumHeightSqError) ||
      !Number.isFinite(sumTimingError) ||
      !Number.isFinite(sumTimingSqError)
    ) {
      throw new Error('Overflow in peak error sums accumulation');
    }
  }

  const meanHeightError = sumHeightError / n;
  const heightRmse = Math.sqrt(sumHeightSqError / n);
  const meanTimingError = sumTimingError / n;
  const timingRmse = Math.sqrt(sumTimingSqError / n);

  if (
    !Number.isFinite(meanHeightError) ||
    !Number.isFinite(heightRmse) ||
    !Number.isFinite(meanTimingError) ||
    !Number.isFinite(timingRmse)
  ) {
    throw new Error('Non-finite peak validation metric computed');
  }

  const roundedMeanHeight = Math.round(meanHeightError * 10000) / 10000;
  const roundedHeightRmse = Math.round(heightRmse * 10000) / 10000;
  const roundedMeanTiming = Math.round(meanTimingError * 100) / 100;
  const roundedTimingRmse = Math.round(timingRmse * 100) / 100;

  if (
    !Number.isFinite(roundedMeanHeight) ||
    !Number.isFinite(roundedHeightRmse) ||
    !Number.isFinite(roundedMeanTiming) ||
    !Number.isFinite(roundedTimingRmse) ||
    !Number.isFinite(roundedSamplingInterval)
  ) {
    throw new Error('Non-finite rounded output in peak validation metrics');
  }

  return {
    totalPeaksDetected,
    observedPeaksDetected: observedExtrema.length,
    predictedPeaksDetected: predictedExtrema.length,
    highTidePeaksMatched: highMatchedCount,
    lowTidePeaksMatched: lowMatchedCount,
    unmatchedObservedPeaks,
    unmatchedPredictedPeaks,
    meanPeakHeightErrorMeters: roundedMeanHeight,
    peakHeightRmseMeters: roundedHeightRmse,
    meanPeakTimingErrorMinutes: roundedMeanTiming,
    peakTimingRmseMinutes: roundedTimingRmse,
    observationSamplingIntervalMinutes: roundedSamplingInterval,
    isTimingResolutionScientificallyDefensible,
    timingResolutionDisclaimer,
    matchedPeaks,
  };
}
