import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import {
  getDatabase,
  closeDatabase,
  setDatabaseForTesting,
  getSchemaVersion,
  runDatabaseMigrations,
  rollbackDatabaseMigrations,
  SCHEMA_MIGRATIONS,
  SchemaMigration,
  CURRENT_SCHEMA_VERSION,
  DatabaseMigrationError,
  UnsupportedSchemaVersionError,
  SQLITE_BUSY_TIMEOUT_MS,
} from '../src/data/database';
import { AuthService } from '../src/services/authService';
import { JournalService } from '../src/services/journalService';
import { EncyclopediaService } from '../src/services/encyclopediaService';
import { HydrographicRepository } from '../src/data/hydrographicRepository';
import { EmpiricalValidationEngine } from '../src/services/hydrographic/empiricalValidationService';
import { TideValidationRun } from '../src/domain/tideValidationModels';
import { isStorageUtcIso } from '../src/utils/temporal';

function createTempDbPath(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-sqlite-t13-t2-'));
  return { dir, dbPath: path.join(dir, 'isolated.db') };
}

function getSqliteErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function createLegacyUnversionedFullDb(dbPath: string): void {
  const rawDb = new Database(dbPath);
  try {
    rawDb.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        preferred_region TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE fishing_sessions (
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

      CREATE TABLE catch_records (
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

      CREATE TABLE fish_species (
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

      CREATE TABLE fishing_knots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        purpose TEXT NOT NULL,
        difficulty TEXT NOT NULL,
        strength_percentage INTEGER NOT NULL,
        instructions TEXT NOT NULL
      );

      CREATE TABLE hydrographic_stations (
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

      CREATE TABLE ingestion_batches (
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

      CREATE TABLE hydrographic_observations (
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

      CREATE TABLE tide_validation_runs (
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
    `);

    rawDb
      .prepare(
        'INSERT INTO users (id, email, password_hash, name, preferred_region, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run('legacy-user-1', 'legacy@example.com', 'hash123', 'Legacy Angler', 'Agadir', '2025-01-10T08:00:00.000Z');

    rawDb
      .prepare(
        'INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        'legacy-session-1',
        'legacy-user-1',
        'Legacy Dawn Session',
        'Anza Reef',
        30.445,
        -9.655,
        '2025-01-10T06:00:00.000Z',
        '2025-01-10T08:00:00.000Z'
      );

    rawDb
      .prepare(
        'INSERT INTO hydrographic_stations (id, name, region, latitude, longitude, vertical_datum, status) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run('legacy-station-1', 'Legacy Port', 'Souss-Massa', 30.42, -9.6, 'CD', 'ACTIVE');

    expect(rawDb.pragma('user_version', { simple: true })).toBe(0);
  } finally {
    rawDb.close();
  }
}

function seedMinimalParentRows(db: DatabaseType): void {
  db.prepare(
    'INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run('u-parent', 'parent@example.com', 'hashed-pw', 'Parent User', '2026-01-01T00:00:00.000Z');

  db.prepare(
    'INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    's-parent',
    'u-parent',
    'Parent Session',
    'Tanger Jetty',
    35.78,
    -5.81,
    '2026-01-01T05:00:00.000Z',
    '2026-01-01T05:00:00.000Z'
  );

  db.prepare(
    'INSERT INTO hydrographic_stations (id, name, region, latitude, longitude, vertical_datum, status) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run('st-parent', 'Station Parent', 'Tanger-Tetouan', 35.78, -5.81, 'ZH', 'INACTIVE');

  db.prepare(
    'INSERT INTO ingestion_batches (id, station_id, total_rows, imported_count, duplicate_count, error_count, status, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    'batch-parent',
    'st-parent',
    1,
    1,
    0,
    0,
    'SUCCESS',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:01:00.000Z'
  );
}

describe('SQLite Schema Versioning & Invariants (SF-P2.13-T13-T2)', () => {
  const tempDirs: string[] = [];
  const openRawDbs: DatabaseType[] = [];

  afterEach(() => {
    closeDatabase();
    while (openRawDbs.length > 0) {
      const db = openRawDbs.pop()!;
      if (db.open) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // 1. VERSIONNEMENT & MIGRATION HISTORIQUE (Scenarios 1-5)
  // =========================================================================

  it('Scenario 1: initializes a fresh database to CURRENT_SCHEMA_VERSION with all baseline tables and triggers', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);

    const db = getDatabase(dbPath);
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(db.pragma('user_version', { simple: true })).toBe(CURRENT_SCHEMA_VERSION);

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{
        name: string;
      }>
    ).map((r) => r.name);

    expect(tables).toEqual(
      expect.arrayContaining([
        'users',
        'fishing_sessions',
        'catch_records',
        'fish_species',
        'fishing_knots',
        'hydrographic_stations',
        'ingestion_batches',
        'hydrographic_observations',
        'tide_validation_runs',
      ])
    );

    const triggers = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(triggers.length).toBeGreaterThanOrEqual(16);

    expect((db.prepare('SELECT COUNT(*) as c FROM fish_species').get() as { c: number }).c).toBeGreaterThan(0);
    expect((db.prepare('SELECT COUNT(*) as c FROM fishing_knots').get() as { c: number }).c).toBeGreaterThan(0);
  });

  it('Scenario 2: adopts an unversioned historical database (user_version = 0) non-destructively while preserving all rows', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);
    createLegacyUnversionedFullDb(dbPath);

    const db = getDatabase(dbPath);
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);

    const legacyUser = db.prepare('SELECT email, name FROM users WHERE id = ?').get('legacy-user-1') as {
      email: string;
      name: string;
    };
    const legacySession = db.prepare('SELECT title FROM fishing_sessions WHERE id = ?').get('legacy-session-1') as {
      title: string;
    };
    const legacyStation = db.prepare('SELECT name FROM hydrographic_stations WHERE id = ?').get('legacy-station-1') as {
      name: string;
    };

    expect(legacyUser).toEqual({ email: 'legacy@example.com', name: 'Legacy Angler' });
    expect(legacySession.title).toBe('Legacy Dawn Session');
    expect(legacyStation.name).toBe('Legacy Port');

    // Also verifies adoption of partial early legacy schema (e.g. only users + fishing_sessions)
    const partialDb = new Database(':memory:');
    openRawDbs.push(partialDb);
    partialDb.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        preferred_region TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO users (id, email, password_hash, name, created_at)
      VALUES ('early-1', 'early@example.com', 'hash', 'Early User', '2024-01-01T00:00:00.000Z');
    `);

    const summary = runDatabaseMigrations(partialDb);
    expect(summary.previousVersion).toBe(0);
    expect(summary.currentVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(summary.adoptedLegacySchema).toBe(true);
    expect(summary.appliedVersions).toEqual(SCHEMA_MIGRATIONS.map((m) => m.version));
    expect(partialDb.prepare('SELECT email FROM users WHERE id = ?').get('early-1')).toEqual({
      email: 'early@example.com',
    });
  });

  it('Scenario 3: performs zero migrations when database is already at CURRENT_SCHEMA_VERSION', () => {
    const db = new Database(':memory:');
    openRawDbs.push(db);

    const firstRun = runDatabaseMigrations(db);
    expect(firstRun.appliedVersions).toEqual(SCHEMA_MIGRATIONS.map((m) => m.version));
    expect(firstRun.currentVersion).toBe(CURRENT_SCHEMA_VERSION);

    const secondRun = runDatabaseMigrations(db);
    expect(secondRun.previousVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(secondRun.currentVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(secondRun.appliedVersions).toEqual([]);
    expect(secondRun.adoptedLegacySchema).toBe(false);
  });

  it('Scenario 4: rejects future schema versions cleanly without modifying data or poisoning singleton', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);

    const setupDb = getDatabase(dbPath);
    setupDb
      .prepare('INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('future-u1', 'future@example.com', 'hash', 'Future Guard', '2026-01-01T00:00:00.000Z');
    setupDb.pragma('user_version = 99');
    closeDatabase();

    expect(() => getDatabase(dbPath)).toThrow(UnsupportedSchemaVersionError);

    // Must not reset/drop existing data or leave a broken singleton open
    const checkRaw = new Database(dbPath);
    openRawDbs.push(checkRaw);
    expect(getSchemaVersion(checkRaw)).toBe(99);
    expect(checkRaw.prepare('SELECT id FROM users WHERE id = ?').get('future-u1')).toEqual({ id: 'future-u1' });

    // Opening another valid DB works because failed getDatabase did not poison singleton
    const validDb = getDatabase(':memory:');
    expect(getSchemaVersion(validDb)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it('Scenario 5: rejects inconsistent schema versions without resetting or deleting existing data', () => {
    // Case A: Negative user_version
    const negativeDb = new Database(':memory:');
    openRawDbs.push(negativeDb);
    negativeDb.pragma('user_version = -1');
    expect(() => runDatabaseMigrations(negativeDb)).toThrow(UnsupportedSchemaVersionError);
    expect(getSchemaVersion(negativeDb)).toBe(-1);

    // Case B: user_version >= 1 on an empty database missing baseline tables
    const missingTablesDb = new Database(':memory:');
    openRawDbs.push(missingTablesDb);
    missingTablesDb.pragma('user_version = 2');
    expect(() => runDatabaseMigrations(missingTablesDb)).toThrow(DatabaseMigrationError);
    expect(getSchemaVersion(missingTablesDb)).toBe(2);

    // Case C: user_version = 0 with incompatible baseline table structure (preserves rows)
    const incompatibleDb = new Database(':memory:');
    openRawDbs.push(incompatibleDb);
    incompatibleDb.exec("CREATE TABLE users (id TEXT PRIMARY KEY, nickname TEXT); INSERT INTO users VALUES ('1', 'keep');");
    expect(() => runDatabaseMigrations(incompatibleDb)).toThrow(DatabaseMigrationError);
    expect(incompatibleDb.prepare('SELECT nickname FROM users WHERE id = ?').get('1')).toEqual({ nickname: 'keep' });

    // Case D: user_version = 0 with completely unrecognized tables (preserves rows)
    const alienDb = new Database(':memory:');
    openRawDbs.push(alienDb);
    alienDb.exec("CREATE TABLE foreign_data (id TEXT PRIMARY KEY); INSERT INTO foreign_data VALUES ('keep-me');");
    expect(() => runDatabaseMigrations(alienDb)).toThrow(DatabaseMigrationError);
    expect(alienDb.prepare('SELECT id FROM foreign_data').all()).toEqual([{ id: 'keep-me' }]);
  });

  // =========================================================================
  // 2. ATOMICITE & ROLLBACK (Scenarios 6-11)
  // =========================================================================

  it('Scenarios 6, 7, 8 & 9: applies migrations atomically, rolls back DDL/DML + user_version on failure, and retries cleanly', () => {
    const db = new Database(':memory:');
    openRawDbs.push(db);
    runDatabaseMigrations(db);
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);

    const nextVersion = CURRENT_SCHEMA_VERSION + 1;
    let shouldFail = true;
    const migrationsWithNext: SchemaMigration[] = [
      ...SCHEMA_MIGRATIONS,
      {
        version: nextVersion,
        name: 'add_station_notes_table',
        up: (conn) => {
          conn.exec('CREATE TABLE station_notes (id TEXT PRIMARY KEY, note TEXT NOT NULL);');
          conn.prepare('INSERT INTO station_notes (id, note) VALUES (?, ?)').run('n1', 'Partial write');
          if (shouldFail) {
            throw new Error('Simulated mid-migration failure');
          }
        },
      },
    ];

    // Scenario 7 & 8: failure mid-migration rolls back both table creation and user_version
    expect(() => runDatabaseMigrations(db, migrationsWithNext)).toThrow('Simulated mid-migration failure');
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const tableAfterFailure = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'station_notes'")
      .get();
    expect(tableAfterFailure).toBeUndefined();

    // Scenario 6 & 9: fixing failure and retrying commits both changes and updates user_version cleanly
    shouldFail = false;
    const retrySummary = runDatabaseMigrations(db, migrationsWithNext);
    expect(retrySummary.previousVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(retrySummary.currentVersion).toBe(nextVersion);
    expect(retrySummary.appliedVersions).toEqual([nextVersion]);
    expect(getSchemaVersion(db)).toBe(nextVersion);
    expect(db.prepare('SELECT note FROM station_notes WHERE id = ?').get('n1')).toEqual({
      note: 'Partial write',
    });
  });

  it('Scenario 10: applies multiple sequential migrations in deterministic order and rejects invalid sequence definitions', () => {
    const db = new Database(':memory:');
    openRawDbs.push(db);

    const vA = CURRENT_SCHEMA_VERSION + 1;
    const vB = CURRENT_SCHEMA_VERSION + 2;
    const executionOrder: number[] = [];
    const multiMigrations: SchemaMigration[] = [
      ...SCHEMA_MIGRATIONS,
      {
        version: vA,
        name: 'm_next_1',
        up: (conn) => {
          executionOrder.push(vA);
          conn.exec(`CREATE TABLE m3_log (step INTEGER NOT NULL); INSERT INTO m3_log VALUES (${vA});`);
        },
      },
      {
        version: vB,
        name: 'm_next_2',
        up: (conn) => {
          executionOrder.push(vB);
          conn.exec(`INSERT INTO m3_log VALUES (${vB});`);
        },
      },
    ];

    const summary = runDatabaseMigrations(db, multiMigrations);
    expect(summary.appliedVersions).toEqual([...SCHEMA_MIGRATIONS.map((m) => m.version), vA, vB]);
    expect(executionOrder).toEqual([vA, vB]);
    expect(getSchemaVersion(db)).toBe(vB);
    expect(db.prepare('SELECT step FROM m3_log').all()).toEqual([{ step: vA }, { step: vB }]);

    // Rejects gapped / out-of-order migration list
    const badSequence: SchemaMigration[] = [
      SCHEMA_MIGRATIONS[0],
      { version: 3, name: 'skipped_v2', up: () => undefined },
    ];
    expect(() => runDatabaseMigrations(new Database(':memory:'), badSequence)).toThrow(DatabaseMigrationError);
  });

  it('Scenario 11: repeated initialization and reopen are strictly idempotent without side effects', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);

    const first = getDatabase(dbPath);
    first
      .prepare('INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('idem-u1', 'idem@example.com', 'hash', 'Idempotent', '2026-01-01T00:00:00.000Z');
    const summaryDuringSecondCheck = runDatabaseMigrations(first);
    expect(summaryDuringSecondCheck.appliedVersions).toEqual([]);
    closeDatabase();

    const reopened = getDatabase(dbPath);
    expect(getSchemaVersion(reopened)).toBe(CURRENT_SCHEMA_VERSION);
    expect(reopened.prepare('SELECT email FROM users WHERE id = ?').get('idem-u1')).toEqual({
      email: 'idem@example.com',
    });
  });

  // =========================================================================
  // 3. INVARIANTS DU SCHEMA (Scenarios 12-16)
  // =========================================================================

  it('Scenarios 12 & 14: rejects invalid direct SQLite INSERT/UPDATE invariant violations with controlled SqliteError', () => {
    const db = new Database(':memory:');
    openRawDbs.push(db);
    setDatabaseForTesting(db);
    seedMinimalParentRows(db);

    const expectTriggerOrConstraintFailure = (fn: () => unknown, expectedCode = 'SQLITE_CONSTRAINT_TRIGGER') => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(getSqliteErrorCode(caught)).toBe(expectedCode);
    };

    // users invariants
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare('INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('u2', '   ', 'hash', 'Name', '2026-01-01T00:00:00.000Z')
    );
    expectTriggerOrConstraintFailure(
      () =>
        db
          .prepare('INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)')
          .run('u2', 'parent@example.com', 'hash', 'Dup Email', '2026-01-01T00:00:00.000Z'),
      'SQLITE_CONSTRAINT_UNIQUE'
    );
    expectTriggerOrConstraintFailure(() =>
      db.prepare('UPDATE users SET name = ? WHERE id = ?').run('   ', 'u-parent')
    );

    // fishing_sessions invariants (coords range & non-numeric/infinite)
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run('s-bad-lat', 'u-parent', 'Title', 'Spot', 95, -5, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    );
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run('s-bad-lon', 'u-parent', 'Title', 'Spot', 35, -181, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    );
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, water_temperature, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          's-inf-temp',
          'u-parent',
          'Title',
          'Spot',
          35,
          -5,
          Number.POSITIVE_INFINITY,
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z'
        )
    );
    expectTriggerOrConstraintFailure(() =>
      db.prepare('UPDATE fishing_sessions SET latitude = ? WHERE id = ?').run('invalid', 's-parent')
    );

    // catch_records invariants (weight_kg > 0, length_cm > 0, depth_meters >= 0)
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO catch_records (id, session_id, user_id, species_name, weight_kg, caught_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run('c-zero-w', 's-parent', 'u-parent', 'Loup', 0, '2026-01-01T06:00:00.000Z', '2026-01-01T06:00:00.000Z')
    );
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO catch_records (id, session_id, user_id, species_name, length_cm, caught_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run('c-neg-len', 's-parent', 'u-parent', 'Loup', -10, '2026-01-01T06:00:00.000Z', '2026-01-01T06:00:00.000Z')
    );
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO catch_records (id, session_id, user_id, species_name, depth_meters, caught_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run('c-neg-depth', 's-parent', 'u-parent', 'Loup', -1, '2026-01-01T06:00:00.000Z', '2026-01-01T06:00:00.000Z')
    );

    // fishing_knots strength_percentage [0, 100]
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO fishing_knots (id, name, purpose, difficulty, strength_percentage, instructions) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run('k-bad', 'Bad Knot', 'Line', 'Easy', 105, '["step"]')
    );

    // hydrographic_stations invariants
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO hydrographic_stations (id, name, region, latitude, longitude, vertical_datum, status) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run('st-bad-datum', 'Bad Datum', 'Rabat', 34, -6.8, 'UNKNOWN', 'INACTIVE')
    );
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO hydrographic_stations (id, name, region, latitude, longitude, vertical_datum, status) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run('st-bad-status', 'Bad Status', 'Rabat', 34, -6.8, 'LAT', 'BROKEN')
    );

    // hydrographic_observations invariants
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO hydrographic_observations (id, station_id, timestamp_utc, water_level_meters, vertical_datum, raw_value, raw_unit, quality_tier, data_status, provenance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'obs-bad-quality',
          'st-parent',
          '2026-01-01T01:00:00.000Z',
          1.2,
          'ZH',
          1.2,
          'm',
          'fabricated',
          'observation',
          '{"source":"test"}'
        )
    );
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO hydrographic_observations (id, station_id, timestamp_utc, water_level_meters, vertical_datum, raw_value, raw_unit, quality_tier, data_status, provenance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'obs-bad-text-wl',
          'st-parent',
          '2026-01-01T02:00:00.000Z',
          'not-a-number',
          'ZH',
          1.2,
          'm',
          'observed',
          'observation',
          '{"source":"test"}'
        )
    );

    // ingestion_batches invariants
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO ingestion_batches (id, total_rows, imported_count, duplicate_count, error_count, status, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run('b-bad', 1, 1, 0, -1, 'SUCCESS', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z')
    );
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO ingestion_batches (id, total_rows, imported_count, duplicate_count, error_count, status, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run('b-bad-status', 1, 1, 0, 0, 'CANCELLED', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z')
    );

    // tide_validation_runs invariants
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO tide_validation_runs (id, station_id, station_name, period_start_utc, period_end_utc, executed_at_utc, status, suitability, excluded_count, is_calibration_enabled, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'run-bad',
          'st-parent',
          'Station Parent',
          '2026-01-01T00:00:00.000Z',
          '2026-01-02T00:00:00.000Z',
          '2026-01-02T01:00:00.000Z',
          'INVALID_STATUS',
          '{}',
          0,
          0,
          '{}'
        )
    );
    expectTriggerOrConstraintFailure(() =>
      db
        .prepare(
          'INSERT INTO tide_validation_runs (id, station_id, station_name, period_start_utc, period_end_utc, executed_at_utc, status, suitability, excluded_count, is_calibration_enabled, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'run-bad-flag',
          'st-parent',
          'Station Parent',
          '2026-01-01T00:00:00.000Z',
          '2026-01-02T00:00:00.000Z',
          '2026-01-02T01:00:00.000Z',
          'NOT_VERIFIED',
          '{}',
          0,
          2,
          '{}'
        )
    );
  });

  it('Scenario 13: preserves valid historical insertions and updates across all tables', () => {
    const db = new Database(':memory:');
    openRawDbs.push(db);
    setDatabaseForTesting(db);
    seedMinimalParentRows(db);

    expect(() =>
      db
        .prepare(
          'INSERT INTO catch_records (id, session_id, user_id, species_name, weight_kg, length_cm, depth_meters, caught_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run('c-valid', 's-parent', 'u-parent', 'Sar', 0.85, 32, 0, '2026-01-01T06:30:00.000Z', '2026-01-01T06:30:00.000Z')
    ).not.toThrow();

    expect(() =>
      db
        .prepare(
          'INSERT INTO hydrographic_observations (id, station_id, timestamp_utc, water_level_meters, vertical_datum, raw_value, raw_unit, quality_tier, data_status, provenance, import_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'obs-valid',
          'st-parent',
          '2026-01-01T03:00:00.000Z',
          2.15,
          'ZH',
          215,
          'cm',
          'observed',
          'observation',
          '{"source":"gauge"}',
          'batch-parent'
        )
    ).not.toThrow();

    expect(() =>
      db.prepare('UPDATE hydrographic_stations SET status = ? WHERE id = ?').run('INACTIVE', 'st-parent')
    ).not.toThrow();
  });

  it('Scenario 15: enforces SQLite foreign_keys=ON, ON DELETE CASCADE, and ON DELETE SET NULL', () => {
    const db = new Database(':memory:');
    openRawDbs.push(db);
    setDatabaseForTesting(db);
    seedMinimalParentRows(db);

    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

    // Rejects orphaned child inserts
    let fkErr: unknown;
    try {
      db.prepare(
        'INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run('s-orphan', 'nonexistent-user', 'Title', 'Spot', 35, -5, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    } catch (err) {
      fkErr = err;
    }
    expect(getSqliteErrorCode(fkErr)).toBe('SQLITE_CONSTRAINT_FOREIGNKEY');

    db.prepare(
      'INSERT INTO catch_records (id, session_id, user_id, species_name, caught_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('c-cascade', 's-parent', 'u-parent', 'Dorade', '2026-01-01T06:00:00.000Z', '2026-01-01T06:00:00.000Z');

    db.prepare(
      'INSERT INTO hydrographic_observations (id, station_id, timestamp_utc, water_level_meters, vertical_datum, raw_value, raw_unit, quality_tier, data_status, provenance, import_batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      'obs-setnull',
      'st-parent',
      '2026-01-01T04:00:00.000Z',
      1.8,
      'ZH',
      1.8,
      'm',
      'observed',
      'observation',
      '{"source":"gauge"}',
      'batch-parent'
    );

    // ON DELETE SET NULL on ingestion_batches -> hydrographic_observations.import_batch_id
    db.prepare('DELETE FROM ingestion_batches WHERE id = ?').run('batch-parent');
    const obsAfterBatchDelete = db
      .prepare('SELECT import_batch_id FROM hydrographic_observations WHERE id = ?')
      .get('obs-setnull') as { import_batch_id: string | null };
    expect(obsAfterBatchDelete.import_batch_id).toBeNull();

    // ON DELETE CASCADE on users -> fishing_sessions & catch_records
    db.prepare('DELETE FROM users WHERE id = ?').run('u-parent');
    expect(db.prepare('SELECT id FROM fishing_sessions WHERE id = ?').get('s-parent')).toBeUndefined();
    expect(db.prepare('SELECT id FROM catch_records WHERE id = ?').get('c-cascade')).toBeUndefined();
  });

  it('Scenario 16: preserves AuthService, JournalService, EncyclopediaService, and HydrographicRepository operations', async () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);
    getDatabase(dbPath);

    const auth = await AuthService.register({
      email: 'repo-test@example.com',
      password: 'Password123!',
      name: 'Repo Tester',
      preferredRegion: 'Casablanca',
    });

    const session = JournalService.createSession(auth.user.id, {
      title: 'Casablanca Jetty',
      spotName: 'El Hank',
      latitude: 33.61,
      longitude: -7.66,
      startTime: '2026-03-01T06:00:00.000Z',
      waterTemperature: 17.5,
    });
    const catchRecord = JournalService.addCatch(auth.user.id, {
      sessionId: session.id,
      speciesName: 'Loup bar',
      weightKg: 1.9,
      lengthCm: 52,
      depthMeters: 4,
    });
    expect(JournalService.getSessionById(auth.user.id, session.id)?.catches).toHaveLength(1);
    expect(catchRecord.speciesName).toBe('Loup bar');

    expect(EncyclopediaService.getAllSpecies().length).toBeGreaterThan(0);
    expect(EncyclopediaService.getAllKnots().length).toBeGreaterThan(0);

    const repo = new HydrographicRepository();
    expect(repo.getAllStations().length).toBe(5);
  });

  // =========================================================================
  // 4. NON-REGRESSION APPLICATIVE (Scenarios 17-20)
  // =========================================================================

  it('Scenarios 17, 18 & 19: preserves atomic repository transactions, busy_timeout/WAL, and close/reopen lifecycle', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);

    const db = getDatabase(dbPath);
    expect(db.pragma('busy_timeout', { simple: true })).toBe(SQLITE_BUSY_TIMEOUT_MS);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

    const repo = new HydrographicRepository();
    const stations = repo.getAllStations();
    const targetStation = stations[0];

    // Atomic commitIngestionBatch rollback when finalizeBatch fails
    expect(() =>
      repo.commitIngestionBatch({
        initialBatch: {
          batchId: 'tx-rollback-batch',
          stationId: targetStation.id,
          totalRows: 1,
          importedCount: 0,
          duplicateCount: 0,
          errorCount: 0,
          status: 'SUCCESS',
          startedAt: '2026-03-01T00:00:00.000Z',
          completedAt: '2026-03-01T00:00:01.000Z',
          errors: [],
        },
        observations: [
          {
            id: 'tx-rollback-obs',
            stationId: targetStation.id,
            timestampUtc: '2026-03-01T01:00:00.000Z',
            waterLevelMeters: 2.1,
            verticalDatum: targetStation.verticalDatum,
            rawValue: 2.1,
            rawUnit: 'm',
            qualityTier: 'observed',
            dataStatus: 'observation',
            provenance: {
              provider: 'ANP',
              retrievedAt: '2026-03-01T01:05:00Z',
              quality: 'observed',
              status: 'observation',
              coordinates: { latitude: targetStation.latitude, longitude: targetStation.longitude },
              units: { waterLevel: 'm', rawUnit: 'm' },
              isSimulatedFallback: false,
            },
            importBatchId: 'tx-rollback-batch',
          },
        ],
        ignoreDuplicates: true,
        finalizeBatch: () => {
          throw new Error('Forced finalize failure');
        },
      })
    ).toThrow('Forced finalize failure');

    expect(repo.getBatch('tx-rollback-batch')).toBeNull();
    expect(repo.getObservations({ stationId: targetStation.id })).toHaveLength(0);

    // Atomic commitIngestionBatch success + close/reopen persistence
    repo.commitIngestionBatch({
      initialBatch: {
        batchId: 'tx-commit-batch',
        stationId: targetStation.id,
        totalRows: 1,
        importedCount: 0,
        duplicateCount: 0,
        errorCount: 0,
        status: 'SUCCESS',
        startedAt: '2026-03-01T00:00:00.000Z',
        completedAt: '2026-03-01T00:00:01.000Z',
        errors: [],
      },
      observations: [
        {
          id: 'tx-commit-obs',
          stationId: targetStation.id,
          timestampUtc: '2026-03-01T01:00:00.000Z',
          waterLevelMeters: 2.1,
          verticalDatum: targetStation.verticalDatum,
          rawValue: 2.1,
          rawUnit: 'm',
          qualityTier: 'observed',
          dataStatus: 'observation',
          provenance: {
            provider: 'ANP',
            retrievedAt: '2026-03-01T01:05:00Z',
            quality: 'observed',
            status: 'observation',
            coordinates: { latitude: targetStation.latitude, longitude: targetStation.longitude },
            units: { waterLevel: 'm', rawUnit: 'm' },
            isSimulatedFallback: false,
          },
          importBatchId: 'tx-commit-batch',
        },
      ],
      ignoreDuplicates: true,
      finalizeBatch: (persistResult) => ({
        batchId: 'tx-commit-batch',
        stationId: targetStation.id,
        totalRows: 1,
        importedCount: persistResult.insertedCount,
        duplicateCount: persistResult.duplicateCount,
        errorCount: 0,
        status: 'SUCCESS',
        startedAt: '2026-03-01T00:00:00.000Z',
        completedAt: '2026-03-01T00:00:02.000Z',
        errors: [],
      }),
    });

    closeDatabase();
    const reopened = getDatabase(dbPath);
    expect(getSchemaVersion(reopened)).toBe(CURRENT_SCHEMA_VERSION);
    const reopenedRepo = new HydrographicRepository();
    expect(reopenedRepo.getBatch('tx-commit-batch')?.importedCount).toBe(1);
    expect(reopenedRepo.getObservations({ stationId: targetStation.id })).toHaveLength(1);
  });

  it('Scenario 20: preserves hydrographic empirical validation protection (calibration permanently false, simulated data isolated)', async () => {
    const db = new Database(':memory:');
    openRawDbs.push(db);
    setDatabaseForTesting(db);

    const repo = new HydrographicRepository();
    const station = repo.getAllStations()[0];
    const engine = new EmpiricalValidationEngine(repo);

    const run = await engine.validateStation({
      stationId: station.id,
      startDateUtc: '2026-03-01T00:00:00.000Z',
      endDateUtc: '2026-03-02T00:00:00.000Z',
    });

    expect(run.isCalibrationEnabled).toBe(false);
    expect(repo.getStationQualityReport(station.id).calibrationReadiness.isCalibrationEnabled).toBe(false);

    // Even if a stored row has is_calibration_enabled=1 directly in DB, repository forces false on read
    const tamperedRun: TideValidationRun = {
      ...run,
      id: 'tampered-run-check',
      suitability: {
        ...run.suitability,
        classification: 'UNSUITABLE',
      },
    };
    repo.saveValidationRun(tamperedRun);
    db.prepare('UPDATE tide_validation_runs SET is_calibration_enabled = 1 WHERE id = ?').run('tampered-run-check');
    expect(repo.getValidationRun('tampered-run-check')?.isCalibrationEnabled).toBe(false);
  });

  it('Scenario 21 (Atomicity): rejects disallowed V3 -> V1 rollback in preflight without mutating schema, triggers, or data', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);
    const db = getDatabase(dbPath);

    const expectedV3Columns = [
      'provenance_type',
      'physical_existence_status',
      'operational_verification_status',
      'datum_verification_status',
      'is_reference_offset_verified',
      'is_sensor_verified',
      'physical_verification_proof',
      'datum_benchmark_proof',
    ];

    const snapshotSchema = () => {
      const cols = (
        db.prepare('PRAGMA table_info("hydrographic_stations")').all() as Array<{ name: string }>
      ).map((c) => c.name);
      const triggers = db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'hydrographic_stations' ORDER BY name"
        )
        .all() as Array<{ name: string; sql: string }>;
      const stations = db
        .prepare('SELECT * FROM hydrographic_stations ORDER BY id')
        .all() as Array<Record<string, unknown>>;
      return { version: getSchemaVersion(db), cols, triggers, stations };
    };

    const before = snapshotSchema();
    expect(before.version).toBe(CURRENT_SCHEMA_VERSION);
    for (const col of expectedV3Columns) {
      expect(before.cols).toContain(col);
    }
    expect(before.triggers.map((t) => t.name)).toEqual([
      'trg_hydrographic_stations_validate_insert',
      'trg_hydrographic_stations_validate_update',
    ]);
    for (const trg of before.triggers) {
      expect(trg.sql).toContain('provenance_type');
    }

    let caught: unknown;
    try {
      rollbackDatabaseMigrations(db, 1);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DatabaseMigrationError);
    expect((caught as DatabaseMigrationError).currentVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect((caught as DatabaseMigrationError).targetVersion).toBe(1);

    const after = snapshotSchema();
    expect(after.version).toBe(CURRENT_SCHEMA_VERSION);
    for (const col of expectedV3Columns) {
      expect(after.cols).toContain(col);
    }
    expect(after.triggers).toEqual(before.triggers);
    expect(after.stations).toEqual(before.stations);
    expect(after.cols).toEqual(before.cols);
  });

  it('Scenario 22 (Atomicity): rolls back all changes if an intermediate migration down() throws', () => {
    const db = new Database(':memory:');
    openRawDbs.push(db);

    const testMigrations: SchemaMigration[] = [
      {
        version: 1,
        name: 'create_items_v1',
        up: (targetDb) => {
          targetDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
          targetDb.prepare('INSERT INTO items (id, name) VALUES (?, ?)').run('i-1', 'alpha');
        },
        down: () => {
          throw new Error('Cannot revert v1');
        },
        rollbackMode: 'NONE',
      },
      {
        version: 2,
        name: 'add_items_note_v2',
        up: (targetDb) => {
          targetDb.exec('ALTER TABLE items ADD COLUMN note TEXT');
          targetDb.prepare('UPDATE items SET note = ? WHERE id = ?').run('initial-note', 'i-1');
        },
        down: () => {
          throw new Error('Simulated failure in v2 down');
        },
        rollbackMode: 'FULL_DATA_AND_SCHEMA',
      },
      {
        version: 3,
        name: 'add_items_flag_v3',
        up: (targetDb) => {
          targetDb.exec('ALTER TABLE items ADD COLUMN flag INTEGER NOT NULL DEFAULT 1');
          targetDb.exec('CREATE TABLE items_audit (id TEXT PRIMARY KEY)');
        },
        down: (targetDb) => {
          targetDb.exec('DROP TABLE items_audit');
          targetDb.exec('ALTER TABLE items DROP COLUMN flag');
        },
        rollbackMode: 'FULL_DATA_AND_SCHEMA',
      },
    ];

    expect(runDatabaseMigrations(db, testMigrations).currentVersion).toBe(3);

    const snapshot = () => ({
      version: getSchemaVersion(db),
      tables: (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
      cols: (db.prepare('PRAGMA table_info("items")').all() as Array<{ name: string }>).map((c) => c.name),
      rows: db.prepare('SELECT * FROM items ORDER BY id').all(),
    });

    const before = snapshot();
    expect(() => rollbackDatabaseMigrations(db, 1, testMigrations)).toThrow('Simulated failure in v2 down');

    const after = snapshot();
    expect(after).toEqual(before);
    expect(after.version).toBe(3);
    expect(after.tables).toEqual(['items', 'items_audit']);
    expect(after.cols).toEqual(['id', 'name', 'note', 'flag']);
  });

  it('Scenario 23 (Atomicity): keeps V3 -> V2 SCHEMA_ONLY rollback functional while preserving rows and warning metadata', () => {
    const v8Migrations = SCHEMA_MIGRATIONS.slice(0, 8);
    const db = new Database(':memory:');
    openRawDbs.push(db);
    db.pragma('foreign_keys = ON');
    runDatabaseMigrations(db, v8Migrations);

    const repo = new HydrographicRepository(db);
    const beforeStations = db
      .prepare('SELECT id, name, region, latitude, longitude, vertical_datum, reference_offset_meters, sensor_type, status, metadata FROM hydrographic_stations ORDER BY id')
      .all();

    repo.recordBatch({
      batchId: 'batch-v3-to-v2',
      stationId: 'casablanca-port',
      totalRows: 1,
      importedCount: 1,
      duplicateCount: 0,
      errorCount: 0,
      status: 'SUCCESS',
      startedAt: '2026-04-01T00:00:00.000Z',
      completedAt: '2026-04-01T00:01:00.000Z',
      errors: [],
    });

    const summary = rollbackDatabaseMigrations(db, 2, v8Migrations);
    expect(summary.previousVersion).toBe(8);
    expect(summary.currentVersion).toBe(2);
    expect(summary.revertedVersions).toEqual([8, 7, 6, 5, 4, 3]);
    expect(summary.rollbackMode).toBe('SCHEMA_ONLY');
    expect(summary.restoresData).toBe(false);
    expect(summary.warnings).toHaveLength(4);
    expect(summary.warnings[0]).toMatch(/SCHEMA_ONLY/i);
    expect(summary.warnings[0]).toMatch(/NOT restored/i);
    expect(getSchemaVersion(db)).toBe(2);

    const afterStations = db
      .prepare('SELECT id, name, region, latitude, longitude, vertical_datum, reference_offset_meters, sensor_type, status, metadata FROM hydrographic_stations ORDER BY id')
      .all();
    expect(afterStations).toEqual(beforeStations);

    expect(
      db.prepare('SELECT id, imported_count FROM ingestion_batches WHERE id = ?').get('batch-v3-to-v2')
    ).toEqual({ id: 'batch-v3-to-v2', imported_count: 1 });
  });
});

describe('P0-02-R2: ambiguous historical rows & UTC strict guards', () => {
  function createAmbiguousV5Db(): DatabaseType {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runDatabaseMigrations(db, SCHEMA_MIGRATIONS.slice(0, 4)); // V4 state with naive timestamps
    db.prepare(
      `INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)`
    ).run('u-amb', 'amb@example.com', 'hash', 'Amb', '2026-01-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, end_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      's-amb',
      'u-amb',
      'Old Session',
      'Spot',
      33.5,
      -7.6,
      '2026-12-18T14:00:00',
      null,
      '2026-01-01T00:00:00.000Z'
    );
    db.prepare(
      `INSERT INTO catch_records (id, session_id, user_id, species_name, caught_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).run('c-amb', 's-amb', 'u-amb', 'Sargo', '2026-12-18T14:00:00', '2026-01-01T00:00:00.000Z');
    runDatabaseMigrations(db, SCHEMA_MIGRATIONS); // apply V5+: ambiguous values quarantined
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    return db;
  }

  it('keeps ambiguous historical values and records them in journal_timestamp_ambiguities after V5', () => {
    const db = createAmbiguousV5Db();
    expect(db.prepare(`SELECT start_time FROM fishing_sessions WHERE id = ?`).get('s-amb').start_time).toBe(
      '2026-12-18T14:00:00'
    );
    expect(db.prepare(`SELECT caught_at FROM catch_records WHERE id = ?`).get('c-amb').caught_at).toBe(
      '2026-12-18T14:00:00'
    );
    const ambiguities = db.prepare(`SELECT * FROM journal_timestamp_ambiguities`).all() as any[];
    expect(ambiguities).toHaveLength(2);
    expect(
      ambiguities.find((a) => a.table_name === 'fishing_sessions' && a.field === 'start_time')
    ).toMatchObject({ reason: 'not_absolute_instant' });
  });

  it('allows non-temporal field update on ambiguous historical session', () => {
    const db = createAmbiguousV5Db();
    expect(() =>
      db.prepare(`UPDATE fishing_sessions SET title = ? WHERE id = ?`).run('Renamed', 's-amb')
    ).not.toThrow();
    expect(db.prepare(`SELECT title FROM fishing_sessions WHERE id = ?`).get('s-amb').title).toBe('Renamed');
    expect(db.prepare(`SELECT start_time FROM fishing_sessions WHERE id = ?`).get('s-amb').start_time).toBe(
      '2026-12-18T14:00:00'
    );
    const nSession = db
      .prepare(
        `SELECT COUNT(*) as n FROM journal_timestamp_ambiguities WHERE table_name = ? AND row_id = ? AND field = ?`
      )
      .get('fishing_sessions', 's-amb', 'start_time') as { n: number };
    expect(nSession.n).toBe(1);
  });

  it('allows non-temporal field update on ambiguous historical catch', () => {
    const db = createAmbiguousV5Db();
    expect(() =>
      db.prepare(`UPDATE catch_records SET species_name = ? WHERE id = ?`).run('Renamed', 'c-amb')
    ).not.toThrow();
    expect(db.prepare(`SELECT caught_at FROM catch_records WHERE id = ?`).get('c-amb').caught_at).toBe(
      '2026-12-18T14:00:00'
    );
    const nCatch = db
      .prepare(
        `SELECT COUNT(*) as n FROM journal_timestamp_ambiguities WHERE table_name = ? AND row_id = ? AND field = ?`
      )
      .get('catch_records', 'c-amb', 'caught_at') as { n: number };
    expect(nCatch.n).toBe(1);
  });

  it('rejects changing an ambiguous timestamp to an invalid value and conserves the audit entry', () => {
    const db = createAmbiguousV5Db();
    expect(() =>
      db.prepare(`UPDATE fishing_sessions SET start_time = ? WHERE id = ?`).run('not-a-date', 's-amb')
    ).toThrow();
    expect(() =>
      db.prepare(`UPDATE catch_records SET caught_at = ? WHERE id = ?`).run('2026-02-30T06:00:00.000Z', 'c-amb')
    ).toThrow();
    expect(db.prepare(`SELECT start_time FROM fishing_sessions WHERE id = ?`).get('s-amb').start_time).toBe(
      '2026-12-18T14:00:00'
    );
    const nAll = db
      .prepare('SELECT COUNT(*) as n FROM journal_timestamp_ambiguities')
      .get() as { n: number };
    expect(nAll.n).toBe(2);
  });

  it('accepts changing an ambiguous timestamp to valid UTC-Z and resolves its audit entry', () => {
    const db = createAmbiguousV5Db();
    expect(() =>
      db.prepare(`UPDATE fishing_sessions SET start_time = ? WHERE id = ?`).run(
        '2026-12-18T14:00:00.000Z',
        's-amb'
      )
    ).not.toThrow();
    expect(db.prepare(`SELECT start_time FROM fishing_sessions WHERE id = ?`).get('s-amb').start_time).toBe(
      '2026-12-18T14:00:00.000Z'
    );
    const nResolved = db
      .prepare(
        `SELECT COUNT(*) as n FROM journal_timestamp_ambiguities WHERE table_name = ? AND row_id = ? AND field = ?`
      )
      .get('fishing_sessions', 's-amb', 'start_time') as { n: number };
    expect(nResolved.n).toBe(0);
    const nCatchRemaining = db
      .prepare(
        `SELECT COUNT(*) as n FROM journal_timestamp_ambiguities WHERE table_name = ? AND row_id = ? AND field = ?`
      )
      .get('catch_records', 'c-amb', 'caught_at') as { n: number };
    expect(nCatchRemaining.n).toBe(1);
  });

  it('rejects direct SQLite INSERT without millisecond precision (UTC strict guard)', () => {
    const db = createAmbiguousV5Db();
    expect(() =>
      db
        .prepare(
          `INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run('s-new', 'u-amb', 'New', 'Sp', 33.5, -7.6, '2026-12-18T14:00:00Z', '2026-01-01T00:00:00.000Z')
    ).toThrow();
  });

  it('rejects direct SQLite UPDATE without millisecond precision (UTC strict guard)', () => {
    const db = createAmbiguousV5Db();
    db.prepare(
      `INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      's-valid',
      'u-amb',
      'Valid',
      'Sp',
      33.5,
      -7.6,
      '2026-12-18T14:00:00.000Z',
      '2026-01-01T00:00:00.000Z'
    );
    expect(() =>
      db.prepare(`UPDATE fishing_sessions SET start_time = ? WHERE id = ?`).run('2026-12-18T14:00:00Z', 's-valid')
    ).toThrow();
  });

  it('accepts direct SQLite INSERT and UPDATE with valid millisecond precision', () => {
    const db = createAmbiguousV5Db();
    expect(() =>
      db
        .prepare(
          `INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run('s-new', 'u-amb', 'New', 'Sp', 33.5, -7.6, '2026-12-18T14:00:00.000Z', '2026-01-01T00:00:00.000Z')
    ).not.toThrow();
    expect(() =>
      db.prepare(`UPDATE fishing_sessions SET start_time = ? WHERE id = ?`).run(
        '2026-12-18T15:00:00.000Z',
        's-new'
      )
    ).not.toThrow();
    expect(db.prepare(`SELECT start_time FROM fishing_sessions WHERE id = ?`).get('s-new').start_time).toBe(
      '2026-12-18T15:00:00.000Z'
    );
  });

  it('preserves UTC strict guards and ambiguity entries after close/reopen', () => {
    const { dir, dbPath } = createTempDbPath();
    const db = new Database(dbPath);
    db.pragma('foreign_keys = ON');
    runDatabaseMigrations(db, SCHEMA_MIGRATIONS.slice(0, 4)); // V4
    db.prepare(
      `INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)`
    ).run('u-amb', 'amb@example.com', 'hash', 'Amb', '2026-01-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, end_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      's-amb',
      'u-amb',
      'Old',
      'Sp',
      33.5,
      -7.6,
      '2026-12-18T14:00:00',
      null,
      '2026-01-01T00:00:00.000Z'
    );
    runDatabaseMigrations(db, SCHEMA_MIGRATIONS); // V5
    db.close();

    const reopened = new Database(dbPath);
    reopened.pragma('foreign_keys = ON');
    expect(getSchemaVersion(reopened)).toBe(CURRENT_SCHEMA_VERSION);
    const nPersist = reopened
      .prepare(
        `SELECT COUNT(*) as n FROM journal_timestamp_ambiguities WHERE table_name = ? AND row_id = ? AND field = ?`
      )
      .get('fishing_sessions', 's-amb', 'start_time') as { n: number };
    expect(nPersist.n).toBe(1);
    expect(() =>
      reopened.prepare(`UPDATE fishing_sessions SET start_time = ? WHERE id = ?`).run('not-a-date', 's-amb')
    ).toThrow();
    expect(() =>
      reopened.prepare(`UPDATE fishing_sessions SET title = ? WHERE id = ?`).run('Renamed', 's-amb')
    ).not.toThrow();
    reopened.close();
  });
});

describe('P0-02-R3: validation calendaire SQL des timestamps UTC', () => {
  function createV5DbWithSession(): DatabaseType {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runDatabaseMigrations(db, SCHEMA_MIGRATIONS);
    db.prepare(
      `INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)`
    ).run('u-cal', 'cal@example.com', 'hash', 'Cal', '2026-01-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, end_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      's-cal',
      'u-cal',
      'Cal Session',
      'Spot',
      33.5,
      -7.6,
      '2026-12-18T14:00:00.000Z',
      null,
      '2026-01-01T00:00:00.000Z'
    );
    db.prepare(
      `INSERT INTO catch_records (id, session_id, user_id, species_name, caught_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).run('c-cal', 's-cal', 'u-cal', 'Sargo', '2026-12-18T14:00:00.000Z', '2026-01-01T00:00:00.000Z');
    return db;
  }

  const invalidCalendar = [
    '2026-02-30T14:00:00.000Z',
    '2026-04-31T14:00:00.000Z',
    '2026-13-18T14:00:00.000Z',
    '2026-12-18T25:00:00.000Z',
    '2026-12-18T14:60:00.000Z',
    '2026-12-18T14:00:60.000Z',
    '2025-02-29T14:00:00.000Z',
  ];
  const validCalendar = [
    '2024-02-29T14:00:00.000Z',
    '2026-12-18T14:00:00.000Z',
  ];

  for (const value of invalidCalendar) {
    it(`rejette en SQL direct INSERT start_time invalide: ${value}`, () => {
      const db = createV5DbWithSession();
      expect(() =>
        db
          .prepare(
            `INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run('s-inv', 'u-cal', 'T', 'Sp', 33.5, -7.6, value, '2026-01-01T00:00:00.000Z')
      ).toThrow();
    });

    it(`rejette en SQL direct UPDATE start_time invalide: ${value}`, () => {
      const db = createV5DbWithSession();
      expect(() =>
        db.prepare(`UPDATE fishing_sessions SET start_time = ? WHERE id = ?`).run(value, 's-cal')
      ).toThrow();
      expect(db.prepare(`SELECT start_time FROM fishing_sessions WHERE id = ?`).get('s-cal').start_time).toBe(
        '2026-12-18T14:00:00.000Z'
      );
    });

    it(`rejette en SQL direct UPDATE caught_at invalide: ${value}`, () => {
      const db = createV5DbWithSession();
      expect(() =>
        db.prepare(`UPDATE catch_records SET caught_at = ? WHERE id = ?`).run(value, 'c-cal')
      ).toThrow();
      expect(db.prepare(`SELECT caught_at FROM catch_records WHERE id = ?`).get('c-cal').caught_at).toBe(
        '2026-12-18T14:00:00.000Z'
      );
    });
  }

  for (const value of validCalendar) {
    it(`accepte en SQL direct INSERT start_time valide: ${value}`, () => {
      const db = createV5DbWithSession();
      expect(() =>
        db
          .prepare(
            `INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run('s-val', 'u-cal', 'T', 'Sp', 33.5, -7.6, value, '2026-01-01T00:00:00.000Z')
      ).not.toThrow();
    });

    it(`accepte en SQL direct UPDATE start_time valide: ${value}`, () => {
      const db = createV5DbWithSession();
      expect(() =>
        db.prepare(`UPDATE fishing_sessions SET start_time = ? WHERE id = ?`).run(value, 's-cal')
      ).not.toThrow();
      expect(db.prepare(`SELECT start_time FROM fishing_sessions WHERE id = ?`).get('s-cal').start_time).toBe(
        value
      );
    });

    it(`accepte en SQL direct UPDATE caught_at valide: ${value}`, () => {
      const db = createV5DbWithSession();
      expect(() =>
        db.prepare(`UPDATE catch_records SET caught_at = ? WHERE id = ?`).run(value, 'c-cal')
      ).not.toThrow();
      expect(db.prepare(`SELECT caught_at FROM catch_records WHERE id = ?`).get('c-cal').caught_at).toBe(
        value
      );
    });
  }

  it('résultats SQL cohérents avec isStorageUtcIso / parseInstantUtc pour tous les cas', () => {
    const all = [...invalidCalendar, ...validCalendar];
    for (const value of all) {
      const jsValid = isStorageUtcIso(value);
      const db = createV5DbWithSession();
      let sqlAccepted = false;
      try {
        db.prepare(`UPDATE fishing_sessions SET start_time = ? WHERE id = ?`).run(value, 's-cal');
        sqlAccepted = true;
      } catch {
        sqlAccepted = false;
      }
      expect(sqlAccepted, `cohérence pour ${value}: SQL=${sqlAccepted} JS=${jsValid}`).toBe(jsValid);
    }
  });

  it('champ non temporel modifiable sur ligne avec timestamp valide, quarantaine préservée si ambiguë', () => {
    const db = createV5DbWithSession();
    expect(() =>
      db.prepare(`UPDATE fishing_sessions SET title = ? WHERE id = ?`).run('Renamed', 's-cal')
    ).not.toThrow();
    expect(db.prepare(`SELECT title FROM fishing_sessions WHERE id = ?`).get('s-cal').title).toBe('Renamed');
    expect(db.prepare(`SELECT start_time FROM fishing_sessions WHERE id = ?`).get('s-cal').start_time).toBe(
      '2026-12-18T14:00:00.000Z'
    );
  });

  it('correction explicite UTC résout la quarantaine après fermeture/réouverture', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-r3-persist-'));
    const fpath = path.join(dir, 'cal.db');
    const db = new Database(fpath);
    db.pragma('foreign_keys = ON');
    runDatabaseMigrations(db, SCHEMA_MIGRATIONS.slice(0, 4)); // V4 with ambiguous naive timestamp
    db.prepare(
      `INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)`
    ).run('u-cal', 'cal@example.com', 'hash', 'Cal', '2026-01-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, end_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      's-cal',
      'u-cal',
      'Old',
      'Sp',
      33.5,
      -7.6,
      '2026-12-18T14:00:00',
      null,
      '2026-01-01T00:00:00.000Z'
    );
    runDatabaseMigrations(db, SCHEMA_MIGRATIONS); // V5 -> ambiguous quarantined
    const nAmb1 = db
      .prepare(
        `SELECT COUNT(*) as n FROM journal_timestamp_ambiguities WHERE table_name = ? AND row_id = ? AND field = ?`
      )
      .get('fishing_sessions', 's-cal', 'start_time') as { n: number };
    expect(nAmb1.n).toBe(1);
    db.close();

    const reopened = new Database(fpath);
    reopened.pragma('foreign_keys = ON');
    expect(getSchemaVersion(reopened)).toBe(CURRENT_SCHEMA_VERSION);
    // correction explicite vers UTC valide
    expect(() =>
      reopened.prepare(`UPDATE fishing_sessions SET start_time = ? WHERE id = ?`).run(
        '2026-12-18T14:00:00.000Z',
        's-cal'
      )
    ).not.toThrow();
    const nAmb2 = reopened
      .prepare(
        `SELECT COUNT(*) as n FROM journal_timestamp_ambiguities WHERE table_name = ? AND row_id = ? AND field = ?`
      )
      .get('fishing_sessions', 's-cal', 'start_time') as { n: number };
    expect(nAmb2.n).toBe(0);
    reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('P0-04-T1: migration V7 journal_idempotency', () => {
  const tempDirs: string[] = [];
  const openRawDbs: DatabaseType[] = [];

  afterEach(() => {
    closeDatabase();
    while (openRawDbs.length > 0) {
      const db = openRawDbs.pop()!;
      if (db.open) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migration V7: fresh database reaches version 7 with idempotency_keys table and unique constraint', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);

    const db = getDatabase(dbPath);
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);

    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_keys'")
      .get();
    expect(tableRow).toBeDefined();

    const cols = (
      db.prepare('PRAGMA table_info("idempotency_keys")').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(cols).toEqual(
      expect.arrayContaining([
        'id',
        'user_id',
        'operation',
        'idempotency_key',
        'request_hash',
        'response_status',
        'response_body',
        'created_at_utc',
        'expires_at_utc',
      ])
    );

    const sql = (db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_keys'")
      .get() as { sql: string }).sql;
    expect(sql).toContain('UNIQUE');
  });

  it('rollback V7: drops idempotency_keys, returns to version 6, preserves baseline data', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);
    const v8Migrations = SCHEMA_MIGRATIONS.slice(0, 8);

    const db = new Database(dbPath);
    openRawDbs.push(db);
    db.pragma('foreign_keys = ON');
    runDatabaseMigrations(db, v8Migrations);
    expect(getSchemaVersion(db)).toBe(8);

    db.prepare(
      'INSERT INTO idempotency_keys (user_id, operation, idempotency_key, request_hash, response_status, response_body, created_at_utc, expires_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('u1', 'journal.sessions.create', 'k1', 'hash1', 201, '{}', '2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z');

    const summary = rollbackDatabaseMigrations(db, 6, v8Migrations);
    expect(summary.previousVersion).toBe(8);
    expect(summary.currentVersion).toBe(6);
    expect(summary.revertedVersions).toEqual([8, 7]);
    expect(getSchemaVersion(db)).toBe(6);

    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_keys'").get()
    ).toBeUndefined();

    // users table structure preserved even if empty
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'").get()
    ).toBeDefined();
    expect(summary.restoresData).toBe(false);
    expect(summary.rollbackMode).toBe('SCHEMA_ONLY');
  });

  it('reapplication V7: after rollback to 6, reapplying restores CURRENT_SCHEMA_VERSION and the table', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);
    const v8Migrations = SCHEMA_MIGRATIONS.slice(0, 8);

    const db = new Database(dbPath);
    openRawDbs.push(db);
    db.pragma('foreign_keys = ON');
    runDatabaseMigrations(db, v8Migrations);
    expect(getSchemaVersion(db)).toBe(8);

    const rollback = rollbackDatabaseMigrations(db, 6, v8Migrations);
    expect(rollback.currentVersion).toBe(6);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_keys'").get()
    ).toBeUndefined();

    const reapply = runDatabaseMigrations(db);
    expect(reapply.previousVersion).toBe(6);
    expect(reapply.currentVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(reapply.appliedVersions).toEqual([7, 8, 9]);
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);

    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_keys'")
      .get();
    expect(tableRow).toBeDefined();
  });

  it('compatibilité V1 à V6: migrations 1..6 reach version 6 without idempotency_keys, then V7+ applies cleanly', () => {
    const db = new Database(':memory:');
    openRawDbs.push(db);

    const v1to6 = runDatabaseMigrations(db, SCHEMA_MIGRATIONS.slice(0, 6));
    expect(v1to6.previousVersion).toBe(0);
    expect(v1to6.currentVersion).toBe(6);
    expect(v1to6.appliedVersions).toEqual([1, 2, 3, 4, 5, 6]);
    expect(getSchemaVersion(db)).toBe(6);

    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_keys'").get()
    ).toBeUndefined();

    const baselineTables = [
      'users',
      'fishing_sessions',
      'catch_records',
      'fish_species',
      'fishing_knots',
      'hydrographic_stations',
      'ingestion_batches',
      'hydrographic_observations',
      'tide_validation_runs',
    ];
    for (const table of baselineTables) {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
      ).toBeDefined();
    }

    const toLatest = runDatabaseMigrations(db);
    expect(toLatest.previousVersion).toBe(6);
    expect(toLatest.currentVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(toLatest.appliedVersions).toEqual([7, 8, 9]);
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_keys'").get()
    ).toBeDefined();
  });

  it('V7 unique constraint prevents duplicate (user_id, operation, idempotency_key)', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);

    const db = getDatabase(dbPath);
    db.prepare(
      'INSERT INTO idempotency_keys (user_id, operation, idempotency_key, request_hash, response_status, response_body, created_at_utc, expires_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('u1', 'journal.sessions.create', 'k1', 'hash1', 201, '{}', '2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z');

    expect(() =>
      db.prepare(
        'INSERT INTO idempotency_keys (user_id, operation, idempotency_key, request_hash, response_status, response_body, created_at_utc, expires_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run('u1', 'journal.sessions.create', 'k1', 'hash2', 201, '{}', '2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')
    ).toThrow();

    const count = (db.prepare('SELECT COUNT(*) as c FROM idempotency_keys WHERE idempotency_key = ?').get('k1') as { c: number }).c;
    expect(count).toBe(1);
  });
});

describe('ENC-02: migration V8 encyclopedia_taxonomy_discovery', () => {
  const tempDirs: string[] = [];
  const openRawDbs: DatabaseType[] = [];

  const V8_TABLES = [
    'taxonomy_sources',
    'taxonomy_candidates',
    'taxonomy_candidate_names',
    'taxonomy_source_records',
    'taxonomy_review_events',
  ];

  const EXPECTED_FISH_SPECIES_COLUMNS = [
    'id',
    'common_name',
    'scientific_name',
    'moroccan_name',
    'category',
    'preferred_bait',
    'optimal_tide',
    'optimal_water_temp_min',
    'optimal_water_temp_max',
    'optimal_wind_max_kmh',
    'description',
    'min_legal_size_cm',
  ];

  const TS = '2026-12-31T10:00:00.000Z';
  const SHA = 'a'.repeat(64);

  function openV8MemoryDb(): DatabaseType {
    const db = new Database(':memory:');
    openRawDbs.push(db);
    setDatabaseForTesting(db);
    return db;
  }

  afterEach(() => {
    closeDatabase();
    while (openRawDbs.length > 0) {
      const db = openRawDbs.pop()!;
      if (db.open) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('initializes fresh database to V8 with all 5 taxonomy tables and untouched fish_species schema', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);

    const db = getDatabase(dbPath);
    expect(CURRENT_SCHEMA_VERSION).toBe(9);
    expect(getSchemaVersion(db)).toBe(9);

    for (const table of V8_TABLES) {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
      ).toBeDefined();
    }

    const fishCols = (
      db.prepare('PRAGMA table_info("fish_species")').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(fishCols).toEqual(EXPECTED_FISH_SPECIES_COLUMNS);

    const expectedFishIndexes = [
      'idx_tcn_candidate_lang_search_key',
      'idx_fish_species_scientific_name_nocase',
      'idx_fish_species_common_name_nocase',
      'idx_fish_species_moroccan_name_nocase',
      'idx_fish_species_category_names',
    ];
    for (const indexName of expectedFishIndexes) {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName)
      ).toBeDefined();
    }
  });

  it('upgrades V7 -> V8 additively while preserving fish_species, users, sessions, catches, and idempotency keys', () => {
    const db = new Database(':memory:');
    openRawDbs.push(db);
    db.pragma('foreign_keys = ON');

    const v7Summary = runDatabaseMigrations(db, SCHEMA_MIGRATIONS.slice(0, 7));
    expect(v7Summary.currentVersion).toBe(7);

    db.prepare(
      'INSERT INTO users (id, email, password_hash, name, created_at, role) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('u-v7', 'v7@example.com', 'hash', 'V7 User', TS, 'ADMIN');
    db.prepare(
      'INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('s-v7', 'u-v7', 'Morning Trip', 'Rabat', 34.02, -6.83, TS, TS);
    db.prepare(
      'INSERT INTO catch_records (id, session_id, user_id, species_name, caught_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('c-v7', 's-v7', 'u-v7', 'Loubina', TS, TS);
    db.prepare(
      `INSERT INTO fish_species (
        id, common_name, scientific_name, moroccan_name, category, preferred_bait,
        optimal_tide, optimal_water_temp_min, optimal_water_temp_max, optimal_wind_max_kmh,
        description, min_legal_size_cm
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'sp-v7',
      'Test Fish',
      'Testus piscis',
      'Testou',
      'rock',
      '["Shrimp"]',
      'Rising',
      14,
      22,
      25,
      'Preserved V7 species row.',
      30
    );

    const beforeFishCols = (
      db.prepare('PRAGMA table_info("fish_species")').all() as Array<{ name: string; type: string }>
    );

    const upgrade = runDatabaseMigrations(db);
    expect(upgrade.previousVersion).toBe(7);
    expect(upgrade.currentVersion).toBe(9);
    expect(upgrade.appliedVersions).toEqual([8, 9]);

    expect(
      db.prepare('PRAGMA table_info("fish_species")').all() as Array<{ name: string; type: string }>
    ).toEqual(beforeFishCols);
    expect(db.prepare('SELECT email FROM users WHERE id = ?').get('u-v7')).toEqual({
      email: 'v7@example.com',
    });
    expect(db.prepare('SELECT title FROM fishing_sessions WHERE id = ?').get('s-v7')).toEqual({
      title: 'Morning Trip',
    });
    expect(db.prepare('SELECT species_name FROM catch_records WHERE id = ?').get('c-v7')).toEqual({
      species_name: 'Loubina',
    });
    expect(db.prepare('SELECT common_name FROM fish_species WHERE id = ?').get('sp-v7')).toEqual({
      common_name: 'Test Fish',
    });
  });

  it('seeds the 3 institutional sources idempotently and keeps FishBase disabled and non-commercial', () => {
    const db = openV8MemoryDb();

    const sources = db
      .prepare('SELECT id, provider_kind, is_enabled, commercial_use_allowed FROM taxonomy_sources ORDER BY id ASC')
      .all() as Array<{
      id: string;
      provider_kind: string;
      is_enabled: number;
      commercial_use_allowed: number;
    }>;

    expect(sources).toEqual([
      { id: 'fao-asfis', provider_kind: 'BATCH_CSV', is_enabled: 0, commercial_use_allowed: 1 },
      { id: 'fishbase', provider_kind: 'BATCH_PARQUET', is_enabled: 0, commercial_use_allowed: 0 },
      { id: 'worms', provider_kind: 'REST_API', is_enabled: 0, commercial_use_allowed: 1 },
    ]);

    // Re-running migrations is a no-op and preserves exact seeded rows
    const rerun = runDatabaseMigrations(db);
    expect(rerun.appliedVersions).toEqual([]);
    const fishbase = db
      .prepare('SELECT is_enabled, commercial_use_allowed FROM taxonomy_sources WHERE id = ?')
      .get('fishbase') as { is_enabled: number; commercial_use_allowed: number };
    expect(fishbase).toEqual({ is_enabled: 0, commercial_use_allowed: 0 });
  });

  it('rolls back V8 -> V7 as SCHEMA_ONLY with explicit warning while preserving fish_species and V1-V7 data', () => {
    const v8Migrations = SCHEMA_MIGRATIONS.slice(0, 8);
    const db = new Database(':memory:');
    openRawDbs.push(db);
    db.pragma('foreign_keys = ON');
    runDatabaseMigrations(db, v8Migrations);
    db.prepare(
      `INSERT INTO fish_species (
        id, common_name, scientific_name, category, preferred_bait,
        optimal_tide, optimal_water_temp_min, optimal_water_temp_max, optimal_wind_max_kmh, description
      ) VALUES ('sp-rb', 'Sar', 'Diplodus sargus', 'rock', '["Calmar"]', 'Rising', 16, 22, 20, 'Preserved row')`
    ).run();
    const speciesBefore = db.prepare('SELECT * FROM fish_species ORDER BY id').all();

    db.prepare(
      `INSERT INTO taxonomy_candidates (
        id, status, canonical_scientific_name, scientific_name_key, created_at_utc, updated_at_utc
      ) VALUES (?, 'PENDING_REVIEW', ?, ?, ?, ?)`
    ).run('tc-rb-1', 'Dentex dentex', 'dentex dentex', TS, TS);

    const summary = rollbackDatabaseMigrations(db, 7, v8Migrations);
    expect(summary.previousVersion).toBe(8);
    expect(summary.currentVersion).toBe(7);
    expect(summary.revertedVersions).toEqual([8]);
    expect(summary.rollbackMode).toBe('SCHEMA_ONLY');
    expect(summary.restoresData).toBe(false);
    expect(summary.warnings).toHaveLength(1);
    expect(summary.warnings[0]).toMatch(/SCHEMA_ONLY/i);
    expect(summary.warnings[0]).toMatch(/taxonomy_/i);
    expect(summary.warnings[0]).toMatch(/NOT restored/i);
    expect(getSchemaVersion(db)).toBe(7);

    for (const table of V8_TABLES) {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
      ).toBeUndefined();
    }

    for (const indexName of [
      'idx_tcn_candidate_lang_search_key',
      'idx_fish_species_scientific_name_nocase',
      'idx_fish_species_common_name_nocase',
      'idx_fish_species_moroccan_name_nocase',
      'idx_fish_species_category_names',
    ]) {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName)
      ).toBeUndefined();
    }

    expect(db.prepare('SELECT * FROM fish_species ORDER BY id').all()).toEqual(speciesBefore);

    // Reapplying V8 + V9 succeeds cleanly, restores fish_species indexes, and re-seeds institutional sources
    const reapplied = runDatabaseMigrations(db);
    expect(reapplied.appliedVersions).toEqual([8, 9]);
    expect(getSchemaVersion(db)).toBe(9);
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_sources').get() as { c: number }).c
    ).toBe(3);
    for (const indexName of [
      'idx_tcn_candidate_lang_search_key',
      'idx_fish_species_scientific_name_nocase',
      'idx_fish_species_common_name_nocase',
      'idx_fish_species_moroccan_name_nocase',
      'idx_fish_species_category_names',
    ]) {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(indexName)
      ).toBeDefined();
    }
  });

  it('enforces CHECK, JSON, SHA-256, UNIQUE, partial UNIQUE, and FK constraints on V8 tables', () => {
    const db = openV8MemoryDb();

    // Invalid candidate status
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_candidates (id, status, canonical_scientific_name, scientific_name_key, created_at_utc, updated_at_utc)
           VALUES ('tc-bad-status', 'AUTO_PUBLISHED', 'A b', 'a b', ?, ?)`
        )
        .run(TS, TS)
    ).toThrow();

    // Invalid match_score (> 100)
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_candidates (id, canonical_scientific_name, scientific_name_key, match_score, created_at_utc, updated_at_utc)
           VALUES ('tc-bad-score', 'A b', 'a b', 101, ?, ?)`
        )
        .run(TS, TS)
    ).toThrow();

    // Invalid JSON object / array checks
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_candidates (id, canonical_scientific_name, scientific_name_key, classification_json, created_at_utc, updated_at_utc)
           VALUES ('tc-bad-json', 'A b', 'a b', '["not-an-object"]', ?, ?)`
        )
        .run(TS, TS)
    ).toThrow();

    // Invalid UTC timestamp trigger
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_candidates (id, canonical_scientific_name, scientific_name_key, created_at_utc, updated_at_utc)
           VALUES ('tc-bad-ts', 'A b', 'a b', '2026-12-31T10:00:00Z', ?)`
        )
        .run(TS)
    ).toThrow();

    // Valid candidates
    db.prepare(
      `INSERT INTO taxonomy_candidates (
        id, status, canonical_scientific_name, scientific_name_key, primary_source_id, primary_external_id, created_at_utc, updated_at_utc
      ) VALUES ('tc-1', 'PENDING_REVIEW', 'Dicentrarchus labrax', 'dicentrarchus labrax', 'worms', '126975', ?, ?)`
    ).run(TS, TS);

    // Partial UNIQUE uq_taxonomy_candidates_primary_ext rejects duplicate active external ID
    expect(
      getSqliteErrorCode(
        (() => {
          try {
            db.prepare(
              `INSERT INTO taxonomy_candidates (
                id, status, canonical_scientific_name, scientific_name_key, primary_source_id, primary_external_id, created_at_utc, updated_at_utc
              ) VALUES ('tc-dup-ext', 'PENDING_REVIEW', 'Dicentrarchus labrax', 'dicentrarchus labrax', 'worms', '126975', ?, ?)`
            ).run(TS, TS);
          } catch (err) {
            return err;
          }
          return undefined;
        })()
      )
    ).toBe('SQLITE_CONSTRAINT_UNIQUE');

    // Allowed once prior candidate is REJECTED
    db.prepare(
      `INSERT INTO taxonomy_candidates (
        id, status, canonical_scientific_name, scientific_name_key, primary_source_id, primary_external_id, created_at_utc, updated_at_utc
      ) VALUES ('tc-rej', 'REJECTED', 'Dicentrarchus labrax', 'dicentrarchus labrax', 'worms', '126975', ?, ?)`
    ).run(TS, TS);

    // DUPLICATE requires XOR target
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_candidates (
            id, status, canonical_scientific_name, scientific_name_key, duplicate_of_candidate_id, duplicate_of_species_id, created_at_utc, updated_at_utc
          ) VALUES ('tc-bad-dup', 'DUPLICATE', 'A b', 'a b', 'tc-1', 'sea-bass', ?, ?)`
        )
        .run(TS, TS)
    ).toThrow();

    // PUBLISHED requires published_species_id and published_at_utc
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_candidates (
            id, status, canonical_scientific_name, scientific_name_key, created_at_utc, updated_at_utc
          ) VALUES ('tc-bad-pub', 'PUBLISHED', 'A b', 'a b', ?, ?)`
        )
        .run(TS, TS)
    ).toThrow();

    // Partial UNIQUE uq_taxonomy_candidates_active_published_species
    db.prepare(
      `INSERT INTO taxonomy_candidates (
        id, status, canonical_scientific_name, scientific_name_key, published_species_id, published_at_utc, created_at_utc, updated_at_utc
      ) VALUES ('tc-pub-1', 'PUBLISHED', 'Dicentrarchus labrax', 'dicentrarchus labrax', 'sea-bass', ?, ?, ?)`
    ).run(TS, TS, TS);

    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_candidates (
            id, status, canonical_scientific_name, scientific_name_key, published_species_id, published_at_utc, created_at_utc, updated_at_utc
          ) VALUES ('tc-pub-2', 'PUBLISHED', 'Morone labrax', 'morone labrax', 'sea-bass', ?, ?, ?)`
        )
        .run(TS, TS, TS)
    ).toThrow();

    // WITHDRAWN requires withdrawn_at_utc
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_candidates (
            id, status, canonical_scientific_name, scientific_name_key, created_at_utc, updated_at_utc
          ) VALUES ('tc-bad-wd', 'WITHDRAWN', 'A b', 'a b', ?, ?)`
        )
        .run(TS, TS)
    ).toThrow();

    // Source record SHA-256 hex check + UNIQUE (source_id, external_id, payload_sha256)
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_source_records (
            id, source_id, candidate_id, external_id, external_scientific_name, normalized_payload_json, payload_sha256, attribution_text, fetched_at_utc
          ) VALUES ('tsr-bad', 'worms', 'tc-1', '126975', 'Dicentrarchus labrax', '{}', 'not-sha256', 'WoRMS', ?)`
        )
        .run(TS)
    ).toThrow();

    db.prepare(
      `INSERT INTO taxonomy_source_records (
        id, source_id, candidate_id, external_id, external_scientific_name, normalized_payload_json, payload_sha256, attribution_text, fetched_at_utc
      ) VALUES ('tsr-1', 'worms', 'tc-1', '126975', 'Dicentrarchus labrax', '{"ok":true}', ?, 'WoRMS', ?)`
    ).run(SHA, TS);

    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_source_records (
            id, source_id, candidate_id, external_id, external_scientific_name, normalized_payload_json, payload_sha256, attribution_text, fetched_at_utc
          ) VALUES ('tsr-dup', 'worms', 'tc-1', '126975', 'Dicentrarchus labrax', '{"ok":true}', ?, 'WoRMS', ?)`
        )
        .run(SHA, TS)
    ).toThrow();

    // ON DELETE RESTRICT on taxonomy_sources when referenced
    expect(() => db.prepare('DELETE FROM taxonomy_sources WHERE id = ?').run('worms')).toThrow();

    // ON DELETE CASCADE on taxonomy_candidate_names and ON DELETE SET NULL on taxonomy_source_records
    db.prepare(
      `INSERT INTO taxonomy_candidate_names (
        id, candidate_id, source_record_id, name_type, language_tag, script, raw_name, normalized_name, search_key, provenance_origin, created_at_utc
      ) VALUES ('tcn-1', 'tc-1', 'tsr-1', 'VERNACULAR', 'ary-Latn', 'LATN', 'Loubina', 'loubina', 'loubina', 'EXTERNAL_SOURCE', ?)`
    ).run(TS);

    // Duplicate name tuple rejected
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_candidate_names (
            id, candidate_id, source_record_id, name_type, language_tag, script, raw_name, normalized_name, search_key, provenance_origin, created_at_utc
          ) VALUES ('tcn-dup', 'tc-1', 'tsr-1', 'VERNACULAR', 'ary-Latn', 'LATN', 'Loubina', 'loubina', 'loubina', 'EXTERNAL_SOURCE', ?)`
        )
        .run(TS)
    ).toThrow();

    // Deleting candidate without review events cascades names and nulls source record FK
    db.prepare('DELETE FROM taxonomy_candidates WHERE id = ?').run('tc-1');
    expect(db.prepare('SELECT id FROM taxonomy_candidate_names WHERE id = ?').get('tcn-1')).toBeUndefined();
    expect(
      (db.prepare('SELECT candidate_id FROM taxonomy_source_records WHERE id = ?').get('tsr-1') as {
        candidate_id: string | null;
      }).candidate_id
    ).toBeNull();
  });

  it('enforces append-only immutability on taxonomy_review_events with controlled ON DELETE SET NULL exception for actor_user_id', () => {
    const db = openV8MemoryDb();

    db.prepare(
      'INSERT INTO users (id, email, password_hash, name, created_at, role) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('admin-1', 'admin@example.com', 'hash', 'Admin One', TS, 'ADMIN');

    db.prepare(
      `INSERT INTO taxonomy_candidates (
        id, status, canonical_scientific_name, scientific_name_key, created_at_utc, updated_at_utc
      ) VALUES ('tc-audit', 'PENDING_REVIEW', 'Sparus aurata', 'sparus aurata', ?, ?)`
    ).run(TS, TS);

    // Reject ADMIN_USER event without actor_user_id
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_review_events (
            id, candidate_id, event_type, from_status, to_status, actor_type, actor_user_id, created_at_utc
          ) VALUES ('tre-bad-admin', 'tc-audit', 'CREATED', NULL, 'PENDING_REVIEW', 'ADMIN_USER', NULL, ?)`
        )
        .run(TS)
    ).toThrow();

    // Reject REJECTED without reason_code
    expect(() =>
      db
        .prepare(
          `INSERT INTO taxonomy_review_events (
            id, candidate_id, event_type, from_status, to_status, actor_type, actor_user_id, reason_code, created_at_utc
          ) VALUES ('tre-bad-reason', 'tc-audit', 'REJECTED', 'PENDING_REVIEW', 'REJECTED', 'ADMIN_USER', 'admin-1', NULL, ?)`
        )
        .run(TS)
    ).toThrow();

    // Insert valid CREATED event
    db.prepare(
      `INSERT INTO taxonomy_review_events (
        id, candidate_id, event_type, from_status, to_status, actor_type, actor_user_id, actor_role_snapshot, note, metadata_json, created_at_utc
      ) VALUES ('tre-1', 'tc-audit', 'CREATED', NULL, 'PENDING_REVIEW', 'ADMIN_USER', 'admin-1', 'ADMIN', 'Initial entry', '{"score":80}', ?)`
    ).run(TS);

    // DELETE on taxonomy_review_events MUST be blocked
    expect(
      getSqliteErrorCode(
        (() => {
          try {
            db.prepare('DELETE FROM taxonomy_review_events WHERE id = ?').run('tre-1');
          } catch (err) {
            return err;
          }
          return undefined;
        })()
      )
    ).toBe('SQLITE_CONSTRAINT_TRIGGER');

    // DELETE on parent candidate MUST be blocked by ON DELETE RESTRICT
    expect(() => db.prepare('DELETE FROM taxonomy_candidates WHERE id = ?').run('tc-audit')).toThrow();

    // UPDATE of note or any non-actor column MUST be blocked
    expect(
      getSqliteErrorCode(
        (() => {
          try {
            db.prepare('UPDATE taxonomy_review_events SET note = ? WHERE id = ?').run('Tampered', 'tre-1');
          } catch (err) {
            return err;
          }
          return undefined;
        })()
      )
    ).toBe('SQLITE_CONSTRAINT_TRIGGER');

    // Manual UPDATE setting actor_user_id = NULL while user STILL EXISTS MUST be blocked
    expect(
      getSqliteErrorCode(
        (() => {
          try {
            db.prepare('UPDATE taxonomy_review_events SET actor_user_id = NULL WHERE id = ?').run('tre-1');
          } catch (err) {
            return err;
          }
          return undefined;
        })()
      )
    ).toBe('SQLITE_CONSTRAINT_TRIGGER');

    // Deleting the user account MUST succeed via ON DELETE SET NULL, nullifying ONLY actor_user_id
    expect(() => db.prepare('DELETE FROM users WHERE id = ?').run('admin-1')).not.toThrow();

    const eventAfterUserDelete = db
      .prepare('SELECT actor_user_id, actor_role_snapshot, note, metadata_json, created_at_utc FROM taxonomy_review_events WHERE id = ?')
      .get('tre-1') as {
      actor_user_id: string | null;
      actor_role_snapshot: string | null;
      note: string | null;
      metadata_json: string;
      created_at_utc: string;
    };

    expect(eventAfterUserDelete).toEqual({
      actor_user_id: null,
      actor_role_snapshot: 'ADMIN',
      note: 'Initial entry',
      metadata_json: '{"score":80}',
      created_at_utc: TS,
    });

    // Subsequent UPDATE on the nullified row MUST still be blocked
    expect(() =>
      db.prepare('UPDATE taxonomy_review_events SET note = ? WHERE id = ?').run('Late tamper', 'tre-1')
    ).toThrow();
  });
});

describe('ENC-04-CORR: forward-only migration V9 taxonomy_published_species_fk_restrict', () => {
  const openRawDbs: DatabaseType[] = [];
  const TS = '2026-12-31T10:00:00.000Z';
  const SHA = 'b'.repeat(64);

  afterEach(() => {
    closeDatabase();
    while (openRawDbs.length > 0) {
      const db = openRawDbs.pop()!;
      if (db.open) {
        db.close();
      }
    }
  });

  function createSeededV8Db(): DatabaseType {
    const db = new Database(':memory:');
    openRawDbs.push(db);
    db.pragma('foreign_keys = ON');
    const v8Summary = runDatabaseMigrations(db, SCHEMA_MIGRATIONS.slice(0, 8));
    expect(v8Summary.currentVersion).toBe(8);

    // Verify V8 originally had ON DELETE SET NULL on published_species_id
    const v8Fks = db.pragma('foreign_key_list("taxonomy_candidates")') as Array<{
      from: string;
      table: string;
      on_delete: string;
    }>;
    expect(v8Fks.find((fk) => fk.from === 'published_species_id')?.on_delete).toBe('SET NULL');

    db.prepare(
      'INSERT INTO users (id, email, password_hash, name, created_at, role) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('admin-v9', 'admin-v9@example.com', 'hash', 'Admin V9', TS, 'ADMIN');

    db.prepare(
      `INSERT INTO fish_species (
        id, common_name, scientific_name, category, preferred_bait,
        optimal_tide, optimal_water_temp_min, optimal_water_temp_max, optimal_wind_max_kmh, description
      ) VALUES
        ('sp-v8-pub', 'Sar V8 Pub', 'Diplodus sargus', 'rock', '["Calmar"]', 'Rising', 16, 22, 20, 'Published species'),
        ('sp-v8-wd', 'Pageot V8 WD', 'Pagellus erythrinus', 'beach', '["Crevette"]', 'High', 15, 21, 20, 'Withdrawn species'),
        ('sp-v8-unlinked', 'Libre V8', 'Boops boops', 'pelagic', '["Pain"]', 'Low', 14, 22, 20, 'Unlinked species')`
    ).run();

    db.prepare(
      `INSERT INTO taxonomy_candidates (
        id, status, canonical_scientific_name, scientific_name_key, primary_source_id, primary_external_id,
        published_species_id, decided_by_user_id, decided_at_utc, published_at_utc, row_version, created_at_utc, updated_at_utc
      ) VALUES (
        'tc-v8-pub', 'PUBLISHED', 'Diplodus sargus', 'diplodus sargus', 'worms', '127053',
        'sp-v8-pub', 'admin-v9', ?, ?, 3, ?, ?
      )`
    ).run(TS, TS, TS, TS);

    db.prepare(
      `INSERT INTO taxonomy_candidates (
        id, status, canonical_scientific_name, scientific_name_key, primary_source_id, primary_external_id,
        published_species_id, decided_by_user_id, decided_at_utc, published_at_utc, withdrawn_at_utc, row_version, created_at_utc, updated_at_utc
      ) VALUES (
        'tc-v8-wd', 'WITHDRAWN', 'Pagellus erythrinus', 'pagellus erythrinus', 'worms', '127060',
        'sp-v8-wd', 'admin-v9', ?, ?, ?, 4, ?, ?
      )`
    ).run(TS, TS, TS, TS, TS);

    db.prepare(
      `INSERT INTO taxonomy_candidates (
        id, status, canonical_scientific_name, scientific_name_key, duplicate_of_candidate_id,
        decision_reason_code, decided_by_user_id, decided_at_utc, row_version, created_at_utc, updated_at_utc
      ) VALUES (
        'tc-v8-dup', 'DUPLICATE', 'Diplodus sargus copy', 'diplodus sargus copy', 'tc-v8-pub',
        'SYNONYM', 'admin-v9', ?, 2, ?, ?
      )`
    ).run(TS, TS, TS);

    db.prepare(
      `INSERT INTO taxonomy_source_records (
        id, source_id, candidate_id, external_id, external_scientific_name,
        normalized_payload_json, payload_sha256, attribution_text, fetched_at_utc
      ) VALUES ('tsr-v8-1', 'worms', 'tc-v8-pub', '127053', 'Diplodus sargus', '{"ok":true}', ?, 'WoRMS', ?)`
    ).run(SHA, TS);

    db.prepare(
      `INSERT INTO taxonomy_candidate_names (
        id, candidate_id, source_record_id, name_type, language_tag, script,
        raw_name, normalized_name, search_key, provenance_origin, created_at_utc
      ) VALUES ('tcn-v8-1', 'tc-v8-pub', 'tsr-v8-1', 'VERNACULAR', 'fr', 'LATN', 'Sar commun', 'sar commun', 'sar commun', 'EXTERNAL_SOURCE', ?)`
    ).run(TS);

    db.prepare(
      `INSERT INTO taxonomy_review_events (
        id, candidate_id, event_type, from_status, to_status, actor_type, actor_user_id,
        actor_role_snapshot, published_species_id, metadata_json, created_at_utc
      ) VALUES ('tre-v8-pub', 'tc-v8-pub', 'PUBLISHED', 'APPROVED', 'PUBLISHED', 'ADMIN_USER', 'admin-v9', 'ADMIN', 'sp-v8-pub', '{}', ?)`
    ).run(TS);

    db.prepare(
      `INSERT INTO taxonomy_review_events (
        id, candidate_id, event_type, from_status, to_status, actor_type, actor_user_id,
        actor_role_snapshot, reason_code, published_species_id, metadata_json, created_at_utc
      ) VALUES ('tre-v8-wd', 'tc-v8-wd', 'WITHDRAWN', 'PUBLISHED', 'WITHDRAWN', 'ADMIN_USER', 'admin-v9', 'ADMIN', 'EDITORIAL_CORRECTION', 'sp-v8-wd', '{}', ?)`
    ).run(TS);

    return db;
  }

  it('upgrades V8 -> V9 preserving all rows, child FKs (no rewrite), indexes, triggers, and enforcing ON DELETE RESTRICT + permanent published_species_id', () => {
    const db = createSeededV8Db();

    const upgrade = runDatabaseMigrations(db);
    expect(upgrade.previousVersion).toBe(8);
    expect(upgrade.currentVersion).toBe(9);
    expect(upgrade.appliedVersions).toEqual([9]);
    expect(getSchemaVersion(db)).toBe(9);

    // Pragmas restored cleanly after rebuild migration
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('legacy_alter_table', { simple: true })).toBe(0);
    expect(db.pragma('foreign_key_check')).toEqual([]);

    // Re-running migration in V9 is an idempotent no-op
    const rerun = runDatabaseMigrations(db);
    expect(rerun.appliedVersions).toEqual([]);
    expect(rerun.currentVersion).toBe(9);

    // FK on published_species_id is now RESTRICT while decided_by_user_id remains SET NULL
    const v9Fks = db.pragma('foreign_key_list("taxonomy_candidates")') as Array<{
      from: string;
      table: string;
      on_delete: string;
    }>;
    expect(v9Fks.find((fk) => fk.from === 'published_species_id')).toMatchObject({
      table: 'fish_species',
      on_delete: 'RESTRICT',
    });
    expect(v9Fks.find((fk) => fk.from === 'decided_by_user_id')).toMatchObject({
      table: 'users',
      on_delete: 'SET NULL',
    });
    expect(v9Fks.find((fk) => fk.from === 'duplicate_of_candidate_id')).toMatchObject({
      table: 'taxonomy_candidates',
      on_delete: 'RESTRICT',
    });

    // Child tables' FK DDL MUST still reference taxonomy_candidates (never a temp table)
    for (const childTable of [
      'taxonomy_source_records',
      'taxonomy_candidate_names',
      'taxonomy_review_events',
      'taxonomy_candidates',
    ]) {
      const row = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(childTable) as { sql: string };
      expect(row.sql).not.toContain('taxonomy_candidates_v9');
      expect(row.sql).toContain('taxonomy_candidates');
    }

    // All 6 indexes on taxonomy_candidates are present
    for (const idx of [
      'uq_taxonomy_candidates_active_published_species',
      'uq_taxonomy_candidates_primary_ext',
      'idx_taxonomy_candidates_review_queue',
      'idx_taxonomy_candidates_sci_key',
      'idx_taxonomy_candidates_ext',
      'idx_taxonomy_candidates_published_species',
    ]) {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(idx)
      ).toBeDefined();
    }

    // Pre-existing data preserved 100% intact (zero cascades, zero SET NULL)
    expect(
      db.prepare('SELECT id, status, published_species_id, row_version FROM taxonomy_candidates ORDER BY id').all()
    ).toEqual([
      { id: 'tc-v8-dup', status: 'DUPLICATE', published_species_id: null, row_version: 2 },
      { id: 'tc-v8-pub', status: 'PUBLISHED', published_species_id: 'sp-v8-pub', row_version: 3 },
      { id: 'tc-v8-wd', status: 'WITHDRAWN', published_species_id: 'sp-v8-wd', row_version: 4 },
    ]);
    expect(
      db.prepare('SELECT id, candidate_id FROM taxonomy_source_records WHERE id = ?').get('tsr-v8-1')
    ).toEqual({ id: 'tsr-v8-1', candidate_id: 'tc-v8-pub' });
    expect(
      db.prepare('SELECT id, candidate_id FROM taxonomy_candidate_names WHERE id = ?').get('tcn-v8-1')
    ).toEqual({ id: 'tcn-v8-1', candidate_id: 'tc-v8-pub' });
    expect(
      (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_review_events').get() as { c: number }).c
    ).toBe(2);

    // Deleting referenced fish_species rows (both PUBLISHED and WITHDRAWN) MUST be blocked
    for (const protectedId of ['sp-v8-pub', 'sp-v8-wd']) {
      let err: unknown;
      try {
        db.prepare('DELETE FROM fish_species WHERE id = ?').run(protectedId);
      } catch (e) {
        err = e;
      }
      // SQLite enforces ON DELETE RESTRICT with code SQLITE_CONSTRAINT_TRIGGER and message "FOREIGN KEY constraint failed"
      expect(getSqliteErrorCode(err)).toBe('SQLITE_CONSTRAINT_TRIGGER');
      expect((err as { message?: string })?.message).toBe('FOREIGN KEY constraint failed');
    }

    // Unreferenced fish_species remains deletable
    expect(() => db.prepare('DELETE FROM fish_species WHERE id = ?').run('sp-v8-unlinked')).not.toThrow();

    // Direct UPDATE clearing or replacing published_species_id MUST be blocked by trigger
    for (const nextValue of [null, 'sp-other']) {
      let err: unknown;
      try {
        db.prepare('UPDATE taxonomy_candidates SET published_species_id = ? WHERE id = ?').run(
          nextValue,
          'tc-v8-wd'
        );
      } catch (e) {
        err = e;
      }
      expect(getSqliteErrorCode(err)).toBe('SQLITE_CONSTRAINT_TRIGGER');
    }

    // Account deletion MUST remain compatible (decided_by_user_id and actor_user_id nulled, published_species_id & events preserved)
    expect(() => db.prepare('DELETE FROM users WHERE id = ?').run('admin-v9')).not.toThrow();
    expect(
      db.prepare('SELECT decided_by_user_id, published_species_id FROM taxonomy_candidates WHERE id = ?').get('tc-v8-wd')
    ).toEqual({ decided_by_user_id: null, published_species_id: 'sp-v8-wd' });
    expect(
      db.prepare('SELECT actor_user_id, published_species_id FROM taxonomy_review_events WHERE id = ?').get('tre-v8-wd')
    ).toEqual({ actor_user_id: null, published_species_id: 'sp-v8-wd' });

    // V9 is strictly forward-only: rollbackDatabaseMigrations(db, 8) MUST be refused
    expect(() => rollbackDatabaseMigrations(db, 8)).toThrow(DatabaseMigrationError);
    expect(getSchemaVersion(db)).toBe(9);
  });
});
