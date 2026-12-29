import { Database as DatabaseType } from 'better-sqlite3';
import { getDatabase } from './database';
import {
  HydrographicObservation,
  HydrographicStation,
  HydrographicValidationError,
  IngestionRowError,
  IngestionSummary,
  HydrographicQualityReport,
  CALIBRATION_REQUIREMENTS,
  SUPPORTED_VERTICAL_DATUMS,
  StationOperationalStatus,
  StationPhysicalVerificationProof,
  StationProvenanceType,
  StationVerificationMetadata,
  SUPPORTED_STATION_PROVENANCE_TYPES,
  SUPPORTED_VERIFICATION_PROOF_STATUSES,
  VerificationProofStatus,
  VerticalDatum,
  hasOperationalTelemetryProof,
  isValidPhysicalVerificationProof,
} from '../domain/hydrographicModels';
import { DataProvenance, DataQualityTier } from '../domain/marineModels';
import {
  DataSuitabilityClassification,
  DataSuitabilityResult,
  DatumVerificationBenchmarkProof,
  DatumVerificationStatus,
  isValidBenchmarkProof,
  PeakValidationMetrics,
  StatisticalMetrics,
  TideValidationRun,
  ValidationExclusionCounters,
} from '../domain/tideValidationModels';
import { MOROCCAN_TIDE_STATIONS } from '../services/marine/tides/moroccanTideStations';
import {
  PersistedDataCorruptionError,
  isFiniteNumber,
  isNonEmptyString,
  isPlainObject,
  isStringRecord,
  parseNullablePersistedJson,
  parsePersistedJson,
} from '../utils/persistedJson';
import { parseValidCalendarUtcIsoMs } from '../utils/utcDate';
import { MAX_PREDICTION_POINTS } from '../services/hydrographic/validationWorkload';

export { PersistedDataCorruptionError };

export interface PaginatedObservationsResult {
  observations: HydrographicObservation[];
  nextCursor: string | null;
  hasMore: boolean;
}

interface ObservationSortEntry {
  obs: HydrographicObservation;
  timestampMs: number | null;
}

interface DecodedObservationCursor {
  timestampMs: number | null;
  timestampUtc: string;
  id: string;
}

const SQLITE_KEYSET_BATCH_SIZE = 1000;
const MAX_UTC_YEAR_9999_SEC_START_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 0);

function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareSortKeys(
  aMs: number | null,
  aTs: string,
  aId: string,
  bMs: number | null,
  bTs: string,
  bId: string
): number {
  if (aMs !== null && bMs !== null) {
    if (aMs !== bMs) {
      return aMs - bMs;
    }
    const idCmp = compareCodeUnits(aId, bId);
    if (idCmp !== 0) return idCmp;
    return compareCodeUnits(aTs, bTs);
  }
  if (aMs !== null) return -1;
  if (bMs !== null) return 1;
  const tsCmp = compareCodeUnits(aTs, bTs);
  if (tsCmp !== 0) return tsCmp;
  return compareCodeUnits(aId, bId);
}

function encodeObservationCursor(entry: ObservationSortEntry): string {
  const payload: DecodedObservationCursor = {
    timestampMs: entry.timestampMs,
    timestampUtc: entry.obs.timestampUtc,
    id: entry.obs.id,
  };
  return Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
}

function decodeObservationCursor(cursor: string): DecodedObservationCursor {
  if (typeof cursor !== 'string' || cursor.trim().length === 0) {
    throw new HydrographicValidationError('Invalid observation pagination cursor', 'cursor');
  }
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error('cursor must decode to object');
    }
    const tsMsValid =
      parsed.timestampMs === null ||
      (typeof parsed.timestampMs === 'number' && Number.isSafeInteger(parsed.timestampMs));
    if (!tsMsValid || typeof parsed.timestampUtc !== 'string' || !isNonEmptyString(parsed.id)) {
      throw new Error('invalid cursor fields');
    }
    return {
      timestampMs: parsed.timestampMs as number | null,
      timestampUtc: parsed.timestampUtc,
      id: parsed.id,
    };
  } catch {
    throw new HydrographicValidationError('Invalid observation pagination cursor', 'cursor');
  }
}

const VALID_QUALITY_TIERS: readonly DataQualityTier[] = [
  'observed',
  'astronomical_forecast',
  'numerical_forecast',
  'estimated',
  'simulated',
];

const VALID_SUITABILITY_CLASSIFICATIONS: readonly DataSuitabilityClassification[] = [
  'SUITABLE',
  'MARGINAL',
  'UNSUITABLE',
];

const VALID_DATUM_VERIFICATION_STATUSES: readonly DatumVerificationStatus[] = [
  'CONFIGURED',
  'SOURCE_DECLARED',
  'INDEPENDENTLY_VERIFIED',
];

function parseStationMetadata(
  raw: string | null | undefined,
  recordId: string
): Record<string, unknown> | undefined {
  const entity = 'hydrographic_stations';
  const field = 'metadata';
  const parsed = parseNullablePersistedJson(raw, entity, field, recordId);
  if (parsed === undefined) {
    return undefined;
  }
  if (!isPlainObject(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON object');
  }
  return parsed;
}

function parseOptionalPersistedObject(
  raw: string | null | undefined,
  field: string,
  recordId: string
): Record<string, unknown> | undefined {
  const entity = 'hydrographic_stations';
  const parsed = parseNullablePersistedJson(raw, entity, field, recordId);
  if (parsed === undefined) {
    return undefined;
  }
  if (!isPlainObject(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON object');
  }
  return parsed;
}

const MOROCCAN_THEORETICAL_REFERENCE_IDS = new Set(MOROCCAN_TIDE_STATIONS.map((st) => st.id));
const FABRICATED_LEGACY_SENSOR_TYPES = new Set(['Tide Gauge Sensor / Radar Telemetry']);

interface PersistedStationRow {
  id: string;
  name: string;
  region: string;
  latitude: number;
  longitude: number;
  vertical_datum: VerticalDatum;
  reference_offset_meters: number | null;
  sensor_type: string | null;
  status: string;
  provenance_type?: string | null;
  physical_existence_status?: string | null;
  operational_verification_status?: string | null;
  datum_verification_status?: string | null;
  is_reference_offset_verified?: number | null;
  is_sensor_verified?: number | null;
  physical_verification_proof?: string | null;
  datum_benchmark_proof?: string | null;
  metadata: string | null;
  created_at: string;
  updated_at: string;
}

function sanitizeSensorType(rawSensorType: string | null | undefined): string | undefined {
  if (typeof rawSensorType !== 'string') {
    return undefined;
  }
  const trimmed = rawSensorType.trim();
  if (trimmed.length === 0 || FABRICATED_LEGACY_SENSOR_TYPES.has(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function resolveStationVerificationState(input: {
  id: string;
  status: string;
  referenceOffsetMeters: number | null | undefined;
  sensorType: string | null | undefined;
  metadata: Record<string, unknown> | undefined;
  requestedProvenanceType?: unknown;
  requestedPhysicalExistenceStatus?: unknown;
  requestedOperationalStatus?: unknown;
  requestedDatumVerificationStatus?: unknown;
  candidatePhysicalProof?: unknown;
  candidateBenchmarkProof?: unknown;
}): {
  status: StationOperationalStatus;
  referenceOffsetMeters: number | undefined;
  sensorType: string | undefined;
  provenanceType: StationProvenanceType;
  verification: StationVerificationMetadata;
} {
  const validProvenance =
    typeof input.requestedProvenanceType === 'string' &&
    SUPPORTED_STATION_PROVENANCE_TYPES.includes(
      input.requestedProvenanceType as StationProvenanceType
    )
      ? (input.requestedProvenanceType as StationProvenanceType)
      : undefined;

  const validPhysicalStatus =
    typeof input.requestedPhysicalExistenceStatus === 'string' &&
    SUPPORTED_VERIFICATION_PROOF_STATUSES.includes(
      input.requestedPhysicalExistenceStatus as VerificationProofStatus
    )
      ? (input.requestedPhysicalExistenceStatus as VerificationProofStatus)
      : undefined;

  const validOperationalStatus =
    typeof input.requestedOperationalStatus === 'string' &&
    SUPPORTED_VERIFICATION_PROOF_STATUSES.includes(
      input.requestedOperationalStatus as VerificationProofStatus
    )
      ? (input.requestedOperationalStatus as VerificationProofStatus)
      : undefined;

  const validDatumStatus =
    typeof input.requestedDatumVerificationStatus === 'string' &&
    VALID_DATUM_VERIFICATION_STATUSES.includes(
      input.requestedDatumVerificationStatus as DatumVerificationStatus
    )
      ? (input.requestedDatumVerificationStatus as DatumVerificationStatus)
      : undefined;

  const rawBenchmarkProof =
    input.metadata?.datumBenchmarkProof ?? input.candidateBenchmarkProof;
  const hasValidBenchmark = isValidBenchmarkProof(rawBenchmarkProof);
  const benchmarkProof: DatumVerificationBenchmarkProof | undefined = hasValidBenchmark
    ? rawBenchmarkProof
    : undefined;

  const rawPhysicalProof =
    input.metadata?.physicalVerificationProof ?? input.candidatePhysicalProof;
  const hasValidPhysical = isValidPhysicalVerificationProof(rawPhysicalProof);
  const physicalProof: StationPhysicalVerificationProof | undefined = hasValidPhysical
    ? rawPhysicalProof
    : undefined;
  const hasOperationalProof = hasOperationalTelemetryProof(physicalProof);

  const cleanSensorType = sanitizeSensorType(input.sensorType);
  const cleanOffsetMeters =
    typeof input.referenceOffsetMeters === 'number' && Number.isFinite(input.referenceOffsetMeters)
      ? input.referenceOffsetMeters
      : undefined;

  const isTheoreticalReference =
    validProvenance === 'THEORETICAL_REFERENCE' ||
    MOROCCAN_THEORETICAL_REFERENCE_IDS.has(input.id);

  const datumVerificationStatus: DatumVerificationStatus = hasValidBenchmark
    ? 'INDEPENDENTLY_VERIFIED'
    : validDatumStatus === 'SOURCE_DECLARED'
      ? 'SOURCE_DECLARED'
      : 'CONFIGURED';

  if (isTheoreticalReference) {
    const resolvedStatus: StationOperationalStatus =
      input.status === 'DECOMMISSIONED' ? 'DECOMMISSIONED' : 'INACTIVE';

    return {
      status: resolvedStatus,
      referenceOffsetMeters: cleanOffsetMeters,
      sensorType: undefined,
      provenanceType: 'THEORETICAL_REFERENCE',
      verification: {
        provenanceType: 'THEORETICAL_REFERENCE',
        physicalExistenceStatus: 'UNVERIFIED',
        operationalStatus: 'UNVERIFIED',
        datumVerificationStatus,
        ...(benchmarkProof ? { benchmarkProof } : {}),
        isReferenceOffsetVerified: false,
        isSensorVerified: false,
        isEmpiricallyValidated: false,
      },
    };
  }

  let provenanceType: StationProvenanceType = 'UNVERIFIED_PHYSICAL';
  if (
    hasOperationalProof &&
    cleanSensorType !== undefined &&
    input.status === 'ACTIVE' &&
    validProvenance !== 'UNVERIFIED_PHYSICAL' &&
    validProvenance !== 'VERIFIED_PHYSICAL'
  ) {
    provenanceType = 'OPERATIONAL_PHYSICAL';
  } else if (hasValidPhysical && validProvenance !== 'UNVERIFIED_PHYSICAL') {
    provenanceType = 'VERIFIED_PHYSICAL';
  }

  const resolvedStatus: StationOperationalStatus =
    provenanceType === 'OPERATIONAL_PHYSICAL' && input.status === 'ACTIVE'
      ? 'ACTIVE'
      : input.status === 'DECOMMISSIONED'
        ? 'DECOMMISSIONED'
        : 'INACTIVE';

  const physicalExistenceStatus: VerificationProofStatus = hasValidPhysical
    ? 'INDEPENDENTLY_VERIFIED'
    : validPhysicalStatus === 'SOURCE_DECLARED'
      ? 'SOURCE_DECLARED'
      : 'UNVERIFIED';

  const operationalStatus: VerificationProofStatus =
    provenanceType === 'OPERATIONAL_PHYSICAL'
      ? 'INDEPENDENTLY_VERIFIED'
      : validOperationalStatus === 'SOURCE_DECLARED' && cleanSensorType !== undefined
        ? 'SOURCE_DECLARED'
        : 'UNVERIFIED';

  const isSensorVerified =
    provenanceType === 'OPERATIONAL_PHYSICAL' && cleanSensorType !== undefined;

  const isReferenceOffsetVerified =
    hasValidBenchmark && cleanOffsetMeters !== undefined;

  return {
    status: resolvedStatus,
    referenceOffsetMeters: cleanOffsetMeters,
    sensorType: cleanSensorType,
    provenanceType,
    verification: {
      provenanceType,
      physicalExistenceStatus,
      operationalStatus,
      datumVerificationStatus,
      ...(benchmarkProof ? { benchmarkProof } : {}),
      ...(physicalProof ? { physicalProof } : {}),
      isReferenceOffsetVerified,
      isSensorVerified,
      isEmpiricallyValidated: false,
    },
  };
}

function mapPersistedStationRow(row: PersistedStationRow): HydrographicStation {
  const metadata = parseStationMetadata(row.metadata, row.id);
  const storedPhysicalProof = parseOptionalPersistedObject(
    row.physical_verification_proof,
    'physical_verification_proof',
    row.id
  );
  const storedBenchmarkProof = parseOptionalPersistedObject(
    row.datum_benchmark_proof,
    'datum_benchmark_proof',
    row.id
  );

  const resolved = resolveStationVerificationState({
    id: row.id,
    status: row.status,
    referenceOffsetMeters: row.reference_offset_meters,
    sensorType: row.sensor_type,
    metadata,
    requestedProvenanceType: row.provenance_type,
    requestedPhysicalExistenceStatus: row.physical_existence_status,
    requestedOperationalStatus: row.operational_verification_status,
    requestedDatumVerificationStatus: row.datum_verification_status,
    candidatePhysicalProof: storedPhysicalProof,
    candidateBenchmarkProof: storedBenchmarkProof,
  });

  return {
    id: row.id,
    name: row.name,
    region: row.region as HydrographicStation['region'],
    latitude: row.latitude,
    longitude: row.longitude,
    verticalDatum: row.vertical_datum,
    referenceOffsetMeters: resolved.referenceOffsetMeters,
    sensorType: resolved.sensorType,
    status: resolved.status,
    provenanceType: resolved.provenanceType,
    verification: resolved.verification,
    metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseObservationProvenance(raw: string, recordId: string): DataProvenance {
  const entity = 'hydrographic_observations';
  const field = 'provenance';
  const parsed = parsePersistedJson(raw, entity, field, recordId);
  if (!isPlainObject(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON object');
  }
  if (!isNonEmptyString(parsed.provider)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'missing or invalid provider');
  }
  if (!isNonEmptyString(parsed.retrievedAt)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'missing or invalid retrievedAt');
  }
  if (
    typeof parsed.quality !== 'string' ||
    !VALID_QUALITY_TIERS.includes(parsed.quality as DataQualityTier)
  ) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid quality tier');
  }
  if (!isNonEmptyString(parsed.status)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'missing or invalid data status');
  }
  if (parsed.coordinates !== undefined && parsed.coordinates !== null) {
    if (
      !isPlainObject(parsed.coordinates) ||
      !(isFiniteNumber(parsed.coordinates.latitude) || parsed.coordinates.latitude === null) ||
      !(isFiniteNumber(parsed.coordinates.longitude) || parsed.coordinates.longitude === null)
    ) {
      throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid coordinates');
    }
  }
  if (parsed.units !== undefined && parsed.units !== null && !isStringRecord(parsed.units)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid units object');
  }
  if (typeof parsed.isSimulatedFallback !== 'boolean') {
    throw new PersistedDataCorruptionError(
      entity,
      field,
      recordId,
      'missing or invalid isSimulatedFallback boolean'
    );
  }
  if (
    parsed.confidenceScore !== undefined &&
    (!isFiniteNumber(parsed.confidenceScore) ||
      parsed.confidenceScore < 0 ||
      parsed.confidenceScore > 1)
  ) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid confidenceScore');
  }
  return parsed as unknown as DataProvenance;
}

function parseBatchErrors(raw: string | null | undefined, recordId: string): IngestionRowError[] {
  const entity = 'ingestion_batches';
  const field = 'errors';
  const parsed = parseNullablePersistedJson(raw, entity, field, recordId);
  if (parsed === undefined) {
    return [];
  }
  if (!Array.isArray(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON array');
  }
  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    if (
      !isPlainObject(entry) ||
      !isFiniteNumber(entry.rowNumber) ||
      !isStringRecord(entry.rawRow) ||
      typeof entry.reason !== 'string' ||
      (entry.field !== undefined && typeof entry.field !== 'string')
    ) {
      throw new PersistedDataCorruptionError(
        entity,
        field,
        recordId,
        `invalid error entry at index ${i}`
      );
    }
  }
  return parsed as IngestionRowError[];
}

function parseValidationSuitability(raw: string, recordId: string): DataSuitabilityResult {
  const entity = 'tide_validation_runs';
  const field = 'suitability';
  const parsed = parsePersistedJson(raw, entity, field, recordId);
  if (!isPlainObject(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON object');
  }
  if (
    typeof parsed.classification !== 'string' ||
    !VALID_SUITABILITY_CLASSIFICATIONS.includes(
      parsed.classification as DataSuitabilityClassification
    )
  ) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid classification');
  }
  const numericFields = [
    'observationCount',
    'timeSpanDays',
    'expectedHourlySlots',
    'coveredHourlySlots',
    'missingHourlySlots',
    'dataCompletenessPercentage',
  ] as const;
  for (const key of numericFields) {
    if (!isFiniteNumber(parsed[key])) {
      throw new PersistedDataCorruptionError(entity, field, recordId, `invalid ${key}`);
    }
  }
  if (
    typeof parsed.coverageCheck !== 'boolean' ||
    typeof parsed.datumCheck !== 'boolean' ||
    typeof parsed.provenanceCheck !== 'boolean'
  ) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid boolean check flags');
  }
  if (
    typeof parsed.datumVerificationStatus !== 'string' ||
    !VALID_DATUM_VERIFICATION_STATUSES.includes(
      parsed.datumVerificationStatus as DatumVerificationStatus
    )
  ) {
    throw new PersistedDataCorruptionError(
      entity,
      field,
      recordId,
      'invalid datumVerificationStatus'
    );
  }
  if (parsed.benchmarkProof !== undefined && !isValidBenchmarkProof(parsed.benchmarkProof)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid benchmarkProof');
  }
  if (!Array.isArray(parsed.reasons) || !parsed.reasons.every((r) => typeof r === 'string')) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid reasons array');
  }
  return parsed as unknown as DataSuitabilityResult;
}

function parseValidationStatistics(
  raw: string | null | undefined,
  recordId: string
): StatisticalMetrics | null {
  const entity = 'tide_validation_runs';
  const field = 'statistics';
  const parsed = parseNullablePersistedJson(raw, entity, field, recordId);
  if (parsed === undefined) {
    return null;
  }
  if (!isPlainObject(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON object');
  }
  const numericFields = [
    'totalPairs',
    'biasMeters',
    'maeMeters',
    'rmseMeters',
    'standardDeviationMeters',
    'maxAbsoluteErrorMeters',
    'minAbsoluteErrorMeters',
  ] as const;
  for (const key of numericFields) {
    if (!isFiniteNumber(parsed[key])) {
      throw new PersistedDataCorruptionError(entity, field, recordId, `invalid ${key}`);
    }
  }
  return parsed as unknown as StatisticalMetrics;
}

function parseValidationPeakMetrics(
  raw: string | null | undefined,
  recordId: string
): PeakValidationMetrics | null {
  const entity = 'tide_validation_runs';
  const field = 'peak_metrics';
  const parsed = parseNullablePersistedJson(raw, entity, field, recordId);
  if (parsed === undefined) {
    return null;
  }
  if (!isPlainObject(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON object');
  }
  const numericFields = [
    'totalPeaksDetected',
    'observedPeaksDetected',
    'predictedPeaksDetected',
    'highTidePeaksMatched',
    'lowTidePeaksMatched',
    'unmatchedObservedPeaks',
    'unmatchedPredictedPeaks',
    'meanPeakHeightErrorMeters',
    'peakHeightRmseMeters',
    'meanPeakTimingErrorMinutes',
    'peakTimingRmseMinutes',
    'observationSamplingIntervalMinutes',
  ] as const;
  for (const key of numericFields) {
    if (!isFiniteNumber(parsed[key])) {
      throw new PersistedDataCorruptionError(entity, field, recordId, `invalid ${key}`);
    }
  }
  if (typeof parsed.isTimingResolutionScientificallyDefensible !== 'boolean') {
    throw new PersistedDataCorruptionError(
      entity,
      field,
      recordId,
      'invalid isTimingResolutionScientificallyDefensible'
    );
  }
  if (
    parsed.timingResolutionDisclaimer !== undefined &&
    typeof parsed.timingResolutionDisclaimer !== 'string'
  ) {
    throw new PersistedDataCorruptionError(
      entity,
      field,
      recordId,
      'invalid timingResolutionDisclaimer'
    );
  }
  if (!Array.isArray(parsed.matchedPeaks)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid matchedPeaks array');
  }
  for (let i = 0; i < parsed.matchedPeaks.length; i++) {
    const peak = parsed.matchedPeaks[i];
    if (
      !isPlainObject(peak) ||
      (peak.type !== 'High' && peak.type !== 'Low') ||
      typeof peak.observedTimeUtc !== 'string' ||
      !isFiniteNumber(peak.observedHeightMeters) ||
      typeof peak.predictedTimeUtc !== 'string' ||
      !isFiniteNumber(peak.predictedHeightMeters) ||
      !isFiniteNumber(peak.heightErrorMeters) ||
      !isFiniteNumber(peak.timingErrorMinutes)
    ) {
      throw new PersistedDataCorruptionError(
        entity,
        field,
        recordId,
        `invalid matchedPeak entry at index ${i}`
      );
    }
  }
  return parsed as unknown as PeakValidationMetrics;
}

function parseExclusionReasons(
  raw: string | null | undefined,
  recordId: string
): ValidationExclusionCounters {
  const entity = 'tide_validation_runs';
  const field = 'exclusion_reasons';
  const parsed = parseNullablePersistedJson(raw, entity, field, recordId);
  if (parsed === undefined) {
    return {} as ValidationExclusionCounters;
  }
  if (!isPlainObject(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON object');
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (!isFiniteNumber(value)) {
      throw new PersistedDataCorruptionError(
        entity,
        field,
        recordId,
        `expected finite numeric counter for '${key}'`
      );
    }
  }
  return parsed as unknown as ValidationExclusionCounters;
}

function parseValidationMetadata(raw: string, recordId: string): TideValidationRun['metadata'] {
  const entity = 'tide_validation_runs';
  const field = 'metadata';
  const parsed = parsePersistedJson(raw, entity, field, recordId);
  if (!isPlainObject(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON object');
  }
  if (!isNonEmptyString(parsed.engineVersion) || !isNonEmptyString(parsed.predictionProviderId)) {
    throw new PersistedDataCorruptionError(
      entity,
      field,
      recordId,
      'missing or invalid engineVersion/predictionProviderId'
    );
  }
  if (
    typeof parsed.verticalDatum !== 'string' ||
    !SUPPORTED_VERTICAL_DATUMS.includes(parsed.verticalDatum as VerticalDatum)
  ) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid verticalDatum');
  }
  if (
    typeof parsed.datumVerificationStatus !== 'string' ||
    !VALID_DATUM_VERIFICATION_STATUSES.includes(
      parsed.datumVerificationStatus as DatumVerificationStatus
    )
  ) {
    throw new PersistedDataCorruptionError(
      entity,
      field,
      recordId,
      'invalid datumVerificationStatus'
    );
  }
  if (parsed.benchmarkProof !== undefined && !isValidBenchmarkProof(parsed.benchmarkProof)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid benchmarkProof');
  }
  if (!isFiniteNumber(parsed.predictionResolutionMinutes) || typeof parsed.notes !== 'string') {
    throw new PersistedDataCorruptionError(
      entity,
      field,
      recordId,
      'invalid predictionResolutionMinutes or notes'
    );
  }
  return parsed as unknown as TideValidationRun['metadata'];
}

/**
 * Seed definition for baseline Moroccan theoretical coastal reference stations.
 * These are uncalibrated theoretical references with no physical tide gauge sensor telemetry
 * or independently verified vertical datum benchmark proof.
 */
export const SEED_HYDROGRAPHIC_STATIONS: HydrographicStation[] = MOROCCAN_TIDE_STATIONS.map((st) => ({
  id: st.id,
  name: st.name,
  region: st.region,
  latitude: st.latitude,
  longitude: st.longitude,
  verticalDatum: 'ZH' as VerticalDatum, // Declared nautical reference datum (unverified against physical benchmark)
  status: 'INACTIVE',
  provenanceType: 'THEORETICAL_REFERENCE',
  verification: {
    provenanceType: 'THEORETICAL_REFERENCE',
    physicalExistenceStatus: 'UNVERIFIED',
    operationalStatus: 'UNVERIFIED',
    datumVerificationStatus: 'CONFIGURED',
    isReferenceOffsetVerified: false,
    isSensorVerified: false,
    isEmpiricallyValidated: false,
  },
  metadata: {
    meanLevelMeters: st.meanLevelMeters,
    springRangeMeters: st.springRangeMeters,
    neapRangeMeters: st.neapRangeMeters,
    lunitidalIntervalHours: st.lunitidalIntervalHours,
  },
}));

export class HydrographicRepository {
  private db: DatabaseType;

  constructor(customDb?: DatabaseType) {
    this.db = customDb || getDatabase();
    this.seedDefaultStations();
  }

  /**
   * Seeds theoretical reference stations if hydrographic_stations table is empty
   */
  public seedDefaultStations(): void {
    const countRow = this.db.prepare('SELECT COUNT(*) as count FROM hydrographic_stations').get() as {
      count: number;
    };

    if (countRow.count === 0) {
      const insert = this.db.prepare(`
        INSERT INTO hydrographic_stations (
          id, name, region, latitude, longitude, vertical_datum,
          reference_offset_meters, sensor_type, status,
          provenance_type, physical_existence_status, operational_verification_status,
          datum_verification_status, is_reference_offset_verified, is_sensor_verified,
          physical_verification_proof, datum_benchmark_proof, metadata,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `);

      const insertMany = this.db.transaction((stations: HydrographicStation[]) => {
        for (const st of stations) {
          const resolved = resolveStationVerificationState({
            id: st.id,
            status: st.status,
            referenceOffsetMeters: st.referenceOffsetMeters,
            sensorType: st.sensorType,
            metadata: st.metadata,
            requestedProvenanceType: st.provenanceType ?? st.verification?.provenanceType,
            requestedPhysicalExistenceStatus: st.verification?.physicalExistenceStatus,
            requestedOperationalStatus: st.verification?.operationalStatus,
            requestedDatumVerificationStatus: st.verification?.datumVerificationStatus,
            candidatePhysicalProof: st.verification?.physicalProof,
            candidateBenchmarkProof: st.verification?.benchmarkProof,
          });
          insert.run(
            st.id,
            st.name,
            st.region,
            st.latitude,
            st.longitude,
            st.verticalDatum,
            resolved.referenceOffsetMeters ?? null,
            resolved.sensorType ?? null,
            resolved.status,
            resolved.provenanceType,
            resolved.verification.physicalExistenceStatus,
            resolved.verification.operationalStatus,
            resolved.verification.datumVerificationStatus,
            resolved.verification.isReferenceOffsetVerified ? 1 : 0,
            resolved.verification.isSensorVerified ? 1 : 0,
            resolved.verification.physicalProof
              ? JSON.stringify(resolved.verification.physicalProof)
              : null,
            resolved.verification.benchmarkProof
              ? JSON.stringify(resolved.verification.benchmarkProof)
              : null,
            st.metadata ? JSON.stringify(st.metadata) : null
          );
        }
      });

      insertMany(SEED_HYDROGRAPHIC_STATIONS);
    }
  }

  /**
   * Retrieves a station by ID
   */
  public getStation(stationId: string): HydrographicStation | null {
    const row = this.db.prepare('SELECT * FROM hydrographic_stations WHERE id = ?').get(stationId) as
      | PersistedStationRow
      | undefined;

    if (!row) return null;

    return mapPersistedStationRow(row);
  }

  /**
   * Lists all hydrographic stations
   */
  public getAllStations(): HydrographicStation[] {
    const rows = this.db
      .prepare('SELECT * FROM hydrographic_stations ORDER BY name ASC')
      .all() as PersistedStationRow[];

    return rows.map((row) => mapPersistedStationRow(row));
  }

  /**
   * Saves or updates a station while enforcing traceable verification invariants
   */
  public saveStation(station: HydrographicStation): void {
    const resolved = resolveStationVerificationState({
      id: station.id,
      status: station.status,
      referenceOffsetMeters: station.referenceOffsetMeters,
      sensorType: station.sensorType,
      metadata: station.metadata,
      requestedProvenanceType: station.provenanceType ?? station.verification?.provenanceType,
      requestedPhysicalExistenceStatus: station.verification?.physicalExistenceStatus,
      requestedOperationalStatus: station.verification?.operationalStatus,
      requestedDatumVerificationStatus: station.verification?.datumVerificationStatus,
      candidatePhysicalProof: station.verification?.physicalProof,
      candidateBenchmarkProof: station.verification?.benchmarkProof,
    });

    const stmt = this.db.prepare(`
      INSERT INTO hydrographic_stations (
        id, name, region, latitude, longitude, vertical_datum,
        reference_offset_meters, sensor_type, status,
        provenance_type, physical_existence_status, operational_verification_status,
        datum_verification_status, is_reference_offset_verified, is_sensor_verified,
        physical_verification_proof, datum_benchmark_proof, metadata,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        region = excluded.region,
        latitude = excluded.latitude,
        longitude = excluded.longitude,
        vertical_datum = excluded.vertical_datum,
        reference_offset_meters = excluded.reference_offset_meters,
        sensor_type = excluded.sensor_type,
        status = excluded.status,
        provenance_type = excluded.provenance_type,
        physical_existence_status = excluded.physical_existence_status,
        operational_verification_status = excluded.operational_verification_status,
        datum_verification_status = excluded.datum_verification_status,
        is_reference_offset_verified = excluded.is_reference_offset_verified,
        is_sensor_verified = excluded.is_sensor_verified,
        physical_verification_proof = excluded.physical_verification_proof,
        datum_benchmark_proof = excluded.datum_benchmark_proof,
        metadata = excluded.metadata,
        updated_at = CURRENT_TIMESTAMP
    `);

    stmt.run(
      station.id,
      station.name,
      station.region,
      station.latitude,
      station.longitude,
      station.verticalDatum,
      resolved.referenceOffsetMeters ?? null,
      resolved.sensorType ?? null,
      resolved.status,
      resolved.provenanceType,
      resolved.verification.physicalExistenceStatus,
      resolved.verification.operationalStatus,
      resolved.verification.datumVerificationStatus,
      resolved.verification.isReferenceOffsetVerified ? 1 : 0,
      resolved.verification.isSensorVerified ? 1 : 0,
      resolved.verification.physicalProof
        ? JSON.stringify(resolved.verification.physicalProof)
        : null,
      resolved.verification.benchmarkProof
        ? JSON.stringify(resolved.verification.benchmarkProof)
        : null,
      station.metadata ? JSON.stringify(station.metadata) : null
    );
  }

  /**
   * Inserts a batch of observations inside a database transaction.
   * Handles deduplication via ignoreDuplicates option.
   */
  private insertObservationsInternal(
    observations: HydrographicObservation[],
    ignoreDuplicates: boolean
  ): { insertedCount: number; duplicateCount: number } {
    if (observations.length === 0) {
      return { insertedCount: 0, duplicateCount: 0 };
    }

    const sql = ignoreDuplicates
      ? `INSERT OR IGNORE INTO hydrographic_observations (
           id, station_id, timestamp_utc, water_level_meters, vertical_datum,
           raw_value, raw_unit, quality_tier, data_status, provenance,
           import_batch_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
      : `INSERT INTO hydrographic_observations (
           id, station_id, timestamp_utc, water_level_meters, vertical_datum,
           raw_value, raw_unit, quality_tier, data_status, provenance,
           import_batch_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`;

    const stmt = this.db.prepare(sql);
    let inserted = 0;
    let duplicates = 0;

    for (const obs of observations) {
      const info = stmt.run(
        obs.id,
        obs.stationId,
        obs.timestampUtc,
        obs.waterLevelMeters,
        obs.verticalDatum,
        obs.rawValue,
        obs.rawUnit,
        obs.qualityTier,
        obs.dataStatus,
        JSON.stringify(obs.provenance),
        obs.importBatchId ?? null
      );

      if (info.changes > 0) {
        inserted++;
      } else {
        duplicates++;
      }
    }

    return { insertedCount: inserted, duplicateCount: duplicates };
  }

  /**
   * Inserts a batch of observations inside a database transaction.
   * Handles deduplication via ignoreDuplicates option.
   */
  public saveObservationsBatch(
    observations: HydrographicObservation[],
    options: { ignoreDuplicates?: boolean } = {}
  ): { insertedCount: number; duplicateCount: number } {
    if (observations.length === 0) {
      return { insertedCount: 0, duplicateCount: 0 };
    }

    const ignoreDuplicates = options.ignoreDuplicates ?? true;
    const runBatch = this.db.transaction((obsList: HydrographicObservation[]) => {
      return this.insertObservationsInternal(obsList, ignoreDuplicates);
    });

    return runBatch(observations);
  }

  /**
   * Atomically creates the ingestion batch record, persists all observations,
   * and writes the finalized batch metadata inside a single flat SQLite transaction.
   * Any failure rolls back all batch and observation writes completely.
   */
  public commitIngestionBatch(params: {
    initialBatch: IngestionSummary;
    observations: HydrographicObservation[];
    ignoreDuplicates: boolean;
    finalizeBatch: (persistResult: { insertedCount: number; duplicateCount: number }) => IngestionSummary;
  }): IngestionSummary {
    const runAtomicIngestion = this.db.transaction(() => {
      this.recordBatchInternal(params.initialBatch);
      const persistResult = this.insertObservationsInternal(
        params.observations,
        params.ignoreDuplicates
      );
      const finalSummary = params.finalizeBatch(persistResult);
      this.recordBatchInternal(finalSummary);
      return finalSummary;
    });

    return runAtomicIngestion();
  }

  /**
   * Fetches matching observations via keyset SQLite rowid chunks (no SQLite OFFSET),
   * applies exact millisecond UTC bounds via parseValidCalendarUtcIsoMs(), preserves
   * invalid historical timestamps on unbounded queries, and sorts deterministically.
   */
  private loadSortedObservationEntries(params: {
    stationId: string;
    fromTimestampUtc?: string;
    toTimestampUtc?: string;
  }): ObservationSortEntry[] {
    let fromMs: number | undefined;
    if (params.fromTimestampUtc !== undefined) {
      const parsed = parseValidCalendarUtcIsoMs(params.fromTimestampUtc);
      if (parsed === null) {
        throw new HydrographicValidationError(
          `Invalid fromTimestampUtc: '${params.fromTimestampUtc}' must be a valid calendar ISO 8601 UTC string ending in Z`,
          'fromTimestampUtc'
        );
      }
      fromMs = parsed;
    }

    let toMs: number | undefined;
    if (params.toTimestampUtc !== undefined) {
      const parsed = parseValidCalendarUtcIsoMs(params.toTimestampUtc);
      if (parsed === null) {
        throw new HydrographicValidationError(
          `Invalid toTimestampUtc: '${params.toTimestampUtc}' must be a valid calendar ISO 8601 UTC string ending in Z`,
          'toTimestampUtc'
        );
      }
      toMs = parsed;
    }

    if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
      return [];
    }

    const isBounded = fromMs !== undefined || toMs !== undefined;

    // Coarse second-bucket ASCII prefix bounds prevent SQLite lexicographic '.' (46) vs 'Z' (90)
    // truncation or false inclusion while retaining coarse range pruning on (station_id, timestamp_utc).
    const fromSecPrefix =
      fromMs !== undefined
        ? new Date(Math.floor(fromMs / 1000) * 1000).toISOString().slice(0, 19)
        : undefined;
    const toSecFloorMs = toMs !== undefined ? Math.floor(toMs / 1000) * 1000 : undefined;
    const toNextSecPrefix =
      toSecFloorMs !== undefined && toSecFloorMs < MAX_UTC_YEAR_9999_SEC_START_MS
        ? new Date(toSecFloorMs + 1000).toISOString().slice(0, 19)
        : undefined;

    let sql = 'SELECT rowid AS _rowid, * FROM hydrographic_observations WHERE station_id = ? AND rowid > ?';
    const baseParams: unknown[] = [params.stationId];

    if (fromSecPrefix !== undefined) {
      sql += ' AND timestamp_utc >= ?';
      baseParams.push(fromSecPrefix);
    }
    if (toNextSecPrefix !== undefined) {
      sql += ' AND timestamp_utc < ?';
      baseParams.push(toNextSecPrefix);
    }

    sql += ' ORDER BY rowid ASC LIMIT ?';
    const stmt = this.db.prepare(sql);

    const matched: ObservationSortEntry[] = [];
    let lastRowId = 0;

    while (true) {
      const rows = stmt.all(...baseParams.slice(0, 1), lastRowId, ...baseParams.slice(1), SQLITE_KEYSET_BATCH_SIZE) as Array<{
        _rowid: number;
        id: string;
        station_id: string;
        timestamp_utc: string;
        water_level_meters: number;
        vertical_datum: VerticalDatum;
        raw_value: number;
        raw_unit: HydrographicObservation['rawUnit'];
        quality_tier: HydrographicObservation['qualityTier'];
        data_status: HydrographicObservation['dataStatus'];
        provenance: string;
        import_batch_id: string | null;
        created_at: string;
      }>;

      if (rows.length === 0) {
        break;
      }

      for (const r of rows) {
        const parsedMs = parseValidCalendarUtcIsoMs(r.timestamp_utc);

        if (isBounded) {
          if (parsedMs === null) {
            continue;
          }
          if (fromMs !== undefined && parsedMs < fromMs) {
            continue;
          }
          if (toMs !== undefined && parsedMs > toMs) {
            continue;
          }
        }

        matched.push({
          timestampMs: parsedMs,
          obs: {
            id: r.id,
            stationId: r.station_id,
            timestampUtc: r.timestamp_utc,
            waterLevelMeters: r.water_level_meters,
            verticalDatum: r.vertical_datum,
            rawValue: r.raw_value,
            rawUnit: r.raw_unit,
            qualityTier: r.quality_tier,
            dataStatus: r.data_status,
            provenance: parseObservationProvenance(r.provenance, r.id),
            importBatchId: r.import_batch_id || undefined,
            createdAt: r.created_at,
          },
        });
      }

      lastRowId = rows[rows.length - 1]._rowid;
      if (rows.length < SQLITE_KEYSET_BATCH_SIZE) {
        break;
      }
    }

    matched.sort((a, b) =>
      compareSortKeys(
        a.timestampMs,
        a.obs.timestampUtc,
        a.obs.id,
        b.timestampMs,
        b.obs.timestampUtc,
        b.obs.id
      )
    );

    return matched;
  }

  /**
   * Queries observations for a specific station within an optional date range.
   * Guarantees exact UTC instant comparison, deterministic chronological ordering,
   * and full preservation of invalid historical timestamps when queried without bounds.
   */
  public getObservations(params: {
    stationId: string;
    fromTimestampUtc?: string;
    toTimestampUtc?: string;
    limit?: number;
    offset?: number;
  }): HydrographicObservation[] {
    if (
      params.limit !== undefined &&
      (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 0)
    ) {
      throw new HydrographicValidationError(`Invalid limit: ${params.limit}`, 'limit');
    }
    if (
      params.offset !== undefined &&
      (typeof params.offset !== 'number' || !Number.isInteger(params.offset) || params.offset < 0)
    ) {
      throw new HydrographicValidationError(`Invalid offset: ${params.offset}`, 'offset');
    }

    const sorted = this.loadSortedObservationEntries({
      stationId: params.stationId,
      fromTimestampUtc: params.fromTimestampUtc,
      toTimestampUtc: params.toTimestampUtc,
    });

    if (params.limit === 0) {
      return [];
    }

    const startIdx = params.offset ?? 0;
    const endIdx = params.limit !== undefined ? startIdx + params.limit : undefined;
    return sorted.slice(startIdx, endIdx).map((entry) => entry.obs);
  }

  public getObservationWorkloadBounds(params: {
    stationId: string;
    fromTimestampUtc?: string | null;
    toTimestampUtc?: string | null;
  }): {
    observationCount: number;
    firstTimestampUtc: string | null;
    lastTimestampUtc: string | null;
  } {
    const rawFromMs =
      params.fromTimestampUtc === undefined || params.fromTimestampUtc === null
        ? undefined
        : parseValidCalendarUtcIsoMs(params.fromTimestampUtc);
    const rawToMs =
      params.toTimestampUtc === undefined || params.toTimestampUtc === null
        ? undefined
        : parseValidCalendarUtcIsoMs(params.toTimestampUtc);

    if (params.fromTimestampUtc !== undefined && params.fromTimestampUtc !== null) {
      if (params.fromTimestampUtc.length === 0 || rawFromMs === null) {
        throw new HydrographicValidationError(
          `Invalid fromTimestampUtc: '${params.fromTimestampUtc}' must be a valid calendar ISO 8601 UTC string ending in Z`,
          'fromTimestampUtc'
        );
      }
    }
    if (params.toTimestampUtc !== undefined && params.toTimestampUtc !== null) {
      if (params.toTimestampUtc.length === 0 || rawToMs === null) {
        throw new HydrographicValidationError(
          `Invalid toTimestampUtc: '${params.toTimestampUtc}' must be a valid calendar ISO 8601 UTC string ending in Z`,
          'toTimestampUtc'
        );
      }
    }

    const fromMs = rawFromMs === null ? undefined : rawFromMs;
    const toMs = rawToMs === null ? undefined : rawToMs;

    if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
      return { observationCount: 0, firstTimestampUtc: null, lastTimestampUtc: null };
    }

    const fromSecPrefix =
      fromMs !== undefined
        ? new Date(Math.floor(fromMs / 1000) * 1000).toISOString().slice(0, 19)
        : undefined;
    const toNextSecPrefix =
      toMs !== undefined
        ? new Date(Math.floor(toMs / 1000) * 1000 + 1000).toISOString().slice(0, 19)
        : undefined;

    const exactSqlBase =
      'FROM hydrographic_observations WHERE station_id = ?' +
      (fromSecPrefix !== undefined ? ' AND timestamp_utc >= ?' : '') +
      (toNextSecPrefix !== undefined ? ' AND timestamp_utc < ?' : '') +
      ' AND julianday(timestamp_utc) IS NOT NULL' +
      (params.fromTimestampUtc ? ' AND julianday(timestamp_utc) >= julianday(?)' : '') +
      (params.toTimestampUtc ? ' AND julianday(timestamp_utc) <= julianday(?)' : '');
    const exactParams: unknown[] = [params.stationId];
    if (fromSecPrefix !== undefined) exactParams.push(fromSecPrefix);
    if (toNextSecPrefix !== undefined) exactParams.push(toNextSecPrefix);
    if (params.fromTimestampUtc) exactParams.push(params.fromTimestampUtc);
    if (params.toTimestampUtc) exactParams.push(params.toTimestampUtc);

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS observation_count ${exactSqlBase}`)
      .get(...exactParams) as { observation_count: number };
    const count = Number(countRow.observation_count) || 0;
    if (count === 0) {
      return { observationCount: 0, firstTimestampUtc: null, lastTimestampUtc: null };
    }
    if (count > MAX_PREDICTION_POINTS) {
      return { observationCount: count, firstTimestampUtc: null, lastTimestampUtc: null };
    }

    const firstRow = this.db
      .prepare(
        `SELECT timestamp_utc AS first_timestamp_utc ${exactSqlBase} ORDER BY julianday(timestamp_utc) ASC LIMIT 1`
      )
      .get(...exactParams) as { first_timestamp_utc: string | null };
    const lastRow = this.db
      .prepare(
        `SELECT timestamp_utc AS last_timestamp_utc ${exactSqlBase} ORDER BY julianday(timestamp_utc) DESC LIMIT 1`
      )
      .get(...exactParams) as { last_timestamp_utc: string | null };

    return {
      observationCount: count,
      firstTimestampUtc: firstRow?.first_timestamp_utc ?? null,
      lastTimestampUtc: lastRow?.last_timestamp_utc ?? null,
    };
  }

  /**
   * Deterministic keyset-cursor pagination over station observations without SQLite OFFSET.
   * Guarantees lossless traversal even when multiple rows share identical UTC instants.
   */
  public getObservationsPaginated(params: {
    stationId: string;
    fromTimestampUtc?: string;
    toTimestampUtc?: string;
    pageSize?: number;
    cursor?: string;
  }): PaginatedObservationsResult {
    const pageSize = params.pageSize ?? 500;
    if (typeof pageSize !== 'number' || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 10000) {
      throw new HydrographicValidationError(
        `Invalid pageSize: ${pageSize}. Must be an integer in [1, 10000]`,
        'pageSize'
      );
    }

    const decodedCursor =
      params.cursor !== undefined ? decodeObservationCursor(params.cursor) : undefined;

    const sorted = this.loadSortedObservationEntries({
      stationId: params.stationId,
      fromTimestampUtc: params.fromTimestampUtc,
      toTimestampUtc: params.toTimestampUtc,
    });

    const filtered = decodedCursor
      ? sorted.filter(
          (entry) =>
            compareSortKeys(
              entry.timestampMs,
              entry.obs.timestampUtc,
              entry.obs.id,
              decodedCursor.timestampMs,
              decodedCursor.timestampUtc,
              decodedCursor.id
            ) > 0
        )
      : sorted;

    const pageEntries = filtered.slice(0, pageSize);
    const hasMore = filtered.length > pageSize;
    const nextCursor =
      hasMore && pageEntries.length > 0
        ? encodeObservationCursor(pageEntries[pageEntries.length - 1])
        : null;

    return {
      observations: pageEntries.map((entry) => entry.obs),
      nextCursor,
      hasMore,
    };
  }

  private recordBatchInternal(summary: IngestionSummary): void {
    const stmt = this.db.prepare(`
      INSERT INTO ingestion_batches (
        id, filename, station_id, total_rows, imported_count,
        duplicate_count, error_count, status, started_at, completed_at,
        errors, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        total_rows = excluded.total_rows,
        imported_count = excluded.imported_count,
        duplicate_count = excluded.duplicate_count,
        error_count = excluded.error_count,
        status = excluded.status,
        completed_at = excluded.completed_at,
        errors = excluded.errors
    `);

    stmt.run(
      summary.batchId,
      summary.filename ?? null,
      summary.stationId ?? null,
      summary.totalRows,
      summary.importedCount,
      summary.duplicateCount,
      summary.errorCount,
      summary.status,
      summary.startedAt,
      summary.completedAt,
      summary.errors.length > 0 ? JSON.stringify(summary.errors) : null
    );
  }

  /**
   * Records or updates an ingestion batch record
   */
  public recordBatch(summary: IngestionSummary): void {
    this.recordBatchInternal(summary);
  }

  /**
   * Retrieves an ingestion batch by ID
   */
  public getBatch(batchId: string): IngestionSummary | null {
    const row = this.db.prepare('SELECT * FROM ingestion_batches WHERE id = ?').get(batchId) as
      | {
          id: string;
          filename: string | null;
          station_id: string | null;
          total_rows: number;
          imported_count: number;
          duplicate_count: number;
          error_count: number;
          status: string;
          started_at: string;
          completed_at: string;
          errors: string | null;
        }
      | undefined;

    if (!row) return null;

    return {
      batchId: row.id,
      filename: row.filename || undefined,
      stationId: row.station_id || undefined,
      totalRows: row.total_rows,
      importedCount: row.imported_count,
      duplicateCount: row.duplicate_count,
      errorCount: row.error_count,
      status: row.status as IngestionSummary['status'],
      startedAt: row.started_at,
      completedAt: row.completed_at,
      errors: parseBatchErrors(row.errors, row.id),
    };
  }

  /**
   * Generates a comprehensive Hydrographic Quality Report for a station
   * Checking observation metrics and calibration readiness using exact UTC instants
   */
  public getStationQualityReport(stationId: string): HydrographicQualityReport {
    const station = this.getStation(stationId);
    if (!station) {
      throw new Error(`Station not found: '${stationId}'`);
    }

    const chunkStmt = this.db.prepare(`
      SELECT rowid AS _rowid, timestamp_utc, water_level_meters
      FROM hydrographic_observations
      WHERE station_id = ? AND rowid > ?
      ORDER BY rowid ASC
      LIMIT ?
    `);

    let total = 0;
    let firstObsMs: number | null = null;
    let firstObsUtc: string | null = null;
    let lastObsMs: number | null = null;
    let lastObsUtc: string | null = null;
    let minWater: number | null = null;
    let maxWater: number | null = null;
    let sumWater = 0;
    let finiteWaterCount = 0;
    let lastRowId = 0;

    while (true) {
      const rows = chunkStmt.all(stationId, lastRowId, SQLITE_KEYSET_BATCH_SIZE) as Array<{
        _rowid: number;
        timestamp_utc: string;
        water_level_meters: number;
      }>;

      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        total++;
        const tsMs = parseValidCalendarUtcIsoMs(row.timestamp_utc);
        if (tsMs !== null) {
          if (
            firstObsMs === null ||
            tsMs < firstObsMs ||
            (tsMs === firstObsMs && compareCodeUnits(row.timestamp_utc, firstObsUtc!) < 0)
          ) {
            firstObsMs = tsMs;
            firstObsUtc = row.timestamp_utc;
          }
          if (
            lastObsMs === null ||
            tsMs > lastObsMs ||
            (tsMs === lastObsMs && compareCodeUnits(row.timestamp_utc, lastObsUtc!) > 0)
          ) {
            lastObsMs = tsMs;
            lastObsUtc = row.timestamp_utc;
          }
        }

        if (typeof row.water_level_meters === 'number' && Number.isFinite(row.water_level_meters)) {
          if (minWater === null || row.water_level_meters < minWater) {
            minWater = row.water_level_meters;
          }
          if (maxWater === null || row.water_level_meters > maxWater) {
            maxWater = row.water_level_meters;
          }
          sumWater += row.water_level_meters;
          finiteWaterCount++;
        }
      }

      lastRowId = rows[rows.length - 1]._rowid;
      if (rows.length < SQLITE_KEYSET_BATCH_SIZE) {
        break;
      }
    }

    let spanDays = 0;
    if (firstObsMs !== null && lastObsMs !== null) {
      const rawSpan = (lastObsMs - firstObsMs) / (1000 * 60 * 60 * 24);
      spanDays = Number.isFinite(rawSpan)
        ? Math.max(0, Math.round(rawSpan * 100) / 100)
        : 0;
    }

    const avgRaw = finiteWaterCount > 0 ? sumWater / finiteWaterCount : null;
    const minWaterLevelMeters =
      minWater !== null && Number.isFinite(minWater) ? Math.round(minWater * 1000) / 1000 : null;
    const maxWaterLevelMeters =
      maxWater !== null && Number.isFinite(maxWater) ? Math.round(maxWater * 1000) / 1000 : null;
    const averageWaterLevelMeters =
      avgRaw !== null && Number.isFinite(avgRaw) ? Math.round(avgRaw * 1000) / 1000 : null;

    const hasSufficientObservations = total >= CALIBRATION_REQUIREMENTS.MIN_OBSERVATIONS;
    const hasSufficientTimeSpan = spanDays >= CALIBRATION_REQUIREMENTS.MIN_SPAN_DAYS;
    const hasValidProof = isValidBenchmarkProof(
      station.verification?.benchmarkProof ?? station.metadata?.datumBenchmarkProof
    );
    const isDatumValidated = hasValidProof;
    const datumVerificationStatus: DatumVerificationStatus = hasValidProof
      ? 'INDEPENDENTLY_VERIFIED'
      : station.verification?.datumVerificationStatus ?? 'CONFIGURED';

    const reasons: string[] = [];
    if (!hasSufficientObservations) {
      reasons.push(
        `Insufficient observations: ${total} found, minimum required is ${CALIBRATION_REQUIREMENTS.MIN_OBSERVATIONS}`
      );
    }
    if (!hasSufficientTimeSpan) {
      reasons.push(
        `Insufficient timespan: ${spanDays} days found, minimum required is ${CALIBRATION_REQUIREMENTS.MIN_SPAN_DAYS} days (synodic month)`
      );
    }
    if (!isDatumValidated) {
      reasons.push('Vertical datum is not validated against station benchmark');
    }

    reasons.push(
      'Automated harmonic calibration is permanently disabled pending hydrographic authority empirical certification'
    );

    return {
      stationId: station.id,
      stationName: station.name,
      verticalDatum: station.verticalDatum,
      provenanceType: station.provenanceType,
      datumVerificationStatus,
      verification: station.verification,
      totalObservations: total,
      firstObservationUtc: firstObsUtc,
      lastObservationUtc: lastObsUtc,
      observationSpanDays: spanDays,
      minWaterLevelMeters:
        minWaterLevelMeters !== null && Number.isFinite(minWaterLevelMeters)
          ? minWaterLevelMeters
          : null,
      maxWaterLevelMeters:
        maxWaterLevelMeters !== null && Number.isFinite(maxWaterLevelMeters)
          ? maxWaterLevelMeters
          : null,
      averageWaterLevelMeters:
        averageWaterLevelMeters !== null && Number.isFinite(averageWaterLevelMeters)
          ? averageWaterLevelMeters
          : null,
      calibrationReadiness: {
        hasSufficientObservations,
        hasSufficientTimeSpan,
        isDatumValidated,
        datumVerificationStatus,
        isCalibrationEnabled: false, // Strictly false per guidelines
        reasons,
      },
    };
  }

  /**
   * Persists an empirical tide validation run result
   */
  public saveValidationRun(run: TideValidationRun): void {
    const stmt = this.db.prepare(`
      INSERT INTO tide_validation_runs (
        id, station_id, station_name, period_start_utc, period_end_utc,
        executed_at_utc, status, suitability, statistics, peak_metrics,
        excluded_count, exclusion_reasons, is_calibration_enabled, metadata,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        station_name = excluded.station_name,
        period_start_utc = excluded.period_start_utc,
        period_end_utc = excluded.period_end_utc,
        executed_at_utc = excluded.executed_at_utc,
        status = excluded.status,
        suitability = excluded.suitability,
        statistics = excluded.statistics,
        peak_metrics = excluded.peak_metrics,
        excluded_count = excluded.excluded_count,
        exclusion_reasons = excluded.exclusion_reasons,
        is_calibration_enabled = excluded.is_calibration_enabled,
        metadata = excluded.metadata
    `);

    stmt.run(
      run.id,
      run.stationId,
      run.stationName,
      run.periodStartUtc,
      run.periodEndUtc,
      run.executedAtUtc,
      run.status,
      JSON.stringify(run.suitability),
      run.statistics ? JSON.stringify(run.statistics) : null,
      run.peakMetrics ? JSON.stringify(run.peakMetrics) : null,
      run.excludedCount,
      JSON.stringify(run.exclusionReasons),
      run.isCalibrationEnabled ? 1 : 0,
      JSON.stringify(run.metadata)
    );
  }

  /**
   * Retrieves validation runs for a station or all stations
   */
  public getValidationRuns(stationId?: string, limit: number = 50): TideValidationRun[] {
    let query = 'SELECT * FROM tide_validation_runs';
    const params: unknown[] = [];

    if (stationId) {
      query += ' WHERE station_id = ?';
      params.push(stationId);
    }

    query += ' ORDER BY executed_at_utc DESC LIMIT ?';
    params.push(limit);

    const rows = this.db.prepare(query).all(...params) as Array<{
      id: string;
      station_id: string;
      station_name: string;
      period_start_utc: string;
      period_end_utc: string;
      executed_at_utc: string;
      status: TideValidationRun['status'];
      suitability: string;
      statistics: string | null;
      peak_metrics: string | null;
      excluded_count: number;
      exclusion_reasons: string | null;
      is_calibration_enabled: number;
      metadata: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      stationId: r.station_id,
      stationName: r.station_name,
      periodStartUtc: r.period_start_utc,
      periodEndUtc: r.period_end_utc,
      executedAtUtc: r.executed_at_utc,
      status: r.status,
      suitability: parseValidationSuitability(r.suitability, r.id),
      statistics: parseValidationStatistics(r.statistics, r.id),
      peakMetrics: parseValidationPeakMetrics(r.peak_metrics, r.id),
      excludedCount: r.excluded_count,
      exclusionReasons: parseExclusionReasons(r.exclusion_reasons, r.id),
      isCalibrationEnabled: false as const,
      metadata: parseValidationMetadata(r.metadata, r.id),
    }));
  }

  /**
   * Retrieves a single validation run by ID
   */
  public getValidationRun(id: string): TideValidationRun | null {
    const row = this.db.prepare('SELECT * FROM tide_validation_runs WHERE id = ?').get(id) as
      | {
          id: string;
          station_id: string;
          station_name: string;
          period_start_utc: string;
          period_end_utc: string;
          executed_at_utc: string;
          status: TideValidationRun['status'];
          suitability: string;
          statistics: string | null;
          peak_metrics: string | null;
          excluded_count: number;
          exclusion_reasons: string | null;
          is_calibration_enabled: number;
          metadata: string;
        }
      | undefined;

    if (!row) return null;

    return {
      id: row.id,
      stationId: row.station_id,
      stationName: row.station_name,
      periodStartUtc: row.period_start_utc,
      periodEndUtc: row.period_end_utc,
      executedAtUtc: row.executed_at_utc,
      status: row.status,
      suitability: parseValidationSuitability(row.suitability, row.id),
      statistics: parseValidationStatistics(row.statistics, row.id),
      peakMetrics: parseValidationPeakMetrics(row.peak_metrics, row.id),
      excludedCount: row.excluded_count,
      exclusionReasons: parseExclusionReasons(row.exclusion_reasons, row.id),
      isCalibrationEnabled: false as const,
      metadata: parseValidationMetadata(row.metadata, row.id),
    };
  }
}
