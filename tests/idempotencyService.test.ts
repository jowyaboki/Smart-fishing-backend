import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import { setDatabaseForTesting, closeDatabase, getDatabase } from '../src/data/database';
import {
  runIdempotent,
  computeRequestHash,
  expiresAtUtc,
} from '../src/services/idempotencyService';

describe('Idempotency service — functional guarantees (P0-04-T1)', () => {
  let db: DatabaseType;

  beforeAll(() => {
    db = new Database(':memory:');
    setDatabaseForTesting(db);
  });

  afterAll(() => {
    closeDatabase();
  });

  // ---- J. Canonicalisation ----
  describe('J. Canonicalisation', () => {
    it('produces the same hash for payloads equivalent after normalization', () => {
      const a = { b: 2, a: 1, nested: { z: 3, x: 4 } };
      const b = { a: 1, b: 2, nested: { x: 4, z: 3 } };
      expect(computeRequestHash(a)).toBe(computeRequestHash(b));
    });

    it('produces different hashes for payloads with significant business differences', () => {
      const a = { speciesName: 'Sargo', weightKg: 1.2 };
      const b = { speciesName: 'Sargo', weightKg: 1.3 };
      expect(computeRequestHash(a)).not.toBe(computeRequestHash(b));
    });

    it('treats arrays as ordered (order matters)', () => {
      expect(computeRequestHash([1, 2, 3])).not.toBe(computeRequestHash([3, 2, 1]));
    });
  });

  // ---- A. Replay exact ----
  describe('A. Replay exact', () => {
    it('returns the same status and body on replay; creates a single resource and key', () => {
      const userId = 'u-replay';
      const key = 'replay-key-1';
      const payload = { title: 'Session A', spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: '2026-12-18T06:00:00.000Z' };

      let createdCount = 0;
      const create = () => {
        createdCount++;
        return { id: 'session-' + createdCount, ...payload };
      };

      const first = runIdempotent(userId, 'journal.sessions.create', key, payload, create);
      const second = runIdempotent(userId, 'journal.sessions.create', key, payload, create);

      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      expect(first!.status).toBe(201);
      expect(second!.status).toBe(first!.status);
      expect(second!.body).toEqual(first!.body);
      expect(createdCount).toBe(1);

      const keyRows = db.prepare('SELECT COUNT(*) as c FROM idempotency_keys WHERE user_id = ? AND operation = ? AND idempotency_key = ?').get(userId, 'journal.sessions.create', key) as { c: number };
      expect(keyRows.c).toBe(1);
    });
  });

  // ---- B. Payload différent ----
  describe('B. Payload différent', () => {
    it('returns 409 and creates no second resource on payload mismatch', () => {
      const userId = 'u-conflict';
      const key = 'conflict-key';
      const payload1 = { title: 'Session X', value: 1 };
      const payload2 = { title: 'Session X', value: 2 };

      let createdCount = 0;
      const makeCreate = (p: any) => () => {
        createdCount++;
        return { id: 'res-' + createdCount, ...p };
      };

      const first = runIdempotent(userId, 'op', key, payload1, makeCreate(payload1));
      expect(first!.status).toBe(201);
      expect(createdCount).toBe(1);

      const second = runIdempotent(userId, 'op', key, payload2, makeCreate(payload2));
      expect(second!.status).toBe(409);
      expect(createdCount).toBe(1);

      const keyRows = db.prepare('SELECT COUNT(*) as c FROM idempotency_keys WHERE user_id = ? AND operation = ? AND idempotency_key = ?').get(userId, 'op', key) as { c: number };
      expect(keyRows.c).toBe(1);
    });
  });

  // ---- C. Isolation utilisateur ----
  describe('C. Isolation utilisateur', () => {
    it('keeps two users with the same key and payload independent', () => {
      const key = 'shared-key';
      const payload = { title: 'Shared', value: 1 };

      let createdCount = 0;
      const create = () => {
        createdCount++;
        return { id: 'res-' + createdCount };
      };

      const rA = runIdempotent('userA', 'op', key, payload, create);
      const rB = runIdempotent('userB', 'op', key, payload, create);

      expect(rA!.status).toBe(201);
      expect(rB!.status).toBe(201);
      expect(rA!.body).not.toEqual(rB!.body);
      expect(createdCount).toBe(2);

      const countA = db.prepare('SELECT COUNT(*) as c FROM idempotency_keys WHERE user_id = ? AND idempotency_key = ?').get('userA', key) as { c: number };
      const countB = db.prepare('SELECT COUNT(*) as c FROM idempotency_keys WHERE user_id = ? AND idempotency_key = ?').get('userB', key) as { c: number };
      expect(countA.c).toBe(1);
      expect(countB.c).toBe(1);
    });
  });

  // ---- D. Isolation opération ----
  describe('D. Isolation opération', () => {
    it('keeps session and catch creation with the same key independent', () => {
      const userId = 'u-opiso';
      const key = 'op-key';

      let sessCount = 0;
      let catchCount = 0;
      const rS = runIdempotent(userId, 'journal.sessions.create', key, { title: 'S' }, () => {
        sessCount++;
        return { id: 'sess-' + sessCount };
      });
      const rC = runIdempotent(userId, 'journal.catches.create', key, { speciesName: 'Sargo' }, () => {
        catchCount++;
        return { id: 'catch-' + catchCount };
      });

      expect(rS!.status).toBe(201);
      expect(rC!.status).toBe(201);
      expect(sessCount).toBe(1);
      expect(catchCount).toBe(1);
    });
  });

  // ---- E. Compatibilité sans clé ----
  describe('E. Compatibilité sans clé', () => {
    it('returns null when no key is provided; create is not invoked by runIdempotent', () => {
      let createdCount = 0;
      const result = runIdempotent('u-nokey', 'op', undefined, { x: 1 }, () => {
        createdCount++;
        return { id: 'nokey-' + createdCount };
      });
      expect(result).toBeNull();
      expect(createdCount).toBe(0);

      // second call without key creates again at the route level, not via runIdempotent
      const result2 = runIdempotent('u-nokey', 'op', undefined, { x: 1 }, () => {
        createdCount++;
        return { id: 'nokey-' + createdCount };
      });
      expect(result2).toBeNull();
      expect(createdCount).toBe(0);

      const keyRows = db.prepare('SELECT COUNT(*) as c FROM idempotency_keys WHERE user_id = ?').get('u-nokey') as { c: number };
      expect(keyRows.c).toBe(0);
    });
  });

  // ---- H. Expiration ----
  describe('H. Expiration', () => {
    it('expiresAtUtc returns now + 24h', () => {
      const now = '2026-12-29T10:00:00.000Z';
      const exp = expiresAtUtc(now);
      const diff = new Date(exp).getTime() - new Date(now).getTime();
      expect(diff).toBe(24 * 60 * 60 * 1000);
    });

    it('replays while not expired; re-creates after expiry', () => {
      const userId = 'u-exp';
      const key = 'exp-key';
      const payload = { value: 1 };

      let createdCount = 0;
      const create = () => {
        createdCount++;
        return { id: 'exp-' + createdCount };
      };

      const first = runIdempotent(userId, 'op', key, payload, create);
      expect(first!.status).toBe(201);
      expect(first!.body).toEqual({ id: 'exp-1' });

      // before expiry: replay
      const before = runIdempotent(userId, 'op', key, payload, create);
      expect(before!.status).toBe(201);
      expect(before!.body).toEqual({ id: 'exp-1' });
      expect(createdCount).toBe(1);

      // simulate 24h+ elapsed by expiring the stored key
      db.prepare('UPDATE idempotency_keys SET expires_at_utc = ? WHERE user_id = ? AND operation = ? AND idempotency_key = ?')
        .run('2000-01-01T00:00:00.000Z', userId, 'op', key);

      // after expiry: re-create
      const after = runIdempotent(userId, 'op', key, payload, create);
      expect(after!.status).toBe(201);
      expect(after!.body).toEqual({ id: 'exp-2' });
      expect(createdCount).toBe(2);
    });
  });

  // ---- I. Atomicité ----
  describe('I. Atomicité', () => {
    it('rolls back the partial resource and orphan key on creation failure', () => {
      const userId = 'u-atom';
      db.prepare('INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?,?,?,?,?)')
        .run(userId, 'atom@example.com', 'hash', 'Atom User', '2026-01-01T00:00:00.000Z');

      const key = 'atom-key';
      const payload = { title: 'Partial' };

      const create = () => {
        db.prepare(
          'INSERT INTO fishing_sessions (id, user_id, title, spot_name, latitude, longitude, start_time, created_at) VALUES (?,?,?,?,?,?,?,?)'
        ).run('partial-session-id', userId, 'Partial', 'Spot', 33.5, -7.6, '2026-01-01T06:00:00.000Z', '2026-01-01T06:00:00.000Z');
        throw new Error('Simulated failure during resource creation');
      };

      let thrown: any;
      try {
        runIdempotent(userId, 'journal.sessions.create', key, payload, create);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.message).toBe('Simulated failure during resource creation');

      // no orphan key
      const keyRows = db.prepare('SELECT COUNT(*) as c FROM idempotency_keys WHERE user_id = ? AND idempotency_key = ?').get(userId, key) as { c: number };
      expect(keyRows.c).toBe(0);

      // no partial resource
      const sess = db.prepare('SELECT id FROM fishing_sessions WHERE id = ?').get('partial-session-id');
      expect(sess).toBeUndefined();
    });
  });

  // ---- F. Concurrence réelle (service level) ----
  describe('F. Concurrence réelle', () => {
    it('creates a single resource under concurrent calls', async () => {
      const userId = 'u-conc';
      const key = 'conc-key';
      const payload = { title: 'Conc', value: 1 };

      let createdCount = 0;
      const create = () => {
        createdCount++;
        return { id: 'conc-' + createdCount };
      };

      const calls = Array.from({ length: 10 }, () =>
        Promise.resolve().then(() => runIdempotent(userId, 'op', key, payload, create))
      );

      const results = await Promise.all(calls);
      for (const r of results) {
        expect(r).not.toBeNull();
        expect(r!.status).toBe(201);
        expect(r!.body).toEqual({ id: 'conc-1' });
      }
      expect(createdCount).toBe(1);

      const keyRows = db.prepare('SELECT COUNT(*) as c FROM idempotency_keys WHERE user_id = ? AND operation = ? AND idempotency_key = ?').get(userId, 'op', key) as { c: number };
      expect(keyRows.c).toBe(1);
    });
  });

  // ---- K. Mode de transaction racine (deferred vs immediate) ----
  describe('K. Mode de transaction racine (deferred vs immediate)', () => {
    it('keeps BEGIN (deferred) by default and uses BEGIN IMMEDIATE only when explicitly requested', () => {
      const sqlLog: string[] = [];
      const tracedDb = new Database(':memory:', {
        verbose: (message) => {
          sqlLog.push(String(message).trim());
        },
      });
      setDatabaseForTesting(tracedDb);

      try {
        sqlLog.length = 0;
        const deferredRes = runIdempotent(
          'u-mode',
          'journal.sessions.create',
          'k-deferred',
          { title: 'Deferred' },
          () => ({ id: 'def-1' })
        );
        expect(deferredRes?.status).toBe(201);
        expect(sqlLog).toContain('BEGIN');
        expect(sqlLog).not.toContain('BEGIN IMMEDIATE');

        sqlLog.length = 0;
        const immediateRes = runIdempotent(
          'u-mode',
          'encyclopedia.candidate.publish',
          'k-immediate',
          { speciesId: 'sp-1' },
          () => {
            tracedDb
              .prepare(
                'INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)'
              )
              .run('u-imm-tx', 'imm@example.com', 'hash', 'Imm', '2026-12-31T10:00:00.000Z');
            return { id: 'sp-1' };
          },
          { transactionMode: 'immediate' }
        );
        expect(immediateRes?.status).toBe(201);

        const beginIdx = sqlLog.indexOf('BEGIN IMMEDIATE');
        const selectIdx = sqlLog.findIndex((s) => s.includes('FROM idempotency_keys') && s.startsWith('SELECT'));
        const insertUserIdx = sqlLog.findIndex((s) => s.includes('INSERT INTO users'));
        const insertKeyIdx = sqlLog.findIndex((s) => s.includes('INSERT INTO idempotency_keys'));
        const commitIdx = sqlLog.indexOf('COMMIT');

        expect(beginIdx).toBe(0);
        expect(sqlLog).not.toContain('BEGIN');
        expect(selectIdx).toBeGreaterThan(beginIdx);
        expect(insertUserIdx).toBeGreaterThan(selectIdx);
        expect(insertKeyIdx).toBeGreaterThan(insertUserIdx);
        expect(commitIdx).toBeGreaterThan(insertKeyIdx);
      } finally {
        tracedDb.close();
        setDatabaseForTesting(db);
      }
    });

    it('rethrows non-unique SQLite errors directly without re-reading or converting to 409', () => {
      const sqlLog: string[] = [];
      const tracedDb = new Database(':memory:', {
        verbose: (message) => {
          sqlLog.push(String(message).trim());
        },
      });
      setDatabaseForTesting(tracedDb);

      try {
        // Seed an existing key with same hash to prove a non-unique error does NOT trigger catch replay
        runIdempotent(
          'u-err',
          'op.err',
          'k-busy',
          { v: 1 },
          () => ({ ok: true }),
          { transactionMode: 'immediate' }
        );

        sqlLog.length = 0;
        const busyError = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
        expect(() =>
          runIdempotent(
            'u-err',
            'op.err',
            'k-other-busy',
            { v: 2 },
            () => {
              throw busyError;
            },
            { transactionMode: 'immediate' }
          )
        ).toThrow('database is locked');

        // Rollback occurred and no post-catch SELECT re-read was executed
        const rollbackIdx = sqlLog.indexOf('ROLLBACK');
        expect(rollbackIdx).toBeGreaterThan(-1);
        const selectsAfterRollback = sqlLog
          .slice(rollbackIdx + 1)
          .filter((s) => s.startsWith('SELECT') && s.includes('idempotency_keys'));
        expect(selectsAfterRollback).toHaveLength(0);
      } finally {
        tracedDb.close();
        setDatabaseForTesting(db);
      }
    });
  });
});
