import { describe, it, expect, vi, afterEach } from 'vitest';
import { OpenMeteoMarineProvider } from '../src/services/marine/providers/openMeteoProvider';
import { MarineProviderError } from '../src/domain/marineModels';

function mockOpenMeteoFetch(marinePayload: unknown, weatherPayload: unknown) {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url.includes('marine-api.open-meteo.com')) {
      return Promise.resolve(new Response(JSON.stringify(marinePayload), { status: 200 }));
    }
    if (url.includes('api.open-meteo.com')) {
      return Promise.resolve(new Response(JSON.stringify(weatherPayload), { status: 200 }));
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`));
  });
  global.fetch = fetchMock;
  return fetchMock;
}

function validMarine(times = ['2026-11-08T00:00', '2026-11-08T01:00']) {
  return {
    hourly: {
      time: times,
      wave_height: times.map((_, i) => 1.2 + i * 0.2),
      wave_period: times.map((_, i) => 8 + i),
      wave_direction: times.map((_, i) => 300 + i * 5),
    },
  };
}

function validWeather(times = ['2026-11-08T00:00', '2026-11-08T01:00']) {
  return {
    hourly: {
      time: times,
      wind_speed_10m: times.map((_, i) => 12 + i * 3),
      wind_direction_10m: times.map((_, i) => 40 + i * 10),
      surface_pressure: times.map((_, i) => 1015 - i),
      temperature_2m: times.map((_, i) => 18 + i * 0.5),
    },
  };
}

describe('Open-Meteo Marine Validation & Time Alignment (P2.13-T9)', () => {
  const originalFetch = global.fetch;
  const originalTz = process.env.TZ;
  const provider = new OpenMeteoMarineProvider(2000);

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalTz;
    }
    vi.restoreAllMocks();
  });

  describe('F1: Valid responses and explicit timezone=UTC request', () => {
    it('requests timezone=UTC on both Open-Meteo URLs and normalizes valid aligned observations', async () => {
      const fetchMock = mockOpenMeteoFetch(validMarine(), validWeather());

      const res = await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 2 });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const calledUrls = fetchMock.mock.calls.map((c) => String(c[0]));
      for (const url of calledUrls) {
        expect(url).toContain('timezone=UTC');
      }

      expect(res.hourly).toHaveLength(2);
      expect(res.hourly[0].time).toBe('2026-11-08T00:00:00.000Z');
      expect(res.hourly[1].time).toBe('2026-11-08T01:00:00.000Z');
      expect(res.provenance.sourceGeneratedAt).toBe('2026-11-08T00:00:00.000Z');
      expect(res.provenance.confidenceScore).toBe(0.9);
      expect(res.provenance.isSimulatedFallback).toBe(false);
    });
  });

  describe('F2: Numeric validation with Number.isFinite', () => {
    it('excludes observations containing NaN, Infinity, -Infinity, strings, nulls, or invalid bounds', async () => {
      const badCases: Array<{ label: string; marine?: unknown; weather?: unknown }> = [
        {
          label: 'Infinity wave_height',
          marine: {
            hourly: {
              time: ['2026-11-08T00:00:00Z'],
              wave_height: [Infinity],
              wave_period: [9],
              wave_direction: [300],
            },
          },
          weather: validWeather(['2026-11-08T00:00:00Z']),
        },
        {
          label: 'String wave_height',
          marine: {
            hourly: {
              time: ['2026-11-08T00:00:00Z'],
              wave_height: ['1.5'],
              wave_period: [9],
              wave_direction: [300],
            },
          },
          weather: validWeather(['2026-11-08T00:00:00Z']),
        },
        {
          label: 'Negative wave_height',
          marine: {
            hourly: {
              time: ['2026-11-08T00:00:00Z'],
              wave_height: [-0.5],
              wave_period: [9],
              wave_direction: [300],
            },
          },
          weather: validWeather(['2026-11-08T00:00:00Z']),
        },
        {
          label: 'Negative wind_speed_10m',
          marine: validMarine(['2026-11-08T00:00:00Z']),
          weather: {
            hourly: {
              time: ['2026-11-08T00:00:00Z'],
              wind_speed_10m: [-5],
              wind_direction_10m: [40],
              surface_pressure: [1015],
              temperature_2m: [18],
            },
          },
        },
        {
          label: 'Zero surface_pressure',
          marine: validMarine(['2026-11-08T00:00:00Z']),
          weather: {
            hourly: {
              time: ['2026-11-08T00:00:00Z'],
              wind_speed_10m: [10],
              wind_direction_10m: [40],
              surface_pressure: [0],
              temperature_2m: [18],
            },
          },
        },
      ];

      for (const tc of badCases) {
        mockOpenMeteoFetch(tc.marine, tc.weather);
        await expect(
          provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 }),
          tc.label
        ).rejects.toThrow(MarineProviderError);
      }

      // Raw JSON with NaN / Infinity cannot be passed via JSON.stringify; simulate parsed JSON directly
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.includes('marine-api.open-meteo.com')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              hourly: {
                time: ['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z', '2026-11-08T02:00:00Z', '2026-11-08T03:00:00Z'],
                wave_height: [NaN, Infinity, -Infinity, 1.4],
                wave_period: [9, 9, 9, 10],
                wave_direction: [300, 300, 300, 310],
              },
            }),
          } as Response);
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () =>
            validWeather([
              '2026-11-08T00:00:00Z',
              '2026-11-08T01:00:00Z',
              '2026-11-08T02:00:00Z',
              '2026-11-08T03:00:00Z',
            ]),
        } as Response);
      });

      const partialRes = await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      expect(partialRes.hourly).toHaveLength(1);
      expect(partialRes.hourly[0].time).toBe('2026-11-08T03:00:00.000Z');
      expect(partialRes.hourly[0].waveHeightMeters).toBe(1.4);
      // 1/4 valid observations -> confidence reduced proportionally from 0.9
      expect(partialRes.provenance.confidenceScore).toBe(0.23);
    });
  });

  describe('F3: Direction handling (never coerce null/missing to 0)', () => {
    it('preserves genuine 0° directions and excludes null or invalid directions', async () => {
      mockOpenMeteoFetch(
        {
          hourly: {
            time: ['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z', '2026-11-08T02:00:00Z'],
            wave_height: [1.0, 1.2, 1.4],
            wave_period: [8, 9, 10],
            wave_direction: [0, null, 270],
          },
        },
        {
          hourly: {
            time: ['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z', '2026-11-08T02:00:00Z'],
            wind_speed_10m: [10, 12, 14],
            wind_direction_10m: [0, 90, null],
            surface_pressure: [1016, 1015, 1014],
            temperature_2m: [18, 18.2, 18.5],
          },
        }
      );

      const res = await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      expect(res.hourly).toHaveLength(1);
      expect(res.hourly[0].time).toBe('2026-11-08T00:00:00.000Z');
      expect(res.hourly[0].waveDirectionDegrees).toBe(0);
      expect(res.hourly[0].windDirectionDegrees).toBe(0);
      // 1/3 complete observations -> confidenceScore strictly below 0.9
      expect(res.provenance.confidenceScore).toBe(0.3);
      expect(res.provenance.confidenceScore).toBeLessThan(0.9);
    });
  });

  describe('F4: UTC timestamps and timestamp-based alignment', () => {
    it('aligns weather and marine observations strictly by timestamp even when weather series is reordered', async () => {
      mockOpenMeteoFetch(
        {
          hourly: {
            time: ['2026-11-08T00:00', '2026-11-08T01:00'],
            wave_height: [1.1, 2.2],
            wave_period: [8, 12],
            wave_direction: [300, 320],
          },
        },
        {
          hourly: {
            // Reversed order + explicit UTC/offset format matching the same instants
            time: ['2026-11-08T02:00:00+01:00', '2026-11-08T00:00:00Z'],
            wind_speed_10m: [40, 10],
            wind_direction_10m: [180, 45],
            surface_pressure: [1005, 1020],
            temperature_2m: [16, 20],
          },
        }
      );

      const res = await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      expect(res.hourly).toHaveLength(2);
      expect(res.hourly[0]).toMatchObject({
        time: '2026-11-08T00:00:00.000Z',
        waveHeightMeters: 1.1,
        windSpeedKmh: 10,
        pressureHpa: 1020,
        surfaceTemperatureCelsius: 20,
      });
      expect(res.hourly[1]).toMatchObject({
        time: '2026-11-08T01:00:00.000Z',
        waveHeightMeters: 2.2,
        windSpeedKmh: 40,
        pressureHpa: 1005,
        surfaceTemperatureCelsius: 16,
      });
    });

    it('rejects invalid, impossible, duplicated, non-chronological, and mismatched timestamps without RangeError', async () => {
      const invalidTimestampSets: Array<{ label: string; marine: string[]; weather: string[] }> = [
        { label: 'invalid string', marine: ['not-a-date'], weather: ['not-a-date'] },
        { label: 'impossible calendar date', marine: ['2026-02-30T00:00:00Z'], weather: ['2026-02-30T00:00:00Z'] },
        {
          label: 'duplicate marine timestamp',
          marine: ['2026-11-08T00:00:00Z', '2026-11-08T00:00:00Z'],
          weather: ['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z'],
        },
        {
          label: 'non-chronological marine timestamps',
          marine: ['2026-11-08T01:00:00Z', '2026-11-08T00:00:00Z'],
          weather: ['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z'],
        },
        {
          label: 'mismatched weather timestamp',
          marine: ['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z'],
          weather: ['2026-11-08T00:00:00Z', '2026-11-08T02:00:00Z'],
        },
      ];

      for (const tc of invalidTimestampSets) {
        mockOpenMeteoFetch(validMarine(tc.marine), validWeather(tc.weather));
        await expect(
          provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 }),
          tc.label
        ).rejects.toThrow(MarineProviderError);
      }
    });

    it('interprets bare timestamps in UTC regardless of process.env.TZ', async () => {
      process.env.TZ = 'America/New_York';
      mockOpenMeteoFetch(
        validMarine(['2026-11-08T00:00']),
        validWeather(['2026-11-08T00:00'])
      );

      const res = await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      expect(res.hourly[0].time).toBe('2026-11-08T00:00:00.000Z');
      expect(res.provenance.sourceGeneratedAt).toBe('2026-11-08T00:00:00.000Z');
    });
  });

  describe('F5: Malformed structures', () => {
    it('rejects missing hourly, non-array time, empty arrays, missing series, and mismatched lengths', async () => {
      const malformedCases: Array<{ label: string; marine: unknown; weather: unknown }> = [
        { label: 'missing marine hourly', marine: {}, weather: validWeather() },
        { label: 'missing weather hourly', marine: validMarine(), weather: {} },
        { label: 'non-array time', marine: { hourly: { time: '2026-11-08T00:00' } }, weather: validWeather() },
        { label: 'empty time array', marine: validMarine([]), weather: validWeather([]) },
        {
          label: 'missing wave_direction array',
          marine: {
            hourly: {
              time: ['2026-11-08T00:00:00Z'],
              wave_height: [1.0],
              wave_period: [9],
            },
          },
          weather: validWeather(['2026-11-08T00:00:00Z']),
        },
        {
          label: 'series length mismatch within marine',
          marine: {
            hourly: {
              time: ['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z'],
              wave_height: [1.0],
              wave_period: [9, 10],
              wave_direction: [300, 310],
            },
          },
          weather: validWeather(),
        },
        {
          label: 'grid length mismatch between marine and weather',
          marine: validMarine(['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z']),
          weather: validWeather(['2026-11-08T00:00:00Z']),
        },
        {
          label: 'null payload',
          marine: null,
          weather: validWeather(),
        },
      ];

      for (const tc of malformedCases) {
        mockOpenMeteoFetch(tc.marine, tc.weather);
        await expect(
          provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 }),
          tc.label
        ).rejects.toThrow(MarineProviderError);
      }
    });
  });

  describe('F6: Confidence score honesty', () => {
    it('scales confidenceScore proportionally to completeness and stays within [0, 0.9]', async () => {
      mockOpenMeteoFetch(
        {
          hourly: {
            time: ['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z'],
            wave_height: [1.2, null],
            wave_period: [9, 10],
            wave_direction: [300, 310],
          },
        },
        validWeather(['2026-11-08T00:00:00Z', '2026-11-08T01:00:00Z'])
      );

      const partial = await provider.getForecast({ latitude: 33.58, longitude: -7.61, days: 1 });
      expect(partial.hourly).toHaveLength(1);
      expect(partial.provenance.confidenceScore).toBe(0.45);
      expect(partial.provenance.confidenceScore).toBeGreaterThanOrEqual(0);
      expect(partial.provenance.confidenceScore).toBeLessThan(0.9);
      expect(partial.provenance.forecastHorizonHours).toBe(1);
    });
  });
});
