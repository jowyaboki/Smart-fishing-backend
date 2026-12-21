import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  SQLITE_BUSY_TIMEOUT_MS,
  closeDatabase,
  setDatabaseForTesting,
} from '../src/data/database';
import {
  HydrographicRepository,
  PersistedDataCorruptionError,
} from '../src/data/hydrographicRepository';
import { CsvIngestionEngine } from '../src/services/hydrographic/csvIngestionService';
import { EncyclopediaService } from '../src/services/encyclopediaService';
import {
  HydrographicObservation,
  HydrographicStation,
  IngestionSummary,
} from '../src/domain/hydrographicModels';
import { TideValidationRun } from '../src/domain/tideValidationModels';

const TEST_STATION: HydrographicStation = {
  id: 'st-t11-casablanca',
  name: 'Casablanca T11 Port',
  region: 'Atlantic Central',
  latitude: 33.6,
  longitude: -7.62,
  verticalDatum: 'ZH',
  referenceOffsetMeters: 0,
  sensorType: 'Radar',
  status: 'ACTIVE',
  metadata: {
    basin: 'Atlantic',
    installationYear: 2024,
  },
};

function makeValidProvenance(station: HydrographicStation = TEST_STATION) {
  return {
    provider: 'ANP Tide Gauge',
    retrievedAt: '2026-11-10T10:00:00.000Z',
    quality: 'observed' as const,
    status: 'observation' as const,
    stationId: station.id,
    stationName: station.name,
    coordinates: {
      latitude: station.latitude,
      longitude: station.longitude,
    },
    units: {
      waterLevel: 'm',
      rawUnit: 'm',
    },
    isSimulatedFallback: false,
    confidenceScore: 1.0,
    disclaimer: 'Empirical observation.',
  };
}

function makeValidObservation(
  id: string,
  timestampUtc: string,
  waterLevelMeters: number,
  batchId?: string
): HydrographicObservation {
  return {
    id,
    stationId: TEST_STATION.id,
    timestampUtc,
    waterLevelMeters,
    verticalDatum: 'ZH',
    rawValue: waterLevelMeters,
    rawUnit: 'm',
    qualityTier: 'observed',
    dataStatus: 'observation',
    provenance: makeValidProvenance(),
    importBatchId: batchId,
  };
}

function makeValidValidationRun(id: string): TideValidationRun {
  return {
    id,
    stationId: TEST_STATION.id,
    stationName: TEST_STATION.name,
    periodStartUtc: '2026-11-01T00:00:00.000Z',
    periodEndUtc: '2026-11-02T00:00:00.000Z',
    executedAtUtc: '2026-11-03T00:00:00.000Z',
    status: 'SOFTWARE_TESTED',
    suitability: {
      classification: 'SUITABLE',
      observationCount: 25,
      timeSpanDays: 1,
      expectedHourlySlots: 25,
      coveredHourlySlots: 25,
      missingHourlySlots: 0,
      dataCompletenessPercentage: 100,
      coverageCheck: true,
      datumCheck: true,
      datumVerificationStatus: 'CONFIGURED',
      provenanceCheck: true,
      reasons: ['Coverage OK'],
    },
    statistics: {
      totalPairs: 25,
      biasMeters: 0.05,
      maeMeters: 0.1,
      rmseMeters: 0.12,
      standardDeviationMeters: 0.11,
      maxAbsoluteErrorMeters: 0.25,
      minAbsoluteErrorMeters: 0.01,
    },
    peakMetrics: {
      totalPeaksDetected: 2,
      observedPeaksDetected: 2,
      predictedPeaksDetected: 2,
      highTidePeaksMatched: 1,
      lowTidePeaksMatched: 1,
      unmatchedObservedPeaks: 0,
      unmatchedPredictedPeaks: 0,
      meanPeakHeightErrorMeters: 0.04,
      peakHeightRmseMeters: 0.05,
      meanPeakTimingErrorMinutes: 5,
      peakTimingRmseMinutes: 6,
      observationSamplingIntervalMinutes: 60,
      isTimingResolutionScientificallyDefensible: false,
      timingResolutionDisclaimer: 'Hourly resolution limits timing precision.',
      matchedPeaks: [
        {
          type: 'High',
          observedTimeUtc: '2026-11-01T06:00:00.000Z',
          observedHeightMeters: 3.1,
          predictedTimeUtc: '2026-11-01T06:05:00.000Z',
          predictedHeightMeters: 3.14,
          heightErrorMeters: 0.04,
          timingErrorMinutes: 5,
        },
      ],
    },
    excludedCount: 0,
    exclusionReasons: {
      DATUM_MISMATCH: 0,
      DATUM_NOT_VERIFIED: 0,
      INVALID_PROVENANCE: 0,
      INVALID_UNIT: 0,
      INVALID_COORDINATES: 0,
      INVALID_TIMESTAMP: 0,
      DUPLICATE_TIMESTAMP: 0,
      OUT_OF_BOUNDS: 0,
      INSUFFICIENT_COVERAGE: 0,
    },
    isCalibrationEnabled: false,
    metadata: {
      engineVersion: '1.0.0',
      predictionProviderId: 'harmonic-baseline',
      verticalDatum: 'ZH',
      datumVerificationStatus: 'CONFIGURED',
      predictionResolutionMinutes: 10,
      notes: 'Software verification run',
    },
  };
}

function countRows(db: DatabaseType, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) as count FROM ${table}`).get() as { count: number };
  return row.count;
}

describe('SF-P2.13-T11 — Hydrographic SQLite Data Integrity', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: DatabaseType;
  let repo: HydrographicRepository;
  let engine: CsvIngestionEngine;
  let originalFetch: typeof globalThis.fetch;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    originalFetch = globalThis.fetch;
    fetchSpy = vi.fn(() => {
      throw new Error('Unexpected real network call during offline hydrographic integrity tests');
    });
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    fetchSpy.mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-t11-'));
    dbPath = path.join(tmpDir, 'test_integrity.db');
    db = new Database(dbPath);
    db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    setDatabaseForTesting(db);

    repo = new HydrographicRepository(db);
    repo.saveStation(TEST_STATION);
    engine = new CsvIngestionEngine(repo);
  });

  afterEach(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe('A. CSV Ingestion Atomicity (scenarios 1–8)', () => {
    it('1. commits all valid observations and finalized SUCCESS batch record atomically', async () => {
      const csv = [
        'timestamp,water_level,datum,unit',
        '2026-11-10T00:00:00Z,1.25,ZH,m',
        '2026-11-10T01:00:00Z,1.80,ZH,m',
        '2026-11-10T02:00:00Z,2.35,ZH,m',
      ].join('\n');

      const summary = await engine.ingestCsv(csv, { stationId: TEST_STATION.id });

      expect(summary.status).toBe('SUCCESS');
      expect(summary.totalRows).toBe(3);
      expect(summary.importedCount).toBe(3);
      expect(summary.duplicateCount).toBe(0);
      expect(summary.errorCount).toBe(0);
      expect(countRows(db, 'hydrographic_observations')).toBe(3);
      expect(countRows(db, 'ingestion_batches')).toBe(1);

      const persistedBatch = repo.getBatch(summary.batchId);
      expect(persistedBatch).not.toBeNull();
      expect(persistedBatch?.status).toBe('SUCCESS');
      expect(persistedBatch?.importedCount).toBe(3);
      expect(persistedBatch?.errors).toEqual([]);
      expect(db.inTransaction).toBe(false);
    });

    it('2. persists zero observations and FAILED batch when continueOnError is false and a row is invalid', async () => {
      const csv = [
        'timestamp,water_level,datum,unit',
        '2026-11-10T00:00:00Z,1.25,ZH,m',
        '2026-11-10T01:00:00Z,invalid-num,ZH,m',
        '2026-11-10T02:00:00Z,2.35,ZH,m',
      ].join('\n');

      const summary = await engine.ingestCsv(csv, {
        stationId: TEST_STATION.id,
        continueOnError: false,
      });

      expect(summary.status).toBe('FAILED');
      expect(summary.importedCount).toBe(0);
      expect(summary.duplicateCount).toBe(0);
      expect(summary.errorCount).toBe(1);
      expect(summary.errors[0].rowNumber).toBe(3);
      expect(summary.errors[0].field).toBe('waterLevel');
      expect(countRows(db, 'hydrographic_observations')).toBe(0);

      const batch = repo.getBatch(summary.batchId);
      expect(batch?.status).toBe('FAILED');
      expect(batch?.importedCount).toBe(0);
      expect(db.inTransaction).toBe(false);
    });

    it('3. rolls back both new observations and ingestion_batches row on UNIQUE violation (ignoreDuplicates: false)', async () => {
      const preExisting = makeValidObservation('obs-existing-1', '2026-11-10T01:00:00.000Z', 1.8);
      repo.saveObservationsBatch([preExisting]);
      expect(countRows(db, 'hydrographic_observations')).toBe(1);
      expect(countRows(db, 'ingestion_batches')).toBe(0);

      const csv = [
        'timestamp,water_level,datum,unit',
        '2026-11-10T00:00:00Z,1.25,ZH,m',
        '2026-11-10T01:00:00Z,1.80,ZH,m',
      ].join('\n');

      await expect(
        engine.ingestCsv(csv, {
          stationId: TEST_STATION.id,
          ignoreDuplicates: false,
        })
      ).rejects.toThrow(/UNIQUE constraint failed/);

      expect(countRows(db, 'hydrographic_observations')).toBe(1);
      expect(countRows(db, 'ingestion_batches')).toBe(0);
      expect(db.inTransaction).toBe(false);
    });

    it('4. rolls back partial observation writes and orphan batch on mid-ingestion SQLite error', async () => {
      db.exec(`
        CREATE TRIGGER fail_second_obs
        BEFORE INSERT ON hydrographic_observations
        WHEN (SELECT COUNT(*) FROM hydrographic_observations) >= 1
        BEGIN
          SELECT RAISE(ABORT, 'simulated mid-batch sqlite failure');
        END;
      `);

      const csv = [
        'timestamp,water_level,datum,unit',
        '2026-11-10T00:00:00Z,1.25,ZH,m',
        '2026-11-10T01:00:00Z,1.80,ZH,m',
        '2026-11-10T02:00:00Z,2.35,ZH,m',
      ].join('\n');

      await expect(
        engine.ingestCsv(csv, { stationId: TEST_STATION.id })
      ).rejects.toThrow(/simulated mid-batch sqlite failure/);

      expect(countRows(db, 'hydrographic_observations')).toBe(0);
      expect(countRows(db, 'ingestion_batches')).toBe(0);
      expect(db.inTransaction).toBe(false);
    });

    it('5. rolls back both observations and initial batch row if final batch update fails', async () => {
      db.exec(`
        CREATE TRIGGER fail_batch_finalize
        BEFORE UPDATE ON ingestion_batches
        WHEN NEW.status = 'SUCCESS'
        BEGIN
          SELECT RAISE(ABORT, 'simulated finalize batch failure');
        END;
      `);

      const csv = [
        'timestamp,water_level,datum,unit',
        '2026-11-10T00:00:00Z,1.25,ZH,m',
        '2026-11-10T01:00:00Z,1.80,ZH,m',
      ].join('\n');

      await expect(
        engine.ingestCsv(csv, { stationId: TEST_STATION.id })
      ).rejects.toThrow(/simulated finalize batch failure/);

      expect(countRows(db, 'hydrographic_observations')).toBe(0);
      expect(countRows(db, 'ingestion_batches')).toBe(0);
      expect(db.inTransaction).toBe(false);
    });

    it('6. preserves previously committed observations and batches when a subsequent ingestion fails', async () => {
      const initialCsv = [
        'timestamp,water_level,datum,unit',
        '2026-11-09T10:00:00Z,1.10,ZH,m',
        '2026-11-09T11:00:00Z,1.50,ZH,m',
      ].join('\n');
      const initialSummary = await engine.ingestCsv(initialCsv, { stationId: TEST_STATION.id });
      expect(initialSummary.status).toBe('SUCCESS');

      const conflictingCsv = [
        'timestamp,water_level,datum,unit',
        '2026-11-09T12:00:00Z,2.00,ZH,m',
        '2026-11-09T10:00:00Z,1.10,ZH,m',
      ].join('\n');

      await expect(
        engine.ingestCsv(conflictingCsv, {
          stationId: TEST_STATION.id,
          ignoreDuplicates: false,
        })
      ).rejects.toThrow(/UNIQUE constraint failed/);

      expect(countRows(db, 'hydrographic_observations')).toBe(2);
      expect(countRows(db, 'ingestion_batches')).toBe(1);
      expect(repo.getBatch(initialSummary.batchId)?.importedCount).toBe(2);
    });

    it('7. allows a clean valid ingestion immediately after a rollback', async () => {
      db.exec(`
        CREATE TRIGGER fail_once_trigger
        BEFORE INSERT ON hydrographic_observations
        BEGIN
          SELECT RAISE(ABORT, 'temporary abort');
        END;
      `);

      const csv = [
        'timestamp,water_level,datum,unit',
        '2026-11-10T03:00:00Z,1.40,ZH,m',
      ].join('\n');

      await expect(engine.ingestCsv(csv, { stationId: TEST_STATION.id })).rejects.toThrow(
        /temporary abort/
      );
      expect(countRows(db, 'hydrographic_observations')).toBe(0);

      db.exec('DROP TRIGGER fail_once_trigger;');

      const retrySummary = await engine.ingestCsv(csv, { stationId: TEST_STATION.id });
      expect(retrySummary.status).toBe('SUCCESS');
      expect(retrySummary.importedCount).toBe(1);
      expect(countRows(db, 'hydrographic_observations')).toBe(1);
      expect(countRows(db, 'ingestion_batches')).toBe(1);
    });

    it('8. leaves db.inTransaction false and connection open/usable after rollback', async () => {
      const obs = makeValidObservation('obs-dup-check', '2026-11-10T04:00:00.000Z', 1.6);
      repo.saveObservationsBatch([obs]);

      const csv = [
        'timestamp,water_level,datum,unit',
        '2026-11-10T04:00:00Z,1.60,ZH,m',
      ].join('\n');

      await expect(
        engine.ingestCsv(csv, { stationId: TEST_STATION.id, ignoreDuplicates: false })
      ).rejects.toThrow();

      expect(db.inTransaction).toBe(false);
      expect(db.open).toBe(true);
      expect(repo.getObservations({ stationId: TEST_STATION.id })).toHaveLength(1);
    });
  });

  describe('B. CSV Validation (scenarios 9–15)', () => {
    it('9. fails cleanly on empty or whitespace-only CSV', async () => {
      const empty = await engine.ingestCsv('   \n\r\n   ', { stationId: TEST_STATION.id });
      expect(empty.status).toBe('FAILED');
      expect(empty.importedCount).toBe(0);
      expect(empty.errorCount).toBe(1);
      expect(countRows(db, 'hydrographic_observations')).toBe(0);
    });

    it('10. fails cleanly on header-only CSV', async () => {
      const headerOnly = await engine.ingestCsv('timestamp,water_level,datum\n# comment only', {
        stationId: TEST_STATION.id,
      });
      expect(headerOnly.status).toBe('FAILED');
      expect(headerOnly.importedCount).toBe(0);
      expect(headerOnly.errorCount).toBe(1);
      expect(countRows(db, 'hydrographic_observations')).toBe(0);
    });

    it('11. fails cleanly when mandatory columns (timestamp or water_level) are missing', async () => {
      const missingTime = await engine.ingestCsv('water_level,datum\n1.5,ZH', {
        stationId: TEST_STATION.id,
      });
      expect(missingTime.status).toBe('FAILED');
      expect(missingTime.importedCount).toBe(0);
      expect(missingTime.errors[0].reason).toContain('timestamp');

      const missingVal = await engine.ingestCsv('timestamp,datum\n2026-11-10T00:00:00Z,ZH', {
        stationId: TEST_STATION.id,
      });
      expect(missingVal.status).toBe('FAILED');
      expect(missingVal.importedCount).toBe(0);
      expect(missingVal.errors[0].reason).toContain('waterLevel');
      expect(countRows(db, 'hydrographic_observations')).toBe(0);
    });

    it('12. rejects malformed numeric values (trailing junk, Infinity, NaN, empty)', async () => {
      const csv = [
        'timestamp,water_level,datum',
        '2026-11-10T00:00:00Z,2.5abc,ZH',
        '2026-11-10T01:00:00Z,Infinity,ZH',
        '2026-11-10T02:00:00Z,-Infinity,ZH',
        '2026-11-10T03:00:00Z,NaN,ZH',
        '2026-11-10T04:00:00Z,,ZH',
      ].join('\n');

      const summary = await engine.ingestCsv(csv, { stationId: TEST_STATION.id });
      expect(summary.status).toBe('FAILED');
      expect(summary.importedCount).toBe(0);
      expect(summary.errorCount).toBe(5);
      for (const err of summary.errors) {
        expect(err.field).toBe('waterLevel');
        expect(err.reason).toContain('[HydrographicValidation]');
      }
      expect(countRows(db, 'hydrographic_observations')).toBe(0);
    });

    it('13. rejects invalid formats and impossible ISO calendar dates', async () => {
      const csv = [
        'timestamp,water_level,datum',
        'invalid-date,1.5,ZH',
        '2026-02-30T00:00:00Z,1.5,ZH',
        '2026-02-29T00:00:00Z,1.5,ZH',
        '2026-04-31T12:00:00Z,1.5,ZH',
      ].join('\n');

      const summary = await engine.ingestCsv(csv, { stationId: TEST_STATION.id });
      expect(summary.status).toBe('FAILED');
      expect(summary.importedCount).toBe(0);
      expect(summary.errorCount).toBe(4);
      for (const err of summary.errors) {
        expect(err.field).toBe('timestamp');
      }
      expect(countRows(db, 'hydrographic_observations')).toBe(0);
    });

    it('14. rejects malformed CSV lines with unclosed double quotes', async () => {
      const csv = [
        'timestamp,water_level,datum',
        '"2026-11-10T00:00:00Z,1.5,ZH',
        '2026-11-10T01:00:00Z,1.6,ZH',
      ].join('\n');

      const summary = await engine.ingestCsv(csv, { stationId: TEST_STATION.id });
      expect(summary.status).toBe('PARTIAL');
      expect(summary.importedCount).toBe(1);
      expect(summary.errorCount).toBe(1);
      expect(summary.errors[0].field).toBe('row');
      expect(summary.errors[0].reason).toContain('unclosed double quote');

      const strictSummary = await engine.ingestCsv(
        [
          'timestamp,water_level,datum',
          '2026-11-10T02:00:00Z,1.7,ZH',
          '"2026-11-10T03:00:00Z,1.8,ZH',
        ].join('\n'),
        { stationId: TEST_STATION.id, continueOnError: false }
      );
      expect(strictSummary.status).toBe('FAILED');
      expect(strictSummary.importedCount).toBe(0);
      expect(countRows(db, 'hydrographic_observations')).toBe(1);
    });

    it('15. enforces idempotent duplicate handling when ignoreDuplicates is true and rolls back when false', async () => {
      const csv = [
        'timestamp,water_level,datum',
        '2026-11-10T00:00:00Z,1.2,ZH',
        '2026-11-10T00:00:00Z,1.2,ZH',
        '2026-11-10T01:00:00Z,1.5,ZH',
      ].join('\n');

      const first = await engine.ingestCsv(csv, {
        stationId: TEST_STATION.id,
        ignoreDuplicates: true,
      });
      expect(first.status).toBe('SUCCESS');
      expect(first.importedCount).toBe(2);
      expect(first.duplicateCount).toBe(1);

      const second = await engine.ingestCsv(csv, {
        stationId: TEST_STATION.id,
        ignoreDuplicates: true,
      });
      expect(second.status).toBe('SUCCESS');
      expect(second.importedCount).toBe(0);
      expect(second.duplicateCount).toBe(3);
      expect(countRows(db, 'hydrographic_observations')).toBe(2);

      await expect(
        engine.ingestCsv(
          [
            'timestamp,water_level,datum',
            '2026-11-10T02:00:00Z,1.9,ZH',
            '2026-11-10T01:00:00Z,1.5,ZH',
          ].join('\n'),
          { stationId: TEST_STATION.id, ignoreDuplicates: false }
        )
      ).rejects.toThrow(/UNIQUE constraint failed/);
      expect(countRows(db, 'hydrographic_observations')).toBe(2);
    });
  });

  describe('C. Persisted JSON Validation (scenarios 16–24)', () => {
    it('16. returns exact domain objects for valid persisted JSON in HydrographicRepository and EncyclopediaService', () => {
      const obs = makeValidObservation('obs-valid-json', '2026-11-10T00:00:00.000Z', 1.5);
      repo.saveObservationsBatch([obs]);

      const batch: IngestionSummary = {
        batchId: 'batch-valid-json',
        stationId: TEST_STATION.id,
        totalRows: 1,
        importedCount: 1,
        duplicateCount: 0,
        errorCount: 1,
        status: 'PARTIAL',
        startedAt: '2026-11-10T00:00:00.000Z',
        completedAt: '2026-11-10T00:00:01.000Z',
        errors: [
          {
            rowNumber: 2,
            rawRow: { timestamp: 'bad' },
            reason: 'invalid timestamp',
            field: 'timestamp',
          },
        ],
      };
      repo.recordBatch(batch);

      const run = makeValidValidationRun('run-valid-json');
      repo.saveValidationRun(run);

      expect(repo.getStation(TEST_STATION.id)?.metadata).toEqual(TEST_STATION.metadata);
      expect(repo.getObservations({ stationId: TEST_STATION.id })[0].provenance).toEqual(
        obs.provenance
      );
      expect(repo.getBatch(batch.batchId)?.errors).toEqual(batch.errors);
      expect(repo.getValidationRun(run.id)).toEqual(run);

      // Explicitly stored empty JSON array "[]" is valid for encyclopedia tables
      db.prepare(`
        INSERT INTO fish_species (
          id, common_name, scientific_name, category, preferred_bait,
          optimal_tide, optimal_water_temp_min, optimal_water_temp_max,
          optimal_wind_max_kmh, description
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('sp-empty-bait', 'Test Fish', 'Piscis testus', 'Coastal', '[]', 'Rising', 14, 22, 20, 'desc');

      const species = EncyclopediaService.getSpeciesById('sp-empty-bait');
      expect(species?.preferredBait).toEqual([]);

      db.prepare(`
        INSERT INTO fishing_knots (id, name, purpose, difficulty, strength_percentage, instructions)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('knot-empty-steps', 'Test Knot', 'Testing', 'Easy', 80, '[]');

      const knot = EncyclopediaService.getKnotById('knot-empty-steps');
      expect(knot?.instructions).toEqual([]);
    });

    it('17. throws PersistedDataCorruptionError on invalid JSON syntax without leaking raw payload', () => {
      const sentinel = 'SENTINEL_RAW_PAYLOAD_SECRET_99182';
      db.prepare('UPDATE hydrographic_stations SET metadata = ? WHERE id = ?').run(
        sentinel,
        TEST_STATION.id
      );

      let caught: unknown;
      try {
        repo.getStation(TEST_STATION.id);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(PersistedDataCorruptionError);
      const err = caught as PersistedDataCorruptionError;
      expect(err.status).toBe(500);
      expect(err.entity).toBe('hydrographic_stations');
      expect(err.field).toBe('metadata');
      expect(err.recordId).toBe(TEST_STATION.id);
      expect(err.message).not.toContain(sentinel);
    });

    it('18. throws PersistedDataCorruptionError on valid JSON with wrong root type', () => {
      db.prepare('UPDATE hydrographic_stations SET metadata = ? WHERE id = ?').run(
        '[]',
        TEST_STATION.id
      );
      expect(() => repo.getStation(TEST_STATION.id)).toThrow(PersistedDataCorruptionError);

      db.prepare('UPDATE hydrographic_stations SET metadata = ? WHERE id = ?').run(
        '123',
        TEST_STATION.id
      );
      expect(() => repo.getAllStations()).toThrow(PersistedDataCorruptionError);

      db.prepare('UPDATE hydrographic_stations SET metadata = ? WHERE id = ?').run(
        'null',
        TEST_STATION.id
      );
      expect(() => repo.getStation(TEST_STATION.id)).toThrow(PersistedDataCorruptionError);

      db.prepare('UPDATE fish_species SET preferred_bait = ? WHERE id = (SELECT id FROM fish_species LIMIT 1)').run(
        '{}'
      );
      expect(() => EncyclopediaService.getAllSpecies()).toThrow(PersistedDataCorruptionError);
    });

    it('19. throws PersistedDataCorruptionError when required fields are missing', () => {
      const obs = makeValidObservation('obs-missing-field', '2026-11-10T00:00:00.000Z', 1.2);
      repo.saveObservationsBatch([obs]);
      const brokenProv = { ...makeValidProvenance() } as Record<string, unknown>;
      delete brokenProv.provider;
      db.prepare('UPDATE hydrographic_observations SET provenance = ? WHERE id = ?').run(
        JSON.stringify(brokenProv),
        obs.id
      );
      expect(() => repo.getObservations({ stationId: TEST_STATION.id })).toThrow(
        PersistedDataCorruptionError
      );

      const run = makeValidValidationRun('run-missing-datum');
      repo.saveValidationRun(run);
      const brokenMeta = { ...run.metadata } as Record<string, unknown>;
      delete brokenMeta.verticalDatum;
      db.prepare('UPDATE tide_validation_runs SET metadata = ? WHERE id = ?').run(
        JSON.stringify(brokenMeta),
        run.id
      );
      expect(() => repo.getValidationRun(run.id)).toThrow(PersistedDataCorruptionError);
    });

    it('20. throws PersistedDataCorruptionError on incompatible types in required fields', () => {
      const obs = makeValidObservation('obs-bad-types', '2026-11-10T00:00:00.000Z', 1.2);
      repo.saveObservationsBatch([obs]);
      db.prepare('UPDATE hydrographic_observations SET provenance = ? WHERE id = ?').run(
        JSON.stringify({ ...makeValidProvenance(), confidenceScore: 'high' }),
        obs.id
      );
      expect(() => repo.getObservations({ stationId: TEST_STATION.id })).toThrow(
        PersistedDataCorruptionError
      );

      db.prepare('UPDATE hydrographic_observations SET provenance = ? WHERE id = ?').run(
        JSON.stringify({ ...makeValidProvenance(), isSimulatedFallback: 'false' }),
        obs.id
      );
      expect(() => repo.getObservations({ stationId: TEST_STATION.id })).toThrow(
        PersistedDataCorruptionError
      );

      const run = makeValidValidationRun('run-bad-stats-type');
      repo.saveValidationRun(run);
      db.prepare('UPDATE tide_validation_runs SET statistics = ? WHERE id = ?').run(
        JSON.stringify({ ...run.statistics, biasMeters: '0.1' }),
        run.id
      );
      expect(() => repo.getValidationRun(run.id)).toThrow(PersistedDataCorruptionError);
      expect(() => repo.getValidationRuns(TEST_STATION.id)).toThrow(PersistedDataCorruptionError);
    });

    it('21. throws PersistedDataCorruptionError when persisted arrays contain invalid elements', () => {
      db.prepare('UPDATE fish_species SET preferred_bait = ? WHERE id = (SELECT id FROM fish_species LIMIT 1)').run(
        JSON.stringify(['sardine', 42])
      );
      expect(() => EncyclopediaService.getAllSpecies()).toThrow(PersistedDataCorruptionError);

      db.prepare('UPDATE fishing_knots SET instructions = ? WHERE id = (SELECT id FROM fishing_knots LIMIT 1)').run(
        JSON.stringify([null])
      );
      expect(() => EncyclopediaService.getAllKnots()).toThrow(PersistedDataCorruptionError);

      const batch: IngestionSummary = {
        batchId: 'batch-bad-err-item',
        stationId: TEST_STATION.id,
        totalRows: 1,
        importedCount: 0,
        duplicateCount: 0,
        errorCount: 1,
        status: 'FAILED',
        startedAt: '2026-11-10T00:00:00.000Z',
        completedAt: '2026-11-10T00:00:01.000Z',
        errors: [],
      };
      repo.recordBatch(batch);
      db.prepare('UPDATE ingestion_batches SET errors = ? WHERE id = ?').run(
        JSON.stringify([{ rowNumber: 1 }]),
        batch.batchId
      );
      expect(() => repo.getBatch(batch.batchId)).toThrow(PersistedDataCorruptionError);

      const run = makeValidValidationRun('run-bad-peak-item');
      repo.saveValidationRun(run);
      db.prepare('UPDATE tide_validation_runs SET peak_metrics = ? WHERE id = ?').run(
        JSON.stringify({
          ...run.peakMetrics,
          matchedPeaks: [{ type: 'InvalidType' }],
        }),
        run.id
      );
      expect(() => repo.getValidationRun(run.id)).toThrow(PersistedDataCorruptionError);
    });

    it('22. distinguishes absent NULL nullable values from empty/whitespace strings', () => {
      db.prepare('UPDATE hydrographic_stations SET metadata = NULL WHERE id = ?').run(
        TEST_STATION.id
      );
      expect(repo.getStation(TEST_STATION.id)?.metadata).toBeUndefined();

      db.prepare('UPDATE hydrographic_stations SET metadata = ? WHERE id = ?').run(
        '   ',
        TEST_STATION.id
      );
      expect(() => repo.getStation(TEST_STATION.id)).toThrow(PersistedDataCorruptionError);

      const batch: IngestionSummary = {
        batchId: 'batch-null-vs-empty',
        stationId: TEST_STATION.id,
        totalRows: 1,
        importedCount: 1,
        duplicateCount: 0,
        errorCount: 0,
        status: 'SUCCESS',
        startedAt: '2026-11-10T00:00:00.000Z',
        completedAt: '2026-11-10T00:00:01.000Z',
        errors: [],
      };
      repo.recordBatch(batch);
      expect(repo.getBatch(batch.batchId)?.errors).toEqual([]);

      db.prepare('UPDATE ingestion_batches SET errors = ? WHERE id = ?').run('', batch.batchId);
      expect(() => repo.getBatch(batch.batchId)).toThrow(PersistedDataCorruptionError);

      const run = makeValidValidationRun('run-null-vs-empty');
      repo.saveValidationRun(run);
      db.prepare(
        'UPDATE tide_validation_runs SET statistics = NULL, peak_metrics = NULL, exclusion_reasons = NULL WHERE id = ?'
      ).run(run.id);
      const nullableRun = repo.getValidationRun(run.id);
      expect(nullableRun?.statistics).toBeNull();
      expect(nullableRun?.peakMetrics).toBeNull();
      expect(nullableRun?.exclusionReasons).toEqual({});

      db.prepare('UPDATE tide_validation_runs SET statistics = ? WHERE id = ?').run('', run.id);
      expect(() => repo.getValidationRun(run.id)).toThrow(PersistedDataCorruptionError);

      db.prepare('UPDATE fish_species SET preferred_bait = ? WHERE id = (SELECT id FROM fish_species LIMIT 1)').run(
        ''
      );
      expect(() => EncyclopediaService.getAllSpecies()).toThrow(PersistedDataCorruptionError);
    });

    it('23. never raises uncaught SyntaxError on corrupted JSON across repository and encyclopedia', () => {
      const obs = makeValidObservation('obs-syntax-err', '2026-11-10T00:00:00.000Z', 1.2);
      repo.saveObservationsBatch([obs]);
      db.prepare('UPDATE hydrographic_observations SET provenance = ? WHERE id = ?').run(
        '{bad json',
        obs.id
      );

      let caughtObs: unknown;
      try {
        repo.getObservations({ stationId: TEST_STATION.id });
      } catch (err) {
        caughtObs = err;
      }
      expect(caughtObs).toBeInstanceOf(PersistedDataCorruptionError);
      expect(caughtObs).not.toBeInstanceOf(SyntaxError);

      db.prepare('UPDATE fishing_knots SET instructions = ? WHERE id = (SELECT id FROM fishing_knots LIMIT 1)').run(
        '{bad json'
      );
      let caughtKnot: unknown;
      try {
        EncyclopediaService.getAllKnots();
      } catch (err) {
        caughtKnot = err;
      }
      expect(caughtKnot).toBeInstanceOf(PersistedDataCorruptionError);
      expect(caughtKnot).not.toBeInstanceOf(SyntaxError);
    });

    it('24. never substitutes simulated data for corrupted empirical provenance and preserves isCalibrationEnabled = false', () => {
      const obs = makeValidObservation('obs-empirical-corrupt', '2026-11-10T00:00:00.000Z', 1.7);
      repo.saveObservationsBatch([obs]);

      const validReport = repo.getStationQualityReport(TEST_STATION.id);
      expect(validReport.calibrationReadiness.isCalibrationEnabled).toBe(false);

      const run = makeValidValidationRun('run-cal-lock');
      repo.saveValidationRun(run);
      db.prepare('UPDATE tide_validation_runs SET is_calibration_enabled = 1 WHERE id = ?').run(
        run.id
      );
      expect(repo.getValidationRun(run.id)?.isCalibrationEnabled).toBe(false);
      expect(repo.getValidationRuns(TEST_STATION.id)[0].isCalibrationEnabled).toBe(false);

      db.prepare('UPDATE hydrographic_observations SET provenance = ? WHERE id = ?').run(
        '{corrupted-provenance',
        obs.id
      );
      expect(() => repo.getObservations({ stationId: TEST_STATION.id })).toThrow(
        PersistedDataCorruptionError
      );
    });
  });
});
