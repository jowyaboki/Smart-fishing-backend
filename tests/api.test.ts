import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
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

describe('Smart Fishing Backend API Endpoints', () => {
  let app: any;
  const originalFetch = global.fetch;
  let fetchGuard: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    // In-memory isolated database for tests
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

  it('GET /health returns 200 and ok status', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('smart-fishing-backend');
  });

  describe('Auth API (/api/v1/auth)', () => {
    const testUser = {
      email: 'fisherman@morocco.ma',
      password: 'password123',
      name: 'Amine Fisherman',
      preferredRegion: 'Casablanca',
    };

    let authToken: string;

    it('POST /api/v1/auth/register registers a new user', async () => {
      const res = await request(app).post('/api/v1/auth/register').send(testUser);
      expect(res.status).toBe(201);
      expect(res.body.token).toBeDefined();
      expect(res.body.user.email).toBe(testUser.email);
      authToken = res.body.token;
    });

    it('POST /api/v1/auth/register returns 409 for duplicate email', async () => {
      const res = await request(app).post('/api/v1/auth/register').send(testUser);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('Email already registered');
    });

    it('POST /api/v1/auth/login logs in with valid credentials', async () => {
      const res = await request(app).post('/api/v1/auth/login').send({
        email: testUser.email,
        password: testUser.password,
      });
      expect(res.status).toBe(200);
      expect(res.body.token).toBeDefined();
      expect(res.body.user.email).toBe(testUser.email);
    });

    it('POST /api/v1/auth/login rejects invalid credentials', async () => {
      const res = await request(app).post('/api/v1/auth/login').send({
        email: testUser.email,
        password: 'wrongpassword',
      });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('Invalid email or password');
    });

    it('GET /api/v1/auth/me returns current user profile with token', async () => {
      const res = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${authToken}`);
      expect(res.status).toBe(200);
      expect(res.body.user.email).toBe(testUser.email);
      expect(res.body.user.name).toBe(testUser.name);
    });

    it('GET /api/v1/auth/me rejects missing or invalid token', async () => {
      const res = await request(app).get('/api/v1/auth/me');
      expect(res.status).toBe(401);
    });
  });

  describe('Marine API (/api/v1/marine)', () => {
    it('GET /api/v1/marine/forecast returns hourly marine conditions', async () => {
      const mockForecastProvider: IMarineForecastProvider = {
        providerId: 'mock-api-forecast-provider',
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
              waveHeightMeters: 1.4,
              wavePeriodSeconds: 10,
              waveDirectionDegrees: 310,
              windSpeedKmh: 16,
              windDirectionDegrees: 40,
              surfaceTemperatureCelsius: 18.8,
              pressureHpa: 1016,
            },
            {
              time: '2026-11-08T01:00:00.000Z',
              waveHeightMeters: 1.6,
              wavePeriodSeconds: 11,
              waveDirectionDegrees: 315,
              windSpeedKmh: 18,
              windDirectionDegrees: 45,
              surfaceTemperatureCelsius: 18.6,
              pressureHpa: 1015,
            },
          ],
          dailySummary: {
            maxWaveHeight: 1.6,
            minWaveHeight: 1.4,
            avgWindSpeed: 17,
            recommendedTime: '2026-11-08T00:00:00.000Z',
          },
          provenance: {
            provider: 'mock-api-forecast-provider',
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

      MarineService.setProviders({ forecastProvider: mockForecastProvider });

      const res = await request(app).get('/api/v1/marine/forecast?latitude=33.58&longitude=-7.61&days=2');
      expect(res.status).toBe(200);
      expect(fetchGuard).not.toHaveBeenCalled();
      expect(res.body.location).toBeDefined();
      expect(res.body.hourly.length).toBeGreaterThan(0);
      expect(res.body.dailySummary).toBeDefined();
      expect(res.body.provenance.provider).toBe('mock-api-forecast-provider');
      expect(res.body.provenance.isSimulatedFallback).toBe(false);
    });

    it('GET /api/v1/marine/tides returns tide predictions and solunar rating', async () => {
      const res = await request(app).get('/api/v1/marine/tides?latitude=33.58&longitude=-7.61');
      expect(res.status).toBe(200);
      expect(res.body.currentTide).toBeDefined();
      expect(res.body.tideEvents.length).toBeGreaterThanOrEqual(4);
      expect(res.body.solunar).toBeDefined();
      expect(res.body.solunar.rating).toBeGreaterThan(0);
    });

    it('GET /api/v1/marine/forecast returns 400 for invalid coordinates', async () => {
      const res = await request(app).get('/api/v1/marine/forecast?latitude=999&longitude=0');
      expect(res.status).toBe(400);
    });
  });

  describe('Fishing Score API (/api/v1/fishing)', () => {
    it('POST /api/v1/fishing/score returns calculation with 5 weighted factors and safety', async () => {
      const res = await request(app).post('/api/v1/fishing/score').send({
        waveHeightMeters: 1.3,
        windSpeedKmh: 16,
        pressureHpa: 1018,
        tideType: 'Rising',
        solunarRating: 85,
        timeOfDayHours: 7,
      });

      expect(res.status).toBe(200);
      expect(res.body.finalScore).toBeDefined();
      expect(res.body.breakdown).toBeDefined();
      expect(res.body.breakdown.waveScore).toBeDefined();
      expect(res.body.breakdown.windScore).toBeDefined();
      expect(res.body.breakdown.tideScore).toBeDefined();
      expect(res.body.breakdown.solunarScore).toBeDefined();
      expect(res.body.breakdown.speciesScore).toBeDefined();
      expect(res.body.safety).toBeDefined();
    });

    it('POST /api/v1/fishing/score preserves valid optional species parameters', async () => {
      const res = await request(app).post('/api/v1/fishing/score').send({
        waveHeightMeters: 1.0,
        windSpeedKmh: 12,
        pressureHpa: 1015,
        tideType: 'High',
        solunarRating: 80,
        timeOfDayHours: 18,
        targetSpeciesOptimalTide: 'High',
        targetSpeciesOptimalWindMax: 25,
        waterTemperature: 18,
        targetSpeciesOptimalWaterTempMin: 15,
        targetSpeciesOptimalWaterTempMax: 22,
      });

      expect(res.status).toBe(200);
      expect(res.body.finalScore).toBeGreaterThanOrEqual(0);
    });

    it('POST /api/v1/fishing/score rejects invalid types, out-of-range values, reversed temp range, and extra keys', async () => {
      const base = {
        waveHeightMeters: 1.2,
        windSpeedKmh: 15,
        tideType: 'Rising',
      };

      const invalidPayloads: Array<Record<string, unknown>> = [
        { ...base, waveHeightMeters: 35 },
        { ...base, waveHeightMeters: '1.2' },
        { ...base, waveHeightMeters: null },
        { ...base, pressureHpa: 1e308 },
        { ...base, targetSpeciesOptimalWindMax: -1 },
        { ...base, targetSpeciesOptimalWindMax: 250 },
        { ...base, waterTemperature: 80 },
        { ...base, waterTemperature: -20 },
        { ...base, targetSpeciesOptimalWaterTempMin: 24, targetSpeciesOptimalWaterTempMax: 16 },
        { ...base, unexpectedProperty: true },
      ];

      for (const payload of invalidPayloads) {
        const res = await request(app).post('/api/v1/fishing/score').send(payload);
        expect(res.status, `Expected 400 for fishing payload ${JSON.stringify(payload)}`).toBe(400);
        expect(res.body.error).toBe('Validation failed');
      }
    });
  });

  describe('Journal & Catch Log API (/api/v1/journal)', () => {
    let token: string;
    let sessionId: string;

    beforeAll(async () => {
      const authRes = await request(app).post('/api/v1/auth/register').send({
        email: 'journaler@morocco.ma',
        password: 'password123',
        name: 'Journaler User',
      });
      token = authRes.body.token;
    });

    it('POST /api/v1/journal/sessions creates a new session', async () => {
      const res = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Morning Surfcasting at Dar Bouazza',
          spotName: 'Dar Bouazza Reef',
          latitude: 33.52,
          longitude: -7.81,
          startTime: new Date().toISOString(),
          waterTemperature: 18.2,
          notes: 'High wave foam, gentle wind.',
        });

      expect(res.status).toBe(201);
      expect(res.body.id).toBeDefined();
      expect(res.body.spotName).toBe('Dar Bouazza Reef');
      sessionId = res.body.id;
    });

    it('POST /api/v1/journal/catches adds a catch to the session', async () => {
      const res = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${token}`)
        .send({
          sessionId,
          speciesName: 'European Seabass (Loubina)',
          weightKg: 2.4,
          lengthCm: 58,
          baitUsed: 'Live Sardine',
          depthMeters: 3.5,
          notes: 'Caught in the shore break.',
        });

      expect(res.status).toBe(201);
      expect(res.body.id).toBeDefined();
      expect(res.body.speciesName).toBe('European Seabass (Loubina)');
    });

    it('GET /api/v1/journal/sessions/:id returns session with catches', async () => {
      const res = await request(app)
        .get(`/api/v1/journal/sessions/${sessionId}`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(sessionId);
      expect(res.body.catches.length).toBe(1);
      expect(res.body.catches[0].speciesName).toBe('European Seabass (Loubina)');
    });

    it('GET /api/v1/journal/catches returns all catches for user', async () => {
      const res = await request(app)
        .get('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.catches.length).toBe(1);
    });
  });

  describe('AI Assistant API (/api/v1/ai)', () => {
    it('POST /api/v1/ai/fishing-assistant provides expert advice and gear recommendations', async () => {
      const res = await request(app).post('/api/v1/ai/fishing-assistant').send({
        query: 'What is the best bait for catching Loubina in Casablanca?',
        context: {
          targetSpecies: 'European Seabass',
          tide: 'Rising',
        },
      });

      expect(res.status).toBe(200);
      expect(res.body.answer).toBeDefined();
      expect(res.body.tips.length).toBeGreaterThan(0);
      expect(res.body.recommendedGear).toBeDefined();
    });
  });

  describe('Encyclopedia API (/api/v1/encyclopedia)', () => {
    it('GET /api/v1/encyclopedia/species returns seeded Moroccan species', async () => {
      const res = await request(app).get('/api/v1/encyclopedia/species');
      expect(res.status).toBe(200);
      expect(res.body.count).toBeGreaterThanOrEqual(5);
      expect(res.body.species[0].moroccanName).toBeDefined();
    });

    it('GET /api/v1/encyclopedia/knots returns fishing knots instructions', async () => {
      const res = await request(app).get('/api/v1/encyclopedia/knots');
      expect(res.status).toBe(200);
      expect(res.body.count).toBeGreaterThanOrEqual(3);
      expect(res.body.knots[0].instructions.length).toBeGreaterThan(0);
    });

    it('GET /api/v1/encyclopedia/species/:id returns specific species details', async () => {
      const res = await request(app).get('/api/v1/encyclopedia/species/sea-bass');
      expect(res.status).toBe(200);
      expect(res.body.commonName).toBe('European Seabass');
    });

    it('GET /api/v1/encyclopedia/species/unknown returns 404', async () => {
      const res = await request(app).get('/api/v1/encyclopedia/species/non-existent-fish');
      expect(res.status).toBe(404);
    });

    it('GET /api/v1/encyclopedia/species accepts all documented categories', async () => {
      for (const category of ['rock', 'beach', 'pelagic', 'deep_sea']) {
        const res = await request(app).get(`/api/v1/encyclopedia/species?category=${category}`);
        expect(res.status, `Expected 200 for category=${category}`).toBe(200);
        expect(Array.isArray(res.body.species)).toBe(true);
        for (const sp of res.body.species) {
          expect(sp.category).toBe(category);
        }
      }
    });

    it('GET /api/v1/encyclopedia/species rejects invalid, empty, padded, uppercase, and repeated categories', async () => {
      const invalidQueries = [
        'category=unknown',
        'category=',
        'category=%20',
        'category=%20rock%20',
        'category=Rock',
        'category=rock&category=beach',
      ];

      for (const query of invalidQueries) {
        const res = await request(app).get(`/api/v1/encyclopedia/species?${query}`);
        expect(res.status, `Expected 400 for query ?${query}`).toBe(400);
        expect(res.body.error).toBe('Validation failed');
      }
    });
  });
});
