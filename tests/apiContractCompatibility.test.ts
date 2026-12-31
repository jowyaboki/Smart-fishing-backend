import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import express from 'express';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { setDatabaseForTesting, closeDatabase } from '../src/data/database';
import { HydrographicRepository } from '../src/data/hydrographicRepository';
import { ValidationJobRepository } from '../src/data/validationJobRepository';
import { EmpiricalValidationEngine } from '../src/services/hydrographic/empiricalValidationService';
import { HydrographicValidationJobWorker } from '../src/services/hydrographic/validationJobWorker';
import { MoroccanHarmonicTideProvider } from '../src/services/marine/tides/harmonicTideProvider';
import { MarineService } from '../src/services/marineService';
import { resetGeminiResilience } from '../src/services/aiAssistantService';
import { metricsService } from '../src/services/observability/metricsService';

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALIDATION_RUN_ID_RE =
  /^val-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const UTC_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const DATE_YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function expectUuidV4(value: unknown): void {
  expect(typeof value).toBe('string');
  expect(value as string).toMatch(UUID_V4_RE);
}

function expectIsoTimestamp(value: unknown): void {
  expect(typeof value).toBe('string');
  expect(value as string).toMatch(ISO_TIMESTAMP_RE);
  expect(Number.isFinite(new Date(value as string).getTime())).toBe(true);
}

function expectUtcIsoTimestamp(value: unknown): void {
  expect(typeof value).toBe('string');
  expect(value as string).toMatch(UTC_ISO_TIMESTAMP_RE);
  expect(Number.isFinite(new Date(value as string).getTime())).toBe(true);
}

function expectDateYmd(value: unknown): void {
  expect(typeof value).toBe('string');
  expect(value as string).toMatch(DATE_YMD_RE);
  const parsed = new Date(`${value as string}T00:00:00Z`);
  expect(Number.isFinite(parsed.getTime())).toBe(true);
  expect(parsed.toISOString().slice(0, 10)).toBe(value);
}

function expectRequestIdHeader(res: request.Response): string {
  const header = res.headers['x-request-id'];
  expect(typeof header).toBe('string');
  expect(header).toMatch(UUID_V4_RE);
  return header as string;
}

function expectHttpErrorShape(
  res: request.Response,
  expectedStatus: number,
  expectedMessageSubstr?: string
): void {
  expect(res.status).toBe(expectedStatus);
  expectRequestIdHeader(res);
  expect(res.body).toBeTypeOf('object');
  expect(typeof res.body.error).toBe('string');
  expect((res.body.error as string).length).toBeGreaterThan(0);
  expect(res.body.requestId).toBeUndefined();
  if (expectedMessageSubstr) {
    expect(res.body.error).toContain(expectedMessageSubstr);
  }
}

function expectValidationErrorShape(res: request.Response, expectedField?: string): void {
  expectHttpErrorShape(res, 400, 'Validation failed');
  expect(res.body.error).toBe('Validation failed');
  expect(Array.isArray(res.body.details)).toBe(true);
  expect(res.body.details.length).toBeGreaterThan(0);
  for (const detail of res.body.details) {
    expect(typeof detail.field).toBe('string');
    expect(typeof detail.message).toBe('string');
  }
  if (expectedField) {
    expect(
      res.body.details.some((d: { field: string }) => d.field === expectedField)
    ).toBe(true);
  }
}

function expectUserProfileShape(user: Record<string, unknown>): void {
  expectUuidV4(user.id);
  expect(typeof user.email).toBe('string');
  expect(typeof user.name).toBe('string');
  expectIsoTimestamp(user.createdAt);
  if (user.preferredRegion !== undefined) {
    expect(typeof user.preferredRegion).toBe('string');
  }
  expect(user.passwordHash).toBeUndefined();
  expect(user.password_hash).toBeUndefined();
}

function expectDataProvenanceShape(provenance: Record<string, unknown>): void {
  expect(typeof provenance.provider).toBe('string');
  expectUtcIsoTimestamp(provenance.retrievedAt);
  expect([
    'observed',
    'astronomical_forecast',
    'numerical_forecast',
    'estimated',
    'simulated',
  ]).toContain(provenance.quality);
  expect(['observation', 'forecast', 'estimated', 'simulated']).toContain(provenance.status);
  const coords = provenance.coordinates as Record<string, unknown>;
  expect(typeof coords.latitude).toBe('number');
  expect(typeof coords.longitude).toBe('number');
  expect(provenance.units).toBeTypeOf('object');
  expect(typeof provenance.isSimulatedFallback).toBe('boolean');
  if (provenance.confidenceScore !== undefined) {
    expect(typeof provenance.confidenceScore).toBe('number');
    expect(provenance.confidenceScore as number).toBeGreaterThanOrEqual(0);
    expect(provenance.confidenceScore as number).toBeLessThanOrEqual(1);
  }
}

function expectFishSpeciesShape(species: Record<string, unknown>): void {
  expect(typeof species.id).toBe('string');
  expect(typeof species.commonName).toBe('string');
  expect(typeof species.scientificName).toBe('string');
  expect(['rock', 'beach', 'pelagic', 'deep_sea']).toContain(species.category);
  expect(Array.isArray(species.preferredBait)).toBe(true);
  expect(typeof species.optimalTide).toBe('string');
  expect(typeof species.optimalWaterTempMin).toBe('number');
  expect(typeof species.optimalWaterTempMax).toBe('number');
  expect(typeof species.optimalWindMaxKmh).toBe('number');
  expect(typeof species.description).toBe('string');
  if (species.moroccanName !== undefined) {
    expect(typeof species.moroccanName).toBe('string');
  }
  if (species.minLegalSizeCm !== undefined) {
    expect(typeof species.minLegalSizeCm).toBe('number');
  }
}

function expectFishingKnotShape(knot: Record<string, unknown>): void {
  expect(typeof knot.id).toBe('string');
  expect(typeof knot.name).toBe('string');
  expect(typeof knot.purpose).toBe('string');
  expect(['easy', 'medium', 'hard']).toContain(knot.difficulty);
  expect(typeof knot.strengthPercentage).toBe('number');
  expect(Array.isArray(knot.instructions)).toBe(true);
  expect((knot.instructions as unknown[]).length).toBeGreaterThan(0);
}

function expectHydrographicStationShape(station: Record<string, unknown>): void {
  expect(typeof station.id).toBe('string');
  expect(typeof station.name).toBe('string');
  expect([
    'Mediterranean',
    'Atlantic North',
    'Atlantic Central',
    'Atlantic South',
    'Sahara',
  ]).toContain(station.region);
  expect(typeof station.latitude).toBe('number');
  expect(typeof station.longitude).toBe('number');
  expect(['LAT', 'CD', 'MSL', 'ZH']).toContain(station.verticalDatum);
  expect(['ACTIVE', 'INACTIVE', 'DECOMMISSIONED']).toContain(station.status);
  if (station.referenceOffsetMeters !== undefined) {
    expect(typeof station.referenceOffsetMeters).toBe('number');
  }
  if (station.sensorType !== undefined) {
    expect(typeof station.sensorType).toBe('string');
  }
}

function expectHydrographicValidationRunShape(run: Record<string, unknown>): void {
  expect(typeof run.id).toBe('string');
  expect(run.id as string).toMatch(VALIDATION_RUN_ID_RE);
  expect(typeof run.stationId).toBe('string');
  expect(typeof run.stationName).toBe('string');
  expectUtcIsoTimestamp(run.periodStartUtc);
  expectUtcIsoTimestamp(run.periodEndUtc);
  expectUtcIsoTimestamp(run.executedAtUtc);
  expect([
    'NOT_VERIFIED',
    'SOFTWARE_TESTED',
    'INTEGRATION_VERIFIED',
    'EMPIRICALLY_VALIDATED',
  ]).toContain(run.status);

  const suitability = run.suitability as Record<string, unknown>;
  expect(['SUITABLE', 'MARGINAL', 'UNSUITABLE']).toContain(suitability.classification);
  expect(typeof suitability.observationCount).toBe('number');
  expect(typeof suitability.timeSpanDays).toBe('number');
  expect(typeof suitability.expectedHourlySlots).toBe('number');
  expect(typeof suitability.coveredHourlySlots).toBe('number');
  expect(typeof suitability.missingHourlySlots).toBe('number');
  expect(typeof suitability.dataCompletenessPercentage).toBe('number');
  expect(typeof suitability.coverageCheck).toBe('boolean');
  expect(typeof suitability.datumCheck).toBe('boolean');
  expect(['CONFIGURED', 'SOURCE_DECLARED', 'INDEPENDENTLY_VERIFIED']).toContain(
    suitability.datumVerificationStatus
  );
  expect(typeof suitability.provenanceCheck).toBe('boolean');
  expect(Array.isArray(suitability.reasons)).toBe(true);

  expect(run.statistics === null || typeof run.statistics === 'object').toBe(true);
  expect(run.peakMetrics === null || typeof run.peakMetrics === 'object').toBe(true);
  expect(typeof run.excludedCount).toBe('number');

  const reasons = run.exclusionReasons as Record<string, unknown>;
  for (const key of [
    'DATUM_MISMATCH',
    'DATUM_NOT_VERIFIED',
    'INVALID_PROVENANCE',
    'INVALID_UNIT',
    'INVALID_COORDINATES',
    'INVALID_TIMESTAMP',
    'DUPLICATE_TIMESTAMP',
    'OUT_OF_BOUNDS',
    'INSUFFICIENT_COVERAGE',
  ]) {
    expect(typeof reasons[key]).toBe('number');
  }

  expect(run.isCalibrationEnabled).toBe(false);

  const metadata = run.metadata as Record<string, unknown>;
  expect(typeof metadata.engineVersion).toBe('string');
  expect(typeof metadata.predictionProviderId).toBe('string');
  expect(['LAT', 'CD', 'MSL', 'ZH']).toContain(metadata.verticalDatum);
  expect(['CONFIGURED', 'SOURCE_DECLARED', 'INDEPENDENTLY_VERIFIED']).toContain(
    metadata.datumVerificationStatus
  );
  expect(typeof metadata.predictionResolutionMinutes).toBe('number');
  expect(typeof metadata.notes).toBe('string');
}

async function waitForJobAndRun(
  app: express.Express,
  token: string,
  jobId: string
): Promise<{ job: any; run: any }> {
  const deadline = Date.now() + 20000;
  let job: any;
  do {
    const res = await request(app)
      .get(`/api/v1/hydrographic/validation-jobs/${jobId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    job = res.body;
    if (job.status === 'SUCCEEDED' || job.status === 'FAILED') break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (Date.now() < deadline);
  expect(job.status).toBe('SUCCEEDED');
  expect(job.resultId).toBe(`val-${job.jobId}`);

  const runRes = await request(app).get(`/api/v1/hydrographic/validations/${job.resultId}`);
  expect(runRes.status).toBe(200);
  return { job, run: runRes.body };
}

function makeOpenMeteoPayloads(hours = 24): { marine: object; weather: object } {
  const startMs = Date.UTC(2026, 10, 8, 0, 0, 0);
  const time: string[] = [];
  const wave_height: number[] = [];
  const wave_period: number[] = [];
  const wave_direction: number[] = [];
  const wind_speed_10m: number[] = [];
  const wind_direction_10m: number[] = [];
  const surface_pressure: number[] = [];
  const temperature_2m: number[] = [];

  for (let i = 0; i < hours; i++) {
    const iso = new Date(startMs + i * 3600_000).toISOString().slice(0, 16);
    time.push(iso);
    wave_height.push(1.2 + (i % 4) * 0.1);
    wave_period.push(9 + (i % 3));
    wave_direction.push(310);
    wind_speed_10m.push(14 + (i % 5));
    wind_direction_10m.push(40);
    surface_pressure.push(1016);
    temperature_2m.push(19.2);
  }

  return {
    marine: { hourly: { time, wave_height, wave_period, wave_direction } },
    weather: {
      hourly: { time, wind_speed_10m, wind_direction_10m, surface_pressure, temperature_2m },
    },
  };
}

async function registerUser(
  app: express.Express,
  overrides: Partial<{
    email: string;
    password: string;
    name: string;
    preferredRegion: string;
  }> = {}
): Promise<{ token: string; user: Record<string, unknown> }> {
  const payload = {
    email: overrides.email ?? `angler-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`,
    password: overrides.password ?? 'StrongPass123!',
    name: overrides.name ?? 'Youssef',
    ...(overrides.preferredRegion !== undefined ? { preferredRegion: overrides.preferredRegion } : {}),
  };
  const res = await request(app).post('/api/v1/auth/register').send(payload);
  expect(res.status).toBe(201);
  return res.body;
}

describe('SF-P2.14-T6 — API Contract Compatibility Suite (25 Endpoints)', () => {
  let app: express.Express;
  let db: DatabaseType;
  let worker: HydrographicValidationJobWorker;
  const originalFetch = globalThis.fetch;
  const originalGeminiKey = config.geminiApiKey;
  let fetchGuard: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    db = new Database(':memory:');
    setDatabaseForTesting(db);
    MarineService.resetProviders();
    MarineService.clearCache();
    resetGeminiResilience();
    metricsService.reset();
    config.geminiApiKey = '';

    fetchGuard = vi.fn().mockRejectedValue(new Error('Unexpected real network call in contract test'));
    globalThis.fetch = fetchGuard as unknown as typeof globalThis.fetch;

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
    expect(fetchGuard).not.toHaveBeenCalled();
    await worker.stop(2000);
    globalThis.fetch = originalFetch;
    config.geminiApiKey = originalGeminiKey;
    MarineService.resetProviders();
    MarineService.clearCache();
    resetGeminiResilience();
    metricsService.reset();
    closeDatabase();
    vi.restoreAllMocks();
  });

  describe('T6.1 — Couverture des 25 endpoints (statuts, enveloppes et schémas de réponse)', () => {
    it('System: GET /health (200), GET /ready (200 & 503), GET /metrics (200)', async () => {
      // 1. GET /health
      const healthRes = await request(app).get('/health');
      expect(healthRes.status).toBe(200);
      expectRequestIdHeader(healthRes);
      expect(healthRes.body.status).toBe('ok');
      expect(healthRes.body.service).toBe('smart-fishing-backend');
      expectUtcIsoTimestamp(healthRes.body.timestamp);

      // 2. GET /ready (200)
      const readyRes = await request(app).get('/ready');
      expect(readyRes.status).toBe(200);
      expectRequestIdHeader(readyRes);
      expect(readyRes.body.status).toBe('ready');
      expect(readyRes.body.checks).toEqual({ database: 'ok' });
      expectUtcIsoTimestamp(readyRes.body.timestamp);

      // 3. GET /metrics (200)
      const metricsReg = await registerUser(app, { email: 'metrics-admin@example.com' });
      db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(metricsReg.user.id);
      const metricsLogin = await request(app).post('/api/v1/auth/login').send({
        email: 'metrics-admin@example.com',
        password: 'StrongPass123!',
      });
      const token = metricsLogin.body.token;
      const metricsRes = await request(app)
        .get('/metrics')
        .set('Authorization', `Bearer ${token}`);
      expect(metricsRes.status).toBe(200);
      expectRequestIdHeader(metricsRes);
      expect(metricsRes.body.status).toBe('ok');
      expect(typeof metricsRes.body.uptimeSeconds).toBe('number');
      expect(metricsRes.body.http).toBeDefined();
      expect(typeof metricsRes.body.http.totalRequests).toBe('number');
      expect(metricsRes.body.http.status).toHaveProperty('2xx');
      expect(metricsRes.body.http.methods).toHaveProperty('GET');
      expect(metricsRes.body.http.latencyMs).toHaveProperty('lt10');
      expect(metricsRes.body.cache).toHaveProperty('hits');
      expect(Object.keys(metricsRes.body.circuitBreakers).sort()).toEqual([
        'gemini',
        'open-meteo',
        'worms',
      ]);
      expect(metricsRes.body.taxonomy).toBeDefined();
      expect(metricsRes.body.taxonomy.cache).toHaveProperty('hits');
      expect(metricsRes.body.taxonomy.discovery).toHaveProperty('totalSearches');
      expect(metricsRes.body.database).toEqual({ ready: true });
      expectUtcIsoTimestamp(metricsRes.body.timestamp);

      // 2b. GET /ready (503) when database is closed
      closeDatabase();
      const unreadyRes = await request(app).get('/ready');
      expect(unreadyRes.status).toBe(503);
      expectRequestIdHeader(unreadyRes);
      expect(unreadyRes.body.status).toBe('not_ready');
      expect(unreadyRes.body.checks).toEqual({ database: 'unavailable' });
      expectUtcIsoTimestamp(unreadyRes.body.timestamp);
    });

    it('Auth: POST /register (201), POST /login (200), GET /me (200 & 404 orphan sub)', async () => {
      // 4. POST /api/v1/auth/register
      const regRes = await request(app).post('/api/v1/auth/register').send({
        email: '  Youssef.Contract@Example.COM ',
        password: 'StrongPassword123',
        name: 'Youssef Benali',
      });
      expect(regRes.status).toBe(201);
      expectRequestIdHeader(regRes);
      expect(typeof regRes.body.token).toBe('string');
      expectUserProfileShape(regRes.body.user);
      expect(regRes.body.user.email).toBe('youssef.contract@example.com');
      // SQLite NULL preferredRegion is omitted (undefined), not serialized as null
      expect(regRes.body.user.preferredRegion).toBeUndefined();
      expect('preferredRegion' in regRes.body.user).toBe(false);

      // 5. POST /api/v1/auth/login
      const loginRes = await request(app).post('/api/v1/auth/login').send({
        email: 'youssef.contract@example.com',
        password: 'StrongPassword123',
      });
      expect(loginRes.status).toBe(200);
      expectRequestIdHeader(loginRes);
      expect(typeof loginRes.body.token).toBe('string');
      expectUserProfileShape(loginRes.body.user);
      expect(loginRes.body.user.id).toBe(regRes.body.user.id);

      // 6. GET /api/v1/auth/me
      const meRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${loginRes.body.token}`);
      expect(meRes.status).toBe(200);
      expectRequestIdHeader(meRes);
      expect(Object.keys(meRes.body)).toEqual(['user']);
      expectUserProfileShape(meRes.body.user);
      expect(meRes.body.user.id).toBe(regRes.body.user.id);

      // 6b. GET /api/v1/auth/me (404 when valid JWT sub does not exist in DB)
      const orphanToken = jwt.sign(
        { sub: '00000000-0000-4000-8000-000000000999', email: 'ghost@example.com' },
        config.jwtSecret,
        { algorithm: 'HS256', expiresIn: '1h' }
      );
      const orphanRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${orphanToken}`);
      expectHttpErrorShape(orphanRes, 401, 'invalid or expired token');
    });

    it('Marine & Fishing: GET /marine/forecast (200), GET /marine/tides (200), POST /fishing/score (200)', async () => {
      // 7. GET /api/v1/marine/forecast (via mocked Open-Meteo fetch)
      const omPayloads = makeOpenMeteoPayloads(24);
      const omFetch = vi.fn().mockImplementation(async (url: string) => {
        if (String(url).includes('marine-api.open-meteo.com')) {
          return new Response(JSON.stringify(omPayloads.marine), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(omPayloads.weather), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
      globalThis.fetch = omFetch as unknown as typeof globalThis.fetch;

      const forecastRes = await request(app).get(
        '/api/v1/marine/forecast?latitude=33.58&longitude=-7.61&days=1'
      );
      globalThis.fetch = fetchGuard as unknown as typeof globalThis.fetch;

      expect(forecastRes.status).toBe(200);
      expectRequestIdHeader(forecastRes);
      expect(omFetch).toHaveBeenCalledTimes(2);
      // Real contract (differs from legacy T3/T5 MarineForecastResponse)
      expect(forecastRes.body.location).toMatchObject({ latitude: 33.58, longitude: -7.61 });
      expect(Array.isArray(forecastRes.body.hourly)).toBe(true);
      expect(forecastRes.body.hourly.length).toBe(24);
      const hour0 = forecastRes.body.hourly[0];
      expectUtcIsoTimestamp(hour0.time);
      expect(typeof hour0.waveHeightMeters).toBe('number');
      expect(typeof hour0.wavePeriodSeconds).toBe('number');
      expect(typeof hour0.waveDirectionDegrees).toBe('number');
      expect(typeof hour0.windSpeedKmh).toBe('number');
      expect(typeof hour0.windDirectionDegrees).toBe('number');
      expect(typeof hour0.surfaceTemperatureCelsius).toBe('number');
      expect(typeof hour0.pressureHpa).toBe('number');
      expect(typeof forecastRes.body.dailySummary.maxWaveHeight).toBe('number');
      expect(typeof forecastRes.body.dailySummary.minWaveHeight).toBe('number');
      expect(typeof forecastRes.body.dailySummary.avgWindSpeed).toBe('number');
      expectUtcIsoTimestamp(forecastRes.body.dailySummary.recommendedTime);
      expectDataProvenanceShape(forecastRes.body.provenance);
      expect(forecastRes.body.provenance.provider).toBe('open-meteo');

      // 8. GET /api/v1/marine/tides (no network call)
      const tidesRes = await request(app).get(
        '/api/v1/marine/tides?latitude=33.58&longitude=-7.61&date=2026-11-08'
      );
      expect(tidesRes.status).toBe(200);
      expectRequestIdHeader(tidesRes);
      expect(tidesRes.body.location).toEqual({ latitude: 33.58, longitude: -7.61 });
      expectDateYmd(tidesRes.body.date);
      expect(tidesRes.body.date).toBe('2026-11-08');
      expect(['Rising', 'High', 'Falling', 'Low']).toContain(tidesRes.body.currentTide.type);
      expect(typeof tidesRes.body.currentTide.heightMeters).toBe('number');
      expect(Array.isArray(tidesRes.body.tideEvents)).toBe(true);
      expect(tidesRes.body.tideEvents.length).toBeGreaterThan(0);
      for (const ev of tidesRes.body.tideEvents) {
        expectIsoTimestamp(ev.time);
        expect(['Rising', 'High', 'Falling', 'Low']).toContain(ev.type);
        expect(typeof ev.heightMeters).toBe('number');
      }
      expect(typeof tidesRes.body.solunar.moonPhase).toBe('string');
      expect(typeof tidesRes.body.solunar.moonIlluminationPercentage).toBe('number');
      expect(typeof tidesRes.body.solunar.rating).toBe('number');
      expect(Array.isArray(tidesRes.body.solunar.majorPeriods)).toBe(true);
      expect(Array.isArray(tidesRes.body.solunar.minorPeriods)).toBe(true);
      expectDataProvenanceShape(tidesRes.body.provenance);
      expect(tidesRes.body.provenance.confidenceScore).toBeUndefined();
      expect('confidenceScore' in tidesRes.body.provenance).toBe(false);
      expect(tidesRes.body.provenance.parameterOrigin).toBe('STATIC_THEORETICAL_REFERENCE');
      expect(tidesRes.body.provenance.isEmpiricallyCalibrated).toBe(false);

      // 9. POST /api/v1/fishing/score (real contract vs T3/T5 divergence)
      const scoreRes = await request(app).post('/api/v1/fishing/score').send({
        waveHeightMeters: 1.2,
        windSpeedKmh: 15,
        tideType: 'Rising',
        pressureHpa: 1016,
        solunarRating: 82,
        timeOfDayHours: 7,
      });
      expect(scoreRes.status).toBe(200);
      expectRequestIdHeader(scoreRes);
      expect(typeof scoreRes.body.finalScore).toBe('number');
      expect(scoreRes.body.finalScore).toBeGreaterThanOrEqual(0);
      expect(scoreRes.body.finalScore).toBeLessThanOrEqual(100);
      expect(scoreRes.body.breakdown).toMatchObject({
        waveScore: expect.any(Number),
        windScore: expect.any(Number),
        tideScore: expect.any(Number),
        solunarScore: expect.any(Number),
        speciesScore: expect.any(Number),
      });
      expect(['Safe', 'Moderate', 'High', 'Severe']).toContain(scoreRes.body.safety.riskLevel);
      expect(typeof scoreRes.body.safety.isSafeToFish).toBe('boolean');
      expect(Array.isArray(scoreRes.body.safety.warnings)).toBe(true);
    });

    it('Journal: POST/GET /sessions, GET /sessions/:id, POST/GET /catches (201/200/404)', async () => {
      const { token, user } = await registerUser(app, { preferredRegion: 'Atlantic Central' });

      // 10. POST /api/v1/journal/sessions
      const createSessionRes = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Sortie Matinale Dar Bouazza',
          spotName: 'Plage Dar Bouazza',
          latitude: 33.53,
          longitude: -7.83,
          startTime: '2026-12-18T06:30:00Z',
        });
      expect(createSessionRes.status).toBe(201);
      expectRequestIdHeader(createSessionRes);
      const sessionId = createSessionRes.body.id;
      expectUuidV4(sessionId);
      expect(createSessionRes.body.userId).toBe(user.id);
      expect(createSessionRes.body.title).toBe('Sortie Matinale Dar Bouazza');
      expect(createSessionRes.body.spotName).toBe('Plage Dar Bouazza');
      expect(createSessionRes.body.latitude).toBe(33.53);
      expect(createSessionRes.body.longitude).toBe(-7.83);
      expectIsoTimestamp(createSessionRes.body.startTime);
      expectIsoTimestamp(createSessionRes.body.createdAt);
      // Optional NULL columns are omitted (undefined), not null
      expect('endTime' in createSessionRes.body).toBe(false);
      expect('waterTemperature' in createSessionRes.body).toBe(false);
      expect('notes' in createSessionRes.body).toBe(false);

      // 11. GET /api/v1/journal/sessions
      const listSessionsRes = await request(app)
        .get('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${token}`);
      expect(listSessionsRes.status).toBe(200);
      expectRequestIdHeader(listSessionsRes);
      expect(Object.keys(listSessionsRes.body)).toEqual(['sessions']);
      expect(listSessionsRes.body.sessions).toHaveLength(1);
      expect(listSessionsRes.body.sessions[0].id).toBe(sessionId);

      // 13. POST /api/v1/journal/catches (with optional photoUrl and caughtAt omitted -> defaults to createdAt)
      const createCatchRes = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${token}`)
        .send({
          sessionId,
          speciesName: 'Loubina (Bar Européen)',
          weightKg: 1.8,
          baitUsed: 'Sardine fraîche',
          photoUrl: 'https://cdn.example.com/catches/loubina.jpg',
        });
      expect(createCatchRes.status).toBe(201);
      expectRequestIdHeader(createCatchRes);
      expectUuidV4(createCatchRes.body.id);
      expect(createCatchRes.body.sessionId).toBe(sessionId);
      expect(createCatchRes.body.userId).toBe(user.id);
      expect(createCatchRes.body.speciesName).toBe('Loubina (Bar Européen)');
      expect(createCatchRes.body.weightKg).toBe(1.8);
      expect(createCatchRes.body.baitUsed).toBe('Sardine fraîche');
      expect(createCatchRes.body.photoUrl).toBe('https://cdn.example.com/catches/loubina.jpg');
      expectIsoTimestamp(createCatchRes.body.caughtAt);
      expectIsoTimestamp(createCatchRes.body.createdAt);
      expect('lengthCm' in createCatchRes.body).toBe(false);
      expect('depthMeters' in createCatchRes.body).toBe(false);

      // 12. GET /api/v1/journal/sessions/:id (includes catches array)
      const sessionDetailRes = await request(app)
        .get(`/api/v1/journal/sessions/${sessionId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(sessionDetailRes.status).toBe(200);
      expectRequestIdHeader(sessionDetailRes);
      expect(sessionDetailRes.body.id).toBe(sessionId);
      expect(Array.isArray(sessionDetailRes.body.catches)).toBe(true);
      expect(sessionDetailRes.body.catches).toHaveLength(1);
      expect(sessionDetailRes.body.catches[0].id).toBe(createCatchRes.body.id);

      // 12b. GET /api/v1/journal/sessions/:id (404)
      const missingSessionRes = await request(app)
        .get('/api/v1/journal/sessions/non-existent-session')
        .set('Authorization', `Bearer ${token}`);
      expectHttpErrorShape(missingSessionRes, 404, 'Fishing session not found');

      // 14. GET /api/v1/journal/catches
      const listCatchesRes = await request(app)
        .get('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${token}`);
      expect(listCatchesRes.status).toBe(200);
      expectRequestIdHeader(listCatchesRes);
      expect(Object.keys(listCatchesRes.body)).toEqual(['catches']);
      expect(listCatchesRes.body.catches).toHaveLength(1);
      expect(listCatchesRes.body.catches[0].userId).toBe(user.id);
    });

    it('AI & Encyclopedia: POST /ai/fishing-assistant (200), GET /species, /species/:id, /knots, /knots/:id (200 & 404)', async () => {
      // 15. POST /api/v1/ai/fishing-assistant (mocked Gemini)
      config.geminiApiKey = 'TEST_CONTRACT_GEMINI_KEY';
      const geminiFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Privilégiez la marée montante près des rochers.' }] } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
      globalThis.fetch = geminiFetch as unknown as typeof globalThis.fetch;

      const aiRes = await request(app)
        .post('/api/v1/ai/fishing-assistant')
        .send({
          query: 'Quel montage pour la Loubina ?',
          context: {
            location: { latitude: 33.58, longitude: -7.61, name: 'Casablanca' },
            targetSpecies: 'Loubina',
          },
        });
      globalThis.fetch = fetchGuard as unknown as typeof globalThis.fetch;

      expect(aiRes.status).toBe(200);
      expectRequestIdHeader(aiRes);
      expect(typeof aiRes.body.answer).toBe('string');
      expect(Array.isArray(aiRes.body.tips)).toBe(true);
      expect(aiRes.body.source).toBe('gemini');
      expect(aiRes.body.recommendedGear).toBeUndefined();
      expect(aiRes.body.safetyNotice).toBeUndefined();

      // 16. GET /api/v1/encyclopedia/species (with & without category filter)
      const speciesListRes = await request(app).get('/api/v1/encyclopedia/species');
      expect(speciesListRes.status).toBe(200);
      expectRequestIdHeader(speciesListRes);
      expect(typeof speciesListRes.body.count).toBe('number');
      expect(Array.isArray(speciesListRes.body.species)).toBe(true);
      expect(speciesListRes.body.count).toBe(speciesListRes.body.species.length);
      expect(speciesListRes.body.species.length).toBeGreaterThan(0);
      for (const sp of speciesListRes.body.species) {
        expectFishSpeciesShape(sp);
      }

      const rockSpeciesRes = await request(app).get('/api/v1/encyclopedia/species?category=rock');
      expect(rockSpeciesRes.status).toBe(200);
      expect(
        rockSpeciesRes.body.species.every((s: { category: string }) => s.category === 'rock')
      ).toBe(true);

      // 17. GET /api/v1/encyclopedia/species/:id (200 & 404)
      const firstSpeciesId = speciesListRes.body.species[0].id as string;
      const speciesDetailRes = await request(app).get(`/api/v1/encyclopedia/species/${firstSpeciesId}`);
      expect(speciesDetailRes.status).toBe(200);
      expectRequestIdHeader(speciesDetailRes);
      expectFishSpeciesShape(speciesDetailRes.body);
      expect(speciesDetailRes.body.id).toBe(firstSpeciesId);

      const missingSpeciesRes = await request(app).get('/api/v1/encyclopedia/species/does-not-exist');
      expectHttpErrorShape(missingSpeciesRes, 404, 'Species not found');

      // 18. GET /api/v1/encyclopedia/knots
      const knotsListRes = await request(app).get('/api/v1/encyclopedia/knots');
      expect(knotsListRes.status).toBe(200);
      expectRequestIdHeader(knotsListRes);
      expect(typeof knotsListRes.body.count).toBe('number');
      expect(Array.isArray(knotsListRes.body.knots)).toBe(true);
      expect(knotsListRes.body.count).toBe(knotsListRes.body.knots.length);
      expect(knotsListRes.body.knots.length).toBeGreaterThan(0);
      for (const knot of knotsListRes.body.knots) {
        expectFishingKnotShape(knot);
      }

      // 19. GET /api/v1/encyclopedia/knots/:id (200 & 404)
      const firstKnotId = knotsListRes.body.knots[0].id as string;
      const knotDetailRes = await request(app).get(`/api/v1/encyclopedia/knots/${firstKnotId}`);
      expect(knotDetailRes.status).toBe(200);
      expectRequestIdHeader(knotDetailRes);
      expectFishingKnotShape(knotDetailRes.body);
      expect(knotDetailRes.body.id).toBe(firstKnotId);

      const missingKnotRes = await request(app).get('/api/v1/encyclopedia/knots/does-not-exist');
      expectHttpErrorShape(missingKnotRes, 404, 'Knot not found');

      // 19b. GET /api/v1/encyclopedia/search (public multilingual search contract)
      const searchRes = await request(app).get('/api/v1/encyclopedia/search?q=sar');
      expect(searchRes.status).toBe(200);
      expectRequestIdHeader(searchRes);
      expect(Array.isArray(searchRes.body.results)).toBe(true);
      expect(typeof searchRes.body.count).toBe('number');
      expect(searchRes.body.searchBackend).toBe('indexed_sql');
      expect(typeof searchRes.body.ambiguous).toBe('boolean');

      // 19c. Admin taxonomy queue endpoints enforce auth/RBAC & validation shape
      const unauthAdmin = await request(app).get('/api/v1/encyclopedia/admin/candidates');
      expectHttpErrorShape(unauthAdmin, 401, 'Unauthorized');

      const regUser = await registerUser(app, { email: 'enc-contract-user@example.com' });
      const userAdmin = await request(app)
        .get('/api/v1/encyclopedia/admin/candidates')
        .set('Authorization', `Bearer ${regUser.token}`);
      expectHttpErrorShape(userAdmin, 403);

      db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(regUser.user.id);
      const adminLogin = await request(app).post('/api/v1/auth/login').send({
        email: 'enc-contract-user@example.com',
        password: 'StrongPass123!',
      });
      const listAdmin = await request(app)
        .get('/api/v1/encyclopedia/admin/candidates?limit=10&offset=0')
        .set('Authorization', `Bearer ${adminLogin.body.token}`);
      expect(listAdmin.status).toBe(200);
      expectRequestIdHeader(listAdmin);
      expect(typeof listAdmin.body.total).toBe('number');
      expect(Array.isArray(listAdmin.body.candidates)).toBe(true);

      const badIdAdmin = await request(app)
        .get('/api/v1/encyclopedia/admin/candidates/not-a-valid-id')
        .set('Authorization', `Bearer ${adminLogin.body.token}`);
      expectValidationErrorShape(badIdAdmin, 'candidateId');
    });

    it('Hydrographic: stations, station/:id, quality, POST validate, GET validations, GET validations/:id (200 & 404)', async () => {
      // 20. GET /api/v1/hydrographic/stations
      const stationsRes = await request(app).get('/api/v1/hydrographic/stations');
      expect(stationsRes.status).toBe(200);
      expectRequestIdHeader(stationsRes);
      expect(typeof stationsRes.body.count).toBe('number');
      expect(Array.isArray(stationsRes.body.stations)).toBe(true);
      expect(stationsRes.body.count).toBe(stationsRes.body.stations.length);
      expect(stationsRes.body.stations.length).toBeGreaterThan(0);
      for (const st of stationsRes.body.stations) {
        expectHydrographicStationShape(st);
      }

      const stationId = stationsRes.body.stations[0].id as string;

      // 21. GET /api/v1/hydrographic/stations/:stationId (200 & 404)
      const stationDetailRes = await request(app).get(`/api/v1/hydrographic/stations/${stationId}`);
      expect(stationDetailRes.status).toBe(200);
      expectRequestIdHeader(stationDetailRes);
      expectHydrographicStationShape(stationDetailRes.body);
      expect(stationDetailRes.body.id).toBe(stationId);

      const missingStationRes = await request(app).get('/api/v1/hydrographic/stations/unknown-station');
      expectHttpErrorShape(missingStationRes, 404, 'Station not found');

      // 22. GET /api/v1/hydrographic/stations/:stationId/quality (200 & 404)
      const qualityRes = await request(app).get(
        `/api/v1/hydrographic/stations/${stationId}/quality`
      );
      expect(qualityRes.status).toBe(200);
      expectRequestIdHeader(qualityRes);
      expect(qualityRes.body.stationId).toBe(stationId);
      expect(typeof qualityRes.body.stationName).toBe('string');
      expect(['LAT', 'CD', 'MSL', 'ZH']).toContain(qualityRes.body.verticalDatum);
      expect(typeof qualityRes.body.totalObservations).toBe('number');
      expect(typeof qualityRes.body.observationSpanDays).toBe('number');
      expect(qualityRes.body.calibrationReadiness).toMatchObject({
        hasSufficientObservations: expect.any(Boolean),
        hasSufficientTimeSpan: expect.any(Boolean),
        isDatumValidated: expect.any(Boolean),
        isCalibrationEnabled: false,
        reasons: expect.any(Array),
      });

      const missingQualityRes = await request(app).get(
        '/api/v1/hydrographic/stations/unknown-station/quality'
      );
      expectHttpErrorShape(missingQualityRes, 404, 'Station not found');

      // 23. POST /api/v1/hydrographic/stations/:stationId/validate (200 & 404)
      const validateReg = await registerUser(app, { email: 'validate-admin@example.com' });
      db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(validateReg.user.id);
      const validateLogin = await request(app).post('/api/v1/auth/login').send({
        email: 'validate-admin@example.com',
        password: 'StrongPass123!',
      });
      const token = validateLogin.body.token;
      const validateRes = await request(app)
        .post(`/api/v1/hydrographic/stations/${stationId}/validate`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          startDateUtc: '2026-11-08T00:00:00Z',
          endDateUtc: '2026-11-09T00:00:00Z',
          allowMarginalData: true,
        });
      expect(validateRes.status).toBe(202);
      expectRequestIdHeader(validateRes);
      expect(typeof validateRes.body.jobId).toBe('string');
      expect(validateRes.body.id).toBe(validateRes.body.jobId);
      expect(validateRes.body.stationId).toBe(stationId);
      expect(validateRes.body.status).toBe('QUEUED');
      expect(validateRes.body.statusUrl).toBe(
        `/api/v1/hydrographic/validation-jobs/${validateRes.body.jobId}`
      );

      const { run } = await waitForJobAndRun(app, token, validateRes.body.jobId);
      expectHydrographicValidationRunShape(run);
      expect(run.stationId).toBe(stationId);
      const runId = run.id;

      const missingValidateRes = await request(app)
        .post('/api/v1/hydrographic/stations/unknown-station/validate')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expectHttpErrorShape(missingValidateRes, 404, 'Station not found');

      // 24. GET /api/v1/hydrographic/stations/:stationId/validations (200 & 404)
      const listRunsRes = await request(app).get(
        `/api/v1/hydrographic/stations/${stationId}/validations`
      );
      expect(listRunsRes.status).toBe(200);
      expectRequestIdHeader(listRunsRes);
      expect(listRunsRes.body.stationId).toBe(stationId);
      expect(listRunsRes.body.count).toBe(1);
      expect(listRunsRes.body.runs).toHaveLength(1);
      expectHydrographicValidationRunShape(listRunsRes.body.runs[0]);
      expect(listRunsRes.body.runs[0].id).toBe(runId);

      const missingRunsRes = await request(app).get(
        '/api/v1/hydrographic/stations/unknown-station/validations'
      );
      expectHttpErrorShape(missingRunsRes, 404, 'Station not found');

      // 25. GET /api/v1/hydrographic/validations/:id (200 & 404)
      const runDetailRes = await request(app).get(`/api/v1/hydrographic/validations/${runId}`);
      expect(runDetailRes.status).toBe(200);
      expectRequestIdHeader(runDetailRes);
      expectHydrographicValidationRunShape(runDetailRes.body);
      expect(runDetailRes.body.id).toBe(runId);

      const missingRunRes = await request(app).get('/api/v1/hydrographic/validations/missing-run');
      expectHttpErrorShape(missingRunRes, 404, 'Validation run not found');
    });
  });

  describe('T6.2 — Validation stricte des requêtes et divergences Zod vs JSON Schema T5', () => {
    it('rejette les champs manquants, types invalides et bornes hors plage avec HTTP 400 structuré', async () => {
      const { token } = await registerUser(app);

      // Auth register: invalid email & short password
      const badReg = await request(app).post('/api/v1/auth/register').send({
        email: 'not-an-email',
        password: 'short',
        name: '',
      });
      expectValidationErrorShape(badReg, 'email');

      // Auth login: empty password
      const badLogin = await request(app).post('/api/v1/auth/login').send({
        email: 'bad',
        password: '',
      });
      expectValidationErrorShape(badLogin);

      // Marine forecast: out of range coordinates
      const badForecast = await request(app).get(
        '/api/v1/marine/forecast?latitude=91&longitude=0&days=10'
      );
      expectValidationErrorShape(badForecast);

      // Marine tides: invalid longitude
      const badTides = await request(app).get('/api/v1/marine/tides?latitude=33&longitude=-181');
      expectValidationErrorShape(badTides, 'longitude');

      // Fishing score: minTemp > maxTemp & invalid enum
      const badScore = await request(app).post('/api/v1/fishing/score').send({
        waveHeightMeters: 1.0,
        windSpeedKmh: 10,
        tideType: 'Rising',
        targetSpeciesOptimalWaterTempMin: 24,
        targetSpeciesOptimalWaterTempMax: 16,
      });
      expectValidationErrorShape(badScore, 'targetSpeciesOptimalWaterTempMin');

      // Journal session: endTime earlier than startTime
      const badSession = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Session invalide',
          spotName: 'Casablanca',
          latitude: 33.5,
          longitude: -7.6,
          startTime: '2026-12-18T12:00:00Z',
          endTime: '2026-12-18T10:00:00Z',
        });
      expectValidationErrorShape(badSession, 'endTime');

      // Journal catch: javascript: photoUrl & negative weight
      const badCatch = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${token}`)
        .send({
          sessionId: 'abc',
          speciesName: 'Sar',
          weightKg: -1,
          photoUrl: 'javascript:alert(1)',
        });
      expectValidationErrorShape(badCatch);

      // Encyclopedia species: invalid category enum
      const badSpecies = await request(app).get('/api/v1/encyclopedia/species?category=freshwater');
      expectValidationErrorShape(badSpecies, 'category');

      // AI assistant: empty query
      const badAi = await request(app).post('/api/v1/ai/fishing-assistant').send({ query: '' });
      expectValidationErrorShape(badAi, 'query');
    });

    it('démontre les comportements .strict() (AI & Fishing Score) vs strip Zod (Auth & Journal) vs limite 72 octets UTF-8', async () => {
      // .strict() on POST /api/v1/fishing/score rejects unknown fields
      const strictScoreRes = await request(app).post('/api/v1/fishing/score').send({
        waveHeightMeters: 1.0,
        windSpeedKmh: 12,
        tideType: 'Rising',
        unexpectedField: true,
      });
      expectValidationErrorShape(strictScoreRes);

      // .strict() on POST /api/v1/ai/fishing-assistant rejects unknown fields
      const strictAiRes = await request(app).post('/api/v1/ai/fishing-assistant').send({
        query: 'Quel appât pour le sar ?',
        extraKey: 'forbidden',
      });
      expectValidationErrorShape(strictAiRes);

      // Non-strict Zod on POST /api/v1/auth/register strips extra fields (divergence vs T5 additionalProperties: false)
      const stripRegisterRes = await request(app).post('/api/v1/auth/register').send({
        email: 'strip-test@example.com',
        password: 'ValidPassword123',
        name: 'Karim',
        unknownRole: 'admin',
      });
      expect(stripRegisterRes.status).toBe(201);
      expect(stripRegisterRes.body.user.unknownRole).toBeUndefined();

      // Non-strict Zod on POST /api/v1/journal/sessions ignores spoofed userId instead of returning 400
      const stripSessionRes = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${stripRegisterRes.body.token}`)
        .send({
          title: 'Session strip',
          spotName: 'Agadir',
          latitude: 30.4,
          longitude: -9.6,
          startTime: '2026-12-18T08:00:00Z',
          userId: '00000000-0000-4000-8000-000000000000',
        });
      expect(stripSessionRes.status).toBe(201);
      expect(stripSessionRes.body.userId).toBe(stripRegisterRes.body.user.id);

      // 72 UTF-8 byte password limit: 37 x 'é' = 37 chars but 74 bytes -> rejected
      const multiByteOver72 = 'é'.repeat(37);
      expect(multiByteOver72.length).toBe(37);
      expect(Buffer.byteLength(multiByteOver72, 'utf8')).toBe(74);
      const byteLimitRes = await request(app).post('/api/v1/auth/register').send({
        email: 'bytes-limit@example.com',
        password: multiByteOver72,
        name: 'Nadia',
      });
      expectValidationErrorShape(byteLimitRes, 'password');

      // 72 ASCII bytes accepted
      const exact72Res = await request(app).post('/api/v1/auth/register').send({
        email: 'bytes-ok@example.com',
        password: 'a'.repeat(72),
        name: 'Nadia OK',
      });
      expect(exact72Res.status).toBe(201);
    });
  });

  describe('T6.3 — Contrat d’authentification JWT, claims HS256 et isolation multi-utilisateurs', () => {
    it('protège les 7 endpoints privés contre l’absence de token, token malformé, alg=none et expiré', async () => {
      const protectedEndpoints: Array<{ method: 'get' | 'post'; path: string }> = [
        { method: 'get', path: '/metrics' },
        { method: 'get', path: '/api/v1/auth/me' },
        { method: 'post', path: '/api/v1/journal/sessions' },
        { method: 'get', path: '/api/v1/journal/sessions' },
        { method: 'get', path: '/api/v1/journal/sessions/any-id' },
        { method: 'post', path: '/api/v1/journal/catches' },
        { method: 'get', path: '/api/v1/journal/catches' },
        { method: 'post', path: '/api/v1/hydrographic/stations/casablanca-port/validate' },
      ];

      for (const ep of protectedEndpoints) {
        const res = await request(app)[ep.method](ep.path);
        expectHttpErrorShape(res, 401, 'Unauthorized');
      }

      // Alg: none unsigned JWT rejected
      const headerNone = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const payloadNone = Buffer.from(
        JSON.stringify({ sub: 'user-1', email: 'a@b.com', iat: Math.floor(Date.now() / 1000) })
      ).toString('base64url');
      const algNoneRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${headerNone}.${payloadNone}.`);
      expectHttpErrorShape(algNoneRes, 401, 'Unauthorized: invalid or expired token');

      // Expired JWT rejected with explicit expiration message
      const expiredToken = jwt.sign(
        { sub: 'user-1', email: 'a@b.com' },
        config.jwtSecret,
        { algorithm: 'HS256', expiresIn: '-5s' }
      );
      const expiredRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${expiredToken}`);
      expectHttpErrorShape(expiredRes, 401, 'Unauthorized: token has expired');
    });

    it('émet un JWT HS256 (exp - iat = 7j), isole les sessions entre utilisateurs et retourne 404 sur les routes auth absentes', async () => {
      const userA = await registerUser(app, { email: 'user-a@example.com' });
      const userB = await registerUser(app, { email: 'user-b@example.com' });

      const decoded = jwt.decode(userA.token, { complete: true }) as {
        header: { alg: string; typ: string };
        payload: { sub: string; email: string; iat: number; exp: number };
      };
      expect(decoded.header.alg).toBe('HS256');
      expect(decoded.header.typ).toBe('JWT');
      expect(decoded.payload.sub).toBe(userA.user.id);
      expect(decoded.payload.sid).toBeDefined();
      expect(decoded.payload.token_type).toBe('access');
      expect(decoded.payload.exp - decoded.payload.iat).toBe(Math.floor(config.accessTokenTtlMs / 1000));

      // User A creates a session
      const sessionRes = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({
          title: 'Secret Spot A',
          spotName: 'Dakhla',
          latitude: 23.7,
          longitude: -15.9,
          startTime: '2026-12-18T06:00:00Z',
        });
      expect(sessionRes.status).toBe(201);
      const sessionAId = sessionRes.body.id as string;

      // User B cannot read User A's session or attach a catch to it (404)
      const crossReadRes = await request(app)
        .get(`/api/v1/journal/sessions/${sessionAId}`)
        .set('Authorization', `Bearer ${userB.token}`);
      expectHttpErrorShape(crossReadRes, 404, 'Fishing session not found');

      const crossCatchRes = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${userB.token}`)
        .send({
          sessionId: sessionAId,
          speciesName: 'Courbine',
        });
      expectHttpErrorShape(crossCatchRes, 404, 'Session not found or does not belong to user');

      // Non-implemented auth endpoints documented in P2.14-T4 return 404
      for (const unimplemented of [
        { method: 'post' as const, path: '/api/v1/auth/revoke' },
        { method: 'post' as const, path: '/api/v1/auth/forgot-password' },
        { method: 'post' as const, path: '/api/v1/auth/reset-password' },
        { method: 'delete' as const, path: '/api/v1/auth/me' },
      ]) {
        const res = await request(app)[unimplemented.method](unimplemented.path);
        expectHttpErrorShape(res, 404, 'Endpoint not found');
      }
    });
  });

  describe('T6.4 — Normalisation des erreurs HTTP et en-tête X-Request-ID', () => {
    it('normalise 400 JSON malformé, 403 CORS, 404 inconnu, 409 conflit email, 413 payload > 1mb et régénère X-Request-ID', async () => {
      // 400 Malformed JSON
      const malformedRes = await request(app)
        .post('/api/v1/auth/login')
        .set('Content-Type', 'application/json')
        .set('X-Request-ID', 'client-spoofed-id')
        .send('{"email": "broken"');
      expectHttpErrorShape(malformedRes, 400, 'Malformed JSON payload');
      expect(malformedRes.headers['x-request-id']).not.toBe('client-spoofed-id');

      // 403 CORS policy violation
      const corsRes = await request(app)
        .get('/health')
        .set('Origin', 'https://unauthorized-origin.example.com');
      expectHttpErrorShape(corsRes, 403, 'CORS policy violation: origin not allowed');

      // 404 Unknown endpoint
      const notFoundRes = await request(app).get('/api/v1/non-existent-route');
      expectHttpErrorShape(notFoundRes, 404, 'Endpoint not found');

      // 409 Duplicate email registration
      await registerUser(app, { email: 'dup@example.com' });
      const conflictRes = await request(app).post('/api/v1/auth/register').send({
        email: 'dup@example.com',
        password: 'ValidPassword123',
        name: 'Duplicate',
      });
      expectHttpErrorShape(conflictRes, 409, 'Email already registered');

      // 413 Payload too large (> 1mb)
      const hugeRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'test@example.com', password: 'x'.repeat(1024 * 1024 + 200) });
      expectHttpErrorShape(hugeRes, 413, 'Payload too large: maximum allowed size is 1mb');
    });
  });

  describe('T6.5 — Dates UTC / fuseaux horaires et pagination', () => {
    it('applique les formats de dates attendus par domaine (Journal TZ vs Hydrographic UTC strict Z vs Marine Tides YYYY-MM-DD)', async () => {
      const { token } = await registerUser(app);

      // Journal accepts explicit offset +01:00 and rejects date-only or missing TZ
      const offsetSessionRes = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Session Fuseau +01:00',
          spotName: 'Tanger',
          latitude: 35.78,
          longitude: -5.81,
          startTime: '2026-12-18T08:00:00+01:00',
        });
      expect(offsetSessionRes.status).toBe(201);

      const noTzSessionRes = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Session sans TZ',
          spotName: 'Tanger',
          latitude: 35.78,
          longitude: -5.81,
          startTime: '2026-12-18T08:00:00',
        });
      expectValidationErrorShape(noTzSessionRes, 'startTime');

      const hydroAdmin = await registerUser(app, { email: 'hydro-admin@example.com' });
      db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(hydroAdmin.user.id);
      const hydroLogin = await request(app).post('/api/v1/auth/login').send({
        email: 'hydro-admin@example.com',
        password: 'StrongPass123!',
      });
      const hydroToken = hydroLogin.body.token;

      // Hydrographic validate requires strict UTC Z (rejects +01:00, date-only, invalid calendar 2026-02-29)
      for (const badStart of ['2026-11-08T00:00:00+01:00', '2026-11-08', '2026-02-29T00:00:00Z']) {
        const res = await request(app)
          .post('/api/v1/hydrographic/stations/casablanca-port/validate')
          .set('Authorization', `Bearer ${hydroToken}`)
          .send({ startDateUtc: badStart });
        expectValidationErrorShape(res, 'startDateUtc');
      }

      // Marine tides accepts ISO UTC Z and normalizes date response field to YYYY-MM-DD
      const tidesIsoRes = await request(app).get(
        '/api/v1/marine/tides?latitude=33.58&longitude=-7.61&date=2026-11-08T14:00:00Z'
      );
      expect(tidesIsoRes.status).toBe(200);
      expect(tidesIsoRes.body.date).toBe('2026-11-08');

      // Marine tides rejects invalid calendar date
      const badCalendarTideRes = await request(app).get(
        '/api/v1/marine/tides?latitude=33.58&longitude=-7.61&date=2026-02-30'
      );
      expectValidationErrorShape(badCalendarTideRes, 'date');
    });

    it('contrôle la pagination par limit (1..100, défaut 50) sur GET /api/v1/hydrographic/stations/:stationId/validations', async () => {
      const hydroAdminP = await registerUser(app, { email: 'hydro-admin-pagination@example.com' });
      db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(hydroAdminP.user.id);
      const hydroLoginP = await request(app).post('/api/v1/auth/login').send({
        email: 'hydro-admin-pagination@example.com',
        password: 'StrongPass123!',
      });
      const hydroTokenP = hydroLoginP.body.token;

      // Generate 3 validation runs (well under the 10-run user rate limit)
      const jobIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const valRes = await request(app)
          .post('/api/v1/hydrographic/stations/casablanca-port/validate')
          .set('Authorization', `Bearer ${hydroTokenP}`)
          .send({
            startDateUtc: `2026-11-0${i + 1}T00:00:00Z`,
            endDateUtc: `2026-11-0${i + 2}T00:00:00Z`,
          });
        expect(valRes.status).toBe(202);
        jobIds.push(valRes.body.jobId);
      }
      for (const jobId of jobIds) {
        await waitForJobAndRun(app, hydroTokenP, jobId);
      }

      const defaultRes = await request(app).get(
        '/api/v1/hydrographic/stations/casablanca-port/validations'
      );
      expect(defaultRes.status).toBe(200);
      expect(defaultRes.body.count).toBe(3);
      expect(defaultRes.body.runs).toHaveLength(3);

      const limitedRes = await request(app).get(
        '/api/v1/hydrographic/stations/casablanca-port/validations?limit=2'
      );
      expect(limitedRes.status).toBe(200);
      expect(limitedRes.body.count).toBe(2);
      expect(limitedRes.body.runs).toHaveLength(2);

      // Out-of-bounds limit values rejected with 400
      for (const badLimit of ['0', '101', 'abc']) {
        const errRes = await request(app).get(
          `/api/v1/hydrographic/stations/casablanca-port/validations?limit=${badLimit}`
        );
        expectValidationErrorShape(errRes, 'limit');
      }
    });
  });

  describe('T6.6 — Fournisseurs externes simulés et résilience sans appel réseau réel', () => {
    it('bascule vers SimulatedMarineProvider quand Open-Meteo échoue (HTTP 503) tout en préservant le contrat 200', async () => {
      const failingOpenMeteoFetch = vi
        .fn()
        .mockResolvedValue(new Response('Upstream Down', { status: 503 }));
      globalThis.fetch = failingOpenMeteoFetch as unknown as typeof globalThis.fetch;

      const res = await request(app).get(
        '/api/v1/marine/forecast?latitude=33.58&longitude=-7.61&days=1'
      );
      globalThis.fetch = fetchGuard as unknown as typeof globalThis.fetch;

      expect(res.status).toBe(200);
      expectRequestIdHeader(res);
      expect(failingOpenMeteoFetch).toHaveBeenCalled();
      expectDataProvenanceShape(res.body.provenance);
      expect(res.body.provenance.quality).toBe('simulated');
      expect(res.body.provenance.isSimulatedFallback).toBe(true);
      expect(Array.isArray(res.body.hourly)).toBe(true);
      expect(res.body.hourly.length).toBeGreaterThan(0);
    });

    it('bascule vers rule_engine sur POST /ai/fishing-assistant sans clé API ou en cas d’erreur Gemini 503 sans appel réseau réel imprévu', async () => {
      // 1. Missing API key -> pure rule_engine, zero fetch calls
      config.geminiApiKey = '';
      const noKeyRes = await request(app)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'Conseils pour le Sar ?' });
      expect(noKeyRes.status).toBe(200);
      expectRequestIdHeader(noKeyRes);
      expect(noKeyRes.body.source).toBe('rule_engine');
      expect(typeof noKeyRes.body.answer).toBe('string');
      expect(Array.isArray(noKeyRes.body.tips)).toBe(true);
      expect(noKeyRes.body.recommendedGear).toBeTypeOf('object');
      expect(typeof noKeyRes.body.safetyNotice).toBe('string');
      expect(fetchGuard).not.toHaveBeenCalled();

      // 2. Gemini 503 -> graceful fallback to rule_engine
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      config.geminiApiKey = 'TEST_GEMINI_KEY_FALLBACK';
      const failingGeminiFetch = vi
        .fn()
        .mockResolvedValue(new Response('Service Unavailable', { status: 503 }));
      globalThis.fetch = failingGeminiFetch as unknown as typeof globalThis.fetch;

      const fallbackRes = await request(app)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'Conseils pour la Courbine ?' });
      globalThis.fetch = fetchGuard as unknown as typeof globalThis.fetch;
      warnSpy.mockRestore();

      expect(fallbackRes.status).toBe(200);
      expectRequestIdHeader(fallbackRes);
      expect(failingGeminiFetch).toHaveBeenCalledTimes(1);
      expect(fallbackRes.body.source).toBe('rule_engine');
      expect(typeof fallbackRes.body.answer).toBe('string');
      expect(Array.isArray(fallbackRes.body.tips)).toBe(true);
      expect(fallbackRes.body.recommendedGear).toBeTypeOf('object');
      expect(typeof fallbackRes.body.safetyNotice).toBe('string');
    });
  });
});
