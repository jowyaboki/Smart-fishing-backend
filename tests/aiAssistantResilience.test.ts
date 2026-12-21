import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { config } from '../src/config';
import {
  AiAssistantService,
  GEMINI_CIRCUIT_COOLDOWN_MS,
  GEMINI_CIRCUIT_FAILURE_THRESHOLD,
  GEMINI_ENDPOINT_URL,
  GEMINI_MAX_HALF_OPEN_PROBES,
  GEMINI_MAX_RETRY_AFTER_MS,
  MAX_GEMINI_RESPONSE_BYTES,
  configureGeminiResilienceForTesting,
  getGeminiCircuitMetrics,
  resetGeminiResilience,
} from '../src/services/aiAssistantService';
import {
  GeminiCircuitBreaker,
  GeminiCircuitOpenError,
  GeminiHttpError,
  GeminiInvalidResponseError,
  GeminiJsonParseError,
  GeminiResponseTooLargeError,
  classifyGeminiFailure,
  parseGeminiRetryAfterHeader,
  readBoundedGeminiJsonResponse,
} from '../src/services/geminiResilience';
import { CircuitBreaker } from '../src/services/marine/resilience/circuitBreaker';
import { MarineProviderError } from '../src/domain/marineModels';
import { createAiRouter } from '../src/routes/aiRoutes';
import { createAiAssistantRateLimiter } from '../src/middlewares/rateLimiter';
import { errorHandler } from '../src/middlewares/errorHandler';

const TEST_SECRET_KEY = 'TEST_GEMINI_RESILIENCE_KEY_SECRET_NEVER_LEAK';

function makeGeminiSuccessJson(text = 'Cast near rocky channels 2h before high tide.'): string {
  return JSON.stringify({
    candidates: [{ content: { parts: [{ text }] } }],
  });
}

function makeGeminiSuccessResponse(text?: string, headers: Record<string, string> = {}): Response {
  return new Response(makeGeminiSuccessJson(text), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function makeTrackedStreamResponse(
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
  status = 200
): {
  response: Response;
  getPulledChunks: () => number;
  wasCancelled: () => boolean;
} {
  let pulledChunks = 0;
  let cancelled = false;
  let index = 0;

  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        pulledChunks++;
        controller.enqueue(chunks[index++]);
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 }
  );

  const response = new Response(stream, {
    status,
    headers,
  });

  return {
    response,
    getPulledChunks: () => pulledChunks,
    wasCancelled: () => cancelled,
  };
}

describe('Gemini HTTP Resilience (SF-P2.13-T12)', () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = config.geminiApiKey;
  let fetchGuard: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetGeminiResilience();
    config.geminiApiKey = TEST_SECRET_KEY;
    fetchGuard = vi.fn().mockRejectedValue(new Error('Unexpected real network call in Gemini resilience test'));
    globalThis.fetch = fetchGuard as unknown as typeof globalThis.fetch;
  });

  afterEach(() => {
    resetGeminiResilience();
    config.geminiApiKey = originalApiKey;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('A. Dedicated Gemini Circuit Breaker (scenarios 1–10)', () => {
    it('1. keeps circuit CLOSED on normal successful Gemini calls', async () => {
      const fetchMock = vi.fn().mockResolvedValue(makeGeminiSuccessResponse('Use fresh sardine.'));
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      const res = await AiAssistantService.askAdvisor({ query: 'Best bait for Loubina?' });

      expect(res.source).toBe('gemini');
      expect(res.answer).toBe('Use fresh sardine.');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(GEMINI_CIRCUIT_FAILURE_THRESHOLD).toBe(5);
      expect(GEMINI_MAX_HALF_OPEN_PROBES).toBe(1);
      expect(getGeminiCircuitMetrics().state).toBe('CLOSED');
      expect(getGeminiCircuitMetrics().consecutiveFailures).toBe(0);
    });

    it('2–4. opens at threshold, skips network calls while OPEN, and falls back to rule_engine', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let now = 10_000;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          failureThreshold: 3,
          cooldownMs: GEMINI_CIRCUIT_COOLDOWN_MS,
          clock: () => now,
        },
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response('Service Unavailable', { status: 503 }));
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      for (let i = 0; i < 3; i++) {
        const res = await AiAssistantService.askAdvisor({ query: 'Best bait for Loubina?' });
        expect(res.source).toBe('rule_engine');
      }

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');

      // Subsequent calls while OPEN do NOT hit fetch at all and immediately return rule_engine advice
      for (let i = 0; i < 4; i++) {
        const res = await AiAssistantService.askAdvisor({ query: 'Best bait for Loubina?' });
        expect(res.source).toBe('rule_engine');
        expect(res.answer).toContain('Loubina');
      }

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(getGeminiCircuitMetrics().totalRejections).toBe(4);
    });

    it('5 & 7. transitions deterministically to HALF_OPEN after cooldown and closes on successful probe', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let now = 50_000;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          failureThreshold: 2,
          cooldownMs: 10_000,
          clock: () => now,
        },
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('Err 1', { status: 500 }))
        .mockResolvedValueOnce(new Response('Err 2', { status: 502 }))
        .mockResolvedValueOnce(makeGeminiSuccessResponse('Recovered Gemini advice'));
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');

      now += 9_999;
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');

      now += 1;
      expect(getGeminiCircuitMetrics().state).toBe('HALF_OPEN');

      const probeRes = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(probeRes.source).toBe('gemini');
      expect(probeRes.answer).toBe('Recovered Gemini advice');
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(getGeminiCircuitMetrics().state).toBe('CLOSED');
      expect(getGeminiCircuitMetrics().consecutiveFailures).toBe(0);
    });

    it('6. allows strictly one concurrent probe in HALF_OPEN and rejects concurrent callers to rule_engine', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let now = 100_000;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          failureThreshold: 2,
          cooldownMs: 5_000,
          clock: () => now,
        },
      });

      let resolveProbe!: (res: Response) => void;
      const probePromise = new Promise<Response>((resolve) => {
        resolveProbe = resolve;
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('Err 1', { status: 503 }))
        .mockResolvedValueOnce(new Response('Err 2', { status: 503 }))
        .mockReturnValueOnce(probePromise);
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');

      now += 5_000;
      expect(getGeminiCircuitMetrics().state).toBe('HALF_OPEN');

      // Launch two concurrent calls in HALF_OPEN
      const call1 = AiAssistantService.askAdvisor({ query: 'Loubina probe 1' });
      const call2 = AiAssistantService.askAdvisor({ query: 'Loubina concurrent 2' });

      // Second concurrent call fails fast immediately via rule_engine without calling fetch
      const res2 = await call2;
      expect(res2.source).toBe('rule_engine');
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(getGeminiCircuitMetrics().totalRejections).toBe(1);

      // Resolve the single permitted probe -> closes circuit
      resolveProbe(makeGeminiSuccessResponse('Probe succeeded'));
      const res1 = await call1;
      expect(res1.source).toBe('gemini');
      expect(res1.answer).toBe('Probe succeeded');
      expect(getGeminiCircuitMetrics().state).toBe('CLOSED');
    });

    it('8. reopens immediately when HALF_OPEN probe fails', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let now = 200_000;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          failureThreshold: 2,
          cooldownMs: 5_000,
          clock: () => now,
        },
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('Err 1', { status: 500 }))
        .mockResolvedValueOnce(new Response('Err 2', { status: 500 }))
        .mockResolvedValueOnce(new Response('Probe Err', { status: 503 }));
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');

      now += 5_000;
      expect(getGeminiCircuitMetrics().state).toBe('HALF_OPEN');

      const probeRes = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(probeRes.source).toBe('rule_engine');
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');

      // Immediately rejected again without fetch
      const afterReopen = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(afterReopen.source).toBe('rule_engine');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('9. never trips circuit breaker on permanent config/auth/client/payload errors or Zod validation', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          failureThreshold: 2,
          cooldownMs: 5_000,
        },
      });

      const app = express();
      app.use(express.json());
      app.use('/api/v1/ai', createAiRouter(createAiAssistantRateLimiter({ max: 100 })));
      app.use(errorHandler);

      // Local Zod validation errors never touch Gemini circuit
      for (let i = 0; i < 4; i++) {
        const invalidRes = await request(app).post('/api/v1/ai/fishing-assistant').send({ query: '' });
        expect(invalidRes.status).toBe(400);
      }

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
        .mockResolvedValueOnce(new Response('Forbidden', { status: 403 }))
        .mockResolvedValueOnce(new Response('Bad Request', { status: 400 }))
        .mockResolvedValueOnce(new Response('Not JSON', { status: 200 }))
        .mockResolvedValueOnce(new Response('{}', { status: 200 }))
        .mockResolvedValueOnce(makeGeminiSuccessResponse('Still works'));
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      for (let i = 0; i < 5; i++) {
        const res = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
        expect(res.source).toBe('rule_engine');
      }

      expect(getGeminiCircuitMetrics().state).toBe('CLOSED');
      expect(getGeminiCircuitMetrics().consecutiveFailures).toBe(0);
      expect(getGeminiCircuitMetrics().totalFailures).toBe(0);

      const finalRes = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(finalRes.source).toBe('gemini');
      expect(finalRes.answer).toBe('Still works');
    });

    it('10. isolates Gemini circuit breaker state completely from Open-Meteo CircuitBreaker', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      configureGeminiResilienceForTesting({
        circuitBreaker: { failureThreshold: 2, cooldownMs: 30_000 },
      });

      const marineBreaker = new CircuitBreaker('open-meteo', {
        failureThreshold: 2,
        cooldownMs: 30_000,
      });

      // Trip Gemini breaker
      globalThis.fetch = vi
        .fn()
        .mockResolvedValue(new Response('Gemini down', { status: 503 })) as unknown as typeof globalThis.fetch;
      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      await AiAssistantService.askAdvisor({ query: 'Loubina?' });

      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(marineBreaker.getState()).toBe('CLOSED');

      // Reset Gemini, then trip Open-Meteo breaker -> Gemini stays CLOSED
      resetGeminiResilience();
      await expect(
        marineBreaker.execute(async () => {
          throw new MarineProviderError('Open-Meteo down', 'open-meteo', 503);
        })
      ).rejects.toBeInstanceOf(MarineProviderError);
      await expect(
        marineBreaker.execute(async () => {
          throw new MarineProviderError('Open-Meteo down', 'open-meteo', 503);
        })
      ).rejects.toBeInstanceOf(MarineProviderError);

      expect(marineBreaker.getState()).toBe('OPEN');
      expect(getGeminiCircuitMetrics().state).toBe('CLOSED');
    });
  });

  describe('B. Response size limit & controlled JSON parsing (scenarios 11–18)', () => {
    it('11 & 12. parses responses under and exactly at MAX_GEMINI_RESPONSE_BYTES, and rejects +1 byte', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const prefix = '{"candidates":[{"content":{"parts":[{"text":"';
      const suffix = '"}]}}]}';
      const exactPadLength = MAX_GEMINI_RESPONSE_BYTES - Buffer.byteLength(prefix + suffix, 'utf-8');
      expect(exactPadLength).toBeGreaterThan(0);

      const exactPayload = `${prefix}${'a'.repeat(exactPadLength)}${suffix}`;
      expect(Buffer.byteLength(exactPayload, 'utf-8')).toBe(MAX_GEMINI_RESPONSE_BYTES);

      const overPayload = `${prefix}${'a'.repeat(exactPadLength + 1)}${suffix}`;
      expect(Buffer.byteLength(overPayload, 'utf-8')).toBe(MAX_GEMINI_RESPONSE_BYTES + 1);

      const underRes = makeGeminiSuccessResponse('Small payload');
      const exactRes = new Response(exactPayload, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_GEMINI_RESPONSE_BYTES),
        },
      });
      const overRes = new Response(overPayload, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_GEMINI_RESPONSE_BYTES + 1),
        },
      });

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(underRes)
        .mockResolvedValueOnce(exactRes)
        .mockResolvedValueOnce(overRes) as unknown as typeof globalThis.fetch;

      const r1 = await AiAssistantService.askAdvisor({ query: 'Under limit' });
      expect(r1.source).toBe('gemini');

      const r2 = await AiAssistantService.askAdvisor({ query: 'Exact limit' });
      expect(r2.source).toBe('gemini');
      expect(r2.answer).toHaveLength(exactPadLength);

      const r3 = await AiAssistantService.askAdvisor({ query: 'Over limit' });
      expect(r3.source).toBe('rule_engine');
      expect(warnSpy).toHaveBeenCalledWith('[AI_PROVIDER_WARNING]', {
        provider: 'gemini',
        category: 'response_too_large',
        timedOut: false,
      });
    });

    it('13 & 14. rejects oversized Content-Length before pulling chunks or calling JSON.parse, producing typed error distinct from network_error', async () => {
      const jsonParseSpy = vi.spyOn(JSON, 'parse');
      const tracked = makeTrackedStreamResponse(
        [new TextEncoder().encode(makeGeminiSuccessJson())],
        { 'content-length': String(MAX_GEMINI_RESPONSE_BYTES + 100) }
      );

      let caught: unknown;
      try {
        await readBoundedGeminiJsonResponse(tracked.response, MAX_GEMINI_RESPONSE_BYTES);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(GeminiResponseTooLargeError);
      expect(tracked.getPulledChunks()).toBe(0);
      expect(tracked.wasCancelled()).toBe(true);
      expect(jsonParseSpy).not.toHaveBeenCalled();

      const classified = classifyGeminiFailure(caught);
      expect(classified.category).toBe('response_too_large');
      expect(classified.category).not.toBe('network_error');
    });

    it('15 & 16. enforces byte ceiling without Content-Length and cancels stream immediately on progressive overflow', async () => {
      const limit = 1024;
      configureGeminiResilienceForTesting({ maxResponseBytes: limit });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const jsonParseSpy = vi.spyOn(JSON, 'parse');

      const chunk400 = new Uint8Array(400).fill(97); // 'a'
      const tracked = makeTrackedStreamResponse([chunk400, chunk400, chunk400, chunk400]);

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(tracked.response) as unknown as typeof globalThis.fetch;

      const res = await AiAssistantService.askAdvisor({ query: 'Stream overflow' });

      expect(res.source).toBe('rule_engine');
      expect(tracked.wasCancelled()).toBe(true);
      expect(tracked.getPulledChunks()).toBe(3); // 400+400+400 = 1200 > 1024, chunk 4 never pulled
      expect(jsonParseSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith('[AI_PROVIDER_WARNING]', {
        provider: 'gemini',
        category: 'response_too_large',
        timedOut: false,
      });
    });

    it('17 & 18. handles invalid, empty, and truncated JSON with controlled errors and zero raw payload leakage', async () => {
      const sentinel = 'RAW_GEMINI_PAYLOAD_SENTINEL_88312';
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      for (const body of [`{invalid ${sentinel}`, '', '   ', '{"candidates":[{"content":{"parts":[{"text":"hi']) {
        const res = new Response(body, { status: 200 });
        await expect(readBoundedGeminiJsonResponse(res, MAX_GEMINI_RESPONSE_BYTES)).rejects.toBeInstanceOf(
          GeminiJsonParseError
        );
      }

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(`not-json ${sentinel}`, { status: 200 }))
        .mockResolvedValueOnce(new Response('', { status: 200 }))
        .mockResolvedValueOnce(new Response('{"candidates":', { status: 200 })) as unknown as typeof globalThis.fetch;

      for (let i = 0; i < 3; i++) {
        const advisorRes = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
        expect(advisorRes.source).toBe('rule_engine');
      }

      expect(warnSpy).toHaveBeenCalledTimes(3);
      for (const call of warnSpy.mock.calls) {
        expect(call[1]).toEqual({
          provider: 'gemini',
          category: 'invalid_json',
          status: 200,
          timedOut: false,
        });
      }
      const allLogs = JSON.stringify([...warnSpy.mock.calls, ...errorSpy.mock.calls]);
      expect(allLogs).not.toContain(sentinel);
    });
  });

  describe('C. Retry-After parsing, capping & CircuitBreaker propagation (scenarios 19–25)', () => {
    const fixedNow = Date.UTC(2026, 11, 21, 14, 0, 0);

    it('19–23. parses valid seconds and HTTP-dates, rejects invalid/negative values, and caps at GEMINI_MAX_RETRY_AFTER_MS', () => {
      // 19. Valid numeric seconds
      expect(parseGeminiRetryAfterHeader('45', fixedNow)).toBe(45_000);
      expect(parseGeminiRetryAfterHeader('0', fixedNow)).toBe(0);

      // 20. Valid HTTP-date formats
      expect(parseGeminiRetryAfterHeader(new Date(fixedNow + 75_000).toUTCString(), fixedNow)).toBe(75_000);
      expect(parseGeminiRetryAfterHeader('Monday, 21-Dec-26 14:01:15 GMT', fixedNow)).toBe(75_000);
      expect(parseGeminiRetryAfterHeader('Mon Dec 21 14:01:15 2026', fixedNow)).toBe(75_000);

      // 21. Invalid values
      for (const invalid of [null, undefined, '', '   ', 'abc', '1.5', '10s', 'Sun, 31 Feb 2026 14:00:00 GMT']) {
        expect(parseGeminiRetryAfterHeader(invalid, fixedNow)).toBeUndefined();
      }

      // 22. Negative values (both negative numbers and past HTTP-dates)
      expect(parseGeminiRetryAfterHeader('-10', fixedNow)).toBeUndefined();
      expect(parseGeminiRetryAfterHeader(new Date(fixedNow - 30_000).toUTCString(), fixedNow)).toBeUndefined();

      // 23. Capped at GEMINI_MAX_RETRY_AFTER_MS
      expect(GEMINI_MAX_RETRY_AFTER_MS).toBe(300_000);
      expect(parseGeminiRetryAfterHeader('999999', fixedNow)).toBe(GEMINI_MAX_RETRY_AFTER_MS);
      expect(parseGeminiRetryAfterHeader('Wed, 01 Jan 2099 00:00:00 GMT', fixedNow)).toBe(
        GEMINI_MAX_RETRY_AFTER_MS
      );
    });

    it('24. propagates bounded Retry-After from 429/5xx responses to Gemini circuit breaker without sleeping or retrying', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let now = Date.UTC(2026, 11, 21, 14, 0, 0);
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 30_000,
          maxRetryAfterMs: 180_000,
          clock: () => now,
        },
      });

      const httpDate90s = new Date(now + 90_000).toUTCString();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Too Many Requests', { status: 429, headers: { 'retry-after': httpDate90s } })
        )
        .mockResolvedValueOnce(
          new Response('Service Unavailable', { status: 503, headers: { 'retry-after': '999999' } })
        );
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      const res1 = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(res1.source).toBe('rule_engine');
      // Strictly NO retry loop
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(getGeminiCircuitMetrics().activeCooldownMs).toBe(90_000);
      expect(getGeminiCircuitMetrics().lastRetryAfterMs).toBe(90_000);

      // Still OPEN after 30s default cooldown
      now += 30_001;
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      const blocked = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(blocked.source).toBe('rule_engine');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Transitions to HALF_OPEN once 90s elapsed, then probes 503 with extreme Retry-After -> capped at 180s
      now += 59_999;
      expect(getGeminiCircuitMetrics().state).toBe('HALF_OPEN');

      const res2 = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(res2.source).toBe('rule_engine');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(getGeminiCircuitMetrics().activeCooldownMs).toBe(180_000);
    });

    it('25. uses deterministic default cooldown when Retry-After is absent or invalid', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let now = 1_000_000;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          failureThreshold: 1,
          cooldownMs: 30_000,
          clock: () => now,
        },
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('Rate limited', { status: 429 }))
        .mockResolvedValueOnce(
          new Response('Bad retry header', { status: 503, headers: { 'retry-after': '-99' } })
        );
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(getGeminiCircuitMetrics().activeCooldownMs).toBe(30_000);
      expect(getGeminiCircuitMetrics().lastRetryAfterMs).toBeNull();

      now += 29_999;
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      now += 1;
      expect(getGeminiCircuitMetrics().state).toBe('HALF_OPEN');

      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(getGeminiCircuitMetrics().activeCooldownMs).toBe(30_000);
      expect(getGeminiCircuitMetrics().lastRetryAfterMs).toBeNull();
    });
  });

  describe('D. Compatibility, no-network, & secret redaction (scenarios 26–29)', () => {
    it('26 & 27. preserves missing-API-key rule_engine path and endpoint response shape without touching fetch', async () => {
      config.geminiApiKey = '';

      const app = express();
      app.use(express.json());
      app.use('/api/v1/ai', createAiRouter(createAiAssistantRateLimiter({ max: 20 })));
      app.use(errorHandler);

      const res = await request(app)
        .post('/api/v1/ai/fishing-assistant')
        .send({ query: 'How to catch Courbine in Dakhla?' });

      expect(res.status).toBe(200);
      expect(res.body.source).toBe('rule_engine');
      expect(res.body.answer).toContain('Courbine');
      expect(Array.isArray(res.body.tips)).toBe(true);
      expect(fetchGuard).not.toHaveBeenCalled();
      expect(getGeminiCircuitMetrics().totalCalls).toBe(0);
    });

    it('28 & 29. enforces header auth, zero query-param keys, and zero secret/payload leakage across logs & errors', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const leakyError = new TypeError(`fetch failed for ${GEMINI_ENDPOINT_URL}?key=${TEST_SECRET_KEY}`);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(makeGeminiSuccessResponse('Use live sardine.'))
        .mockRejectedValueOnce(leakyError);
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      const okRes = await AiAssistantService.askAdvisor({ query: 'Best bait for Loubina?' });
      expect(okRes.source).toBe('gemini');

      const [calledUrl, init] = fetchMock.mock.calls[0];
      expect(String(calledUrl)).toBe(GEMINI_ENDPOINT_URL);
      expect(String(calledUrl)).not.toContain(TEST_SECRET_KEY);
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(TEST_SECRET_KEY);

      const fallbackRes = await AiAssistantService.askAdvisor({ query: 'Best bait for Loubina?' });
      expect(fallbackRes.source).toBe('rule_engine');
      expect(JSON.stringify(fallbackRes)).not.toContain(TEST_SECRET_KEY);

      const allLogs = JSON.stringify([
        ...warnSpy.mock.calls,
        ...errorSpy.mock.calls,
        ...logSpy.mock.calls,
      ]);
      expect(allLogs).not.toContain(TEST_SECRET_KEY);
      expect(allLogs).not.toContain('x-goog-api-key');
      expect(allLogs).not.toContain('generativelanguage.googleapis.com');

      // Direct unit coverage for helper error classes
      expect(classifyGeminiFailure(new GeminiCircuitOpenError(5000)).category).toBe('circuit_open');
      expect(classifyGeminiFailure(new GeminiHttpError(429, 10_000)).isAvailabilityFailure).toBe(true);
      expect(classifyGeminiFailure(new GeminiInvalidResponseError(200)).isAvailabilityFailure).toBe(false);
      expect(classifyGeminiFailure(new GeminiJsonParseError(200)).isAvailabilityFailure).toBe(false);
      expect(new GeminiCircuitBreaker().getState()).toBe('CLOSED');
    });
  });

  describe('E. Immediate Retry-After enforcement & non-shortening deadlines (SF-P2.13-T12-R1)', () => {
    it('1 & 3. HTTP 429 + Retry-After: 60 on CLOSED circuit (threshold=5) blocks immediately and serves rule_engine until deadline', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let now = Date.UTC(2026, 11, 21, 15, 0, 0);
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          clock: () => now,
        },
      });

      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '60' } })
      );
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      // Single 429 with Retry-After: 60 on CLOSED circuit (default failureThreshold = 5)
      const firstRes = await AiAssistantService.askAdvisor({ query: 'Best bait for Loubina?' });
      expect(firstRes.source).toBe('rule_engine');
      expect(firstRes.answer).toContain('Loubina');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const metrics = getGeminiCircuitMetrics();
      expect(metrics.state).toBe('OPEN');
      expect(metrics.consecutiveFailures).toBe(1);
      expect(metrics.activeCooldownMs).toBe(60_000);
      expect(metrics.retryAfterUntilMs).toBe(now + 60_000);
      expect(metrics.openUntilMs).toBe(now + 60_000);

      // Subsequent calls at +10s, +30s (past default cooldown), and +59.999s -> zero fetch calls, rule_engine fallback
      for (const offsetMs of [10_000, 30_000, 59_999]) {
        now = Date.UTC(2026, 11, 21, 15, 0, 0) + offsetMs;
        const blockedRes = await AiAssistantService.askAdvisor({ query: 'Best bait for Loubina?' });
        expect(blockedRes.source).toBe('rule_engine');
        expect(blockedRes.answer).toContain('Loubina');
      }

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getGeminiCircuitMetrics().totalRejections).toBe(3);
    });

    it('2 & 4. HTTP 503 + valid Retry-After on CLOSED circuit (threshold=5) blocks immediately and serves rule_engine before expiration', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const baseNow = Date.UTC(2026, 11, 21, 16, 0, 0);
      let now = baseNow;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          clock: () => now,
        },
      });

      const retryDate45s = new Date(baseNow + 45_000).toUTCString();
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response('Service Unavailable', { status: 503, headers: { 'retry-after': retryDate45s } })
      );
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      const firstRes = await AiAssistantService.askAdvisor({ query: 'Sar fishing tips?' });
      expect(firstRes.source).toBe('rule_engine');
      expect(firstRes.answer).toContain('Sar');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const metrics = getGeminiCircuitMetrics();
      expect(metrics.state).toBe('OPEN');
      expect(metrics.consecutiveFailures).toBe(1);
      expect(metrics.activeCooldownMs).toBe(45_000);
      expect(metrics.retryAfterUntilMs).toBe(baseNow + 45_000);
      expect(metrics.openUntilMs).toBe(baseNow + 45_000);

      now = baseNow + 44_999;
      const blockedRes = await AiAssistantService.askAdvisor({ query: 'Sar fishing tips?' });
      expect(blockedRes.source).toBe('rule_engine');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getGeminiCircuitMetrics().totalRejections).toBe(1);
    });

    it('5. resumes cleanly via HALF_OPEN on deadline expiration and closes on successful probe', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const baseNow = Date.UTC(2026, 11, 21, 17, 0, 0);
      let now = baseNow;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          clock: () => now,
        },
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Rate Limited', { status: 429, headers: { 'retry-after': '60' } })
        )
        .mockResolvedValueOnce(makeGeminiSuccessResponse('Recovered after Retry-After window.'));
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      const res1 = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(res1.source).toBe('rule_engine');
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');

      // 1ms before deadline: still OPEN
      now = baseNow + 59_999;
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');

      // Exactly at deadline: HALF_OPEN, allows controlled probe
      now = baseNow + 60_000;
      expect(getGeminiCircuitMetrics().state).toBe('HALF_OPEN');

      const res2 = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(res2.source).toBe('gemini');
      expect(res2.answer).toBe('Recovered after Retry-After window.');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      const finalMetrics = getGeminiCircuitMetrics();
      expect(finalMetrics.state).toBe('CLOSED');
      expect(finalMetrics.consecutiveFailures).toBe(0);
      expect(finalMetrics.retryAfterUntilMs).toBeNull();
      expect(finalMetrics.openUntilMs).toBeNull();
    });

    it('6. caps Retry-After > 300s at GEMINI_MAX_RETRY_AFTER_MS (300_000ms) for immediate blocks', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const baseNow = Date.UTC(2026, 11, 21, 18, 0, 0);
      let now = baseNow;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          clock: () => now,
        },
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Overloaded', { status: 429, headers: { 'retry-after': '600' } })
        )
        .mockResolvedValueOnce(makeGeminiSuccessResponse('Resumed after 300s cap.'));
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(GEMINI_MAX_RETRY_AFTER_MS).toBe(300_000);
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(getGeminiCircuitMetrics().activeCooldownMs).toBe(300_000);
      expect(getGeminiCircuitMetrics().retryAfterUntilMs).toBe(baseNow + 300_000);

      now = baseNow + 299_999;
      const stillBlocked = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(stillBlocked.source).toBe('rule_engine');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      now = baseNow + 300_000;
      expect(getGeminiCircuitMetrics().state).toBe('HALF_OPEN');
      const probeRes = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(probeRes.source).toBe('gemini');
      expect(probeRes.answer).toBe('Resumed after 300s cap.');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('7. preserves 5-failure threshold when Retry-After is missing, zero, negative, or invalid', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let now = 5_000_000;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          clock: () => now,
        },
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('No header', { status: 429 }))
        .mockResolvedValueOnce(new Response('Zero header', { status: 429, headers: { 'retry-after': '0' } }))
        .mockResolvedValueOnce(new Response('Neg header', { status: 503, headers: { 'retry-after': '-5' } }))
        .mockResolvedValueOnce(new Response('Bad header', { status: 500, headers: { 'retry-after': 'soon' } }))
        .mockResolvedValueOnce(new Response('Fifth err', { status: 503 }));
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      // Failures 1..4 keep circuit CLOSED because none has a valid strictly positive Retry-After
      for (let i = 1; i <= 4; i++) {
        const res = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
        expect(res.source).toBe('rule_engine');
        expect(getGeminiCircuitMetrics().state).toBe('CLOSED');
        expect(getGeminiCircuitMetrics().consecutiveFailures).toBe(i);
        expect(getGeminiCircuitMetrics().retryAfterUntilMs).toBeNull();
      }

      // 5th consecutive failure trips circuit with default 30s cooldown
      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(getGeminiCircuitMetrics().activeCooldownMs).toBe(GEMINI_CIRCUIT_COOLDOWN_MS);
    });

    it('8. never shortens an active Retry-After deadline on shorter Retry-After or shorter default cooldown, and extends on longer Retry-After', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const baseNow = Date.UTC(2026, 11, 21, 19, 0, 0);
      let now = baseNow;

      const breaker = new GeminiCircuitBreaker({
        failureThreshold: 5,
        cooldownMs: 30_000,
        maxRetryAfterMs: 300_000,
        clock: () => now,
      });

      // Case A: First 429 sets Retry-After 120s -> deadline = baseNow + 120s
      await expect(
        breaker.execute(async () => {
          throw new GeminiHttpError(429, 120_000);
        })
      ).rejects.toBeInstanceOf(GeminiHttpError);
      expect(breaker.getMetrics().openUntilMs).toBe(baseNow + 120_000);
      expect(breaker.getMetrics().retryAfterUntilMs).toBe(baseNow + 120_000);

      // Move to +120s -> HALF_OPEN probe returns 503 with shorter Retry-After (10s),
      // while default cooldownMs (30s) is longer -> longest deadline (30s) must apply!
      now = baseNow + 120_000;
      expect(breaker.getState()).toBe('HALF_OPEN');
      await expect(
        breaker.execute(async () => {
          throw new GeminiHttpError(503, 10_000);
        })
      ).rejects.toBeInstanceOf(GeminiHttpError);
      expect(breaker.getState()).toBe('OPEN');
      expect(breaker.getMetrics().openUntilMs).toBe(baseNow + 120_000 + 30_000);
      expect(breaker.getMetrics().activeCooldownMs).toBe(30_000);

      // Case B: Shorter Retry-After (15s) arrives after an active 90s Retry-After via concurrent in-flight probe
      breaker.reset();
      now = baseNow + 500_000;
      let rejectInFlightShorter!: (err: unknown) => void;
      const inFlightPromise = breaker.execute(
        () =>
          new Promise<string>((_resolve, reject) => {
            rejectInFlightShorter = reject;
          })
      );
      await breaker
        .execute(async () => {
          throw new GeminiHttpError(429, 90_000);
        })
        .catch(() => {});

      const expectedDeadline = now + 90_000;
      expect(breaker.getMetrics().retryAfterUntilMs).toBe(expectedDeadline);

      now += 2_000;
      rejectInFlightShorter(new GeminiHttpError(429, 15_000));
      await expect(inFlightPromise).rejects.toBeInstanceOf(GeminiHttpError);

      // Deadline MUST remain expectedDeadline (never shortened to now + 15_000)
      expect(breaker.getMetrics().retryAfterUntilMs).toBe(expectedDeadline);
      expect(breaker.getMetrics().openUntilMs).toBe(expectedDeadline);

      // Case C: Later longer Retry-After extends deadline further
      breaker.reset();
      now = baseNow + 800_000;
      let rejectInFlightLonger!: (err: unknown) => void;
      const inFlightLonger = breaker.execute(
        () =>
          new Promise<string>((_resolve, reject) => {
            rejectInFlightLonger = reject;
          })
      );
      await breaker
        .execute(async () => {
          throw new GeminiHttpError(429, 45_000);
        })
        .catch(() => {});
      expect(breaker.getMetrics().retryAfterUntilMs).toBe(now + 45_000);

      now += 1_000;
      rejectInFlightLonger(new GeminiHttpError(503, 180_000));
      await expect(inFlightLonger).rejects.toBeInstanceOf(GeminiHttpError);
      expect(breaker.getMetrics().retryAfterUntilMs).toBe(now + 180_000);
      expect(breaker.getMetrics().openUntilMs).toBe(now + 180_000);
    });

    it('9. handles concurrent requests cleanly: blocks new callers immediately and prevents in-flight 200/shorter-429 from resetting active Retry-After', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const baseNow = Date.UTC(2026, 11, 21, 20, 0, 0);
      let now = baseNow;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          clock: () => now,
        },
      });

      let resolveInFlightOk!: (res: Response) => void;
      const inFlightOkPromise = new Promise<Response>((resolve) => {
        resolveInFlightOk = resolve;
      });

      const fetchMock = vi
        .fn()
        .mockReturnValueOnce(inFlightOkPromise)
        .mockResolvedValueOnce(
          new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '120' } })
        );
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      // Launch Request A (slow) and Request B (returns 429 + Retry-After: 120) concurrently while CLOSED
      const reqA = AiAssistantService.askAdvisor({ query: 'Loubina?' });
      const reqB = AiAssistantService.askAdvisor({ query: 'Loubina?' });

      const resB = await reqB;
      expect(resB.source).toBe('rule_engine');
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(getGeminiCircuitMetrics().retryAfterUntilMs).toBe(baseNow + 120_000);

      // Launch 5 concurrent callers immediately after 429 -> all fail fast to rule_engine with 0 additional fetch calls
      const burstResults = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          AiAssistantService.askAdvisor({ query: `Concurrent Loubina ${idx}` })
        )
      );
      expect(burstResults.every((r) => r.source === 'rule_engine')).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(getGeminiCircuitMetrics().totalRejections).toBe(5);

      // Now in-flight Request A completes with 200 OK while Retry-After (120s) is still active
      now = baseNow + 1_000;
      resolveInFlightOk(makeGeminiSuccessResponse('Late 200 response'));
      const resA = await reqA;
      expect(resA.source).toBe('gemini');

      // Active Retry-After block MUST remain OPEN until baseNow + 120_000
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(getGeminiCircuitMetrics().retryAfterUntilMs).toBe(baseNow + 120_000);
      const afterLateOk = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(afterLateOk.source).toBe('rule_engine');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('10. preserves 5-failure breaker, 1 HALF_OPEN concurrent probe, 30s default cooldown, and Open-Meteo isolation', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const baseNow = Date.UTC(2026, 11, 21, 21, 0, 0);
      let now = baseNow;
      configureGeminiResilienceForTesting({
        circuitBreaker: {
          clock: () => now,
        },
      });

      const marineBreaker = new CircuitBreaker('open-meteo', {
        failureThreshold: 5,
        cooldownMs: 30_000,
        clock: () => now,
      });

      // Trip Gemini immediately via Retry-After: 40s
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '40' } })
        );
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(marineBreaker.getState()).toBe('CLOSED');

      // Advance to HALF_OPEN and verify single concurrent probe enforcement
      let resolveProbe!: (res: Response) => void;
      fetchMock.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveProbe = resolve;
        })
      );

      now = baseNow + 40_000;
      expect(getGeminiCircuitMetrics().state).toBe('HALF_OPEN');

      const probeCall = AiAssistantService.askAdvisor({ query: 'Loubina?' });
      const concurrentCaller = await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(concurrentCaller.source).toBe('rule_engine');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      resolveProbe(makeGeminiSuccessResponse('Single probe ok'));
      const probeResult = await probeCall;
      expect(probeResult.source).toBe('gemini');
      expect(getGeminiCircuitMetrics().state).toBe('CLOSED');

      // Confirm ordinary 5-failure threshold & 30s default cooldown still hold after recovery
      fetchMock.mockResolvedValue(new Response('Server error', { status: 500 }));
      for (let i = 0; i < 4; i++) {
        await AiAssistantService.askAdvisor({ query: 'Loubina?' });
        expect(getGeminiCircuitMetrics().state).toBe('CLOSED');
      }
      await AiAssistantService.askAdvisor({ query: 'Loubina?' });
      expect(getGeminiCircuitMetrics().state).toBe('OPEN');
      expect(getGeminiCircuitMetrics().activeCooldownMs).toBe(GEMINI_CIRCUIT_COOLDOWN_MS);
      expect(marineBreaker.getState()).toBe('CLOSED');
    });
  });
});
