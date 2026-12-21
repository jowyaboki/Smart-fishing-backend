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

  it('keeps transactional writes working and releases singleton idempotently on successful close', () => {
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

    let closeCalls = 0;
    const originalClose = db.close.bind(db);
    db.close = (() => {
      closeCalls++;
      return originalClose();
    }) as typeof db.close;

    // First close succeeds, closes native handle, and releases singleton
    closeDatabase();
    expect(db.open).toBe(false);
    expect(closeCalls).toBe(1);

    // Subsequent calls after successful close have no side effects
    expect(() => closeDatabase()).not.toThrow();
    expect(closeCalls).toBe(1);

    // A fresh call opens a new independent connection
    const reopened = getDatabase(dbPath);
    expect(reopened).not.toBe(db);
    expect(reopened.open).toBe(true);
  });

  it('retains the open connection on real better-sqlite3 close failure, prevents replacement, and allows retry', () => {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);
    const { dir: otherDir, dbPath: otherDbPath } = createTempDbPath();
    tempDirs.push(otherDir);

    const db = getDatabase(dbPath);
    const iterator = db.prepare('SELECT id FROM fish_species').iterate();
    // Advance once so SQLite holds an active iterator on the connection
    const first = iterator.next();
    expect(first.done).toBe(false);

    // better-sqlite3 throws TypeError without closing the handle when iterators > 0
    expect(() => closeDatabase()).toThrow(
      'This database connection is busy executing a query'
    );
    expect(db.open).toBe(true);

    // Singleton must remain the still-open connection (no silent replacement)
    expect(getDatabase()).toBe(db);
    expect(getDatabase(otherDbPath)).toBe(db);

    // Once the iterator finishes, retrying closeDatabase() closes cleanly and releases singleton
    iterator.return?.();
    expect(() => closeDatabase()).not.toThrow();
    expect(db.open).toBe(false);

    // After confirmed close, a new connection can be opened normally
    const nextDb = getDatabase(otherDbPath);
    expect(nextDb).not.toBe(db);
    expect(nextDb.open).toBe(true);
  });

  it('clears the singleton when close() throws after the underlying connection is already closed', () => {
    const memDb = new Database(':memory:');
    setDatabaseForTesting(memDb);

    let closeCalls = 0;
    const originalClose = memDb.close.bind(memDb);
    memDb.close = (() => {
      closeCalls++;
      originalClose();
      throw new Error('simulated post-close failure');
    }) as typeof memDb.close;

    expect(() => closeDatabase()).toThrow('simulated post-close failure');
    expect(memDb.open).toBe(false);
    expect(closeCalls).toBe(1);

    // Second call must be a no-op because the underlying handle is confirmed closed
    expect(() => closeDatabase()).not.toThrow();
    expect(closeCalls).toBe(1);
  });

  it('clears the singleton without throwing if the connection was closed externally', () => {
    const memDb = new Database(':memory:');
    setDatabaseForTesting(memDb);

    memDb.close();
    expect(memDb.open).toBe(false);

    expect(() => closeDatabase()).not.toThrow();
    const freshDb = getDatabase(':memory:');
    expect(freshDb).not.toBe(memDb);
    expect(freshDb.open).toBe(true);
  });
});
