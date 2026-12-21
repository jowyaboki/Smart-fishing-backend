import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createApp } from '../src/app';
import { setDatabaseForTesting, closeDatabase } from '../src/data/database';
import { aiAdvisorSchema, createAiRouter } from '../src/routes/aiRoutes';
import {
  AI_ASSISTANT_RATE_LIMIT_MAX,
  AI_ASSISTANT_RATE_LIMIT_WINDOW_MS,
  AI_ASSISTANT_UNKNOWN_IP_KEY,
  aiAssistantRateLimiter,
  createAiAssistantRateLimiter,
} from '../src/middlewares/rateLimiter';
import { AiAssistantService, GEMINI_ENDPOINT_URL } from '../src/services/aiAssistantService';
import { errorHandler } from '../src/middlewares/errorHandler';
import { config } from '../src/config';

describe('AI Fishing Assistant Abuse Protection (P2.12-T2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Production createApp() rate limit & anonymous Android compatibility', () => {
    let app: express.Express;

    const resetProductionSingletonForLocalhost = async () => {
      await Promise.resolve(aiAssistantRateLimiter.resetKey(ipKeyGenerator('127.0.0.1')));
      await Promise.resolve(aiAssistantRateLimiter.resetKey(ipKeyGenerator('::1')));
    };

    beforeEach(async () => {
      await resetProductionSingletonForLocalhost();
      const db = new Database(':memory:');
      setDatabaseForTesting(db);
      app = createApp();
    });

    afterEach(async () => {
      closeDatabase();
      await resetProductionSingletonForLocalhost();
    });

    it('accepts valid anonymous requests below the 10-request limit and returns HTTP 429 once exceeded', async () => {
      expect(AI_ASSISTANT_RATE_LIMIT_WINDOW_MS).toBe(15 * 60 * 1000);
      expect(AI_ASSISTANT_RATE_LIMIT_MAX).toBe(10);

      for (let i = 0; i < AI_ASSISTANT_RATE_LIMIT_MAX; i++) {
        const res = await request(app)
          .post('/api/v1/ai/fishing-assistant')
          .send({
            query: 'Best bait for Loubina near Casablanca?',
            context: {
              location: { latitude: 33.58, longitude: -7.61, name: 'Casablanca' },
              targetSpecies: 'European Seabass',
              tide: 'Rising',
              weather: 'Light onshore breeze',
            },
          });

        expect(res.status).toBe(200);
        expect(res.headers['ratelimit-limit']).toBe(String(AI_ASSISTANT_RATE_LIMIT_MAX));
        expect(res.body.answer).toBeDefined();
        expect(Array.isArray(res.body.tips)).toBe(true);
        expect(res.body.source).toBe('rule_engine');
      }

      const spy = vi.spyOn(AiAssistantService, 'askAdvisor');

      const blockedRes = await request(app)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'Should be rate limited now' });

      expect(blockedRes.status).toBe(429);
      expect(blockedRes.body).toEqual({
        error: 'Too many AI fishing assistant requests from this IP, please try again after 15 minutes',
      });
      expect(spy).not.toHaveBeenCalled();
    });

    it('starts with an isolated quota across createApp() tests regardless of execution order', async () => {
      const res = await request(app)
        .post('/api/v1/ai/fishing-assistant')
        .send({
          query: 'Tactics for Dorade Royale in Agadir',
          context: {
            location: { latitude: 30.42, longitude: -9.6, name: 'Agadir' },
            targetSpecies: 'Dorade Royale',
          },
        });

      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe(String(AI_ASSISTANT_RATE_LIMIT_MAX));
      expect(res.headers['ratelimit-remaining']).toBe(String(AI_ASSISTANT_RATE_LIMIT_MAX - 1));
      expect(res.body.source).toBe('rule_engine');
    });
  });

  describe('Per-IP quota isolation and IPv6-safe handling', () => {
    it('maintains independent quotas for different client IPs (IPv4 and IPv6) and enforces /56 IPv6 subnet grouping', async () => {
      const proxyApp = express();
      proxyApp.set('trust proxy', 1);
      proxyApp.use(express.json());
      proxyApp.use('/api/v1/ai', createAiRouter(createAiAssistantRateLimiter()));
      proxyApp.use(errorHandler);

      // Exhaust IP 1 (IPv4)
      for (let i = 0; i < AI_ASSISTANT_RATE_LIMIT_MAX; i++) {
        const res = await request(proxyApp)
          .post('/api/v1/ai/fishing-assistant')
          .set('X-Forwarded-For', '203.0.113.10')
          .send({ query: 'Loubina tide advice' });
        expect(res.status).toBe(200);
      }

      const blockedIp1 = await request(proxyApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({ query: 'Loubina tide advice' });
      expect(blockedIp1.status).toBe(429);

      // Different IPv4 client has an independent quota
      const allowedIp2 = await request(proxyApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '203.0.113.11')
        .send({ query: 'Sar bait advice' });
      expect(allowedIp2.status).toBe(200);

      // Exhaust IPv6 /56 subnet A
      for (let i = 0; i < AI_ASSISTANT_RATE_LIMIT_MAX; i++) {
        const res = await request(proxyApp)
          .post('/api/v1/ai/fishing-assistant')
          .set('X-Forwarded-For', '2001:db8:aaaa:100::1')
          .send({ query: 'Courbine Dakhla advice' });
        expect(res.status).toBe(200);
      }

      // Another address in the same IPv6 /56 subnet shares the quota (IPv6-safe subnet protection)
      const sameSubnetBlocked = await request(proxyApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '2001:db8:aaaa:1ff::99')
        .send({ query: 'Courbine Dakhla advice' });
      expect(sameSubnetBlocked.status).toBe(429);

      // Distinct IPv6 /56 subnet B has an independent quota
      const otherIpv6Subnet = await request(proxyApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '2001:db8:bbbb:100::1')
        .send({ query: 'Dorade Royale advice' });
      expect(otherIpv6Subnet.status).toBe(200);
    });

    it('normalizes IPv4/IPv6 localhost keys identically to express-rate-limit and resets ::1 via ::/56', async () => {
      expect(ipKeyGenerator('127.0.0.1')).toBe('127.0.0.1');
      expect(ipKeyGenerator('::ffff:127.0.0.1')).toBe('127.0.0.1');
      expect(ipKeyGenerator('::1')).toBe('::/56');

      const limiter = createAiAssistantRateLimiter({ max: 1 });
      const loopbackApp = express();
      loopbackApp.set('trust proxy', 1);
      loopbackApp.use(express.json());
      loopbackApp.use('/api/v1/ai', createAiRouter(limiter));
      loopbackApp.use(errorHandler);

      // IPv4-mapped IPv6 loopback (::ffff:127.0.0.1) shares the 127.0.0.1 bucket
      const mappedRes = await request(loopbackApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '::ffff:127.0.0.1')
        .send({ query: 'Loubina tide advice' });
      expect(mappedRes.status).toBe(200);

      const ipv4Blocked = await request(loopbackApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '127.0.0.1')
        .send({ query: 'Loubina tide advice' });
      expect(ipv4Blocked.status).toBe(429);

      // IPv6 loopback (::1) uses an independent bucket stored under ::/56
      const ipv6Allowed = await request(loopbackApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '::1')
        .send({ query: 'Sar bait advice' });
      expect(ipv6Allowed.status).toBe(200);

      const ipv6Blocked = await request(loopbackApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '::1')
        .send({ query: 'Sar bait advice' });
      expect(ipv6Blocked.status).toBe(429);

      // Raw '::1' does not match the normalized stored key '::/56'
      await Promise.resolve(limiter.resetKey('::1'));
      const stillBlockedAfterRawReset = await request(loopbackApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '::1')
        .send({ query: 'Sar bait advice' });
      expect(stillBlockedAfterRawReset.status).toBe(429);

      // Resetting the normalized key '::/56' clears the IPv6 loopback counter
      await Promise.resolve(limiter.resetKey(ipKeyGenerator('::1')));
      const allowedAfterNormalizedReset = await request(loopbackApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '::1')
        .send({ query: 'Sar bait advice' });
      expect(allowedAfterNormalizedReset.status).toBe(200);

      // Resetting the normalized key '127.0.0.1' clears the IPv4 loopback counter
      await Promise.resolve(limiter.resetKey(ipKeyGenerator('127.0.0.1')));
      const ipv4AllowedAfterReset = await request(loopbackApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '127.0.0.1')
        .send({ query: 'Loubina tide advice' });
      expect(ipv4AllowedAfterReset.status).toBe(200);
    });

    it('respects trustProxy=false by ignoring spoofed X-Forwarded-For headers', async () => {
      const noProxyApp = express();
      noProxyApp.set('trust proxy', false);
      noProxyApp.use(express.json());
      noProxyApp.use('/api/v1/ai', createAiRouter(createAiAssistantRateLimiter({ max: 2 })));
      noProxyApp.use(errorHandler);

      const r1 = await request(noProxyApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '198.51.100.1')
        .send({ query: 'Valid query one' });
      expect(r1.status).toBe(200);

      const r2 = await request(noProxyApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '198.51.100.2')
        .send({ query: 'Valid query two' });
      expect(r2.status).toBe(200);

      const r3 = await request(noProxyApp)
        .post('/api/v1/ai/fishing-assistant')
        .set('X-Forwarded-For', '198.51.100.3')
        .send({ query: 'Valid query three' });
      expect(r3.status).toBe(429);
    });

    it('uses a distinct deterministic bucket when client IP is absent without sharing localhost quota', async () => {
      expect(AI_ASSISTANT_UNKNOWN_IP_KEY).not.toBe('127.0.0.1');

      const createMissingIpTestApp = (max: number) => {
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
        testApp.use('/api/v1/ai', createAiRouter(createAiAssistantRateLimiter({ max })));
        testApp.use(errorHandler);
        return testApp;
      };

      const appA = createMissingIpTestApp(2);

      // Missing-IP requests still get rate limited under their own deterministic bucket
      const missing1 = await request(appA)
        .post('/api/v1/ai/fishing-assistant')
        .set('x-simulate-missing-ip', '1')
        .send({ query: 'Missing IP query 1' });
      expect(missing1.status).toBe(200);

      const missing2 = await request(appA)
        .post('/api/v1/ai/fishing-assistant')
        .set('x-simulate-missing-ip', '1')
        .send({ query: 'Missing IP query 2' });
      expect(missing2.status).toBe(200);

      const missingBlocked = await request(appA)
        .post('/api/v1/ai/fishing-assistant')
        .set('x-simulate-missing-ip', '1')
        .send({ query: 'Missing IP query 3' });
      expect(missingBlocked.status).toBe(429);

      // Localhost bucket remains unaffected by exhausted missing-IP bucket
      const localhostAllowed = await request(appA)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'Localhost query after missing IP exhaustion' });
      expect(localhostAllowed.status).toBe(200);

      // Conversely, exhausting localhost does not exhaust the missing-IP bucket
      const appB = createMissingIpTestApp(1);
      const localOk = await request(appB)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'Localhost query 1' });
      expect(localOk.status).toBe(200);

      const localBlocked = await request(appB)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'Localhost query 2' });
      expect(localBlocked.status).toBe(429);

      const missingStillAllowed = await request(appB)
        .post('/api/v1/ai/fishing-assistant')
        .set('x-simulate-missing-ip', '1')
        .send({ query: 'Missing IP still allowed' });
      expect(missingStillAllowed.status).toBe(200);
    });
  });

  describe('Zod payload validation & AI service non-invocation guard', () => {
    let isolatedApp: express.Express;

    beforeEach(() => {
      isolatedApp = express();
      isolatedApp.use(express.json());
      isolatedApp.use('/api/v1/ai', createAiRouter(createAiAssistantRateLimiter({ max: 100 })));
      isolatedApp.use(errorHandler);
    });

    it('trims query and rejects empty, whitespace-only, short (<2), and oversized (>2000) queries without invoking AiAssistantService', async () => {
      const spy = vi.spyOn(AiAssistantService, 'askAdvisor');

      const rejectedQueries = ['', ' ', '     ', ' a ', 'q'.repeat(2001)];
      for (const badQuery of rejectedQueries) {
        const res = await request(isolatedApp)
          .post('/api/v1/ai/fishing-assistant')
          .send({ query: badQuery });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Validation failed');
      }

      expect(spy).not.toHaveBeenCalled();

      // Whitespace around a valid query is trimmed before reaching the service
      const paddedRes = await request(isolatedApp)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: '  ok  ' });
      expect(paddedRes.status).toBe(200);
      expect(spy).toHaveBeenCalledWith({ query: 'ok' });

      // Exact boundary lengths (2 and 2000) are accepted
      const minBoundaryRes = await request(isolatedApp)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'ok' });
      expect(minBoundaryRes.status).toBe(200);

      const maxBoundaryRes = await request(isolatedApp)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'q'.repeat(2000) });
      expect(maxBoundaryRes.status).toBe(200);
    });

    it('rejects unexpected properties at root, context, and location via strict Zod schemas while accepting valid Android payloads', async () => {
      const spy = vi.spyOn(AiAssistantService, 'askAdvisor');

      const unexpectedPropertyPayloads = [
        {
          query: 'Best bait for Loubina?',
          unexpectedRootField: 'should-fail',
        },
        {
          query: 'Best bait for Loubina?',
          context: {
            targetSpecies: 'Loubina',
            unexpectedContextField: 'should-fail',
          },
        },
        {
          query: 'Best bait for Loubina?',
          context: {
            location: {
              latitude: 33.58,
              longitude: -7.61,
              name: 'Casablanca',
              unexpectedLocationField: 42,
            },
          },
        },
      ];

      for (const payload of unexpectedPropertyPayloads) {
        const res = await request(isolatedApp)
          .post('/api/v1/ai/fishing-assistant')
          .send(payload);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Validation failed');
      }

      expect(spy).not.toHaveBeenCalled();

      const validAndroidPayload = {
        query: 'Best rig for Loubina in Casablanca?',
        context: {
          location: { latitude: 33.58, longitude: -7.61, name: 'Casablanca' },
          targetSpecies: 'European Seabass',
          tide: 'Rising',
          weather: 'Light onshore breeze',
        },
      };

      const validRes = await request(isolatedApp)
        .post('/api/v1/ai/fishing-assistant')
        .send(validAndroidPayload);
      expect(validRes.status).toBe(200);
      expect(validRes.body.source).toBe('rule_engine');
      expect(spy).toHaveBeenCalledWith(validAndroidPayload);
    });

    it('rejects NaN, Infinity, -Infinity, and out-of-range coordinates without invoking AiAssistantService', async () => {
      // Direct schema verification for JS NaN, Infinity, -Infinity
      for (const badNum of [NaN, Infinity, -Infinity]) {
        const latCheck = aiAdvisorSchema.safeParse({
          query: 'Valid query',
          context: { location: { latitude: badNum, longitude: -7.6 } },
        });
        expect(latCheck.success).toBe(false);

        const lonCheck = aiAdvisorSchema.safeParse({
          query: 'Valid query',
          context: { location: { latitude: 33.5, longitude: badNum } },
        });
        expect(lonCheck.success).toBe(false);
      }

      const spy = vi.spyOn(AiAssistantService, 'askAdvisor');

      const invalidCoordsPayloads = [
        { query: 'Valid query', context: { location: { latitude: -90.001, longitude: 0 } } },
        { query: 'Valid query', context: { location: { latitude: 90.001, longitude: 0 } } },
        { query: 'Valid query', context: { location: { latitude: 0, longitude: -180.001 } } },
        { query: 'Valid query', context: { location: { latitude: 0, longitude: 180.001 } } },
        { query: 'Valid query', context: { location: { latitude: 'NaN', longitude: 0 } } },
        { query: 'Valid query', context: { location: { latitude: 33.5, longitude: null } } },
      ];

      for (const payload of invalidCoordsPayloads) {
        const res = await request(isolatedApp)
          .post('/api/v1/ai/fishing-assistant')
          .send(payload);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Validation failed');
      }

      expect(spy).not.toHaveBeenCalled();

      // Exact coordinate bounds [-90, 90] and [-180, 180] are accepted
      const minBounds = await request(isolatedApp)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'South pole cast', context: { location: { latitude: -90, longitude: -180 } } });
      expect(minBounds.status).toBe(200);

      const maxBounds = await request(isolatedApp)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'North pole cast', context: { location: { latitude: 90, longitude: 180 } } });
      expect(maxBounds.status).toBe(200);
    });

    it('rejects every oversized context text field without invoking AiAssistantService', async () => {
      const spy = vi.spyOn(AiAssistantService, 'askAdvisor');

      const oversizedCases = [
        {
          query: 'Valid query',
          context: { location: { latitude: 33.5, longitude: -7.6, name: 'n'.repeat(121) } },
        },
        {
          query: 'Valid query',
          context: { targetSpecies: 's'.repeat(121) },
        },
        {
          query: 'Valid query',
          context: { tide: 't'.repeat(201) },
        },
        {
          query: 'Valid query',
          context: { weather: 'w'.repeat(201) },
        },
      ];

      for (const payload of oversizedCases) {
        const res = await request(isolatedApp)
          .post('/api/v1/ai/fishing-assistant')
          .send(payload);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Validation failed');
      }

      expect(spy).not.toHaveBeenCalled();

      // Exact max boundary context text fields are accepted
      const maxContextRes = await request(isolatedApp)
        .post('/api/v1/ai/fishing-assistant')
        .send({
          query: 'Valid query',
          context: {
            location: { latitude: 33.5, longitude: -7.6, name: 'n'.repeat(120) },
            targetSpecies: 's'.repeat(120),
            tide: 't'.repeat(200),
            weather: 'w'.repeat(200),
          },
        });
      expect(maxContextRes.status).toBe(200);
    });
  });

  describe('Gemini and rule-engine response contract preservation', () => {
    let isolatedApp: express.Express;

    beforeEach(() => {
      isolatedApp = express();
      isolatedApp.use(express.json());
      isolatedApp.use('/api/v1/ai', createAiRouter(createAiAssistantRateLimiter({ max: 20 })));
      isolatedApp.use(errorHandler);
    });

    it('preserves Gemini response contract (source: "gemini") and graceful fallback to rule_engine', async () => {
      const originalKey = config.geminiApiKey;
      try {
        config.geminiApiKey = 'test-gemini-key-for-mock';

        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ text: 'Try live sardine along rocky channels at rising tide.' }],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );

        const geminiRes = await request(isolatedApp)
          .post('/api/v1/ai/fishing-assistant')
          .send({
            query: 'What is best for Loubina in Rabat?',
            context: { targetSpecies: 'Loubina', tide: 'Rising' },
          });

        expect(geminiRes.status).toBe(200);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(geminiRes.body).toEqual({
          answer: 'Try live sardine along rocky channels at rising tide.',
          tips: [
            'Time your cast 2 hours before high tide for peak strike rates.',
            'Use fresh local Moroccan sardine or ragworm for best results.',
          ],
          source: 'gemini',
        });

        // Simulate Gemini upstream failure -> fallback to local rule_engine
        fetchSpy.mockResolvedValueOnce(new Response('Upstream error', { status: 503 }));

        const fallbackRes = await request(isolatedApp)
          .post('/api/v1/ai/fishing-assistant')
          .send({
            query: 'How to catch Sar in Safi?',
            context: { targetSpecies: 'Sar', weather: 'Moderate swell' },
          });

        expect(fallbackRes.status).toBe(200);
        expect(fallbackRes.body.source).toBe('rule_engine');
        expect(fallbackRes.body.answer).toContain('Sar (White Seabream)');
        expect(Array.isArray(fallbackRes.body.tips)).toBe(true);
        expect(fallbackRes.body.recommendedGear).toBeDefined();
        expect(fallbackRes.body.safetyNotice).toBeDefined();
      } finally {
        config.geminiApiKey = originalKey;
      }
    });

    it('falls back deterministically to rule_engine on Gemini TimeoutError or AbortError without waiting 5 seconds', async () => {
      const originalKey = config.geminiApiKey;
      try {
        config.geminiApiKey = 'test-gemini-key-for-timeout-mock';

        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
          .mockRejectedValueOnce(new DOMException('The operation was aborted.', 'AbortError'));

        const timeoutRes = await request(isolatedApp)
          .post('/api/v1/ai/fishing-assistant')
          .send({
            query: 'Best bait for Loubina during swell?',
            context: { targetSpecies: 'Loubina', tide: 'Rising' },
          });

        expect(timeoutRes.status).toBe(200);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
        expect(timeoutRes.body.source).toBe('rule_engine');
        expect(timeoutRes.body.answer).toContain('Loubina');
        expect(Array.isArray(timeoutRes.body.tips)).toBe(true);
        expect(timeoutRes.body.recommendedGear).toBeDefined();
        expect(timeoutRes.body.safetyNotice).toBeDefined();

        const abortRes = await request(isolatedApp)
          .post('/api/v1/ai/fishing-assistant')
          .send({
            query: 'How to catch Courbine in Dakhla?',
            context: { targetSpecies: 'Courbine', weather: 'Clear night' },
          });

        expect(abortRes.status).toBe(200);
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal);
        expect(abortRes.body.source).toBe('rule_engine');
        expect(abortRes.body.answer).toContain('Courbine');
        expect(Array.isArray(abortRes.body.tips)).toBe(true);
        expect(abortRes.body.recommendedGear).toBeDefined();
        expect(abortRes.body.safetyNotice).toBeDefined();
      } finally {
        config.geminiApiKey = originalKey;
      }
    });

    it('configures AbortSignal.timeout(5000) and falls back when the signal aborts', async () => {
      const originalKey = config.geminiApiKey;
      try {
        config.geminiApiKey = 'test-gemini-key-for-signal-abort';

        const controller = new AbortController();
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);

        let capturedSignal: AbortSignal | null | undefined;
        let abortListenerFired = false;

        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
          capturedSignal = init?.signal;
          return new Promise<Response>((_resolve, reject) => {
            capturedSignal?.addEventListener(
              'abort',
              () => {
                abortListenerFired = true;
                reject(capturedSignal?.reason);
              },
              { once: true }
            );
            queueMicrotask(() => {
              controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
            });
          });
        });

        const res = await request(isolatedApp)
          .post('/api/v1/ai/fishing-assistant')
          .send({
            query: 'Best bait for Loubina during swell?',
            context: { targetSpecies: 'Loubina', tide: 'Rising' },
          });

        expect(res.status).toBe(200);
        expect(timeoutSpy).toHaveBeenCalledTimes(1);
        expect(timeoutSpy).toHaveBeenCalledWith(5000);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(capturedSignal).toBe(controller.signal);
        expect(abortListenerFired).toBe(true);
        expect(controller.signal.aborted).toBe(true);
        expect(controller.signal.reason).toBeInstanceOf(DOMException);
        expect((controller.signal.reason as DOMException).name).toBe('TimeoutError');
        expect(res.body.source).toBe('rule_engine');
        expect(res.body.answer).toContain('Loubina');
        expect(Array.isArray(res.body.tips)).toBe(true);
        expect(res.body.recommendedGear).toBeDefined();
        expect(res.body.safetyNotice).toBeDefined();
      } finally {
        config.geminiApiKey = originalKey;
      }
    });
  });

  describe('Gemini API key header migration & safe logging (P2.13-T5)', () => {
    const FAKE_SECRET = 'TEST_GEMINI_SECRET_NEVER_LOG';
    let isolatedApp: express.Express;

    beforeEach(() => {
      isolatedApp = express();
      isolatedApp.use(express.json());
      isolatedApp.use('/api/v1/ai', createAiRouter(createAiAssistantRateLimiter({ max: 50 })));
      isolatedApp.use(errorHandler);
    });

    it('sends the API key exclusively in the x-goog-api-key header and never in URL, query string, body, or response', async () => {
      const originalKey = config.geminiApiKey;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      try {
        config.geminiApiKey = FAKE_SECRET;

        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              candidates: [
                { content: { parts: [{ text: 'Target rocky ledges on a rising tide.' }] } },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );

        const res = await request(isolatedApp)
          .post('/api/v1/ai/fishing-assistant')
          .send({
            query: 'Best tactic for Loubina in Tangier?',
            context: { targetSpecies: 'Loubina', tide: 'Rising' },
          });

        expect(res.status).toBe(200);
        expect(res.body.source).toBe('gemini');
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        const [calledUrl, init] = fetchSpy.mock.calls[0];
        const urlString = String(calledUrl);
        expect(urlString).toBe(GEMINI_ENDPOINT_URL);
        expect(urlString).not.toContain('?');
        expect(urlString).not.toContain('key=');
        expect(urlString).not.toContain(FAKE_SECRET);

        const parsedUrl = new URL(urlString);
        expect(parsedUrl.search).toBe('');
        expect(parsedUrl.searchParams.has('key')).toBe(false);

        const headers = new Headers(init?.headers);
        expect(headers.get('x-goog-api-key')).toBe(FAKE_SECRET);
        expect(headers.get('content-type')).toBe('application/json');

        expect(typeof init?.body).toBe('string');
        expect(String(init?.body)).not.toContain(FAKE_SECRET);

        expect(JSON.stringify(res.body)).not.toContain(FAKE_SECRET);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(logSpy).not.toHaveBeenCalled();
      } finally {
        config.geminiApiKey = originalKey;
      }
    });

    it('skips external fetch when API key is empty or whitespace-only and falls back to rule_engine', async () => {
      const originalKey = config.geminiApiKey;
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        for (const blankKey of ['', '   ', '\t\n']) {
          config.geminiApiKey = blankKey;

          const res = await request(isolatedApp)
            .post('/api/v1/ai/fishing-assistant')
            .send({ query: 'Best bait for Sar near Agadir?' });

          expect(res.status).toBe(200);
          expect(res.body.source).toBe('rule_engine');
          expect(res.body.answer).toContain('Sar');
        }

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        config.geminiApiKey = originalKey;
      }
    });

    it('normalizes provider errors (401, 403, 429, 500, timeout, network+secret URL, bad JSON, invalid shape) without leaking secret in logs or HTTP response', async () => {
      const originalKey = config.geminiApiKey;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const scenarios: Array<{
        name: string;
        setupMock: () => void;
        expectedCategory: string;
        expectedStatus?: number;
        expectedTimedOut: boolean;
      }> = [
        {
          name: 'HTTP 401',
          setupMock: () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
              new Response(`Unauthorized key=${FAKE_SECRET}`, { status: 401 })
            );
          },
          expectedCategory: 'auth_unauthorized',
          expectedStatus: 401,
          expectedTimedOut: false,
        },
        {
          name: 'HTTP 403',
          setupMock: () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
              new Response(`Forbidden key=${FAKE_SECRET}`, { status: 403 })
            );
          },
          expectedCategory: 'auth_forbidden',
          expectedStatus: 403,
          expectedTimedOut: false,
        },
        {
          name: 'HTTP 429',
          setupMock: () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
              new Response(`Quota exceeded ${FAKE_SECRET}`, { status: 429 })
            );
          },
          expectedCategory: 'rate_limited',
          expectedStatus: 429,
          expectedTimedOut: false,
        },
        {
          name: 'HTTP 500',
          setupMock: () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
              new Response(`Server error ${FAKE_SECRET}`, { status: 500 })
            );
          },
          expectedCategory: 'upstream_server_error',
          expectedStatus: 500,
          expectedTimedOut: false,
        },
        {
          name: 'Timeout',
          setupMock: () => {
            vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
              new DOMException(`Timeout calling ?key=${FAKE_SECRET}`, 'TimeoutError')
            );
          },
          expectedCategory: 'timeout',
          expectedTimedOut: true,
        },
        {
          name: 'Network error containing secret URL',
          setupMock: () => {
            vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
              new TypeError(
                `fetch failed: ${GEMINI_ENDPOINT_URL}?key=${FAKE_SECRET}`
              )
            );
          },
          expectedCategory: 'network_error',
          expectedTimedOut: false,
        },
        {
          name: 'JSON parse error',
          setupMock: () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
              new Response(`not-valid-json ${FAKE_SECRET}`, {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              })
            );
          },
          expectedCategory: 'invalid_json',
          expectedStatus: 200,
          expectedTimedOut: false,
        },
        {
          name: 'Invalid JSON response shape (null)',
          setupMock: () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
              new Response('null', {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              })
            );
          },
          expectedCategory: 'invalid_response',
          expectedStatus: 200,
          expectedTimedOut: false,
        },
        {
          name: 'Invalid JSON response shape (empty/non-string text)',
          setupMock: () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
              new Response(
                JSON.stringify({
                  candidates: [{ content: { parts: [{ text: '   ' }] } }],
                  debugEcho: FAKE_SECRET,
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )
            );
          },
          expectedCategory: 'invalid_response',
          expectedStatus: 200,
          expectedTimedOut: false,
        },
      ];

      try {
        config.geminiApiKey = FAKE_SECRET;

        for (const scenario of scenarios) {
          warnSpy.mockClear();
          errorSpy.mockClear();
          logSpy.mockClear();
          scenario.setupMock();

          const res = await request(isolatedApp)
            .post('/api/v1/ai/fishing-assistant')
            .send({
              query: 'Best bait for Loubina in Casablanca?',
              context: { targetSpecies: 'Loubina' },
            });

          expect(res.status, scenario.name).toBe(200);
          expect(res.body.source, scenario.name).toBe('rule_engine');
          expect(res.body.stack, scenario.name).toBeUndefined();
          expect(JSON.stringify(res.body), scenario.name).not.toContain(FAKE_SECRET);

          expect(warnSpy, scenario.name).toHaveBeenCalledTimes(1);
          const expectedLog: Record<string, unknown> = {
            provider: 'gemini',
            category: scenario.expectedCategory,
            timedOut: scenario.expectedTimedOut,
          };
          if (scenario.expectedStatus !== undefined) {
            expectedLog.status = scenario.expectedStatus;
          }
          expect(warnSpy, scenario.name).toHaveBeenCalledWith('[AI_PROVIDER_WARNING]', expectedLog);

          const allLoggedText = JSON.stringify([
            ...warnSpy.mock.calls,
            ...errorSpy.mock.calls,
            ...logSpy.mock.calls,
          ]);
          expect(allLoggedText, scenario.name).not.toContain(FAKE_SECRET);
          expect(allLoggedText, scenario.name).not.toContain('generativelanguage.googleapis.com');
          expect(allLoggedText, scenario.name).not.toContain('x-goog-api-key');
          expect(allLoggedText, scenario.name).not.toContain('Best bait for Loubina');
        }
      } finally {
        config.geminiApiKey = originalKey;
      }
    });
  });
});
