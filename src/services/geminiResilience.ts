/**
 * Dedicated HTTP resilience primitives for Gemini Generative Language API calls.
 * Strictly isolated from Open-Meteo resilience state and policy.
 */

/**
 * Maximum permitted Gemini JSON response body size (256 KiB).
 * A typical Gemini advisory JSON payload is 0.5–4 KB (and under 20 KB even with
 * verbose advice and candidate metadata); 256 KiB provides >10x safety margin while
 * strictly bounding per-request memory against oversized payloads or chunk floods.
 */
export const MAX_GEMINI_RESPONSE_BYTES = 262_144;

/**
 * Consecutive availability failures required to open the Gemini circuit breaker.
 */
export const GEMINI_CIRCUIT_FAILURE_THRESHOLD = 5;

/**
 * Default duration the Gemini circuit remains OPEN before transitioning to HALF_OPEN.
 */
export const GEMINI_CIRCUIT_COOLDOWN_MS = 30_000;

/**
 * Strictly bounded concurrent probe count allowed while HALF_OPEN.
 */
export const GEMINI_MAX_HALF_OPEN_PROBES = 1;

/**
 * Maximum honored Retry-After cooldown extension (5 minutes) to prevent
 * unbounded circuit lockouts from extreme or malformed upstream headers.
 */
export const GEMINI_MAX_RETRY_AFTER_MS = 300_000;

export type GeminiCircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type GeminiFailureCategory =
  | 'auth_unauthorized'
  | 'auth_forbidden'
  | 'rate_limited'
  | 'upstream_server_error'
  | 'upstream_client_error'
  | 'timeout'
  | 'network_error'
  | 'response_too_large'
  | 'invalid_json'
  | 'invalid_response'
  | 'circuit_open'
  | 'cancelled';

export interface GeminiCircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  maxHalfOpenProbes?: number;
  maxRetryAfterMs?: number;
  clock?: () => number;
}

export interface GeminiCircuitMetrics {
  state: GeminiCircuitState;
  consecutiveFailures: number;
  activeCooldownMs: number;
  openUntilMs: number | null;
  retryAfterUntilMs: number | null;
  lastRetryAfterMs: number | null;
  lastFailureTime: number | null;
  lastFailureCategory: GeminiFailureCategory | null;
  lastStateChange: number;
  totalCalls: number;
  totalFailures: number;
  totalRejections: number;
}

export interface ClassifiedGeminiFailure {
  isAvailabilityFailure: boolean;
  category: GeminiFailureCategory;
  statusCode?: number;
  timedOut: boolean;
  retryAfterMs?: number;
}

export class GeminiCircuitOpenError extends Error {
  public readonly providerId = 'gemini';
  public readonly cooldownRemainingMs: number;

  constructor(cooldownRemainingMs: number) {
    super(
      `[GeminiCircuitBreaker] Provider 'gemini' circuit is OPEN (cooldown remaining: ${cooldownRemainingMs}ms)`
    );
    this.name = 'GeminiCircuitOpenError';
    this.cooldownRemainingMs = cooldownRemainingMs;
    Object.setPrototypeOf(this, GeminiCircuitOpenError.prototype);
  }
}

export class GeminiResponseTooLargeError extends Error {
  public readonly maxBytes: number;
  public readonly observedBytes: number;

  constructor(maxBytes: number, observedBytes: number) {
    super(
      `Gemini response exceeded maximum allowed size (${observedBytes} > ${maxBytes} bytes)`
    );
    this.name = 'GeminiResponseTooLargeError';
    this.maxBytes = maxBytes;
    this.observedBytes = observedBytes;
    Object.setPrototypeOf(this, GeminiResponseTooLargeError.prototype);
  }
}

export class GeminiJsonParseError extends Error {
  public readonly statusCode?: number;
  public readonly cause?: unknown;

  constructor(statusCode?: number, reason: string = 'invalid JSON payload', cause?: unknown) {
    super(`Gemini response failed JSON parsing: ${reason}`);
    this.name = 'GeminiJsonParseError';
    this.statusCode = statusCode;
    this.cause = cause;
    Object.setPrototypeOf(this, GeminiJsonParseError.prototype);
  }
}

export class GeminiInvalidResponseError extends Error {
  public readonly statusCode?: number;

  constructor(statusCode?: number) {
    super('Gemini response payload structure is missing candidate advice text');
    this.name = 'GeminiInvalidResponseError';
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, GeminiInvalidResponseError.prototype);
  }
}

export class GeminiHttpError extends Error {
  public readonly statusCode: number;
  public readonly retryAfterMs?: number;

  constructor(statusCode: number, retryAfterMs?: number) {
    super(`Gemini API returned HTTP status ${statusCode}`);
    this.name = 'GeminiHttpError';
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
    Object.setPrototypeOf(this, GeminiHttpError.prototype);
  }
}

export class GeminiAbortError extends Error {
  public readonly cause?: unknown;

  constructor(cause?: unknown) {
    super('Gemini request was cancelled by caller');
    this.name = 'GeminiAbortError';
    this.cause = cause;
    Object.setPrototypeOf(this, GeminiAbortError.prototype);
  }
}

const CONTENT_LENGTH_RE = /^\d+$/;
const RETRY_AFTER_SECONDS_RE = /^\d+$/;

const HTTP_MONTHS: Readonly<Record<string, number>> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC_850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

function parseValidUtcDateMs(
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): number | null {
  if (hour > 23 || minute > 59 || second > 59 || day < 1 || day > 31) {
    return null;
  }
  const ms = Date.UTC(year, monthIndex, day, hour, minute, second);
  if (!Number.isFinite(ms)) {
    return null;
  }
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== monthIndex ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  return ms;
}

/**
 * Parses an HTTP Retry-After header (RFC 9110 §10.2.3) for Gemini responses.
 * Accepts non-negative integer seconds or valid HTTP-dates, clamps to [0, maxDelayMs],
 * and rejects negative, empty, or malformed values with undefined.
 */
export function parseGeminiRetryAfterHeader(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  maxDelayMs: number = GEMINI_MAX_RETRY_AFTER_MS
): number | undefined {
  if (typeof headerValue !== 'string') {
    return undefined;
  }

  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const effectiveMaxMs =
    Number.isFinite(maxDelayMs) && maxDelayMs >= 0
      ? Math.floor(maxDelayMs)
      : GEMINI_MAX_RETRY_AFTER_MS;

  if (RETRY_AFTER_SECONDS_RE.test(trimmed)) {
    const seconds = Number(trimmed);
    const maxSeconds = effectiveMaxMs / 1000;
    if (!Number.isFinite(seconds) || seconds > maxSeconds) {
      return effectiveMaxMs;
    }
    return Math.min(effectiveMaxMs, Math.ceil(seconds * 1000));
  }

  if (!Number.isFinite(nowMs)) {
    return undefined;
  }

  let targetMs: number | null = null;
  const imfMatch = IMF_FIXDATE_RE.exec(trimmed);
  if (imfMatch) {
    targetMs = parseValidUtcDateMs(
      Number(imfMatch[3]),
      HTTP_MONTHS[imfMatch[2]],
      Number(imfMatch[1]),
      Number(imfMatch[4]),
      Number(imfMatch[5]),
      Number(imfMatch[6])
    );
  } else {
    const rfc850Match = RFC_850_DATE_RE.exec(trimmed);
    if (rfc850Match) {
      const twoDigitYear = Number(rfc850Match[3]);
      const currentYear = new Date(nowMs).getUTCFullYear();
      let fullYear = Math.floor(currentYear / 100) * 100 + twoDigitYear;
      if (fullYear - currentYear > 50) {
        fullYear -= 100;
      }
      targetMs = parseValidUtcDateMs(
        fullYear,
        HTTP_MONTHS[rfc850Match[2]],
        Number(rfc850Match[1]),
        Number(rfc850Match[4]),
        Number(rfc850Match[5]),
        Number(rfc850Match[6])
      );
    } else {
      const asctimeMatch = ASCTIME_DATE_RE.exec(trimmed);
      if (asctimeMatch) {
        targetMs = parseValidUtcDateMs(
          Number(asctimeMatch[6]),
          HTTP_MONTHS[asctimeMatch[1]],
          Number(asctimeMatch[2].trim()),
          Number(asctimeMatch[3]),
          Number(asctimeMatch[4]),
          Number(asctimeMatch[5])
        );
      }
    }
  }

  if (targetMs === null) {
    return undefined;
  }

  const deltaMs = targetMs - nowMs;
  if (!Number.isFinite(deltaMs) || deltaMs < 0) {
    return undefined;
  }
  if (deltaMs === 0) {
    return 0;
  }
  return Math.min(effectiveMaxMs, Math.ceil(deltaMs));
}

function parseContentLength(headerValue: string | null | undefined): number | null {
  if (typeof headerValue !== 'string') {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!CONTENT_LENGTH_RE.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

export async function safeCancelGeminiBody(
  body: ReadableStream<Uint8Array> | null | undefined
): Promise<void> {
  if (!body || typeof body.cancel !== 'function') {
    return;
  }
  try {
    await body.cancel();
  } catch {
    // Ignore stream cancellation failures while releasing resources
  }
}

async function safeCancelGeminiReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown
): Promise<void> {
  try {
    await reader.cancel(reason);
  } catch {
    // Ignore reader cancellation failures while releasing stream lock
  }
}

/**
 * Reads a Gemini HTTP response body enforcing a hard byte ceiling without relying solely on
 * Content-Length, cancels the stream immediately on overflow, and never leaks raw payloads.
 */
export async function readBoundedGeminiJsonResponse(
  res: Response,
  maxBytes: number = MAX_GEMINI_RESPONSE_BYTES,
  signal?: AbortSignal
): Promise<unknown> {
  const effectiveMaxBytes =
    Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : MAX_GEMINI_RESPONSE_BYTES;

  const declaredLength = parseContentLength(res.headers?.get('content-length'));
  if (declaredLength !== null && declaredLength > effectiveMaxBytes) {
    await safeCancelGeminiBody(res.body);
    throw new GeminiResponseTooLargeError(effectiveMaxBytes, declaredLength);
  }

  let rawText: string;
  const body = res.body;

  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    const onAbortDuringRead = (): void => {
      void safeCancelGeminiReader(reader, signal?.reason);
    };

    if (signal?.aborted) {
      await safeCancelGeminiReader(reader, signal.reason);
      reader.releaseLock();
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }

    signal?.addEventListener('abort', onAbortDuringRead, { once: true });

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (signal?.aborted) {
          throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
        }
        if (done) {
          break;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }

        const nextTotal = totalBytes + value.byteLength;
        if (nextTotal > effectiveMaxBytes) {
          await safeCancelGeminiReader(reader, 'Gemini response size limit exceeded');
          throw new GeminiResponseTooLargeError(effectiveMaxBytes, nextTotal);
        }

        chunks.push(value);
        totalBytes = nextTotal;
      }
    } finally {
      signal?.removeEventListener('abort', onAbortDuringRead);
      reader.releaseLock();
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    rawText = new TextDecoder('utf-8').decode(combined);
  } else if (typeof res.text === 'function') {
    rawText = await res.text();
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    const byteLength = new TextEncoder().encode(rawText).byteLength;
    if (byteLength > effectiveMaxBytes) {
      throw new GeminiResponseTooLargeError(effectiveMaxBytes, byteLength);
    }
  } else if (body === undefined && typeof res.json === 'function') {
    try {
      return await res.json();
    } catch (err: unknown) {
      throw new GeminiJsonParseError(res.status, 'invalid JSON payload', err);
    }
  } else {
    throw new GeminiJsonParseError(res.status, 'empty response body');
  }

  if (rawText.trim().length === 0) {
    throw new GeminiJsonParseError(res.status, 'empty response body');
  }

  try {
    return JSON.parse(rawText);
  } catch (err: unknown) {
    throw new GeminiJsonParseError(res.status, 'invalid JSON syntax', err);
  }
}

export function isGeminiTimeoutError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('name' in err)) {
    return false;
  }
  const errName = (err as { name?: unknown }).name;
  return errName === 'TimeoutError' || errName === 'AbortError';
}

/**
 * Classifies Gemini call failures into availability outages (which open the circuit)
 * vs permanent auth/config/client/payload errors (which never trip the circuit).
 */
export function classifyGeminiFailure(error: unknown): ClassifiedGeminiFailure {
  if (error instanceof GeminiCircuitOpenError) {
    return {
      isAvailabilityFailure: false,
      category: 'circuit_open',
      timedOut: false,
    };
  }

  if (error instanceof GeminiAbortError) {
    return {
      isAvailabilityFailure: false,
      category: 'cancelled',
      timedOut: false,
    };
  }

  if (error instanceof GeminiResponseTooLargeError) {
    return {
      isAvailabilityFailure: true,
      category: 'response_too_large',
      timedOut: false,
    };
  }

  if (error instanceof GeminiJsonParseError) {
    return {
      isAvailabilityFailure: false,
      category: 'invalid_json',
      statusCode: error.statusCode,
      timedOut: false,
    };
  }

  if (error instanceof GeminiInvalidResponseError) {
    return {
      isAvailabilityFailure: false,
      category: 'invalid_response',
      statusCode: error.statusCode,
      timedOut: false,
    };
  }

  if (error instanceof GeminiHttpError) {
    const status = error.statusCode;
    if (status === 401) {
      return {
        isAvailabilityFailure: false,
        category: 'auth_unauthorized',
        statusCode: 401,
        timedOut: false,
      };
    }
    if (status === 403) {
      return {
        isAvailabilityFailure: false,
        category: 'auth_forbidden',
        statusCode: 403,
        timedOut: false,
      };
    }
    if (status === 408) {
      return {
        isAvailabilityFailure: true,
        category: 'timeout',
        statusCode: 408,
        timedOut: true,
      };
    }
    if (status === 429) {
      return {
        isAvailabilityFailure: true,
        category: 'rate_limited',
        statusCode: 429,
        timedOut: false,
        retryAfterMs: error.retryAfterMs,
      };
    }
    if (status >= 500 && status < 600) {
      return {
        isAvailabilityFailure: true,
        category: 'upstream_server_error',
        statusCode: status,
        timedOut: false,
        retryAfterMs: error.retryAfterMs,
      };
    }
    return {
      isAvailabilityFailure: false,
      category: 'upstream_client_error',
      statusCode: status,
      timedOut: false,
    };
  }

  if (isGeminiTimeoutError(error)) {
    return {
      isAvailabilityFailure: true,
      category: 'timeout',
      timedOut: true,
    };
  }

  return {
    isAvailabilityFailure: true,
    category: 'network_error',
    timedOut: false,
  };
}

/**
 * Isolated in-process circuit breaker dedicated solely to Gemini API calls.
 */
export class GeminiCircuitBreaker {
  public readonly providerId = 'gemini';
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly maxHalfOpenProbes: number;
  private readonly maxRetryAfterMs: number;
  private readonly clock: () => number;

  private state: GeminiCircuitState = 'CLOSED';
  private activeCooldownMs: number;
  private openUntilMs: number | null = null;
  private retryAfterUntilMs: number | null = null;
  private lastRetryAfterMs: number | null = null;
  private consecutiveFailures = 0;
  private lastFailureTime: number | null = null;
  private lastFailureCategory: GeminiFailureCategory | null = null;
  private lastStateChange: number;
  private currentHalfOpenProbes = 0;

  private totalCalls = 0;
  private totalFailures = 0;
  private totalRejections = 0;
  private totalSuccesses = 0;

  constructor(options: GeminiCircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? GEMINI_CIRCUIT_FAILURE_THRESHOLD);
    this.cooldownMs = Math.max(100, options.cooldownMs ?? GEMINI_CIRCUIT_COOLDOWN_MS);
    this.maxHalfOpenProbes = Math.max(
      1,
      options.maxHalfOpenProbes ?? GEMINI_MAX_HALF_OPEN_PROBES
    );
    const configuredMaxRetryAfter = options.maxRetryAfterMs ?? GEMINI_MAX_RETRY_AFTER_MS;
    this.maxRetryAfterMs =
      Number.isFinite(configuredMaxRetryAfter) && configuredMaxRetryAfter >= 0
        ? Math.max(this.cooldownMs, Math.floor(configuredMaxRetryAfter))
        : Math.max(this.cooldownMs, GEMINI_MAX_RETRY_AFTER_MS);
    this.activeCooldownMs = this.cooldownMs;
    this.clock = options.clock ?? (() => Date.now());
    this.lastStateChange = this.clock();
  }

  public now(): number {
    return this.clock();
  }

  public async execute<T>(action: () => Promise<T>): Promise<T> {
    const now = this.clock();
    this.totalCalls++;

    const activeDeadline = this.getActiveBlockDeadlineMs();
    if (this.state === 'OPEN') {
      if (now >= activeDeadline) {
        this.transitionTo('HALF_OPEN');
      } else {
        this.totalRejections++;
        throw new GeminiCircuitOpenError(activeDeadline - now);
      }
    } else if (this.retryAfterUntilMs !== null && now < this.retryAfterUntilMs) {
      this.totalRejections++;
      throw new GeminiCircuitOpenError(this.retryAfterUntilMs - now);
    }

    if (this.state === 'HALF_OPEN') {
      if (this.currentHalfOpenProbes >= this.maxHalfOpenProbes) {
        this.totalRejections++;
        throw new GeminiCircuitOpenError(0);
      }
      this.currentHalfOpenProbes++;
    }

    try {
      const result = await action();
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure(err);
      throw err;
    }
  }

  public getState(): GeminiCircuitState {
    const now = this.clock();
    if (this.state === 'OPEN') {
      const activeDeadline = this.getActiveBlockDeadlineMs();
      if (now >= activeDeadline) {
        this.transitionTo('HALF_OPEN');
      }
    }
    return this.state;
  }

  public getMetrics(): GeminiCircuitMetrics {
    return {
      state: this.getState(),
      consecutiveFailures: this.consecutiveFailures,
      activeCooldownMs: this.activeCooldownMs,
      openUntilMs: this.openUntilMs,
      retryAfterUntilMs: this.retryAfterUntilMs,
      lastRetryAfterMs: this.lastRetryAfterMs,
      lastFailureTime: this.lastFailureTime,
      lastFailureCategory: this.lastFailureCategory,
      lastStateChange: this.lastStateChange,
      totalCalls: this.totalCalls,
      totalFailures: this.totalFailures,
      totalRejections: this.totalRejections,
    };
  }

  /**
   * Returns a passive, read-only snapshot without triggering state transitions.
   */
  public getPassiveMetrics(): {
    state: GeminiCircuitState;
    consecutiveFailures: number;
    totalCalls: number;
    totalFailures: number;
    totalSuccesses: number;
    totalRejections: number;
  } {
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      totalCalls: this.totalCalls,
      totalFailures: this.totalFailures,
      totalSuccesses: this.totalSuccesses,
      totalRejections: this.totalRejections,
    };
  }

  public reset(): void {
    this.consecutiveFailures = 0;
    this.currentHalfOpenProbes = 0;
    this.activeCooldownMs = this.cooldownMs;
    this.openUntilMs = null;
    this.retryAfterUntilMs = null;
    this.lastRetryAfterMs = null;
    this.lastFailureTime = null;
    this.lastFailureCategory = null;
    this.transitionTo('CLOSED');
  }

  private getActiveBlockDeadlineMs(): number {
    const fallbackDeadline = (this.lastFailureTime ?? this.lastStateChange) + this.activeCooldownMs;
    return Math.max(this.openUntilMs ?? 0, this.retryAfterUntilMs ?? 0, fallbackDeadline);
  }

  private onSuccess(): void {
    if (this.totalSuccesses < Number.MAX_SAFE_INTEGER) {
      this.totalSuccesses++;
    }
    const now = this.clock();
    if (this.retryAfterUntilMs !== null && now < this.retryAfterUntilMs) {
      // A concurrently started call completed after a later Retry-After already opened the circuit:
      // never clear or shorten the active Retry-After window.
      if (this.state === 'HALF_OPEN') {
        this.currentHalfOpenProbes = Math.max(0, this.currentHalfOpenProbes - 1);
      }
      return;
    }

    if (this.state === 'HALF_OPEN') {
      this.currentHalfOpenProbes = 0;
      this.consecutiveFailures = 0;
      this.activeCooldownMs = this.cooldownMs;
      this.openUntilMs = null;
      this.retryAfterUntilMs = null;
      this.lastRetryAfterMs = null;
      this.transitionTo('CLOSED');
    } else if (this.state === 'CLOSED') {
      this.consecutiveFailures = 0;
      this.activeCooldownMs = this.cooldownMs;
      this.openUntilMs = null;
      this.retryAfterUntilMs = null;
      this.lastRetryAfterMs = null;
    }
  }

  private onFailure(error: unknown): void {
    const classified = classifyGeminiFailure(error);
    if (!classified.isAvailabilityFailure) {
      if (this.state === 'HALF_OPEN') {
        this.currentHalfOpenProbes = Math.max(0, this.currentHalfOpenProbes - 1);
      }
      return;
    }

    const now = this.clock();
    this.totalFailures++;
    this.consecutiveFailures++;
    this.lastFailureTime = now;
    this.lastFailureCategory = classified.category;

    const rawRetryAfterMs = classified.retryAfterMs;
    const hasPositiveRetryAfter =
      typeof rawRetryAfterMs === 'number' && Number.isFinite(rawRetryAfterMs) && rawRetryAfterMs > 0;
    const boundedRetryAfterMs = hasPositiveRetryAfter
      ? Math.min(rawRetryAfterMs, this.maxRetryAfterMs)
      : null;

    if (boundedRetryAfterMs !== null) {
      this.lastRetryAfterMs = boundedRetryAfterMs;
      const retryAfterDeadline = now + boundedRetryAfterMs;
      this.retryAfterUntilMs = Math.max(this.retryAfterUntilMs ?? 0, retryAfterDeadline);
    } else {
      this.lastRetryAfterMs = null;
    }

    const thresholdOrHalfOpenTripped =
      this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold;

    if (thresholdOrHalfOpenTripped || boundedRetryAfterMs !== null) {
      this.currentHalfOpenProbes = 0;
      const defaultCooldownDeadline = thresholdOrHalfOpenTripped ? now + this.cooldownMs : 0;
      const retryAfterDeadline = this.retryAfterUntilMs ?? 0;
      const existingOpenDeadline = this.openUntilMs ?? 0;
      const nextOpenDeadline = Math.max(
        existingOpenDeadline,
        retryAfterDeadline,
        defaultCooldownDeadline
      );
      this.openUntilMs = nextOpenDeadline;
      this.activeCooldownMs = Math.max(0, nextOpenDeadline - now);
      this.transitionTo('OPEN');
    }
  }

  private transitionTo(newState: GeminiCircuitState): void {
    if (this.state !== newState) {
      this.state = newState;
      this.lastStateChange = this.clock();
    }
  }
}
