import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createApp } from '../src/app';
import { setDatabaseForTesting, closeDatabase } from '../src/data/database';
import { HydrographicRepository } from '../src/data/hydrographicRepository';
import { HydrographicService } from '../src/services/hydrographicService';
import { MarineService } from '../src/services/marineService';
import { SmartFishingScoreEngine } from '../src/domain/scoringEngine';
import {
  DEFAULT_MARINE_UNITS,
  IMarineForecastProvider,
  ITidePredictionProvider,
} from '../src/domain/marineModels';
import {
  AI_ASSISTANT_RATE_LIMIT_MAX,
  FISHING_SCORE_RATE_LIMIT_MAX,
  FISHING_SCORE_RATE_LIMIT_WINDOW_MS,
  FISHING_SCORE_UNKNOWN_IP_KEY,
  HYDROGRAPHIC_READ_RATE_LIMIT_MAX,
  HYDROGRAPHIC_READ_RATE_LIMIT_WINDOW_MS,
  HYDROGRAPHIC_READ_UNKNOWN_IP_KEY,
  MARINE_FORECAST_RATE_LIMIT_MAX,
  MARINE_FORECAST_RATE_LIMIT_WINDOW_MS,
  MARINE_FORECAST_UNKNOWN_IP_KEY,
  MARINE_TIDES_RATE_LIMIT_MAX,
  MARINE_TIDES_RATE_LIMIT_WINDOW_MS,
  MARINE_TIDES_UNKNOWN_IP_KEY,
  aiAssistantRateLimiter,
  createFishingScoreRateLimiter,
  createHydrographicReadRateLimiter,
  createMarineForecastRateLimiter,
  createMarineTidesRateLimiter,
  fishingScoreRateLimiter,
  hydrographicReadRateLimiter,
  marineForecastRateLimiter,
  marineTidesRateLimiter,
} from '../src/middlewares/rateLimiter';
import { createMarineRouter } from '../src/routes/marineRoutes';
import { createFishingRouter } from '../src/routes/fishingRoutes';
import { createHydrographicRouter } from '../src/routes/hydrographicRoutes';
import { errorHandler } from '../src/middlewares/errorHandler';

const mockForecastProvider: IMarineForecastProvider = {
  providerId: 'mock-offline-forecast',
  isAvailable: async () => true,
  getForecast: async (params) => ({
    location: { latitude: params.latitude, longitude: params.longitude, name: 'Mock Spot' },
    hourly: [
      {
        time: '2026-12-21T12:00:00Z',
        waveHeightMeters: 1.2,
        wavePeriodSeconds: 9,
        waveDirectionDegrees: 300,
        windSpeedKmh: 14,
        windDirectionDegrees: 35,
        surfaceTemperatureCelsius: 18,
        pressureHpa: 1016,
      },
    ],
    dailySummary: {
      maxWaveHeight: 1.2,
      minWaveHeight: 1.2,
      avgWindSpeed: 14,
      recommendedTime: '2026-12-21T12:00:00Z',
    },
    provenance: {
      provider: 'mock-offline-forecast',
      retrievedAt: '2026-12-21T12:00:00Z',
      quality: 'numerical_forecast',
      status: 'forecast',
      coordinates: { latitude: params.latitude, longitude: params.longitude },
      units: { ...DEFAULT_MARINE_UNITS },
      isSimulatedFallback: false,
      confidenceScore: 0.9,
    },
  }),
};

const mockTideProvider: ITidePredictionProvider = {
  providerId: 'mock-offline-tides',
  isAvailable: async () => true,
  getTidePrediction: async (params) => ({
    location: { latitude: params.latitude, longitude: params.longitude },
    currentTide: { heightMeters: 1.8, type: 'Rising' },
    tideEvents: [
      { time: '2026-12-21T06:00:00Z', heightMeters: 0.6, type: 'Low' },
      { time: '2026-12-21T12:00:00Z', heightMeters: 2.5, type: 'High' },
    ],
    solunar: {
      moonPhase: 'First Quarter',
      illumination: 50,
      rating: 75,
      majorPeriods: ['06:00-08:00'],
      minorPeriods: ['18:00-19:00'],
    },
    provenance: {
      provider: 'mock-offline-tides',
      retrievedAt: '2026-12-21T12:00:00Z',
      quality: 'numerical_forecast',
      status: 'prediction',
      coordinates: { latitude: params.latitude, longitude: params.longitude },
      units: { waterLevel: 'm', rawUnit: 'm' },
      isSimulatedFallback: false,
    },
  }),
};

function assertValidRetryAfter(headerValue: string | undefined, windowMs: number): void {
  expect(headerValue).toBeDefined();
  const seconds = Number(headerValue);
  expect(Number.isInteger(seconds)).toBe(true);
  expect(seconds).toBeGreaterThanOrEqual(1);
  expect(seconds).toBeLessThanOrEqual(Math.ceil(windowMs / 1000));
}

const VALID_SCORE_PAYLOAD = {
  waveHeightMeters: 1.2,
  windSpeedKmh: 14,
  pressureHpa: 1016,
  tideType: 'Rising',
  solunarRating: 80,
  timeOfDayHours: 7,
};

async function resetSingletonLimiters(): Promise<void> {
  const keys = [ipKeyGenerator('127.0.0.1'), ipKeyGenerator('::1')];
  const limiters = [
    marineForecastRateLimiter,
    marineTidesRateLimiter,
    fishingScoreRateLimiter,
    hydrographicReadRateLimiter,
    aiAssistantRateLimiter,
  ];
  for (const limiter of limiters) {
    for (const key of keys) {
      await Promise.resolve(limiter.resetKey(key));
    }
  }
}

describe('Public API Rate Limiting & Abuse Protection (P2.13-T4)', () => {
  beforeEach(async () => {
    await resetSingletonLimiters();
    MarineService.clearCache();
    MarineService.setProviders({
      forecastProvider: mockForecastProvider,
      tideProvider: mockTideProvider,
    });
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    setDatabaseForTesting(db);
    new HydrographicRepository(db);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    MarineService.resetProviders();
    MarineService.clearCache();
    closeDatabase();
    await resetSingletonLimiters();
  });

  describe('Production createApp() thresholds, 429 contract, and Retry-After', () => {
    it('enforces marineForecastRateLimiter (30 req / 1 min) with standard headers, 429 JSON, and Retry-After', async () => {
      expect(MARINE_FORECAST_RATE_LIMIT_WINDOW_MS).toBe(60 * 1000);
      expect(MARINE_FORECAST_RATE_LIMIT_MAX).toBe(30);

      const app = createApp();
      const forecastSpy = vi.spyOn(MarineService, 'getForecast');

      for (let i = 0; i < MARINE_FORECAST_RATE_LIMIT_MAX; i++) {
        const res = await request(app).get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61&days=2');
        expect(res.status).toBe(200);
        expect(res.headers['ratelimit-limit']).toBe(String(MARINE_FORECAST_RATE_LIMIT_MAX));
        expect(res.headers['ratelimit-remaining']).toBe(String(MARINE_FORECAST_RATE_LIMIT_MAX - 1 - i));
      }

      forecastSpy.mockClear();
      const blocked = await request(app).get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61&days=2');
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({
        error: 'Too many marine forecast requests from this IP, please try again shortly',
      });
      assertValidRetryAfter(blocked.headers['retry-after'], MARINE_FORECAST_RATE_LIMIT_WINDOW_MS);
      expect(forecastSpy).not.toHaveBeenCalled();

      // Independent limiters remain unaffected
      const tidesRes = await request(app).get('/api/v1/marine/tides?latitude=33.58&longitude=-7.61');
      expect(tidesRes.status).toBe(200);
      expect(tidesRes.headers['ratelimit-limit']).toBe(String(MARINE_TIDES_RATE_LIMIT_MAX));
    });

    it('enforces marineTidesRateLimiter (60 req / 1 min) and keeps forecast limiter independent', async () => {
      expect(MARINE_TIDES_RATE_LIMIT_WINDOW_MS).toBe(60 * 1000);
      expect(MARINE_TIDES_RATE_LIMIT_MAX).toBe(60);

      const app = createApp();
      const tidesSpy = vi.spyOn(MarineService, 'getTides');

      for (let i = 0; i < MARINE_TIDES_RATE_LIMIT_MAX; i++) {
        const res = await request(app).get('/api/v1/marine/tides?latitude=33.58&longitude=-7.61');
        expect(res.status).toBe(200);
        expect(res.headers['ratelimit-limit']).toBe(String(MARINE_TIDES_RATE_LIMIT_MAX));
      }

      tidesSpy.mockClear();
      const blocked = await request(app).get('/api/v1/marine/tides?latitude=33.58&longitude=-7.61');
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({
        error: 'Too many tide prediction requests from this IP, please try again shortly',
      });
      assertValidRetryAfter(blocked.headers['retry-after'], MARINE_TIDES_RATE_LIMIT_WINDOW_MS);
      expect(tidesSpy).not.toHaveBeenCalled();

      // Forecast limiter still has full quota
      const forecastRes = await request(app).get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61');
      expect(forecastRes.status).toBe(200);
      expect(forecastRes.headers['ratelimit-remaining']).toBe(String(MARINE_FORECAST_RATE_LIMIT_MAX - 1));
    });

    it('enforces fishingScoreRateLimiter (60 req / 1 min) without calling scoring engine once exceeded', async () => {
      expect(FISHING_SCORE_RATE_LIMIT_WINDOW_MS).toBe(60 * 1000);
      expect(FISHING_SCORE_RATE_LIMIT_MAX).toBe(60);

      const app = createApp();
      const scoreSpy = vi.spyOn(SmartFishingScoreEngine, 'calculate');

      for (let i = 0; i < FISHING_SCORE_RATE_LIMIT_MAX; i++) {
        const res = await request(app).post('/api/v1/fishing/score').send(VALID_SCORE_PAYLOAD);
        expect(res.status).toBe(200);
        expect(res.headers['ratelimit-limit']).toBe(String(FISHING_SCORE_RATE_LIMIT_MAX));
      }

      scoreSpy.mockClear();
      const blocked = await request(app).post('/api/v1/fishing/score').send(VALID_SCORE_PAYLOAD);
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({
        error: 'Too many fishing score requests from this IP, please try again shortly',
      });
      assertValidRetryAfter(blocked.headers['retry-after'], FISHING_SCORE_RATE_LIMIT_WINDOW_MS);
      expect(scoreSpy).not.toHaveBeenCalled();
    });

    it('enforces hydrographicReadRateLimiter (60 req / 1 min) on quality/validations reads while leaving static station reads unthrottled', async () => {
      expect(HYDROGRAPHIC_READ_RATE_LIMIT_WINDOW_MS).toBe(60 * 1000);
      expect(HYDROGRAPHIC_READ_RATE_LIMIT_MAX).toBe(60);

      const app = createApp();
      const qualitySpy = vi.spyOn(HydrographicService.prototype, 'getStationQualityReport');

      for (let i = 0; i < HYDROGRAPHIC_READ_RATE_LIMIT_MAX; i++) {
        const endpoint =
          i % 3 === 0
            ? '/api/v1/hydrographic/stations/casablanca-port/quality'
            : i % 3 === 1
              ? '/api/v1/hydrographic/stations/casablanca-port/validations'
              : '/api/v1/hydrographic/validations/non-existent-run';
        const res = await request(app).get(endpoint);
        expect([200, 404]).toContain(res.status);
        expect(res.headers['ratelimit-limit']).toBe(String(HYDROGRAPHIC_READ_RATE_LIMIT_MAX));
      }

      qualitySpy.mockClear();
      const blocked = await request(app).get('/api/v1/hydrographic/stations/casablanca-port/quality');
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({
        error: 'Too many hydrographic read requests from this IP, please try again shortly',
      });
      assertValidRetryAfter(blocked.headers['retry-after'], HYDROGRAPHIC_READ_RATE_LIMIT_WINDOW_MS);
      expect(qualitySpy).not.toHaveBeenCalled();

      // Static local station list and detail remain accessible without rate-limit headers
      const stationsRes = await request(app).get('/api/v1/hydrographic/stations');
      expect(stationsRes.status).toBe(200);
      expect(stationsRes.headers['ratelimit-limit']).toBeUndefined();

      const stationDetailRes = await request(app).get('/api/v1/hydrographic/stations/casablanca-port');
      expect(stationDetailRes.status).toBe(200);
      expect(stationDetailRes.headers['ratelimit-limit']).toBeUndefined();
    });

    it('keeps /health, encyclopedia reads, and AI assistant limiter unaffected and properly isolated', async () => {
      const app = createApp();

      for (let i = 0; i < 5; i++) {
        const healthRes = await request(app).get('/health');
        expect(healthRes.status).toBe(200);
        expect(healthRes.headers['ratelimit-limit']).toBeUndefined();

        const speciesRes = await request(app).get('/api/v1/encyclopedia/species');
        expect(speciesRes.status).toBe(200);
        expect(speciesRes.headers['ratelimit-limit']).toBeUndefined();

        const knotsRes = await request(app).get('/api/v1/encyclopedia/knots');
        expect(knotsRes.status).toBe(200);
        expect(knotsRes.headers['ratelimit-limit']).toBeUndefined();
      }

      // AI assistant limiter keeps its independent P2.12-T2 configuration
      const aiRes = await request(app)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'Best bait for Loubina near Rabat?' });
      expect(aiRes.status).toBe(200);
      expect(aiRes.headers['ratelimit-limit']).toBe(String(AI_ASSISTANT_RATE_LIMIT_MAX));
      expect(aiRes.headers['ratelimit-remaining']).toBe(String(AI_ASSISTANT_RATE_LIMIT_MAX - 1));
    });
  });

  describe('Key isolation, IPv6 subnet safety, TRUST_PROXY, and missing-IP fallback', () => {
    it('isolates IPv4 clients and groups IPv6 addresses by /56 subnet when trust proxy is enabled', async () => {
      const proxyApp = express();
      proxyApp.set('trust proxy', 1);
      proxyApp.use(express.json());
      proxyApp.use('/api/v1/fishing', createFishingRouter(createFishingScoreRateLimiter({ max: 2 })));
      proxyApp.use(errorHandler);

      // Exhaust IPv4 client A
      expect(
        (await request(proxyApp).post('/api/v1/fishing/score').set('X-Forwarded-For', '203.0.113.10').send(VALID_SCORE_PAYLOAD)).status
      ).toBe(200);
      expect(
        (await request(proxyApp).post('/api/v1/fishing/score').set('X-Forwarded-For', '203.0.113.10').send(VALID_SCORE_PAYLOAD)).status
      ).toBe(200);
      expect(
        (await request(proxyApp).post('/api/v1/fishing/score').set('X-Forwarded-For', '203.0.113.10').send(VALID_SCORE_PAYLOAD)).status
      ).toBe(429);

      // Distinct IPv4 client B has an independent quota
      expect(
        (await request(proxyApp).post('/api/v1/fishing/score').set('X-Forwarded-For', '203.0.113.11').send(VALID_SCORE_PAYLOAD)).status
      ).toBe(200);

      // Exhaust IPv6 /56 subnet A
      expect(
        (await request(proxyApp).post('/api/v1/fishing/score').set('X-Forwarded-For', '2001:db8:aaaa:100::1').send(VALID_SCORE_PAYLOAD)).status
      ).toBe(200);
      expect(
        (await request(proxyApp).post('/api/v1/fishing/score').set('X-Forwarded-For', '2001:db8:aaaa:1ff::42').send(VALID_SCORE_PAYLOAD)).status
      ).toBe(200);
      expect(
        (await request(proxyApp).post('/api/v1/fishing/score').set('X-Forwarded-For', '2001:db8:aaaa:1ab::9').send(VALID_SCORE_PAYLOAD)).status
      ).toBe(429);

      // Distinct IPv6 /56 subnet B has an independent quota
      expect(
        (await request(proxyApp).post('/api/v1/fishing/score').set('X-Forwarded-For', '2001:db8:bbbb:100::1').send(VALID_SCORE_PAYLOAD)).status
      ).toBe(200);
    });

    it('prevents X-Forwarded-For spoofing when trust proxy is disabled', async () => {
      const noProxyApp = express();
      noProxyApp.set('trust proxy', false);
      noProxyApp.use(express.json());
      noProxyApp.use(
        '/api/v1/marine',
        createMarineRouter({
          forecastRateLimiter: createMarineForecastRateLimiter({ max: 2 }),
          tidesRateLimiter: createMarineTidesRateLimiter({ max: 2 }),
        })
      );
      noProxyApp.use(errorHandler);

      expect(
        (await request(noProxyApp).get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61').set('X-Forwarded-For', '198.51.100.1')).status
      ).toBe(200);
      expect(
        (await request(noProxyApp).get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61').set('X-Forwarded-For', '198.51.100.2')).status
      ).toBe(200);

      const spoofBlocked = await request(noProxyApp)
        .get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61')
        .set('X-Forwarded-For', '198.51.100.3');
      expect(spoofBlocked.status).toBe(429);
      assertValidRetryAfter(spoofBlocked.headers['retry-after'], MARINE_FORECAST_RATE_LIMIT_WINDOW_MS);
    });

    it('uses distinct unknown-IP buckets per limiter family without falling back to 127.0.0.1', async () => {
      expect(MARINE_FORECAST_UNKNOWN_IP_KEY).not.toBe('127.0.0.1');
      expect(MARINE_TIDES_UNKNOWN_IP_KEY).not.toBe('127.0.0.1');
      expect(FISHING_SCORE_UNKNOWN_IP_KEY).not.toBe('127.0.0.1');
      expect(HYDROGRAPHIC_READ_UNKNOWN_IP_KEY).not.toBe('127.0.0.1');
      expect(
        new Set([
          MARINE_FORECAST_UNKNOWN_IP_KEY,
          MARINE_TIDES_UNKNOWN_IP_KEY,
          FISHING_SCORE_UNKNOWN_IP_KEY,
          HYDROGRAPHIC_READ_UNKNOWN_IP_KEY,
        ]).size
      ).toBe(4);

      const testApp = express();
      testApp.use(express.json());
      testApp.use((req, _res, next) => {
        if (req.headers['x-simulate-missing-ip'] === '1') {
          Object.defineProperty(req, 'ip', { value: undefined, configurable: true });
          Object.defineProperty(req, 'socket', {
            value: { remoteAddress: undefined },
            configurable: true,
          });
        }
        next();
      });
      testApp.use(
        '/api/v1/marine',
        createMarineRouter({
          forecastRateLimiter: createMarineForecastRateLimiter({ max: 1 }),
          tidesRateLimiter: createMarineTidesRateLimiter({ max: 1 }),
        })
      );
      testApp.use(
        '/api/v1/hydrographic',
        createHydrographicRouter({
          readRateLimiter: createHydrographicReadRateLimiter({ max: 1 }),
        })
      );
      testApp.use(errorHandler);

      // Exhaust unknown-IP bucket on marine forecast
      expect(
        (await request(testApp).get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61').set('x-simulate-missing-ip', '1')).status
      ).toBe(200);
      expect(
        (await request(testApp).get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61').set('x-simulate-missing-ip', '1')).status
      ).toBe(429);

      // Localhost remains unaffected on marine forecast
      expect(
        (await request(testApp).get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61')).status
      ).toBe(200);

      // Unknown-IP bucket on tides and hydrographic read remain completely independent
      expect(
        (await request(testApp).get('/api/v1/marine/tides?latitude=33.58&longitude=-7.61').set('x-simulate-missing-ip', '1')).status
      ).toBe(200);
      expect(
        (await request(testApp).get('/api/v1/hydrographic/stations/casablanca-port/quality').set('x-simulate-missing-ip', '1')).status
      ).toBe(200);
    });
  });
});
