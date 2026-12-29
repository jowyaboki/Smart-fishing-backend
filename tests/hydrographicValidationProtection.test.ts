import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app';
import { setDatabaseForTesting, closeDatabase } from '../src/data/database';
import { HydrographicService } from '../src/services/hydrographicService';
import { HydrographicRepository } from '../src/data/hydrographicRepository';
import { ValidationJobRepository } from '../src/data/validationJobRepository';
import { EmpiricalValidationEngine } from '../src/services/hydrographic/empiricalValidationService';
import { HydrographicValidationJobWorker } from '../src/services/hydrographic/validationJobWorker';
import { MoroccanHarmonicTideProvider } from '../src/services/marine/tides/harmonicTideProvider';
import { HYDROGRAPHIC_VALIDATION_RATE_LIMIT_MAX } from '../src/middlewares/rateLimiter';
import { config } from '../src/config';

describe('Hydrographic Validation Execution Protection (P2.12)', () => {
  let app: any;
  let db: DatabaseType;
  let worker: HydrographicValidationJobWorker;

  const silentLogger = {
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };

  async function waitForJobToTerminate(token: string, jobId: string): Promise<any> {
    const deadline = Date.now() + 20000;
    let job: any;
    do {
      const res = await request(app)
        .get(`/api/v1/hydrographic/validation-jobs/${jobId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      job = res.body;
      if (job.status === 'SUCCEEDED' || job.status === 'FAILED') return job;
      await new Promise((resolve) => setTimeout(resolve, 5));
    } while (Date.now() < deadline);
    throw new Error(`Job ${jobId} did not reach a terminal state`);
  }

  async function submitAndWait(
    token: string,
    payload: Record<string, unknown>
  ): Promise<{ job: any; run: any }> {
    const res = await request(app)
      .post('/api/v1/hydrographic/stations/casablanca-port/validate')
      .set('Authorization', `Bearer ${token}`)
      .send(payload);
    expect(res.status).toBe(202);
    expect(res.body.jobId).toBeDefined();
    expect(res.body.id).toBe(res.body.jobId);
    expect(res.body.status).toBe('QUEUED');
    const job = await waitForJobToTerminate(token, res.body.jobId);
    expect(job.status).toBe('SUCCEEDED');
    expect(job.resultId).toBe(`val-${job.jobId}`);

    const runRes = await request(app).get(`/api/v1/hydrographic/validations/${job.resultId}`);
    expect(runRes.status).toBe(200);
    return { job, run: runRes.body };
  }

  async function registerUser(tag: string): Promise<{ userId: string; token: string }> {
    const res = await request(app).post('/api/v1/auth/register').send({
      email: `hydro-${tag}-${Math.random().toString(36).slice(2)}@morocco.ma`,
      password: 'strongPassword123',
      name: `Hydro Tester ${tag}`,
    });
    expect(res.status).toBe(201);
    return { userId: res.body.user.id, token: res.body.token };
  }

  async function registerAdmin(tag: string): Promise<{ userId: string; token: string }> {
    const email = `hydro-admin-${tag}-${Math.random().toString(36).slice(2)}@morocco.ma`;
    const reg = await request(app).post('/api/v1/auth/register').send({
      email,
      password: 'strongAdmin123',
      name: `Hydro Admin ${tag}`,
    });
    expect(reg.status).toBe(201);
    db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(reg.body.user.id);
    const login = await request(app).post('/api/v1/auth/login').send({ email, password: 'strongAdmin123' });
    expect(login.status).toBe(200);
    return { userId: reg.body.user.id, token: login.body.token };
  }

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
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
      logger: silentLogger,
    });
    app = createApp({ jobWorker: worker });
    worker.start();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await worker.stop(2000);
    closeDatabase();
  });

  describe('1. Authentication enforcement on POST /validate', () => {
    it('rejects unauthenticated POST /api/v1/hydrographic/stations/:stationId/validate with 401 and does not execute validation', async () => {
      const spy = vi.spyOn(HydrographicService.prototype, 'runValidation');

      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .send({});

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('Unauthorized: missing or invalid authorization header');
      expect(res.body.stack).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();

      const countRow = db.prepare('SELECT COUNT(*) as count FROM tide_validation_runs').get() as {
        count: number;
      };
      expect(countRow.count).toBe(0);
    });

    it('rejects invalid, expired, or alg=none JWT tokens with 401 without leaking internals', async () => {
      const malformedRes = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', 'Bearer not.a.valid.jwt')
        .send({});
      expect(malformedRes.status).toBe(401);
      expect(malformedRes.body.error).toBe('Unauthorized: invalid or expired token');
      expect(malformedRes.body.stack).toBeUndefined();

      const expiredToken = jwt.sign(
        { sub: 'expired-user', email: 'expired@morocco.ma' },
        config.jwtSecret,
        { algorithm: 'HS256', expiresIn: '-5s' }
      );
      const expiredRes = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${expiredToken}`)
        .send({});
      expect(expiredRes.status).toBe(401);
      expect(expiredRes.body.error).toBe('Unauthorized: token has expired');

      const noneToken = jwt.sign(
        { sub: 'none-user', email: 'none@morocco.ma' },
        '',
        { algorithm: 'none' }
      );
      const noneRes = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${noneToken}`)
        .send({});
      expect(noneRes.status).toBe(401);
      expect(noneRes.body.error).toBe('Unauthorized: invalid or expired token');
    });
  });

  describe('2. Authenticated execution & hydrographic invariants', () => {
    it('allows authenticated POST /validate with valid UTC bounds and preserves NOT_VERIFIED and isCalibrationEnabled=false', async () => {
      const { token } = await registerAdmin('valid-exec');

      const { run } = await submitAndWait(token, {
        startDateUtc: '2026-11-01T00:00:00Z',
        endDateUtc: '2026-11-10T00:00:00Z',
        allowMarginalData: false,
        // Attempt to tamper with locked invariants via extra body fields
        isCalibrationEnabled: true,
        status: 'EMPIRICALLY_VALIDATED',
      });

expect(run.id).toBeDefined();
      expect(run.stationId).toBe('casablanca-port');
      expect(run.status).toBe('NOT_VERIFIED');
      expect(run.isCalibrationEnabled).toBe(false);
      expect(run.periodStartUtc).toBe('2026-11-01T00:00:00Z');
      expect(run.periodEndUtc).toBe('2026-11-10T00:00:00Z');
    });

    it('preserves existing behavior when startDateUtc and endDateUtc are omitted and enforces simulated data exclusion invariant', async () => {
      const { token } = await registerAdmin('omitted-dates');

      // Insert a simulated observation to verify it is excluded and never treated as real observation
      db.prepare(`
        INSERT INTO hydrographic_observations (
          id, station_id, timestamp_utc, water_level_meters, vertical_datum,
          raw_value, raw_unit, quality_tier, data_status, provenance
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'sim-obs-1',
        'casablanca-port',
        '2026-11-08T12:00:00Z',
        2.1,
        'ZH',
        2.1,
        'm',
        'simulated',
        'prediction',
        JSON.stringify({
          provider: 'SimulatedTideProvider',
          retrievedAt: '2026-11-08T12:00:00Z',
          quality: 'simulated',
          status: 'prediction',
          coordinates: { latitude: 33.6, longitude: -7.6 },
          units: { waterLevel: 'm', rawUnit: 'm' },
          isSimulatedFallback: true,
        })
      );

      const { run } = await submitAndWait(token, {});

      expect(run.status).toBe('NOT_VERIFIED');
      expect(run.isCalibrationEnabled).toBe(false);
      expect(run.suitability.observationCount).toBe(0);
      expect(run.excludedCount).toBe(1);
      expect(run.exclusionReasons.INVALID_PROVENANCE).toBe(1);
    });
  });

  describe('3. Dedicated rate limiting on POST /validate', () => {
    it('enforces the dedicated validation rate limit deterministically with 429 and isolates users', async () => {
      const user1 = await registerAdmin('rate-limit-u1');
      const user2 = await registerAdmin('rate-limit-u2');

      const jobIds: string[] = [];
      for (let i = 0; i < HYDROGRAPHIC_VALIDATION_RATE_LIMIT_MAX; i++) {
        const res = await request(app)
          .post('/api/v1/hydrographic/stations/casablanca-port/validate')
          .set('Authorization', `Bearer ${user1.token}`)
          .send({});
        expect(res.status).toBe(202);
        expect(res.headers['ratelimit-limit']).toBe(String(HYDROGRAPHIC_VALIDATION_RATE_LIMIT_MAX));
        jobIds.push(res.body.jobId);
      }

      for (const jobId of jobIds) {
        await waitForJobToTerminate(user1.token, jobId);
      }

      const spy = vi.spyOn(EmpiricalValidationEngine.prototype, 'validateStation');

      const blockedRes = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${user1.token}`)
        .send({});

      expect(blockedRes.status).toBe(429);
      expect(blockedRes.body.error).toBe(
        'Too many hydrographic validation requests. Please try again later.'
      );
      expect(blockedRes.body.stack).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();

      // Another authenticated user retains their own independent validation quota
      const user2Res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${user2.token}`)
        .send({});
      expect(user2Res.status).toBe(202);
      const user2Job = await waitForJobToTerminate(user2.token, user2Res.body.jobId);
      expect(user2Job.status).toBe('SUCCEEDED');
    });
  });

  describe('4. Strict UTC date and workload period validation', () => {
    it('rejects malformed, non-UTC, or invalid calendar dates with 400 before running validation', async () => {
      const { token } = await registerAdmin('invalid-dates');
      const spy = vi.spyOn(HydrographicService.prototype, 'runValidation');

      const invalidPayloads = [
        { startDateUtc: 'not-a-date', endDateUtc: '2026-11-10T00:00:00Z' },
        { startDateUtc: '2026-11-01', endDateUtc: '2026-11-10T00:00:00Z' },
        { startDateUtc: '2026-11-01T00:00:00+01:00', endDateUtc: '2026-11-10T00:00:00Z' },
        { startDateUtc: '2026-11-01T00:00:00', endDateUtc: '2026-11-10T00:00:00Z' },
        { startDateUtc: '2026-02-30T00:00:00Z', endDateUtc: '2026-03-01T00:00:00Z' },
        { startDateUtc: '2026-11-01T00:00:00Z', endDateUtc: '2026-11-10T25:00:00Z' },
        { startDateUtc: '' },
      ];

      for (const payload of invalidPayloads) {
        const res = await request(app)
          .post('/api/v1/hydrographic/stations/casablanca-port/validate')
          .set('Authorization', `Bearer ${token}`)
          .send(payload);

        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Validation failed');
        expect(Array.isArray(res.body.details)).toBe(true);
        expect(res.body.stack).toBeUndefined();
      }

      expect(spy).not.toHaveBeenCalled();
    });

    it('rejects startDateUtc > endDateUtc with 400 before running validation', async () => {
      const { token } = await registerAdmin('reversed-bounds');
      const spy = vi.spyOn(HydrographicService.prototype, 'runValidation');

      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({
          startDateUtc: '2026-11-10T00:00:01Z',
          endDateUtc: '2026-11-10T00:00:00Z',
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Validation failed');
      expect(res.body.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: 'startDateUtc',
            message: 'startDateUtc must not be later than endDateUtc',
          }),
        ])
      );
      expect(spy).not.toHaveBeenCalled();
    });

    it('rejects excessive period exceeding 50,000 points with 400 BEFORE launching calculation or DB persistence', async () => {
      const { token } = await registerAdmin('excessive-period');
      const spy = vi.spyOn(HydrographicService.prototype, 'runValidation');

      // 50,000 points at 10-min resolution = 49,999 * 10 min; 50,000 * 10 min = 50,001 points (exceeds 50,000)
      const startMs = new Date('2026-01-01T00:00:00Z').getTime();
      const exceededEndUtc = new Date(startMs + 50000 * 10 * 60 * 1000).toISOString();

      const resExceeded = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({
          startDateUtc: '2026-01-01T00:00:00Z',
          endDateUtc: exceededEndUtc,
        });

      expect(resExceeded.status).toBe(400);
      expect(resExceeded.body.error).toBe('Validation failed');
      expect(resExceeded.body.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: 'endDateUtc',
            message: 'Validation period exceeds maximum allowed workload of 50000 prediction points',
          }),
        ])
      );
      expect(spy).not.toHaveBeenCalled();

      // Exact boundary 50,000 points (49,999 * 10 min) is permitted
      const permittedEndUtc = new Date(startMs + 49999 * 10 * 60 * 1000).toISOString();
      const { run } = await submitAndWait(token, {
          startDateUtc: '2026-01-01T00:00:00Z',
          endDateUtc: permittedEndUtc,
        });
      expect(run.status).toBe('NOT_VERIFIED');
      expect(run.isCalibrationEnabled).toBe(false);
    });
  });

  describe('5. Public GET hydrographic endpoints remain accessible without authentication', () => {
    it('keeps GET stations, station detail, quality, and historical validations public', async () => {
      // Seed one validation run using an authenticated user
      const { token } = await registerAdmin('public-get-seed');
      const { run } = await submitAndWait(token, {});
      const runId = run.id;

      // Verify all GET endpoints work without Authorization header
      const stationsRes = await request(app).get('/api/v1/hydrographic/stations');
      expect(stationsRes.status).toBe(200);
      expect(stationsRes.body.count).toBe(5);

      const stationDetailRes = await request(app).get(
        '/api/v1/hydrographic/stations/casablanca-port'
      );
      expect(stationDetailRes.status).toBe(200);
      expect(stationDetailRes.body.id).toBe('casablanca-port');

      const qualityRes = await request(app).get(
        '/api/v1/hydrographic/stations/casablanca-port/quality'
      );
      expect(qualityRes.status).toBe(200);
      expect(qualityRes.body.stationId).toBe('casablanca-port');
      expect(qualityRes.body.calibrationReadiness.isCalibrationEnabled).toBe(false);

      const listRunsRes = await request(app).get(
        '/api/v1/hydrographic/stations/casablanca-port/validations'
      );
      expect(listRunsRes.status).toBe(200);
      expect(listRunsRes.body.count).toBe(1);
      expect(listRunsRes.body.runs[0].id).toBe(runId);

      const singleRunRes = await request(app).get(`/api/v1/hydrographic/validations/${runId}`);
      expect(singleRunRes.status).toBe(200);
      expect(singleRunRes.body.id).toBe(runId);
      expect(singleRunRes.body.status).toBe('NOT_VERIFIED');
      expect(singleRunRes.body.isCalibrationEnabled).toBe(false);
    });

    it('preserves empty 200 response for a known station with zero validation runs', async () => {
      const res = await request(app).get('/api/v1/hydrographic/stations/casablanca-port/validations');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        count: 0,
        stationId: 'casablanca-port',
        runs: [],
      });
    });

    it('returns HTTP 404 for unknown station IDs on /quality and /validations', async () => {
      const qualityRes = await request(app).get(
        '/api/v1/hydrographic/stations/unknown-station/quality'
      );
      expect(qualityRes.status).toBe(404);
      expect(qualityRes.body).toEqual({
        error: "Station not found: 'unknown-station'",
      });
      expect(qualityRes.body.stack).toBeUndefined();

      const validationsRes = await request(app).get(
        '/api/v1/hydrographic/stations/unknown-station/validations'
      );
      expect(validationsRes.status).toBe(404);
      expect(validationsRes.body).toEqual({
        error: "Station not found: 'unknown-station'",
      });
      expect(validationsRes.body.stack).toBeUndefined();
    });
  });

  describe('6. Safe error handling without internal leakage', () => {
    it('returns sanitized 400 error if service rejects single-bound workload and never leaks stack traces', async () => {
      const { token } = await registerAdmin('safe-errors');

      // Insert an observation in 2026, then pass only startDateUtc far in the past (> 50,000 points)
      db.prepare(`
        INSERT INTO hydrographic_observations (
          id, station_id, timestamp_utc, water_level_meters, vertical_datum,
          raw_value, raw_unit, quality_tier, data_status, provenance
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'obs-2026-anchor',
        'casablanca-port',
        '2026-11-08T12:00:00Z',
        2.1,
        'ZH',
        2.1,
        'm',
        'observed',
        'observation',
        JSON.stringify({
          provider: 'ANP',
          retrievedAt: '2026-11-08T12:05:00Z',
          quality: 'observed',
          status: 'observation',
          coordinates: { latitude: 33.6, longitude: -7.6 },
          units: { waterLevel: 'm', rawUnit: 'm' },
          isSimulatedFallback: false,
        })
      );

      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({
          startDateUtc: '2020-01-01T00:00:00Z',
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid validation period or excessive workload');
      expect(JSON.stringify(res.body)).not.toContain('EmpiricalValidationEngine');
      expect(JSON.stringify(res.body)).not.toContain('src/');
      expect(res.body.stack).toBeUndefined();
    });
  });

  describe('7. Pre-validation for partial and unbounded periods', () => {
    function insertObservations(
      count: number,
      startUtc: string,
      stepMinutes: number,
      prefix: string
    ): void {
      const startMs = Date.parse(startUtc);
      const stmt = db.prepare(`
        INSERT INTO hydrographic_observations (
          id, station_id, timestamp_utc, water_level_meters, vertical_datum,
          raw_value, raw_unit, quality_tier, data_status, provenance
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const provenance = JSON.stringify({
        provider: 'ANP',
        retrievedAt: startUtc,
        quality: 'observed',
        status: 'observation',
        coordinates: { latitude: 33.6, longitude: -7.6 },
        units: { waterLevel: 'm', rawUnit: 'm' },
        isSimulatedFallback: false,
      });
      const insertMany = db.transaction(
        (rows: Array<{ id: string; timestampUtc: string; waterLevelMeters: number }>) => {
          for (const row of rows) {
            stmt.run(
              row.id,
              'casablanca-port',
              row.timestampUtc,
              row.waterLevelMeters,
              'ZH',
              row.waterLevelMeters,
              'm',
              'observed',
              'observation',
              provenance
            );
          }
        }
      );
      const rows = Array.from({ length: count }, (_, index) => ({
        id: `${prefix}-${index}`,
        timestampUtc: new Date(
          startMs + index * stepMinutes * 60_000
        ).toISOString(),
        waterLevelMeters: 2.0,
      }));
      insertMany(rows);
    }

    function countJobs(): number {
      return (
        db.prepare('SELECT COUNT(*) AS count FROM hydrographic_validation_jobs').get() as {
          count: number;
        }
      ).count;
    }

    function assertNoJobSideEffects(
      beforeJobs: number,
      enqueueSpy: ReturnType<typeof vi.spyOn>,
      providerSpy: ReturnType<typeof vi.spyOn>
    ): void {
      expect(countJobs()).toBe(beforeJobs);
      expect(enqueueSpy).not.toHaveBeenCalled();
      expect(providerSpy).not.toHaveBeenCalled();
    }

    it('preserves {} for a small series and uses effective min/max bounds', async () => {
      const { token } = await registerAdmin('preflight-small-omitted');
      insertObservations(3, '2026-11-01T00:00:00Z', 60, 'small-obs');

      const { run } = await submitAndWait(token, {});

      expect(run.suitability.observationCount).toBe(3);
      expect(Date.parse(run.periodStartUtc)).toBe(
        Date.parse('2026-11-01T00:00:00.000Z')
      );
      expect(Date.parse(run.periodEndUtc)).toBe(
        Date.parse('2026-11-01T02:00:00.000Z')
      );
    });

    it('rejects {} with more than 50,000 relevant observations before job/enqueue/provider', async () => {
      const { token } = await registerAdmin('preflight-heavy-omitted');
      insertObservations(50001, '2020-01-01T00:00:00Z', 10, 'heavy-omitted');

      const enqueueSpy = vi.spyOn(worker, 'enqueue');
      const providerSpy = vi.spyOn(
        MoroccanHarmonicTideProvider.prototype,
        'getTidePrediction'
      );
      const beforeJobs = countJobs();

      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid validation period or excessive workload');
      assertNoJobSideEffects(beforeJobs, enqueueSpy, providerSpy);
    });

    it('rejects endDateUtc-only past with excessive historical period before job/enqueue/provider', async () => {
      const { token } = await registerAdmin('preflight-end-past');
      insertObservations(3, '2020-01-01T00:00:00Z', 10, 'end-past-obs');

      const enqueueSpy = vi.spyOn(worker, 'enqueue');
      const providerSpy = vi.spyOn(
        MoroccanHarmonicTideProvider.prototype,
        'getTidePrediction'
      );
      const beforeJobs = countJobs();

      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({ endDateUtc: '2020-12-31T00:00:00Z' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid validation period or excessive workload');
      assertNoJobSideEffects(beforeJobs, enqueueSpy, providerSpy);
    });

    it('rejects endDateUtc-only future with excessive load before job/enqueue/provider', async () => {
      const { token } = await registerAdmin('preflight-end-future');
      insertObservations(3, '2026-01-01T00:00:00Z', 10, 'end-future-obs');

      const enqueueSpy = vi.spyOn(worker, 'enqueue');
      const providerSpy = vi.spyOn(
        MoroccanHarmonicTideProvider.prototype,
        'getTidePrediction'
      );
      const beforeJobs = countJobs();

      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({ endDateUtc: '2030-01-01T00:00:00Z' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid validation period or excessive workload');
      assertNoJobSideEffects(beforeJobs, enqueueSpy, providerSpy);
    });

    it('rejects startDateUtc-only past with excessive historical period before job/enqueue/provider', async () => {
      const { token } = await registerAdmin('preflight-start-past');
      insertObservations(3, '2026-01-01T00:00:00Z', 10, 'start-past-obs');

      const enqueueSpy = vi.spyOn(worker, 'enqueue');
      const providerSpy = vi.spyOn(
        MoroccanHarmonicTideProvider.prototype,
        'getTidePrediction'
      );
      const beforeJobs = countJobs();

      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({ startDateUtc: '2019-01-01T00:00:00Z' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid validation period or excessive workload');
      assertNoJobSideEffects(beforeJobs, enqueueSpy, providerSpy);
    });

    it('accepts startDateUtc-only future with no relevant observations in a coherent zero-length run', async () => {
      const { token } = await registerAdmin('preflight-start-future');
      insertObservations(3, '2026-01-01T00:00:00Z', 10, 'start-future-obs');

      const { run } = await submitAndWait(token, {
        startDateUtc: '2030-01-01T00:00:00Z',
      });

      expect(run.suitability.observationCount).toBe(0);
      expect(Date.parse(run.periodStartUtc)).toBe(
        Date.parse('2030-01-01T00:00:00.000Z')
      );
      expect(Date.parse(run.periodEndUtc)).toBe(
        Date.parse('2030-01-01T00:00:00.000Z')
      );
    });

    it('accepts a complete 50,000-point period and creates exactly one job', async () => {
      const { token } = await registerAdmin('preflight-50k-ok');
      const start = new Date('2020-01-01T00:00:00Z');
      const end = new Date(start.getTime() + 49999 * 10 * 60 * 1000).toISOString();
      insertObservations(3, start.toISOString(), 10, 'ok-obs');

      const enqueueSpy = vi.spyOn(worker, 'enqueue');
      const beforeJobs = countJobs();

      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({ startDateUtc: start.toISOString(), endDateUtc: end });

      expect(res.status).toBe(202);
      expect(countJobs()).toBe(beforeJobs + 1);
      expect(enqueueSpy).toHaveBeenCalledTimes(1);

      const job = await waitForJobToTerminate(token, res.body.jobId);
      expect(job.status).toBe('SUCCEEDED');
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects a complete 50,001-point period before job/enqueue/provider', async () => {
      const { token } = await registerAdmin('preflight-50k-ng');
      const start = new Date('2020-01-01T00:00:00Z');
      const end = new Date(start.getTime() + 50000 * 10 * 60 * 1000).toISOString();

      const enqueueSpy = vi.spyOn(worker, 'enqueue');
      const providerSpy = vi.spyOn(
        MoroccanHarmonicTideProvider.prototype,
        'getTidePrediction'
      );
      const beforeJobs = countJobs();

      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({ startDateUtc: start.toISOString(), endDateUtc: end });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Validation failed');
      expect(res.body.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: 'endDateUtc',
            message: 'Validation period exceeds maximum allowed workload of 50000 prediction points',
          }),
        ])
      );
      assertNoJobSideEffects(beforeJobs, enqueueSpy, providerSpy);
    });

    it('rejects a short fully-bounded period holding more than 50,000 observations before job/enqueue/provider', async () => {
      const { token } = await registerAdmin('preflight-bounded-heavy');
      const start = '2020-01-01T00:00:00Z';
      const end = '2020-01-01T03:00:00Z';
      insertObservations(50001, start, 0.001, 'bounded-heavy');

      const enqueueSpy = vi.spyOn(worker, 'enqueue');
      const providerSpy = vi.spyOn(
        MoroccanHarmonicTideProvider.prototype,
        'getTidePrediction'
      );
      const beforeJobs = countJobs();

      const res = await request(app)
        .post('/api/v1/hydrographic/stations/casablanca-port/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({ startDateUtc: start, endDateUtc: end });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid validation period or excessive workload');
      assertNoJobSideEffects(beforeJobs, enqueueSpy, providerSpy);
    });
  });
});
