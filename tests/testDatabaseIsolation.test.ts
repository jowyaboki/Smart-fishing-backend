import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { Database as DatabaseType } from 'better-sqlite3';
import { config, loadConfig } from '../src/config';
import { createApp } from '../src/app';
import {
  getDatabase,
  closeDatabase,
  setDatabaseForTesting,
  getSchemaVersion,
  CURRENT_SCHEMA_VERSION,
  TestDatabaseIsolationError,
  isForbiddenRealDatabasePath,
  assertDatabasePathAllowedInCurrentEnv,
} from '../src/data/database';

describe('Test SQLite Isolation Guardrail (SF-P2.13-T13-T2-R1)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selects an isolated :memory: DATABASE_PATH before modules load in test environment', () => {
    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.DATABASE_PATH).toBe(':memory:');
    expect(config.nodeEnv).toBe('test');
    expect(config.databasePath).toBe(':memory:');
    expect(isForbiddenRealDatabasePath(config.databasePath)).toBe(false);
  });

  it('defaults loadConfig() to :memory: in test mode while preserving smart_fishing.db in development and production', () => {
    const testConfig = loadConfig({ NODE_ENV: 'test' });
    expect(testConfig.databasePath).toBe(':memory:');

    const prodConfig = loadConfig({
      NODE_ENV: 'production',
      JWT_SECRET: 'strong-production-secret-key-9876543210-morocco',
      CORS_ORIGIN: 'https://smartfishing.ma',
    });
    expect(prodConfig.databasePath).toBe('smart_fishing.db');

    const devConfig = loadConfig({ NODE_ENV: 'development' });
    expect(devConfig.databasePath).toBe('smart_fishing.db');

    const customProdConfig = loadConfig({
      NODE_ENV: 'production',
      JWT_SECRET: 'strong-production-secret-key-9876543210-morocco',
      CORS_ORIGIN: 'https://smartfishing.ma',
      DATABASE_PATH: '/var/lib/smart-fishing/prod.db',
    });
    expect(customProdConfig.databasePath).toBe('/var/lib/smart-fishing/prod.db');
  });

  it('refuses any attempt to open the real smart_fishing.db path from tests', () => {
    const absoluteRealDbPath = path.resolve(process.cwd(), 'smart_fishing.db');
    const normalizedSlashesPath = absoluteRealDbPath.replace(/\\/g, '/');
    const uriPrefixedSlashesPath = normalizedSlashesPath.startsWith('/')
      ? normalizedSlashesPath
      : `/${normalizedSlashesPath}`;

    const forbiddenVariants = [
      'smart_fishing.db',
      './smart_fishing.db',
      absoluteRealDbPath,
      'file:smart_fishing.db',
      'file:./smart_fishing.db?mode=rwc',
      `file://${absoluteRealDbPath}`,
      `file://${absoluteRealDbPath}?mode=rwc`,
      `file://${uriPrefixedSlashesPath}?mode=rwc&cache=shared`,
      `file://localhost${uriPrefixedSlashesPath}?mode=rwc`,
    ];

    for (const variant of forbiddenVariants) {
      expect(isForbiddenRealDatabasePath(variant)).toBe(true);
      expect(() => assertDatabasePathAllowedInCurrentEnv(variant)).toThrow(
        TestDatabaseIsolationError
      );
      expect(() => getDatabase(variant)).toThrow(TestDatabaseIsolationError);
    }

    // Also blocks setDatabaseForTesting if handed a handle targeting the real DB path
    const fakeRealDbHandle = { name: absoluteRealDbPath } as unknown as DatabaseType;
    expect(() => setDatabaseForTesting(fakeRealDbHandle)).toThrow(TestDatabaseIsolationError);
  });

  it('blocks Windows absolute paths, file:// URIs, relative file: URIs, query parameters, and / vs \\ separator variants', () => {
    const windowsProjectRoot = 'H:\\sites\\Smart-fishing\\Smart-fishing-backend';
    vi.spyOn(process, 'cwd').mockReturnValue(windowsProjectRoot);

    const forbiddenWindowsVariants = [
      'smart_fishing.db',
      './smart_fishing.db',
      '.\\smart_fishing.db',
      'H:\\sites\\Smart-fishing\\Smart-fishing-backend\\smart_fishing.db',
      'H:/sites/Smart-fishing/Smart-fishing-backend/smart_fishing.db',
      'h:\\sites\\Smart-fishing\\Smart-fishing-backend\\smart_fishing.db',
      'file:smart_fishing.db',
      'file:./smart_fishing.db',
      'file:.\\smart_fishing.db',
      'file:./smart_fishing.db?mode=rwc',
      'file:.\\smart_fishing.db?mode=rwc&cache=shared',
      'file:smart_fishing.db#section',
      'file://H:\\sites\\Smart-fishing\\Smart-fishing-backend\\smart_fishing.db',
      'file://H:/sites/Smart-fishing/Smart-fishing-backend/smart_fishing.db',
      'file://H:\\sites\\Smart-fishing\\Smart-fishing-backend\\smart_fishing.db?mode=rwc',
      'file:///H:/sites/Smart-fishing/Smart-fishing-backend/smart_fishing.db',
      'file:///H:\\sites\\Smart-fishing\\Smart-fishing-backend\\smart_fishing.db?mode=rwc',
      'file://localhost/H:/sites/Smart-fishing/Smart-fishing-backend/smart_fishing.db',
      'file://localhost/H:\\sites\\Smart-fishing\\Smart-fishing-backend\\smart_fishing.db?mode=rwc',
      'file:H:/sites/Smart-fishing/Smart-fishing-backend/smart_fishing.db',
      'file:H:\\sites\\Smart-fishing\\Smart-fishing-backend\\smart_fishing.db?mode=rw',
      'FILE:///h%3A/sites/Smart-fishing/Smart-fishing-backend/smart_fishing.db?mode=rwc',
    ];

    for (const variant of forbiddenWindowsVariants) {
      expect(isForbiddenRealDatabasePath(variant)).toBe(true);
      expect(() => assertDatabasePathAllowedInCurrentEnv(variant)).toThrow(
        TestDatabaseIsolationError
      );
    }

    // Allowed Windows/memory variants must remain permitted
    const allowedWindowsVariants = [
      ':memory:',
      'file::memory:',
      'file::memory:?cache=shared',
      'C:\\Users\\Temp\\isolated-test.db',
      'file:///C:/Users/Temp/isolated-test.db?mode=rwc',
      'file://H:\\sites\\Smart-fishing\\Smart-fishing-backend\\isolated-other.db',
    ];

    for (const variant of allowedWindowsVariants) {
      expect(isForbiddenRealDatabasePath(variant)).toBe(false);
      expect(() => assertDatabasePathAllowedInCurrentEnv(variant)).not.toThrow();
    }
  });

  it('allows :memory: and isolated temporary file paths in tests', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-iso-guard-'));
    tempDirs.push(tempDir);
    const tempDbPath = path.join(tempDir, 'isolated-test.db');
    const tempUriSlashes = tempDbPath.replace(/\\/g, '/');
    const tempFileUri = `file://${tempUriSlashes.startsWith('/') ? tempUriSlashes : `/${tempUriSlashes}`}?mode=rwc`;

    expect(isForbiddenRealDatabasePath(':memory:')).toBe(false);
    expect(isForbiddenRealDatabasePath('file::memory:?cache=shared')).toBe(false);
    expect(isForbiddenRealDatabasePath(tempDbPath)).toBe(false);
    expect(isForbiddenRealDatabasePath(tempFileUri)).toBe(false);
    expect(() => assertDatabasePathAllowedInCurrentEnv(':memory:')).not.toThrow();
    expect(() => assertDatabasePathAllowedInCurrentEnv(tempDbPath)).not.toThrow();

    const db = getDatabase(tempDbPath);
    expect(db.name).toBe(tempDbPath);
    expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it('isolates createApp() onto an in-memory database even when called directly without setDatabaseForTesting()', async () => {
    closeDatabase();
    const app = createApp();
    const activeDb = getDatabase();

    expect(activeDb.name).toBe(':memory:');
    expect(getSchemaVersion(activeDb)).toBe(CURRENT_SCHEMA_VERSION);

    const healthRes = await request(app).get('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('ok');

    const speciesRes = await request(app).get('/api/v1/encyclopedia/species');
    expect(speciesRes.status).toBe(200);
    expect(speciesRes.body.count).toBeGreaterThan(0);
  });
});
