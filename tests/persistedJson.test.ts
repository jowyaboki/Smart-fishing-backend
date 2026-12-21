import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
  PersistedDataCorruptionError as RepoCorruptionError,
} from '../src/data/hydrographicRepository';
import { EncyclopediaService } from '../src/services/encyclopediaService';
import {
  PersistedDataCorruptionError,
  isFiniteNumber,
  isNonEmptyString,
  isPlainObject,
  isStringRecord,
  parseNullablePersistedJson,
  parsePersistedJson,
} from '../src/utils/persistedJson';

describe('SF-P2.13-T11-R1 — Shared Persisted JSON Parser & Separation of Concerns', () => {
  let tmpDir: string;
  let db: DatabaseType;
  let repo: HydrographicRepository;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-t11r1-'));
    const dbPath = path.join(tmpDir, 'test_persisted_json.db');
    db = new Database(dbPath);
    db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    setDatabaseForTesting(db);
    repo = new HydrographicRepository(db);
  });

  afterEach(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps EncyclopediaService completely decoupled from hydrographicRepository', () => {
    const encyclopediaSource = fs.readFileSync(
      path.resolve(__dirname, '../src/services/encyclopediaService.ts'),
      'utf-8'
    );

    expect(encyclopediaSource).not.toMatch(/hydrographicRepository/i);
    expect(encyclopediaSource).toContain("from '../utils/persistedJson'");
    expect(RepoCorruptionError).toBe(PersistedDataCorruptionError);
  });

  it('parses valid JSON values and exposes accurate primitive/structure guards', () => {
    expect(parsePersistedJson('{"ok":true,"n":42}', 'test_entity', 'meta', 'id-1')).toEqual({
      ok: true,
      n: 42,
    });
    expect(parsePersistedJson('["sardine","calamari"]', 'fish_species', 'preferred_bait', 'sp-1')).toEqual([
      'sardine',
      'calamari',
    ]);
    expect(parsePersistedJson('[]', 'fishing_knots', 'instructions', 'k-1')).toEqual([]);

    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject([])).toBe(false);
    expect(isFiniteNumber(0)).toBe(true);
    expect(isFiniteNumber(Number.NaN)).toBe(false);
    expect(isFiniteNumber(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isNonEmptyString('ANP')).toBe(true);
    expect(isNonEmptyString('   ')).toBe(false);
    expect(isStringRecord({ waterLevel: 'm', rawUnit: 'cm' })).toBe(true);
    expect(isStringRecord({ waterLevel: 12 })).toBe(false);
  });

  it('throws PersistedDataCorruptionError with context and cause on invalid JSON syntax without leaking raw payload', () => {
    const rawSecretPayload = '{"token":"SECRET_RAW_JSON_99412", broken';
    let caught: unknown;

    try {
      parsePersistedJson(rawSecretPayload, 'hydrographic_stations', 'metadata', 'st-42');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PersistedDataCorruptionError);
    expect(caught).not.toBeInstanceOf(SyntaxError);
    const err = caught as PersistedDataCorruptionError;
    expect(err.status).toBe(500);
    expect(err.entity).toBe('hydrographic_stations');
    expect(err.field).toBe('metadata');
    expect(err.recordId).toBe('st-42');
    expect(err.reason).toBe('invalid JSON syntax');
    expect(err.cause).toBeInstanceOf(SyntaxError);
    expect(err.message).not.toContain('SECRET_RAW_JSON_99412');
    expect(err.message).not.toContain(rawSecretPayload);
  });

  it('distinguishes SQL null/undefined nullable values from empty or whitespace-only strings', () => {
    expect(parseNullablePersistedJson(null, 'hydrographic_stations', 'metadata', 'st-1')).toBeUndefined();
    expect(parseNullablePersistedJson(undefined, 'ingestion_batches', 'errors', 'b-1')).toBeUndefined();

    expect(() =>
      parsePersistedJson(null, 'fish_species', 'preferred_bait', 'sp-1')
    ).toThrow(PersistedDataCorruptionError);

    for (const blank of ['', '   ', '\n\t ']) {
      expect(() =>
        parsePersistedJson(blank, 'fishing_knots', 'instructions', 'k-1')
      ).toThrow(PersistedDataCorruptionError);
      expect(() =>
        parseNullablePersistedJson(blank, 'hydrographic_stations', 'metadata', 'st-1')
      ).toThrow(PersistedDataCorruptionError);
    }
  });

  it('preserves domain root-type and element validations across HydrographicRepository and EncyclopediaService', () => {
    db.prepare('UPDATE hydrographic_stations SET metadata = ? WHERE id = ?').run(
      '["unexpected-array"]',
      'casablanca-port'
    );
    expect(() => repo.getStation('casablanca-port')).toThrow(PersistedDataCorruptionError);

    db.prepare('UPDATE hydrographic_stations SET metadata = NULL WHERE id = ?').run(
      'casablanca-port'
    );
    expect(repo.getStation('casablanca-port')?.metadata).toBeUndefined();

    db.prepare(
      'UPDATE fish_species SET preferred_bait = ? WHERE id = (SELECT id FROM fish_species LIMIT 1)'
    ).run('{"not":"an-array"}');
    expect(() => EncyclopediaService.getAllSpecies()).toThrow(PersistedDataCorruptionError);

    db.prepare(
      'UPDATE fishing_knots SET instructions = ? WHERE id = (SELECT id FROM fishing_knots LIMIT 1)'
    ).run('["Step 1", 123]');
    expect(() => EncyclopediaService.getAllKnots()).toThrow(PersistedDataCorruptionError);
  });
});
