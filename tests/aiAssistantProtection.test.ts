import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createApp } from '../src/app';
import { setDatabaseForTesting, closeDatabase } from '../src/data/database';
import { aiAdvisorSchema, createAiRouter } from '../src/routes/aiRoutes';
import {
  AI_ASSISTANT_RATE_LIMIT_MAX,
  AI_ASSISTANT_RATE_LIMIT_WINDOW_MS,
  createAiAssistantRateLimiter,
} from '../src/middlewares/rateLimiter';
import { AiAssistantService } from '../src/services/aiAssistantService';
import { errorHandler } from '../src/middlewares/errorHandler';
import { config } from '../src/config';

describe('AI Fishing Assistant Abuse Protection (P2.12-T2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Production createApp() rate limit & anonymous Android compatibility', () => {
    let app: express.Express;

    beforeEach(() => {
      const db = new Database(':memory:');
      setDatabaseForTesting(db);
      app = createApp();
    });

    afterEach(() => {
      closeDatabase();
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
  });

  describe('Zod payload validation & AI service non-invocation guard', () => {
    let isolatedApp: express.Express;

    beforeEach(() => {
      isolatedApp = express();
      isolatedApp.use(express.json());
      isolatedApp.use('/api/v1/ai', createAiRouter(createAiAssistantRateLimiter({ max: 100 })));
      isolatedApp.use(errorHandler);
    });

    it('rejects query below 2 characters or above 2,000 characters without invoking AiAssistantService', async () => {
      const spy = vi.spyOn(AiAssistantService, 'askAdvisor');

      const emptyRes = await request(isolatedApp)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: '' });
      expect(emptyRes.status).toBe(400);
      expect(emptyRes.body.error).toBe('Validation failed');

      const shortRes = await request(isolatedApp)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'a' });
      expect(shortRes.status).toBe(400);
      expect(shortRes.body.error).toBe('Validation failed');

      const oversizedRes = await request(isolatedApp)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'q'.repeat(2001) });
      expect(oversizedRes.status).toBe(400);
      expect(oversizedRes.body.error).toBe('Validation failed');

      expect(spy).not.toHaveBeenCalled();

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
  });
});
