import { describe, it, expect } from 'vitest';
import {
  parseInstantUtc,
  toUtcIso,
  tryToUtcIso,
  isStorageUtcIso,
  nowUtcIso,
  parseZonedLocalDateTime,
  utcToZonedIso,
  parseCivilDateRange,
  isValidIanaTimeZone,
  TemporalError,
} from '../src/utils/temporal';

function instant(iso: string): { epochMs: number; iso: string; offsetMinutes: number } | null {
  return parseInstantUtc(iso);
}

describe('temporal utility — instant conversion', () => {
  it('keeps an existing UTC Z instant unchanged', () => {
    const parsed = instant('2026-12-18T06:30:00.000Z');
    expect(parsed).not.toBeNull();
    expect(parsed!.iso).toBe('2026-12-18T06:30:00.000Z');
    expect(parsed!.epochMs).toBe(new Date('2026-12-18T06:30:00.000Z').getTime());
  });

  it('normalizes fractional seconds to millisecond precision', () => {
    const parsed = instant('2026-12-18T06:30:00.5Z');
    expect(parsed!.iso).toBe('2026-12-18T06:30:00.500Z');
  });

  it('converts a positive offset to the same UTC instant', () => {
    const parsed = instant('2026-12-18T08:30:00+02:00');
    expect(parsed!.iso).toBe('2026-12-18T06:30:00.000Z');
    expect(parsed!.offsetMinutes).toBe(120);
  });

  it('converts a negative offset to the same UTC instant', () => {
    const parsed = instant('2026-12-18T04:30:00-02:00');
    expect(parsed!.iso).toBe('2026-12-18T06:30:00.000Z');
    expect(parsed!.offsetMinutes).toBe(-120);
  });

  it('treats different representations of the same instant as equal', () => {
    const a = instant('2026-07-15T10:00:00+02:00');
    const b = instant('2026-07-15T08:00:00Z');
    const c = instant('2026-07-15T03:00:00-05:00');
    expect(a!.epochMs).toBe(b!.epochMs);
    expect(b!.epochMs).toBe(c!.epochMs);
    expect(a!.iso).toBe(b!.iso);
    expect(b!.iso).toBe(c!.iso);
  });

  it('rejects naive date-time without timezone', () => {
    expect(parseInstantUtc('2026-12-18T06:30:00')).toBeNull();
    expect(parseInstantUtc('2026-12-18T06:30:00.500')).toBeNull();
  });

  it('rejects a civil date without time', () => {
    expect(parseInstantUtc('2026-12-18')).toBeNull();
  });

  it('rejects unknown offset -00:00', () => {
    expect(parseInstantUtc('2026-12-18T06:30:00-00:00')).toBeNull();
  });

  it('rejects offsets beyond ±14:00', () => {
    expect(parseInstantUtc('2026-12-18T06:30:00+15:00')).toBeNull();
    expect(parseInstantUtc('2026-12-18T06:30:00-14:01')).toBeNull();
  });

  it('rejects invalid calendar dates', () => {
    expect(parseInstantUtc('2026-02-30T06:30:00Z')).toBeNull();
    expect(parseInstantUtc('2026-13-01T00:00:00Z')).toBeNull();
    expect(parseInstantUtc('2026-02-28T25:00:00Z')).toBeNull();
  });

  it('accepts leap day', () => {
    const parsed = instant('2024-02-29T00:00:00Z');
    expect(parsed).not.toBeNull();
    expect(parsed!.iso).toBe('2024-02-29T00:00:00.000Z');
  });

  it('converts Date and numeric inputs without changing the instant', () => {
    const date = new Date('2026-12-18T06:30:00.000Z');
    expect(toUtcIso(date)).toBe(date.toISOString());
    expect(toUtcIso(date.getTime())).toBe(date.toISOString());
  });

  it('throws TemporalError for invalid instants via toUtcIso', () => {
    expect(() => toUtcIso('2026-12-18T06:30:00')).toThrow(TemporalError);
    expect(() => toUtcIso(null)).toThrow(TemporalError);
  });

  it('returns null instead of throwing via tryToUtcIso', () => {
    expect(tryToUtcIso('2026-12-18T06:30:00')).toBeNull();
    expect(tryToUtcIso('2026-12-18T06:30:00Z')).toBe('2026-12-18T06:30:00.000Z');
  });

  it('requires millisecond precision Z for storage validation', () => {
    expect(isStorageUtcIso('2026-12-18T06:30:00.000Z')).toBe(true);
    expect(isStorageUtcIso('2026-12-18T06:30:00Z')).toBe(false);
    expect(isStorageUtcIso('2026-12-18T06:30:00.5Z')).toBe(false);
    expect(isStorageUtcIso('2026-12-18T06:30:00+01:00')).toBe(false);
    expect(isStorageUtcIso(null)).toBe(false);
  });

  it('nowUtcIso is a valid millisecond-precision UTC instant', () => {
    expect(isStorageUtcIso(nowUtcIso())).toBe(true);
  });
});

describe('temporal utility — IANA time zones', () => {
  it('validates UTC and rejects unknown zones', () => {
    expect(isValidIanaTimeZone('UTC')).toBe(true);
    expect(isValidIanaTimeZone('Africa/Casablanca')).toBe(true);
    expect(isValidIanaTimeZone('Europe/Paris')).toBe(true);
    expect(isValidIanaTimeZone('Mars/NotAZone')).toBe(false);
    expect(isValidIanaTimeZone('')).toBe(false);
  });

  it('UTC round-trips to itself', () => {
    const parsed = parseZonedLocalDateTime('2026-07-15T12:00:00.000', 'UTC');
    expect(parsed.iso).toBe('2026-07-15T12:00:00.000Z');
    expect(parsed.disambiguation).toBe('unique');
    expect(utcToZonedIso(parsed.epochMs, 'UTC')).toBe('2026-07-15T12:00:00.000Z');
  });

  it('converts Africa/Casablanca winter time to UTC', () => {
    const parsed = parseZonedLocalDateTime('2026-01-15T12:00:00', 'Africa/Casablanca');
    expect(parsed.iso).toBe('2026-01-15T11:00:00.000Z');
    expect(parsed.offsetMinutes).toBe(60);
    expect(utcToZonedIso(parsed.epochMs, 'Africa/Casablanca')).toBe('2026-01-15T12:00:00.000+01:00');
  });

  it('converts Africa/Casablanca summer time to UTC', () => {
    const parsed = parseZonedLocalDateTime('2026-07-15T12:00:00', 'Africa/Casablanca');
    expect(parsed.iso).toBe('2026-07-15T11:00:00.000Z');
    expect(parsed.offsetMinutes).toBe(60);
    expect(utcToZonedIso(parsed.epochMs, 'Africa/Casablanca')).toBe('2026-07-15T12:00:00.000+01:00');
  });

  it('converts Europe/Paris winter/summer times to UTC', () => {
    const winter = parseZonedLocalDateTime('2026-01-15T12:00:00', 'Europe/Paris');
    expect(winter.iso).toBe('2026-01-15T11:00:00.000Z');

    const summer = parseZonedLocalDateTime('2026-07-15T12:00:00', 'Europe/Paris');
    expect(summer.iso).toBe('2026-07-15T10:00:00.000Z');
  });

  it('rejects a nonexistent local time during a DST spring-forward gap', () => {
    expect(() =>
      parseZonedLocalDateTime('2026-03-29T02:30:00', 'Europe/Paris')
    ).toThrow(TemporalError);
    try {
      parseZonedLocalDateTime('2026-03-29T02:30:00', 'Europe/Paris');
      expect(false).toBe(true);
    } catch (err) {
      expect((err as TemporalError).code).toBe('NONEXISTENT_LOCAL_TIME');
    }
  });

  it('exposes an ambiguous fall-back local time and disambiguates explicitly', () => {
    const earlier = parseZonedLocalDateTime(
      '2026-10-25T02:30:00',
      'Europe/Paris',
      { disambiguation: 'earlier' }
    );
    const later = parseZonedLocalDateTime(
      '2026-10-25T02:30:00',
      'Europe/Paris',
      { disambiguation: 'later' }
    );

    expect(earlier.iso).toBe('2026-10-25T00:30:00.000Z');
    expect(later.iso).toBe('2026-10-25T01:30:00.000Z');
    expect(earlier.disambiguation).toBe('earlier');
    expect(later.disambiguation).toBe('later');

    expect(() =>
      parseZonedLocalDateTime('2026-10-25T02:30:00', 'Europe/Paris', { disambiguation: 'reject' })
    ).toThrow(TemporalError);
  });

  it('rejects invalid local date-time values for zoned conversion', () => {
    expect(() => parseZonedLocalDateTime('2026-02-30T00:00:00', 'UTC')).toThrow(TemporalError);
    expect(() => parseZonedLocalDateTime('2026-01-01T00:00:00+01:00', 'UTC')).toThrow(TemporalError);
  });
});

describe('temporal utility — civil date ranges', () => {
  it('computes UTC bounds for a local civil date in Europe/Paris', () => {
    const range = parseCivilDateRange('2026-07-15', 'Europe/Paris');
    expect(range.startIso).toBe('2026-07-14T22:00:00.000Z');
    expect(range.endIso).toBe('2026-07-15T22:00:00.000Z');
  });

  it('reflects a 23-hour DST day and a 25-hour DST day', () => {
    const spring = parseCivilDateRange('2026-03-29', 'Europe/Paris');
    expect(new Date(spring.endIso).getTime() - new Date(spring.startIso).getTime()).toBe(
      23 * 60 * 60 * 1000
    );

    const autumn = parseCivilDateRange('2026-10-25', 'Europe/Paris');
    expect(new Date(autumn.endIso).getTime() - new Date(autumn.startIso).getTime()).toBe(
      25 * 60 * 60 * 1000
    );
  });

  it('rejects invalid civil dates and unknown zones', () => {
    expect(() => parseCivilDateRange('2026-02-30', 'UTC')).toThrow(TemporalError);
    expect(() => parseCivilDateRange('2026-07-15', 'Mars/NotAZone')).toThrow(TemporalError);
  });
});