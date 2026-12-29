import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database, { type Database as DatabaseType } from 'better-sqlite3';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Worker } from 'worker_threads';
import { createApp } from '../src/app';
import { setDatabaseForTesting, closeDatabase, checkDatabaseReadiness } from '../src/data/database';
import { HydrographicRepository } from '../src/data/hydrographicRepository';
import { ValidationJobRepository } from '../src/data/validationJobRepository';
import {
  EmpiricalValidationEngine,
  ValidationLeaseLostError,
  type TideValidationOptions,
  type TideValidationRun,
} from '../src/services/hydrographic/empiricalValidationService';
import type { ValidationJobLeaseContext } from '../src/domain/validationJob';
import {
  HydrographicValidationJobWorker,
} from '../src/services/hydrographic/validationJobWorker';
import { MoroccanHarmonicTideProvider } from '../src/services/marine/tides/harmonicTideProvider';
import type { NormalizedTidePrediction, TidePredictionParams } from '../src/domain/marineModels';

const silentLogger = {
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
};

interface Fixture {
  db: DatabaseType;
  hydroRepo: HydrographicRepository;
  jobRepo: ValidationJobRepository;
  worker: HydrographicValidationJobWorker;
}

function createFixture(options?: {
  provider?: MoroccanHarmonicTideProvider;
  leaseMs?: number;
  maxConcurrency?: number;
  shutdownGraceMs?: number;
  workerEngine?: EmpiricalValidationEngine;
}): Fixture {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  setDatabaseForTesting(db);

  const hydroRepo = new HydrographicRepository(db);
  const provider = options?.provider ?? new ControlledTideProvider();
  const engine =
    options?.workerEngine ??
    new EmpiricalValidationEngine(hydroRepo, provider);
  const jobRepo = new ValidationJobRepository(db);
  const worker = new HydrographicValidationJobWorker({
    repo: jobRepo,
    validationEngine: engine,
    maxConcurrency: options?.maxConcurrency ?? 1,
    leaseMs: options?.leaseMs ?? 60_000,
    pollIntervalMs: 5,
    shutdownGraceMs: options?.shutdownGraceMs ?? 3000,
    logger: silentLogger,
  });

  return { db, hydroRepo, jobRepo, worker };
}

class ControlledTideProvider extends MoroccanHarmonicTideProvider {
  public callCount = 0;
  public delayMs = 0;
  private firstCallGate: Promise<void> | null = null;
  private releaseFirstCall: (() => void) | null = null;
  private firstCallConsumed = false;

  public blockFirstCall(): void {
    this.firstCallGate = new Promise<void>((resolve) => {
      this.releaseFirstCall = resolve;
    });
  }

  public releaseFirstCall(): void {
    this.releaseFirstCall?.();
  }

  public async getTidePrediction(
    params: TidePredictionParams
  ): Promise<NormalizedTidePrediction> {
    this.callCount += 1;

    if (this.firstCallGate && !this.firstCallConsumed) {
      this.firstCallConsumed = true;
      await this.firstCallGate;
    }

    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }

    return super.getTidePrediction(params);
  }
}

class GatedAfterPersistEngine extends EmpiricalValidationEngine {
  private releaseGate: (() => void) | null = null;
  public gateReached = false;

  public async validateStation(
    options: TideValidationOptions,
    runId?: string,
    signal?: AbortSignal,
    jobContext?: ValidationJobLeaseContext
  ): Promise<TideValidationRun> {
    const run = await super.validateStation(options, runId, signal, jobContext);
    this.gateReached = true;

    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      signal?.addEventListener('abort', () => resolve(), { once: true });
      this.releaseGate = resolve;
    });

    this.releaseGate = null;
    return run;
  }

  public releaseGate(): void {
    this.releaseGate?.();
  }
}

class LeaseDenyingRepository extends ValidationJobRepository {
  public deniedRenewals = 0;
  private readonly denyJobId: string;

  constructor(db: DatabaseType, denyJobId: string) {
    super(db);
    this.denyJobId = denyJobId;
  }

  public override renewLease(params: {
    jobId: string;
    leaseToken: string;
    leaseExpiresAtUtc: string;
    nowUtc: string;
  }): boolean {
    if (params.jobId === this.denyJobId) {
      this.deniedRenewals += 1;
      return false;
    }
    return super.renewLease(params);
  }
}

function createJob(
  jobRepo: ValidationJobRepository,
  options?: {
    stationId?: string;
    start?: string;
    end?: string;
    maxAttempts?: number;
  }
): string {
  const id = `job-${randomUUID()}`;
  jobRepo.createJob({
    id,
    stationId: options?.stationId ?? 'casablanca-port',
    parameters: {
      startDateUtc: options?.start ?? '2026-11-08T00:00:00Z',
      endDateUtc: options?.end ?? '2026-11-09T00:00:00Z',
      allowMarginalData: false,
    },
    maxAttempts: options?.maxAttempts ?? 3,
  });
  return id;
}

function seedObservations(
  db: DatabaseType,
  stationId: string,
  startIso: string,
  hours: number
): void {
  const insert = db.prepare(
    `INSERT INTO hydrographic_observations (
      id, station_id, timestamp_utc, water_level_meters, vertical_datum,
      raw_value, raw_unit, quality_tier, data_status, provenance
    ) VALUES (?, ?, ?, ?, 'ZH', ?, 'm', 'observed', 'observation', ?)`
  );
  const start = new Date(startIso).getTime();
  for (let h = 0; h < hours; h++) {
    const timestamp = new Date(start + h * 3_600_000).toISOString();
    const level = 2.0 + (h % 3) * 0.1;
    insert.run(
      `obs-${stationId}-${h}`,
      stationId,
      timestamp,
      level,
      level,
      JSON.stringify({
        provider: 'TideGaugeSensor',
        retrievedAt: timestamp,
        quality: 'observed',
        status: 'observed',
        coordinates: { latitude: 33.6, longitude: -7.6 },
        units: { waterLevel: 'm', rawUnit: 'm' },
        isSimulatedFallback: false,
      })
    );
  }
}

function markInterrupted(
  db: DatabaseType,
  jobId: string,
  options: { attempts?: number; resultId?: string | null; expired?: boolean } = {}
): void {
  const now = new Date().toISOString();
  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  db.prepare(
    `UPDATE hydrographic_validation_jobs
     SET status = 'RUNNING',
         started_at_utc = ?,
         updated_at_utc = ?,
         attempts = ?,
         lease_token = 'crashed-worker',
         worker_id = 'crashed-worker',
         lease_expires_at_utc = ?,
         result_id = ?
     WHERE id = ?`
  ).run(
    now,
    now,
    options.attempts ?? 1,
    options.expired === false ? new Date(Date.now() + 60_000).toISOString() : expiredAt,
    options.resultId ?? null,
    jobId
  );
}

function countRuns(db: DatabaseType, resultId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM tide_validation_runs WHERE id = ?')
    .get(resultId) as { count: number };
  return row.count;
}

function readMetadata(db: DatabaseType, resultId: string): Record<string, unknown> {
  const row = db
    .prepare('SELECT metadata FROM tide_validation_runs WHERE id = ?')
    .get(resultId) as { metadata: string } | undefined;
  if (!row) throw new Error(`Result not found: ${resultId}`);
  return JSON.parse(row.metadata) as Record<string, unknown>;
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 5
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

const lockHolderWorkerCode = `
  const { workerData, parentPort } = require('worker_threads');
  const Database = require('better-sqlite3');

  const db = new Database(workerData.dbPath);
  db.pragma('busy_timeout = 5000');
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO test_lock_holder (id, value) VALUES (?, ?)').run(
    workerData.sentinelId,
    'held'
  );

  const lockAcquiredAt = Date.now();

  let released = false;
  let timer = null;

  const release = () => {
    if (released) return;
    released = true;
    if (timer) clearTimeout(timer);
    try {
      db.exec('COMMIT');
    } finally {
      const releasedAt = Date.now();
      db.close();
      parentPort.postMessage({
        type: 'RELEASED',
        releasedAt,
        heldMs: releasedAt - lockAcquiredAt,
      });
    }
  };

  timer = setTimeout(release, workerData.holdMs);
  parentPort.once('message', (message) => {
    if (message && message.type === 'RELEASE') release();
  });
  parentPort.postMessage({ type: 'LOCKED', lockAcquiredAt });
`;

function waitForWorkerMessage<T>(
  worker: Worker,
  type: string,
  timeoutMs: number
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (err: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
      if (err) reject(err);
      else resolve(value as T);
    };

    const onMessage = (message: unknown) => {
      if ((message as { type?: string } | null)?.type === type) {
        finish(null, message as T);
      }
    };
    const onError = (err: Error) => finish(err);
    const onExit = (code: number) =>
      finish(new Error(`Worker exited before message '${type}' (code ${code})`));

    timer = setTimeout(
      () => finish(new Error(`Timed out waiting for worker message '${type}'`)),
      timeoutMs
    );

    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
  });
}

let activeFixtures: Fixture[] = [];

function track(fixture: Fixture): Fixture {
  activeFixtures.push(fixture);
  return fixture;
}

beforeEach(() => {
  activeFixtures = [];
});

afterEach(async () => {
  for (const fixture of activeFixtures.reverse()) {
    try {
      const result = await fixture.worker.stop(2000);
      if (!result.idle) {
        throw new Error(
          `Worker did not reach idle after cancellation: ${result.jobIds.join(', ')}`
        );
      }
    } catch {
      // The fixture's database is discarded; never mask the real assertion failure.
    }
    closeDatabase();
  }
  activeFixtures = [];
});

describe('Hydrographic validation worker lifecycle (P0-03)', () => {
  it('cancels a running calculation before persistence and requeues the job', async () => {
    const provider = new ControlledTideProvider();
    provider.delayMs = 5;
    const fixture = track(createFixture({ provider }));
    const jobId = createJob(fixture.jobRepo, {
      start: '2026-11-08T00:00:00Z',
      end: '2026-11-10T00:00:00Z',
    });
    seedObservations(fixture.db, 'casablanca-port', '2026-11-08T00:00:00Z', 24);

    fixture.worker.start();
    await waitForCondition(() => provider.callCount >= 3, 10000);

    const stopResult = await fixture.worker.stop(3000);
    expect(stopResult.idle).toBe(true);

    const job = fixture.jobRepo.getJob(jobId);
    expect(job).not.toBeNull();
    expect(job!.status).toBe('QUEUED');
    expect(job!.resultId).toBeNull();
    expect(job!.attempts).toBe(1);
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(0);

    const callsAfterCancellation = provider.callCount;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(provider.callCount).toBe(callsAfterCancellation);
  });

  it('cancels an in-flight async provider wait and never persists a result', async () => {
    const provider = new ControlledTideProvider();
    provider.blockFirstCall();
    const fixture = track(createFixture({ provider }));
    const jobId = createJob(fixture.jobRepo);
    seedObservations(fixture.db, 'casablanca-port', '2026-11-08T00:00:00Z', 24);

    fixture.worker.start();
    await waitForCondition(() => provider.callCount === 1, 10000);
    expect(fixture.jobRepo.getJob(jobId)!.status).toBe('RUNNING');

    const stopPromise = fixture.worker.stop(3000);
    provider.releaseFirstCall();

    const stopResult = await stopPromise;
    expect(stopResult.idle).toBe(true);

    const job = fixture.jobRepo.getJob(jobId);
    expect(job!.status).toBe('QUEUED');
    expect(job!.resultId).toBeNull();
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(0);
    // The engine resumes after the await, observes the abort and stops before
    // issuing any further repository/prediction work.
    expect(provider.callCount).toBe(1);
  });

  it('completes a job whose result was persisted before cancellation without loss or duplication', async () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    setDatabaseForTesting(db);
    const hydroRepo = new HydrographicRepository(db);
    const jobRepo = new ValidationJobRepository(db);
    const provider = new ControlledTideProvider();
    const gatedEngine = new GatedAfterPersistEngine(hydroRepo, provider);
    const worker = new HydrographicValidationJobWorker({
      repo: jobRepo,
      validationEngine: gatedEngine,
      leaseMs: 60_000,
      pollIntervalMs: 5,
      shutdownGraceMs: 3000,
      logger: silentLogger,
    });
    const fixture = track({ db, hydroRepo, jobRepo, worker });

    const jobId = createJob(jobRepo);
    seedObservations(db, 'casablanca-port', '2026-11-08T00:00:00Z', 24);

    worker.start();
    await waitForCondition(() => gatedEngine.gateReached, 5000);
    await waitForCondition(() => countRuns(db, `val-${jobId}`) === 1, 5000);

    const stopResult = await worker.stop(3000);
    expect(stopResult.idle).toBe(true);

    const job = jobRepo.getJob(jobId);
    expect(job!.status).toBe('SUCCEEDED');
    expect(job!.resultId).toBe(`val-${jobId}`);
    expect(job!.completedAtUtc).not.toBeNull();
    expect(countRuns(db, `val-${jobId}`)).toBe(1);
    expect(readMetadata(db, `val-${jobId}`).jobId).toBe(jobId);
  });

  it('recovers a RUNNING job with a persisted result on restart and does not duplicate it', async () => {
    const provider = new ControlledTideProvider();
    const fixture = track(createFixture({ provider }));
    const jobId = createJob(fixture.jobRepo);
    const parameters = fixture.jobRepo.getJob(jobId)!.parameters;

    // Simulate a crash after the engine persisted its result but before finalization.
    await new EmpiricalValidationEngine(fixture.hydroRepo, provider).validateStation(
      { ...parameters, stationId: 'casablanca-port' },
      jobId
    );
    markInterrupted(fixture.db, jobId, { attempts: 1, resultId: `val-${jobId}` });

    fixture.worker.start();
    await waitForCondition(
      () => fixture.jobRepo.getJob(jobId)!.status === 'SUCCEEDED',
      5000
    );

    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.resultId).toBe(`val-${jobId}`);
    expect(job.attempts).toBe(1);
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(1);
    expect(readMetadata(fixture.db, `val-${jobId}`).jobId).toBe(jobId);
  });

  it('recovers a RUNNING job without a result by requeueing and re-executing it', async () => {
    const provider = new ControlledTideProvider();
    const fixture = track(createFixture({ provider }));
    const jobId = createJob(fixture.jobRepo);

    markInterrupted(fixture.db, jobId, { attempts: 1, resultId: null });

    fixture.worker.start();
    await waitForCondition(
      () => fixture.jobRepo.getJob(jobId)!.status === 'SUCCEEDED',
      5000
    );

    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.status).toBe('SUCCEEDED');
    expect(job.resultId).toBe(`val-${jobId}`);
    expect(job.attempts).toBe(2);
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(1);
  });

  it('does not attach a result belonging to another job to the interrupted job', async () => {
    const provider = new ControlledTideProvider();
    const fixture = track(createFixture({ provider }));

    const jobA = createJob(fixture.jobRepo, { stationId: 'casablanca-port' });
    const jobB = createJob(fixture.jobRepo, { stationId: 'casablanca-port' });

    await new EmpiricalValidationEngine(fixture.hydroRepo, provider).validateStation(
      { ...fixture.jobRepo.getJob(jobA)!.parameters, stationId: 'casablanca-port' },
      jobA
    );

    // Job B crashed while its result_id pointed at A's result row.
    markInterrupted(fixture.db, jobB, { attempts: 1, resultId: `val-${jobA}` });

    fixture.worker.start();
    await waitForCondition(
      () => fixture.jobRepo.getJob(jobB)!.status === 'SUCCEEDED',
      5000
    );

    const jobBResult = fixture.jobRepo.getJob(jobB)!.resultId;
    expect(jobBResult).toBe(`val-${jobB}`);
    expect(jobBResult).not.toBe(`val-${jobA}`);
    expect(countRuns(fixture.db, `val-${jobB}`)).toBe(1);
    // A's result remains untouched and is still associated with A.
    expect(countRuns(fixture.db, `val-${jobA}`)).toBe(1);
    expect(readMetadata(fixture.db, `val-${jobA}`).jobId).toBe(jobA);
  });

  it('abandons execution when its lease is lost and lets another worker take over', async () => {
    const providerA = new ControlledTideProvider();
    providerA.blockFirstCall();
    const providerB = new ControlledTideProvider();

    const fixture = track(createFixture({ provider: providerA }));
    const jobId = createJob(fixture.jobRepo);
    seedObservations(fixture.db, 'casablanca-port', '2026-11-08T00:00:00Z', 24);

    const denyingRepo = new LeaseDenyingRepository(fixture.db, jobId);
    const workerA = new HydrographicValidationJobWorker({
      repo: denyingRepo,
      validationEngine: new EmpiricalValidationEngine(fixture.hydroRepo, providerA),
      leaseMs: 300,
      pollIntervalMs: 5,
      shutdownGraceMs: 3000,
      logger: silentLogger,
    });
    track({ db: fixture.db, hydroRepo: fixture.hydroRepo, jobRepo: fixture.jobRepo, worker: workerA });

    workerA.start();
    await waitForCondition(
      () =>
        fixture.jobRepo.getJob(jobId)!.status === 'RUNNING' &&
        providerA.callCount === 1,
      5000
    );

    // Heartbeat cannot renew: the lease is lost even though the process is alive.
    await waitForCondition(() => denyingRepo.deniedRenewals >= 1, 3000);
    fixture.db
      .prepare('UPDATE hydrographic_validation_jobs SET lease_expires_at_utc = ? WHERE id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), jobId);

    const workerB = new HydrographicValidationJobWorker({
      repo: fixture.jobRepo,
      validationEngine: new EmpiricalValidationEngine(fixture.hydroRepo, providerB),
      leaseMs: 60_000,
      pollIntervalMs: 5,
      shutdownGraceMs: 3000,
      logger: silentLogger,
    });
    track({
      db: fixture.db,
      hydroRepo: fixture.hydroRepo,
      jobRepo: fixture.jobRepo,
      worker: workerB,
    });

    workerB.start();
    await waitForCondition(
      () => fixture.jobRepo.getJob(jobId)!.status === 'SUCCEEDED',
      10000
    );

    providerA.releaseFirstCall();

    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.status).toBe('SUCCEEDED');
    expect(job.resultId).toBe(`val-${jobId}`);
    expect(job.attempts).toBe(2);
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(1);
    expect(readMetadata(fixture.db, `val-${jobId}`).jobId).toBe(jobId);
    expect(denyingRepo.deniedRenewals).toBeGreaterThanOrEqual(1);
  });

  it('runs jobs concurrently between workers without duplicates or lost transitions', async () => {
    const providerA = new ControlledTideProvider();
    const providerB = new ControlledTideProvider();
    const fixture = track(createFixture({ provider: providerA, maxConcurrency: 1 }));

    const jobIds = Array.from({ length: 5 }, () => createJob(fixture.jobRepo));

    const workerB = new HydrographicValidationJobWorker({
      repo: fixture.jobRepo,
      validationEngine: new EmpiricalValidationEngine(fixture.hydroRepo, providerB),
      leaseMs: 60_000,
      pollIntervalMs: 5,
      shutdownGraceMs: 3000,
      logger: silentLogger,
    });
    track({ db: fixture.db, hydroRepo: fixture.hydroRepo, jobRepo: fixture.jobRepo, worker: workerB });

    fixture.worker.start();
    workerB.start();

    await waitForCondition(
      () =>
        jobIds.every((jobId) => fixture.jobRepo.getJob(jobId)!.status === 'SUCCEEDED'),
      10000
    );

    for (const jobId of jobIds) {
      const job = fixture.jobRepo.getJob(jobId)!;
      expect(job.status).toBe('SUCCEEDED');
      expect(job.resultId).toBe(`val-${jobId}`);
      expect(job.attempts).toBe(1);
      expect(countRuns(fixture.db, `val-${jobId}`)).toBe(1);
    }

    const failed = fixture.jobRepo.listJobs({ status: 'FAILED' }, 100, 0);
    const running = fixture.jobRepo.listJobs({ status: 'RUNNING' }, 100, 0);
    expect(failed.total).toBe(0);
    expect(running.total).toBe(0);

    await workerB.stop(2000);
  });

  it('does not touch SQLite after closeDatabase once the worker is idle', async () => {
    const provider = new ControlledTideProvider();
    provider.blockFirstCall();
    const fixture = track(createFixture({ provider }));
    const jobId = createJob(fixture.jobRepo);
    seedObservations(fixture.db, 'casablanca-port', '2026-11-08T00:00:00Z', 24);

    fixture.worker.start();
    await waitForCondition(() => provider.callCount === 1, 10000);

    const stopPromise = fixture.worker.stop(3000);
    provider.releaseFirstCall();
    const stopResult = await stopPromise;
    expect(stopResult.idle).toBe(true);

    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.status).toBe('QUEUED');
    expect(job.resultId).toBeNull();

    closeDatabase();

    expect(() => fixture.jobRepo.getJob(jobId)).toThrow();
    expect(fixture.worker.getActiveJobCount()).toBe(0);
    expect(fixture.worker.isAcceptingJobs()).toBe(false);

    const callsBefore = provider.callCount;
    fixture.worker.enqueue(`job-${randomUUID()}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(provider.callCount).toBe(callsBefore);
  });
});

describe('Hydrographic validation HTTP async contract (P0-03)', () => {
  function registerAdmin(app: any, db: DatabaseType, tag: string): Promise<string> {
    return (async () => {
      const email = `hydro-worker-${tag}-${randomUUID()}@morocco.ma`;
      const registered = await request(app)
        .post('/api/v1/auth/register')
        .send({ email, password: 'strongPassword123', name: `Hydro Worker ${tag}` });
      expect(registered.status).toBe(201);
      db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(registered.body.user.id);
      const login = await request(app)
        .post('/api/v1/auth/login')
        .send({ email, password: 'strongPassword123' });
      expect(login.status).toBe(200);
      return login.body.token as string;
    })();
  }

  async function waitForJobViaHttp(
    app: any,
    token: string,
    jobId: string,
    predicate: (job: any) => boolean,
    timeoutMs = 10000
  ): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await request(app)
        .get(`/api/v1/hydrographic/validation-jobs/${jobId}`)
        .set('Authorization', `Bearer ${token}`);
      if (res.status === 200 && predicate(res.body)) return res.body;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Job ${jobId} did not reach the expected HTTP state`);
  }

  it('returns HTTP 202 with the job id and exposes the result only after SUCCEEDED', async () => {
    const provider = new ControlledTideProvider();
    const fixture = track(createFixture({ provider }));
    const app = createApp({ jobWorker: fixture.worker });
    const token = await registerAdmin(app, fixture.db, 'http-202');

    fixture.worker.start();

    const res = await request(app)
      .post('/api/v1/hydrographic/stations/casablanca-port/validate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        startDateUtc: '2026-11-08T00:00:00Z',
        endDateUtc: '2026-11-09T00:00:00Z',
      });

    expect(res.status).toBe(202);
    expect(res.body.jobId).toBeDefined();
    expect(res.body.id).toBe(res.body.jobId);
    expect(res.body.stationId).toBe('casablanca-port');
    expect(res.body.status).toBe('QUEUED');
    expect(res.body.statusUrl).toBe(`/api/v1/hydrographic/validation-jobs/${res.body.jobId}`);

    const job = await waitForJobViaHttp(
      app,
      token,
      res.body.jobId,
      (candidate) => candidate.status === 'SUCCEEDED'
    );
    expect(job.resultId).toBe(`val-${res.body.jobId}`);

    const runRes = await request(app).get(`/api/v1/hydrographic/validations/${job.resultId}`);
    expect(runRes.status).toBe(200);
    expect(runRes.body.id).toBe(job.resultId);
    expect(runRes.body.stationId).toBe('casablanca-port');
    expect(runRes.body.isCalibrationEnabled).toBe(false);
  });

  it('returns HTTP 503 when no worker is available', async () => {
    const fixture = track(createFixture());
    const app = createApp();
    const token = await registerAdmin(app, fixture.db, 'http-503-none');

    const before = fixture.db
      .prepare('SELECT COUNT(*) AS count FROM hydrographic_validation_jobs')
      .get().count;

    const res = await request(app)
      .post('/api/v1/hydrographic/stations/casablanca-port/validate')
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(res.status).toBe(503);
    expect(res.body.error).toBe('Hydrographic validation job worker is unavailable');

    const after = fixture.db
      .prepare('SELECT COUNT(*) AS count FROM hydrographic_validation_jobs')
      .get().count;
    expect(after).toBe(before);
  });

  it('returns HTTP 503 while the worker is shutting down and creates no job', async () => {
    const fixture = track(createFixture());
    const app = createApp({ jobWorker: fixture.worker });
    const token = await registerAdmin(app, fixture.db, 'http-503-stop');

    fixture.worker.start();
    const stopResult = await fixture.worker.stop(1000);
    expect(stopResult.idle).toBe(true);

    const before = fixture.db
      .prepare('SELECT COUNT(*) AS count FROM hydrographic_validation_jobs')
      .get().count;

    const res = await request(app)
      .post('/api/v1/hydrographic/stations/casablanca-port/validate')
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(res.status).toBe(503);
    expect(res.body.error).toBe('Hydrographic validation job worker is shutting down');

    const after = fixture.db
      .prepare('SELECT COUNT(*) AS count FROM hydrographic_validation_jobs')
      .get().count;
    expect(after).toBe(before);
  });
});

describe('Atomic result persistence fencing (P0-03 R5)', () => {
  function buildSampleRun(jobId: string, stationId = 'casablanca-port', note = 'run-1'): TideValidationRun {
    return {
      id: `val-${jobId}`,
      stationId,
      stationName: 'Port de Casablanca',
      periodStartUtc: '2026-11-08T00:00:00.000Z',
      periodEndUtc: '2026-11-09T00:00:00.000Z',
      executedAtUtc: '2026-11-09T00:05:00.000Z',
      status: 'NOT_VERIFIED',
      suitability: {
        status: 'NOT_VERIFIED',
        reason: 'Insufficient data',
        validPairCount: 0,
        timeSpanDays: 1,
        thresholds: { minPairs: 30, minDays: 7 },
      },
      statistics: null,
      peakMetrics: null,
      excludedCount: 0,
      exclusionReasons: [],
      isCalibrationEnabled: false,
      metadata: {
        engineVersion: '2.4.5',
        predictionProviderId: 'MoroccanHarmonicTideProvider',
        verticalDatum: 'ZH',
        datumVerificationStatus: 'VERIFIED',
        predictionResolutionMinutes: 10,
        jobId,
        notes: note,
      },
    };
  }

  it('persists result and transitions job to SUCCEEDED atomically when lease is valid', () => {
    const fixture = track(createFixture());
    const jobId = createJob(fixture.jobRepo);
    const futureExpiry = new Date(Date.now() + 60_000).toISOString();
    const nowUtc = new Date().toISOString();

    const reserved = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-valid',
      leaseExpiresAtUtc: futureExpiry,
      nowUtc,
    });
    expect(reserved).not.toBeNull();

    const run = buildSampleRun(jobId);
    const ok = fixture.jobRepo.persistResultAndCompleteJob({
      jobId,
      leaseToken: reserved!.leaseToken!,
      nowUtc: new Date().toISOString(),
      validationRun: run,
    });

    expect(ok).toBe(true);
    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.status).toBe('SUCCEEDED');
    expect(job.resultId).toBe(`val-${jobId}`);
    expect(job.leaseToken).toBeNull();
    expect(job.workerId).toBeNull();
    expect(job.leaseExpiresAtUtc).toBeNull();
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(1);
  });

  it('refuses persistence when lease_token is incorrect and leaves SQLite unchanged', () => {
    const fixture = track(createFixture());
    const jobId = createJob(fixture.jobRepo);
    const futureExpiry = new Date(Date.now() + 60_000).toISOString();
    const reserved = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-owner',
      leaseExpiresAtUtc: futureExpiry,
      nowUtc: new Date().toISOString(),
    });

    const ok = fixture.jobRepo.persistResultAndCompleteJob({
      jobId,
      leaseToken: 'wrong-lease-token',
      nowUtc: new Date().toISOString(),
      validationRun: buildSampleRun(jobId),
    });

    expect(ok).toBe(false);
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(0);
    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.status).toBe('RUNNING');
    expect(job.leaseToken).toBe(reserved!.leaseToken);
    expect(job.resultId).toBeNull();
  });

  it('refuses persistence from an old worker when job was already taken over by another worker', () => {
    const fixture = track(createFixture());
    const jobId = createJob(fixture.jobRepo);
    const pastExpiry = new Date(Date.now() - 60_000).toISOString();

    const firstReservation = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-old',
      leaseExpiresAtUtc: pastExpiry,
      nowUtc: new Date(Date.now() - 120_000).toISOString(),
    });

    // Simulate crash recovery + takeover by a new worker
    fixture.jobRepo.recoverInterruptedJobs({
      cutoffUtc: new Date().toISOString(),
      nowUtc: new Date().toISOString(),
    });
    const secondReservation = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-new',
      leaseExpiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      nowUtc: new Date().toISOString(),
    });
    expect(secondReservation!.leaseToken).not.toBe(firstReservation!.leaseToken);

    const oldWriteOk = fixture.jobRepo.persistResultAndCompleteJob({
      jobId,
      leaseToken: firstReservation!.leaseToken!,
      nowUtc: new Date().toISOString(),
      validationRun: buildSampleRun(jobId, 'casablanca-port', 'stale-old-worker'),
    });

    expect(oldWriteOk).toBe(false);
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(0);
    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.status).toBe('RUNNING');
    expect(job.workerId).toBe('worker-new');
    expect(job.leaseToken).toBe(secondReservation!.leaseToken);
  });

  it('refuses persistence when lease is expired even if lease_token matches', () => {
    const fixture = track(createFixture());
    const jobId = createJob(fixture.jobRepo);
    const expiredAt = new Date(Date.now() - 5_000).toISOString();

    const reserved = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-expired',
      leaseExpiresAtUtc: expiredAt,
      nowUtc: new Date(Date.now() - 65_000).toISOString(),
    });

    const ok = fixture.jobRepo.persistResultAndCompleteJob({
      jobId,
      leaseToken: reserved!.leaseToken!,
      nowUtc: new Date().toISOString(),
      validationRun: buildSampleRun(jobId),
    });

    expect(ok).toBe(false);
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(0);
    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.status).toBe('RUNNING');
    expect(job.resultId).toBeNull();
  });

  it('refuses to overwrite a pre-existing result when lease_token is invalid or job already SUCCEEDED', () => {
    const fixture = track(createFixture());
    const jobId = createJob(fixture.jobRepo);
    const reserved = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-current',
      leaseExpiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      nowUtc: new Date().toISOString(),
    });

    const currentRun = buildSampleRun(jobId, 'casablanca-port', 'authoritative-result');
    expect(
      fixture.jobRepo.persistResultAndCompleteJob({
        jobId,
        leaseToken: reserved!.leaseToken!,
        nowUtc: new Date().toISOString(),
        validationRun: currentRun,
      })
    ).toBe(true);

    const staleOverwrite = fixture.jobRepo.persistResultAndCompleteJob({
      jobId,
      leaseToken: reserved!.leaseToken!,
      nowUtc: new Date().toISOString(),
      validationRun: buildSampleRun(jobId, 'casablanca-port', 'stale-overwrite-attempt'),
    });

    expect(staleOverwrite).toBe(false);
    expect(readMetadata(fixture.db, `val-${jobId}`).notes).toBe('authoritative-result');
    expect(fixture.jobRepo.getJob(jobId)!.status).toBe('SUCCEEDED');
  });

  it('rolls back both validation run and job transition if an error occurs mid-transaction', () => {
    const fixture = track(createFixture());
    const jobId = createJob(fixture.jobRepo);
    const reserved = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-rollback',
      leaseExpiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      nowUtc: new Date().toISOString(),
    });

    // Inject a trigger that fails the job UPDATE after tide_validation_runs INSERT
    fixture.db.exec(`
      CREATE TRIGGER fail_job_complete_for_test
      BEFORE UPDATE OF status ON hydrographic_validation_jobs
      WHEN NEW.status = 'SUCCEEDED'
      BEGIN
        SELECT RAISE(ABORT, 'simulated failure during job transition');
      END;
    `);

    expect(() =>
      fixture.jobRepo.persistResultAndCompleteJob({
        jobId,
        leaseToken: reserved!.leaseToken!,
        nowUtc: new Date().toISOString(),
        validationRun: buildSampleRun(jobId),
      })
    ).toThrow('simulated failure during job transition');

    fixture.db.exec('DROP TRIGGER fail_job_complete_for_test;');

    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(0);
    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.status).toBe('RUNNING');
    expect(job.resultId).toBeNull();
    expect(job.leaseToken).toBe(reserved!.leaseToken);
  });

  it('prevents two concurrent attempts from overwriting the current owner result', () => {
    const fixture = track(createFixture());
    const jobId = createJob(fixture.jobRepo);

    const attempt1 = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-1',
      leaseExpiresAtUtc: new Date(Date.now() - 10_000).toISOString(),
      nowUtc: new Date(Date.now() - 70_000).toISOString(),
    });

    fixture.jobRepo.recoverInterruptedJobs({
      cutoffUtc: new Date().toISOString(),
      nowUtc: new Date().toISOString(),
    });

    const attempt2 = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-2',
      leaseExpiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      nowUtc: new Date().toISOString(),
    });

    // Attempt 2 (current owner) completes first
    expect(
      fixture.jobRepo.persistResultAndCompleteJob({
        jobId,
        leaseToken: attempt2!.leaseToken!,
        nowUtc: new Date().toISOString(),
        validationRun: buildSampleRun(jobId, 'casablanca-port', 'owner-2-result'),
      })
    ).toBe(true);

    // Attempt 1 (stale owner) tries to write afterward
    expect(
      fixture.jobRepo.persistResultAndCompleteJob({
        jobId,
        leaseToken: attempt1!.leaseToken!,
        nowUtc: new Date().toISOString(),
        validationRun: buildSampleRun(jobId, 'casablanca-port', 'stale-1-result'),
      })
    ).toBe(false);

    expect(readMetadata(fixture.db, `val-${jobId}`).notes).toBe('owner-2-result');
    expect(fixture.jobRepo.getJob(jobId)!.status).toBe('SUCCEEDED');
  });

  it('preserves synchronous non-job validation persistence and rejects engine persistence when lease is lost', async () => {
    const provider = new ControlledTideProvider();
    const fixture = track(createFixture({ provider }));
    const engine = new EmpiricalValidationEngine(fixture.hydroRepo, provider);
    seedObservations(fixture.db, 'casablanca-port', '2026-11-08T00:00:00Z', 24);

    // 1) Synchronous validation without jobContext still persists normally
    const syncRun = await engine.validateStation({
      stationId: 'casablanca-port',
      startDateUtc: '2026-11-08T00:00:00Z',
      endDateUtc: '2026-11-09T00:00:00Z',
    });
    expect(countRuns(fixture.db, syncRun.id)).toBe(1);

    // 2) Job-scoped validation throws ValidationLeaseLostError and writes nothing if lease is lost
    const jobId = createJob(fixture.jobRepo);
    await expect(
      engine.validateStation(
        {
          stationId: 'casablanca-port',
          startDateUtc: '2026-11-08T00:00:00Z',
          endDateUtc: '2026-11-09T00:00:00Z',
        },
        jobId,
        undefined,
        {
          jobId,
          leaseToken: 'stale-token',
          persistFencedResult: (run) =>
            fixture.jobRepo.persistResultAndCompleteJob({
              jobId,
              leaseToken: 'stale-token',
              nowUtc: new Date().toISOString(),
              validationRun: run,
            }),
        }
      )
    ).rejects.toThrow(ValidationLeaseLostError);

    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(0);
    expect(fixture.jobRepo.getJob(jobId)!.status).toBe('QUEUED');
  });

  it('waits for a real BEGIN IMMEDIATE lock and refuses after the lease expires during the wait', async () => {
    let tempDir = '';
    const holdMs = 1500;
    const leaseTtlMs = 400;
    const sentinelId = `sentinel-${randomUUID()}`;
    let mainDb: DatabaseType | null = null;
    let worker: Worker | null = null;
    let released: {
      type: 'RELEASED';
      releasedAt: number;
      heldMs: number;
    } | null = null;
    let originalError: unknown;
    let originalErrorCaptured = false;

    try {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-hydro-lock-contention-'));
      const dbPath = path.join(tempDir, 'contention.db');
      mainDb = new Database(dbPath);
      mainDb.pragma('journal_mode = DELETE');
      mainDb.pragma('foreign_keys = ON');
      setDatabaseForTesting(mainDb);
      new HydrographicRepository(mainDb);
      mainDb.pragma('busy_timeout = 10000');
      expect(mainDb.pragma('journal_mode', { simple: true })).toBe('delete');

      mainDb.exec(`
        CREATE TABLE test_lock_holder (
          id TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);

      const jobRepo = new ValidationJobRepository(mainDb);
      const jobId = createJob(jobRepo);
      const nowMs = Date.now();
      const leaseExpiresAtUtc = new Date(nowMs + leaseTtlMs).toISOString();
      const reserved = jobRepo.reserveNextJob({
        workerId: 'worker-real-contention',
        leaseExpiresAtUtc,
        nowUtc: new Date(nowMs).toISOString(),
      });

      expect(reserved).not.toBeNull();
      expect(reserved!.status).toBe('RUNNING');
      expect(reserved!.leaseExpiresAtUtc).toBe(leaseExpiresAtUtc);

      const jobBefore = jobRepo.getJob(jobId)!;
      expect(jobBefore.status).toBe('RUNNING');
      expect(jobBefore.resultId).toBeNull();
      expect(jobBefore.leaseToken).toBe(reserved!.leaseToken);
      expect(jobBefore.leaseExpiresAtUtc).toBe(leaseExpiresAtUtc);

      const totalRunsBefore = (
        mainDb
          .prepare('SELECT COUNT(*) AS count FROM tide_validation_runs')
          .get() as { count: number }
      ).count;

      worker = new Worker(lockHolderWorkerCode, {
        eval: true,
        workerData: { dbPath, sentinelId, holdMs },
      });

      await waitForWorkerMessage<{ type: 'LOCKED' }>(worker, 'LOCKED', 5000);

      const callStart = Date.now();
      let ok = false;
      let thrown: unknown = undefined;
      try {
        ok = jobRepo.persistResultAndCompleteJob({
          jobId,
          leaseToken: reserved!.leaseToken!,
          validationRun: buildSampleRun(jobId),
        });
      } catch (err) {
        thrown = err;
      }
      const callEnd = Date.now();
      const elapsedMs = callEnd - callStart;

      released = await waitForWorkerMessage<{
        type: 'RELEASED';
        releasedAt: number;
        heldMs: number;
      }>(worker, 'RELEASED', 5000);

      expect(thrown).toBeUndefined();
      expect(ok).toBe(false);
      expect(released.heldMs).toBeGreaterThan(leaseTtlMs);
      expect(elapsedMs).toBeGreaterThan(leaseTtlMs);
      expect(callEnd).toBeGreaterThanOrEqual(released.releasedAt - 250);
      expect(elapsedMs).toBeGreaterThanOrEqual(released.heldMs - 1000);

      expect(countRuns(mainDb, `val-${jobId}`)).toBe(0);
      expect(
        (
          mainDb
            .prepare('SELECT COUNT(*) AS count FROM tide_validation_runs')
            .get() as { count: number }
        ).count
      ).toBe(totalRunsBefore);

      const job = jobRepo.getJob(jobId)!;
      expect(job.status).toBe('RUNNING');
      expect(job.resultId).toBe(jobBefore.resultId);
      expect(job.leaseToken).toBe(jobBefore.leaseToken);
      expect(job.leaseExpiresAtUtc).toBe(jobBefore.leaseExpiresAtUtc);
      expect(job.attempts).toBe(jobBefore.attempts);
      expect(job.completedAtUtc).toBeNull();
      expect(jobRepo.listJobs({ status: 'SUCCEEDED' }, 100, 0).total).toBe(0);

      closeDatabase();
      expect(checkDatabaseReadiness().isReady).toBe(false);
    } catch (err) {
      originalError = err;
      originalErrorCaptured = true;
      throw err;
    } finally {
      let cleanupError: unknown;
      if (worker) {
        if (!released) {
          try {
            worker.postMessage({ type: 'RELEASE' });
          } catch (err) {
            if (!cleanupError) cleanupError = err;
          }
          let releasedWaitTimer: ReturnType<typeof setTimeout> | null = null;
          const releasedResult = await Promise.race([
            waitForWorkerMessage<unknown>(worker, 'RELEASED', 2000).then(() => {
              if (releasedWaitTimer) clearTimeout(releasedWaitTimer);
              return 'released' as const;
            }).catch((err) => {
              if (releasedWaitTimer) clearTimeout(releasedWaitTimer);
              if (!cleanupError) cleanupError = err;
              return 'error' as const;
            }),
            new Promise<'timeout'>((resolve) => {
              releasedWaitTimer = setTimeout(() => resolve('timeout'), 2000);
            }),
          ]);
          if (releasedResult === 'timeout') {
            if (!cleanupError) cleanupError = new Error('Timed out waiting for worker RELEASED message');
          }
        }
        try {
          await worker.terminate();
        } catch (err) {
          if (!cleanupError) cleanupError = err;
        }
      }
      try {
        closeDatabase();
      } catch (err) {
        if (!cleanupError) cleanupError = err;
      }
      try {
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (err) {
        if (!cleanupError) cleanupError = err;
      }
      if (originalErrorCaptured) throw originalError;
      if (cleanupError) throw cleanupError;
    }
  });

  it('rolls back result upsert and job transition when lease expires between upsert and final UPDATE', () => {
    const fixture = track(createFixture());
    const jobId = createJob(fixture.jobRepo);
    const t0 = Date.parse('2026-12-29T12:00:00.000Z');
    const leaseExpiresAtUtc = new Date(t0 + 1_000).toISOString();
    const reserved = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-mid-tx-expiry',
      leaseExpiresAtUtc,
      nowUtc: new Date(t0).toISOString(),
    });

    let clockCall = 0;
    const ok = fixture.jobRepo.persistResultAndCompleteJob({
      jobId,
      leaseToken: reserved!.leaseToken!,
      getNowUtc: () => {
        clockCall += 1;
        // 1st call (after BEGIN IMMEDIATE): valid; 2nd call (before final UPDATE): expired
        return clockCall === 1
          ? new Date(t0 + 500).toISOString()
          : new Date(t0 + 1_500).toISOString();
      },
      validationRun: buildSampleRun(jobId, 'casablanca-port', 'should-rollback'),
    });

    expect(ok).toBe(false);
    expect(clockCall).toBe(2);
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(0);
    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.status).toBe('RUNNING');
    expect(job.resultId).toBeNull();
    expect(job.leaseToken).toBe(reserved!.leaseToken);
  });

  it('never replaces a pre-existing result when final lease revalidation fails', () => {
    const fixture = track(createFixture());
    const jobId = createJob(fixture.jobRepo);
    const t0 = Date.parse('2026-12-29T12:00:00.000Z');
    const leaseExpiresAtUtc = new Date(t0 + 1_000).toISOString();
    const reserved = fixture.jobRepo.reserveNextJob({
      workerId: 'worker-existing-result',
      leaseExpiresAtUtc,
      nowUtc: new Date(t0).toISOString(),
    });

    // Seed a pre-existing validation run row with the same deterministic ID
    fixture.hydroRepo.saveValidationRun(
      buildSampleRun(jobId, 'casablanca-port', 'pre-existing-result')
    );

    let clockCall = 0;
    const ok = fixture.jobRepo.persistResultAndCompleteJob({
      jobId,
      leaseToken: reserved!.leaseToken!,
      getNowUtc: () => {
        clockCall += 1;
        return clockCall === 1
          ? new Date(t0 + 500).toISOString()
          : new Date(t0 + 2_000).toISOString();
      },
      validationRun: buildSampleRun(jobId, 'casablanca-port', 'attempted-overwrite'),
    });

    expect(ok).toBe(false);
    expect(countRuns(fixture.db, `val-${jobId}`)).toBe(1);
    expect(readMetadata(fixture.db, `val-${jobId}`).notes).toBe('pre-existing-result');
    const job = fixture.jobRepo.getJob(jobId)!;
    expect(job.status).toBe('RUNNING');
    expect(job.resultId).toBeNull();
    expect(job.leaseToken).toBe(reserved!.leaseToken);
  });
});
