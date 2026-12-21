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

const OPEN_METEO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/;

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

  constructor(defaultTimeoutMs = 4000) {
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  public async isAvailable(): Promise<boolean> {
    return true;
  }

  public async getForecast(params: MarineForecastParams): Promise<NormalizedMarineForecast> {
    if (!isValidCoordinate(params.latitude, params.longitude)) {
      throw new MarineDataValidationError(
        `Invalid coordinates: latitude=${params.latitude}, longitude=${params.longitude}`
      );
    }

    const lat = Math.round(params.latitude * 100) / 100;
    const lon = Math.round(params.longitude * 100) / 100;
    const days = Math.min(7, Math.max(1, params.days || 3));
    const timeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;

    const marineUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${lat}&longitude=${lon}&hourly=wave_height,wave_period,wave_direction,wind_wave_height&forecast_days=${days}&timezone=UTC`;
    const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=wind_speed_10m,wind_direction_10m,surface_pressure,temperature_2m&forecast_days=${days}&timezone=UTC`;

    let marineRes: Response;
    let weatherRes: Response;
    const retrievalTimestamp = new Date().toISOString();

    try {
      [marineRes, weatherRes] = await Promise.all([
        fetch(marineUrl, { signal: AbortSignal.timeout(timeoutMs) }),
        fetch(weatherUrl, { signal: AbortSignal.timeout(timeoutMs) }),
      ]);
    } catch (err: any) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new MarineProviderTimeoutError(this.providerId, timeoutMs);
      }
      throw new MarineProviderError(
        `Failed to reach Open-Meteo API: ${err?.message || String(err)}`,
        this.providerId
      );
    }

    if (!marineRes.ok || !weatherRes.ok) {
      const failedStatus = !marineRes.ok ? marineRes.status : weatherRes.status;
      throw new MarineProviderError(
        `Open-Meteo returned HTTP error status ${failedStatus}`,
        this.providerId,
        failedStatus
      );
    }

    let marineJson: unknown;
    let weatherJson: unknown;

    try {
      [marineJson, weatherJson] = await Promise.all([
        marineRes.json(),
        weatherRes.json(),
      ]);
    } catch (err: any) {
      throw new MarineProviderError(
        `Failed to parse Open-Meteo JSON payload: ${err?.message || String(err)}`,
        this.providerId
      );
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
      throw new MarineProviderError(
        `Open-Meteo hourly time grid length mismatch: marine=${marineTimes.length}, weather=${weatherTimes.length}`,
        this.providerId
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
        throw new MarineProviderError(
          `Invalid weather timestamp at index ${i}`,
          this.providerId
        );
      }
      if (weatherByTimestamp.has(parsedTime.iso)) {
        throw new MarineProviderError(
          `Duplicate weather timestamp detected: ${parsedTime.iso}`,
          this.providerId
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
        throw new MarineProviderError(
          `Invalid marine timestamp at index ${i}`,
          this.providerId
        );
      }
      if (seenMarineTimestamps.has(parsedTime.iso)) {
        throw new MarineProviderError(
          `Duplicate marine timestamp detected: ${parsedTime.iso}`,
          this.providerId
        );
      }
      if (parsedTime.ms <= previousMarineMs) {
        throw new MarineProviderError(
          `Marine timestamps are not strictly chronological at index ${i}`,
          this.providerId
        );
      }
      seenMarineTimestamps.add(parsedTime.iso);
      previousMarineMs = parsedTime.ms;

      const weatherSample = weatherByTimestamp.get(parsedTime.iso);
      if (!weatherSample) {
        throw new MarineProviderError(
          `Missing matching weather observation for timestamp ${parsedTime.iso}`,
          this.providerId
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
      throw new MarineProviderError(
        'Open-Meteo returned no valid aligned hourly observations',
        this.providerId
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

  private extractAndValidateHourly(
    payload: unknown,
    sourceLabel: 'marine' | 'weather',
    requiredSeries: readonly string[]
  ): Record<string, unknown> {
    if (!isRecord(payload)) {
      throw new MarineProviderError(
        `Invalid Open-Meteo ${sourceLabel} JSON structure: expected object`,
        this.providerId
      );
    }

    const hourly = payload.hourly;
    if (!isRecord(hourly)) {
      throw new MarineProviderError(
        `Invalid Open-Meteo ${sourceLabel} payload: missing hourly object`,
        this.providerId
      );
    }

    const time = hourly.time;
    if (!Array.isArray(time) || time.length === 0) {
      throw new MarineProviderError(
        `Invalid Open-Meteo ${sourceLabel} payload: hourly.time must be a non-empty array`,
        this.providerId
      );
    }

    for (const seriesName of requiredSeries) {
      const series = hourly[seriesName];
      if (!Array.isArray(series)) {
        throw new MarineProviderError(
          `Invalid Open-Meteo ${sourceLabel} payload: missing hourly.${seriesName} array`,
          this.providerId
        );
      }
      if (series.length !== time.length) {
        throw new MarineProviderError(
          `Invalid Open-Meteo ${sourceLabel} payload: hourly.${seriesName} length (${series.length}) does not match hourly.time length (${time.length})`,
          this.providerId
        );
      }
    }

    return hourly;
  }
}
