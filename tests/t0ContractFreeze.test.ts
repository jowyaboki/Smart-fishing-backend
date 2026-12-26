import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createApp } from '../src/app';
import { setDatabaseForTesting, closeDatabase } from '../src/data/database';
import { MarineService } from '../src/services/marineService';
import { OpenMeteoMarineProvider } from '../src/services/marine/providers/openMeteoProvider';
import {
  DEFAULT_MARINE_UNITS,
  IMarineForecastProvider,
  NormalizedMarineForecast,
} from '../src/domain/marineModels';

const originalFetch = global.fetch;

function makeForecastProvider(
  forecast: NormalizedMarineForecast,
  captures: Array<{ latitude: number; longitude: number; days: number }> = []
): IMarineForecastProvider {
  return {
    providerId: 't0-contract-provider',
    isAvailable: async () => true,
    getForecast: async (params) => {
      captures.push({ ...params });
      return forecast;
    },
  };
}

function makeSimulatedForecast(
  params: { latitude: number; longitude: number; days: number },
  providerId = 'simulated-marine-engine'
): NormalizedMarineForecast {
  const hourly = Array.from({ length: 8 }, (_, index) => ({
    time: new Date(Date.UTC(2026, 10, 8, index)).toISOString(),
    waveHeightMeters: 0.9 + index * 0.1,
    wavePeriodSeconds: 9 + (index % 3),
    waveDirectionDegrees: (310 + index) % 360,
    windSpeedKmh: 14 + (index % 4),
    windDirectionDegrees: (40 + index) % 360,
    surfaceTemperatureCelsius: 19 + index * 0.1,
    pressureHpa: 1016,
  }));

  return {
    location: {
      latitude: params.latitude,
      longitude: params.longitude,
      name: 'T0 Simulated Spot',
    },
    hourly,
    dailySummary: {
      maxWaveHeight: Math.max(...hourly.map((h) => h.waveHeightMeters)),
      minWaveHeight: Math.min(...hourly.map((h) => h.waveHeightMeters)),
      avgWindSpeed: 16,
      recommendedTime: hourly[6]?.time ?? hourly[0].time,
    },
    provenance: {
      provider: providerId,
      retrievedAt: new Date('2026-11-08T12:00:00.000Z').toISOString(),
      quality: 'simulated',
      status: 'simulated',
      sourceGeneratedAt: hourly[0].time,
      forecastHorizonHours: hourly.length,
      coordinates: { latitude: params.latitude, longitude: params.longitude },
      units: { ...DEFAULT_MARINE_UNITS },
      isSimulatedFallback: true,
      confidenceScore: 0.25,
      disclaimer: 'T0 simulated fallback for contract characterization.',
    },
  };
}

function makeOpenMeteoPayload(hours: number): { marine: unknown; weather: unknown } {
  const start = Date.UTC(2026, 10, 8, 0, 0, 0);
  const time = Array.from({ length: hours }, (_, index) =>
    new Date(start + index * 3_600_000).toISOString().slice(0, 16)
  );

  return {
    marine: {
      hourly: {
        time,
        wave_height: time.map((_, index) => 0.8 + index * 0.1),
        wave_period: time.map((_, index) => 9 + (index % 3)),
        wave_direction: time.map(() => 310),
      },
    },
    weather: {
      hourly: {
        time,
        wind_speed_10m: time.map((_, index) => 14 + (index % 4)),
        wind_direction_10m: time.map((_, index) => (40 + index) % 360),
        surface_pressure: time.map(() => 1016),
        temperature_2m: time.map(() => 19.5),
      },
    },
  };
}

function mockOpenMeteo(payload: { marine: unknown; weather: unknown }): void {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('marine-api.open-meteo.com')) {
      return new Response(JSON.stringify(payload.marine), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('api.open-meteo.com')) {
      return new Response(JSON.stringify(payload.weather), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected Open-Meteo URL: ${url}`);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
}

function expectedSpeciesKeys(): string[] {
  return [
    'id',
    'commonName',
    'scientificName',
    'moroccanName',
    'category',
    'preferredBait',
    'optimalTide',
    'optimalWaterTempMin',
    'optimalWaterTempMax',
    'optimalWindMaxKmh',
    'description',
    'minLegalSizeCm',
  ].sort();
}

function expectedKnotKeys(): string[] {
  return ['id', 'name', 'purpose', 'difficulty', 'strengthPercentage', 'instructions'].sort();
}

describe('T0 Backend Contract Freeze & Regression Baseline', () => {
  let app: any;

  beforeAll(() => {
    const testDb = new Database(':memory:');
    setDatabaseForTesting(testDb);
    app = createApp();
  });

  beforeEach(() => {
    MarineService.resetProviders();
    MarineService.clearCache();
    global.fetch = vi
      .fn()
      .mockRejectedValue(new Error('Unexpected real network call in T0 test')) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    MarineService.resetProviders();
    MarineService.clearCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    closeDatabase();
    MarineService.resetProviders();
    MarineService.clearCache();
    global.fetch = originalFetch;
  });

  describe('B1 — Forecast contract freeze', () => {
    it('uses the service default days=3 and preserves the real forecast response shape', async () => {
      const captures: Array<{ latitude: number; longitude: number; days: number }> = [];
      const hourly = Array.from({ length: 8 }, (_, index) => ({
        time: new Date(Date.UTC(2026, 10, 8, index)).toISOString(),
        waveHeightMeters: 0.9 + index * 0.1,
        wavePeriodSeconds: 9 + (index % 3),
        waveDirectionDegrees: (310 + index) % 360,
        windSpeedKmh: 14 + (index % 4),
        windDirectionDegrees: (40 + index) % 360,
        surfaceTemperatureCelsius: 19 + index * 0.1,
        pressureHpa: 1016,
      }));

      const provider = makeForecastProvider(
        {
          location: {
            latitude: 33.58,
            longitude: -7.61,
            name: 'T0 Forecast Spot',
          },
          hourly,
          dailySummary: {
            maxWaveHeight: Math.max(...hourly.map((h) => h.waveHeightMeters)),
            minWaveHeight: Math.min(...hourly.map((h) => h.waveHeightMeters)),
            avgWindSpeed: 16,
            recommendedTime: hourly[6]?.time ?? hourly[0].time,
          },
          provenance: {
            provider: 't0-contract-provider',
            retrievedAt: '2026-11-08T12:00:00.000Z',
            quality: 'numerical_forecast',
            status: 'forecast',
            sourceGeneratedAt: hourly[0].time,
            forecastHorizonHours: hourly.length,
            coordinates: { latitude: 33.58, longitude: -7.61 },
            units: { ...DEFAULT_MARINE_UNITS },
            isSimulatedFallback: false,
            confidenceScore: 0.9,
          },
        },
        captures
      );
      MarineService.setProviders({ forecastProvider: provider });

      const res = await request(app).get(
        '/api/v1/marine/forecast?latitude=33.58&longitude=-7.61'
      );

      expect(res.status).toBe(200);
      expect(captures).toHaveLength(1);
      expect(captures[0]).toMatchObject({ latitude: 33.58, longitude: -7.61, days: 3 });
      expect(res.body.hourly).toHaveLength(8);
      expect(res.body.dailySummary.recommendedTime).toBe(res.body.hourly[6].time);
      expect(res.body.provenance.provider).toBe('t0-contract-provider');
      expect(res.body.provenance.quality).toBe('numerical_forecast');
      expect(res.body.provenance.isSimulatedFallback).toBe(false);

      for (const hour of res.body.hourly) {
        expect(hour.time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        expect(Object.keys(hour).sort()).toEqual(
          [
            'time',
            'waveHeightMeters',
            'wavePeriodSeconds',
            'waveDirectionDegrees',
            'windSpeedKmh',
            'windDirectionDegrees',
            'surfaceTemperatureCelsius',
            'pressureHpa',
          ].sort()
        );
      }
    });

    it('rejects invalid forecast coordinates and days outside 1..7', async () => {
      const cases = [
        '/api/v1/marine/forecast?latitude=91&longitude=0',
        '/api/v1/marine/forecast?latitude=0&longitude=181',
        '/api/v1/marine/forecast?longitude=-7.61',
        '/api/v1/marine/forecast?latitude=33.58&longitude=-7.61&days=0',
        '/api/v1/marine/forecast?latitude=33.58&longitude=-7.61&days=8',
      ];

      for (const path of cases) {
        const res = await request(app).get(path);
        expect(res.status, `Expected 400 for ${path}`).toBe(400);
        expect(res.body.error).toBe('Validation failed');
        expect(Array.isArray(res.body.details)).toBe(true);
        expect(res.body.details.length).toBeGreaterThan(0);
      }
    });

    it('returns HTTP 200 with simulated provenance when the real forecast provider fails', async () => {
      const failingProvider: IMarineForecastProvider = {
        providerId: 't0-failing-provider',
        isAvailable: async () => true,
        getForecast: async () => {
          throw new Error('T0 upstream failure');
        },
      };

      MarineService.setProviders({
        forecastProvider: failingProvider,
        simulatedForecastProvider: {
          providerId: 'simulated-marine-engine',
          isAvailable: async () => true,
          getForecast: async (params) => makeSimulatedForecast(params),
        },
      });

      const res = await request(app).get(
        '/api/v1/marine/forecast?latitude=33.58&longitude=-7.61&days=1'
      );

      expect(res.status).toBe(200);
      expect(res.body.provenance.provider).toBe('simulated-marine-engine');
      expect(res.body.provenance.quality).toBe('simulated');
      expect(res.body.provenance.isSimulatedFallback).toBe(true);
      expect(res.body.provenance.confidenceScore).toBe(0.25);
      expect(res.body.hourly.length).toBeGreaterThan(0);
      expect(res.body.dailySummary.recommendedTime).toBe(
        res.body.hourly[6]?.time ?? res.body.hourly[0].time
      );
    });
  });

  describe('B1 — Open-Meteo recommendedTime and temperature mapping', () => {
    it('maps temperature_2m to surfaceTemperatureCelsius and uses hourly[6] for recommendedTime', async () => {
      mockOpenMeteo(makeOpenMeteoPayload(8));

      const result = await new OpenMeteoMarineProvider().getForecast({
        latitude: 33.58,
        longitude: -7.61,
        days: 1,
      });

      expect(result.hourly).toHaveLength(8);
      expect(result.hourly[0].time).toBe('2026-11-08T00:00:00.000Z');
      expect(result.hourly.every((hour) => hour.time.endsWith('Z'))).toBe(true);
      expect(result.hourly[0].surfaceTemperatureCelsius).toBe(19.5);
      expect(result.dailySummary.recommendedTime).toBe(result.hourly[6].time);
      expect(result.provenance.quality).toBe('numerical_forecast');
      expect(result.provenance.isSimulatedFallback).toBe(false);
      expect(result.provenance.confidenceScore).toBe(0.9);
      expect(Object.keys(result.hourly[0]).sort()).toEqual(
        [
          'time',
          'waveHeightMeters',
          'wavePeriodSeconds',
          'waveDirectionDegrees',
          'windSpeedKmh',
          'windDirectionDegrees',
          'surfaceTemperatureCelsius',
          'pressureHpa',
        ].sort()
      );
    });

    it('falls back to hourly[0] when fewer than seven hourly slots exist', async () => {
      mockOpenMeteo(makeOpenMeteoPayload(6));

      const result = await new OpenMeteoMarineProvider().getForecast({
        latitude: 33.58,
        longitude: -7.61,
        days: 1,
      });

      expect(result.hourly).toHaveLength(6);
      expect(result.dailySummary.recommendedTime).toBe(result.hourly[0].time);
    });
  });

  describe('B2 — Tides contract freeze', () => {
    it('characterizes date-only currentTide as the first UTC event and theoretical provenance', async () => {
      const res = await request(app).get(
        '/api/v1/marine/tides?latitude=33.58&longitude=-7.61&date=2026-11-08'
      );

      expect(res.status).toBe(200);
      expect(res.body.date).toBe('2026-11-08');
      expect(res.body.tideEvents).toHaveLength(4);

      const first = res.body.tideEvents[0];
      expect(res.body.currentTide.heightMeters).toBe(first.heightMeters);
      expect(res.body.currentTide.type).toBe(first.type === 'Low' ? 'Falling' : 'Rising');

      for (let index = 0; index < res.body.tideEvents.length - 1; index += 1) {
        expect(
          new Date(res.body.tideEvents[index].time).getTime()
        ).toBeLessThan(new Date(res.body.tideEvents[index + 1].time).getTime());
        expect(res.body.tideEvents[index].type).not.toBe(
          res.body.tideEvents[index + 1].type
        );
      }

      expect(res.body.provenance.quality).toBe('astronomical_forecast');
      expect(res.body.provenance.status).toBe('forecast');
      expect(res.body.provenance.parameterOrigin).toBe('STATIC_THEORETICAL_REFERENCE');
      expect(res.body.provenance.isEmpiricallyCalibrated).toBe(false);
      expect(res.body.provenance.isSimulatedFallback).toBe(false);
      expect(res.body.provenance.confidenceScore).toBeUndefined();
      expect('confidenceScore' in res.body.provenance).toBe(false);
      expect(res.body.provenance.disclaimer).toMatch(
        /uncalibrated|No scientific confidence score/i
      );
      expect(res.body.disclaimer).toMatch(/not verified by physical telemetry/i);
    });

    it('uses the UTC current date when date is omitted', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-08T12:34:56.000Z'));

      try {
        const res = await request(app).get(
          '/api/v1/marine/tides?latitude=33.58&longitude=-7.61'
        );

        expect(res.status).toBe(200);
        expect(res.body.date).toBe('2026-11-08');
        expect(res.body.tideEvents).toHaveLength(4);
        expect(['Rising', 'High', 'Falling', 'Low']).toContain(res.body.currentTide.type);
        expect(typeof res.body.currentTide.heightMeters).toBe('number');
      } finally {
        vi.useRealTimers();
      }
    });

    it('falls back to simulated tides outside Moroccan coverage', async () => {
      const res = await request(app).get(
        '/api/v1/marine/tides?latitude=45&longitude=10&date=2026-11-08'
      );

      expect(res.status).toBe(200);
      expect(res.body.tideEvents).toHaveLength(4);
      expect(res.body.provenance.quality).toBe('simulated');
      expect(res.body.provenance.status).toBe('simulated');
      expect(res.body.provenance.isSimulatedFallback).toBe(true);
      expect(res.body.provenance.confidenceScore).toBe(0.3);
      expect(res.body.disclaimer).toBeDefined();
    });

    it('does not expose the /api/v1/marine/tides/range endpoint', async () => {
      const res = await request(app).get(
        '/api/v1/marine/tides/range?latitude=33.58&longitude=-7.61&startDate=2026-11-08&days=3'
      );

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Endpoint not found');
    });
  });

  describe('B3 — Fishing Score v1 freeze', () => {
    const postScore = (payload: Record<string, unknown>) =>
      request(app).post('/api/v1/fishing/score').send(payload);

    it('preserves the exact formula, weights, rounding, response structure and safety result', async () => {
      const res = await postScore({
        waveHeightMeters: 1.0,
        windSpeedKmh: 14,
        pressureHpa: 1016,
        tideType: 'Rising',
        solunarRating: 90,
        timeOfDayHours: 6,
      });

      expect(res.status).toBe(200);
      expect(res.body.finalScore).toBe(94);
      expect(res.body.breakdown).toEqual({
        waveScore: 100,
        windScore: 100,
        tideScore: 95,
        solunarScore: 92,
        speciesScore: 75,
      });
      expect(res.body.safety).toEqual({
        riskLevel: 'Safe',
        isSafeToFish: true,
        warnings: [],
      });
      expect(Number.isInteger(res.body.finalScore)).toBe(true);
      expect(res.body.finalScore).toBeGreaterThanOrEqual(0);
      expect(res.body.finalScore).toBeLessThanOrEqual(100);
    });

    it('preserves optional species parameter behavior without connecting the catalog', async () => {
      const base = {
        waveHeightMeters: 1.2,
        windSpeedKmh: 15,
        pressureHpa: 1015,
        tideType: 'Rising',
        solunarRating: 80,
        timeOfDayHours: 7,
      };

      const matching = await postScore({
        ...base,
        targetSpeciesOptimalTide: 'Rising',
        targetSpeciesOptimalWindMax: 25,
        waterTemperature: 18,
        targetSpeciesOptimalWaterTempMin: 15,
        targetSpeciesOptimalWaterTempMax: 22,
      });
      expect(matching.status).toBe(200);
      expect(matching.body.breakdown.speciesScore).toBe(100);

      const mismatching = await postScore({
        ...base,
        windSpeedKmh: 30,
        tideType: 'Low',
        targetSpeciesOptimalTide: 'Rising',
        targetSpeciesOptimalWindMax: 20,
        waterTemperature: 25,
        targetSpeciesOptimalWaterTempMin: 15,
        targetSpeciesOptimalWaterTempMax: 20,
      });
      expect(mismatching.status).toBe(200);
      expect(mismatching.body.breakdown.speciesScore).toBe(30);
      expect(mismatching.body.finalScore).toBeLessThan(matching.body.finalScore);
    });

    it('preserves the existing safety thresholds and 0-100 output bounds', async () => {
      const base = {
        waveHeightMeters: 1.0,
        windSpeedKmh: 14,
        pressureHpa: 1016,
        tideType: 'Rising',
        solunarRating: 80,
        timeOfDayHours: 12,
      };

      const moderate = await postScore({ ...base, waveHeightMeters: 1.8, windSpeedKmh: 28 });
      expect(moderate.body.safety.riskLevel).toBe('Moderate');
      expect(moderate.body.safety.isSafeToFish).toBe(true);

      const high = await postScore({ ...base, waveHeightMeters: 2.4, windSpeedKmh: 40 });
      expect(high.body.safety.riskLevel).toBe('High');
      expect(high.body.safety.isSafeToFish).toBe(false);

      const severe = await postScore({ ...base, waveHeightMeters: 3.2, windSpeedKmh: 55 });
      expect(severe.body.safety.riskLevel).toBe('Severe');
      expect(severe.body.safety.isSafeToFish).toBe(false);

      const extreme = await postScore({
        waveHeightMeters: 30,
        windSpeedKmh: 200,
        pressureHpa: 800,
        tideType: 'Low',
        solunarRating: 0,
        timeOfDayHours: 0,
      });
      expect(extreme.status).toBe(200);
      expect(Number.isInteger(extreme.body.finalScore)).toBe(true);
      expect(extreme.body.finalScore).toBeGreaterThanOrEqual(0);
      expect(extreme.body.finalScore).toBeLessThanOrEqual(100);
    });

    it('rejects unknown properties because the score schema is strict', async () => {
      const res = await postScore({
        waveHeightMeters: 1.0,
        windSpeedKmh: 14,
        tideType: 'Rising',
        unexpectedProperty: true,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Validation failed');
      expect(res.body.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: '',
            message: expect.stringContaining("Unrecognized key(s) in object: 'unexpectedProperty'"),
          }),
        ])
      );
    });
  });

  describe('B4 — Encyclopedia contract freeze', () => {
    it('returns the real species shape, optional fields, filter and 404 behavior', async () => {
      const listRes = await request(app).get('/api/v1/encyclopedia/species');
      expect(listRes.status).toBe(200);
      expect(listRes.body.count).toBe(listRes.body.species.length);
      expect(listRes.body.species.length).toBeGreaterThan(0);

      const seaBass = listRes.body.species.find(
        (species: { id: string }) => species.id === 'sea-bass'
      );
      expect(seaBass).toBeDefined();
      expect(seaBass).toMatchObject({
        id: 'sea-bass',
        commonName: 'European Seabass',
        scientificName: 'Dicentrarchus labrax',
        moroccanName: 'Loubina (Loup de mer)',
        category: 'rock',
        optimalTide: 'Rising',
        optimalWaterTempMin: 14,
        optimalWaterTempMax: 21,
        optimalWindMaxKmh: 28,
        minLegalSizeCm: 36,
      });
      expect(Array.isArray(seaBass.preferredBait)).toBe(true);
      expect(seaBass.preferredBait.length).toBeGreaterThan(0);
      expect(Object.keys(seaBass).sort()).toEqual(expectedSpeciesKeys());

      const detailRes = await request(app).get('/api/v1/encyclopedia/species/sea-bass');
      expect(detailRes.status).toBe(200);
      expect(detailRes.body).toEqual(seaBass);

      const missingRes = await request(app).get(
        '/api/v1/encyclopedia/species/does-not-exist'
      );
      expect(missingRes.status).toBe(404);
      expect(missingRes.body.error).toBe('Species not found');

      const rockRes = await request(app).get('/api/v1/encyclopedia/species?category=rock');
      expect(rockRes.status).toBe(200);
      expect(rockRes.body.count).toBe(rockRes.body.species.length);
      expect(rockRes.body.species.length).toBeGreaterThan(0);
      expect(rockRes.body.species.every((species: { category: string }) => species.category === 'rock')).toBe(true);

      const invalidRes = await request(app).get(
        '/api/v1/encyclopedia/species?category=freshwater'
      );
      expect(invalidRes.status).toBe(400);
      expect(invalidRes.body.error).toBe('Validation failed');
    });

    it('returns the real knot shape, detail consistency and 404 behavior', async () => {
      const listRes = await request(app).get('/api/v1/encyclopedia/knots');
      expect(listRes.status).toBe(200);
      expect(listRes.body.count).toBe(listRes.body.knots.length);
      expect(listRes.body.knots.length).toBeGreaterThan(0);

      const palomar = listRes.body.knots.find(
        (knot: { id: string }) => knot.id === 'palomar-knot'
      );
      expect(palomar).toBeDefined();
      expect(palomar).toMatchObject({
        id: 'palomar-knot',
        name: 'Palomar Knot',
        difficulty: 'easy',
        strengthPercentage: 95,
      });
      expect(Array.isArray(palomar.instructions)).toBe(true);
      expect(palomar.instructions.length).toBeGreaterThan(0);
      expect(Object.keys(palomar).sort()).toEqual(expectedKnotKeys());

      const detailRes = await request(app).get('/api/v1/encyclopedia/knots/palomar-knot');
      expect(detailRes.status).toBe(200);
      expect(detailRes.body).toEqual(palomar);

      const missingRes = await request(app).get('/api/v1/encyclopedia/knots/does-not-exist');
      expect(missingRes.status).toBe(404);
      expect(missingRes.body.error).toBe('Knot not found');
    });
  });

  describe('B5 — Auth and journal contract baseline', () => {
    it('rejects unauthenticated protected routes with the existing 401 envelope', async () => {
      const protectedEndpoints: Array<{ method: 'get' | 'post'; path: string }> = [
        { method: 'get', path: '/api/v1/journal/sessions' },
        { method: 'post', path: '/api/v1/journal/sessions' },
        { method: 'get', path: '/api/v1/journal/catches' },
        { method: 'post', path: '/api/v1/journal/catches' },
        {
          method: 'post',
          path: '/api/v1/hydrographic/stations/casablanca-port/validate',
        },
        { method: 'get', path: '/metrics' },
      ];

      for (const endpoint of protectedEndpoints) {
        const res = await request(app)[endpoint.method](endpoint.path);
        expect(res.status, `Expected 401 for ${endpoint.method} ${endpoint.path}`).toBe(401);
        expect(typeof res.body.error).toBe('string');
        expect(res.body.error.length).toBeGreaterThan(0);
        expect(res.headers['x-request-id']).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
        );
      }
    });
  });
});
