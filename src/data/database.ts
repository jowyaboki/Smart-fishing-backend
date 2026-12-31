import path from 'path';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import { config } from '../config';
import { SEED_KNOTS, SEED_SPECIES } from './seedData';
import { isValidBenchmarkProof } from '../domain/tideValidationModels';
import { isPlainObject } from '../utils/persistedJson';
import { nowUtcIso, parseInstantUtc, isStorageUtcIso } from '../utils/temporal';

const PROJECT_ROOT_DIR = path.resolve(__dirname, '..', '..');
const DEFAULT_REAL_DATABASE_FILENAME = 'smart_fishing.db';

export class TestDatabaseIsolationError extends Error {
  public readonly attemptedPath: string;

  constructor(attemptedPath: string) {
    super(
      `Refusing to open real database path "${attemptedPath}" in test environment. Tests must use ":memory:" or an isolated temporary path.`
    );
    this.name = 'TestDatabaseIsolationError';
    this.attemptedPath = attemptedPath;
    Object.setPrototypeOf(this, TestDatabaseIsolationError.prototype);
  }
}

function isTestExecutionEnvironment(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    config.nodeEnv === 'test'
  );
}

const WINDOWS_DRIVE_OR_UNC_REGEX = /^(?:[a-zA-Z]:[\\/]|\\\\)/;
const WINDOWS_DRIVE_PREFIX_REGEX = /^[a-zA-Z]:[\\/]/;
const LEADING_SLASH_WINDOWS_DRIVE_REGEX = /^[\\/][a-zA-Z]:[\\/]/;

function extractSqlitePathFromUri(rawPath: string): string {
  if (!/^file:/i.test(rawPath)) {
    return rawPath;
  }

  const withoutScheme = rawPath.slice('file:'.length);
  const delimiterIndex = withoutScheme.search(/[?#]/);
  const rawUriPath = delimiterIndex === -1 ? withoutScheme : withoutScheme.slice(0, delimiterIndex);

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawUriPath);
  } catch {
    decodedPath = rawUriPath;
  }

  if (decodedPath === '' || decodedPath === ':memory:') {
    return ':memory:';
  }

  if (decodedPath.startsWith('//')) {
    const afterDoubleSlash = decodedPath.slice(2);
    if (afterDoubleSlash === '' || afterDoubleSlash === ':memory:') {
      return ':memory:';
    }

    // Standard empty-authority URI: file:///path or UNC file:////server/share/path
    if (afterDoubleSlash.startsWith('/')) {
      if (afterDoubleSlash.startsWith('//')) {
        return afterDoubleSlash;
      }
      return LEADING_SLASH_WINDOWS_DRIVE_REGEX.test(afterDoubleSlash)
        ? afterDoubleSlash.slice(1)
        : afterDoubleSlash;
    }

    // Explicit localhost authority: file://localhost/path
    const localhostMatch = /^localhost([\\/].*)$/i.exec(afterDoubleSlash);
    if (localhostMatch) {
      const afterHost = localhostMatch[1];
      return LEADING_SLASH_WINDOWS_DRIVE_REGEX.test(afterHost)
        ? afterHost.slice(1)
        : afterHost;
    }

    // Direct Windows absolute or UNC path concatenated after file:// (e.g. file://H:\...\smart_fishing.db)
    if (WINDOWS_DRIVE_PREFIX_REGEX.test(afterDoubleSlash) || afterDoubleSlash.startsWith('\\\\')) {
      return afterDoubleSlash;
    }

    // Preserve remaining //authority/path forms (e.g. UNC //server/share/...)
    return decodedPath;
  }

  if (LEADING_SLASH_WINDOWS_DRIVE_REGEX.test(decodedPath)) {
    return decodedPath.slice(1);
  }

  return decodedPath;
}

function resolvePathForBaseDir(baseDir: string, targetPath: string): string {
  const useWin32 = process.platform === 'win32' || WINDOWS_DRIVE_OR_UNC_REGEX.test(baseDir);
  if (useWin32) {
    return path.win32.resolve(baseDir, targetPath).toLowerCase();
  }
  return path.posix.resolve(baseDir, targetPath);
}

export function isForbiddenRealDatabasePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed === '' || trimmed === ':memory:') {
    return false;
  }
  const normalizedTarget = extractSqlitePathFromUri(trimmed);
  if (normalizedTarget === '' || normalizedTarget === ':memory:') {
    return false;
  }

  const baseDirs = [process.cwd(), PROJECT_ROOT_DIR];
  for (const baseDir of baseDirs) {
    const forbiddenTarget = resolvePathForBaseDir(baseDir, DEFAULT_REAL_DATABASE_FILENAME);
    const resolvedCandidate = resolvePathForBaseDir(baseDir, normalizedTarget);
    if (forbiddenTarget === resolvedCandidate) {
      return true;
    }
  }

  return false;
}

export function assertDatabasePathAllowedInCurrentEnv(dbPath: string): void {
  if (!isTestExecutionEnvironment()) {
    return;
  }
  if (isForbiddenRealDatabasePath(dbPath)) {
    throw new TestDatabaseIsolationError(dbPath);
  }
}

export const SQLITE_BUSY_TIMEOUT_MS = 5000;

let dbInstance: DatabaseType | null = null;

export const INITIAL_SCHEMA_VERSION = 1;
export const CURRENT_SCHEMA_VERSION = 9;

export type MigrationRollbackMode = 'NONE' | 'SCHEMA_ONLY' | 'FULL_DATA_AND_SCHEMA';

export interface SchemaMigration {
  version: number;
  name: string;
  up: (db: DatabaseType) => void;
  down?: (db: DatabaseType) => void;
  /**
   * Explicitly declares whether `down` restores schema only (leaving reconciled data intact)
   * or restores both schema and data. Defaults to 'SCHEMA_ONLY' when omitted.
   */
  rollbackMode?: MigrationRollbackMode;
  /** Explicit disclosure of irreversible data changes when `down` is executed. */
  rollbackWarning?: string;
  /**
   * When true, the migration runner disables PRAGMA foreign_keys and enables
   * PRAGMA legacy_alter_table outside the transaction (required by SQLite for
   * atomic parent-table rebuilds without cascading or rewriting child FKs),
   * verifies PRAGMA foreign_key_check before committing, and restores both
   * pragmas unconditionally in a finally block.
   */
  requiresForeignKeysDisabled?: boolean;
}

export interface MigrationRunSummary {
  previousVersion: number;
  currentVersion: number;
  appliedVersions: number[];
  adoptedLegacySchema: boolean;
}

export interface MigrationRollbackSummary {
  previousVersion: number;
  currentVersion: number;
  revertedVersions: number[];
  /** True only when every reverted migration declared FULL_DATA_AND_SCHEMA restoration. */
  restoresData: boolean;
  /** Effective rollback mode across reverted migrations. */
  rollbackMode: MigrationRollbackMode | 'NO_OP';
  /** Explicit warnings disclosing schema-only or irreversible data transformations. */
  warnings: string[];
}

export class DatabaseMigrationError extends Error {
  public readonly currentVersion: number;
  public readonly targetVersion: number;

  constructor(message: string, currentVersion: number, targetVersion: number) {
    super(message);
    this.name = 'DatabaseMigrationError';
    this.currentVersion = currentVersion;
    this.targetVersion = targetVersion;
    Object.setPrototypeOf(this, DatabaseMigrationError.prototype);
  }
}

export class UnsupportedSchemaVersionError extends DatabaseMigrationError {
  constructor(message: string, currentVersion: number, targetVersion: number) {
    super(message, currentVersion, targetVersion);
    this.name = 'UnsupportedSchemaVersionError';
    Object.setPrototypeOf(this, UnsupportedSchemaVersionError.prototype);
  }
}

const BASELINE_TABLE_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  users: ['id', 'email', 'password_hash', 'name', 'created_at'],
  fishing_sessions: ['id', 'user_id', 'title', 'spot_name', 'latitude', 'longitude', 'start_time', 'created_at'],
  catch_records: ['id', 'session_id', 'user_id', 'species_name', 'caught_at', 'created_at'],
  fish_species: ['id', 'common_name', 'scientific_name', 'category', 'preferred_bait'],
  fishing_knots: ['id', 'name', 'purpose', 'difficulty', 'strength_percentage', 'instructions'],
  hydrographic_stations: ['id', 'name', 'region', 'latitude', 'longitude', 'vertical_datum', 'status'],
  hydrographic_observations: [
    'id',
    'station_id',
    'timestamp_utc',
    'water_level_meters',
    'vertical_datum',
    'raw_value',
    'raw_unit',
    'quality_tier',
    'data_status',
    'provenance',
  ],
  ingestion_batches: ['id', 'total_rows', 'imported_count', 'duplicate_count', 'error_count', 'status', 'started_at', 'completed_at'],
  tide_validation_runs: [
    'id',
    'station_id',
    'station_name',
    'period_start_utc',
    'period_end_utc',
    'executed_at_utc',
    'status',
    'suitability',
    'excluded_count',
    'is_calibration_enabled',
    'metadata',
  ],
};

const BASELINE_TABLE_NAMES = Object.keys(BASELINE_TABLE_REQUIRED_COLUMNS);

function createBaselineSchemaV1(db: DatabaseType): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      preferred_region TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fishing_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      spot_name TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT,
      water_temperature REAL,
      notes TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS catch_records (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      species_name TEXT NOT NULL,
      weight_kg REAL,
      length_cm REAL,
      bait_used TEXT,
      depth_meters REAL,
      caught_at TEXT NOT NULL,
      notes TEXT,
      photo_url TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES fishing_sessions (id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS fish_species (
      id TEXT PRIMARY KEY,
      common_name TEXT NOT NULL,
      scientific_name TEXT NOT NULL,
      moroccan_name TEXT,
      category TEXT NOT NULL,
      preferred_bait TEXT NOT NULL,
      optimal_tide TEXT NOT NULL,
      optimal_water_temp_min REAL NOT NULL,
      optimal_water_temp_max REAL NOT NULL,
      optimal_wind_max_kmh REAL NOT NULL,
      description TEXT NOT NULL,
      min_legal_size_cm REAL
    );

    CREATE TABLE IF NOT EXISTS fishing_knots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      purpose TEXT NOT NULL,
      difficulty TEXT NOT NULL,
      strength_percentage INTEGER NOT NULL,
      instructions TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user ON fishing_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_catches_session ON catch_records(session_id);
    CREATE INDEX IF NOT EXISTS idx_catches_user ON catch_records(user_id);

    -- Milestone P2.2: Hydrographic Tide Stations, Observations & Ingestion Batches
    CREATE TABLE IF NOT EXISTS hydrographic_stations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      region TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      vertical_datum TEXT NOT NULL,
      reference_offset_meters REAL DEFAULT 0.0,
      sensor_type TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      metadata TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS ingestion_batches (
      id TEXT PRIMARY KEY,
      filename TEXT,
      station_id TEXT,
      total_rows INTEGER NOT NULL DEFAULT 0,
      imported_count INTEGER NOT NULL DEFAULT 0,
      duplicate_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      errors TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (station_id) REFERENCES hydrographic_stations (id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS hydrographic_observations (
      id TEXT PRIMARY KEY,
      station_id TEXT NOT NULL,
      timestamp_utc TEXT NOT NULL,
      water_level_meters REAL NOT NULL,
      vertical_datum TEXT NOT NULL,
      raw_value REAL NOT NULL,
      raw_unit TEXT NOT NULL,
      quality_tier TEXT NOT NULL DEFAULT 'observed',
      data_status TEXT NOT NULL DEFAULT 'observation',
      provenance TEXT NOT NULL,
      import_batch_id TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (station_id) REFERENCES hydrographic_stations (id) ON DELETE CASCADE,
      FOREIGN KEY (import_batch_id) REFERENCES ingestion_batches (id) ON DELETE SET NULL,
      CONSTRAINT uq_station_timestamp UNIQUE (station_id, timestamp_utc)
    );

    CREATE INDEX IF NOT EXISTS idx_observations_station_time ON hydrographic_observations(station_id, timestamp_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_observations_batch ON hydrographic_observations(import_batch_id);
    CREATE INDEX IF NOT EXISTS idx_batches_station ON ingestion_batches(station_id);

    -- Milestone P2.4: Empirical Tide Validation Runs
    CREATE TABLE IF NOT EXISTS tide_validation_runs (
      id TEXT PRIMARY KEY,
      station_id TEXT NOT NULL,
      station_name TEXT NOT NULL,
      period_start_utc TEXT NOT NULL,
      period_end_utc TEXT NOT NULL,
      executed_at_utc TEXT NOT NULL,
      status TEXT NOT NULL,
      suitability TEXT NOT NULL,
      statistics TEXT,
      peak_metrics TEXT,
      excluded_count INTEGER NOT NULL DEFAULT 0,
      exclusion_reasons TEXT,
      is_calibration_enabled INTEGER NOT NULL DEFAULT 0,
      metadata TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (station_id) REFERENCES hydrographic_stations (id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_validation_runs_station ON tide_validation_runs(station_id, executed_at_utc DESC);
  `);
}

function createSchemaInvariantTriggersV2(db: DatabaseType): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_users_validate_insert
    BEFORE INSERT ON users
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'users.id must not be empty')
        WHEN length(trim(NEW.email)) = 0 THEN RAISE(ABORT, 'users.email must not be empty')
        WHEN length(trim(NEW.password_hash)) = 0 THEN RAISE(ABORT, 'users.password_hash must not be empty')
        WHEN length(trim(NEW.name)) = 0 THEN RAISE(ABORT, 'users.name must not be empty')
        WHEN length(trim(NEW.created_at)) = 0 THEN RAISE(ABORT, 'users.created_at must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_users_validate_update
    BEFORE UPDATE ON users
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'users.id must not be empty')
        WHEN length(trim(NEW.email)) = 0 THEN RAISE(ABORT, 'users.email must not be empty')
        WHEN length(trim(NEW.password_hash)) = 0 THEN RAISE(ABORT, 'users.password_hash must not be empty')
        WHEN length(trim(NEW.name)) = 0 THEN RAISE(ABORT, 'users.name must not be empty')
        WHEN length(trim(NEW.created_at)) = 0 THEN RAISE(ABORT, 'users.created_at must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_fishing_sessions_validate_insert
    BEFORE INSERT ON fishing_sessions
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'fishing_sessions.id must not be empty')
        WHEN length(trim(NEW.user_id)) = 0 THEN RAISE(ABORT, 'fishing_sessions.user_id must not be empty')
        WHEN length(trim(NEW.title)) = 0 THEN RAISE(ABORT, 'fishing_sessions.title must not be empty')
        WHEN length(trim(NEW.spot_name)) = 0 THEN RAISE(ABORT, 'fishing_sessions.spot_name must not be empty')
        WHEN typeof(NEW.latitude) NOT IN ('integer', 'real') OR NEW.latitude < -90 OR NEW.latitude > 90
          THEN RAISE(ABORT, 'fishing_sessions.latitude must be a finite number in [-90, 90]')
        WHEN typeof(NEW.longitude) NOT IN ('integer', 'real') OR NEW.longitude < -180 OR NEW.longitude > 180
          THEN RAISE(ABORT, 'fishing_sessions.longitude must be a finite number in [-180, 180]')
        WHEN NEW.water_temperature IS NOT NULL AND (typeof(NEW.water_temperature) NOT IN ('integer', 'real') OR abs(NEW.water_temperature) >= 1e308)
          THEN RAISE(ABORT, 'fishing_sessions.water_temperature must be finite')
        WHEN length(trim(NEW.start_time)) = 0 THEN RAISE(ABORT, 'fishing_sessions.start_time must not be empty')
        WHEN length(trim(NEW.created_at)) = 0 THEN RAISE(ABORT, 'fishing_sessions.created_at must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_fishing_sessions_validate_update
    BEFORE UPDATE ON fishing_sessions
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'fishing_sessions.id must not be empty')
        WHEN length(trim(NEW.user_id)) = 0 THEN RAISE(ABORT, 'fishing_sessions.user_id must not be empty')
        WHEN length(trim(NEW.title)) = 0 THEN RAISE(ABORT, 'fishing_sessions.title must not be empty')
        WHEN length(trim(NEW.spot_name)) = 0 THEN RAISE(ABORT, 'fishing_sessions.spot_name must not be empty')
        WHEN typeof(NEW.latitude) NOT IN ('integer', 'real') OR NEW.latitude < -90 OR NEW.latitude > 90
          THEN RAISE(ABORT, 'fishing_sessions.latitude must be a finite number in [-90, 90]')
        WHEN typeof(NEW.longitude) NOT IN ('integer', 'real') OR NEW.longitude < -180 OR NEW.longitude > 180
          THEN RAISE(ABORT, 'fishing_sessions.longitude must be a finite number in [-180, 180]')
        WHEN NEW.water_temperature IS NOT NULL AND (typeof(NEW.water_temperature) NOT IN ('integer', 'real') OR abs(NEW.water_temperature) >= 1e308)
          THEN RAISE(ABORT, 'fishing_sessions.water_temperature must be finite')
        WHEN length(trim(NEW.start_time)) = 0 THEN RAISE(ABORT, 'fishing_sessions.start_time must not be empty')
        WHEN length(trim(NEW.created_at)) = 0 THEN RAISE(ABORT, 'fishing_sessions.created_at must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_catch_records_validate_insert
    BEFORE INSERT ON catch_records
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'catch_records.id must not be empty')
        WHEN length(trim(NEW.session_id)) = 0 THEN RAISE(ABORT, 'catch_records.session_id must not be empty')
        WHEN length(trim(NEW.user_id)) = 0 THEN RAISE(ABORT, 'catch_records.user_id must not be empty')
        WHEN length(trim(NEW.species_name)) = 0 THEN RAISE(ABORT, 'catch_records.species_name must not be empty')
        WHEN NEW.weight_kg IS NOT NULL AND (typeof(NEW.weight_kg) NOT IN ('integer', 'real') OR NEW.weight_kg <= 0 OR abs(NEW.weight_kg) >= 1e308)
          THEN RAISE(ABORT, 'catch_records.weight_kg must be finite and > 0')
        WHEN NEW.length_cm IS NOT NULL AND (typeof(NEW.length_cm) NOT IN ('integer', 'real') OR NEW.length_cm <= 0 OR abs(NEW.length_cm) >= 1e308)
          THEN RAISE(ABORT, 'catch_records.length_cm must be finite and > 0')
        WHEN NEW.depth_meters IS NOT NULL AND (typeof(NEW.depth_meters) NOT IN ('integer', 'real') OR NEW.depth_meters < 0 OR abs(NEW.depth_meters) >= 1e308)
          THEN RAISE(ABORT, 'catch_records.depth_meters must be finite and >= 0')
        WHEN length(trim(NEW.caught_at)) = 0 THEN RAISE(ABORT, 'catch_records.caught_at must not be empty')
        WHEN length(trim(NEW.created_at)) = 0 THEN RAISE(ABORT, 'catch_records.created_at must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_catch_records_validate_update
    BEFORE UPDATE ON catch_records
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'catch_records.id must not be empty')
        WHEN length(trim(NEW.session_id)) = 0 THEN RAISE(ABORT, 'catch_records.session_id must not be empty')
        WHEN length(trim(NEW.user_id)) = 0 THEN RAISE(ABORT, 'catch_records.user_id must not be empty')
        WHEN length(trim(NEW.species_name)) = 0 THEN RAISE(ABORT, 'catch_records.species_name must not be empty')
        WHEN NEW.weight_kg IS NOT NULL AND (typeof(NEW.weight_kg) NOT IN ('integer', 'real') OR NEW.weight_kg <= 0 OR abs(NEW.weight_kg) >= 1e308)
          THEN RAISE(ABORT, 'catch_records.weight_kg must be finite and > 0')
        WHEN NEW.length_cm IS NOT NULL AND (typeof(NEW.length_cm) NOT IN ('integer', 'real') OR NEW.length_cm <= 0 OR abs(NEW.length_cm) >= 1e308)
          THEN RAISE(ABORT, 'catch_records.length_cm must be finite and > 0')
        WHEN NEW.depth_meters IS NOT NULL AND (typeof(NEW.depth_meters) NOT IN ('integer', 'real') OR NEW.depth_meters < 0 OR abs(NEW.depth_meters) >= 1e308)
          THEN RAISE(ABORT, 'catch_records.depth_meters must be finite and >= 0')
        WHEN length(trim(NEW.caught_at)) = 0 THEN RAISE(ABORT, 'catch_records.caught_at must not be empty')
        WHEN length(trim(NEW.created_at)) = 0 THEN RAISE(ABORT, 'catch_records.created_at must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_fishing_knots_validate_insert
    BEFORE INSERT ON fishing_knots
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'fishing_knots.id must not be empty')
        WHEN length(trim(NEW.name)) = 0 THEN RAISE(ABORT, 'fishing_knots.name must not be empty')
        WHEN typeof(NEW.strength_percentage) != 'integer' OR NEW.strength_percentage < 0 OR NEW.strength_percentage > 100
          THEN RAISE(ABORT, 'fishing_knots.strength_percentage must be an integer in [0, 100]')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_fishing_knots_validate_update
    BEFORE UPDATE ON fishing_knots
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'fishing_knots.id must not be empty')
        WHEN length(trim(NEW.name)) = 0 THEN RAISE(ABORT, 'fishing_knots.name must not be empty')
        WHEN typeof(NEW.strength_percentage) != 'integer' OR NEW.strength_percentage < 0 OR NEW.strength_percentage > 100
          THEN RAISE(ABORT, 'fishing_knots.strength_percentage must be an integer in [0, 100]')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_hydrographic_stations_validate_insert
    BEFORE INSERT ON hydrographic_stations
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.id must not be empty')
        WHEN length(trim(NEW.name)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.name must not be empty')
        WHEN length(trim(NEW.region)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.region must not be empty')
        WHEN typeof(NEW.latitude) NOT IN ('integer', 'real') OR NEW.latitude < -90 OR NEW.latitude > 90
          THEN RAISE(ABORT, 'hydrographic_stations.latitude must be a finite number in [-90, 90]')
        WHEN typeof(NEW.longitude) NOT IN ('integer', 'real') OR NEW.longitude < -180 OR NEW.longitude > 180
          THEN RAISE(ABORT, 'hydrographic_stations.longitude must be a finite number in [-180, 180]')
        WHEN NEW.vertical_datum NOT IN ('LAT', 'CD', 'MSL', 'ZH')
          THEN RAISE(ABORT, 'hydrographic_stations.vertical_datum must be LAT, CD, MSL, or ZH')
        WHEN NEW.reference_offset_meters IS NOT NULL AND (typeof(NEW.reference_offset_meters) NOT IN ('integer', 'real') OR abs(NEW.reference_offset_meters) >= 1e308)
          THEN RAISE(ABORT, 'hydrographic_stations.reference_offset_meters must be finite')
        WHEN NEW.status NOT IN ('ACTIVE', 'INACTIVE', 'DECOMMISSIONED')
          THEN RAISE(ABORT, 'hydrographic_stations.status must be ACTIVE, INACTIVE, or DECOMMISSIONED')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_hydrographic_stations_validate_update
    BEFORE UPDATE ON hydrographic_stations
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.id must not be empty')
        WHEN length(trim(NEW.name)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.name must not be empty')
        WHEN length(trim(NEW.region)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.region must not be empty')
        WHEN typeof(NEW.latitude) NOT IN ('integer', 'real') OR NEW.latitude < -90 OR NEW.latitude > 90
          THEN RAISE(ABORT, 'hydrographic_stations.latitude must be a finite number in [-90, 90]')
        WHEN typeof(NEW.longitude) NOT IN ('integer', 'real') OR NEW.longitude < -180 OR NEW.longitude > 180
          THEN RAISE(ABORT, 'hydrographic_stations.longitude must be a finite number in [-180, 180]')
        WHEN NEW.vertical_datum NOT IN ('LAT', 'CD', 'MSL', 'ZH')
          THEN RAISE(ABORT, 'hydrographic_stations.vertical_datum must be LAT, CD, MSL, or ZH')
        WHEN NEW.reference_offset_meters IS NOT NULL AND (typeof(NEW.reference_offset_meters) NOT IN ('integer', 'real') OR abs(NEW.reference_offset_meters) >= 1e308)
          THEN RAISE(ABORT, 'hydrographic_stations.reference_offset_meters must be finite')
        WHEN NEW.status NOT IN ('ACTIVE', 'INACTIVE', 'DECOMMISSIONED')
          THEN RAISE(ABORT, 'hydrographic_stations.status must be ACTIVE, INACTIVE, or DECOMMISSIONED')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_hydrographic_observations_validate_insert
    BEFORE INSERT ON hydrographic_observations
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'hydrographic_observations.id must not be empty')
        WHEN length(trim(NEW.station_id)) = 0 THEN RAISE(ABORT, 'hydrographic_observations.station_id must not be empty')
        WHEN length(trim(NEW.timestamp_utc)) = 0 THEN RAISE(ABORT, 'hydrographic_observations.timestamp_utc must not be empty')
        WHEN typeof(NEW.water_level_meters) NOT IN ('integer', 'real')
          THEN RAISE(ABORT, 'hydrographic_observations.water_level_meters must be numeric')
        WHEN NEW.vertical_datum NOT IN ('LAT', 'CD', 'MSL', 'ZH')
          THEN RAISE(ABORT, 'hydrographic_observations.vertical_datum must be LAT, CD, MSL, or ZH')
        WHEN typeof(NEW.raw_value) NOT IN ('integer', 'real')
          THEN RAISE(ABORT, 'hydrographic_observations.raw_value must be numeric')
        WHEN NEW.quality_tier NOT IN ('observed', 'astronomical_forecast', 'numerical_forecast', 'estimated', 'simulated')
          THEN RAISE(ABORT, 'hydrographic_observations.quality_tier is invalid')
        WHEN length(trim(NEW.data_status)) = 0
          THEN RAISE(ABORT, 'hydrographic_observations.data_status must not be empty')
        WHEN length(trim(NEW.provenance)) = 0
          THEN RAISE(ABORT, 'hydrographic_observations.provenance must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_hydrographic_observations_validate_update
    BEFORE UPDATE ON hydrographic_observations
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'hydrographic_observations.id must not be empty')
        WHEN length(trim(NEW.station_id)) = 0 THEN RAISE(ABORT, 'hydrographic_observations.station_id must not be empty')
        WHEN length(trim(NEW.timestamp_utc)) = 0 THEN RAISE(ABORT, 'hydrographic_observations.timestamp_utc must not be empty')
        WHEN typeof(NEW.water_level_meters) NOT IN ('integer', 'real')
          THEN RAISE(ABORT, 'hydrographic_observations.water_level_meters must be numeric')
        WHEN NEW.vertical_datum NOT IN ('LAT', 'CD', 'MSL', 'ZH')
          THEN RAISE(ABORT, 'hydrographic_observations.vertical_datum must be LAT, CD, MSL, or ZH')
        WHEN typeof(NEW.raw_value) NOT IN ('integer', 'real')
          THEN RAISE(ABORT, 'hydrographic_observations.raw_value must be numeric')
        WHEN NEW.quality_tier NOT IN ('observed', 'astronomical_forecast', 'numerical_forecast', 'estimated', 'simulated')
          THEN RAISE(ABORT, 'hydrographic_observations.quality_tier is invalid')
        WHEN length(trim(NEW.data_status)) = 0
          THEN RAISE(ABORT, 'hydrographic_observations.data_status must not be empty')
        WHEN length(trim(NEW.provenance)) = 0
          THEN RAISE(ABORT, 'hydrographic_observations.provenance must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_ingestion_batches_validate_insert
    BEFORE INSERT ON ingestion_batches
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'ingestion_batches.id must not be empty')
        WHEN typeof(NEW.total_rows) != 'integer' OR NEW.total_rows < 0
          THEN RAISE(ABORT, 'ingestion_batches.total_rows must be an integer >= 0')
        WHEN typeof(NEW.imported_count) != 'integer' OR NEW.imported_count < 0
          THEN RAISE(ABORT, 'ingestion_batches.imported_count must be an integer >= 0')
        WHEN typeof(NEW.duplicate_count) != 'integer' OR NEW.duplicate_count < 0
          THEN RAISE(ABORT, 'ingestion_batches.duplicate_count must be an integer >= 0')
        WHEN typeof(NEW.error_count) != 'integer' OR NEW.error_count < 0
          THEN RAISE(ABORT, 'ingestion_batches.error_count must be an integer >= 0')
        WHEN NEW.status NOT IN ('SUCCESS', 'PARTIAL', 'FAILED')
          THEN RAISE(ABORT, 'ingestion_batches.status must be SUCCESS, PARTIAL, or FAILED')
        WHEN length(trim(NEW.started_at)) = 0
          THEN RAISE(ABORT, 'ingestion_batches.started_at must not be empty')
        WHEN length(trim(NEW.completed_at)) = 0
          THEN RAISE(ABORT, 'ingestion_batches.completed_at must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_ingestion_batches_validate_update
    BEFORE UPDATE ON ingestion_batches
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'ingestion_batches.id must not be empty')
        WHEN typeof(NEW.total_rows) != 'integer' OR NEW.total_rows < 0
          THEN RAISE(ABORT, 'ingestion_batches.total_rows must be an integer >= 0')
        WHEN typeof(NEW.imported_count) != 'integer' OR NEW.imported_count < 0
          THEN RAISE(ABORT, 'ingestion_batches.imported_count must be an integer >= 0')
        WHEN typeof(NEW.duplicate_count) != 'integer' OR NEW.duplicate_count < 0
          THEN RAISE(ABORT, 'ingestion_batches.duplicate_count must be an integer >= 0')
        WHEN typeof(NEW.error_count) != 'integer' OR NEW.error_count < 0
          THEN RAISE(ABORT, 'ingestion_batches.error_count must be an integer >= 0')
        WHEN NEW.status NOT IN ('SUCCESS', 'PARTIAL', 'FAILED')
          THEN RAISE(ABORT, 'ingestion_batches.status must be SUCCESS, PARTIAL, or FAILED')
        WHEN length(trim(NEW.started_at)) = 0
          THEN RAISE(ABORT, 'ingestion_batches.started_at must not be empty')
        WHEN length(trim(NEW.completed_at)) = 0
          THEN RAISE(ABORT, 'ingestion_batches.completed_at must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_tide_validation_runs_validate_insert
    BEFORE INSERT ON tide_validation_runs
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.id must not be empty')
        WHEN length(trim(NEW.station_id)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.station_id must not be empty')
        WHEN length(trim(NEW.station_name)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.station_name must not be empty')
        WHEN length(trim(NEW.period_start_utc)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.period_start_utc must not be empty')
        WHEN length(trim(NEW.period_end_utc)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.period_end_utc must not be empty')
        WHEN length(trim(NEW.executed_at_utc)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.executed_at_utc must not be empty')
        WHEN NEW.status NOT IN ('NOT_VERIFIED', 'SOFTWARE_TESTED', 'INTEGRATION_VERIFIED', 'EMPIRICALLY_VALIDATED')
          THEN RAISE(ABORT, 'tide_validation_runs.status is invalid')
        WHEN typeof(NEW.excluded_count) != 'integer' OR NEW.excluded_count < 0
          THEN RAISE(ABORT, 'tide_validation_runs.excluded_count must be an integer >= 0')
        WHEN NEW.is_calibration_enabled NOT IN (0, 1)
          THEN RAISE(ABORT, 'tide_validation_runs.is_calibration_enabled must be 0 or 1')
        WHEN length(trim(NEW.suitability)) = 0
          THEN RAISE(ABORT, 'tide_validation_runs.suitability must not be empty')
        WHEN length(trim(NEW.metadata)) = 0
          THEN RAISE(ABORT, 'tide_validation_runs.metadata must not be empty')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_tide_validation_runs_validate_update
    BEFORE UPDATE ON tide_validation_runs
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.id must not be empty')
        WHEN length(trim(NEW.station_id)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.station_id must not be empty')
        WHEN length(trim(NEW.station_name)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.station_name must not be empty')
        WHEN length(trim(NEW.period_start_utc)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.period_start_utc must not be empty')
        WHEN length(trim(NEW.period_end_utc)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.period_end_utc must not be empty')
        WHEN length(trim(NEW.executed_at_utc)) = 0 THEN RAISE(ABORT, 'tide_validation_runs.executed_at_utc must not be empty')
        WHEN NEW.status NOT IN ('NOT_VERIFIED', 'SOFTWARE_TESTED', 'INTEGRATION_VERIFIED', 'EMPIRICALLY_VALIDATED')
          THEN RAISE(ABORT, 'tide_validation_runs.status is invalid')
        WHEN typeof(NEW.excluded_count) != 'integer' OR NEW.excluded_count < 0
          THEN RAISE(ABORT, 'tide_validation_runs.excluded_count must be an integer >= 0')
        WHEN NEW.is_calibration_enabled NOT IN (0, 1)
          THEN RAISE(ABORT, 'tide_validation_runs.is_calibration_enabled must be 0 or 1')
        WHEN length(trim(NEW.suitability)) = 0
          THEN RAISE(ABORT, 'tide_validation_runs.suitability must not be empty')
        WHEN length(trim(NEW.metadata)) = 0
          THEN RAISE(ABORT, 'tide_validation_runs.metadata must not be empty')
      END;
    END;
  `);
}

function createHydrographicStationInvariantTriggersV2(db: DatabaseType): void {
  db.exec(`
    DROP TRIGGER IF EXISTS trg_hydrographic_stations_validate_insert;
    DROP TRIGGER IF EXISTS trg_hydrographic_stations_validate_update;

    CREATE TRIGGER IF NOT EXISTS trg_hydrographic_stations_validate_insert
    BEFORE INSERT ON hydrographic_stations
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.id must not be empty')
        WHEN length(trim(NEW.name)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.name must not be empty')
        WHEN length(trim(NEW.region)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.region must not be empty')
        WHEN typeof(NEW.latitude) NOT IN ('integer', 'real') OR NEW.latitude < -90 OR NEW.latitude > 90
          THEN RAISE(ABORT, 'hydrographic_stations.latitude must be a finite number in [-90, 90]')
        WHEN typeof(NEW.longitude) NOT IN ('integer', 'real') OR NEW.longitude < -180 OR NEW.longitude > 180
          THEN RAISE(ABORT, 'hydrographic_stations.longitude must be a finite number in [-180, 180]')
        WHEN NEW.vertical_datum NOT IN ('LAT', 'CD', 'MSL', 'ZH')
          THEN RAISE(ABORT, 'hydrographic_stations.vertical_datum must be LAT, CD, MSL, or ZH')
        WHEN NEW.reference_offset_meters IS NOT NULL AND (typeof(NEW.reference_offset_meters) NOT IN ('integer', 'real') OR abs(NEW.reference_offset_meters) >= 1e308)
          THEN RAISE(ABORT, 'hydrographic_stations.reference_offset_meters must be finite')
        WHEN NEW.status NOT IN ('ACTIVE', 'INACTIVE', 'DECOMMISSIONED')
          THEN RAISE(ABORT, 'hydrographic_stations.status must be ACTIVE, INACTIVE, or DECOMMISSIONED')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_hydrographic_stations_validate_update
    BEFORE UPDATE ON hydrographic_stations
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.id must not be empty')
        WHEN length(trim(NEW.name)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.name must not be empty')
        WHEN length(trim(NEW.region)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.region must not be empty')
        WHEN typeof(NEW.latitude) NOT IN ('integer', 'real') OR NEW.latitude < -90 OR NEW.latitude > 90
          THEN RAISE(ABORT, 'hydrographic_stations.latitude must be a finite number in [-90, 90]')
        WHEN typeof(NEW.longitude) NOT IN ('integer', 'real') OR NEW.longitude < -180 OR NEW.longitude > 180
          THEN RAISE(ABORT, 'hydrographic_stations.longitude must be a finite number in [-180, 180]')
        WHEN NEW.vertical_datum NOT IN ('LAT', 'CD', 'MSL', 'ZH')
          THEN RAISE(ABORT, 'hydrographic_stations.vertical_datum must be LAT, CD, MSL, or ZH')
        WHEN NEW.reference_offset_meters IS NOT NULL AND (typeof(NEW.reference_offset_meters) NOT IN ('integer', 'real') OR abs(NEW.reference_offset_meters) >= 1e308)
          THEN RAISE(ABORT, 'hydrographic_stations.reference_offset_meters must be finite')
        WHEN NEW.status NOT IN ('ACTIVE', 'INACTIVE', 'DECOMMISSIONED')
          THEN RAISE(ABORT, 'hydrographic_stations.status must be ACTIVE, INACTIVE, or DECOMMISSIONED')
      END;
    END;
  `);
}

function buildUtcIsoSqlCheck(jsonTextExpr: string): string {
  return `(
    typeof(${jsonTextExpr}) = 'text'
    AND ${jsonTextExpr} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'
    AND coalesce(strftime('%Y-%m-%dT%H:%M:%S', substr(${jsonTextExpr}, 1, 19)) = substr(${jsonTextExpr}, 1, 19), 0) = 1
  )`;
}

function buildNonEmptyJsonTextSqlCheck(colExpr: string, jsonPath: string): string {
  return `(
    json_type(${colExpr}, '${jsonPath}') = 'text'
    AND length(trim(json_extract(${colExpr}, '${jsonPath}'))) > 0
  )`;
}

function buildOptionalNonEmptyJsonTextSqlCheck(colExpr: string, jsonPath: string): string {
  return `(
    json_type(${colExpr}, '${jsonPath}') IS NULL
    OR (
      json_type(${colExpr}, '${jsonPath}') = 'text'
      AND length(trim(json_extract(${colExpr}, '${jsonPath}'))) > 0
    )
  )`;
}

function buildValidPhysicalProofSqlCheck(colExpr: string): string {
  const dateExpr = `json_extract(${colExpr}, '$.verificationDateUtc')`;
  return `(CASE WHEN ${colExpr} IS NOT NULL AND json_valid(${colExpr}) = 1 THEN (
    json_type(${colExpr}) = 'object'
    AND ${buildNonEmptyJsonTextSqlCheck(colExpr, '$.inspectionId')}
    AND ${buildNonEmptyJsonTextSqlCheck(colExpr, '$.verificationAuthority')}
    AND ${buildNonEmptyJsonTextSqlCheck(colExpr, '$.verificationDocumentReference')}
    AND json_type(${colExpr}, '$.verificationDateUtc') = 'text'
    AND ${buildUtcIsoSqlCheck(dateExpr)}
    AND ${buildOptionalNonEmptyJsonTextSqlCheck(colExpr, '$.sensorSerialOrModel')}
    AND ${buildOptionalNonEmptyJsonTextSqlCheck(colExpr, '$.telemetryEndpointOrProtocol')}
  ) ELSE 0 END)`;
}

function buildValidOperationalProofSqlCheck(colExpr: string): string {
  return `(CASE WHEN ${colExpr} IS NOT NULL AND json_valid(${colExpr}) = 1 THEN (
    ${buildValidPhysicalProofSqlCheck(colExpr)}
    AND ${buildNonEmptyJsonTextSqlCheck(colExpr, '$.sensorSerialOrModel')}
    AND ${buildNonEmptyJsonTextSqlCheck(colExpr, '$.telemetryEndpointOrProtocol')}
  ) ELSE 0 END)`;
}

function buildValidBenchmarkProofSqlCheck(colExpr: string): string {
  const dateExpr = `json_extract(${colExpr}, '$.verificationDateUtc')`;
  return `(CASE WHEN ${colExpr} IS NOT NULL AND json_valid(${colExpr}) = 1 THEN (
    json_type(${colExpr}) = 'object'
    AND ${buildNonEmptyJsonTextSqlCheck(colExpr, '$.benchmarkCertificateId')}
    AND ${buildNonEmptyJsonTextSqlCheck(colExpr, '$.surveyReference')}
    AND ${buildNonEmptyJsonTextSqlCheck(colExpr, '$.verificationAuthority')}
    AND ${buildNonEmptyJsonTextSqlCheck(colExpr, '$.verificationDocumentReference')}
    AND json_type(${colExpr}, '$.verificationDateUtc') = 'text'
    AND ${buildUtcIsoSqlCheck(dateExpr)}
  ) ELSE 0 END)`;
}

const THEORETICAL_REF_IDS_SQL_LIST =
  "'tanger-med', 'casablanca-port', 'essaouira-bay', 'agadir-port', 'dakhla-bay'";

function buildHydrographicStationV3ValidationCases(isUpdate: boolean): string {
  const validPhysicalProof = buildValidPhysicalProofSqlCheck('NEW.physical_verification_proof');
  const validOperationalProof = buildValidOperationalProofSqlCheck('NEW.physical_verification_proof');
  const validBenchmarkProof = buildValidBenchmarkProofSqlCheck('NEW.datum_benchmark_proof');
  const immutableTheoreticalGuard = isUpdate
    ? `WHEN OLD.provenance_type = 'THEORETICAL_REFERENCE' AND NEW.provenance_type != 'THEORETICAL_REFERENCE'
          THEN RAISE(ABORT, 'THEORETICAL_REFERENCE station cannot be promoted to physical provenance')`
    : '';

  return `
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.id must not be empty')
        WHEN length(trim(NEW.name)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.name must not be empty')
        WHEN length(trim(NEW.region)) = 0 THEN RAISE(ABORT, 'hydrographic_stations.region must not be empty')
        WHEN typeof(NEW.latitude) NOT IN ('integer', 'real') OR NEW.latitude < -90 OR NEW.latitude > 90
          THEN RAISE(ABORT, 'hydrographic_stations.latitude must be a finite number in [-90, 90]')
        WHEN typeof(NEW.longitude) NOT IN ('integer', 'real') OR NEW.longitude < -180 OR NEW.longitude > 180
          THEN RAISE(ABORT, 'hydrographic_stations.longitude must be a finite number in [-180, 180]')
        WHEN NEW.vertical_datum NOT IN ('LAT', 'CD', 'MSL', 'ZH')
          THEN RAISE(ABORT, 'hydrographic_stations.vertical_datum must be LAT, CD, MSL, or ZH')
        WHEN NEW.reference_offset_meters IS NOT NULL AND (typeof(NEW.reference_offset_meters) NOT IN ('integer', 'real') OR abs(NEW.reference_offset_meters) >= 1e308)
          THEN RAISE(ABORT, 'hydrographic_stations.reference_offset_meters must be finite')
        WHEN NEW.status NOT IN ('ACTIVE', 'INACTIVE', 'DECOMMISSIONED')
          THEN RAISE(ABORT, 'hydrographic_stations.status must be ACTIVE, INACTIVE, or DECOMMISSIONED')
        WHEN NEW.provenance_type NOT IN ('THEORETICAL_REFERENCE', 'UNVERIFIED_PHYSICAL', 'VERIFIED_PHYSICAL', 'OPERATIONAL_PHYSICAL')
          THEN RAISE(ABORT, 'hydrographic_stations.provenance_type is invalid')
        WHEN NEW.physical_existence_status NOT IN ('UNVERIFIED', 'SOURCE_DECLARED', 'INDEPENDENTLY_VERIFIED')
          THEN RAISE(ABORT, 'hydrographic_stations.physical_existence_status is invalid')
        WHEN NEW.operational_verification_status NOT IN ('UNVERIFIED', 'SOURCE_DECLARED', 'INDEPENDENTLY_VERIFIED')
          THEN RAISE(ABORT, 'hydrographic_stations.operational_verification_status is invalid')
        WHEN NEW.datum_verification_status NOT IN ('CONFIGURED', 'SOURCE_DECLARED', 'INDEPENDENTLY_VERIFIED')
          THEN RAISE(ABORT, 'hydrographic_stations.datum_verification_status is invalid')
        WHEN NEW.is_reference_offset_verified NOT IN (0, 1)
          THEN RAISE(ABORT, 'hydrographic_stations.is_reference_offset_verified must be 0 or 1')
        WHEN NEW.is_sensor_verified NOT IN (0, 1)
          THEN RAISE(ABORT, 'hydrographic_stations.is_sensor_verified must be 0 or 1')
        WHEN NEW.sensor_type IS NOT NULL AND trim(NEW.sensor_type) = 'Tide Gauge Sensor / Radar Telemetry'
          THEN RAISE(ABORT, 'Legacy fabricated sensor_type is forbidden')
        WHEN NEW.id IN (${THEORETICAL_REF_IDS_SQL_LIST}) AND NEW.provenance_type != 'THEORETICAL_REFERENCE'
          THEN RAISE(ABORT, 'Reference theoretical station must remain THEORETICAL_REFERENCE')
        ${immutableTheoreticalGuard}
        WHEN NEW.provenance_type = 'THEORETICAL_REFERENCE' AND NEW.status = 'ACTIVE'
          THEN RAISE(ABORT, 'THEORETICAL_REFERENCE stations cannot be ACTIVE')
        WHEN NEW.provenance_type = 'THEORETICAL_REFERENCE' AND NEW.physical_existence_status != 'UNVERIFIED'
          THEN RAISE(ABORT, 'THEORETICAL_REFERENCE stations must keep physical_existence_status UNVERIFIED')
        WHEN NEW.provenance_type = 'THEORETICAL_REFERENCE' AND NEW.operational_verification_status != 'UNVERIFIED'
          THEN RAISE(ABORT, 'THEORETICAL_REFERENCE stations must keep operational_verification_status UNVERIFIED')
        WHEN NEW.provenance_type = 'THEORETICAL_REFERENCE' AND NEW.is_sensor_verified = 1
          THEN RAISE(ABORT, 'THEORETICAL_REFERENCE stations cannot mark sensor as verified')
        WHEN NEW.provenance_type = 'THEORETICAL_REFERENCE' AND NEW.is_reference_offset_verified = 1
          THEN RAISE(ABORT, 'THEORETICAL_REFERENCE stations cannot mark reference offset as verified')
        WHEN NEW.provenance_type = 'THEORETICAL_REFERENCE' AND NEW.sensor_type IS NOT NULL
          THEN RAISE(ABORT, 'THEORETICAL_REFERENCE stations cannot claim a physical sensor_type')
        WHEN NEW.physical_existence_status = 'INDEPENDENTLY_VERIFIED' AND coalesce(${validPhysicalProof}, 0) != 1
          THEN RAISE(ABORT, 'INDEPENDENTLY_VERIFIED physical existence requires valid physical_verification_proof')
        WHEN NEW.provenance_type = 'VERIFIED_PHYSICAL' AND (
          NEW.physical_existence_status != 'INDEPENDENTLY_VERIFIED'
          OR coalesce(${validPhysicalProof}, 0) != 1
        )
          THEN RAISE(ABORT, 'VERIFIED_PHYSICAL station requires INDEPENDENTLY_VERIFIED status and valid physical_verification_proof')
        WHEN NEW.provenance_type = 'OPERATIONAL_PHYSICAL' AND (
          NEW.status != 'ACTIVE'
          OR NEW.physical_existence_status != 'INDEPENDENTLY_VERIFIED'
          OR NEW.operational_verification_status != 'INDEPENDENTLY_VERIFIED'
          OR NEW.is_sensor_verified != 1
          OR NEW.sensor_type IS NULL
          OR length(trim(NEW.sensor_type)) = 0
          OR coalesce(${validOperationalProof}, 0) != 1
        )
          THEN RAISE(ABORT, 'OPERATIONAL_PHYSICAL station requires ACTIVE status, verified flags, sensor_type, and valid operational telemetry proof')
        WHEN NEW.status = 'ACTIVE' AND (
          NEW.provenance_type != 'OPERATIONAL_PHYSICAL'
          OR NEW.sensor_type IS NULL
          OR length(trim(NEW.sensor_type)) = 0
          OR coalesce(${validOperationalProof}, 0) != 1
        )
          THEN RAISE(ABORT, 'ACTIVE station requires OPERATIONAL_PHYSICAL provenance, sensor_type, and valid operational telemetry proof')
        WHEN NEW.operational_verification_status = 'INDEPENDENTLY_VERIFIED' AND (
          NEW.sensor_type IS NULL
          OR length(trim(NEW.sensor_type)) = 0
          OR coalesce(${validOperationalProof}, 0) != 1
        )
          THEN RAISE(ABORT, 'INDEPENDENTLY_VERIFIED operational status requires sensor_type and valid operational telemetry proof')
        WHEN NEW.is_sensor_verified = 1 AND (
          NEW.provenance_type != 'OPERATIONAL_PHYSICAL'
          OR NEW.sensor_type IS NULL
          OR length(trim(NEW.sensor_type)) = 0
          OR coalesce(${validOperationalProof}, 0) != 1
        )
          THEN RAISE(ABORT, 'Verified sensor requires OPERATIONAL_PHYSICAL provenance, non-empty sensor_type, and valid operational telemetry proof')
        WHEN NEW.datum_verification_status = 'INDEPENDENTLY_VERIFIED' AND coalesce(${validBenchmarkProof}, 0) != 1
          THEN RAISE(ABORT, 'INDEPENDENTLY_VERIFIED datum requires valid datum_benchmark_proof')
        WHEN NEW.is_reference_offset_verified = 1 AND (
          NEW.datum_verification_status != 'INDEPENDENTLY_VERIFIED'
          OR NEW.reference_offset_meters IS NULL
          OR coalesce(${validBenchmarkProof}, 0) != 1
        )
          THEN RAISE(ABORT, 'Verified reference offset requires non-null offset, INDEPENDENTLY_VERIFIED datum, and valid datum_benchmark_proof')
  `;
}

function createHydrographicStationInvariantTriggersV3(db: DatabaseType): void {
  db.exec(`
    DROP TRIGGER IF EXISTS trg_hydrographic_stations_validate_insert;
    DROP TRIGGER IF EXISTS trg_hydrographic_stations_validate_update;

    CREATE TRIGGER IF NOT EXISTS trg_hydrographic_stations_validate_insert
    BEFORE INSERT ON hydrographic_stations
    FOR EACH ROW
    BEGIN
      SELECT CASE
        ${buildHydrographicStationV3ValidationCases(false)}
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_hydrographic_stations_validate_update
    BEFORE UPDATE ON hydrographic_stations
    FOR EACH ROW
    BEGIN
      SELECT CASE
        ${buildHydrographicStationV3ValidationCases(true)}
      END;
    END;
  `);
}

const LEGACY_THEORETICAL_REFERENCE_STATION_IDS = new Set([
  'tanger-med',
  'casablanca-port',
  'essaouira-bay',
  'agadir-port',
  'dakhla-bay',
]);

const LEGACY_FABRICATED_SENSOR_TYPE = 'Tide Gauge Sensor / Radar Telemetry';

const HYDROGRAPHIC_STATION_V3_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: 'provenance_type', ddl: "provenance_type TEXT NOT NULL DEFAULT 'UNVERIFIED_PHYSICAL'" },
  { name: 'physical_existence_status', ddl: "physical_existence_status TEXT NOT NULL DEFAULT 'UNVERIFIED'" },
  { name: 'operational_verification_status', ddl: "operational_verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED'" },
  { name: 'datum_verification_status', ddl: "datum_verification_status TEXT NOT NULL DEFAULT 'CONFIGURED'" },
  { name: 'is_reference_offset_verified', ddl: 'is_reference_offset_verified INTEGER NOT NULL DEFAULT 0' },
  { name: 'is_sensor_verified', ddl: 'is_sensor_verified INTEGER NOT NULL DEFAULT 0' },
  { name: 'physical_verification_proof', ddl: 'physical_verification_proof TEXT' },
  { name: 'datum_benchmark_proof', ddl: 'datum_benchmark_proof TEXT' },
];

function applyHydrographicIntegrityMigrationV3(db: DatabaseType): void {
  const existingCols = getTableColumnNames(db, 'hydrographic_stations');
  for (const col of HYDROGRAPHIC_STATION_V3_COLUMNS) {
    if (!existingCols.has(col.name)) {
      db.exec(`ALTER TABLE hydrographic_stations ADD COLUMN ${col.ddl};`);
    }
  }

  // Drop old V2 triggers before updating rows to ensure clean transition
  db.exec(`
    DROP TRIGGER IF EXISTS trg_hydrographic_stations_validate_insert;
    DROP TRIGGER IF EXISTS trg_hydrographic_stations_validate_update;
  `);

  const rows = db
    .prepare(
      'SELECT id, reference_offset_meters, sensor_type, status, metadata FROM hydrographic_stations'
    )
    .all() as Array<{
    id: string;
    reference_offset_meters: number | null;
    sensor_type: string | null;
    status: string;
    metadata: string | null;
  }>;

  const updateSeededStmt = db.prepare(`
    UPDATE hydrographic_stations
    SET
      provenance_type = ?,
      physical_existence_status = ?,
      operational_verification_status = ?,
      datum_verification_status = ?,
      is_reference_offset_verified = ?,
      is_sensor_verified = ?,
      datum_benchmark_proof = ?,
      reference_offset_meters = ?,
      sensor_type = ?,
      status = ?
    WHERE id = ?
  `);

  for (const row of rows) {
    let parsedMeta: unknown = undefined;
    if (typeof row.metadata === 'string' && row.metadata.trim().length > 0) {
      try {
        parsedMeta = JSON.parse(row.metadata);
      } catch {
        // Leave corrupt JSON untouched so repository corruption detection handles it explicitly
        parsedMeta = undefined;
      }
    }

    const rawProof = isPlainObject(parsedMeta) ? parsedMeta.datumBenchmarkProof : undefined;
    const hasValidProof = isValidBenchmarkProof(rawProof);
    const serializedBenchmarkProof = hasValidProof ? JSON.stringify(rawProof) : null;
    const datumVerificationStatus = hasValidProof ? 'INDEPENDENTLY_VERIFIED' : 'CONFIGURED';
    const isSeededReference = LEGACY_THEORETICAL_REFERENCE_STATION_IDS.has(row.id);

    const nextSensorType =
      row.sensor_type === LEGACY_FABRICATED_SENSOR_TYPE || isSeededReference
        ? null
        : row.sensor_type;
    const nextStatus =
      row.status === 'DECOMMISSIONED' ? 'DECOMMISSIONED' : 'INACTIVE';

    if (isSeededReference) {
      const nextOffset =
        !hasValidProof && row.reference_offset_meters === 0
          ? null
          : row.reference_offset_meters;
      updateSeededStmt.run(
        'THEORETICAL_REFERENCE',
        'UNVERIFIED',
        'UNVERIFIED',
        datumVerificationStatus,
        0,
        0,
        serializedBenchmarkProof,
        nextOffset,
        nextSensorType,
        nextStatus,
        row.id
      );
    } else {
      const isOffsetVerified =
        hasValidProof &&
        typeof row.reference_offset_meters === 'number' &&
        Number.isFinite(row.reference_offset_meters)
          ? 1
          : 0;
      updateSeededStmt.run(
        'UNVERIFIED_PHYSICAL',
        'UNVERIFIED',
        'UNVERIFIED',
        datumVerificationStatus,
        isOffsetVerified,
        0,
        serializedBenchmarkProof,
        row.reference_offset_meters,
        nextSensorType,
        nextStatus,
        row.id
      );
    }
  }

  createHydrographicStationInvariantTriggersV3(db);
}

/**
 * Schema-only rollback for Migration V3.
 * Drops the 8 V3 provenance/verification columns and restores V2 triggers.
 * Intentionally does NOT restore removed unverified legacy claims (ACTIVE status without
 * operational proof, fabricated 'Tide Gauge Sensor / Radar Telemetry' sensor_type, or
 * unverified 0.0 reference_offset_meters). All stations, observations, ingestion batches,
 * validation runs, and valid datumBenchmarkProof metadata entries are preserved.
 */
function rollbackHydrographicIntegrityMigrationV3(db: DatabaseType): void {
  db.exec(`
    DROP TRIGGER IF EXISTS trg_hydrographic_stations_validate_insert;
    DROP TRIGGER IF EXISTS trg_hydrographic_stations_validate_update;
  `);

  const existingCols = getTableColumnNames(db, 'hydrographic_stations');
  for (let i = HYDROGRAPHIC_STATION_V3_COLUMNS.length - 1; i >= 0; i--) {
    const colName = HYDROGRAPHIC_STATION_V3_COLUMNS[i].name;
    if (existingCols.has(colName)) {
      db.exec(`ALTER TABLE hydrographic_stations DROP COLUMN "${colName}";`);
    }
  }

  createHydrographicStationInvariantTriggersV2(db);
}

function applyAuthLifecycleMigrationV4(db: DatabaseType): void {
  db.exec(`
    ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('USER', 'ADMIN'));

    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      family_id TEXT NOT NULL,
      refresh_token_hash TEXT NOT NULL UNIQUE,
      previous_refresh_token_hash TEXT,
      previous_refresh_rotated_at TEXT,
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      revoked_reason TEXT,
      last_used_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_family ON auth_sessions(family_id);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_active ON auth_sessions(revoked_at, expires_at);

    CREATE TABLE IF NOT EXISTS auth_refresh_token_history (
      refresh_token_hash TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      family_id TEXT NOT NULL,
      used_at TEXT NOT NULL,
      rotated_at TEXT,
      FOREIGN KEY (session_id) REFERENCES auth_sessions (id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_auth_refresh_history_session ON auth_refresh_token_history(session_id);
  `);
}

function rollbackAuthLifecycleMigrationV4(db: DatabaseType): void {
  db.exec(`
    DROP TABLE IF EXISTS auth_refresh_token_history;
    DROP TABLE IF EXISTS auth_sessions;
    ALTER TABLE users DROP COLUMN role;
  `);
}

interface JournalTimestampTarget {
  tableName: 'fishing_sessions' | 'catch_records';
  column: 'start_time' | 'end_time' | 'caught_at' | 'created_at';
  nullable: boolean;
}

interface MetadataTimestampTarget {
  tableName: 'hydrographic_stations' | 'ingestion_batches' | 'hydrographic_observations' | 'tide_validation_runs';
  column: 'created_at' | 'updated_at';
}

const JOURNAL_TIMESTAMP_TARGETS: readonly JournalTimestampTarget[] = [
  { tableName: 'fishing_sessions', column: 'start_time', nullable: false },
  { tableName: 'fishing_sessions', column: 'end_time', nullable: true },
  { tableName: 'fishing_sessions', column: 'created_at', nullable: false },
  { tableName: 'catch_records', column: 'caught_at', nullable: false },
  { tableName: 'catch_records', column: 'created_at', nullable: false },
];

const METADATA_TIMESTAMP_TARGETS: readonly MetadataTimestampTarget[] = [
  { tableName: 'hydrographic_stations', column: 'created_at' },
  { tableName: 'hydrographic_stations', column: 'updated_at' },
  { tableName: 'ingestion_batches', column: 'created_at' },
  { tableName: 'hydrographic_observations', column: 'created_at' },
  { tableName: 'tide_validation_runs', column: 'created_at' },
];

const SQLITE_CURRENT_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/;

function normalizeSqliteCurrentTimestamp(value: string): string | null {
  if (!SQLITE_CURRENT_TIMESTAMP_REGEX.test(value)) return null;
  return parseInstantUtc(`${value.replace(' ', 'T')}Z`)?.iso ?? null;
}

function applyJournalTimestampMigrationV5(db: DatabaseType): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS journal_timestamp_normalization (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      row_id TEXT NOT NULL,
      field TEXT NOT NULL,
      original_value TEXT NOT NULL,
      normalized_value TEXT NOT NULL,
      normalized_at TEXT NOT NULL,
      UNIQUE (table_name, row_id, field)
    );

    CREATE TABLE IF NOT EXISTS journal_timestamp_ambiguities (
      table_name TEXT NOT NULL,
      row_id TEXT NOT NULL,
      field TEXT NOT NULL,
      original_value TEXT NOT NULL,
      reason TEXT NOT NULL,
      detected_at TEXT NOT NULL,
      PRIMARY KEY (table_name, row_id, field)
    );
  `);

  const insertMapping = db.prepare(`
    INSERT INTO journal_timestamp_normalization (
      table_name, row_id, field, original_value, normalized_value, normalized_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(table_name, row_id, field) DO UPDATE SET
      original_value = excluded.original_value,
      normalized_value = excluded.normalized_value,
      normalized_at = excluded.normalized_at
  `);

  const insertAmbiguity = db.prepare(`
    INSERT INTO journal_timestamp_ambiguities (
      table_name, row_id, field, original_value, reason, detected_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(table_name, row_id, field) DO UPDATE SET
      original_value = excluded.original_value,
      reason = excluded.reason,
      detected_at = excluded.detected_at
  `);

  const updateStatements = new Map<string, any>();
  const getUpdateStatement = (tableName: string, column: string): any => {
    const key = `${tableName}.${column}`;
    const existing = updateStatements.get(key);
    if (existing) return existing;
    const statement = db.prepare(
      `UPDATE ${tableName} SET ${column} = ? WHERE id = ? AND ${column} = ?`
    );
    updateStatements.set(key, statement);
    return statement;
  };

  const normalizedAt = nowUtcIso();

  const normalizeValue = (
    tableName: string,
    rowId: string,
    column: string,
    value: unknown
  ): void => {
    if (value === null || value === undefined) return;
    if (typeof value !== 'string') {
      insertAmbiguity.run(tableName, rowId, column, String(value), 'not_text', normalizedAt);
      return;
    }

    if (tableName === 'fishing_sessions' || tableName === 'catch_records') {
      const parsed = parseInstantUtc(value);
      if (!parsed) {
        insertAmbiguity.run(tableName, rowId, column, value, 'not_absolute_instant', normalizedAt);
        return;
      }
      if (parsed.iso === value) return;

      getUpdateStatement(tableName, column).run(parsed.iso, rowId, value);
      insertMapping.run(tableName, rowId, column, value, parsed.iso, normalizedAt);
      return;
    }

    if (isStorageUtcIso(value)) return;
    const normalized = normalizeSqliteCurrentTimestamp(value);
    if (!normalized || normalized === value) return;

    getUpdateStatement(tableName, column).run(normalized, rowId, value);
    insertMapping.run(tableName, rowId, column, value, normalized, normalizedAt);
  };

  for (const target of JOURNAL_TIMESTAMP_TARGETS) {
    const rows = db
      .prepare(`SELECT id, ${target.column} AS value FROM ${target.tableName}`)
      .all() as Array<{ id: string; value: string | null }>;
    for (const row of rows) {
      normalizeValue(target.tableName, row.id, target.column, row.value);
    }
  }

  for (const target of METADATA_TIMESTAMP_TARGETS) {
    const rows = db
      .prepare(`SELECT id, ${target.column} AS value FROM ${target.tableName}`)
      .all() as Array<{ id: string; value: string | null }>;
    for (const row of rows) {
      normalizeValue(target.tableName, row.id, target.column, row.value);
    }
  }

  const buildJournalTrigger = (tableName: string, operation: 'INSERT' | 'UPDATE'): string => {
    const statements = JOURNAL_TIMESTAMP_TARGETS.filter((t) => t.tableName === tableName).map((target) => {
      const nullableGuard = target.nullable ? `NEW.${target.column} IS NULL OR ` : '';
      const isUpdate = operation === 'UPDATE';
      const unchangedGuard = isUpdate ? `NEW.${target.column} = OLD.${target.column} OR ` : '';
      const resolveAmbiguity = isUpdate
        ? `
      DELETE FROM journal_timestamp_ambiguities
      WHERE table_name = '${tableName}' AND row_id = NEW.id AND field = '${target.column}'
        AND ${buildUtcIsoSqlCheck(`NEW.${target.column}`)};`
        : '';
      return `
      SELECT CASE
        WHEN NOT (${nullableGuard}${unchangedGuard}${buildUtcIsoSqlCheck(`NEW.${target.column}`)})
        THEN RAISE(ABORT, '${tableName}.${target.column} must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
      END;${resolveAmbiguity}`;
    });

    const triggerName = `trg_${tableName}_utc_timestamps_${operation.toLowerCase()}`;
    return `
    DROP TRIGGER IF EXISTS ${triggerName};
    CREATE TRIGGER ${triggerName}
    BEFORE ${operation} ON ${tableName}
    FOR EACH ROW
    BEGIN${statements.join('\n')}
    END;`;
  };

  db.exec(`
    ${buildJournalTrigger('fishing_sessions', 'INSERT')}
    ${buildJournalTrigger('fishing_sessions', 'UPDATE')}
    ${buildJournalTrigger('catch_records', 'INSERT')}
    ${buildJournalTrigger('catch_records', 'UPDATE')}
  `);
}

function rollbackJournalTimestampMigrationV5(db: DatabaseType): void {
  db.exec(`
    DROP TRIGGER IF EXISTS trg_fishing_sessions_utc_timestamps_insert;
    DROP TRIGGER IF EXISTS trg_fishing_sessions_utc_timestamps_update;
    DROP TRIGGER IF EXISTS trg_catch_records_utc_timestamps_insert;
    DROP TRIGGER IF EXISTS trg_catch_records_utc_timestamps_update;
  `);

  const restoreStatements = new Map<string, any>();
  for (const target of [...JOURNAL_TIMESTAMP_TARGETS, ...METADATA_TIMESTAMP_TARGETS]) {
    restoreStatements.set(
      `${target.tableName}.${target.column}`,
      db.prepare(
        `UPDATE ${target.tableName} SET ${target.column} = ? WHERE id = ? AND ${target.column} = ?`
      )
    );
  }

  const mappings = db
    .prepare(
      'SELECT table_name, row_id, field, original_value, normalized_value FROM journal_timestamp_normalization'
    )
    .all() as Array<{
    table_name: string;
    row_id: string;
    field: string;
    original_value: string;
    normalized_value: string;
  }>;

  for (const mapping of mappings) {
    const statement = restoreStatements.get(`${mapping.table_name}.${mapping.field}`);
    if (!statement) continue;
    statement.run(mapping.original_value, mapping.row_id, mapping.normalized_value);
  }

  db.exec(`
    DROP TABLE IF EXISTS journal_timestamp_normalization;
    DROP TABLE IF EXISTS journal_timestamp_ambiguities;
  `);
}

function buildHydrographicValidationJobsUtcCheck(expr: string): string {
  const pattern =
    "[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z";
  return `(
    ${expr} NOT GLOB '${pattern}'
    OR coalesce(strftime('%Y-%m-%dT%H:%M:%S', substr(${expr}, 1, 19)) = substr(${expr}, 1, 19), 0) != 1
  )`;
}

function buildHydrographicValidationJobsNullableUtcCheck(expr: string): string {
  return `(${expr} IS NOT NULL AND ${buildHydrographicValidationJobsUtcCheck(expr)})`;
}

function createHydrographicValidationJobsMigrationV6(db: DatabaseType): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hydrographic_validation_jobs (
      id TEXT PRIMARY KEY,
      station_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED')),
      parameters TEXT NOT NULL,
      result_id TEXT,
      error_code TEXT,
      error_message TEXT,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
      lease_token TEXT,
      worker_id TEXT,
      lease_expires_at_utc TEXT,
      created_at_utc TEXT NOT NULL,
      started_at_utc TEXT,
      completed_at_utc TEXT,
      updated_at_utc TEXT NOT NULL,
      FOREIGN KEY (station_id) REFERENCES hydrographic_stations (id) ON DELETE CASCADE,
      FOREIGN KEY (result_id) REFERENCES tide_validation_runs (id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_hydrographic_validation_jobs_status_created
      ON hydrographic_validation_jobs(status, created_at_utc, id);
    CREATE INDEX IF NOT EXISTS idx_hydrographic_validation_jobs_station
      ON hydrographic_validation_jobs(station_id, created_at_utc DESC);

    CREATE TRIGGER IF NOT EXISTS trg_hydrographic_validation_jobs_validate_insert
    BEFORE INSERT ON hydrographic_validation_jobs
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'hydrographic_validation_jobs.id must not be empty')
        WHEN length(trim(NEW.station_id)) = 0 THEN RAISE(ABORT, 'hydrographic_validation_jobs.station_id must not be empty')
        WHEN NEW.status NOT IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED')
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.status is invalid')
        WHEN json_valid(NEW.parameters) != 1 OR json_type(NEW.parameters) != 'object'
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.parameters must be a JSON object')
        WHEN typeof(NEW.attempts) != 'integer' OR NEW.attempts < 0
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.attempts must be an integer >= 0')
        WHEN typeof(NEW.max_attempts) != 'integer' OR NEW.max_attempts < 1
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.max_attempts must be an integer >= 1')
        WHEN ${buildHydrographicValidationJobsUtcCheck('NEW.created_at_utc')}
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.created_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${buildHydrographicValidationJobsNullableUtcCheck('NEW.started_at_utc')}
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.started_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${buildHydrographicValidationJobsNullableUtcCheck('NEW.completed_at_utc')}
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.completed_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${buildHydrographicValidationJobsNullableUtcCheck('NEW.lease_expires_at_utc')}
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.lease_expires_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN NEW.status = 'RUNNING' AND NEW.started_at_utc IS NULL
          THEN RAISE(ABORT, 'RUNNING jobs must have started_at_utc')
        WHEN NEW.status IN ('SUCCEEDED', 'FAILED') AND NEW.completed_at_utc IS NULL
          THEN RAISE(ABORT, 'terminal jobs must have completed_at_utc')
        WHEN NEW.status IN ('QUEUED', 'RUNNING') AND NEW.completed_at_utc IS NOT NULL
          THEN RAISE(ABORT, 'non-terminal jobs must not have completed_at_utc')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_hydrographic_validation_jobs_validate_update
    BEFORE UPDATE ON hydrographic_validation_jobs
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN length(trim(NEW.id)) = 0 THEN RAISE(ABORT, 'hydrographic_validation_jobs.id must not be empty')
        WHEN length(trim(NEW.station_id)) = 0 THEN RAISE(ABORT, 'hydrographic_validation_jobs.station_id must not be empty')
        WHEN NEW.status NOT IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED')
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.status is invalid')
        WHEN json_valid(NEW.parameters) != 1 OR json_type(NEW.parameters) != 'object'
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.parameters must be a JSON object')
        WHEN typeof(NEW.attempts) != 'integer' OR NEW.attempts < 0
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.attempts must be an integer >= 0')
        WHEN typeof(NEW.max_attempts) != 'integer' OR NEW.max_attempts < 1
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.max_attempts must be an integer >= 1')
        WHEN ${buildHydrographicValidationJobsUtcCheck('NEW.updated_at_utc')}
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.updated_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${buildHydrographicValidationJobsNullableUtcCheck('NEW.started_at_utc')}
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.started_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${buildHydrographicValidationJobsNullableUtcCheck('NEW.completed_at_utc')}
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.completed_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${buildHydrographicValidationJobsNullableUtcCheck('NEW.lease_expires_at_utc')}
          THEN RAISE(ABORT, 'hydrographic_validation_jobs.lease_expires_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN NEW.status = 'RUNNING' AND NEW.started_at_utc IS NULL
          THEN RAISE(ABORT, 'RUNNING jobs must have started_at_utc')
        WHEN NEW.status IN ('SUCCEEDED', 'FAILED') AND NEW.completed_at_utc IS NULL
          THEN RAISE(ABORT, 'terminal jobs must have completed_at_utc')
        WHEN NEW.status IN ('QUEUED', 'RUNNING') AND NEW.completed_at_utc IS NOT NULL
          THEN RAISE(ABORT, 'non-terminal jobs must not have completed_at_utc')
      END;
    END;
  `);
}

function rollbackHydrographicValidationJobsMigrationV6(db: DatabaseType): void {
  db.exec(`
    DROP TRIGGER IF EXISTS trg_hydrographic_validation_jobs_validate_insert;
    DROP TRIGGER IF EXISTS trg_hydrographic_validation_jobs_validate_update;
    DROP INDEX IF EXISTS idx_hydrographic_validation_jobs_station;
    DROP INDEX IF EXISTS idx_hydrographic_validation_jobs_status_created;
    DROP TABLE IF EXISTS hydrographic_validation_jobs;
  `);
}

export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 1,
    name: 'baseline_schema',
    up: createBaselineSchemaV1,
    rollbackMode: 'NONE',
  },
  {
    version: 2,
    name: 'schema_invariant_triggers',
    up: createSchemaInvariantTriggersV2,
    rollbackMode: 'NONE',
  },
  {
    version: 3,
    name: 'hydrographic_station_provenance_integrity',
    up: applyHydrographicIntegrityMigrationV3,
    down: rollbackHydrographicIntegrityMigrationV3,
    rollbackMode: 'SCHEMA_ONLY',
    rollbackWarning:
      'Migration V3 rollback is SCHEMA_ONLY and NOT a full data restoration. V3 columns are dropped and V2 triggers are restored, ' +
      'while reconciled data transformations remain in place: unverified legacy ACTIVE status, fabricated ' +
      '"Tide Gauge Sensor / Radar Telemetry" sensor_type, and unverified 0.0 reference_offset_meters are intentionally NOT restored. ' +
      'All stations, observations, ingestion batches, validation runs, and valid datumBenchmarkProof metadata are preserved.',
  },
  {
    version: 4,
    name: 'auth_lifecycle_rbac',
    up: applyAuthLifecycleMigrationV4,
    down: rollbackAuthLifecycleMigrationV4,
    rollbackMode: 'SCHEMA_ONLY',
    rollbackWarning:
      'Migration V4 rollback is SCHEMA_ONLY: auth_sessions and auth_refresh_token_history are dropped and users.role is removed. ' +
      'Revocation state and refresh token history are intentionally NOT restored; user accounts and application data are preserved.',
  },
  {
    version: 5,
    name: 'journal_utc_normalization_and_triggers',
    up: applyJournalTimestampMigrationV5,
    down: rollbackJournalTimestampMigrationV5,
    rollbackMode: 'FULL_DATA_AND_SCHEMA',
    rollbackWarning:
      'Migration V5 rollback restores journal and metadata timestamp values recorded in journal_timestamp_normalization, removes the UTC triggers, and drops the normalization/ambiguity audit tables. Rows quarantined in journal_timestamp_ambiguities are not modified by V5 and therefore have nothing to restore.',
  },
  {
    version: 6,
    name: 'hydrographic_async_validation_jobs',
    up: createHydrographicValidationJobsMigrationV6,
    down: rollbackHydrographicValidationJobsMigrationV6,
    rollbackMode: 'SCHEMA_ONLY',
    rollbackWarning:
       'Migration V6 rollback is SCHEMA_ONLY and drops the hydrographic_validation_jobs table and all queued/running/succeeded/failed job history rows. ' +
        'Job history is NOT restored. Existing tide_validation_runs, hydrographic_stations, hydrographic_observations and ingestion data are preserved.',
   },
   {
     version: 7,
     name: 'journal_idempotency',
     up: createIdempotencyMigrationV7,
     down: rollbackIdempotencyMigrationV7,
     rollbackMode: 'FULL_DATA_AND_SCHEMA',
   },
   {
     version: 8,
     name: 'encyclopedia_taxonomy_discovery',
     up: createEncyclopediaTaxonomyMigrationV8,
     down: rollbackEncyclopediaTaxonomyMigrationV8,
     rollbackMode: 'SCHEMA_ONLY',
     rollbackWarning:
       'Migration V8 rollback is SCHEMA_ONLY and irreversibly drops the 5 taxonomy_* tables (taxonomy_review_events, taxonomy_candidate_names, taxonomy_source_records, taxonomy_candidates, taxonomy_sources), their indexes, and their triggers. ' +
       'All pending/approved/rejected/duplicate/withdrawn candidates, external source snapshots, multilingual candidate names, and immutable review audit events are permanently deleted and NOT restored. ' +
       'Existing fish_species catalog rows remain intact (losing only their link to taxonomic provenance/attribution) and all V1-V7 user, journal, and hydrographic data are preserved.',
   },
   {
     version: 9,
     name: 'taxonomy_published_species_fk_restrict',
     up: applyPublishedSpeciesFkRestrictMigrationV9,
     rollbackMode: 'NONE',
     requiresForeignKeysDisabled: true,
   },
 ];

function createIdempotencyMigrationV7(db: DatabaseType): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      response_status INTEGER NOT NULL,
      response_body TEXT NOT NULL,
      created_at_utc TEXT NOT NULL,
      expires_at_utc TEXT NOT NULL,
      CONSTRAINT uq_idempotency_user_operation_key UNIQUE (user_id, operation, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys(expires_at_utc);
  `);
}

function rollbackIdempotencyMigrationV7(db: DatabaseType): void {
  db.exec('DROP TABLE IF EXISTS idempotency_keys;');
}

function createEncyclopediaTaxonomyMigrationV8(db: DatabaseType): void {
  const utcCheck = (expr: string) => `NOT ${buildUtcIsoSqlCheck(expr)}`;
  const nullableUtcCheck = (expr: string) => `(${expr} IS NOT NULL AND NOT ${buildUtcIsoSqlCheck(expr)})`;

  db.exec(`
    CREATE TABLE IF NOT EXISTS taxonomy_sources (
      id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
      display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
      provider_kind TEXT NOT NULL CHECK (provider_kind IN ('REST_API', 'BATCH_CSV', 'BATCH_PARQUET')),
      base_url TEXT,
      documentation_url TEXT NOT NULL CHECK (length(trim(documentation_url)) > 0),
      license_identifier TEXT NOT NULL CHECK (length(trim(license_identifier)) > 0),
      commercial_use_allowed INTEGER NOT NULL DEFAULT 0 CHECK (commercial_use_allowed IN (0, 1)),
      redistribution_policy TEXT NOT NULL CHECK (length(trim(redistribution_policy)) > 0),
      attribution_template TEXT NOT NULL CHECK (length(trim(attribution_template)) > 0),
      is_enabled INTEGER NOT NULL DEFAULT 0 CHECK (is_enabled IN (0, 1)),
      cache_ttl_seconds INTEGER NOT NULL DEFAULT 604800 CHECK (cache_ttl_seconds >= 0),
      last_snapshot_version TEXT,
      last_synced_at_utc TEXT,
      created_at_utc TEXT NOT NULL,
      updated_at_utc TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_taxonomy_sources_enabled
      ON taxonomy_sources(is_enabled, provider_kind);

    CREATE TABLE IF NOT EXISTS taxonomy_candidates (
      id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
      status TEXT NOT NULL DEFAULT 'PENDING_REVIEW'
        CHECK (status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'DUPLICATE', 'PUBLISHED', 'WITHDRAWN')),
      canonical_scientific_name TEXT NOT NULL CHECK (length(trim(canonical_scientific_name)) > 0),
      scientific_name_key TEXT NOT NULL CHECK (length(trim(scientific_name_key)) > 0),
      scientific_authority TEXT,
      taxonomic_rank TEXT,
      taxonomic_status TEXT NOT NULL DEFAULT 'UNKNOWN'
        CHECK (taxonomic_status IN ('ACCEPTED', 'SYNONYM', 'UNACCEPTED', 'TAXON_INQUIRENDUM', 'UNKNOWN')),
      accepted_scientific_name TEXT,
      primary_source_id TEXT REFERENCES taxonomy_sources(id) ON DELETE RESTRICT,
      primary_external_id TEXT,
      classification_json TEXT
        CHECK (classification_json IS NULL OR (json_valid(classification_json) = 1 AND json_type(classification_json) = 'object')),
      environment_flags_json TEXT
        CHECK (environment_flags_json IS NULL OR (json_valid(environment_flags_json) = 1 AND json_type(environment_flags_json) = 'object')),
      match_score REAL NOT NULL DEFAULT 0 CHECK (match_score >= 0 AND match_score <= 100),
      match_breakdown_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(match_breakdown_json) = 1 AND json_type(match_breakdown_json) = 'object'),
      has_provider_conflict INTEGER NOT NULL DEFAULT 0 CHECK (has_provider_conflict IN (0, 1)),
      conflict_flags_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(conflict_flags_json) = 1 AND json_type(conflict_flags_json) = 'array'),
      editorial_draft_json TEXT
        CHECK (editorial_draft_json IS NULL OR (json_valid(editorial_draft_json) = 1 AND json_type(editorial_draft_json) = 'object')),
      published_species_id TEXT REFERENCES fish_species(id) ON DELETE SET NULL,
      duplicate_of_candidate_id TEXT REFERENCES taxonomy_candidates(id) ON DELETE RESTRICT,
      duplicate_of_species_id TEXT REFERENCES fish_species(id) ON DELETE RESTRICT,
      decision_reason_code TEXT,
      decision_note TEXT,
      decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      decided_at_utc TEXT,
      published_at_utc TEXT,
      withdrawn_at_utc TEXT,
      row_version INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
      created_at_utc TEXT NOT NULL,
      updated_at_utc TEXT NOT NULL,
      CHECK (duplicate_of_candidate_id IS NULL OR duplicate_of_candidate_id != id),
      CHECK (
        status != 'DUPLICATE'
        OR (
          (duplicate_of_candidate_id IS NOT NULL AND duplicate_of_species_id IS NULL)
          OR (duplicate_of_candidate_id IS NULL AND duplicate_of_species_id IS NOT NULL)
        )
      ),
      CHECK (
        status != 'PUBLISHED'
        OR (published_species_id IS NOT NULL AND published_at_utc IS NOT NULL)
      ),
      CHECK (
        status != 'WITHDRAWN'
        OR withdrawn_at_utc IS NOT NULL
      )
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_taxonomy_candidates_active_published_species
      ON taxonomy_candidates(published_species_id)
      WHERE status = 'PUBLISHED' AND published_species_id IS NOT NULL;

    CREATE UNIQUE INDEX IF NOT EXISTS uq_taxonomy_candidates_primary_ext
      ON taxonomy_candidates(primary_source_id, primary_external_id)
      WHERE primary_source_id IS NOT NULL
        AND primary_external_id IS NOT NULL
        AND status NOT IN ('REJECTED', 'DUPLICATE', 'WITHDRAWN');

    CREATE INDEX IF NOT EXISTS idx_taxonomy_candidates_review_queue
      ON taxonomy_candidates(status, has_provider_conflict DESC, match_score DESC, updated_at_utc DESC);

    CREATE INDEX IF NOT EXISTS idx_taxonomy_candidates_sci_key
      ON taxonomy_candidates(scientific_name_key);

    CREATE INDEX IF NOT EXISTS idx_taxonomy_candidates_ext
      ON taxonomy_candidates(primary_source_id, primary_external_id);

    CREATE INDEX IF NOT EXISTS idx_taxonomy_candidates_published_species
      ON taxonomy_candidates(published_species_id);

    CREATE TABLE IF NOT EXISTS taxonomy_source_records (
      id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
      source_id TEXT NOT NULL REFERENCES taxonomy_sources(id) ON DELETE RESTRICT,
      candidate_id TEXT REFERENCES taxonomy_candidates(id) ON DELETE SET NULL,
      external_id TEXT NOT NULL CHECK (length(trim(external_id)) > 0),
      external_lsid_or_uri TEXT,
      valid_external_id TEXT,
      external_status TEXT,
      external_scientific_name TEXT NOT NULL CHECK (length(trim(external_scientific_name)) > 0),
      external_authority TEXT,
      source_modified_at TEXT,
      snapshot_version TEXT,
      normalized_payload_json TEXT NOT NULL
        CHECK (json_valid(normalized_payload_json) = 1 AND json_type(normalized_payload_json) = 'object'),
      payload_sha256 TEXT NOT NULL
        CHECK (length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^0-9a-fA-F]*'),
      attribution_text TEXT NOT NULL CHECK (length(trim(attribution_text)) > 0),
      fetched_at_utc TEXT NOT NULL,
      expires_at_utc TEXT,
      is_stale INTEGER NOT NULL DEFAULT 0 CHECK (is_stale IN (0, 1)),
      CONSTRAINT uq_tsr_source_ext_sha256 UNIQUE (source_id, external_id, payload_sha256)
    );

    CREATE INDEX IF NOT EXISTS idx_tsr_source_ext_fetched
      ON taxonomy_source_records(source_id, external_id, fetched_at_utc DESC);

    CREATE INDEX IF NOT EXISTS idx_tsr_candidate
      ON taxonomy_source_records(candidate_id);

    CREATE INDEX IF NOT EXISTS idx_tsr_expires
      ON taxonomy_source_records(expires_at_utc);

    CREATE INDEX IF NOT EXISTS idx_tsr_valid_ext
      ON taxonomy_source_records(source_id, valid_external_id);

    CREATE TABLE IF NOT EXISTS taxonomy_candidate_names (
      id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
      candidate_id TEXT NOT NULL REFERENCES taxonomy_candidates(id) ON DELETE CASCADE,
      source_record_id TEXT REFERENCES taxonomy_source_records(id) ON DELETE SET NULL,
      name_type TEXT NOT NULL
        CHECK (name_type IN ('SCIENTIFIC_ACCEPTED', 'SCIENTIFIC_SYNONYM', 'SCIENTIFIC_OTHER', 'VERNACULAR')),
      language_tag TEXT NOT NULL CHECK (length(trim(language_tag)) > 0),
      script TEXT NOT NULL CHECK (script IN ('LATN', 'ARAB', 'MIXED', 'OTHER')),
      region_scope TEXT,
      raw_name TEXT NOT NULL CHECK (length(trim(raw_name)) > 0),
      normalized_name TEXT NOT NULL CHECK (length(trim(normalized_name)) > 0),
      search_key TEXT NOT NULL CHECK (length(trim(search_key)) > 0),
      translit_key TEXT,
      is_preferred INTEGER NOT NULL DEFAULT 0 CHECK (is_preferred IN (0, 1)),
      provenance_origin TEXT NOT NULL
        CHECK (provenance_origin IN ('EXTERNAL_SOURCE', 'EDITORIAL_CURATED')),
      created_at_utc TEXT NOT NULL,
      CONSTRAINT uq_tcn_candidate_type_lang_norm_origin
        UNIQUE (candidate_id, name_type, language_tag, normalized_name, provenance_origin)
    );

    CREATE INDEX IF NOT EXISTS idx_tcn_candidate
      ON taxonomy_candidate_names(candidate_id);

    CREATE INDEX IF NOT EXISTS idx_tcn_search_key
      ON taxonomy_candidate_names(search_key, language_tag);

    CREATE INDEX IF NOT EXISTS idx_tcn_translit_key
      ON taxonomy_candidate_names(translit_key)
      WHERE translit_key IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_tcn_normalized_name
      ON taxonomy_candidate_names(normalized_name);

    CREATE INDEX IF NOT EXISTS idx_tcn_source_record
      ON taxonomy_candidate_names(source_record_id);

    CREATE INDEX IF NOT EXISTS idx_tcn_candidate_lang_search_key
      ON taxonomy_candidate_names(candidate_id, language_tag, search_key);

    CREATE INDEX IF NOT EXISTS idx_fish_species_scientific_name_nocase
      ON fish_species(scientific_name COLLATE NOCASE);

    CREATE INDEX IF NOT EXISTS idx_fish_species_common_name_nocase
      ON fish_species(common_name COLLATE NOCASE);

    CREATE INDEX IF NOT EXISTS idx_fish_species_moroccan_name_nocase
      ON fish_species(moroccan_name COLLATE NOCASE)
      WHERE moroccan_name IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_fish_species_category_names
      ON fish_species(category, id, scientific_name, common_name, moroccan_name);

    CREATE TABLE IF NOT EXISTS taxonomy_review_events (
      id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
      candidate_id TEXT NOT NULL REFERENCES taxonomy_candidates(id) ON DELETE RESTRICT,
      event_type TEXT NOT NULL
        CHECK (event_type IN (
          'CREATED',
          'SOURCE_REFRESHED',
          'RESCORED',
          'APPROVED',
          'REJECTED',
          'MARKED_DUPLICATE',
          'PUBLISHED',
          'WITHDRAWN',
          'REOPENED_FOR_REVIEW',
          'EDITORIAL_DRAFT_UPDATED'
        )),
      from_status TEXT
        CHECK (from_status IS NULL OR from_status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'DUPLICATE', 'PUBLISHED', 'WITHDRAWN')),
      to_status TEXT NOT NULL
        CHECK (to_status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'DUPLICATE', 'PUBLISHED', 'WITHDRAWN')),
      actor_type TEXT NOT NULL CHECK (actor_type IN ('ADMIN_USER', 'SYSTEM_INGEST')),
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_role_snapshot TEXT,
      reason_code TEXT,
      note TEXT,
      published_species_id TEXT,
      duplicate_target_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(metadata_json) = 1 AND json_type(metadata_json) = 'object'),
      request_id TEXT,
      created_at_utc TEXT NOT NULL,
      CHECK (
        (event_type = 'CREATED' AND from_status IS NULL)
        OR (event_type != 'CREATED' AND from_status IS NOT NULL)
      )
    );

    CREATE INDEX IF NOT EXISTS idx_tre_candidate_created
      ON taxonomy_review_events(candidate_id, created_at_utc ASC, id ASC);

    CREATE INDEX IF NOT EXISTS idx_tre_actor
      ON taxonomy_review_events(actor_user_id, created_at_utc DESC);

    CREATE INDEX IF NOT EXISTS idx_tre_event_type
      ON taxonomy_review_events(event_type, created_at_utc DESC);

    -- Validation triggers for UTC timestamps and domain invariants
    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_sources_validate_insert
    BEFORE INSERT ON taxonomy_sources
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN ${nullableUtcCheck('NEW.last_synced_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_sources.last_synced_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${utcCheck('NEW.created_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_sources.created_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${utcCheck('NEW.updated_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_sources.updated_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_sources_validate_update
    BEFORE UPDATE ON taxonomy_sources
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN ${nullableUtcCheck('NEW.last_synced_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_sources.last_synced_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${utcCheck('NEW.created_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_sources.created_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${utcCheck('NEW.updated_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_sources.updated_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_candidates_validate_insert
    BEFORE INSERT ON taxonomy_candidates
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN ${utcCheck('NEW.created_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.created_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${utcCheck('NEW.updated_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.updated_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.decided_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.decided_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.published_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.published_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.withdrawn_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.withdrawn_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN typeof(NEW.match_score) NOT IN ('integer', 'real') OR abs(NEW.match_score) >= 1e308
          THEN RAISE(ABORT, 'taxonomy_candidates.match_score must be finite')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_candidates_validate_update
    BEFORE UPDATE ON taxonomy_candidates
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN ${utcCheck('NEW.created_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.created_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${utcCheck('NEW.updated_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.updated_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.decided_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.decided_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.published_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.published_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.withdrawn_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.withdrawn_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN typeof(NEW.match_score) NOT IN ('integer', 'real') OR abs(NEW.match_score) >= 1e308
          THEN RAISE(ABORT, 'taxonomy_candidates.match_score must be finite')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_source_records_validate_insert
    BEFORE INSERT ON taxonomy_source_records
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN ${utcCheck('NEW.fetched_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_source_records.fetched_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.expires_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_source_records.expires_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_source_records_validate_update
    BEFORE UPDATE ON taxonomy_source_records
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN ${utcCheck('NEW.fetched_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_source_records.fetched_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.expires_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_source_records.expires_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_candidate_names_validate_insert
    BEFORE INSERT ON taxonomy_candidate_names
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN ${utcCheck('NEW.created_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidate_names.created_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_candidate_names_validate_update
    BEFORE UPDATE ON taxonomy_candidate_names
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN ${utcCheck('NEW.created_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidate_names.created_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
      END;
    END;

    -- Append-only audit triggers for taxonomy_review_events
    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_review_events_validate_insert
    BEFORE INSERT ON taxonomy_review_events
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN ${utcCheck('NEW.created_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_review_events.created_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN NEW.actor_type = 'ADMIN_USER' AND NEW.actor_user_id IS NULL
          THEN RAISE(ABORT, 'taxonomy_review_events.actor_user_id is required when actor_type is ADMIN_USER')
        WHEN NEW.event_type IN ('REJECTED', 'MARKED_DUPLICATE', 'WITHDRAWN')
          AND (NEW.reason_code IS NULL OR length(trim(NEW.reason_code)) = 0)
          THEN RAISE(ABORT, 'taxonomy_review_events.reason_code is required for REJECTED, MARKED_DUPLICATE, and WITHDRAWN events')
      END;
    END;

    -- Controlled exception: allow ON DELETE SET NULL on actor_user_id ONLY when the referenced
    -- user account no longer exists and all other columns remain strictly unchanged.
    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_review_events_immutable_update
    BEFORE UPDATE ON taxonomy_review_events
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN NOT (
          OLD.actor_user_id IS NOT NULL
          AND NEW.actor_user_id IS NULL
          AND NEW.id IS OLD.id
          AND NEW.candidate_id IS OLD.candidate_id
          AND NEW.event_type IS OLD.event_type
          AND NEW.from_status IS OLD.from_status
          AND NEW.to_status IS OLD.to_status
          AND NEW.actor_type IS OLD.actor_type
          AND NEW.actor_role_snapshot IS OLD.actor_role_snapshot
          AND NEW.reason_code IS OLD.reason_code
          AND NEW.note IS OLD.note
          AND NEW.published_species_id IS OLD.published_species_id
          AND NEW.duplicate_target_id IS OLD.duplicate_target_id
          AND NEW.metadata_json IS OLD.metadata_json
          AND NEW.request_id IS OLD.request_id
          AND NEW.created_at_utc IS OLD.created_at_utc
          AND NOT EXISTS (SELECT 1 FROM users WHERE id = OLD.actor_user_id)
        )
        THEN RAISE(ABORT, 'taxonomy_review_events is immutable and cannot be updated')
      END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_taxonomy_review_events_immutable_delete
    BEFORE DELETE ON taxonomy_review_events
    FOR EACH ROW
    BEGIN
      SELECT RAISE(ABORT, 'taxonomy_review_events is immutable and cannot be deleted');
    END;
  `);

  // Idempotent seed for the 3 institutional taxonomy sources.
  // FishBase MUST remain disabled (is_enabled = 0) and non-commercial (commercial_use_allowed = 0).
  const seededAt = nowUtcIso();
  const insertSource = db.prepare(`
    INSERT OR IGNORE INTO taxonomy_sources (
      id,
      display_name,
      provider_kind,
      base_url,
      documentation_url,
      license_identifier,
      commercial_use_allowed,
      redistribution_policy,
      attribution_template,
      is_enabled,
      cache_ttl_seconds,
      last_snapshot_version,
      last_synced_at_utc,
      created_at_utc,
      updated_at_utc
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
  `);

  insertSource.run(
    'worms',
    'World Register of Marine Species',
    'REST_API',
    'https://www.marinespecies.org/rest',
    'https://www.marinespecies.org/rest/',
    'CC-BY',
    1,
    'On-demand lookup and caching of inspected taxa only; full database redistribution or mirroring is prohibited without prior written consent from VLIZ.',
    'WoRMS Editorial Board. World Register of Marine Species. Available from https://www.marinespecies.org at VLIZ. Accessed {accessDate}. AphiaID: {externalId}.',
    0,
    604800,
    seededAt,
    seededAt
  );

  insertSource.run(
    'fao-asfis',
    'FAO ASFIS List of Species for Fishery Statistics Purposes',
    'BATCH_CSV',
    'https://www.fao.org/fishery/static/ASFIS',
    'https://www.fao.org/fishery/collection/asfis/en',
    'CC-BY-4.0',
    1,
    'Periodic versioned batch import of ASFIS CSV snapshots under FAO Database Terms of Use; no promotional or misleading endorsement implied.',
    'FAO. ASFIS List of Species for Fishery Statistics Purposes (version {snapshotVersion}). Code: {externalId}.',
    0,
    2592000,
    seededAt,
    seededAt
  );

  insertSource.run(
    'fishbase',
    'FishBase',
    'BATCH_PARQUET',
    'https://fishbase.ropensci.org/fishbase',
    'https://www.fishbase.se/',
    'CC-BY-NC-4.0',
    0,
    'Non-commercial license (CC-BY-NC 4.0); disabled by default until written commercial authorization and exact snapshot terms are confirmed with FishBase.',
    'Froese, R. and D. Pauly. Editors. FishBase. World Wide Web electronic publication. SpecCode: {externalId}.',
    0,
    2592000,
    seededAt,
    seededAt
  );
}

function rollbackEncyclopediaTaxonomyMigrationV8(db: DatabaseType): void {
  db.exec(`
    DROP TRIGGER IF EXISTS trg_taxonomy_review_events_immutable_delete;
    DROP TRIGGER IF EXISTS trg_taxonomy_review_events_immutable_update;
    DROP TRIGGER IF EXISTS trg_taxonomy_review_events_validate_insert;
    DROP TRIGGER IF EXISTS trg_taxonomy_candidate_names_validate_update;
    DROP TRIGGER IF EXISTS trg_taxonomy_candidate_names_validate_insert;
    DROP TRIGGER IF EXISTS trg_taxonomy_source_records_validate_update;
    DROP TRIGGER IF EXISTS trg_taxonomy_source_records_validate_insert;
    DROP TRIGGER IF EXISTS trg_taxonomy_candidates_validate_update;
    DROP TRIGGER IF EXISTS trg_taxonomy_candidates_validate_insert;
    DROP TRIGGER IF EXISTS trg_taxonomy_sources_validate_update;
    DROP TRIGGER IF EXISTS trg_taxonomy_sources_validate_insert;

    DROP INDEX IF EXISTS idx_tre_event_type;
    DROP INDEX IF EXISTS idx_tre_actor;
    DROP INDEX IF EXISTS idx_tre_candidate_created;
    DROP TABLE IF EXISTS taxonomy_review_events;

    DROP INDEX IF EXISTS idx_fish_species_category_names;
    DROP INDEX IF EXISTS idx_fish_species_moroccan_name_nocase;
    DROP INDEX IF EXISTS idx_fish_species_common_name_nocase;
    DROP INDEX IF EXISTS idx_fish_species_scientific_name_nocase;

    DROP INDEX IF EXISTS idx_tcn_candidate_lang_search_key;
    DROP INDEX IF EXISTS idx_tcn_source_record;
    DROP INDEX IF EXISTS idx_tcn_normalized_name;
    DROP INDEX IF EXISTS idx_tcn_translit_key;
    DROP INDEX IF EXISTS idx_tcn_search_key;
    DROP INDEX IF EXISTS idx_tcn_candidate;
    DROP TABLE IF EXISTS taxonomy_candidate_names;

    DROP INDEX IF EXISTS idx_tsr_valid_ext;
    DROP INDEX IF EXISTS idx_tsr_expires;
    DROP INDEX IF EXISTS idx_tsr_candidate;
    DROP INDEX IF EXISTS idx_tsr_source_ext_fetched;
    DROP TABLE IF EXISTS taxonomy_source_records;

    DROP INDEX IF EXISTS idx_taxonomy_candidates_published_species;
    DROP INDEX IF EXISTS idx_taxonomy_candidates_ext;
    DROP INDEX IF EXISTS idx_taxonomy_candidates_sci_key;
    DROP INDEX IF EXISTS idx_taxonomy_candidates_review_queue;
    DROP INDEX IF EXISTS uq_taxonomy_candidates_primary_ext;
    DROP INDEX IF EXISTS uq_taxonomy_candidates_active_published_species;
    DROP TABLE IF EXISTS taxonomy_candidates;

    DROP INDEX IF EXISTS idx_taxonomy_sources_enabled;
    DROP TABLE IF EXISTS taxonomy_sources;
  `);
}

function applyPublishedSpeciesFkRestrictMigrationV9(db: DatabaseType): void {
  const utcCheck = (expr: string) => `NOT ${buildUtcIsoSqlCheck(expr)}`;
  const nullableUtcCheck = (expr: string) => `(${expr} IS NOT NULL AND NOT ${buildUtcIsoSqlCheck(expr)})`;

  const columns = [
    'id',
    'status',
    'canonical_scientific_name',
    'scientific_name_key',
    'scientific_authority',
    'taxonomic_rank',
    'taxonomic_status',
    'accepted_scientific_name',
    'primary_source_id',
    'primary_external_id',
    'classification_json',
    'environment_flags_json',
    'match_score',
    'match_breakdown_json',
    'has_provider_conflict',
    'conflict_flags_json',
    'editorial_draft_json',
    'published_species_id',
    'duplicate_of_candidate_id',
    'duplicate_of_species_id',
    'decision_reason_code',
    'decision_note',
    'decided_by_user_id',
    'decided_at_utc',
    'published_at_utc',
    'withdrawn_at_utc',
    'row_version',
    'created_at_utc',
    'updated_at_utc',
  ].join(', ');

  db.exec(`
    CREATE TABLE taxonomy_candidates_v9 (
      id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
      status TEXT NOT NULL DEFAULT 'PENDING_REVIEW'
        CHECK (status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'DUPLICATE', 'PUBLISHED', 'WITHDRAWN')),
      canonical_scientific_name TEXT NOT NULL CHECK (length(trim(canonical_scientific_name)) > 0),
      scientific_name_key TEXT NOT NULL CHECK (length(trim(scientific_name_key)) > 0),
      scientific_authority TEXT,
      taxonomic_rank TEXT,
      taxonomic_status TEXT NOT NULL DEFAULT 'UNKNOWN'
        CHECK (taxonomic_status IN ('ACCEPTED', 'SYNONYM', 'UNACCEPTED', 'TAXON_INQUIRENDUM', 'UNKNOWN')),
      accepted_scientific_name TEXT,
      primary_source_id TEXT REFERENCES taxonomy_sources(id) ON DELETE RESTRICT,
      primary_external_id TEXT,
      classification_json TEXT
        CHECK (classification_json IS NULL OR (json_valid(classification_json) = 1 AND json_type(classification_json) = 'object')),
      environment_flags_json TEXT
        CHECK (environment_flags_json IS NULL OR (json_valid(environment_flags_json) = 1 AND json_type(environment_flags_json) = 'object')),
      match_score REAL NOT NULL DEFAULT 0 CHECK (match_score >= 0 AND match_score <= 100),
      match_breakdown_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(match_breakdown_json) = 1 AND json_type(match_breakdown_json) = 'object'),
      has_provider_conflict INTEGER NOT NULL DEFAULT 0 CHECK (has_provider_conflict IN (0, 1)),
      conflict_flags_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(conflict_flags_json) = 1 AND json_type(conflict_flags_json) = 'array'),
      editorial_draft_json TEXT
        CHECK (editorial_draft_json IS NULL OR (json_valid(editorial_draft_json) = 1 AND json_type(editorial_draft_json) = 'object')),
      published_species_id TEXT REFERENCES fish_species(id) ON DELETE RESTRICT,
      duplicate_of_candidate_id TEXT REFERENCES taxonomy_candidates(id) ON DELETE RESTRICT,
      duplicate_of_species_id TEXT REFERENCES fish_species(id) ON DELETE RESTRICT,
      decision_reason_code TEXT,
      decision_note TEXT,
      decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      decided_at_utc TEXT,
      published_at_utc TEXT,
      withdrawn_at_utc TEXT,
      row_version INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
      created_at_utc TEXT NOT NULL,
      updated_at_utc TEXT NOT NULL,
      CHECK (duplicate_of_candidate_id IS NULL OR duplicate_of_candidate_id != id),
      CHECK (
        status != 'DUPLICATE'
        OR (
          (duplicate_of_candidate_id IS NOT NULL AND duplicate_of_species_id IS NULL)
          OR (duplicate_of_candidate_id IS NULL AND duplicate_of_species_id IS NOT NULL)
        )
      ),
      CHECK (
        status != 'PUBLISHED'
        OR (published_species_id IS NOT NULL AND published_at_utc IS NOT NULL)
      ),
      CHECK (
        status != 'WITHDRAWN'
        OR withdrawn_at_utc IS NOT NULL
      )
    );

    INSERT INTO taxonomy_candidates_v9 (${columns})
    SELECT ${columns} FROM taxonomy_candidates;

    DROP TABLE taxonomy_candidates;

    ALTER TABLE taxonomy_candidates_v9 RENAME TO taxonomy_candidates;

    CREATE UNIQUE INDEX uq_taxonomy_candidates_active_published_species
      ON taxonomy_candidates(published_species_id)
      WHERE status = 'PUBLISHED' AND published_species_id IS NOT NULL;

    CREATE UNIQUE INDEX uq_taxonomy_candidates_primary_ext
      ON taxonomy_candidates(primary_source_id, primary_external_id)
      WHERE primary_source_id IS NOT NULL
        AND primary_external_id IS NOT NULL
        AND status NOT IN ('REJECTED', 'DUPLICATE', 'WITHDRAWN');

    CREATE INDEX idx_taxonomy_candidates_review_queue
      ON taxonomy_candidates(status, has_provider_conflict DESC, match_score DESC, updated_at_utc DESC);

    CREATE INDEX idx_taxonomy_candidates_sci_key
      ON taxonomy_candidates(scientific_name_key);

    CREATE INDEX idx_taxonomy_candidates_ext
      ON taxonomy_candidates(primary_source_id, primary_external_id);

    CREATE INDEX idx_taxonomy_candidates_published_species
      ON taxonomy_candidates(published_species_id);

    CREATE TRIGGER trg_taxonomy_candidates_validate_insert
    BEFORE INSERT ON taxonomy_candidates
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN ${utcCheck('NEW.created_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.created_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${utcCheck('NEW.updated_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.updated_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.decided_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.decided_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.published_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.published_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.withdrawn_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.withdrawn_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN typeof(NEW.match_score) NOT IN ('integer', 'real') OR abs(NEW.match_score) >= 1e308
          THEN RAISE(ABORT, 'taxonomy_candidates.match_score must be finite')
      END;
    END;

    CREATE TRIGGER trg_taxonomy_candidates_validate_update
    BEFORE UPDATE ON taxonomy_candidates
    FOR EACH ROW
    BEGIN
      SELECT CASE
        WHEN OLD.published_species_id IS NOT NULL
          AND NEW.published_species_id IS NOT OLD.published_species_id
          THEN RAISE(ABORT, 'taxonomy_candidates.published_species_id is permanent once set and cannot be cleared or replaced')
        WHEN ${utcCheck('NEW.created_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.created_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${utcCheck('NEW.updated_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.updated_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.decided_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.decided_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.published_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.published_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN ${nullableUtcCheck('NEW.withdrawn_at_utc')}
          THEN RAISE(ABORT, 'taxonomy_candidates.withdrawn_at_utc must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
        WHEN typeof(NEW.match_score) NOT IN ('integer', 'real') OR abs(NEW.match_score) >= 1e308
          THEN RAISE(ABORT, 'taxonomy_candidates.match_score must be finite')
      END;
    END;
  `);
}

function listUserTables(db: DatabaseType): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

function getTableColumnNames(db: DatabaseType, tableName: string): Set<string> {
  const escaped = tableName.replace(/"/g, '""');
  const rows = db.prepare(`PRAGMA table_info("${escaped}")`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function validateExistingBaselineTables(db: DatabaseType, existingTables: readonly string[], currentVersion: number, targetVersion: number): number {
  let matchedBaselineCount = 0;
  for (const tableName of existingTables) {
    const requiredCols = BASELINE_TABLE_REQUIRED_COLUMNS[tableName];
    if (!requiredCols) {
      continue;
    }
    matchedBaselineCount++;
    const presentCols = getTableColumnNames(db, tableName);
    const missingCols = requiredCols.filter((col) => !presentCols.has(col));
    if (missingCols.length > 0) {
      throw new DatabaseMigrationError(
        `Incompatible existing table '${tableName}': missing required columns (${missingCols.join(', ')})`,
        currentVersion,
        targetVersion
      );
    }
  }
  return matchedBaselineCount;
}

export function getSchemaVersion(db: DatabaseType): number {
  const raw = db.pragma('user_version', { simple: true });
  return typeof raw === 'number' ? raw : Number(raw);
}

export function runDatabaseMigrations(
  db: DatabaseType,
  migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS
): MigrationRunSummary {
  if (migrations.length === 0) {
    throw new DatabaseMigrationError('Migration list must not be empty', getSchemaVersion(db), 0);
  }

  for (let i = 0; i < migrations.length; i++) {
    const expectedVersion = i + 1;
    if (!Number.isInteger(migrations[i].version) || migrations[i].version !== expectedVersion) {
      throw new DatabaseMigrationError(
        `Invalid migration sequence: expected version ${expectedVersion} at index ${i}, found ${migrations[i].version}`,
        getSchemaVersion(db),
        migrations[migrations.length - 1].version
      );
    }
  }

  const targetVersion = migrations[migrations.length - 1].version;
  const previousVersion = getSchemaVersion(db);

  if (!Number.isSafeInteger(previousVersion) || previousVersion < 0) {
    throw new UnsupportedSchemaVersionError(
      `Unsupported or invalid SQLite user_version: ${previousVersion}`,
      previousVersion,
      targetVersion
    );
  }

  if (previousVersion > targetVersion) {
    throw new UnsupportedSchemaVersionError(
      `Database schema version ${previousVersion} is newer than supported version ${targetVersion}`,
      previousVersion,
      targetVersion
    );
  }

  const existingTables = listUserTables(db);
  const existingTableSet = new Set(existingTables);
  let adoptedLegacySchema = false;

  if (previousVersion >= INITIAL_SCHEMA_VERSION) {
    const missingTables = BASELINE_TABLE_NAMES.filter((name) => !existingTableSet.has(name));
    if (missingTables.length > 0) {
      throw new DatabaseMigrationError(
        `Inconsistent schema state at user_version=${previousVersion}: missing required tables (${missingTables.join(', ')})`,
        previousVersion,
        targetVersion
      );
    }
    validateExistingBaselineTables(db, existingTables, previousVersion, targetVersion);
  } else if (existingTables.length > 0) {
    const matchedBaselineCount = validateExistingBaselineTables(
      db,
      existingTables,
      previousVersion,
      targetVersion
    );
    if (matchedBaselineCount === 0) {
      throw new DatabaseMigrationError(
        `Inconsistent unversioned database (user_version=0): unrecognized existing tables (${existingTables.join(', ')})`,
        previousVersion,
        targetVersion
      );
    }
    adoptedLegacySchema = true;
  }

  const appliedVersions: number[] = [];
  for (const migration of migrations) {
    if (migration.version <= previousVersion) {
      continue;
    }

    if (migration.requiresForeignKeysDisabled) {
      const previousForeignKeys = Number(db.pragma('foreign_keys', { simple: true }));
      const previousLegacyAlterTable = Number(db.pragma('legacy_alter_table', { simple: true }));
      db.pragma('foreign_keys = OFF');
      db.pragma('legacy_alter_table = ON');
      try {
        const executeAtomicRebuildMigration = db.transaction(() => {
          migration.up(db);
          const fkViolations = db.pragma('foreign_key_check') as unknown[];
          if (fkViolations.length > 0) {
            throw new DatabaseMigrationError(
              `Migration version ${migration.version} (${migration.name}) failed foreign_key_check (${fkViolations.length} violation(s))`,
              previousVersion,
              targetVersion
            );
          }
          db.pragma(`user_version = ${migration.version}`);
        });
        executeAtomicRebuildMigration();
      } finally {
        db.pragma(`legacy_alter_table = ${previousLegacyAlterTable ? 'ON' : 'OFF'}`);
        db.pragma(`foreign_keys = ${previousForeignKeys ? 'ON' : 'OFF'}`);
      }
    } else {
      const executeAtomicMigration = db.transaction(() => {
        migration.up(db);
        db.pragma(`user_version = ${migration.version}`);
      });

      executeAtomicMigration();
    }
    appliedVersions.push(migration.version);
  }

  return {
    previousVersion,
    currentVersion: getSchemaVersion(db),
    appliedVersions,
    adoptedLegacySchema,
  };
}

export function rollbackDatabaseMigrations(
  db: DatabaseType,
  targetVersion: number,
  migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS
): MigrationRollbackSummary {
  const previousVersion = getSchemaVersion(db);
  if (!Number.isSafeInteger(targetVersion) || targetVersion < 0 || targetVersion > previousVersion) {
    throw new UnsupportedSchemaVersionError(
      `Invalid rollback targetVersion=${targetVersion} from current version=${previousVersion}`,
      previousVersion,
      targetVersion
    );
  }

  const rollbackPlan: Array<{ version: number; migration: SchemaMigration }> = [];
  const warnings: string[] = [];
  let restoresData = true;
  let effectiveMode: MigrationRollbackMode | 'NO_OP' = 'NO_OP';

  // Preflight: validate the entire rollback path before mutating schema or data.
  for (let version = previousVersion; version > targetVersion; version--) {
    const migration = migrations.find((m) => m.version === version);
    if (!migration) {
      throw new DatabaseMigrationError(
        `Migration version ${version} is missing and cannot be rolled back`,
        previousVersion,
        targetVersion
      );
    }
    if (typeof migration.down !== 'function') {
      throw new DatabaseMigrationError(
        `Migration version ${version} does not provide a down rollback function`,
        previousVersion,
        targetVersion
      );
    }

    const declaredMode = migration.rollbackMode;
    if (
      declaredMode !== undefined &&
      declaredMode !== 'NONE' &&
      declaredMode !== 'SCHEMA_ONLY' &&
      declaredMode !== 'FULL_DATA_AND_SCHEMA'
    ) {
      throw new DatabaseMigrationError(
        `Migration version ${version} declares an invalid rollbackMode`,
        previousVersion,
        targetVersion
      );
    }
    if (declaredMode === 'NONE') {
      throw new DatabaseMigrationError(
        `Migration version ${version} does not support reversible rollback`,
        previousVersion,
        targetVersion
      );
    }

    const migrationMode: MigrationRollbackMode = declaredMode ?? 'SCHEMA_ONLY';
    if (migrationMode !== 'FULL_DATA_AND_SCHEMA') {
      restoresData = false;
      effectiveMode = 'SCHEMA_ONLY';
      warnings.push(
        migration.rollbackWarning ??
          `Migration version ${version} (${migration.name}) performed a schema-only rollback and did not restore transformed data.`
      );
    } else if (effectiveMode === 'NO_OP') {
      effectiveMode = 'FULL_DATA_AND_SCHEMA';
    }

    rollbackPlan.push({ version, migration });
  }

  // Execute the validated rollback plan atomically in a single transaction.
  if (rollbackPlan.length > 0) {
    const executeAtomicRollbackPlan = db.transaction(() => {
      for (const step of rollbackPlan) {
        step.migration.down!(db);
        db.pragma(`user_version = ${step.version - 1}`);
      }
    });

    executeAtomicRollbackPlan();
  }

  const revertedVersions = rollbackPlan.map((step) => step.version);

  return {
    previousVersion,
    currentVersion: getSchemaVersion(db),
    revertedVersions,
    restoresData,
    rollbackMode: effectiveMode,
    warnings,
  };
}

export function getDatabase(dbPath: string = config.databasePath): DatabaseType {
  assertDatabasePathAllowedInCurrentEnv(dbPath);

  if (dbInstance) {
    return dbInstance;
  }

  const db = new Database(dbPath);
  try {
    db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');

    runDatabaseMigrations(db);
    seedInitialData(db);

    dbInstance = db;
    return dbInstance;
  } catch (err) {
    if (db.open) {
      try {
        db.close();
      } catch {
        // Preserve original initialization/migration error
      }
    }
    throw err;
  }
}

export function closeDatabase(): void {
  if (!dbInstance) {
    return;
  }

  const current = dbInstance;
  if (!current.open) {
    dbInstance = null;
    return;
  }

  try {
    current.close();
    dbInstance = null;
  } catch (err) {
    if (!current.open) {
      dbInstance = null;
    }
    throw err;
  }
}

export interface DatabaseReadinessResult {
  isReady: boolean;
  reason?: string;
}

/**
 * Non-initializing, non-migrating readiness probe for the active SQLite connection.
 * Executes a fast read-only probe ('SELECT 1 as alive') without writing, altering pragmas,
 * or opening an instance if one does not already exist.
 */
export function checkDatabaseReadiness(): DatabaseReadinessResult {
  if (!dbInstance) {
    return { isReady: false, reason: 'Database connection has not been initialized' };
  }
  if (!dbInstance.open) {
    return { isReady: false, reason: 'Database connection is closed' };
  }
  try {
    const row = dbInstance.prepare('SELECT 1 as alive').get() as { alive?: number } | undefined;
    if (row && row.alive === 1) {
      return { isReady: true };
    }
    return { isReady: false, reason: 'Unexpected query result' };
  } catch {
    return { isReady: false, reason: 'Database query execution failed' };
  }
}

export function setDatabaseForTesting(db: DatabaseType): void {
  if (typeof db.name === 'string' && db.name.length > 0) {
    assertDatabasePathAllowedInCurrentEnv(db.name);
  }
  db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  db.pragma('foreign_keys = ON');
  runDatabaseMigrations(db);
  seedInitialData(db);
  dbInstance = db;
}

function seedInitialData(db: DatabaseType): void {
  const speciesCount = db.prepare('SELECT COUNT(*) as count FROM fish_species').get() as { count: number };
  if (speciesCount.count === 0) {
    const insertSpecies = db.prepare(`
      INSERT INTO fish_species (
        id, common_name, scientific_name, moroccan_name, category,
        preferred_bait, optimal_tide, optimal_water_temp_min,
        optimal_water_temp_max, optimal_wind_max_kmh, description, min_legal_size_cm
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertManySpecies = db.transaction((speciesList) => {
      for (const sp of speciesList) {
        insertSpecies.run(
          sp.id,
          sp.commonName,
          sp.scientificName,
          sp.moroccanName || null,
          sp.category,
          JSON.stringify(sp.preferredBait),
          sp.optimalTide,
          sp.optimalWaterTempMin,
          sp.optimalWaterTempMax,
          sp.optimalWindMaxKmh,
          sp.description,
          sp.minLegalSizeCm || null
        );
      }
    });
    insertManySpecies(SEED_SPECIES);
  }

  const knotsCount = db.prepare('SELECT COUNT(*) as count FROM fishing_knots').get() as { count: number };
  if (knotsCount.count === 0) {
    const insertKnot = db.prepare(`
      INSERT INTO fishing_knots (
        id, name, purpose, difficulty, strength_percentage, instructions
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);

    const insertManyKnots = db.transaction((knotsList) => {
      for (const knot of knotsList) {
        insertKnot.run(
          knot.id,
          knot.name,
          knot.purpose,
          knot.difficulty,
          knot.strengthPercentage,
          JSON.stringify(knot.instructions)
        );
      }
    });
    insertManyKnots(SEED_KNOTS);
  }
}
