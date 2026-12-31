import { afterEach, describe, expect, it } from 'vitest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import request from 'supertest';
import { createApp } from '../src/app';
import {
  CURRENT_SCHEMA_VERSION,
  DatabaseMigrationError,
  SCHEMA_MIGRATIONS,
  closeDatabase,
  getSchemaVersion,
  rollbackDatabaseMigrations,
  runDatabaseMigrations,
  setDatabaseForTesting,
} from '../src/data/database';
import { HydrographicRepository } from '../src/data/hydrographicRepository';
import { ValidationJobRepository } from '../src/data/validationJobRepository';
import { EmpiricalValidationEngine } from '../src/services/hydrographic/empiricalValidationService';
import { HydrographicValidationJobWorker } from '../src/services/hydrographic/validationJobWorker';
import { MoroccanHarmonicTideProvider } from '../src/services/marine/tides/harmonicTideProvider';
import { MOROCCAN_TIDE_STATIONS } from '../src/services/marine/tides/moroccanTideStations';
import { DatumVerificationBenchmarkProof } from '../src/domain/tideValidationModels';
import { StationPhysicalVerificationProof } from '../src/domain/hydrographicModels';
import { AuthService } from '../src/services/authService';
import { MarineService } from '../src/services/marineService';

const VALID_BENCHMARK_PROOF: DatumVerificationBenchmarkProof = {
  benchmarkCertificateId: 'SHOM-ANP-BM-2026-001',
  surveyReference: 'Levelling Benchmark Casa-Môle-A',
  verificationAuthority: 'ANP / DHOC Morocco',
  verificationDateUtc: '2026-06-15T10:00:00.000Z',
  verificationDocumentReference: 'CERT-ANP-ZH-2026-44',
};

const VALID_PHYSICAL_INSPECTION_PROOF: StationPhysicalVerificationProof = {
  inspectionId: 'INSP-2026-AGD-01',
  verificationAuthority: 'ANP Coastal Engineering',
  verificationDateUtc: '2026-07-01T08:30:00.000Z',
  verificationDocumentReference: 'SITE-REPORT-AGD-2026',
};

const VALID_OPERATIONAL_TELEMETRY_PROOF: StationPhysicalVerificationProof = {
  inspectionId: 'INSP-2026-AGD-02',
  verificationAuthority: 'ANP Coastal Engineering',
  verificationDateUtc: '2026-07-10T12:00:00.000Z',
  verificationDocumentReference: 'OPS-COMMISSION-AGD-2026',
  sensorSerialOrModel: 'OTT-RLS-Radar-SN88412',
  telemetryEndpointOrProtocol: 'MQTT-TLS-ANP-AGD-01',
};

function getSqliteErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

describe('Hydrographic Station Provenance, Verification & Migration Integrity (SF-HYDRO-INTEGRITY-01)', () => {
  const openDbs: DatabaseType[] = [];

  afterEach(() => {
    closeDatabase();
    MarineService.clearCache();
    while (openDbs.length > 0) {
      const db = openDbs.pop()!;
      if (db.open) {
        db.close();
      }
    }
  });

  it('1. seeds Moroccan reference stations on empty DB as unverified theoretical references while preserving numeric tide constants', () => {
    const db = new Database(':memory:');
    openDbs.push(db);
    setDatabaseForTesting(db);

    const repo = new HydrographicRepository(db);
    const stations = repo.getAllStations();
    expect(stations).toHaveLength(5);

    for (const expectedRef of MOROCCAN_TIDE_STATIONS) {
      const station = repo.getStation(expectedRef.id);
      expect(station).not.toBeNull();
      expect(station?.status).toBe('INACTIVE');
      expect(station?.provenanceType).toBe('THEORETICAL_REFERENCE');
      expect(station?.sensorType).toBeUndefined();
      expect(station?.referenceOffsetMeters).toBeUndefined();
      expect(station?.verticalDatum).toBe('ZH');
      expect(station?.verification).toEqual({
        provenanceType: 'THEORETICAL_REFERENCE',
        physicalExistenceStatus: 'UNVERIFIED',
        operationalStatus: 'UNVERIFIED',
        datumVerificationStatus: 'CONFIGURED',
        isReferenceOffsetVerified: false,
        isSensorVerified: false,
        isEmpiricallyValidated: false,
      });

      // Historical numeric constants remain strictly intact
      expect(station?.metadata).toEqual({
        meanLevelMeters: expectedRef.meanLevelMeters,
        springRangeMeters: expectedRef.springRangeMeters,
        neapRangeMeters: expectedRef.neapRangeMeters,
        lunitidalIntervalHours: expectedRef.lunitidalIntervalHours,
      });
    }
  });

  it('2. migrates populated legacy V2 database non-destructively, reconciling fabricated defaults while preserving all persisted data', () => {
    const db = new Database(':memory:');
    openDbs.push(db);

    // Build a V2 database manually before applying V3
    const v1ToV2 = SCHEMA_MIGRATIONS.filter((m) => m.version <= 2);
    const v2Summary = runDatabaseMigrations(db, v1ToV2);
    expect(v2Summary.currentVersion).toBe(2);

    // Populate legacy V2 seeded stations with old fabricated defaults
    const insertLegacyStation = db.prepare(`
      INSERT INTO hydrographic_stations (
        id, name, region, latitude, longitude, vertical_datum,
        reference_offset_meters, sensor_type, status, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const st of MOROCCAN_TIDE_STATIONS) {
      insertLegacyStation.run(
        st.id,
        st.name,
        st.region,
        st.latitude,
        st.longitude,
        'ZH',
        0.0,
        'Tide Gauge Sensor / Radar Telemetry',
        'ACTIVE',
        JSON.stringify({
          meanLevelMeters: st.meanLevelMeters,
          springRangeMeters: st.springRangeMeters,
          neapRangeMeters: st.neapRangeMeters,
          lunitidalIntervalHours: st.lunitidalIntervalHours,
        })
      );
    }

    // Add a custom station with non-zero offset + benchmark proof, plus observation, batch & validation run
    insertLegacyStation.run(
      'custom-verified-datum',
      'Custom Survey Station',
      'Atlantic North',
      34.03,
      -6.83,
      'ZH',
      0.42,
      'Acoustic Gauge',
      'ACTIVE',
      JSON.stringify({ datumBenchmarkProof: VALID_BENCHMARK_PROOF })
    );

    db.prepare(`
      INSERT INTO ingestion_batches (id, filename, station_id, total_rows, imported_count, duplicate_count, error_count, status, started_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-batch-1',
      'legacy.csv',
      'casablanca-port',
      1,
      1,
      0,
      0,
      'SUCCESS',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:01:00.000Z'
    );

    db.prepare(`
      INSERT INTO hydrographic_observations (
        id, station_id, timestamp_utc, water_level_meters, vertical_datum,
        raw_value, raw_unit, quality_tier, data_status, provenance, import_batch_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-obs-1',
      'casablanca-port',
      '2026-01-01T00:00:00.000Z',
      2.15,
      'ZH',
      2.15,
      'm',
      'observed',
      'observation',
      JSON.stringify({
        provider: 'ANP Archive',
        retrievedAt: '2026-01-01T00:05:00.000Z',
        quality: 'observed',
        status: 'observation',
        coordinates: { latitude: 33.6, longitude: -7.6 },
        units: { waterLevel: 'm', rawUnit: 'm' },
        isSimulatedFallback: false,
        confidenceScore: 1.0,
      }),
      'legacy-batch-1'
    );

    db.prepare(`
      INSERT INTO tide_validation_runs (
        id, station_id, station_name, period_start_utc, period_end_utc,
        executed_at_utc, status, suitability, excluded_count, is_calibration_enabled, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-val-1',
      'casablanca-port',
      'Casablanca Port / Central Atlantic',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T01:00:00.000Z',
      '2026-01-01T02:00:00.000Z',
      'NOT_VERIFIED',
      JSON.stringify({
        classification: 'UNSUITABLE',
        observationCount: 1,
        timeSpanDays: 0,
        expectedHourlySlots: 2,
        coveredHourlySlots: 1,
        missingHourlySlots: 1,
        dataCompletenessPercentage: 50,
        coverageCheck: false,
        datumCheck: true,
        datumVerificationStatus: 'CONFIGURED',
        provenanceCheck: true,
        reasons: ['Insufficient observations'],
      }),
      0,
      0,
      JSON.stringify({
        engineVersion: '2.4.5',
        predictionProviderId: 'moroccan-harmonic-engine',
        verticalDatum: 'ZH',
        datumVerificationStatus: 'CONFIGURED',
        predictionResolutionMinutes: 10,
        notes: 'Historical run',
      })
    );

    // Upgrade to V3
    const upgradeSummary = runDatabaseMigrations(db);
    expect(upgradeSummary.previousVersion).toBe(2);
    expect(upgradeSummary.currentVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(upgradeSummary.appliedVersions).toEqual([3, 4, 5, 6, 7, 8, 9]);

    const repo = new HydrographicRepository(db);

    // Legacy fabricated claims on seeded stations are cleaned non-destructively
    const casa = repo.getStation('casablanca-port');
    expect(casa?.status).toBe('INACTIVE');
    expect(casa?.provenanceType).toBe('THEORETICAL_REFERENCE');
    expect(casa?.sensorType).toBeUndefined();
    expect(casa?.referenceOffsetMeters).toBeUndefined();
    expect(casa?.verification?.isSensorVerified).toBe(false);
    expect(casa?.verification?.isReferenceOffsetVerified).toBe(false);
    expect(casa?.verification?.datumVerificationStatus).toBe('CONFIGURED');

    // Custom station keeps its user data + valid datum benchmark proof
    const custom = repo.getStation('custom-verified-datum');
    expect(custom?.provenanceType).toBe('UNVERIFIED_PHYSICAL');
    expect(custom?.status).toBe('INACTIVE'); // no physical inspection proof yet
    expect(custom?.sensorType).toBe('Acoustic Gauge');
    expect(custom?.referenceOffsetMeters).toBe(0.42);
    expect(custom?.verification?.datumVerificationStatus).toBe('INDEPENDENTLY_VERIFIED');
    expect(custom?.verification?.isReferenceOffsetVerified).toBe(true);
    expect(custom?.verification?.isSensorVerified).toBe(false);

    // Observations, batches, and validation runs are 100% preserved
    expect(repo.getObservations({ stationId: 'casablanca-port' })).toHaveLength(1);
    expect(repo.getBatch('legacy-batch-1')?.importedCount).toBe(1);
    expect(repo.getValidationRun('legacy-val-1')?.status).toBe('NOT_VERIFIED');
  });

  it('3. marks V3 rollback as SCHEMA_ONLY, preserves rows without restoring unverified legacy claims, rejects V2 rollback, and re-upgrades cleanly', () => {
    const db = new Database(':memory:');
    openDbs.push(db);

    // Build populated V2 database containing legacy unverified claims
    const v1ToV2 = SCHEMA_MIGRATIONS.filter((m) => m.version <= 2);
    expect(runDatabaseMigrations(db, v1ToV2).currentVersion).toBe(2);

    const insertV2 = db.prepare(`
      INSERT INTO hydrographic_stations (
        id, name, region, latitude, longitude, vertical_datum,
        reference_offset_meters, sensor_type, status, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const st of MOROCCAN_TIDE_STATIONS) {
      insertV2.run(
        st.id,
        st.name,
        st.region,
        st.latitude,
        st.longitude,
        'ZH',
        0.0,
        'Tide Gauge Sensor / Radar Telemetry',
        'ACTIVE',
        JSON.stringify({
          meanLevelMeters: st.meanLevelMeters,
          springRangeMeters: st.springRangeMeters,
          neapRangeMeters: st.neapRangeMeters,
          lunitidalIntervalHours: st.lunitidalIntervalHours,
        })
      );
    }

    insertV2.run(
      'custom-v2-station',
      'Custom V2 Station',
      'Atlantic North',
      34.03,
      -6.83,
      'ZH',
      0.42,
      'Acoustic Gauge',
      'ACTIVE',
      JSON.stringify({ datumBenchmarkProof: VALID_BENCHMARK_PROOF })
    );

    db.prepare(`
      INSERT INTO ingestion_batches (id, station_id, total_rows, imported_count, duplicate_count, error_count, status, started_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'batch-reversible',
      'tanger-med',
      1,
      1,
      0,
      0,
      'SUCCESS',
      '2026-02-01T00:00:00.000Z',
      '2026-02-01T00:01:00.000Z'
    );

    db.prepare(`
      INSERT INTO hydrographic_observations (
        id, station_id, timestamp_utc, water_level_meters, vertical_datum,
        raw_value, raw_unit, quality_tier, data_status, provenance, import_batch_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'obs-reversible',
      'tanger-med',
      '2026-02-01T00:00:00.000Z',
      1.35,
      'ZH',
      1.35,
      'm',
      'observed',
      'observation',
      JSON.stringify({
        provider: 'Archive Test',
        retrievedAt: '2026-02-01T00:05:00.000Z',
        quality: 'observed',
        status: 'observation',
        coordinates: { latitude: 35.89, longitude: -5.5 },
        units: { waterLevel: 'm', rawUnit: 'm' },
        isSimulatedFallback: false,
        confidenceScore: 1.0,
      }),
      'batch-reversible'
    );

    db.prepare(`
      INSERT INTO tide_validation_runs (
        id, station_id, station_name, period_start_utc, period_end_utc,
        executed_at_utc, status, suitability, excluded_count, is_calibration_enabled, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'val-reversible',
      'tanger-med',
      'Tanger Med / Strait of Gibraltar',
      '2026-02-01T00:00:00.000Z',
      '2026-02-01T01:00:00.000Z',
      '2026-02-01T02:00:00.000Z',
      'NOT_VERIFIED',
      JSON.stringify({
        classification: 'UNSUITABLE',
        observationCount: 1,
        timeSpanDays: 0,
        expectedHourlySlots: 2,
        coveredHourlySlots: 1,
        missingHourlySlots: 1,
        dataCompletenessPercentage: 50,
        coverageCheck: false,
        datumCheck: true,
        datumVerificationStatus: 'CONFIGURED',
        provenanceCheck: true,
        reasons: ['Insufficient observations'],
      }),
      0,
      0,
      JSON.stringify({
        engineVersion: '2.4.5',
        predictionProviderId: 'moroccan-harmonic-engine',
        verticalDatum: 'ZH',
        datumVerificationStatus: 'CONFIGURED',
        predictionResolutionMinutes: 10,
        notes: 'Historical run',
      })
    );

    // Upgrade V2 -> V8 to verify reversible V3-V8 rollback chain (V9 is forward-only)
    const v8Migrations = SCHEMA_MIGRATIONS.slice(0, 8);
    expect(runDatabaseMigrations(db, v8Migrations).appliedVersions).toEqual([3, 4, 5, 6, 7, 8]);

    // Rollback V8 -> V2 (explicitly schema-only)
    const rollbackSummary = rollbackDatabaseMigrations(db, 2, v8Migrations);
    expect(rollbackSummary.previousVersion).toBe(8);
    expect(rollbackSummary.currentVersion).toBe(2);
    expect(rollbackSummary.revertedVersions).toEqual([8, 7, 6, 5, 4, 3]);
    expect(rollbackSummary.restoresData).toBe(false);
    expect(rollbackSummary.rollbackMode).toBe('SCHEMA_ONLY');
    expect(rollbackSummary.warnings.length).toBe(4);
    expect(rollbackSummary.warnings[0]).toMatch(/SCHEMA_ONLY/i);
    expect(rollbackSummary.warnings[0]).toMatch(/NOT restored/i);
    expect(getSchemaVersion(db)).toBe(2);

    // V3 columns are dropped
    const colsV2 = db
      .prepare('PRAGMA table_info("hydrographic_stations")')
      .all() as Array<{ name: string }>;
    const colNamesV2 = colsV2.map((c) => c.name);
    for (const droppedCol of [
      'provenance_type',
      'physical_existence_status',
      'operational_verification_status',
      'datum_verification_status',
      'is_reference_offset_verified',
      'is_sensor_verified',
      'physical_verification_proof',
      'datum_benchmark_proof',
    ]) {
      expect(colNamesV2).not.toContain(droppedCol);
    }

    // V2 triggers are restored (no provenance_type checks in trigger SQL)
    const triggerSqlRows = db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'hydrographic_stations'"
      )
      .all() as Array<{ name: string; sql: string }>;
    expect(triggerSqlRows.length).toBe(2);
    for (const trg of triggerSqlRows) {
      expect(trg.sql).not.toContain('provenance_type');
    }

    // All rows are preserved
    expect((db.prepare('SELECT COUNT(*) as c FROM hydrographic_stations').get() as { c: number }).c).toBe(6);
    expect((db.prepare('SELECT COUNT(*) as c FROM hydrographic_observations').get() as { c: number }).c).toBe(1);
    expect((db.prepare('SELECT COUNT(*) as c FROM ingestion_batches').get() as { c: number }).c).toBe(1);
    expect((db.prepare('SELECT COUNT(*) as c FROM tide_validation_runs').get() as { c: number }).c).toBe(1);

    // Legacy unverified claims are intentionally NOT restored on seeded reference stations
    const casaAfterRollback = db
      .prepare('SELECT status, sensor_type, reference_offset_meters FROM hydrographic_stations WHERE id = ?')
      .get('casablanca-port') as {
      status: string;
      sensor_type: string | null;
      reference_offset_meters: number | null;
    };
    expect(casaAfterRollback).toEqual({
      status: 'INACTIVE',
      sensor_type: null,
      reference_offset_meters: null,
    });

    // Custom station data and benchmark proof metadata are preserved (status stays INACTIVE after V3 reconciliation)
    const customAfterRollback = db
      .prepare('SELECT status, sensor_type, reference_offset_meters, metadata FROM hydrographic_stations WHERE id = ?')
      .get('custom-v2-station') as {
      status: string;
      sensor_type: string | null;
      reference_offset_meters: number | null;
      metadata: string;
    };
    expect(customAfterRollback.status).toBe('INACTIVE');
    expect(customAfterRollback.sensor_type).toBe('Acoustic Gauge');
    expect(customAfterRollback.reference_offset_meters).toBe(0.42);
    expect(JSON.parse(customAfterRollback.metadata).datumBenchmarkProof).toEqual(VALID_BENCHMARK_PROOF);

    // Rolling back past V2 (rollbackMode: 'NONE') is explicitly rejected
    expect(() => rollbackDatabaseMigrations(db, 1)).toThrow(DatabaseMigrationError);

    // Clean re-upgrade V2 -> CURRENT_SCHEMA_VERSION (9) preserves everything and re-enables V3+ fields
    const reUpgradeSummary = runDatabaseMigrations(db);
    expect(reUpgradeSummary.previousVersion).toBe(2);
    expect(reUpgradeSummary.currentVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(reUpgradeSummary.appliedVersions).toEqual([3, 4, 5, 6, 7, 8, 9]);

    const repoAfter = new HydrographicRepository(db);
    expect(repoAfter.getStation('tanger-med')?.provenanceType).toBe('THEORETICAL_REFERENCE');
    expect(repoAfter.getStation('custom-v2-station')?.verification?.datumVerificationStatus).toBe(
      'INDEPENDENTLY_VERIFIED'
    );
    expect(repoAfter.getBatch('batch-reversible')?.importedCount).toBe(1);
    expect(repoAfter.getObservations({ stationId: 'tanger-med' })).toHaveLength(1);
    expect(repoAfter.getValidationRun('val-reversible')?.status).toBe('NOT_VERIFIED');
  });

  it('4. clearly distinguishes theoretical reference, unverified physical, verified physical existence, and operational physical stations', () => {
    const db = new Database(':memory:');
    openDbs.push(db);
    setDatabaseForTesting(db);
    const repo = new HydrographicRepository(db);

    // (a) Theoretical reference (seeded)
    const theoretical = repo.getStation('dakhla-bay');
    expect(theoretical?.provenanceType).toBe('THEORETICAL_REFERENCE');
    expect(theoretical?.status).toBe('INACTIVE');

    // (b) Unverified physical station
    repo.saveStation({
      id: 'phys-unverified',
      name: 'Safi Unverified Site',
      region: 'Atlantic Central',
      latitude: 32.3,
      longitude: -9.24,
      verticalDatum: 'ZH',
      status: 'INACTIVE',
      provenanceType: 'UNVERIFIED_PHYSICAL',
    });
    const unverified = repo.getStation('phys-unverified');
    expect(unverified?.provenanceType).toBe('UNVERIFIED_PHYSICAL');
    expect(unverified?.status).toBe('INACTIVE');
    expect(unverified?.verification?.physicalExistenceStatus).toBe('UNVERIFIED');
    expect(unverified?.verification?.operationalStatus).toBe('UNVERIFIED');

    // (c) Verified physical existence (without operational telemetry)
    repo.saveStation({
      id: 'phys-verified-existence',
      name: 'Mohammedia Surveyed Wharf',
      region: 'Atlantic Central',
      latitude: 33.71,
      longitude: -7.38,
      verticalDatum: 'ZH',
      status: 'ACTIVE', // Should not become ACTIVE without operational telemetry proof
      provenanceType: 'VERIFIED_PHYSICAL',
      verification: {
        provenanceType: 'VERIFIED_PHYSICAL',
        physicalExistenceStatus: 'INDEPENDENTLY_VERIFIED',
        operationalStatus: 'UNVERIFIED',
        datumVerificationStatus: 'CONFIGURED',
        physicalProof: VALID_PHYSICAL_INSPECTION_PROOF,
        isReferenceOffsetVerified: false,
        isSensorVerified: false,
        isEmpiricallyValidated: false,
      },
    });
    const verifiedExistence = repo.getStation('phys-verified-existence');
    expect(verifiedExistence?.provenanceType).toBe('VERIFIED_PHYSICAL');
    expect(verifiedExistence?.status).toBe('INACTIVE');
    expect(verifiedExistence?.verification?.physicalExistenceStatus).toBe('INDEPENDENTLY_VERIFIED');
    expect(verifiedExistence?.verification?.operationalStatus).toBe('UNVERIFIED');
    expect(verifiedExistence?.verification?.isSensorVerified).toBe(false);

    // (d) Verified operational physical station
    repo.saveStation({
      id: 'phys-operational',
      name: 'Agadir Operational Gauge',
      region: 'Atlantic South',
      latitude: 30.42,
      longitude: -9.63,
      verticalDatum: 'ZH',
      referenceOffsetMeters: 0.15,
      sensorType: 'OTT RLS Radar Gauge',
      status: 'ACTIVE',
      provenanceType: 'OPERATIONAL_PHYSICAL',
      verification: {
        provenanceType: 'OPERATIONAL_PHYSICAL',
        physicalExistenceStatus: 'INDEPENDENTLY_VERIFIED',
        operationalStatus: 'INDEPENDENTLY_VERIFIED',
        datumVerificationStatus: 'INDEPENDENTLY_VERIFIED',
        benchmarkProof: VALID_BENCHMARK_PROOF,
        physicalProof: VALID_OPERATIONAL_TELEMETRY_PROOF,
        isReferenceOffsetVerified: true,
        isSensorVerified: true,
        isEmpiricallyValidated: false,
      },
    });
    const operational = repo.getStation('phys-operational');
    expect(operational?.provenanceType).toBe('OPERATIONAL_PHYSICAL');
    expect(operational?.status).toBe('ACTIVE');
    expect(operational?.sensorType).toBe('OTT RLS Radar Gauge');
    expect(operational?.referenceOffsetMeters).toBe(0.15);
    expect(operational?.verification).toMatchObject({
      provenanceType: 'OPERATIONAL_PHYSICAL',
      physicalExistenceStatus: 'INDEPENDENTLY_VERIFIED',
      operationalStatus: 'INDEPENDENTLY_VERIFIED',
      datumVerificationStatus: 'INDEPENDENTLY_VERIFIED',
      isReferenceOffsetVerified: true,
      isSensorVerified: true,
      isEmpiricallyValidated: false,
    });
  });

  it('5. blocks spoofing and unverified promotions via repository calls, fake booleans, 0.0 offsets, and direct SQL writes', () => {
    const db = new Database(':memory:');
    openDbs.push(db);
    setDatabaseForTesting(db);
    const repo = new HydrographicRepository(db);

    // Attempt to save forged operational/datum verification without traceable proofs
    repo.saveStation({
      id: 'spoof-station',
      name: 'Spoofed Port',
      region: 'Atlantic North',
      latitude: 34.2,
      longitude: -6.7,
      verticalDatum: 'ZH',
      referenceOffsetMeters: 0.0,
      sensorType: 'Tide Gauge Sensor / Radar Telemetry',
      status: 'ACTIVE',
      provenanceType: 'OPERATIONAL_PHYSICAL',
      verification: {
        provenanceType: 'OPERATIONAL_PHYSICAL',
        physicalExistenceStatus: 'INDEPENDENTLY_VERIFIED',
        operationalStatus: 'INDEPENDENTLY_VERIFIED',
        datumVerificationStatus: 'INDEPENDENTLY_VERIFIED',
        isReferenceOffsetVerified: true,
        isSensorVerified: true,
        isEmpiricallyValidated: true,
      },
      metadata: {
        isDatumIndependentlyVerified: true,
      },
    });

    const loaded = repo.getStation('spoof-station');
    expect(loaded?.provenanceType).toBe('UNVERIFIED_PHYSICAL');
    expect(loaded?.status).toBe('INACTIVE');
    expect(loaded?.sensorType).toBeUndefined();
    expect(loaded?.verification).toEqual({
      provenanceType: 'UNVERIFIED_PHYSICAL',
      physicalExistenceStatus: 'UNVERIFIED',
      operationalStatus: 'UNVERIFIED',
      datumVerificationStatus: 'CONFIGURED',
      isReferenceOffsetVerified: false,
      isSensorVerified: false,
      isEmpiricallyValidated: false,
    });

    const qualityWithoutProof = repo.getStationQualityReport('spoof-station');
    expect(qualityWithoutProof.calibrationReadiness.isDatumValidated).toBe(false);
    expect(qualityWithoutProof.calibrationReadiness.datumVerificationStatus).toBe('CONFIGURED');

    // Direct SQLite triggers prevent marking a THEORETICAL_REFERENCE as ACTIVE or promoting it even WITH valid proofs
    const expectTriggerBlock = (fn: () => void) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(getSqliteErrorCode(caught)).toBe('SQLITE_CONSTRAINT_TRIGGER');
    };

    expectTriggerBlock(() => {
      db.prepare("UPDATE hydrographic_stations SET status = 'ACTIVE' WHERE id = 'casablanca-port'").run();
    });

    expectTriggerBlock(() => {
      db.prepare(`
        UPDATE hydrographic_stations
        SET provenance_type = 'OPERATIONAL_PHYSICAL',
            physical_existence_status = 'INDEPENDENTLY_VERIFIED',
            operational_verification_status = 'INDEPENDENTLY_VERIFIED',
            datum_verification_status = 'INDEPENDENTLY_VERIFIED',
            is_sensor_verified = 1,
            is_reference_offset_verified = 1,
            reference_offset_meters = 0.0,
            sensor_type = 'OTT RLS Radar Gauge',
            status = 'ACTIVE',
            physical_verification_proof = ?,
            datum_benchmark_proof = ?
        WHERE id = 'casablanca-port'
      `).run(JSON.stringify(VALID_OPERATIONAL_TELEMETRY_PROOF), JSON.stringify(VALID_BENCHMARK_PROOF));
    });

    // Repository save also refuses to promote a theoretical reference station even with valid proofs
    repo.saveStation({
      id: 'casablanca-port',
      name: 'Casablanca Port / Central Atlantic',
      region: 'Atlantic Central',
      latitude: 33.6,
      longitude: -7.6,
      verticalDatum: 'ZH',
      referenceOffsetMeters: 0.12,
      sensorType: 'OTT RLS Radar Gauge',
      status: 'ACTIVE',
      provenanceType: 'OPERATIONAL_PHYSICAL',
      verification: {
        provenanceType: 'OPERATIONAL_PHYSICAL',
        physicalExistenceStatus: 'INDEPENDENTLY_VERIFIED',
        operationalStatus: 'INDEPENDENTLY_VERIFIED',
        datumVerificationStatus: 'INDEPENDENTLY_VERIFIED',
        physicalProof: VALID_OPERATIONAL_TELEMETRY_PROOF,
        benchmarkProof: VALID_BENCHMARK_PROOF,
        isReferenceOffsetVerified: true,
        isSensorVerified: true,
        isEmpiricallyValidated: false,
      },
    });
    const casaAfterRepoPromote = repo.getStation('casablanca-port');
    expect(casaAfterRepoPromote?.provenanceType).toBe('THEORETICAL_REFERENCE');
    expect(casaAfterRepoPromote?.status).toBe('INACTIVE');
    expect(casaAfterRepoPromote?.sensorType).toBeUndefined();

    // Direct SQLite full fraudulent UPDATE & INSERT promotions are blocked for missing/invalid/inconsistent proofs
    const invalidProofCases: Array<{
      label: string;
      physicalProof: string | null;
      benchmarkProof: string | null;
      sensorType?: string;
    }> = [
      { label: 'null proofs', physicalProof: null, benchmarkProof: null },
      { label: 'malformed json', physicalProof: 'not-json', benchmarkProof: 'not-json' },
      { label: 'json array', physicalProof: '[]', benchmarkProof: '[]' },
      { label: 'empty json object', physicalProof: '{}', benchmarkProof: '{}' },
      {
        label: 'physical inspection proof without telemetry fields',
        physicalProof: JSON.stringify(VALID_PHYSICAL_INSPECTION_PROOF),
        benchmarkProof: JSON.stringify(VALID_BENCHMARK_PROOF),
      },
      {
        label: 'impossible calendar date in proof',
        physicalProof: JSON.stringify({
          ...VALID_OPERATIONAL_TELEMETRY_PROOF,
          verificationDateUtc: '2026-02-30T00:00:00Z',
        }),
        benchmarkProof: JSON.stringify(VALID_BENCHMARK_PROOF),
      },
      {
        label: 'benchmark proof missing surveyReference',
        physicalProof: JSON.stringify(VALID_OPERATIONAL_TELEMETRY_PROOF),
        benchmarkProof: JSON.stringify({
          ...VALID_BENCHMARK_PROOF,
          surveyReference: '   ',
        }),
      },
      {
        label: 'legacy fabricated sensor_type',
        physicalProof: JSON.stringify(VALID_OPERATIONAL_TELEMETRY_PROOF),
        benchmarkProof: JSON.stringify(VALID_BENCHMARK_PROOF),
        sensorType: 'Tide Gauge Sensor / Radar Telemetry',
      },
    ];

    const fullUpdateStmt = db.prepare(`
      UPDATE hydrographic_stations
      SET provenance_type = 'OPERATIONAL_PHYSICAL',
          physical_existence_status = 'INDEPENDENTLY_VERIFIED',
          operational_verification_status = 'INDEPENDENTLY_VERIFIED',
          datum_verification_status = 'INDEPENDENTLY_VERIFIED',
          is_sensor_verified = 1,
          is_reference_offset_verified = 1,
          reference_offset_meters = 0.0,
          sensor_type = ?,
          status = 'ACTIVE',
          physical_verification_proof = ?,
          datum_benchmark_proof = ?
      WHERE id = 'spoof-station'
    `);

    const fullInsertStmt = db.prepare(`
      INSERT INTO hydrographic_stations (
        id, name, region, latitude, longitude, vertical_datum,
        reference_offset_meters, sensor_type, status,
        provenance_type, physical_existence_status, operational_verification_status,
        datum_verification_status, is_reference_offset_verified, is_sensor_verified,
        physical_verification_proof, datum_benchmark_proof
      ) VALUES (?, ?, ?, ?, ?, 'ZH', 0.0, ?, 'ACTIVE', 'OPERATIONAL_PHYSICAL', 'INDEPENDENTLY_VERIFIED', 'INDEPENDENTLY_VERIFIED', 'INDEPENDENTLY_VERIFIED', 1, 1, ?, ?)
    `);

    invalidProofCases.forEach((tc, idx) => {
      const sensor = tc.sensorType ?? 'OTT RLS Radar';
      expectTriggerBlock(() => {
        fullUpdateStmt.run(sensor, tc.physicalProof, tc.benchmarkProof);
      });
      expectTriggerBlock(() => {
        fullInsertStmt.run(
          `fraud-insert-${idx}`,
          `Fraud ${tc.label}`,
          'Atlantic Central',
          33.5,
          -7.5,
          sensor,
          tc.physicalProof,
          tc.benchmarkProof
        );
      });
    });

    // Confirm spoof-station remained untouched after rejected updates
    const afterRejectedTamper = repo.getStation('spoof-station');
    expect(afterRejectedTamper?.provenanceType).toBe('UNVERIFIED_PHYSICAL');
    expect(afterRejectedTamper?.status).toBe('INACTIVE');
    expect(afterRejectedTamper?.verification?.datumVerificationStatus).toBe('CONFIGURED');
    expect(afterRejectedTamper?.verification?.isReferenceOffsetVerified).toBe(false);
    expect(afterRejectedTamper?.verification?.isSensorVerified).toBe(false);

    // Unseeded DB still blocks inserting a theoretical reference ID as OPERATIONAL_PHYSICAL even with valid proofs
    const bareDb = new Database(':memory:');
    openDbs.push(bareDb);
    runDatabaseMigrations(bareDb);
    expectTriggerBlock(() => {
      bareDb
        .prepare(`
          INSERT INTO hydrographic_stations (
            id, name, region, latitude, longitude, vertical_datum,
            reference_offset_meters, sensor_type, status,
            provenance_type, physical_existence_status, operational_verification_status,
            datum_verification_status, is_reference_offset_verified, is_sensor_verified,
            physical_verification_proof, datum_benchmark_proof
          ) VALUES ('tanger-med', 'Tanger Fake', 'North', 35.89, -5.5, 'ZH', 0.1, 'OTT RLS Radar', 'ACTIVE',
            'OPERATIONAL_PHYSICAL', 'INDEPENDENTLY_VERIFIED', 'INDEPENDENTLY_VERIFIED',
            'INDEPENDENTLY_VERIFIED', 1, 1, ?, ?)
        `)
        .run(JSON.stringify(VALID_OPERATIONAL_TELEMETRY_PROOF), JSON.stringify(VALID_BENCHMARK_PROOF));
    });

    // Defense-in-depth: even if SQLite triggers were bypassed/dropped, repository reads never trust unverified claims
    bareDb.exec(`
      DROP TRIGGER IF EXISTS trg_hydrographic_stations_validate_insert;
      DROP TRIGGER IF EXISTS trg_hydrographic_stations_validate_update;
    `);
    bareDb
      .prepare(`
        INSERT INTO hydrographic_stations (
          id, name, region, latitude, longitude, vertical_datum,
          reference_offset_meters, sensor_type, status,
          provenance_type, physical_existence_status, operational_verification_status,
          datum_verification_status, is_reference_offset_verified, is_sensor_verified,
          physical_verification_proof, datum_benchmark_proof
        ) VALUES ('bypassed-row', 'Bypassed Station', 'Atlantic', 33.1, -8.1, 'ZH', 0.0, 'Tide Gauge Sensor / Radar Telemetry', 'ACTIVE',
          'OPERATIONAL_PHYSICAL', 'INDEPENDENTLY_VERIFIED', 'INDEPENDENTLY_VERIFIED',
          'INDEPENDENTLY_VERIFIED', 1, 1, '{}', '{}')
      `)
      .run();
    const bareRepo = new HydrographicRepository(bareDb);
    const downgradedRead = bareRepo.getStation('bypassed-row');
    expect(downgradedRead?.provenanceType).toBe('UNVERIFIED_PHYSICAL');
    expect(downgradedRead?.status).toBe('INACTIVE');
    expect(downgradedRead?.sensorType).toBeUndefined();
    expect(downgradedRead?.verification).toEqual({
      provenanceType: 'UNVERIFIED_PHYSICAL',
      physicalExistenceStatus: 'UNVERIFIED',
      operationalStatus: 'UNVERIFIED',
      datumVerificationStatus: 'CONFIGURED',
      isReferenceOffsetVerified: false,
      isSensorVerified: false,
      isEmpiricallyValidated: false,
    });

    // Malformed proof JSON on a triggerless row fails closed rather than trusting forged flags
    bareDb
      .prepare(`
        INSERT INTO hydrographic_stations (
          id, name, region, latitude, longitude, vertical_datum,
          reference_offset_meters, sensor_type, status,
          provenance_type, physical_existence_status, operational_verification_status,
          datum_verification_status, is_reference_offset_verified, is_sensor_verified,
          physical_verification_proof, datum_benchmark_proof
        ) VALUES ('bypassed-corrupt', 'Bypassed Corrupt', 'Atlantic', 33.2, -8.2, 'ZH', 0.0, 'OTT RLS Radar', 'ACTIVE',
          'OPERATIONAL_PHYSICAL', 'INDEPENDENTLY_VERIFIED', 'INDEPENDENTLY_VERIFIED',
          'INDEPENDENTLY_VERIFIED', 1, 1, 'not-json', '{}')
      `)
      .run();
    expect(() => bareRepo.getStation('bypassed-corrupt')).toThrow(/Corrupted persisted JSON/i);

    // Valid benchmark proof grants datum validation only after attachment
    repo.saveStation({
      ...loaded!,
      metadata: { datumBenchmarkProof: VALID_BENCHMARK_PROOF },
    });
    const qualityWithProof = repo.getStationQualityReport('spoof-station');
    expect(qualityWithProof.calibrationReadiness.isDatumValidated).toBe(true);
    expect(qualityWithProof.calibrationReadiness.datumVerificationStatus).toBe('INDEPENDENTLY_VERIFIED');
    expect(repo.getStation('spoof-station')?.verification?.isReferenceOffsetVerified).toBe(true);
  });

  it('6. exposes honest provenance, datum status, and uncalibrated tide disclaimers across HTTP API endpoints', async () => {
    const db = new Database(':memory:');
    openDbs.push(db);
setDatabaseForTesting(db);

    const hydroRepo = new HydrographicRepository(db);
    const jobRepo = new ValidationJobRepository(db);
    const worker = new HydrographicValidationJobWorker({
      repo: jobRepo,
      validationEngine: new EmpiricalValidationEngine(
        hydroRepo,
        new MoroccanHarmonicTideProvider()
      ),
      pollIntervalMs: 5,
      logger: {
        info: (): void => undefined,
        warn: (): void => undefined,
        error: (): void => undefined,
      },
    });
    const app = createApp({ jobWorker: worker });
    worker.start();
    // GET /api/v1/hydrographic/stations
    const stationsRes = await request(app).get('/api/v1/hydrographic/stations');
    expect(stationsRes.status).toBe(200);
    expect(stationsRes.body.count).toBe(5);
    for (const st of stationsRes.body.stations) {
      expect(st.status).toBe('INACTIVE');
      expect(st.provenanceType).toBe('THEORETICAL_REFERENCE');
      expect(st.sensorType).toBeUndefined();
      expect(st.referenceOffsetMeters).toBeUndefined();
      expect(st.verification.datumVerificationStatus).toBe('CONFIGURED');
      expect(st.verification.isSensorVerified).toBe(false);
    }

    // GET /api/v1/hydrographic/stations/:stationId
    const casaRes = await request(app).get('/api/v1/hydrographic/stations/casablanca-port');
    expect(casaRes.status).toBe(200);
    expect(casaRes.body.provenanceType).toBe('THEORETICAL_REFERENCE');
    expect(casaRes.body.status).toBe('INACTIVE');

    // GET /api/v1/hydrographic/stations/:stationId/quality
    const qualityRes = await request(app).get('/api/v1/hydrographic/stations/casablanca-port/quality');
    expect(qualityRes.status).toBe(200);
    expect(qualityRes.body.provenanceType).toBe('THEORETICAL_REFERENCE');
    expect(qualityRes.body.datumVerificationStatus).toBe('CONFIGURED');
    expect(qualityRes.body.calibrationReadiness.isDatumValidated).toBe(false);
    expect(qualityRes.body.calibrationReadiness.isCalibrationEnabled).toBe(false);

    // POST /api/v1/hydrographic/stations/:stationId/validate
    const reg = await AuthService.register({
      email: 'hydro-integrity@example.com',
      password: 'Password123!',
      name: 'Hydro Tester',
    });
    db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(reg.user.id);
    const login = await request(app).post('/api/v1/auth/login').send({
      email: 'hydro-integrity@example.com',
      password: 'Password123!',
    });
    expect(login.status).toBe(200);
    const token = login.body.token;
    const valRes = await request(app)
      .post('/api/v1/hydrographic/stations/casablanca-port/validate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        startDateUtc: '2026-11-08T00:00:00Z',
        endDateUtc: '2026-11-09T00:00:00Z',
      });
    expect(valRes.status).toBe(202);
    expect(valRes.body.jobId).toBeDefined();
    expect(valRes.body.id).toBe(valRes.body.jobId);
    expect(valRes.body.status).toBe('QUEUED');

    let job: any;
    const jobDeadline = Date.now() + 20000;
    do {
      const jobRes = await request(app)
        .get(`/api/v1/hydrographic/validation-jobs/${valRes.body.jobId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(jobRes.status).toBe(200);
      job = jobRes.body;
      if (job.status === 'SUCCEEDED' || job.status === 'FAILED') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    } while (Date.now() < jobDeadline);
    expect(job.status).toBe('SUCCEEDED');
    expect(job.resultId).toBe(`val-${job.jobId}`);

    const runRes = await request(app).get(`/api/v1/hydrographic/validations/${job.resultId}`);
    expect(runRes.status).toBe(200);
    expect(runRes.body.status).toBe('NOT_VERIFIED');
    expect(runRes.body.isCalibrationEnabled).toBe(false);
    await worker.stop(2000);

    // GET /api/v1/marine/tides
    const tidesRes = await request(app).get(
      '/api/v1/marine/tides?latitude=33.60&longitude=-7.60&date=2026-11-08T12:00:00Z'
    );
    expect(tidesRes.status).toBe(200);
    expect(tidesRes.body.provenance.parameterOrigin).toBe('STATIC_THEORETICAL_REFERENCE');
    expect(tidesRes.body.provenance.isEmpiricallyCalibrated).toBe(false);
    expect(tidesRes.body.provenance.confidenceScore).toBeUndefined();
    expect('confidenceScore' in tidesRes.body.provenance).toBe(false);
    expect(tidesRes.body.disclaimer).not.toMatch(/\bcalibrated\b/i);
    expect(tidesRes.body.provenance.disclaimer).not.toMatch(/\bcalibrated\b/i);
  });
});
