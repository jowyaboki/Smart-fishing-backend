import { Database as DatabaseType } from 'better-sqlite3';
import { getDatabase } from './database';
import {
  HydrographicObservation,
  HydrographicStation,
  IngestionRowError,
  IngestionSummary,
  HydrographicQualityReport,
  CALIBRATION_REQUIREMENTS,
  SUPPORTED_VERTICAL_DATUMS,
  VerticalDatum,
} from '../domain/hydrographicModels';
import { DataProvenance, DataQualityTier } from '../domain/marineModels';
import {
  DataSuitabilityClassification,
  DataSuitabilityResult,
  DatumVerificationBenchmarkProof,
  DatumVerificationStatus,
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

export { PersistedDataCorruptionError };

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

function isValidBenchmarkProof(value: unknown): value is DatumVerificationBenchmarkProof {
  if (!isPlainObject(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.benchmarkCertificateId) &&
    isNonEmptyString(value.surveyReference) &&
    isNonEmptyString(value.verificationAuthority) &&
    isNonEmptyString(value.verificationDateUtc) &&
    isNonEmptyString(value.verificationDocumentReference)
  );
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
 * Seed definition for baseline Moroccan hydrographic reference stations
 */
export const SEED_HYDROGRAPHIC_STATIONS: HydrographicStation[] = MOROCCAN_TIDE_STATIONS.map((st) => ({
  id: st.id,
  name: st.name,
  region: st.region,
  latitude: st.latitude,
  longitude: st.longitude,
  verticalDatum: 'ZH' as VerticalDatum, // Zéro Hydrographique (Standard Moroccan nautical reference)
  referenceOffsetMeters: 0.0,
  sensorType: 'Tide Gauge Sensor / Radar Telemetry',
  status: 'ACTIVE',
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
   * Seeds reference stations if hydrographic_stations table is empty
   */
  public seedDefaultStations(): void {
    const countRow = this.db.prepare('SELECT COUNT(*) as count FROM hydrographic_stations').get() as {
      count: number;
    };

    if (countRow.count === 0) {
      const insert = this.db.prepare(`
        INSERT INTO hydrographic_stations (
          id, name, region, latitude, longitude, vertical_datum,
          reference_offset_meters, sensor_type, status, metadata,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `);

      const insertMany = this.db.transaction((stations: HydrographicStation[]) => {
        for (const st of stations) {
          insert.run(
            st.id,
            st.name,
            st.region,
            st.latitude,
            st.longitude,
            st.verticalDatum,
            st.referenceOffsetMeters ?? 0.0,
            st.sensorType ?? null,
            st.status,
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
      | {
          id: string;
          name: string;
          region: string;
          latitude: number;
          longitude: number;
          vertical_datum: VerticalDatum;
          reference_offset_meters: number;
          sensor_type: string | null;
          status: string;
          metadata: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;

    return {
      id: row.id,
      name: row.name,
      region: row.region as HydrographicStation['region'],
      latitude: row.latitude,
      longitude: row.longitude,
      verticalDatum: row.vertical_datum,
      referenceOffsetMeters: row.reference_offset_meters,
      sensorType: row.sensor_type || undefined,
      status: row.status as HydrographicStation['status'],
      metadata: parseStationMetadata(row.metadata, row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Lists all hydrographic stations
   */
  public getAllStations(): HydrographicStation[] {
    const rows = this.db.prepare('SELECT * FROM hydrographic_stations ORDER BY name ASC').all() as Array<{
      id: string;
      name: string;
      region: string;
      latitude: number;
      longitude: number;
      vertical_datum: VerticalDatum;
      reference_offset_meters: number;
      sensor_type: string | null;
      status: string;
      metadata: string | null;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      region: row.region as HydrographicStation['region'],
      latitude: row.latitude,
      longitude: row.longitude,
      verticalDatum: row.vertical_datum,
      referenceOffsetMeters: row.reference_offset_meters,
      sensorType: row.sensor_type || undefined,
      status: row.status as HydrographicStation['status'],
      metadata: parseStationMetadata(row.metadata, row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /**
   * Saves or updates a station
   */
  public saveStation(station: HydrographicStation): void {
    const stmt = this.db.prepare(`
      INSERT INTO hydrographic_stations (
        id, name, region, latitude, longitude, vertical_datum,
        reference_offset_meters, sensor_type, status, metadata,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        region = excluded.region,
        latitude = excluded.latitude,
        longitude = excluded.longitude,
        vertical_datum = excluded.vertical_datum,
        reference_offset_meters = excluded.reference_offset_meters,
        sensor_type = excluded.sensor_type,
        status = excluded.status,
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
      station.referenceOffsetMeters ?? 0.0,
      station.sensorType ?? null,
      station.status,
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
   * Queries observations for a specific station within an optional date range
   */
  public getObservations(params: {
    stationId: string;
    fromTimestampUtc?: string;
    toTimestampUtc?: string;
    limit?: number;
    offset?: number;
  }): HydrographicObservation[] {
    let query = 'SELECT * FROM hydrographic_observations WHERE station_id = ?';
    const queryParams: unknown[] = [params.stationId];

    if (params.fromTimestampUtc) {
      query += ' AND timestamp_utc >= ?';
      queryParams.push(params.fromTimestampUtc);
    }
    if (params.toTimestampUtc) {
      query += ' AND timestamp_utc <= ?';
      queryParams.push(params.toTimestampUtc);
    }

    query += ' ORDER BY timestamp_utc ASC';

    if (params.limit !== undefined) {
      query += ' LIMIT ?';
      queryParams.push(params.limit);
      if (params.offset !== undefined) {
        query += ' OFFSET ?';
        queryParams.push(params.offset);
      }
    }

    const rows = this.db.prepare(query).all(...queryParams) as Array<{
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

    return rows.map((r) => ({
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
    }));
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
   * Checking observation metrics and calibration readiness
   */
  public getStationQualityReport(stationId: string): HydrographicQualityReport {
    const station = this.getStation(stationId);
    if (!station) {
      throw new Error(`Station not found: '${stationId}'`);
    }

    const stats = this.db.prepare(`
      SELECT
        COUNT(*) as total,
        MIN(timestamp_utc) as first_obs,
        MAX(timestamp_utc) as last_obs,
        MIN(water_level_meters) as min_val,
        MAX(water_level_meters) as max_val,
        AVG(water_level_meters) as avg_val
      FROM hydrographic_observations
      WHERE station_id = ?
    `).get(stationId) as {
      total: number;
      first_obs: string | null;
      last_obs: string | null;
      min_val: number | null;
      max_val: number | null;
      avg_val: number | null;
    };

    let spanDays = 0;
    if (stats.first_obs && stats.last_obs) {
      const startMs = new Date(stats.first_obs).getTime();
      const endMs = new Date(stats.last_obs).getTime();
      spanDays = Math.round(((endMs - startMs) / (1000 * 60 * 60 * 24)) * 100) / 100;
    }

    const hasSufficientObservations = stats.total >= CALIBRATION_REQUIREMENTS.MIN_OBSERVATIONS;
    const hasSufficientTimeSpan = spanDays >= CALIBRATION_REQUIREMENTS.MIN_SPAN_DAYS;
    const isDatumValidated = Boolean(station.verticalDatum);

    const reasons: string[] = [];
    if (!hasSufficientObservations) {
      reasons.push(
        `Insufficient observations: ${stats.total} found, minimum required is ${CALIBRATION_REQUIREMENTS.MIN_OBSERVATIONS}`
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
      totalObservations: stats.total,
      firstObservationUtc: stats.first_obs,
      lastObservationUtc: stats.last_obs,
      observationSpanDays: spanDays,
      minWaterLevelMeters: stats.min_val !== null ? Math.round(stats.min_val * 1000) / 1000 : null,
      maxWaterLevelMeters: stats.max_val !== null ? Math.round(stats.max_val * 1000) / 1000 : null,
      averageWaterLevelMeters: stats.avg_val !== null ? Math.round(stats.avg_val * 1000) / 1000 : null,
      calibrationReadiness: {
        hasSufficientObservations,
        hasSufficientTimeSpan,
        isDatumValidated,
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
