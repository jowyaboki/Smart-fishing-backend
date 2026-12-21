import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { createApp } from '../src/app';
import { getDatabase, closeDatabase } from '../src/data/database';
import { AuthService, EmailAlreadyRegisteredError } from '../src/services/authService';
import { config } from '../src/config';

describe('Auth Registration TOCTOU Protection (P2.13-T8)', () => {
  let tempDir: string;
  let dbPath: string;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-auth-toctou-'));
    dbPath = path.join(tempDir, 'auth-test.db');
    getDatabase(dbPath);
    app = createApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('C1: handles sequential duplicate registration with HTTP 409 and stores a single account', async () => {
    const payload = {
      email: 'sequential@morocco.ma',
      password: 'securePassword123',
      name: 'First User',
    };

    const first = await request(app).post('/api/v1/auth/register').send(payload);
    expect(first.status).toBe(201);
    expect(first.body.token).toBeDefined();
    expect(first.body.user.email).toBe('sequential@morocco.ma');

    const second = await request(app).post('/api/v1/auth/register').send({
      ...payload,
      name: 'Second User',
    });
    expect(second.status).toBe(409);
    expect(second.body).toEqual({ error: 'Email already registered' });

    const db = getDatabase();
    const rows = db
      .prepare('SELECT id, email, name FROM users WHERE email = ?')
      .all('sequential@morocco.ma') as Array<{ id: string; email: string; name: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('First User');
  });

  it('C2: resolves truly concurrent duplicate registrations via SQLite UNIQUE constraint as [201, 409]', async () => {
    const hashSpy = vi.spyOn(bcrypt, 'hash');

    const payload = {
      email: 'concurrent@morocco.ma',
      password: 'securePassword123',
      name: 'Concurrent Angler',
    };

    const [resA, resB] = await Promise.all([
      request(app).post('/api/v1/auth/register').send(payload),
      request(app).post('/api/v1/auth/register').send(payload),
    ]);

    // Both requests passed the pre-check SELECT and raced into bcrypt.hash + INSERT
    expect(hashSpy).toHaveBeenCalledTimes(2);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const winner = resA.status === 201 ? resA : resB;
    const loser = resA.status === 409 ? resA : resB;

    expect(winner.body.token).toBeDefined();
    expect(winner.body.user.email).toBe('concurrent@morocco.ma');
    expect(winner.body.user.password_hash).toBeUndefined();
    expect(winner.body.user.passwordHash).toBeUndefined();

    // No raw SQLite constraint text leaked
    expect(loser.body).toEqual({ error: 'Email already registered' });
    expect(JSON.stringify(loser.body)).not.toContain('SQLITE_CONSTRAINT');
    expect(JSON.stringify(loser.body)).not.toContain('UNIQUE constraint failed');

    const db = getDatabase();
    const countRow = db
      .prepare('SELECT COUNT(*) as count FROM users WHERE email = ?')
      .get('concurrent@morocco.ma') as { count: number };
    expect(countRow.count).toBe(1);

    const totalUsers = db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number };
    expect(totalUsers.count).toBe(1);
  });

  it('C3: preserves existing email casing and trimming normalization under concurrent registration', async () => {
    const hashSpy = vi.spyOn(bcrypt, 'hash');

    const [resA, resB] = await Promise.all([
      request(app).post('/api/v1/auth/register').send({
        email: '  RaceCase@Morocco.MA  ',
        password: 'securePassword123',
        name: 'Variant A',
      }),
      request(app).post('/api/v1/auth/register').send({
        email: 'racecase@morocco.ma',
        password: 'securePassword123',
        name: 'Variant B',
      }),
    ]);

    expect(hashSpy).toHaveBeenCalledTimes(2);
    expect([resA.status, resB.status].sort((a, b) => a - b)).toEqual([201, 409]);

    const db = getDatabase();
    const rows = db.prepare('SELECT email FROM users').all() as Array<{ email: string }>;
    expect(rows).toEqual([{ email: 'racecase@morocco.ma' }]);
  });

  it('C4: does not turn real non-email SQLite constraint errors into EmailAlreadyRegisteredError or HTTP 409', async () => {
    // 1. Real SQLITE_CONSTRAINT_NOTNULL on users.name (bypassing Zod at service layer)
    let notNullErr: unknown;
    try {
      await AuthService.register({
        email: 'notnull@morocco.ma',
        password: 'securePassword123',
        name: { trim: () => null } as unknown as string,
      });
    } catch (err) {
      notNullErr = err;
    }

    expect(notNullErr).not.toBeInstanceOf(EmailAlreadyRegisteredError);
    expect((notNullErr as { code?: string }).code).toBe('SQLITE_CONSTRAINT_NOTNULL');

    // 2. Non-email SQLITE_CONSTRAINT_UNIQUE error when no matching email exists must NOT become 409
    const fakeOtherUnique = Object.assign(new Error('UNIQUE constraint failed: users.other_col'), {
      name: 'SqliteError',
      code: 'SQLITE_CONSTRAINT_UNIQUE',
    });
    const db = getDatabase();
    const originalPrepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('INSERT INTO users')) {
        return {
          run: () => {
            throw fakeOtherUnique;
          },
        };
      }
      return originalPrepare(sql);
    }) as typeof db.prepare);

    const originalNodeEnv = config.nodeEnv;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      config.nodeEnv = 'production';
      const res = await request(app).post('/api/v1/auth/register').send({
        email: 'otherunique@morocco.ma',
        password: 'securePassword123',
        name: 'Other Unique',
      });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Internal Server Error' });
      expect(JSON.stringify(res.body)).not.toContain('SQLITE_CONSTRAINT');
      expect(JSON.stringify(res.body)).not.toContain('Email already registered');
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      config.nodeEnv = originalNodeEnv;
    }

    // No partial user row created
    const countRow = originalPrepare('SELECT COUNT(*) as count FROM users').get() as {
      count: number;
    };
    expect(countRow.count).toBe(0);
  });

  it('C4b: does not convert SQLITE_CONSTRAINT_PRIMARYKEY into EmailAlreadyRegisteredError or HTTP 409', async () => {
    const db = getDatabase();
    // Seed an existing row with known id and distinct email
    db.prepare(
      'INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run('dup-pk-id', 'existing-pk@morocco.ma', 'hash', 'Existing', new Date().toISOString());

    const originalPrepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('INSERT INTO users')) {
        const stmt = originalPrepare(sql);
        return {
          run: (...args: unknown[]) => {
            // Force collision on users.id PRIMARY KEY while email is unique
            const modified = [...args];
            modified[0] = 'dup-pk-id';
            return stmt.run(...modified);
          },
        };
      }
      return originalPrepare(sql);
    }) as typeof db.prepare);

    let pkErr: unknown;
    try {
      await AuthService.register({
        email: 'different-email@morocco.ma',
        password: 'securePassword123',
        name: 'PK Collision',
      });
    } catch (err) {
      pkErr = err;
    }

    expect(pkErr).not.toBeInstanceOf(EmailAlreadyRegisteredError);
    expect((pkErr as { code?: string }).code).toBe('SQLITE_CONSTRAINT_PRIMARYKEY');

    // Only the original row exists
    const rows = originalPrepare('SELECT id, email FROM users').all() as Array<{
      id: string;
      email: string;
    }>;
    expect(rows).toEqual([{ id: 'dup-pk-id', email: 'existing-pk@morocco.ma' }]);
  });
});
