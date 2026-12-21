const ISO_8601_UTC_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.(\d{1,3}))?Z$/;

/**
 * Validates whether an ISO 8601 UTC string is not only syntactically valid,
 * but represents a real calendar date and valid time components (including leap year rules),
 * and returns its exact UTC epoch timestamp in milliseconds (or null if invalid).
 *
 * Supported Year Range:
 * Formally supports years 0000 through 9999.
 * Uses new Date(0) with explicit setUTCFullYear(year, month - 1, day) and setUTCHours()
 * to eliminate the legacy JavaScript Date.UTC(0..99) mapping to 1900..1999.
 */
export function parseValidCalendarUtcIsoMs(isoString: unknown): number | null {
  if (typeof isoString !== 'string') return null;
  const match = ISO_8601_UTC_REGEX.exec(isoString);
  if (!match) return null;

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  const hour = parseInt(match[4], 10);
  const minute = parseInt(match[5], 10);
  const second = parseInt(match[6], 10);
  const ms = match[8] ? parseInt(match[8].padEnd(3, '0'), 10) : 0;

  if (year < 0 || year > 9999) return null;
  if (month < 1 || month > 12) return null;
  if (hour < 0 || hour > 23) return null;
  if (minute < 0 || minute > 59) return null;
  if (second < 0 || second > 59) return null;
  if (ms < 0 || ms > 999) return null;

  // Use setUTCFullYear on an epoch date to avoid Date.UTC(year 0..99) legacy mapping to 1900..1999
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== ms
  ) {
    return null;
  }

  const timeMs = date.getTime();
  if (!Number.isFinite(timeMs) || !Number.isSafeInteger(timeMs)) {
    return null;
  }

  return timeMs;
}

export function isValidCalendarUtcIso(isoString: string): boolean {
  return parseValidCalendarUtcIsoMs(isoString) !== null;
}
