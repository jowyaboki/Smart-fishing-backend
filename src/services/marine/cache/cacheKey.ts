/**
 * Deterministic, normalized cache key generation for marine requests
 */

export function normalizeCoord(val: number): number {
  return Math.round(val * 100) / 100;
}

export function getForecastCacheKey(
  latitude: number,
  longitude: number,
  days: number,
  providerId = 'open-meteo'
): string {
  const lat = normalizeCoord(latitude);
  const lon = normalizeCoord(longitude);
  const d = Math.min(7, Math.max(1, Math.round(days)));
  return `forecast:${providerId}:${lat}:${lon}:${d}`;
}

export function getTidesCacheKey(
  latitude: number,
  longitude: number,
  targetDate: string | Date,
  providerId = 'moroccan-harmonic-engine'
): string {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new Error('Invalid coordinates for tide cache key');
  }
  const dateObj = targetDate instanceof Date ? targetDate : new Date(targetDate);
  if (isNaN(dateObj.getTime())) {
    throw new Error(`Invalid date for tide cache key: '${targetDate}'`);
  }
  const canonicalTime = dateObj.toISOString();
  return `tides:${providerId}:${lat}:${lon}:${canonicalTime}`;
}
