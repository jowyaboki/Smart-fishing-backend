import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Worker } from 'worker_threads';
import Database from 'better-sqlite3';
import {
  getDatabase,
  closeDatabase,
  setDatabaseForTesting,
  SQLITE_BUSY_TIMEOUT_MS,
} from '../src/data/database';
import { HydrographicRepository } from '../src/data/hydrographicRepository';

function createTempDbPath(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-sqlite-t7-'));
  return { dir, dbPath: path.join(dir, 'test.db') };
}

function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe('SQLite busy_timeout & Connection Configuration (P2.13-T7)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    closeDatabase();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      cleanupTempDir(dir);
    }
  });

  it('configures busy_timeout=5000, WAL mode, and foreign_keys=ON on the real connection', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);

    const db = getDatabase(dbPath);
    const busyTimeout = db.pragma('busy_timeout', { simple: true });
    const journalMode = db.pragma('journal_mode', { simple: true });
    const foreignKeys = db.pragma('foreign_keys', { simple: true });

    expect(SQLITE_BUSY_TIMEOUT_MS).toBe(5000);
    expect(busyTimeout).toBe(5000);
    expect(journalMode).toBe('wal');
    expect(foreignKeys).toBe(1);

    // Subsequent calls return the same configured singleton used by repositories
    const sameDb = getDatabase();
    expect(sameDb).toBe(db);

    const repo = new HydrographicRepository();
    expect(repo.getAllStations().length).toBe(5);
    expect(sameDb.pragma('busy_timeout', { simple: true })).toBe(5000);
    expect(sameDb.pragma('journal_mode', { simple: true })).toBe('wal');
  });

  it('waits on a temporary SQLite write lock using busy_timeout and succeeds once released', async () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);

    const appDb = getDatabase(dbPath);

    // Verify that a connection without busy_timeout fails immediately under lock
    const noWaitDb = new Database(dbPath);
    noWaitDb.pragma('busy_timeout = 0');

    const lockWorkerCode = `
      const { workerData, parentPort } = require('worker_threads');
      const Database = require('better-sqlite3');
      const writer = new Database(workerData.dbPath);
      writer.pragma('busy_timeout = 5000');
      writer.exec('BEGIN IMMEDIATE');
      writer.prepare(
        'INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run('worker-user', 'worker@example.com', 'hash', 'Worker', new Date().toISOString());
      parentPort.postMessage('LOCKED');
      setTimeout(() => {
        writer.exec('COMMIT');
        writer.close();
        parentPort.postMessage('RELEASED');
      }, 180);
    `;

    const worker = new Worker(lockWorkerCode, {
      eval: true,
      workerData: { dbPath },
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onMessage = (msg: string) => {
          if (msg === 'LOCKED') {
            worker.off('message', onMessage);
            resolve();
          }
        };
        worker.on('message', onMessage);
        worker.once('error', reject);
      });

      // Connection with busy_timeout=0 fails immediately with SQLITE_BUSY
      let immediateErr: unknown;
      try {
        noWaitDb
          .prepare(
            'INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)'
          )
          .run('nowait-user', 'nowait@example.com', 'hash', 'NoWait', new Date().toISOString());
      } catch (err) {
        immediateErr = err;
      }
      expect(immediateErr).toBeInstanceOf(Error);
      expect((immediateErr as { code?: string }).code).toBe('SQLITE_BUSY');

      // Application connection with busy_timeout=5000 waits and completes the write cleanly
      const start = Date.now();
      appDb
        .prepare(
          'INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run('app-user', 'app@example.com', 'hash', 'App', new Date().toISOString());
      const elapsedMs = Date.now() - start;

      expect(elapsedMs).toBeGreaterThanOrEqual(80);
      const rows = appDb
        .prepare('SELECT id FROM users WHERE id IN (?, ?) ORDER BY id ASC')
        .all('app-user', 'worker-user') as Array<{ id: string }>;
      expect(rows.map((r) => r.id)).toEqual(['app-user', 'worker-user']);
    } finally {
      noWaitDb.close();
      await worker.terminate();
    }
  });

  it('keeps transactional writes working and preserves idempotent closeDatabase()', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);

    const db = getDatabase(dbPath);
    const tx = db.transaction(() => {
      db.prepare(
        'INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run('tx-user', 'tx@example.com', 'hash', 'TxUser', new Date().toISOString());
    });
    tx();

    const row = db.prepare('SELECT id FROM users WHERE id = ?').get('tx-user') as { id: string };
    expect(row.id).toBe('tx-user');
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

    // Calling closeDatabase() multiple times is safe and idempotent
    closeDatabase();
    expect(() => closeDatabase()).not.toThrow();
  });

  it('propagates close() errors without leaving a stale database reference', () => {
    const memDb = new Database(':memory:');
    setDatabaseForTesting(memDb);

    const originalClose = memDb.close.bind(memDb);
    memDb.close = (() => {
      originalClose();
      throw new Error('simulated close failure');
    }) as typeof memDb.close;

    expect(() => closeDatabase()).toThrow('simulated close failure');
    // Second call must be a no-op because the reference was already cleared
    expect(() => closeDatabase()).not.toThrow();
  });
});
