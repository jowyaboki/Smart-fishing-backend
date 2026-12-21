import {
  IMarineForecastProvider,
  MarineForecastParams,
  NormalizedMarineForecast,
  HourlyMarineCondition,
  MarineProviderError,
  MarineProviderTimeoutError,
  MarineDataValidationError,
  DEFAULT_MARINE_UNITS,
  normalizeDegrees,
  isValidCoordinate,
} from '../../../domain/marineModels';
import { MoroccanSpotResolver } from './moroccanSpotResolver';

const BASE_OPEN_METEO_CONFIDENCE = 0.9;

/**
 * Maximum permitted response body size per Open-Meteo endpoint (1 MiB).
 * A 7-day (168h) hourly Open-Meteo payload for 4 series is ~10 KB typical;
 * 1 MiB leaves >100x headroom while strictly bounding peak memory per request.
 */
export const MAX_OPEN_METEO_RESPONSE_BYTES = 1024 * 1024;

/**
 * Maximum honored Retry-After delay (5 minutes) to prevent unbounded waits
 * from extreme or malformed upstream headers.
 */
export const MAX_RETRY_AFTER_MS = 300_000;

export type OpenMeteoSource = 'marine' | 'weather';

export type OpenMeteoDataErrorReason =
  | 'invalid_json'
  | 'invalid_structure'
  | 'invalid_timestamp'
  | 'alignment_mismatch'
  | 'no_valid_observations';

export interface OpenMeteoForecastParams extends MarineForecastParams {
  signal?: AbortSignal;
}

export class OpenMeteoDataError extends MarineProviderError {
  public readonly reason: OpenMeteoDataErrorReason;
  public readonly isDataError = true;
  public readonly cause?: unknown;

  constructor(
    message: string,
    providerId: string,
    reason: OpenMeteoDataErrorReason,
    cause?: unknown
  ) {
    super(message, providerId);
    this.name = 'OpenMeteoDataError';
    this.reason = reason;
    this.cause = cause;
    Object.setPrototypeOf(this, OpenMeteoDataError.prototype);
  }
}

export class OpenMeteoResponseTooLargeError extends MarineProviderError {
  public readonly source: OpenMeteoSource;
  public readonly maxBytes: number;
  public readonly observedBytes: number;

  constructor(
    providerId: string,
    source: OpenMeteoSource,
    maxBytes: number,
    observedBytes: number
  ) {
    super(
      `Open-Meteo ${source} response exceeded maximum allowed size (${observedBytes} > ${maxBytes} bytes)`,
      providerId
    );
    this.name = 'OpenMeteoResponseTooLargeError';
    this.source = source;
    this.maxBytes = maxBytes;
    this.observedBytes = observedBytes;
    Object.setPrototypeOf(this, OpenMeteoResponseTooLargeError.prototype);
  }
}

export class OpenMeteoHttpError extends MarineProviderError {
  public readonly source: OpenMeteoSource;
  public readonly retryAfterMs?: number;

  constructor(
    source: OpenMeteoSource,
    statusCode: number,
    providerId: string,
    retryAfterMs?: number
  ) {
    super(
      `Open-Meteo ${source} returned HTTP error status ${statusCode}`,
      providerId,
      statusCode
    );
    this.name = 'OpenMeteoHttpError';
    this.source = source;
    this.retryAfterMs = retryAfterMs;
    Object.setPrototypeOf(this, OpenMeteoHttpError.prototype);
  }
}

export class OpenMeteoAbortError extends Error {
  public readonly providerId: string;
  public readonly isCancelled = true;
  public readonly cause?: unknown;

  constructor(providerId: string, cause?: unknown) {
    super(`[${providerId}] Open-Meteo request was cancelled`);
    this.name = 'AbortError';
    this.providerId = providerId;
    this.cause = cause;
    Object.setPrototypeOf(this, OpenMeteoAbortError.prototype);
  }
}

const OPEN_METEO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/;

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

// RFC 9110 §5.6.7 IMF-fixdate (preferred), obsolete RFC 850, obsolete asctime
const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC_850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

const MARINE_REQUIRED_SERIES = ['wave_height', 'wave_period', 'wave_direction'] as const;
const WEATHER_REQUIRED_SERIES = [
  'wind_speed_10m',
  'wind_direction_10m',
  'surface_pressure',
  'temperature_2m',
] as const;

interface ParsedUtcTimestamp {
  iso: string;
  ms: number;
}

interface RawWeatherSample {
  windSpeed: unknown;
  windDirection: unknown;
  pressure: unknown;
  temperature: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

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
 * Defensively parses an HTTP Retry-After header (RFC 9110 §10.2.3).
 * Supports delay-seconds and HTTP-date formats, clamps to [0, maxDelayMs],
 * and returns undefined for empty, negative, malformed, or non-finite values.
 */
export function parseRetryAfterHeader(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  maxDelayMs: number = MAX_RETRY_AFTER_MS
): number | undefined {
  if (typeof headerValue !== 'string') {
    return undefined;
  }

  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const effectiveMaxMs =
    Number.isFinite(maxDelayMs) && maxDelayMs >= 0 ? Math.floor(maxDelayMs) : MAX_RETRY_AFTER_MS;

  if (RETRY_AFTER_SECONDS_RE.test(trimmed)) {
    const seconds = Number(trimmed);
    const maxSeconds = effectiveMaxMs / 1000;
    if (!Number.isFinite(seconds) || seconds > maxSeconds) {
      return effectiveMaxMs;
    }
    if (seconds < 0) {
      return undefined;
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
  if (!Number.isFinite(deltaMs)) {
    return undefined;
  }
  if (deltaMs <= 0) {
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

async function safeCancelBody(body: ReadableStream<Uint8Array> | null | undefined): Promise<void> {
  if (!body || typeof body.cancel !== 'function') {
    return;
  }
  try {
    await body.cancel();
  } catch {
    // Ignore cancellation failures while releasing stream resources
  }
}

async function safeCancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown
): Promise<void> {
  try {
    await reader.cancel(reason);
  } catch {
    // Ignore cancellation failures while releasing stream resources
  }
}

function parseOpenMeteoUtcTimestamp(raw: unknown): ParsedUtcTimestamp | null {
  if (typeof raw !== 'string') {
    return null;
  }

  const match = OPEN_METEO_TIMESTAMP_RE.exec(raw);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const tz = match[8];

  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  // Verify calendar day exists (rejects e.g. 2026-02-29, 2026-02-30, 2026-04-31)
  const calendarCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day ||
    calendarCheck.getUTCHours() !== hour ||
    calendarCheck.getUTCMinutes() !== minute ||
    calendarCheck.getUTCSeconds() !== second
  ) {
    return null;
  }

  if (tz && tz !== 'Z') {
    const offsetHour = Number(tz.slice(1, 3));
    const offsetMinute = Number(tz.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) {
      return null;
    }
  }

  // Bare timestamps returned with timezone=UTC must always be interpreted as UTC
  const normalizedInput = tz ? raw : `${raw}Z`;
  const parsedDate = new Date(normalizedInput);
  const ms = parsedDate.getTime();
  if (!Number.isFinite(ms)) {
    return null;
  }

  return {
    iso: parsedDate.toISOString(),
    ms,
  };
}

export class OpenMeteoMarineProvider implements IMarineForecastProvider {
  public readonly providerId = 'open-meteo';
  private readonly defaultTimeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(
    defaultTimeoutMs = 4000,
    maxResponseBytes = MAX_OPEN_METEO_RESPONSE_BYTES
  ) {
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.maxResponseBytes =
      Number.isFinite(maxResponseBytes) && maxResponseBytes > 0
        ? Math.floor(maxResponseBytes)
        : MAX_OPEN_METEO_RESPONSE_BYTES;
  }

  public async isAvailable(): Promise<boolean> {
    return true;
  }

  public async getForecast(params: OpenMeteoForecastParams): Promise<NormalizedMarineForecast> {
    if (!isValidCoordinate(params.latitude, params.longitude)) {
      throw new MarineDataValidationError(
        `Invalid coordinates: latitude=${params.latitude}, longitude=${params.longitude}`
      );
    }

    if (params.signal?.aborted) {
      throw new OpenMeteoAbortError(this.providerId, params.signal.reason);
    }

    const lat = Math.round(params.latitude * 100) / 100;
    const lon = Math.round(params.longitude * 100) / 100;
    const days = Math.min(7, Math.max(1, params.days || 3));
    const timeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;

    const marineUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${lat}&longitude=${lon}&hourly=wave_height,wave_period,wave_direction,wind_wave_height&forecast_days=${days}&timezone=UTC`;
    const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=wind_speed_10m,wind_direction_10m,surface_pressure,temperature_2m&forecast_days=${days}&timezone=UTC`;

    const retrievalTimestamp = new Date().toISOString();
    const operationController = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    let hasFirstError = false;
    let firstError: unknown = null;

    const recordFirstAndAbort = (err: unknown): void => {
      if (!hasFirstError) {
        hasFirstError = true;
        firstError = err;
      }
      if (!operationController.signal.aborted) {
        operationController.abort(err);
      }
    };

    const normalizeTransportError = (err: unknown): Error => {
      if (
        err instanceof OpenMeteoDataError ||
        err instanceof OpenMeteoResponseTooLargeError ||
        err instanceof OpenMeteoHttpError ||
        err instanceof OpenMeteoAbortError ||
        err instanceof MarineProviderTimeoutError ||
        err instanceof MarineProviderError
      ) {
        return err;
      }

      const errorLike = err as { name?: string; message?: string } | null | undefined;
      if (timedOut || errorLike?.name === 'TimeoutError') {
        return new MarineProviderTimeoutError(this.providerId, timeoutMs);
      }
      if (externallyAborted || errorLike?.name === 'AbortError') {
        return new OpenMeteoAbortError(this.providerId, err);
      }
      return new MarineProviderError(
        `Failed to reach Open-Meteo API: ${errorLike?.message || String(err)}`,
        this.providerId
      );
    };

    const onExternalAbort = (): void => {
      if (!operationController.signal.aborted) {
        externallyAborted = true;
        const abortErr = new OpenMeteoAbortError(this.providerId, params.signal?.reason);
        recordFirstAndAbort(abortErr);
      }
    };

    const timeoutTimer = setTimeout(() => {
      if (!operationController.signal.aborted) {
        timedOut = true;
        const timeoutErr = new MarineProviderTimeoutError(this.providerId, timeoutMs);
        recordFirstAndAbort(timeoutErr);
      }
    }, timeoutMs);

    if (params.signal) {
      params.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const fetchAndReadJson = async (source: OpenMeteoSource): Promise<unknown> => {
      const url = source === 'marine' ? marineUrl : weatherUrl;
      let res: Response;

      try {
        res = await fetch(url, { signal: operationController.signal });
      } catch (err: unknown) {
        const normalized = normalizeTransportError(err);
        recordFirstAndAbort(normalized);
        throw normalized;
      }

      if (operationController.signal.aborted) {
        await safeCancelBody(res.body);
        throw hasFirstError ? firstError : normalizeTransportError(operationController.signal.reason);
      }

      if (!res.ok) {
        const retryAfterMs =
          res.status === 429 || res.status >= 500
            ? parseRetryAfterHeader(res.headers?.get('retry-after'))
            : undefined;
        await safeCancelBody(res.body);
        const httpErr = new OpenMeteoHttpError(source, res.status, this.providerId, retryAfterMs);
        recordFirstAndAbort(httpErr);
        throw httpErr;
      }

      try {
        return await this.readBoundedJson(
          res,
          source,
          operationController.signal,
          normalizeTransportError
        );
      } catch (err: unknown) {
        const normalized = normalizeTransportError(err);
        recordFirstAndAbort(normalized);
        throw normalized;
      }
    };

    let marineJson: unknown;
    let weatherJson: unknown;

    try {
      const [marineSettled, weatherSettled] = await Promise.allSettled([
        fetchAndReadJson('marine'),
        fetchAndReadJson('weather'),
      ]);

      if (hasFirstError) {
        throw firstError;
      }
      if (marineSettled.status === 'rejected') {
        throw normalizeTransportError(marineSettled.reason);
      }
      if (weatherSettled.status === 'rejected') {
        throw normalizeTransportError(weatherSettled.reason);
      }

      marineJson = marineSettled.value;
      weatherJson = weatherSettled.value;
    } finally {
      clearTimeout(timeoutTimer);
      if (params.signal) {
        params.signal.removeEventListener('abort', onExternalAbort);
      }
    }

    const marineHourly = this.extractAndValidateHourly(
      marineJson,
      'marine',
      MARINE_REQUIRED_SERIES
    );
    const weatherHourly = this.extractAndValidateHourly(
      weatherJson,
      'weather',
      WEATHER_REQUIRED_SERIES
    );

    const marineTimes = marineHourly.time as unknown[];
    const weatherTimes = weatherHourly.time as unknown[];

    if (marineTimes.length !== weatherTimes.length) {
      throw new OpenMeteoDataError(
        `Open-Meteo hourly time grid length mismatch: marine=${marineTimes.length}, weather=${weatherTimes.length}`,
        this.providerId,
        'alignment_mismatch'
      );
    }

    // Index weather observations by canonical UTC timestamp (never rely on array position)
    const weatherByTimestamp = new Map<string, RawWeatherSample>();
    const windSpeedSeries = weatherHourly.wind_speed_10m as unknown[];
    const windDirectionSeries = weatherHourly.wind_direction_10m as unknown[];
    const pressureSeries = weatherHourly.surface_pressure as unknown[];
    const temperatureSeries = weatherHourly.temperature_2m as unknown[];

    for (let i = 0; i < weatherTimes.length; i++) {
      const parsedTime = parseOpenMeteoUtcTimestamp(weatherTimes[i]);
      if (!parsedTime) {
        throw new OpenMeteoDataError(
          `Invalid weather timestamp at index ${i}`,
          this.providerId,
          'invalid_timestamp'
        );
      }
      if (weatherByTimestamp.has(parsedTime.iso)) {
        throw new OpenMeteoDataError(
          `Duplicate weather timestamp detected: ${parsedTime.iso}`,
          this.providerId,
          'invalid_timestamp'
        );
      }
      weatherByTimestamp.set(parsedTime.iso, {
        windSpeed: windSpeedSeries[i],
        windDirection: windDirectionSeries[i],
        pressure: pressureSeries[i],
        temperature: temperatureSeries[i],
      });
    }

    const waveHeightSeries = marineHourly.wave_height as unknown[];
    const wavePeriodSeries = marineHourly.wave_period as unknown[];
    const waveDirectionSeries = marineHourly.wave_direction as unknown[];

    const hourlyData: HourlyMarineCondition[] = [];
    const seenMarineTimestamps = new Set<string>();
    let previousMarineMs = -Infinity;
    let maxWave = -Infinity;
    let minWave = Infinity;
    let windSum = 0;

    for (let i = 0; i < marineTimes.length; i++) {
      const parsedTime = parseOpenMeteoUtcTimestamp(marineTimes[i]);
      if (!parsedTime) {
        throw new OpenMeteoDataError(
          `Invalid marine timestamp at index ${i}`,
          this.providerId,
          'invalid_timestamp'
        );
      }
      if (seenMarineTimestamps.has(parsedTime.iso)) {
        throw new OpenMeteoDataError(
          `Duplicate marine timestamp detected: ${parsedTime.iso}`,
          this.providerId,
          'invalid_timestamp'
        );
      }
      if (parsedTime.ms <= previousMarineMs) {
        throw new OpenMeteoDataError(
          `Marine timestamps are not strictly chronological at index ${i}`,
          this.providerId,
          'invalid_timestamp'
        );
      }
      seenMarineTimestamps.add(parsedTime.iso);
      previousMarineMs = parsedTime.ms;

      const weatherSample = weatherByTimestamp.get(parsedTime.iso);
      if (!weatherSample) {
        throw new OpenMeteoDataError(
          `Missing matching weather observation for timestamp ${parsedTime.iso}`,
          this.providerId,
          'alignment_mismatch'
        );
      }

      const waveHeight = parseFiniteNumber(waveHeightSeries[i]);
      const wavePeriod = parseFiniteNumber(wavePeriodSeries[i]);
      const waveDirectionRaw = parseFiniteNumber(waveDirectionSeries[i]);
      const windSpeed = parseFiniteNumber(weatherSample.windSpeed);
      const windDirectionRaw = parseFiniteNumber(weatherSample.windDirection);
      const pressure = parseFiniteNumber(weatherSample.pressure);
      const temp = parseFiniteNumber(weatherSample.temperature);

      // Exclude incomplete or invalid individual observations without coercing null to 0
      if (
        waveHeight === null || waveHeight < 0 ||
        wavePeriod === null || wavePeriod < 0 ||
        waveDirectionRaw === null ||
        windSpeed === null || windSpeed < 0 ||
        windDirectionRaw === null ||
        pressure === null || pressure <= 0 ||
        temp === null
      ) {
        continue;
      }

      const waveDirection = normalizeDegrees(waveDirectionRaw);
      const windDirection = normalizeDegrees(windDirectionRaw);

      if (waveHeight > maxWave) maxWave = waveHeight;
      if (waveHeight < minWave) minWave = waveHeight;
      windSum += windSpeed;

      hourlyData.push({
        time: parsedTime.iso,
        waveHeightMeters: waveHeight,
        wavePeriodSeconds: wavePeriod,
        waveDirectionDegrees: waveDirection,
        windSpeedKmh: windSpeed,
        windDirectionDegrees: windDirection,
        surfaceTemperatureCelsius: temp,
        pressureHpa: pressure,
      });
    }

    if (hourlyData.length === 0) {
      throw new OpenMeteoDataError(
        'Open-Meteo returned no valid aligned hourly observations',
        this.providerId,
        'no_valid_observations'
      );
    }

    const avgWindSpeed = Math.round((windSum / hourlyData.length) * 10) / 10;
    const completenessRatio = hourlyData.length / marineTimes.length;
    const confidenceScore = Math.min(
      BASE_OPEN_METEO_CONFIDENCE,
      Math.max(0, Math.round(BASE_OPEN_METEO_CONFIDENCE * completenessRatio * 100) / 100)
    );

    return {
      location: {
        latitude: lat,
        longitude: lon,
        name: MoroccanSpotResolver.resolve(lat, lon),
      },
      hourly: hourlyData,
      dailySummary: {
        maxWaveHeight: maxWave,
        minWaveHeight: minWave,
        avgWindSpeed,
        recommendedTime: hourlyData[6]?.time || hourlyData[0].time,
      },
      provenance: {
        provider: this.providerId,
        retrievedAt: retrievalTimestamp,
        sourceGeneratedAt: hourlyData[0].time,
        forecastHorizonHours: hourlyData.length,
        quality: 'numerical_forecast',
        status: 'forecast',
        coordinates: { latitude: lat, longitude: lon },
        units: { ...DEFAULT_MARINE_UNITS },
        isSimulatedFallback: false,
        confidenceScore,
      },
    };
  }

  private async readBoundedJson(
    res: Response,
    source: OpenMeteoSource,
    signal: AbortSignal,
    normalizeError: (err: unknown) => Error
  ): Promise<unknown> {
    const declaredLength = parseContentLength(res.headers?.get('content-length'));
    if (declaredLength !== null && declaredLength > this.maxResponseBytes) {
      await safeCancelBody(res.body);
      throw new OpenMeteoResponseTooLargeError(
        this.providerId,
        source,
        this.maxResponseBytes,
        declaredLength
      );
    }

    let rawText: string;
    const body = res.body;

    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      const onAbortDuringRead = (): void => {
        void safeCancelReader(reader, signal.reason);
      };

      if (signal.aborted) {
        await safeCancelReader(reader, signal.reason);
        reader.releaseLock();
        throw normalizeError(signal.reason);
      }

      signal.addEventListener('abort', onAbortDuringRead, { once: true });

      try {
        while (true) {
          const { done, value } = await reader.read();

          if (signal.aborted) {
            throw normalizeError(signal.reason);
          }
          if (done) {
            break;
          }
          if (!value || value.byteLength === 0) {
            continue;
          }

          const nextTotal = totalBytes + value.byteLength;
          if (nextTotal > this.maxResponseBytes) {
            await safeCancelReader(reader, 'Response size limit exceeded');
            throw new OpenMeteoResponseTooLargeError(
              this.providerId,
              source,
              this.maxResponseBytes,
              nextTotal
            );
          }

          chunks.push(value);
          totalBytes = nextTotal;
        }
      } finally {
        signal.removeEventListener('abort', onAbortDuringRead);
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
      if (signal.aborted) {
        throw normalizeError(signal.reason);
      }
      const byteLength = new TextEncoder().encode(rawText).byteLength;
      if (byteLength > this.maxResponseBytes) {
        throw new OpenMeteoResponseTooLargeError(
          this.providerId,
          source,
          this.maxResponseBytes,
          byteLength
        );
      }
    } else if (body === undefined && typeof res.json === 'function') {
      // Support minimal Response-like mocks lacking body/text (e.g. direct NaN/Infinity fixtures)
      try {
        return await res.json();
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        throw new OpenMeteoDataError(
          `Failed to parse Open-Meteo ${source} JSON payload: ${message}`,
          this.providerId,
          'invalid_json',
          err
        );
      }
    } else {
      throw new OpenMeteoDataError(
        `Failed to parse Open-Meteo ${source} JSON payload: empty response body`,
        this.providerId,
        'invalid_json'
      );
    }

    try {
      return JSON.parse(rawText);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new OpenMeteoDataError(
        `Failed to parse Open-Meteo ${source} JSON payload: ${message}`,
        this.providerId,
        'invalid_json',
        err
      );
    }
  }

  private extractAndValidateHourly(
    payload: unknown,
    sourceLabel: OpenMeteoSource,
    requiredSeries: readonly string[]
  ): Record<string, unknown> {
    if (!isRecord(payload)) {
      throw new OpenMeteoDataError(
        `Invalid Open-Meteo ${sourceLabel} JSON structure: expected object`,
        this.providerId,
        'invalid_structure'
      );
    }

    const hourly = payload.hourly;
    if (!isRecord(hourly)) {
      throw new OpenMeteoDataError(
        `Invalid Open-Meteo ${sourceLabel} payload: missing hourly object`,
        this.providerId,
        'invalid_structure'
      );
    }

    const time = hourly.time;
    if (!Array.isArray(time) || time.length === 0) {
      throw new OpenMeteoDataError(
        `Invalid Open-Meteo ${sourceLabel} payload: hourly.time must be a non-empty array`,
        this.providerId,
        'invalid_structure'
      );
    }

    for (const seriesName of requiredSeries) {
      const series = hourly[seriesName];
      if (!Array.isArray(series)) {
        throw new OpenMeteoDataError(
          `Invalid Open-Meteo ${sourceLabel} payload: missing hourly.${seriesName} array`,
          this.providerId,
          'invalid_structure'
        );
      }
      if (series.length !== time.length) {
        throw new OpenMeteoDataError(
          `Invalid Open-Meteo ${sourceLabel} payload: hourly.${seriesName} length (${series.length}) does not match hourly.time length (${time.length})`,
          this.providerId,
          'invalid_structure'
        );
      }
    }

    return hourly;
  }
}
