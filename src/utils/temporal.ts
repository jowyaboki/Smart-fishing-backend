import { parseValidCalendarUtcIsoMs } from './utcDate';

export type TemporalErrorCode =
  | 'INVALID_INSTANT'
  | 'INVALID_TIME_ZONE'
  | 'NONEXISTENT_LOCAL_TIME'
  | 'AMBIGUOUS_LOCAL_TIME';

export class TemporalError extends Error {
  public readonly code: TemporalErrorCode;

  constructor(code: TemporalErrorCode, message: string) {
    super(message);
    this.name = 'TemporalError';
    this.code = code;
    Object.setPrototypeOf(this, TemporalError.prototype);
  }
}

export interface ParsedInstant {
  epochMs: number;
  iso: string;
  offsetMinutes: number;
}

export interface ZonedLocalConversion {
  epochMs: number;
  iso: string;
  offsetMinutes: number;
  disambiguation: 'unique' | 'earlier' | 'later';
}

export interface ZonedLocalConversionOptions {
  disambiguation?: 'earlier' | 'later' | 'reject';
}

const INSTANT_WITH_ZONE_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-](\d{2}):(\d{2}))$/;

const STORAGE_UTC_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/;

const LOCAL_DATE_TIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;

const CIVIL_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

const MAX_OFFSET_MINUTES = 14 * 60;

function pad2(value: number): string {
  return value.toString().padStart(2, '0');
}

function pad3(value: number): string {
  return value.toString().padStart(3, '0');
}

function utcEpochFromYmdHms(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number
): number | null {
  if (
    year < 0 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59 ||
    millisecond < 0 ||
    millisecond > 999
  ) {
    return null;
  }

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== millisecond
  ) {
    return null;
  }

  const timeMs = date.getTime();
  return Number.isFinite(timeMs) && Number.isSafeInteger(timeMs) ? timeMs : null;
}

function parseFractionMilliseconds(fraction: string | undefined): number {
  if (!fraction) return 0;
  return parseInt(fraction.padEnd(3, '0'), 10);
}

function parseInstantParts(match: RegExpExecArray): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
  zone: string;
  offsetHours: number | null;
  offsetMinutes: number | null;
} {
  return {
    year: parseInt(match[1], 10),
    month: parseInt(match[2], 10),
    day: parseInt(match[3], 10),
    hour: parseInt(match[4], 10),
    minute: parseInt(match[5], 10),
    second: parseInt(match[6], 10),
    millisecond: parseFractionMilliseconds(match[7]),
    zone: match[8],
    offsetHours: match[9] !== undefined ? parseInt(match[9], 10) : null,
    offsetMinutes: match[10] !== undefined ? parseInt(match[10], 10) : null,
  };
}

export function parseInstantUtc(input: unknown): ParsedInstant | null {
  if (input instanceof Date) {
    if (!Number.isFinite(input.getTime())) return null;
    return {
      epochMs: input.getTime(),
      iso: new Date(input.getTime()).toISOString(),
      offsetMinutes: 0,
    };
  }

  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    const date = new Date(input);
    if (Number.isNaN(date.getTime())) return null;
    return {
      epochMs: date.getTime(),
      iso: date.toISOString(),
      offsetMinutes: 0,
    };
  }

  if (typeof input !== 'string') return null;

  const match = INSTANT_WITH_ZONE_REGEX.exec(input);
  if (!match) return null;

  const parts = parseInstantParts(match);
  const localEpochMs = utcEpochFromYmdHms(
    parts.year,
    parts.month,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond
  );
  if (localEpochMs === null) return null;

  if (parts.zone === 'Z') {
    return {
      epochMs: localEpochMs,
      iso: new Date(localEpochMs).toISOString(),
      offsetMinutes: 0,
    };
  }

  if (parts.offsetHours === null || parts.offsetMinutes === null) return null;
  if (parts.offsetHours > 14) return null;
  if (parts.offsetMinutes > 59) return null;
  if (parts.offsetHours === 0 && parts.offsetMinutes === 0 && parts.zone.startsWith('-')) {
    return null;
  }

  const offsetMinutes = parts.zone.startsWith('-')
    ? -(parts.offsetHours * 60 + parts.offsetMinutes)
    : parts.offsetHours * 60 + parts.offsetMinutes;

  if (Math.abs(offsetMinutes) > MAX_OFFSET_MINUTES) return null;

  const epochMs = localEpochMs - offsetMinutes * 60_000;
  return {
    epochMs,
    iso: new Date(epochMs).toISOString(),
    offsetMinutes,
  };
}

export function isInstantWithZone(input: unknown): boolean {
  return parseInstantUtc(input) !== null;
}

export function toUtcIso(input: unknown): string {
  const parsed = parseInstantUtc(input);
  if (!parsed) {
    throw new TemporalError(
      'INVALID_INSTANT',
      'Expected a valid ISO 8601 date-time with an explicit UTC offset or Z suffix; naive or date-only values are rejected'
    );
  }
  return parsed.iso;
}

export function tryToUtcIso(input: unknown): string | null {
  const parsed = parseInstantUtc(input);
  return parsed ? parsed.iso : null;
}

export function isStorageUtcIso(input: unknown): boolean {
  if (typeof input !== 'string') return false;
  if (!STORAGE_UTC_REGEX.test(input)) return false;
  return parseValidCalendarUtcIsoMs(input) !== null;
}

export function toStorageUtcIso(input: unknown): string {
  const parsed = parseInstantUtc(input);
  if (!parsed) {
    throw new TemporalError('INVALID_INSTANT', 'Cannot store a naive or ambiguous value as a UTC instant');
  }
  return new Date(parsed.epochMs).toISOString();
}

export function assertStorageUtcIso(input: unknown, field: string): string {
  if (!isStorageUtcIso(input)) {
    throw new TemporalError(
      'INVALID_INSTANT',
      `${field} must be an ISO 8601 UTC instant with Z suffix and millisecond precision`
    );
  }
  return input as string;
}

export function nowUtcIso(): string {
  return new Date().toISOString();
}

const zonedFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = zonedFormatterCache.get(timeZone);
  if (cached) return cached;

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  });
  zonedFormatterCache.set(timeZone, formatter);
  return formatter;
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

function getZonedParts(epochMs: number, timeZone: string): ZonedParts {
  const parts = getZonedFormatter(timeZone).formatToParts(new Date(epochMs));
  const values: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }

  let hour = Number(values.hour);
  if (hour === 24) hour = 0;

  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour,
    minute: Number(values.minute),
    second: Number(values.second),
    millisecond: Number(values.fractionalSecond ?? 0),
  };
}

function getOffsetMs(epochMs: number, timeZone: string): number {
  const parts = getZonedParts(epochMs, timeZone);
  const wallAsUtc = utcEpochFromYmdHms(
    parts.year,
    parts.month,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond
  );
  if (wallAsUtc === null) return 0;
  return wallAsUtc - epochMs;
}

function sameLocalTime(left: ZonedParts, right: ZonedParts): boolean {
  return (
    left.year === right.year &&
    left.month === right.month &&
    left.day === right.day &&
    left.hour === right.hour &&
    left.minute === right.minute &&
    left.second === right.second &&
    left.millisecond === right.millisecond
  );
}

export function parseZonedLocalDateTime(
  input: string,
  timeZone: string,
  options: ZonedLocalConversionOptions = {}
): ZonedLocalConversion {
  if (!isValidIanaTimeZone(timeZone)) {
    throw new TemporalError('INVALID_TIME_ZONE', `Unknown IANA time zone: ${timeZone}`);
  }

  const match = LOCAL_DATE_TIME_REGEX.exec(input);
  if (!match) {
    throw new TemporalError(
      'INVALID_INSTANT',
      'Expected a local date-time without zone as YYYY-MM-DDTHH:mm:ss[.sss]'
    );
  }

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  const hour = parseInt(match[4], 10);
  const minute = parseInt(match[5], 10);
  const second = parseInt(match[6], 10);
  const millisecond = parseFractionMilliseconds(match[7]);

  const disambiguation = options.disambiguation ?? 'earlier';
  const localAsUtc = utcEpochFromYmdHms(year, month, day, hour, minute, second, millisecond);
  if (localAsUtc === null) {
    throw new TemporalError('INVALID_INSTANT', `Invalid local date-time: ${input}`);
  }

  const candidateOffsets = new Set<number>();
  const seedOffsetMs = getOffsetMs(localAsUtc, timeZone);
  for (const delta of [0, 3_600_000, -3_600_000]) {
    candidateOffsets.add(seedOffsetMs + delta);
  }

  const matchingEpochs: number[] = [];
  for (const offsetMs of candidateOffsets) {
    const epochMs = localAsUtc - offsetMs;
    if (sameLocalTime(getZonedParts(epochMs, timeZone), {
      year,
      month,
      day,
      hour,
      minute,
      second,
      millisecond,
    })) {
      matchingEpochs.push(epochMs);
    }
  }

  if (matchingEpochs.length === 0) {
    throw new TemporalError(
      'NONEXISTENT_LOCAL_TIME',
      `${input} does not exist in ${timeZone} because of a DST gap`
    );
  }

  matchingEpochs.sort((a, b) => a - b);

  if (matchingEpochs.length >= 2) {
    const earlierEpochMs = matchingEpochs[0];
    const laterEpochMs = matchingEpochs[matchingEpochs.length - 1];

    if (disambiguation === 'reject') {
      throw new TemporalError(
        'AMBIGUOUS_LOCAL_TIME',
        `${input} is ambiguous in ${timeZone}; choose an explicit disambiguation`
      );
    }

    const epochMs = disambiguation === 'later' ? laterEpochMs : earlierEpochMs;
    return {
      epochMs,
      iso: new Date(epochMs).toISOString(),
      offsetMinutes: Math.round((localAsUtc - epochMs) / 60_000),
      disambiguation: disambiguation === 'later' ? 'later' : 'earlier',
    };
  }

  const epochMs = matchingEpochs[0];
  return {
    epochMs,
    iso: new Date(epochMs).toISOString(),
    offsetMinutes: Math.round((localAsUtc - epochMs) / 60_000),
    disambiguation: 'unique',
  };
}

export function utcToZonedIso(epochMs: number, timeZone: string): string {
  if (!Number.isFinite(epochMs)) {
    throw new TemporalError('INVALID_INSTANT', 'Invalid epoch timestamp');
  }
  if (!isValidIanaTimeZone(timeZone)) {
    throw new TemporalError('INVALID_TIME_ZONE', `Unknown IANA time zone: ${timeZone}`);
  }

  const parts = getZonedParts(epochMs, timeZone);
  const offsetMinutes = Math.round(getOffsetMs(epochMs, timeZone) / 60_000);
  const local = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}.${pad3(parts.millisecond)}`;

  if (offsetMinutes === 0) return `${local}Z`;

  const sign = offsetMinutes < 0 ? '-' : '+';
  const absolute = Math.abs(offsetMinutes);
  return `${local}${sign}${pad2(Math.floor(absolute / 60))}:${pad2(absolute % 60)}`;
}

export function parseCivilDateRange(
  dateYmd: string,
  timeZone: string
): { startIso: string; endIso: string } {
  if (!CIVIL_DATE_REGEX.test(dateYmd)) {
    throw new TemporalError('INVALID_INSTANT', 'Expected a civil date as YYYY-MM-DD');
  }
  if (parseValidCalendarUtcIsoMs(`${dateYmd}T00:00:00.000Z`) === null) {
    throw new TemporalError('INVALID_INSTANT', `Invalid civil date: ${dateYmd}`);
  }
  if (!isValidIanaTimeZone(timeZone)) {
    throw new TemporalError('INVALID_TIME_ZONE', `Unknown IANA time zone: ${timeZone}`);
  }

  const start = parseZonedLocalDateTime(`${dateYmd}T00:00:00.000`, timeZone);
  const startUtc = new Date(`${dateYmd}T00:00:00.000Z`);
  startUtc.setUTCDate(startUtc.getUTCDate() + 1);
  const nextDayYmd = startUtc.toISOString().slice(0, 10);
  const end = parseZonedLocalDateTime(`${nextDayYmd}T00:00:00.000`, timeZone);

  return { startIso: start.iso, endIso: end.iso };
}