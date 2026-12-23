import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createApp } from '../src/app';
import { setDatabaseForTesting, closeDatabase } from '../src/data/database';
import { MarineService } from '../src/services/marineService';
import {
  DEFAULT_MARINE_UNITS,
  IMarineForecastProvider,
  NormalizedMarineForecast,
} from '../src/domain/marineModels';

describe('Android API Marine Contract Regression Suite', () => {
  let app: any;
  const originalFetch = global.fetch;
  let fetchGuard: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    const testDb = new Database(':memory:');
    setDatabaseForTesting(testDb);
    app = createApp();
  });

  beforeEach(() => {
    fetchGuard = vi.fn().mockRejectedValue(new Error('Unexpected real network call in test'));
    global.fetch = fetchGuard as unknown as typeof global.fetch;
    MarineService.clearCache();
  });

  afterEach(() => {
    expect(fetchGuard).not.toHaveBeenCalled();
    MarineService.resetProviders();
    MarineService.clearCache();
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  afterAll(() => {
    closeDatabase();
    MarineService.resetProviders();
    MarineService.clearCache();
    global.fetch = originalFetch;
  });

  describe('GET /api/v1/marine/forecast Android Contract', () => {
    it('strictly preserves the Android MarineForecastResponse schema', async () => {
      const mockProvider: IMarineForecastProvider = {
        providerId: 'mock-contract-provider',
        isAvailable: async () => true,
        getForecast: async (params): Promise<NormalizedMarineForecast> => ({
          location: {
            latitude: params.latitude,
            longitude: params.longitude,
            name: 'Rabat - Casablanca Atlantic Coast',
          },
          hourly: [
            {
              time: '2026-11-08T00:00:00.000Z',
              waveHeightMeters: 1.5,
              wavePeriodSeconds: 10,
              waveDirectionDegrees: 315,
              windSpeedKmh: 16,
              windDirectionDegrees: 45,
              surfaceTemperatureCelsius: 19.0,
              pressureHpa: 1016,
            },
            {
              time: '2026-11-08T01:00:00.000Z',
              waveHeightMeters: 1.7,
              wavePeriodSeconds: 11,
              waveDirectionDegrees: 320,
              windSpeedKmh: 18,
              windDirectionDegrees: 50,
              surfaceTemperatureCelsius: 18.8,
              pressureHpa: 1015,
            },
          ],
          dailySummary: {
            maxWaveHeight: 1.7,
            minWaveHeight: 1.5,
            avgWindSpeed: 17,
            recommendedTime: '2026-11-08T00:00:00.000Z',
          },
          provenance: {
            provider: 'mock-contract-provider',
            retrievedAt: '2026-11-08T00:00:00.000Z',
            sourceGeneratedAt: '2026-11-08T00:00:00.000Z',
            forecastHorizonHours: 2,
            quality: 'numerical_forecast',
            status: 'forecast',
            coordinates: { latitude: params.latitude, longitude: params.longitude },
            units: { ...DEFAULT_MARINE_UNITS },
            isSimulatedFallback: false,
            confidenceScore: 0.9,
          },
        }),
      };

      MarineService.setProviders({ forecastProvider: mockProvider });

      const res = await request(app).get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61&days=2');

      expect(res.status).toBe(200);
      expect(fetchGuard).not.toHaveBeenCalled();
      expect(res.body.provenance.provider).toBe('mock-contract-provider');
      expect(res.body.provenance.isSimulatedFallback).toBe(false);

      // 1. location object
      expect(res.body).toHaveProperty('location');
      expect(typeof res.body.location.latitude).toBe('number');
      expect(typeof res.body.location.longitude).toBe('number');
      if (res.body.location.name !== undefined) {
        expect(typeof res.body.location.name).toBe('string');
      }

      // 2. hourly array
      expect(Array.isArray(res.body.hourly)).toBe(true);
      expect(res.body.hourly.length).toBeGreaterThan(0);
      const firstHour = res.body.hourly[0];
      expect(typeof firstHour.time).toBe('string');
      expect(typeof firstHour.waveHeightMeters).toBe('number');
      expect(typeof firstHour.wavePeriodSeconds).toBe('number');
      expect(typeof firstHour.waveDirectionDegrees).toBe('number');
      expect(typeof firstHour.windSpeedKmh).toBe('number');
      expect(typeof firstHour.windDirectionDegrees).toBe('number');
      expect(typeof firstHour.surfaceTemperatureCelsius).toBe('number');
      expect(typeof firstHour.pressureHpa).toBe('number');

      // 3. dailySummary object
      expect(res.body).toHaveProperty('dailySummary');
      expect(typeof res.body.dailySummary.maxWaveHeight).toBe('number');
      expect(typeof res.body.dailySummary.minWaveHeight).toBe('number');
      expect(typeof res.body.dailySummary.avgWindSpeed).toBe('number');
      expect(typeof res.body.dailySummary.recommendedTime).toBe('string');

      // 4. additive provenance metadata (safe for Android Gson/Moshi)
      if (res.body.provenance) {
        expect(typeof res.body.provenance.provider).toBe('string');
        expect(typeof res.body.provenance.quality).toBe('string');
        expect(typeof res.body.provenance.isSimulatedFallback).toBe('boolean');
        expect(typeof res.body.provenance.confidenceScore).toBe('number');
      }
    });
  });

  describe('GET /api/v1/marine/tides Android Contract', () => {
    it('strictly preserves the Android TidePredictionResponse schema', async () => {
      const res = await request(app).get('/api/v1/marine/tides?latitude=33.58&longitude=-7.61');

      expect(res.status).toBe(200);

      // 1. location object
      expect(res.body).toHaveProperty('location');
      expect(typeof res.body.location.latitude).toBe('number');
      expect(typeof res.body.location.longitude).toBe('number');

      // 2. date string
      expect(typeof res.body.date).toBe('string');
      expect(res.body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      // 3. currentTide object
      expect(res.body).toHaveProperty('currentTide');
      expect(['Rising', 'High', 'Falling', 'Low']).toContain(res.body.currentTide.type);
      expect(typeof res.body.currentTide.heightMeters).toBe('number');

      // 4. tideEvents array
      expect(Array.isArray(res.body.tideEvents)).toBe(true);
      expect(res.body.tideEvents.length).toBeGreaterThanOrEqual(4);
      for (const event of res.body.tideEvents) {
        expect(typeof event.time).toBe('string');
        expect(['Rising', 'High', 'Falling', 'Low']).toContain(event.type);
        expect(typeof event.heightMeters).toBe('number');
      }

      // 5. solunar object
      expect(res.body).toHaveProperty('solunar');
      expect(typeof res.body.solunar.moonPhase).toBe('string');
      expect(typeof res.body.solunar.moonIlluminationPercentage).toBe('number');
      expect(typeof res.body.solunar.rating).toBe('number');
      expect(Array.isArray(res.body.solunar.majorPeriods)).toBe(true);
      expect(Array.isArray(res.body.solunar.minorPeriods)).toBe(true);

      // 6. additive metadata
      if (res.body.provenance) {
        expect(typeof res.body.provenance.quality).toBe('string');
        expect(res.body.provenance.confidenceScore).toBeUndefined();
        expect('confidenceScore' in res.body.provenance).toBe(false);
        expect(res.body.provenance.parameterOrigin).toBe('STATIC_THEORETICAL_REFERENCE');
        expect(res.body.provenance.isEmpiricallyCalibrated).toBe(false);
      }
    });

    it('accepts valid calendar YYYY-MM-DD, leap day, and UTC ISO 8601 date parameters', async () => {
      const validDates = ['2026-11-08', '2024-02-29', '2026-11-08T12:00:00Z'];

      for (const date of validDates) {
        const res = await request(app).get(
          `/api/v1/marine/tides?latitude=33.58&longitude=-7.61&date=${encodeURIComponent(date)}`
        );
        expect(res.status).toBe(200);
        expect(res.body.date).toBe(date.slice(0, 10));
      }
    });

    it('rejects impossible calendar dates with HTTP 400 without calling MarineService.getTides', async () => {
      const spy = vi.spyOn(MarineService, 'getTides');
      const impossibleDates = ['2026-02-29', '2026-02-30', '2026-04-31', '2026-13-01'];

      for (const date of impossibleDates) {
        const res = await request(app).get(
          `/api/v1/marine/tides?latitude=33.58&longitude=-7.61&date=${encodeURIComponent(date)}`
        );
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Validation failed');
        expect(res.body.details).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              field: 'date',
            }),
          ])
        );
        expect(res.body.stack).toBeUndefined();
      }

      expect(spy).not.toHaveBeenCalled();
    });

    it('rejects malformed date strings with HTTP 400 without calling MarineService.getTides', async () => {
      const spy = vi.spyOn(MarineService, 'getTides');
      const malformedDates = [
        'not-a-date',
        '2026-11-08abc',
        '2026-2-8',
        '2026-11-08T12:00:00',
        '2026-11-08T12:00:00+01:00',
        '2026-11-08T25:00:00Z',
        ' 2026-11-08 ',
        '',
      ];

      for (const date of malformedDates) {
        const res = await request(app).get(
          `/api/v1/marine/tides?latitude=33.58&longitude=-7.61&date=${encodeURIComponent(date)}`
        );
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Validation failed');
        expect(res.body.stack).toBeUndefined();
      }

      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/v1/fishing/score Compatibility', () => {
    it('ensures Fishing Score engine operates seamlessly with existing tide types and wave values', async () => {
      const res = await request(app).post('/api/v1/fishing/score').send({
        waveHeightMeters: 1.2,
        windSpeedKmh: 14,
        pressureHpa: 1016,
        tideType: 'Rising',
        solunarRating: 85,
        timeOfDayHours: 6,
      });

      expect(res.status).toBe(200);
      expect(res.body.finalScore).toBeDefined();
      expect(res.body.breakdown).toBeDefined();
      expect(res.body.safety.isSafeToFish).toBe(true);
    });
  });
});
