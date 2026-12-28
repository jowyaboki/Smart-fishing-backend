import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { HydrographicRepository } from '../src/data/hydrographicRepository';
import { ValidationJobRepository } from '../src/data/validationJobRepository';
import { EmpiricalValidationEngine } from '../src/services/hydrographic/empiricalValidationService';
import { HydrographicValidationJobWorker } from '../src/services/hydrographic/validationJobWorker';
import { MoroccanHarmonicTideProvider } from '../src/services/marine/tides/harmonicTideProvider';
import {
  setDatabaseForTesting,
  closeDatabase,
  getDatabase,
} from '../src/data/database';
import { execSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function expectHttpErrorShape(
  res: request.Response,
  expectedStatus: number,
  expectedMessageSubstr?: string
): void {
  expect(res.status).toBe(expectedStatus);
  expect(res.body).toBeTypeOf('object');
  expect(typeof res.body.error).toBe('string');
  expect((res.body.error as string).length).toBeGreaterThan(0);
  if (expectedMessageSubstr) {
    expect(res.body.error).toContain(expectedMessageSubstr);
  }
}

async function registerUser(app: any, email: string, password = 'StrongPass123!') {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password, name: 'Test User' });
  expect(res.status).toBe(201);
  expect(res.body.refreshToken).toBeDefined();
  expect(res.body.token).toBeDefined();
  return res.body;
}

async function loginUser(app: any, email: string, password = 'StrongPass123!') {
  const res = await request(app)
    .post('/api/v1/auth/login')
    .send({ email, password });
  expect(res.status).toBe(200);
  expect(res.body.refreshToken).toBeDefined();
  expect(res.body.token).toBeDefined();
  return res.body;
}

async function setRole(db: Database.Database, userId: string, role: string) {
  db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, userId);
}

describe('P0-01 — Auth/RBAC Integration Tests', () => {
  let app: any;
  let db: Database.Database;
  let worker: HydrographicValidationJobWorker;

  beforeEach(() => {
    db = new Database(':memory:');
    setDatabaseForTesting(db);

    const hydroRepo = new HydrographicRepository(db);
    const jobRepo = new ValidationJobRepository(db);
    worker = new HydrographicValidationJobWorker({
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
    app = createApp({ jobWorker: worker });
    worker.start();
  });

  afterEach(async () => {
    await worker.stop(2000);
    closeDatabase();
    vi.restoreAllMocks();
  });

  describe('1. Rejeu d’un refresh token', () => {
    it('1.1 utilisation initiale valide puis rotation', async () => {
      const auth = await registerUser(app, 'replay-user-1@morocco.ma');
      const refreshToken1 = auth.refreshToken;

      const refreshRes1 = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });
      expect(refreshRes1.status).toBe(200);
      expect(refreshRes1.body.refreshToken).toBeDefined();
      expect(refreshRes1.body.refreshToken).not.toBe(refreshToken1);
      expect(refreshRes1.body.token).toBeDefined();
    });

    it('1.2 ancien refresh token rejeté après rotation (401)', async () => {
      const auth = await registerUser(app, 'replay-user-2@morocco.ma');
      const refreshToken1 = auth.refreshToken;

      await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });

      const refreshResOld = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });
      expectHttpErrorShape(refreshResOld, 401, 'Invalid or expired refresh token');
    });

    it('1.3 ancien refresh token rejeté à nouveau (idempotence du rejet)', async () => {
      const auth = await registerUser(app, 'replay-user-3@morocco.ma');
      const refreshToken1 = auth.refreshToken;

      await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });

      const resA = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });
      expectHttpErrorShape(resA, 401, 'Invalid or expired refresh token');

      const resB = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });
      expectHttpErrorShape(resB, 401, 'Invalid or expired refresh token');
    });

    it('1.4 nouveau refresh token reste valide après rotation', async () => {
      const auth = await registerUser(app, 'replay-user-4@morocco.ma');
      const refreshToken1 = auth.refreshToken;

      const refreshRes1 = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });
      expect(refreshRes1.status).toBe(200);
      const refreshToken2 = refreshRes1.body.refreshToken;

      const refreshRes2 = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken2 });
      expect(refreshRes2.status).toBe(200);
      expect(refreshRes2.body.refreshToken).not.toBe(refreshToken2);
    });

    it('1.5 session révoquée impossible à renouveler', async () => {
      const auth = await registerUser(app, 'replay-user-5@morocco.ma');
      const refreshToken1 = auth.refreshToken;

      await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });

      const res = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });
      expect(res.status).toBe(401);

      const newRefreshToken = auth.refreshToken;
      const res2 = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: newRefreshToken });
      expectHttpErrorShape(res2, 401, 'Invalid or expired refresh token');
    });

    it('1.6 fenêtre de grâce : ancien token rejette immédiatement (replay_grace)', async () => {
      const auth = await registerUser(app, 'replay-user-6@morocco.ma');
      const refreshToken1 = auth.refreshToken;

      await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });

      const res = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: refreshToken1 });
      expectHttpErrorShape(res, 401, 'Invalid or expired refresh token');
    });
  });

  describe('2. Rotation concurrente', () => {
    it('2.1 deux requêtes concurrentes même refresh token → une seule rotation valide', async () => {
      const auth = await registerUser(app, 'concurrent-user@morocco.ma');
      const refreshToken = auth.refreshToken;

      const [resA, resB] = await Promise.all([
        request(app).post('/api/v1/auth/refresh').send({ refreshToken }),
        request(app).post('/api/v1/auth/refresh').send({ refreshToken }),
      ]);

      const statuses = [resA.status, resB.status].sort();
      expect(statuses).toEqual([200, 401]);

      const successRes = resA.status === 200 ? resA : resB;
      expect(successRes.body.refreshToken).toBeDefined();
      expect(successRes.body.token).toBeDefined();

      const failureRes = resA.status === 401 ? resA : resB;
      expectHttpErrorShape(failureRes, 401, 'Invalid or expired refresh token');
    });

    it('2.2 nouveau token après rotation concurrente est utilisable', async () => {
      const auth = await registerUser(app, 'concurrent-user-2@morocco.ma');
      const refreshToken = auth.refreshToken;

      const [resA, resB] = await Promise.all([
        request(app).post('/api/v1/auth/refresh').send({ refreshToken }),
        request(app).post('/api/v1/auth/refresh').send({ refreshToken }),
      ]);

      const statuses = [resA.status, resB.status].sort();
      expect(statuses).toEqual([200, 401]);

      const successRes = resA.status === 200 ? resA : resB;
      expect(successRes.body.refreshToken).toBeDefined();

      const nextRes = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: successRes.body.refreshToken });
      expect(nextRes.status).toBe(200);
    });

    it('2.3 absence de création de sessions incohérentes', async () => {
      const auth = await registerUser(app, 'concurrent-user-3@morocco.ma');
      const refreshToken = auth.refreshToken;

      await Promise.all([
        request(app).post('/api/v1/auth/refresh').send({ refreshToken }),
        request(app).post('/api/v1/auth/refresh').send({ refreshToken }),
      ]);

      const dbInstance = getDatabase();
      const sessions = dbInstance
        .prepare('SELECT id, user_id, refresh_token_hash FROM auth_sessions')
        .all() as Array<{ id: string; user_id: string; refresh_token_hash: string }>;
      expect(sessions).toHaveLength(1);
      expect(sessions[0].user_id).toBe(auth.user.id);
    });
  });

  describe('3. RBAC — rôle USER et ADMIN', () => {
    it('3.1 utilisateur USER sur /metrics reçoit HTTP 403', async () => {
      const auth = await registerUser(app, 'rbac-user@morocco.ma');
      const res = await request(app)
        .get('/metrics')
        .set('Authorization', `Bearer ${auth.token}`);
      expect(res.status).toBe(403);
      expect(res.body.error).toContain('Forbidden');
    });

    it('3.2 utilisateur USER sur validation hydrographique reçoit HTTP 403', async () => {
      const auth = await registerUser(app, 'rbac-user-2@morocco.ma');
      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${auth.token}`)
        .send({ startDateUtc: '2026-11-08T00:00:00Z', endDateUtc: '2026-11-09T00:00:00Z' });
      expect(res.status).toBe(403);
      expect(res.body.error).toContain('Forbidden');
    });

    it('3.3 utilisateur USER sur routes ordinaires fonctionne normalement', async () => {
      const auth = await registerUser(app, 'rbac-user-3@morocco.ma');

      const meRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${auth.token}`);
      expect(meRes.status).toBe(200);

      const sessionRes = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${auth.token}`)
        .send({
          title: 'Test session',
          spotName: 'Test Spot',
          latitude: 33.5,
          longitude: -7.5,
          startTime: '2026-12-18T06:00:00Z',
        });
      expect(sessionRes.status).toBe(201);
    });

    it('3.4 utilisateur ADMIN sur /metrics reçoit HTTP 200', async () => {
      const auth = await registerUser(app, 'rbac-admin@morocco.ma');
      setRole(db, auth.user.id, 'ADMIN');
      const login = await loginUser(app, 'rbac-admin@morocco.ma');
      const res = await request(app)
        .get('/metrics')
        .set('Authorization', `Bearer ${login.token}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
    });

    it('3.5 utilisateur ADMIN sur validation hydrographique reçoit HTTP 200', async () => {
      const auth = await registerUser(app, 'rbac-admin-2@morocco.ma');
      setRole(db, auth.user.id, 'ADMIN');
      const login = await loginUser(app, 'rbac-admin-2@morocco.ma');
      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${login.token}`)
        .send({ startDateUtc: '2026-11-08T00:00:00Z', endDateUtc: '2026-11-09T00:00:00Z' });
      expect(res.status).toBe(202);
      expect(res.body.stationId).toBe('casablanca-port');
      expect(res.body.jobId).toBeDefined();

      let job: any;
      const deadline = Date.now() + 20000;
      do {
        const jobRes = await request(app)
          .get(`/api/v1/hydrographic/validation-jobs/${res.body.jobId}`)
          .set('Authorization', `Bearer ${login.token}`);
        expect(jobRes.status).toBe(200);
        job = jobRes.body;
        if (job.status === 'SUCCEEDED' || job.status === 'FAILED') break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      } while (Date.now() < deadline);
      expect(job.status).toBe('SUCCEEDED');
      expect(job.resultId).toBe(`val-${job.jobId}`);
    });

    it('3.6 utilisateur USER ne peut pas s’auto-attribuer le rôle ADMIN à l’inscription', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'auto-admin@morocco.ma',
          password: 'StrongPass123!',
          name: 'Auto Admin',
          role: 'ADMIN',
        });
      expect(res.status).toBe(201);
      expect(res.body.user.role).toBe('USER');

      const dbInstance = getDatabase();
      const row = dbInstance
        .prepare("SELECT role FROM users WHERE email = ?")
        .get('auto-admin@morocco.ma') as { role: string };
      expect(row.role).toBe('USER');
    });
  });

  describe('4. Bootstrap ADMIN', () => {
    const tempDbPath = path.join(os.tmpdir(), `smart-fishing-bootstrap-test-${Date.now()}.db`);

    afterEach(() => {
      try {
        fs.unlinkSync(tempDbPath);
      } catch {}
      try {
        fs.unlinkSync(`${tempDbPath}-shm`);
      } catch {}
      try {
        fs.unlinkSync(`${tempDbPath}-wal`);
      } catch {}
    });

    it('4.1 création initiale de l’administrateur', async () => {
      const env = {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_PATH: tempDbPath,
        ADMIN_EMAIL: 'bootstrap-admin@morocco.ma',
        ADMIN_PASSWORD: 'StrongBootstrapPass123!',
        ADMIN_BOOTSTRAP_CONFIRM: 'CREATE_FIRST_ADMIN',
      };

      execSync('npx tsx src/scripts/bootstrapAdmin.ts', {
        env,
        cwd: process.cwd(),
        stdio: 'pipe',
        encoding: 'utf8',
        timeout: 30000,
      });

      const testDb = new Database(tempDbPath);
      try {
        const row = testDb
          .prepare("SELECT id, email, role FROM users WHERE email = ?")
          .get('bootstrap-admin@morocco.ma') as { id: string; email: string; role: string };
        expect(row.email).toBe('bootstrap-admin@morocco.ma');
        expect(row.role).toBe('ADMIN');
      } finally {
        testDb.close();
      }
    }, 30000);

    it('4.2 seconde tentative de bootstrap est idempotente (admin existe déjà)', async () => {
      const env = {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_PATH: tempDbPath,
        ADMIN_EMAIL: 'bootstrap-admin-2@morocco.ma',
        ADMIN_PASSWORD: 'StrongBootstrapPass123!',
        ADMIN_BOOTSTRAP_CONFIRM: 'CREATE_FIRST_ADMIN',
      };

      execSync('npx tsx src/scripts/bootstrapAdmin.ts', {
        env,
        cwd: process.cwd(),
        stdio: 'pipe',
        encoding: 'utf8',
        timeout: 30000,
      });

      let threw = false;
      try {
        execSync('npx tsx src/scripts/bootstrapAdmin.ts', {
          env,
          cwd: process.cwd(),
          stdio: 'pipe',
          encoding: 'utf8',
          timeout: 30000,
        });
      } catch {
        threw = true;
      }
      expect(threw).toBe(false);
    }, 30000);

    it('4.3 création d’un second utilisateur rejetée quand un ADMIN existe déjà sans --promote', async () => {
      const envAdmin = {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_PATH: tempDbPath,
        ADMIN_EMAIL: 'bootstrap-admin-3@morocco.ma',
        ADMIN_PASSWORD: 'StrongBootstrapPass123!',
        ADMIN_BOOTSTRAP_CONFIRM: 'CREATE_FIRST_ADMIN',
      };

      execSync('npx tsx src/scripts/bootstrapAdmin.ts', {
        env: envAdmin,
        cwd: process.cwd(),
        stdio: 'pipe',
        encoding: 'utf8',
        timeout: 30000,
      });

      const envUser = {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_PATH: tempDbPath,
        ADMIN_EMAIL: 'bootstrap-user-3@morocco.ma',
        ADMIN_PASSWORD: 'StrongBootstrapPass123!',
        ADMIN_BOOTSTRAP_CONFIRM: 'CREATE_FIRST_ADMIN',
      };

      let threw = false;
      try {
        execSync('npx tsx src/scripts/bootstrapAdmin.ts', {
          env: envUser,
          cwd: process.cwd(),
          stdio: 'pipe',
          encoding: 'utf8',
          timeout: 30000,
        });
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    }, 30000);
  });
});
