import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SimulatedTideProvider } from '../src/services/marine/providers/simulatedTideProvider';
import { MarineDataValidationError } from '../src/domain/marineModels';

const KNOWN_NEW_MOON_UTC_MS = Date.UTC(2000, 0, 6, 18, 14, 0, 0);
const LUNAR_CYCLE_MS = 29.53058770576 * 86400 * 1000;

describe('SimulatedTideProvider Temporal & Astronomical Determinism (SF-P2.13-T13-T1)', () => {
  const provider = new SimulatedTideProvider();
  const originalFetch = global.fetch;
  let fetchGuard: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchGuard = vi.fn().mockRejectedValue(new Error('Unexpected network call in SimulatedTideProvider test'));
    global.fetch = fetchGuard as unknown as typeof global.fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    global.fetch = originalFetch;
    expect(fetchGuard).not.toHaveBeenCalled();
  });

  it('1. produces identical output across successive executions for the same targetDate', async () => {
    const targetDate = new Date('2026-11-08T12:34:56.789Z');
    const params = { latitude: 33.58, longitude: -7.61, targetDate };

    const res1 = await provider.getTidePrediction(params);
    const res2 = await provider.getTidePrediction(params);
    const res3 = await provider.getTidePrediction({
      latitude: 33.58,
      longitude: -7.61,
      targetDate: new Date('2026-11-08T12:34:56.789Z'),
    });

    expect(res1).toEqual(res2);
    expect(res2).toEqual(res3);
  });

  it('2. produces identical output regardless of system clock and never uses local Date getters', async () => {
    vi.useFakeTimers();

    const getDateSpy = vi.spyOn(Date.prototype, 'getDate');
    const getMonthSpy = vi.spyOn(Date.prototype, 'getMonth');
    const getFullYearSpy = vi.spyOn(Date.prototype, 'getFullYear');
    const getHoursSpy = vi.spyOn(Date.prototype, 'getHours');

    const targetDate = new Date('2026-11-08T00:30:00.000Z');

    vi.setSystemTime(new Date('2026-01-15T01:00:00Z'));
    const resAtSystemTimeA = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate,
    });

    vi.setSystemTime(new Date('2028-07-22T19:45:12Z'));
    const resAtSystemTimeB = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate,
    });

    vi.setSystemTime(new Date('1998-05-01T09:15:00Z'));
    const resAtSystemTimeC = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate,
    });

    expect(resAtSystemTimeA).toEqual(resAtSystemTimeB);
    expect(resAtSystemTimeB).toEqual(resAtSystemTimeC);

    expect(getDateSpy).not.toHaveBeenCalled();
    expect(getMonthSpy).not.toHaveBeenCalled();
    expect(getFullYearSpy).not.toHaveBeenCalled();
    expect(getHoursSpy).not.toHaveBeenCalled();
  });

  it('3. reflects targetDate hours and sub-second precision in currentTide and provenance timestamps', async () => {
    const r01 = await provider.getTidePrediction({
      latitude: 33.58,
      longitude: -7.61,
      targetDate: new Date('2026-11-08T01:15:00.000Z'),
    });
    const r06 = await provider.getTidePrediction({
      latitude: 33.58,
      longitude: -7.61,
      targetDate: new Date('2026-11-08T06:15:00.000Z'),
    });
    const r10 = await provider.getTidePrediction({
      latitude: 33.58,
      longitude: -7.61,
      targetDate: new Date('2026-11-08T10:30:00.000Z'),
    });
    const r15 = await provider.getTidePrediction({
      latitude: 33.58,
      longitude: -7.61,
      targetDate: new Date('2026-11-08T15:45:00.250Z'),
    });
    const r22 = await provider.getTidePrediction({
      latitude: 33.58,
      longitude: -7.61,
      targetDate: new Date('2026-11-08T22:10:00.000Z'),
    });

    expect(r01.currentTide).toEqual({ type: 'Low', heightMeters: 0.7 });
    expect(r06.currentTide).toEqual({ type: 'Rising', heightMeters: 2.1 });
    expect(r10.currentTide).toEqual({ type: 'High', heightMeters: 2.8 });
    expect(r15.currentTide).toEqual({ type: 'Falling', heightMeters: 1.5 });
    expect(r22.currentTide).toEqual({ type: 'Low', heightMeters: 0.7 });

    expect(r15.provenance.sourceGeneratedAt).toBe('2026-11-08T15:45:00.250Z');
    expect(r15.provenance.retrievedAt).toBe('2026-11-08T15:45:00.250Z');
  });

  it('4. handles midnight transitions cleanly without losing or clamping hours', async () => {
    const beforeMidnight = await provider.getTidePrediction({
      latitude: 33.58,
      longitude: -7.61,
      targetDate: new Date('2026-11-08T23:59:59.999Z'),
    });
    const afterMidnight = await provider.getTidePrediction({
      latitude: 33.58,
      longitude: -7.61,
      targetDate: new Date('2026-11-09T00:00:00.000Z'),
    });
    const offsetCrossingMidnight = await provider.getTidePrediction({
      latitude: 33.58,
      longitude: -7.61,
      targetDate: new Date('2026-11-08T23:30:00-02:00'), // 2026-11-09T01:30:00.000Z
    });

    expect(beforeMidnight.date).toBe('2026-11-08');
    expect(afterMidnight.date).toBe('2026-11-09');
    expect(offsetCrossingMidnight.date).toBe('2026-11-09');
    expect(offsetCrossingMidnight.provenance.sourceGeneratedAt).toBe('2026-11-09T01:30:00.000Z');
    expect(offsetCrossingMidnight.tideEvents).toEqual(afterMidnight.tideEvents);

    // Check all 31 UTC days of a month for valid monotonic UTC ISO timestamps
    for (let day = 1; day <= 31; day++) {
      const targetDate = new Date(`2026-01-${String(day).padStart(2, '0')}T23:30:00Z`);
      const res = await provider.getTidePrediction({
        latitude: 45.0,
        longitude: 10.0,
        targetDate,
      });

      expect(res.tideEvents).toHaveLength(4);
      for (let i = 0; i < res.tideEvents.length; i++) {
        expect(res.tideEvents[i].time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
        if (i > 0) {
          expect(new Date(res.tideEvents[i].time).getTime()).toBeGreaterThan(
            new Date(res.tideEvents[i - 1].time).getTime()
          );
        }
      }
    }
  });

  it('5. handles end-of-month and leap-day transitions in UTC', async () => {
    const jan31 = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date('2026-01-31T23:59:59Z'),
    });
    const feb01 = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date('2026-02-01T00:00:01Z'),
    });
    const leapFeb29 = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date('2024-02-29T23:30:00Z'),
    });
    const mar01 = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date('2024-03-01T00:30:00Z'),
    });

    expect(jan31.date).toBe('2026-01-31');
    expect(jan31.tideEvents[0].time.startsWith('2026-01-31T')).toBe(true);
    expect(feb01.date).toBe('2026-02-01');
    expect(feb01.tideEvents[0].time.startsWith('2026-02-01T')).toBe(true);

    expect(leapFeb29.date).toBe('2024-02-29');
    expect(leapFeb29.tideEvents[3].time.startsWith('2024-02-29T')).toBe(true);
    expect(mar01.date).toBe('2024-03-01');
    expect(mar01.tideEvents[0].time.startsWith('2024-03-01T')).toBe(true);
  });

  it('6. handles end-of-year transitions in UTC (including 1999 -> 2000 and 2026 -> 2027)', async () => {
    const dec31_2026 = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date('2026-12-31T23:59:59Z'),
    });
    const jan01_2027 = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date('2027-01-01T00:00:01Z'),
    });
    const dec31_1999 = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date('1999-12-31T23:59:59Z'),
    });
    const jan01_2000 = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date('2000-01-01T00:00:01Z'),
    });

    expect(dec31_2026.date).toBe('2026-12-31');
    expect(jan01_2027.date).toBe('2027-01-01');
    expect(dec31_1999.date).toBe('1999-12-31');
    expect(jan01_2000.date).toBe('2000-01-01');
    expect(jan01_2027.tideEvents[0].time.startsWith('2027-01-01T')).toBe(true);
    expect(dec31_1999.solunar.moonPhase).not.toBe('New Moon'); // ~6.5 days before known New Moon
  });

  it('7. computes accurate, non-degenerate solunar and tide data for pre-2000 dates', async () => {
    const pre2000Dates = [
      new Date('1999-12-22T18:14:00Z'), // ~Full Moon
      new Date('1995-07-15T10:00:00Z'),
      new Date('1970-01-01T00:00:00Z'),
      new Date('1950-03-20T06:00:00Z'),
    ];

    const observedPhases = new Set<string>();
    for (const targetDate of pre2000Dates) {
      const res = await provider.getTidePrediction({
        latitude: 33.58,
        longitude: -7.61,
        targetDate,
      });

      expect(res.date).toBe(targetDate.toISOString().split('T')[0]);
      expect(res.solunar.moonIlluminationPercentage).toBeGreaterThanOrEqual(0);
      expect(res.solunar.moonIlluminationPercentage).toBeLessThanOrEqual(100);
      expect(res.solunar.rating).toBeGreaterThanOrEqual(0);
      expect(res.solunar.rating).toBeLessThanOrEqual(100);
      observedPhases.add(res.solunar.moonPhase);
    }

    expect(observedPhases.size).toBeGreaterThan(1);
  });

  it('8 & 11. maintains cycle boundary continuity around 0 and -1 lunar cycles', async () => {
    const epochBoundaries = [
      new Date(KNOWN_NEW_MOON_UTC_MS - 10_000),
      new Date(KNOWN_NEW_MOON_UTC_MS - 1),
      new Date(KNOWN_NEW_MOON_UTC_MS),
      new Date(KNOWN_NEW_MOON_UTC_MS + 1),
      new Date(KNOWN_NEW_MOON_UTC_MS + 10_000),
      new Date(KNOWN_NEW_MOON_UTC_MS - LUNAR_CYCLE_MS - 1),
      new Date(KNOWN_NEW_MOON_UTC_MS - LUNAR_CYCLE_MS),
      new Date(KNOWN_NEW_MOON_UTC_MS - LUNAR_CYCLE_MS + 1),
    ];

    for (const targetDate of epochBoundaries) {
      const res = await provider.getTidePrediction({
        latitude: 45.0,
        longitude: 10.0,
        targetDate,
      });
      expect(res.solunar.moonPhase).toBe('New Moon');
      expect(res.solunar.rating).toBe(92);
      expect(res.solunar.moonIlluminationPercentage).toBe(0);
    }
  });

  it('9 & 10. normalizes lunar cycle modulo identically for negative (pre-2000) and positive offsets', async () => {
    // Negative offsets (before 2000-01-06T18:14:00Z)
    const negFull = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date(KNOWN_NEW_MOON_UTC_MS - 0.5 * LUNAR_CYCLE_MS),
    });
    const negFirstQ = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date(KNOWN_NEW_MOON_UTC_MS - 0.75 * LUNAR_CYCLE_MS),
    });
    const negLastQ = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date(KNOWN_NEW_MOON_UTC_MS - 0.25 * LUNAR_CYCLE_MS),
    });

    // Positive offsets (after 2000-01-06T18:14:00Z)
    const posFull = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date(KNOWN_NEW_MOON_UTC_MS + 0.5 * LUNAR_CYCLE_MS),
    });
    const posFirstQ = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date(KNOWN_NEW_MOON_UTC_MS + 0.25 * LUNAR_CYCLE_MS),
    });
    const posLastQ = await provider.getTidePrediction({
      latitude: 45.0,
      longitude: 10.0,
      targetDate: new Date(KNOWN_NEW_MOON_UTC_MS + 0.75 * LUNAR_CYCLE_MS),
    });

    expect(negFull.solunar).toEqual(posFull.solunar);
    expect(negFull.solunar.moonPhase).toBe('Full Moon');
    expect(negFull.solunar.moonIlluminationPercentage).toBe(100);
    expect(negFull.solunar.rating).toBe(95);

    expect(negFirstQ.solunar).toEqual(posFirstQ.solunar);
    expect(negFirstQ.solunar.moonPhase).toBe('First Quarter');
    expect(negFirstQ.solunar.moonIlluminationPercentage).toBe(50);
    expect(negFirstQ.solunar.rating).toBe(75);

    expect(negLastQ.solunar).toEqual(posLastQ.solunar);
    expect(negLastQ.solunar.moonPhase).toBe('Last Quarter');
    expect(negLastQ.solunar.moonIlluminationPercentage).toBe(50);
    expect(negLastQ.solunar.rating).toBe(72);
  });

  it('12. rejects invalid targetDate and invalid coordinates with MarineDataValidationError', async () => {
    await expect(
      provider.getTidePrediction({
        latitude: 33.58,
        longitude: -7.61,
        targetDate: new Date('not-a-valid-date'),
      })
    ).rejects.toBeInstanceOf(MarineDataValidationError);

    await expect(
      provider.getTidePrediction({
        latitude: 33.58,
        longitude: -7.61,
        targetDate: new Date(Number.NaN),
      })
    ).rejects.toBeInstanceOf(MarineDataValidationError);

    await expect(
      provider.getTidePrediction({
        latitude: 999,
        longitude: -7.61,
        targetDate: new Date('2026-11-08T12:00:00Z'),
      })
    ).rejects.toBeInstanceOf(MarineDataValidationError);
  });

  it('13. preserves non-regression of simulated tide structure, heights, and provenance contract', async () => {
    const res = await provider.getTidePrediction({
      latitude: 33.58,
      longitude: -7.61,
      targetDate: new Date('2026-11-08T12:00:00Z'),
    });

    expect(res.location).toEqual({ latitude: 33.58, longitude: -7.61 });
    expect(res.date).toBe('2026-11-08');
    expect(res.currentTide).toEqual({ type: 'High', heightMeters: 2.8 });
    expect(res.tideEvents).toEqual([
      { time: '2026-11-08T04:15:00.000Z', type: 'Low', heightMeters: 0.65 },
      { time: '2026-11-08T10:28:00.000Z', type: 'High', heightMeters: 2.85 },
      { time: '2026-11-08T16:40:00.000Z', type: 'Low', heightMeters: 0.72 },
      { time: '2026-11-08T22:55:00.000Z', type: 'High', heightMeters: 2.9 },
    ]);
    expect(res.provenance.provider).toBe('simulated-tide-engine');
    expect(res.provenance.quality).toBe('simulated');
    expect(res.provenance.status).toBe('simulated');
    expect(res.provenance.isSimulatedFallback).toBe(true);
    expect(res.provenance.confidenceScore).toBe(0.3);
    expect(res.provenance.forecastHorizonHours).toBe(24);
    expect(res.disclaimer).toBe('Approximate astronomical estimation. Not for navigation.');
  });
});
