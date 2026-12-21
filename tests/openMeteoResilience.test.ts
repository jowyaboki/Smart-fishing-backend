import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  OpenMeteoMarineProvider,
  OpenMeteoDataError,
  OpenMeteoResponseTooLargeError,
  OpenMeteoHttpError,
  OpenMeteoAbortError,
  MAX_OPEN_METEO_RESPONSE_BYTES,
  MAX_RETRY_AFTER_MS,
  parseRetryAfterHeader,
} from '../src/services/marine/providers/openMeteoProvider';
import { classifyError } from '../src/services/marine/resilience/failureClassifier';
import { CircuitBreaker, CircuitBreakerOpenError } from '../src/services/marine/resilience/circuitBreaker';
import { MarineService } from '../src/services/marineService';
import { MarineProviderError, MarineProviderTimeoutError } from '../src/domain/marineModels';

function validMarinePayload(times = ['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z']) {
  return {
    hourly: {
      time: times,
      wave_height: times.map((_, i) => 1.2 + i * 0.1),
      wave_period: times.map((_, i) => 9 + i),
      wave_direction: times.map(() => 310),
    },
  };
}

function validWeatherPayload(times = ['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z']) {
  return {
    hourly: {
      time: times,
      wind_speed_10m: times.map((_, i) => 14 + i),
      wind_direction_10m: times.map(() => 45),
      surface_pressure: times.map(() => 1015),
      temperature_2m: times.map(() => 18.5),
    },
  };
}

function makeJsonResponse(payload: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

function makeTrackedStreamResponse(
  chunks: Uint8Array[],
  headers: Record<string, string> = {}
): {
  response: Response;
  getPulledChunks: () => number;
  wasCancelled: () => boolean;
  getCancelReason: () => unknown;
} {
  let pulledChunks = 0;
  let cancelled = false;
  let cancelReason: unknown;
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
      cancel(reason) {
        cancelled = true;
        cancelReason = reason;
      },
    },
    { highWaterMark: 0 }
  );

  const response = new Response(stream, {
    status: 200,
    headers,
  });

  return {
    response,
    getPulledChunks: () => pulledChunks,
    wasCancelled: () => cancelled,
    getCancelReason: () => cancelReason,
  };
}

function makeAbortAwarePendingFetch(onAbort?: () => void) {
  let capturedSignal: AbortSignal | undefined;
  const promise = (signal?: AbortSignal) =>
    new Promise<Response>((_, reject) => {
      capturedSignal = signal;
      const handleAbort = () => {
        onAbort?.();
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal?.aborted) {
        handleAbort();
        return;
      }
      signal?.addEventListener('abort', handleAbort, { once: true });
    });
  return {
    invoke: promise,
    getSignal: () => capturedSignal,
  };
}

describe('Open-Meteo HTTP Resilience (SF-P2.13-T10)', () => {
  const originalFetch = global.fetch;
  let fetchGuard: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchGuard = vi.fn().mockRejectedValue(new Error('Unexpected real network call in test'));
    global.fetch = fetchGuard as unknown as typeof global.fetch;
    MarineService.clearCache();
  });

  afterEach(() => {
    MarineService.resetProviders();
    MarineService.clearCache();
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('A. Error classification & circuit breaker isolation', () => {
    it('classifies network errors as availability failures (network_error)', async () => {
      const provider = new OpenMeteoMarineProvider(2000);
      global.fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed: ENOTFOUND'));

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(MarineProviderError);
      expect(caught).not.toBeInstanceOf(OpenMeteoDataError);
      const classified = classifyError(caught);
      expect(classified.isAvailabilityFailure).toBe(true);
      expect(classified.category).toBe('network_error');
      expect(classified.statusCode).toBeUndefined();
    });

    it('classifies timeouts as availability failures (timeout, 408)', async () => {
      const provider = new OpenMeteoMarineProvider(30);
      const marinePending = makeAbortAwarePendingFetch();
      const weatherPending = makeAbortAwarePendingFetch();

      global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return marinePending.invoke(init?.signal ?? undefined);
        }
        return weatherPending.invoke(init?.signal ?? undefined);
      });

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(MarineProviderTimeoutError);
      expect(marinePending.getSignal()?.aborted).toBe(true);
      expect(weatherPending.getSignal()?.aborted).toBe(true);
      const classified = classifyError(caught);
      expect(classified.isAvailabilityFailure).toBe(true);
      expect(classified.category).toBe('timeout');
      expect(classified.statusCode).toBe(408);
    });

    it('classifies HTTP 429 as rate_limit availability failure and preserves Retry-After', async () => {
      const provider = new OpenMeteoMarineProvider(2000);
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(
            new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '45' } })
          );
        }
        return Promise.resolve(makeJsonResponse(validWeatherPayload()));
      });

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(OpenMeteoHttpError);
      expect(caught).toBeInstanceOf(MarineProviderError);
      const httpErr = caught as OpenMeteoHttpError;
      expect(httpErr.source).toBe('marine');
      expect(httpErr.statusCode).toBe(429);
      expect(httpErr.retryAfterMs).toBe(45_000);

      const classified = classifyError(caught);
      expect(classified.isAvailabilityFailure).toBe(true);
      expect(classified.category).toBe('rate_limit');
      expect(classified.statusCode).toBe(429);
      expect(classified.retryAfterMs).toBe(45_000);
    });

    it('classifies HTTP 5xx as server_error availability failure', async () => {
      const provider = new OpenMeteoMarineProvider(2000);
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('api.open-meteo.com')) {
          return Promise.resolve(
            new Response('Service Unavailable', { status: 503, headers: { 'retry-after': '60' } })
          );
        }
        return Promise.resolve(makeJsonResponse(validMarinePayload()));
      });

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(OpenMeteoHttpError);
      const classified = classifyError(caught);
      expect(classified.isAvailabilityFailure).toBe(true);
      expect(classified.category).toBe('server_error');
      expect(classified.statusCode).toBe(503);
      expect(classified.retryAfterMs).toBe(60_000);
    });

    it('classifies invalid JSON as non-availability data_error', async () => {
      const provider = new OpenMeteoMarineProvider(2000);
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(new Response('{invalid-json', { status: 200 }));
        }
        return Promise.resolve(makeJsonResponse(validWeatherPayload()));
      });

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(OpenMeteoDataError);
      expect(caught).toBeInstanceOf(MarineProviderError);
      expect((caught as OpenMeteoDataError).reason).toBe('invalid_json');
      expect((caught as OpenMeteoDataError).cause).toBeDefined();

      const classified = classifyError(caught);
      expect(classified.isAvailabilityFailure).toBe(false);
      expect(classified.category).toBe('data_error');
    });

    it('classifies invalid JSON structure as non-availability data_error', async () => {
      const provider = new OpenMeteoMarineProvider(2000);
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(makeJsonResponse({ hourly: { time: [] } }));
        }
        return Promise.resolve(makeJsonResponse(validWeatherPayload()));
      });

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(OpenMeteoDataError);
      expect((caught as OpenMeteoDataError).reason).toBe('invalid_structure');
      const classified = classifyError(caught);
      expect(classified.isAvailabilityFailure).toBe(false);
      expect(classified.category).toBe('data_error');
    });

    it('does not classify voluntary AbortError as a provider failure', () => {
      const externalAbort = new Error('Client aborted');
      externalAbort.name = 'AbortError';

      const classifiedNative = classifyError(externalAbort);
      expect(classifiedNative.isAvailabilityFailure).toBe(false);
      expect(classifiedNative.category).toBe('cancelled');

      const classifiedTyped = classifyError(new OpenMeteoAbortError('open-meteo', externalAbort));
      expect(classifiedTyped.isAvailabilityFailure).toBe(false);
      expect(classifiedTyped.category).toBe('cancelled');
    });

    it('never increments CircuitBreaker failure counters for data or cancellation errors', async () => {
      const provider = new OpenMeteoMarineProvider(2000);
      const breaker = new CircuitBreaker('open-meteo-data-isolation', {
        failureThreshold: 2,
        cooldownMs: 30_000,
      });

      // 1. Invalid JSON
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(new Response('not json', { status: 200 }));
        }
        return Promise.resolve(makeJsonResponse(validWeatherPayload()));
      });
      await expect(
        breaker.execute(() => provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 }))
      ).rejects.toBeInstanceOf(OpenMeteoDataError);

      // 2. Invalid structure
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(makeJsonResponse({}));
        }
        return Promise.resolve(makeJsonResponse(validWeatherPayload()));
      });
      await expect(
        breaker.execute(() => provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 }))
      ).rejects.toBeInstanceOf(OpenMeteoDataError);

      // 3. Invalid timestamp
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(makeJsonResponse(validMarinePayload(['bad-date'])));
        }
        return Promise.resolve(makeJsonResponse(validWeatherPayload(['bad-date'])));
      });
      await expect(
        breaker.execute(() => provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 }))
      ).rejects.toBeInstanceOf(OpenMeteoDataError);

      // 4. Voluntary abort
      const controller = new AbortController();
      controller.abort('user navigated away');
      await expect(
        breaker.execute(() =>
          provider.getForecast({
            latitude: 33.58,
            longitude: -7.61,
            days: 1,
            signal: controller.signal,
          })
        )
      ).rejects.toBeInstanceOf(OpenMeteoAbortError);

      expect(breaker.getState()).toBe('CLOSED');
      expect(breaker.getMetrics().consecutiveFailures).toBe(0);
      expect(breaker.getMetrics().totalFailures).toBe(0);
    });
  });

  describe('B. HTTP response size protection', () => {
    it('immediately rejects responses whose Content-Length exceeds the limit without reading body', async () => {
      const provider = new OpenMeteoMarineProvider(2000, MAX_OPEN_METEO_RESPONSE_BYTES);
      const marineStream = makeTrackedStreamResponse(
        [new TextEncoder().encode('{"hourly":{}}')],
        { 'content-length': String(MAX_OPEN_METEO_RESPONSE_BYTES + 1) }
      );
      const weatherMock = makeJsonResponse(validWeatherPayload());

      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(marineStream.response);
        }
        return Promise.resolve(weatherMock);
      });

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(OpenMeteoResponseTooLargeError);
      expect(caught).not.toBeInstanceOf(OpenMeteoDataError);
      expect(marineStream.getPulledChunks()).toBe(0);
      expect(marineStream.wasCancelled()).toBe(true);

      const classified = classifyError(caught);
      expect(classified.isAvailabilityFailure).toBe(true);
      expect(classified.category).toBe('response_too_large');
    });

    it('enforces limit during streaming when Content-Length is absent and cancels stream cleanly', async () => {
      const limit = 1024;
      const provider = new OpenMeteoMarineProvider(2000, limit);
      const chunk512 = new Uint8Array(512).fill(97); // 'a'
      const marineStream = makeTrackedStreamResponse([chunk512, chunk512, chunk512, chunk512]);
      const weatherStream = makeTrackedStreamResponse([new TextEncoder().encode(JSON.stringify(validWeatherPayload()))]);

      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(marineStream.response);
        }
        return Promise.resolve(weatherStream.response);
      });

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(OpenMeteoResponseTooLargeError);
      const sizeErr = caught as OpenMeteoResponseTooLargeError;
      expect(sizeErr.maxBytes).toBe(limit);
      expect(sizeErr.observedBytes).toBe(1536);
      expect(marineStream.wasCancelled()).toBe(true);
      // Only 3 chunks were pulled (512 + 512 + 512 -> stops immediately before 4th chunk)
      expect(marineStream.getPulledChunks()).toBeLessThanOrEqual(3);
      expect(marineStream.getPulledChunks()).toBeLessThan(4);
    });

    it('detects lying Content-Length smaller than actual streamed payload', async () => {
      const limit = 500;
      const provider = new OpenMeteoMarineProvider(2000, limit);
      const oversized = new Uint8Array(600).fill(120); // 'x'
      const marineStream = makeTrackedStreamResponse([oversized, oversized], {
        'content-length': '12',
      });

      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(marineStream.response);
        }
        return Promise.resolve(makeJsonResponse(validWeatherPayload()));
      });

      await expect(
        provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 })
      ).rejects.toBeInstanceOf(OpenMeteoResponseTooLargeError);
      expect(marineStream.wasCancelled()).toBe(true);
      expect(marineStream.getPulledChunks()).toBe(1);
    });

    it('accepts valid 7-day hourly forecast payload well under the default 1 MiB limit', async () => {
      const provider = new OpenMeteoMarineProvider(2000);
      const times: string[] = [];
      const baseMs = Date.UTC(2026, 10, 8, 0, 0, 0);
      for (let h = 0; h < 168; h++) {
        times.push(new Date(baseMs + h * 3_600_000).toISOString().slice(0, 16));
      }
      const marineBody = JSON.stringify(validMarinePayload(times));
      const weatherBody = JSON.stringify(validWeatherPayload(times));
      expect(marineBody.length).toBeLessThan(MAX_OPEN_METEO_RESPONSE_BYTES);
      expect(weatherBody.length).toBeLessThan(MAX_OPEN_METEO_RESPONSE_BYTES);

      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(
            new Response(marineBody, {
              status: 200,
              headers: { 'content-length': String(Buffer.byteLength(marineBody, 'utf8')) },
            })
          );
        }
        return Promise.resolve(
          new Response(weatherBody, {
            status: 200,
            headers: { 'content-length': String(Buffer.byteLength(weatherBody, 'utf8')) },
          })
        );
      });

      const res = await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 7 });
      expect(res.hourly).toHaveLength(168);
      expect(res.provenance.confidenceScore).toBe(0.9);
    });

    it('stops reading without accumulating above limit even on a single oversized chunk', async () => {
      const provider = new OpenMeteoMarineProvider(2000, MAX_OPEN_METEO_RESPONSE_BYTES);
      const oversizedChunk = new Uint8Array(MAX_OPEN_METEO_RESPONSE_BYTES + 128).fill(65);
      const marineStream = makeTrackedStreamResponse([oversizedChunk, oversizedChunk]);

      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(marineStream.response);
        }
        return Promise.resolve(makeJsonResponse(validWeatherPayload()));
      });

      await expect(
        provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 })
      ).rejects.toBeInstanceOf(OpenMeteoResponseTooLargeError);
      expect(marineStream.wasCancelled()).toBe(true);
      expect(marineStream.getPulledChunks()).toBe(1);
    });
  });

  describe('C. Coordinated parallel cancellation', () => {
    it('cancels weather request when marine fails and preserves initial marine error', async () => {
      const provider = new OpenMeteoMarineProvider(5000);
      const weatherPending = makeAbortAwarePendingFetch();

      global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(new Response('Server Error', { status: 502 }));
        }
        return weatherPending.invoke(init?.signal ?? undefined);
      });

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      expect(weatherPending.getSignal()?.aborted).toBe(true);
      expect(caught).toBeInstanceOf(OpenMeteoHttpError);
      expect((caught as OpenMeteoHttpError).source).toBe('marine');
      expect((caught as OpenMeteoHttpError).statusCode).toBe(502);
    });

    it('cancels marine request when weather fails and preserves initial weather error', async () => {
      const provider = new OpenMeteoMarineProvider(5000);
      const marinePending = makeAbortAwarePendingFetch();

      global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return marinePending.invoke(init?.signal ?? undefined);
        }
        return Promise.reject(new TypeError('weather DNS failure'));
      });

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      expect(marinePending.getSignal()?.aborted).toBe(true);
      expect(caught).toBeInstanceOf(MarineProviderError);
      expect(caught).not.toBeInstanceOf(OpenMeteoAbortError);
      expect((caught as MarineProviderError).message).toContain('weather DNS failure');
    });

    it('propagates external cancellation to both requests and skips fetch when already aborted', async () => {
      const provider = new OpenMeteoMarineProvider(5000);
      const preAborted = new AbortController();
      preAborted.abort('already cancelled');
      const fetchSpy = vi.fn();
      global.fetch = fetchSpy;

      await expect(
        provider.getForecast({
          latitude: 33.58,
          longitude: -7.61,
          days: 1,
          signal: preAborted.signal,
        })
      ).rejects.toBeInstanceOf(OpenMeteoAbortError);
      expect(fetchSpy).not.toHaveBeenCalled();

      const externalController = new AbortController();
      const marinePending = makeAbortAwarePendingFetch();
      const weatherPending = makeAbortAwarePendingFetch();

      global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return marinePending.invoke(init?.signal ?? undefined);
        }
        return weatherPending.invoke(init?.signal ?? undefined);
      });

      const forecastPromise = provider.getForecast({
        latitude: 33.58,
        longitude: -7.61,
        days: 1,
        signal: externalController.signal,
      });

      externalController.abort('caller cancelled');

      let caught: unknown;
      try {
        await forecastPromise;
      } catch (err) {
        caught = err;
      }

      expect(marinePending.getSignal()?.aborted).toBe(true);
      expect(weatherPending.getSignal()?.aborted).toBe(true);
      expect(caught).toBeInstanceOf(OpenMeteoAbortError);
      expect(classifyError(caught).category).toBe('cancelled');
      expect(classifyError(caught).isAvailabilityFailure).toBe(false);
    });

    it('keeps two concurrent forecast operations completely independent', async () => {
      const provider = new OpenMeteoMarineProvider(5000);
      const op2Signals: AbortSignal[] = [];

      global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        const isOp1 = url.includes('latitude=33.58');
        if (isOp1) {
          if (url.includes('marine-api.open-meteo.com')) {
            return Promise.resolve(new Response('Bad Gateway', { status: 502 }));
          }
          return makeAbortAwarePendingFetch().invoke(init?.signal ?? undefined);
        }

        if (init?.signal) {
          op2Signals.push(init.signal);
        }
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            if (url.includes('marine-api.open-meteo.com')) {
              resolve(makeJsonResponse(validMarinePayload()));
            } else {
              resolve(makeJsonResponse(validWeatherPayload()));
            }
          }, 25);
        });
      });

      const [r1, r2] = await Promise.allSettled([
        provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 }),
        provider.getForecast({ latitude: 30.42, longitude: -9.6, days: 1 }),
      ]);

      expect(r1.status).toBe('rejected');
      expect(r2.status).toBe('fulfilled');
      expect(op2Signals).toHaveLength(2);
      expect(op2Signals[0].aborted).toBe(false);
      expect(op2Signals[1].aborted).toBe(false);
    });

    it('removes abort event listeners from caller signal after success and failure', async () => {
      const provider = new OpenMeteoMarineProvider(5000);
      const controller = new AbortController();
      const addSpy = vi.spyOn(controller.signal, 'addEventListener');
      const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

      // Success path
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve(makeJsonResponse(validMarinePayload()));
        }
        return Promise.resolve(makeJsonResponse(validWeatherPayload()));
      });
      await provider.getForecast({
        latitude: 33.58,
        longitude: -7.61,
        days: 1,
        signal: controller.signal,
      });

      // Failure path
      global.fetch = vi.fn().mockResolvedValue(new Response('fail', { status: 500 }));
      await expect(
        provider.getForecast({
          latitude: 33.58,
          longitude: -7.61,
          days: 1,
          signal: controller.signal,
        })
      ).rejects.toBeInstanceOf(OpenMeteoHttpError);

      expect(addSpy).toHaveBeenCalledTimes(2);
      expect(removeSpy).toHaveBeenCalledTimes(2);
      for (let i = 0; i < 2; i++) {
        expect(removeSpy.mock.calls[i][0]).toBe('abort');
        expect(removeSpy.mock.calls[i][1]).toBe(addSpy.mock.calls[i][1]);
      }
    });
  });

  describe('D. Defensive Retry-After parsing and CircuitBreaker integration', () => {
    const fixedNow = Date.UTC(2026, 11, 21, 14, 0, 0);

    it('parses valid delay-seconds including zero', () => {
      expect(parseRetryAfterHeader('120', fixedNow)).toBe(120_000);
      expect(parseRetryAfterHeader(' 15 ', fixedNow)).toBe(15_000);
      expect(parseRetryAfterHeader('0', fixedNow)).toBe(0);
    });

    it('parses valid future HTTP-date formats (IMF-fixdate, RFC 850, asctime)', () => {
      const futureImf = new Date(fixedNow + 90_000).toUTCString();
      expect(parseRetryAfterHeader(futureImf, fixedNow)).toBe(90_000);
      expect(parseRetryAfterHeader('Monday, 21-Dec-26 14:01:30 GMT', fixedNow)).toBe(90_000);
      expect(parseRetryAfterHeader('Mon Dec 21 14:01:30 2026', fixedNow)).toBe(90_000);
    });

    it('clamps past HTTP-dates to 0 (never negative)', () => {
      const pastImf = new Date(fixedNow - 60_000).toUTCString();
      expect(parseRetryAfterHeader(pastImf, fixedNow)).toBe(0);
      expect(parseRetryAfterHeader(new Date(fixedNow).toUTCString(), fixedNow)).toBe(0);
    });

    it('rejects malformed, negative, empty, and impossible date values', () => {
      expect(parseRetryAfterHeader(undefined, fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader(null, fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('', fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('   ', fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('-10', fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('+10', fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('1.5', fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('10s', fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('1e5', fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('not-a-header', fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('Sun, 31 Feb 2026 14:00:00 GMT', fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('2026-01-01', fixedNow)).toBeUndefined();
      expect(parseRetryAfterHeader('Jan 2026', fixedNow)).toBeUndefined();
    });

    it('clamps extreme numeric and far-future date values to MAX_RETRY_AFTER_MS', () => {
      expect(parseRetryAfterHeader('999999999', fixedNow)).toBe(MAX_RETRY_AFTER_MS);
      expect(parseRetryAfterHeader('9'.repeat(400), fixedNow)).toBe(MAX_RETRY_AFTER_MS);
      expect(parseRetryAfterHeader('Wed, 01 Jan 2099 00:00:00 GMT', fixedNow)).toBe(
        MAX_RETRY_AFTER_MS
      );
      expect(parseRetryAfterHeader('600', fixedNow, 60_000)).toBe(60_000);
    });

    it('keeps 429/503 identifiable when Retry-After header is absent', async () => {
      const provider = new OpenMeteoMarineProvider(2000);
      const fetchMock = vi.fn().mockResolvedValue(new Response('Rate limited', { status: 429 }));
      global.fetch = fetchMock;

      let caught: unknown;
      try {
        await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      } catch (err) {
        caught = err;
      }

      // No automatic retry loop in provider: exactly 1 marine + 1 weather request
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(caught).toBeInstanceOf(OpenMeteoHttpError);
      expect((caught as OpenMeteoHttpError).retryAfterMs).toBeUndefined();
      const classified = classifyError(caught);
      expect(classified.category).toBe('rate_limit');
      expect(classified.isAvailabilityFailure).toBe(true);
      expect(classified.retryAfterMs).toBeUndefined();
    });

    it('integrates bounded Retry-After cooldown into CircuitBreaker without retrying automatically', async () => {
      let now = 1000;
      const breaker = new CircuitBreaker('open-meteo-retry-after', {
        failureThreshold: 1,
        cooldownMs: 30_000,
        maxRetryAfterMs: 180_000,
        clock: () => now,
      });

      // 1. Retry-After: 120s extends cooldown beyond 30s default
      const rateLimit120 = new OpenMeteoHttpError('marine', 429, 'open-meteo', 120_000);
      await expect(breaker.execute(async () => { throw rateLimit120; })).rejects.toThrow(
        rateLimit120
      );
      expect(breaker.getState()).toBe('OPEN');

      now += 30_001;
      expect(breaker.getState()).toBe('OPEN');
      await expect(breaker.execute(async () => 'nope')).rejects.toBeInstanceOf(
        CircuitBreakerOpenError
      );

      now += 90_000; // total elapsed = 120_001 ms
      expect(breaker.getState()).toBe('HALF_OPEN');

      // 2. Extreme Retry-After is bounded to maxRetryAfterMs (180s)
      const extremeRateLimit = new OpenMeteoHttpError('weather', 429, 'open-meteo', 999_999_000);
      await expect(breaker.execute(async () => { throw extremeRateLimit; })).rejects.toThrow(
        extremeRateLimit
      );
      expect(breaker.getState()).toBe('OPEN');

      now += 179_999;
      expect(breaker.getState()).toBe('OPEN');
      now += 1;
      expect(breaker.getState()).toBe('HALF_OPEN');

      // 3. Probe succeeds -> resets back to default cooldown
      await expect(breaker.execute(async () => 'ok')).resolves.toBe('ok');
      expect(breaker.getState()).toBe('CLOSED');

      // 4. Short Retry-After (5s) does NOT shrink breaker minimum cooldown (30s)
      const shortRateLimit = new OpenMeteoHttpError('marine', 429, 'open-meteo', 5_000);
      await expect(breaker.execute(async () => { throw shortRateLimit; })).rejects.toThrow(
        shortRateLimit
      );
      now += 29_999;
      expect(breaker.getState()).toBe('OPEN');
      now += 1;
      expect(breaker.getState()).toBe('HALF_OPEN');
    });
  });
});
