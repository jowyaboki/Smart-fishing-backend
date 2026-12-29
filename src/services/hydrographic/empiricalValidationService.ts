import crypto from 'crypto';
import { HydrographicRepository } from '../../data/hydrographicRepository';
import {
  CALIBRATION_REQUIREMENTS,
  MOROCCAN_WATER_LEVEL_BOUNDS,
  validateWaterLevelBounds,
} from '../../domain/hydrographicModels';
import {
  DataSuitabilityResult,
  DatumVerificationBenchmarkProof,
  DatumVerificationStatus,
  EmpiricalValidationStatus,
  isValidBenchmarkProof,
  TideValidationOptions,
  TideValidationRun,
  ValidationExclusionCounters,
  ValidationObservationPair,
} from '../../domain/tideValidationModels';
import { MoroccanHarmonicTideProvider } from '../marine/tides/harmonicTideProvider';
import {
  calculatePeakValidationMetrics,
  calculateStatisticalMetrics,
  DiscreteWaterLevelPoint,
  parseValidCalendarUtcIsoMs,
} from './validationStatistics';

export const HOUR_MS = 3600 * 1000;

/**
 * Explicit upper bound for discrete hourly coverage slots in evaluateSuitability().
 * Distinct from MAX_PREDICTION_POINTS (50,000): 52,560 hourly slots covers 6 full years
 * (6 * 365 * 24h) using at most ~51.3 KiB (Uint8Array) and O(K + S) bounded CPU work,
 * while blocking multi-decade windows when predictionResolutionMinutes > 60 (e.g. 1440m).
 */
export const MAX_HOURLY_SLOTS = 52560;

/**
 * Explicit upper bound for hourlySlotToleranceMinutes (1,440 minutes = 24 hours).
 * Consistent with predictionResolutionMinutes (<= 1440) and maxMatchingWindowMinutes (<= 1440).
 * Caps the maximum candidate slots per observation interval [-tol, +tol] to T <= 49
 * and prevents arithmetic overflow in toleranceMs = slotToleranceMinutes * 60_000.
 */
export const MAX_HOURLY_SLOT_TOLERANCE_MINUTES = 1440;

function computeEligibleSlotRange(
  obsTime: number,
  toleranceMs: number,
  startSlotMs: number,
  expectedHourlySlots: number
): { kMin: number; kMax: number } {
  const minWindowMs = obsTime - toleranceMs;
  const maxWindowMs = obsTime + toleranceMs;
  const lastSlotMs = startSlotMs + (expectedHourlySlots - 1) * HOUR_MS;

  if (maxWindowMs < startSlotMs) {
    return { kMin: 0, kMax: -1 };
  }
  if (minWindowMs > lastSlotMs) {
    return { kMin: expectedHourlySlots, kMax: expectedHourlySlots - 1 };
  }

  let kMin = Math.max(0, Math.ceil((minWindowMs - startSlotMs) / HOUR_MS));
  while (kMin > 0 && startSlotMs + (kMin - 1) * HOUR_MS >= minWindowMs) {
    kMin--;
  }
  while (kMin < expectedHourlySlots && startSlotMs + kMin * HOUR_MS < minWindowMs) {
    kMin++;
  }

  let kMax = Math.min(expectedHourlySlots - 1, Math.floor((maxWindowMs - startSlotMs) / HOUR_MS));
  while (kMax + 1 < expectedHourlySlots && startSlotMs + (kMax + 1) * HOUR_MS <= maxWindowMs) {
    kMax++;
  }
  while (kMax >= 0 && startSlotMs + kMax * HOUR_MS > maxWindowMs) {
    kMax--;
  }

  return { kMin, kMax };
}

export class ExcessiveHourlySlotsError extends Error {
  public readonly expectedHourlySlots: number;
  public readonly maxHourlySlots: number;

  constructor(expectedHourlySlots: number, maxHourlySlots: number = MAX_HOURLY_SLOTS) {
    super(
      `[EmpiricalValidationEngine] Excessive hourly slot workload: ${expectedHourlySlots} slots exceeds safe limit of ${maxHourlySlots}`
    );
    this.name = 'ExcessiveHourlySlotsError';
    this.expectedHourlySlots = expectedHourlySlots;
    this.maxHourlySlots = maxHourlySlots;
    Object.setPrototypeOf(this, ExcessiveHourlySlotsError.prototype);
  }
}

/**
 * Raised when a validation run is cancelled cooperatively (worker shutdown or lease loss).
 * The engine performs no repository write after this error is raised.
 */
import { ValidationJobLeaseContext } from '../../domain/validationJob';

export class ValidationJobCancelledError extends Error {
  constructor(message = 'Hydrographic validation cancelled') {
    super(message);
    this.name = 'ValidationJobCancelledError';
    Object.setPrototypeOf(this, ValidationJobCancelledError.prototype);
  }
}

export class ValidationLeaseLostError extends Error {
  constructor(message = 'Hydrographic validation job lease was lost before persistence') {
    super(message);
    this.name = 'ValidationLeaseLostError';
    Object.setPrototypeOf(this, ValidationLeaseLostError.prototype);
  }
}

/**
 * Cooperative cancellation checkpoint. Must be awaited/after every async boundary
 * before any new repository operation or state transition.
 */
export function assertValidationNotCancelled(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  throw new ValidationJobCancelledError('Hydrographic validation cancelled');
}

export class EmpiricalValidationEngine {
  private repo: HydrographicRepository;
  private tideProvider: MoroccanHarmonicTideProvider;

  constructor(
    repo?: HydrographicRepository,
    tideProvider?: MoroccanHarmonicTideProvider
  ) {
    this.repo = repo || new HydrographicRepository();
    this.tideProvider = tideProvider || new MoroccanHarmonicTideProvider();
  }

  /**
   * Executes an empirical validation run for a given station and optional date range.
   */
  public async validateStation(
    options: TideValidationOptions,
    runId?: string,
    cancellationSignal?: AbortSignal,
    jobContext?: ValidationJobLeaseContext
  ): Promise<TideValidationRun> {
    assertValidationNotCancelled(cancellationSignal);

    const executedAtUtc = new Date().toISOString();
    const validationRunId = runId ? `val-${runId}` : `val-${crypto.randomUUID()}`;

    // Validate options upfront before proceeding
    if (
      options.predictionResolutionMinutes !== undefined &&
      (!Number.isFinite(options.predictionResolutionMinutes) ||
        options.predictionResolutionMinutes <= 0 ||
        options.predictionResolutionMinutes > 1440)
    ) {
      throw new Error(
        `[EmpiricalValidationEngine] Invalid predictionResolutionMinutes: ${options.predictionResolutionMinutes}`
      );
    }

    if (
      options.hourlySlotToleranceMinutes !== undefined &&
      (!Number.isFinite(options.hourlySlotToleranceMinutes) ||
        options.hourlySlotToleranceMinutes <= 0 ||
        options.hourlySlotToleranceMinutes > MAX_HOURLY_SLOT_TOLERANCE_MINUTES)
    ) {
      throw new Error(
        `[EmpiricalValidationEngine] Invalid hourlySlotToleranceMinutes: ${options.hourlySlotToleranceMinutes}`
      );
    }

    const predictionResolutionMinutes = Math.max(1, options.predictionResolutionMinutes || 10);
    const hourlySlotToleranceMinutes = Math.max(5, options.hourlySlotToleranceMinutes || 30);

    // F003: Strictly validate temporal bounds BEFORE any repository/SQLite query or persistence
    let parsedOptionStartMs: number | undefined;
    if (options.startDateUtc !== undefined) {
      const ms = parseValidCalendarUtcIsoMs(options.startDateUtc);
      if (ms === null) {
        throw new Error(
          `[EmpiricalValidationEngine] Invalid prediction period bounds: startDateUtc must be a valid calendar ISO 8601 UTC string ending in Z`
        );
      }
      parsedOptionStartMs = ms;
    }

    let parsedOptionEndMs: number | undefined;
    if (options.endDateUtc !== undefined) {
      const ms = parseValidCalendarUtcIsoMs(options.endDateUtc);
      if (ms === null) {
        throw new Error(
          `[EmpiricalValidationEngine] Invalid prediction period bounds: endDateUtc must be a valid calendar ISO 8601 UTC string ending in Z`
        );
      }
      parsedOptionEndMs = ms;
    }

    if (
      parsedOptionStartMs !== undefined &&
      parsedOptionEndMs !== undefined &&
      parsedOptionStartMs > parsedOptionEndMs
    ) {
      throw new Error(
        `[EmpiricalValidationEngine] Invalid prediction period bounds: startMs (${parsedOptionStartMs}) must be <= endMs (${parsedOptionEndMs})`
      );
    }

    assertValidationNotCancelled(cancellationSignal);

    const station = this.repo.getStation(options.stationId);
    if (!station) {
      throw new Error(`Station not found: '${options.stationId}'`);
    }

    assertValidationNotCancelled(cancellationSignal);

    // 1. Retrieve persisted observations for the target period
    const observations = this.repo.getObservations({
      stationId: options.stationId,
      fromTimestampUtc: options.startDateUtc,
      toTimestampUtc: options.endDateUtc,
    });

    const exclusionReasons: ValidationExclusionCounters = {
      DATUM_MISMATCH: 0,
      DATUM_NOT_VERIFIED: 0,
      INVALID_PROVENANCE: 0,
      INVALID_UNIT: 0,
      INVALID_COORDINATES: 0,
      INVALID_TIMESTAMP: 0,
      DUPLICATE_TIMESTAMP: 0,
      OUT_OF_BOUNDS: 0,
      INSUFFICIENT_COVERAGE: 0,
    };

    let excludedCount = 0;
    const validPairEntries: Array<{ pair: ValidationObservationPair; timeMs: number }> = [];
    const observedPoints: DiscreteWaterLevelPoint[] = [];

    const seenTimestampMs = new Set<number>();

    // Determine datum verification proof from station verification metadata or metadata
    const stationMeta = (station.metadata || {}) as Record<string, unknown>;
    const rawProof = station.verification?.benchmarkProof ?? stationMeta.datumBenchmarkProof;
    const hasValidProof = isValidBenchmarkProof(rawProof);
    const benchmarkProof: DatumVerificationBenchmarkProof | undefined = hasValidProof
      ? (rawProof as DatumVerificationBenchmarkProof)
      : undefined;

    // Helper: central exclusion handler ensuring exactly one count per rejected observation
    const exclude = (reason: keyof ValidationExclusionCounters): void => {
      exclusionReasons[reason]++;
      excludedCount++;
    };

    // 2. Validate observations with strict, mutually exclusive single-assignment classification
    for (const obs of observations) {
      assertValidationNotCancelled(cancellationSignal);

      // 2.1 Strict calendar ISO 8601 UTC timestamp validation (rejects impossible dates & silent Date rollovers)
      const timestampMs = parseValidCalendarUtcIsoMs(obs.timestampUtc);
      if (timestampMs === null) {
        exclude('INVALID_TIMESTAMP');
        continue;
      }

      // Guard against SQLite lexicographic '.' vs 'Z' leakage at window boundaries
      if (
        (parsedOptionStartMs !== undefined && timestampMs < parsedOptionStartMs) ||
        (parsedOptionEndMs !== undefined && timestampMs > parsedOptionEndMs)
      ) {
        continue;
      }

      const date = new Date(timestampMs);

      // 2.2 Normalized UTC instant duplicate check (e.g. ...00Z === ...00.000Z)
      if (seenTimestampMs.has(timestampMs)) {
        exclude('DUPLICATE_TIMESTAMP');
        continue;
      }
      seenTimestampMs.add(timestampMs);

      // 2.3 Datum check: strictly match station vertical datum
      if (obs.verticalDatum !== station.verticalDatum) {
        exclude('DATUM_MISMATCH');
        continue;
      }

      // 2.4 Independent datum verification requirement check
      if (options.requireIndependentDatumVerification && !hasValidProof) {
        exclude('DATUM_NOT_VERIFIED');
        continue;
      }

      // 2.5 Strict Unit Consistency & Numeric Finite Validation:
      // a) rawUnit must be non-empty string and one of the supported units ('m', 'cm', 'mm', 'ft')
      const rawUnitClean = typeof obs.rawUnit === 'string' ? obs.rawUnit.trim().toLowerCase() : '';
      if (!['m', 'cm', 'mm', 'ft'].includes(rawUnitClean)) {
        exclude('INVALID_UNIT');
        continue;
      }

      // b) Mandatory provenance.units metadata completeness
      const prov = obs.provenance;
      const provUnits = prov?.units;
      if (!provUnits || typeof provUnits !== 'object') {
        exclude('INVALID_UNIT');
        continue;
      }

      // provenance.units.waterLevel must be explicitly present, non-empty, and strictly equal to 'm'
      if (typeof provUnits.waterLevel !== 'string' || provUnits.waterLevel.trim() !== 'm') {
        exclude('INVALID_UNIT');
        continue;
      }

      // provenance.units.rawUnit must be explicitly present, non-empty, supported, and match normalized rawUnit
      if (typeof provUnits.rawUnit !== 'string' || provUnits.rawUnit.trim() === '') {
        exclude('INVALID_UNIT');
        continue;
      }

      const provRawUnitClean = provUnits.rawUnit.trim().toLowerCase();
      if (!['m', 'cm', 'mm', 'ft'].includes(provRawUnitClean) || provRawUnitClean !== rawUnitClean) {
        exclude('INVALID_UNIT');
        continue;
      }

      // c) Finite numeric verification on observation values using Number.isFinite()
      if (
        typeof obs.rawValue !== 'number' ||
        !Number.isFinite(obs.rawValue) ||
        typeof obs.waterLevelMeters !== 'number' ||
        !Number.isFinite(obs.waterLevelMeters)
      ) {
        exclude('INVALID_UNIT');
        continue;
      }

      // d) Mathematical conversion verification within 0.005m numerical tolerance
      let expectedMeters = obs.rawValue;
      if (rawUnitClean === 'cm') expectedMeters = obs.rawValue / 100;
      else if (rawUnitClean === 'mm') expectedMeters = obs.rawValue / 1000;
      else if (rawUnitClean === 'ft') expectedMeters = obs.rawValue * 0.3048;

      if (!Number.isFinite(expectedMeters) || Math.abs(expectedMeters - obs.waterLevelMeters) > 0.005) {
        exclude('INVALID_UNIT');
        continue;
      }

      // 2.6 Coordinates validation: observation coordinates must be numeric, finite, in range, and within ~0.1 deg (~10km) of station
      const provCoords = prov?.coordinates;
      if (
        !provCoords ||
        typeof provCoords.latitude !== 'number' ||
        !Number.isFinite(provCoords.latitude) ||
        typeof provCoords.longitude !== 'number' ||
        !Number.isFinite(provCoords.longitude) ||
        provCoords.latitude < -90 ||
        provCoords.latitude > 90 ||
        provCoords.longitude < -180 ||
        provCoords.longitude > 180
      ) {
        exclude('INVALID_COORDINATES');
        continue;
      }

      const latDiff = Math.abs(provCoords.latitude - station.latitude);
      const lonDiff = Math.abs(provCoords.longitude - station.longitude);
      if (latDiff > 0.1 || lonDiff > 0.1) {
        exclude('INVALID_COORDINATES');
        continue;
      }

      // 2.7 Water level physical plausibility bounds check
      try {
        validateWaterLevelBounds(
          obs.waterLevelMeters,
          MOROCCAN_WATER_LEVEL_BOUNDS.MIN_METERS,
          MOROCCAN_WATER_LEVEL_BOUNDS.MAX_METERS
        );
      } catch {
        exclude('OUT_OF_BOUNDS');
        continue;
      }

      // 2.8 Rigorous Provenance Validation:
      // provider non-empty, retrievedAt strict calendar UTC, qualityTier === observed, dataStatus === observation, no fallback/simulated
      if (
        !prov ||
        !prov.provider ||
        typeof prov.provider !== 'string' ||
        prov.provider.trim() === '' ||
        parseValidCalendarUtcIsoMs(prov.retrievedAt) === null ||
        obs.qualityTier !== 'observed' ||
        obs.dataStatus !== 'observation' ||
        prov.quality === 'simulated' ||
        prov.isSimulatedFallback === true
      ) {
        exclude('INVALID_PROVENANCE');
        continue;
      }

      // 3. Compute harmonic tide prediction for this exact coordinate and timestamp
      const tidePrediction = await this.tideProvider.getTidePrediction({
        latitude: station.latitude,
        longitude: station.longitude,
        targetDate: date,
      });
      assertValidationNotCancelled(cancellationSignal);

      const predictedHeight = tidePrediction.currentTide.heightMeters;
      if (!Number.isFinite(predictedHeight)) {
        exclude('OUT_OF_BOUNDS');
        continue;
      }

      const residual = predictedHeight - obs.waterLevelMeters;
      const timeMs = timestampMs;

      validPairEntries.push({
        pair: {
          timestampUtc: obs.timestampUtc,
          observedWaterLevelMeters: obs.waterLevelMeters,
          predictedWaterLevelMeters: predictedHeight,
          residualMeters: residual,
          verticalDatum: obs.verticalDatum,
          qualityTier: obs.qualityTier,
        },
        timeMs,
      });
    }

    // 4. Determine temporal coverage and duration
    let periodStartUtc = options.startDateUtc || '';
    let periodEndUtc = options.endDateUtc || '';
    let timeSpanDays = 0;
    let validPairs: ValidationObservationPair[] = [];
    let validPairTimesMs: number[] = [];
    observedPoints.length = 0;

    if (validPairEntries.length > 0) {
      // Sort valid pairs chronologically using precomputed epoch timestamps and deterministic timestampUtc tie-breaker
      validPairEntries.sort((a, b) => {
        if (a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
        return a.pair.timestampUtc < b.pair.timestampUtc ? -1 : a.pair.timestampUtc > b.pair.timestampUtc ? 1 : 0;
      });
      validPairs = validPairEntries.map((entry) => entry.pair);
      validPairTimesMs = validPairEntries.map((entry) => entry.timeMs);
      for (const entry of validPairEntries) {
        observedPoints.push({
          timestampUtc: entry.pair.timestampUtc,
          timeMs: entry.timeMs,
          heightMeters: entry.pair.observedWaterLevelMeters,
        });
      }

      if (!periodStartUtc) periodStartUtc = validPairs[0].timestampUtc;
      if (!periodEndUtc) periodEndUtc = validPairs[validPairs.length - 1].timestampUtc;

      // Enforce period bounds and max workload BEFORE evaluateSuitability iterates hourly slots
      const preCheckStartMs = parseValidCalendarUtcIsoMs(periodStartUtc);
      const preCheckEndMs = parseValidCalendarUtcIsoMs(periodEndUtc);
      if (preCheckStartMs === null || preCheckEndMs === null || preCheckStartMs > preCheckEndMs) {
        throw new Error(
          `[EmpiricalValidationEngine] Invalid prediction period bounds: startMs (${preCheckStartMs}) must be <= endMs (${preCheckEndMs})`
        );
      }

      const preCheckStepMs = predictionResolutionMinutes * 60 * 1000;
      const preCheckEstimatedPoints = Math.floor((preCheckEndMs - preCheckStartMs) / preCheckStepMs) + 1;
      const MAX_PREDICTION_POINTS = 50000;
      if (!Number.isFinite(preCheckEstimatedPoints) || preCheckEstimatedPoints > MAX_PREDICTION_POINTS) {
        throw new Error(
          `[EmpiricalValidationEngine] Excessive prediction workload: ${preCheckEstimatedPoints} points exceeds safe limit of ${MAX_PREDICTION_POINTS}`
        );
      }

      // Actual observation timespan is between first and last valid observation
      const firstObsMs = validPairTimesMs[0];
      const lastObsMs = validPairTimesMs[validPairTimesMs.length - 1];
      timeSpanDays = Math.max(0, Math.round(((lastObsMs - firstObsMs) / (86400 * 1000)) * 100) / 100);
    } else {
      const executedAtMs = new Date(executedAtUtc).getTime();
      if (!periodStartUtc && !periodEndUtc) {
        periodStartUtc = executedAtUtc;
        periodEndUtc = executedAtUtc;
      } else if (periodStartUtc && !periodEndUtc) {
        periodEndUtc = executedAtMs >= parsedOptionStartMs! ? executedAtUtc : periodStartUtc;
      } else if (!periodStartUtc && periodEndUtc) {
        periodStartUtc = periodEndUtc;
      }
    }

    // 5. Evaluate Data Suitability Criteria with true hourly slot coverage
    let datumVerificationStatus: DatumVerificationStatus = 'CONFIGURED';
    if (hasValidProof) {
      datumVerificationStatus = 'INDEPENDENTLY_VERIFIED';
    } else if (validPairs.length > 0 && validPairs[0].verticalDatum) {
      datumVerificationStatus = 'SOURCE_DECLARED';
    }

    const suitability = this.evaluateSuitability({
      stationVerticalDatum: station.verticalDatum,
      datumVerificationStatus,
      benchmarkProof,
      validPairs,
      validPairTimesMs,
      timeSpanDays,
      hasSimulatedOrInvalidData: excludedCount > 0,
      periodStartUtc,
      periodEndUtc,
      slotToleranceMinutes: hourlySlotToleranceMinutes,
    });

    // Populate INSUFFICIENT_COVERAGE with missing hourly slots count (distinct from rejected observations)
    exclusionReasons.INSUFFICIENT_COVERAGE = suitability.missingHourlySlots;

    // Runtime Accounting Invariant:
    // excludedCount must strictly equal the sum of rejected observation categories (excluding INSUFFICIENT_COVERAGE)
    const observationExclusionSum =
      exclusionReasons.DATUM_MISMATCH +
      exclusionReasons.DATUM_NOT_VERIFIED +
      exclusionReasons.INVALID_PROVENANCE +
      exclusionReasons.INVALID_UNIT +
      exclusionReasons.INVALID_COORDINATES +
      exclusionReasons.INVALID_TIMESTAMP +
      exclusionReasons.DUPLICATE_TIMESTAMP +
      exclusionReasons.OUT_OF_BOUNDS;

    if (excludedCount !== observationExclusionSum) {
      throw new Error(
        `[EmpiricalValidationEngine] Exclusion accounting invariant violated: excludedCount (${excludedCount}) !== sum of observation exclusions (${observationExclusionSum})`
      );
    }

    // 6. Calculate statistical metrics on aligned pairs
    let statistics = null;
    let peakMetrics = null;

    if (validPairs.length > 0) {
      statistics = calculateStatisticalMetrics(validPairs);

      // 7. Peak Detection on an Independent Predictive Series
      const startMs = parseValidCalendarUtcIsoMs(periodStartUtc);
      const endMs = parseValidCalendarUtcIsoMs(periodEndUtc);

      // Service-level prediction safeguards: validate bounds and prevent non-terminating loops
      if (startMs === null || endMs === null || startMs > endMs) {
        throw new Error(
          `[EmpiricalValidationEngine] Invalid prediction period bounds: startMs (${startMs}) must be <= endMs (${endMs})`
        );
      }

      if (
        !Number.isFinite(predictionResolutionMinutes) ||
        predictionResolutionMinutes <= 0 ||
        predictionResolutionMinutes > 1440
      ) {
        throw new Error(
          `[EmpiricalValidationEngine] Invalid predictionResolutionMinutes: ${predictionResolutionMinutes}`
        );
      }

      const stepMs = predictionResolutionMinutes * 60 * 1000;
      if (!Number.isFinite(stepMs) || stepMs <= 0) {
        throw new Error(`[EmpiricalValidationEngine] Non-finite prediction stepMs calculated: ${stepMs}`);
      }

      const estimatedPoints = Math.floor((endMs - startMs) / stepMs) + 1;
      const MAX_PREDICTION_POINTS = 50000;
      if (estimatedPoints > MAX_PREDICTION_POINTS) {
        throw new Error(
          `[EmpiricalValidationEngine] Excessive prediction workload: ${estimatedPoints} points exceeds safe limit of ${MAX_PREDICTION_POINTS}`
        );
      }

      const independentPredictedPoints: DiscreteWaterLevelPoint[] = [];

      for (let t = startMs; t <= endMs; t += stepMs) {
        if (!Number.isFinite(t)) {
          throw new Error(`[EmpiricalValidationEngine] Non-finite timestamp in prediction loop: ${t}`);
        }
        assertValidationNotCancelled(cancellationSignal);
        const pointDate = new Date(t);
        const pred = await this.tideProvider.getTidePrediction({
          latitude: station.latitude,
          longitude: station.longitude,
          targetDate: pointDate,
        });
        assertValidationNotCancelled(cancellationSignal);

        const predHeight = pred.currentTide?.heightMeters;
        if (typeof predHeight !== 'number' || !Number.isFinite(predHeight)) {
          throw new Error(
            `[EmpiricalValidationEngine] Harmonic provider produced non-finite predicted water level (${predHeight}) at timestamp ${pointDate.toISOString()}`
          );
        }

        independentPredictedPoints.push({
          timestampUtc: pointDate.toISOString(),
          timeMs: t,
          heightMeters: predHeight,
        });
      }

      peakMetrics = calculatePeakValidationMetrics(observedPoints, independentPredictedPoints, {
        maxMatchingWindowMinutes: 180,
      });
    }

    // 8. Overall Empirical Validation Status
    // Strictly NOT_VERIFIED: in the absence of certified field physical sensor telemetry,
    // empirical validation cannot claim EMPIRICALLY_VALIDATED.
    const status: EmpiricalValidationStatus = 'NOT_VERIFIED';

    const validationRun: TideValidationRun = {
      id: validationRunId,
      stationId: station.id,
      stationName: station.name,
      periodStartUtc,
      periodEndUtc,
      executedAtUtc,
      status,
      suitability,
      statistics,
      peakMetrics,
      excludedCount,
      exclusionReasons,
      isCalibrationEnabled: false, // Safeguard strictly locked to false
      metadata: {
        engineVersion: '2.4.5',
        predictionProviderId: this.tideProvider.providerId,
        verticalDatum: station.verticalDatum,
        datumVerificationStatus,
        benchmarkProof,
        predictionResolutionMinutes,
        jobId: runId ?? null,
        notes:
          'Empirical tide validation run against persisted hydrographic observation telemetry. Automated harmonic calibration is permanently disabled.',
      },
    };

    // 9. Persist validation run in SQLite (only after a final cancellation checkpoint)
    assertValidationNotCancelled(cancellationSignal);
    if (jobContext) {
      if (!jobContext.jobId || !jobContext.leaseToken || !jobContext.persistFencedResult) {
        throw new ValidationLeaseLostError(
          'Cannot persist job validation result without active lease fencing'
        );
      }
      const persisted = jobContext.persistFencedResult(validationRun);
      if (!persisted) {
        throw new ValidationLeaseLostError(
          `Lost active lease while persisting validation result for job '${jobContext.jobId}'`
        );
      }
    } else {
      this.repo.saveValidationRun(validationRun);
    }

    return validationRun;
  }

  private evaluateSuitability(params: {
    stationVerticalDatum: string;
    datumVerificationStatus: DatumVerificationStatus;
    benchmarkProof?: DatumVerificationBenchmarkProof;
    validPairs: ValidationObservationPair[];
    validPairTimesMs?: number[];
    timeSpanDays: number;
    hasSimulatedOrInvalidData: boolean;
    periodStartUtc: string;
    periodEndUtc: string;
    slotToleranceMinutes: number;
  }): DataSuitabilityResult {
    const reasons: string[] = [];

    // True Temporal Grid Slot Construction:
    // Computes discrete top-of-hour UTC slots between periodStartUtc and periodEndUtc
    // using bounded O(K + S) temporal index matching and explicit MAX_HOURLY_SLOTS guard.
    const startMs = parseValidCalendarUtcIsoMs(params.periodStartUtc);
    const endMs = parseValidCalendarUtcIsoMs(params.periodEndUtc);

    let expectedHourlySlots = 0;
    let coveredHourlySlots = 0;
    let missingHourlySlots = 0;
    let dataCompletenessPercentage = 0;

    if (startMs !== null && endMs !== null && endMs > startMs) {
      const startDate = new Date(startMs);
      const startSlotMs = Date.UTC(
        startDate.getUTCFullYear(),
        startDate.getUTCMonth(),
        startDate.getUTCDate(),
        startDate.getUTCHours(),
        0,
        0,
        0
      );

      if (!Number.isFinite(startSlotMs)) {
        throw new Error(
          `[EmpiricalValidationEngine] Non-finite hourly slot grid origin computed from startMs (${startMs})`
        );
      }

      const spanMs = endMs - startSlotMs;
      const computedExpectedSlots = Math.floor(spanMs / HOUR_MS) + 1;
      if (
        !Number.isFinite(spanMs) ||
        spanMs < 0 ||
        !Number.isSafeInteger(computedExpectedSlots) ||
        computedExpectedSlots <= 0
      ) {
        throw new Error(
          `[EmpiricalValidationEngine] Arithmetic overflow in hourly slot count calculation: ${computedExpectedSlots}`
        );
      }

      if (computedExpectedSlots > MAX_HOURLY_SLOTS) {
        throw new ExcessiveHourlySlotsError(computedExpectedSlots, MAX_HOURLY_SLOTS);
      }

      if (params.validPairs.length > 0) {
        if (
          !Number.isFinite(params.slotToleranceMinutes) ||
          params.slotToleranceMinutes <= 0 ||
          params.slotToleranceMinutes > MAX_HOURLY_SLOT_TOLERANCE_MINUTES
        ) {
          throw new Error(
            `[EmpiricalValidationEngine] Invalid slotToleranceMinutes: ${params.slotToleranceMinutes}`
          );
        }

        const toleranceMs = params.slotToleranceMinutes * 60 * 1000;
        if (!Number.isFinite(toleranceMs) || toleranceMs <= 0) {
          throw new Error(
            `[EmpiricalValidationEngine] Invalid slotToleranceMinutes: ${params.slotToleranceMinutes}`
          );
        }

        expectedHourlySlots = computedExpectedSlots;

        const pairCount = params.validPairs.length;
        const usePrecomputedTimes =
          params.validPairTimesMs !== undefined && params.validPairTimesMs.length === pairCount;
        const obsTimes = usePrecomputedTimes ? params.validPairTimesMs! : new Array<number>(pairCount);

        let isNonDecreasing = true;
        for (let i = 0; i < pairCount; i++) {
          const t = usePrecomputedTimes
            ? obsTimes[i]
            : (parseValidCalendarUtcIsoMs(params.validPairs[i].timestampUtc) ?? NaN);
          if (!usePrecomputedTimes) {
            obsTimes[i] = t;
          }
          if (i > 0 && t < obsTimes[i - 1]) {
            isNonDecreasing = false;
          }
        }

        if (isNonDecreasing) {
          // O(P): Since obsTimes[i] is non-decreasing and every matched/skipped slot < scanCursor
          // is either covered or strictly < minWindowMs(obs_i), kStart = max(scanCursor, kMin) is
          // guaranteed uncovered when kStart <= kMax. Zero already-covered slots are ever re-examined.
          let scanCursor = 0;
          for (let i = 0; i < pairCount; i++) {
            const obsTime = obsTimes[i];
            if (!Number.isFinite(obsTime)) {
              continue;
            }

            const { kMin, kMax } = computeEligibleSlotRange(
              obsTime,
              toleranceMs,
              startSlotMs,
              expectedHourlySlots
            );
            const kStart = Math.max(scanCursor, kMin);
            if (kStart <= kMax) {
              coveredHourlySlots++;
              scanCursor = kStart + 1;
            } else {
              scanCursor = kStart;
            }
          }
        } else {
          // Defensive fallback for unsorted direct invocations: path-compressed next-uncovered
          // jump table (DSU) prevents re-scanning already-covered slots -> O(P * alpha(S) + S).
          const nextUncovered = new Int32Array(expectedHourlySlots + 1);
          for (let idx = 0; idx <= expectedHourlySlots; idx++) {
            nextUncovered[idx] = idx;
          }

          const findNextUncovered = (startIdx: number): number => {
            let root = startIdx;
            while (nextUncovered[root] !== root) {
              root = nextUncovered[root];
            }
            let curr = startIdx;
            while (curr !== root) {
              const next = nextUncovered[curr];
              nextUncovered[curr] = root;
              curr = next;
            }
            return root;
          };

          for (let i = 0; i < pairCount; i++) {
            const obsTime = obsTimes[i];
            if (!Number.isFinite(obsTime)) {
              continue;
            }

            const { kMin, kMax } = computeEligibleSlotRange(
              obsTime,
              toleranceMs,
              startSlotMs,
              expectedHourlySlots
            );
            if (kMin > kMax) {
              continue;
            }

            const k = findNextUncovered(kMin);
            if (k <= kMax) {
              coveredHourlySlots++;
              nextUncovered[k] = findNextUncovered(k + 1);
            }
          }
        }

        missingHourlySlots = expectedHourlySlots - coveredHourlySlots;
        dataCompletenessPercentage =
          expectedHourlySlots > 0
            ? Math.round((coveredHourlySlots / expectedHourlySlots) * 1000) / 10
            : 0;
      }
    }

    // Strict 85.0% temporal completeness rule
    const hasSufficientCompleteness = dataCompletenessPercentage >= 85.0;
    const hasSufficientObservations = params.validPairs.length >= CALIBRATION_REQUIREMENTS.MIN_OBSERVATIONS;
    const hasSufficientTimeSpan = params.timeSpanDays >= CALIBRATION_REQUIREMENTS.MIN_SPAN_DAYS;

    const coverageCheck = hasSufficientObservations && hasSufficientTimeSpan && hasSufficientCompleteness;
    const datumCheck = Boolean(params.stationVerticalDatum);
    const provenanceCheck = !params.hasSimulatedOrInvalidData;

    // Strict rule: SUITABLE strictly requires INDEPENDENTLY_VERIFIED
    const isDatumIndependentlyVerified = params.datumVerificationStatus === 'INDEPENDENTLY_VERIFIED';

    if (!hasSufficientObservations) {
      reasons.push(
        `Observation count (${params.validPairs.length}) is below standard minimum threshold (${CALIBRATION_REQUIREMENTS.MIN_OBSERVATIONS} hourly pairs).`
      );
    }

    if (!hasSufficientTimeSpan) {
      reasons.push(
        `Time series duration (${params.timeSpanDays} days) is less than the required synodic month (${CALIBRATION_REQUIREMENTS.MIN_SPAN_DAYS} days).`
      );
    }

    if (!hasSufficientCompleteness) {
      reasons.push(
        `Temporal grid completeness (${dataCompletenessPercentage}%, ${coveredHourlySlots}/${expectedHourlySlots} slots) is below the minimum required threshold of 85.0% for SUITABLE classification.`
      );
    }

    if (!datumCheck) {
      reasons.push('Station vertical datum is unvalidated or missing.');
    }

    if (!isDatumIndependentlyVerified) {
      reasons.push(
        `Vertical datum is '${params.datumVerificationStatus}' and lacks independent physical hydrographic benchmark verification. SUITABLE classification requires INDEPENDENTLY_VERIFIED datum with traceable certificate proof.`
      );
    }

    if (!provenanceCheck) {
      reasons.push('Dataset contained excluded observations due to provenance, format, or threshold discrepancies.');
    }

    let classification: DataSuitabilityResult['classification'] = 'UNSUITABLE';

    // Criteria for SUITABLE:
    // - >= 720 observations
    // - >= 29.53 days
    // - completeness >= 85.0%
    // - valid vertical datum AND INDEPENDENTLY_VERIFIED (with full benchmarkProof)
    // - valid provenance (no excluded rows)
    if (coverageCheck && datumCheck && isDatumIndependentlyVerified && provenanceCheck) {
      classification = 'SUITABLE';
    } else if (
      params.validPairs.length >= 100 &&
      params.timeSpanDays >= 5.0 &&
      datumCheck &&
      dataCompletenessPercentage >= 50.0
    ) {
      // CONFIGURED or SOURCE_DECLARED with >= 100 obs and >= 5 days can at most reach MARGINAL
      classification = 'MARGINAL';
    }

    return {
      classification,
      observationCount: params.validPairs.length,
      timeSpanDays: params.timeSpanDays,
      expectedHourlySlots,
      coveredHourlySlots,
      missingHourlySlots,
      dataCompletenessPercentage,
      coverageCheck,
      datumCheck,
      datumVerificationStatus: params.datumVerificationStatus,
      benchmarkProof: params.benchmarkProof,
      provenanceCheck,
      reasons,
    };
  }
}
