/**
 * Controlled error raised when persisted JSON in SQLite is syntactically invalid
 * or incompatible with the expected structure.
 * Never includes the raw persisted payload to avoid leaking sensitive content.
 */
export class PersistedDataCorruptionError extends Error {
  public readonly status = 500;
  public readonly entity: string;
  public readonly field: string;
  public readonly recordId: string;
  public readonly reason: string;
  public readonly cause?: unknown;

  constructor(
    entity: string,
    field: string,
    recordId: string,
    reason: string,
    cause?: unknown
  ) {
    super(`Corrupted persisted JSON in ${entity}.${field} (record '${recordId}'): ${reason}`);
    this.name = 'PersistedDataCorruptionError';
    this.entity = entity;
    this.field = field;
    this.recordId = recordId;
    this.reason = reason;
    this.cause = cause;
    Object.setPrototypeOf(this, PersistedDataCorruptionError.prototype);
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isPlainObject(value)) {
    return false;
  }
  for (const val of Object.values(value)) {
    if (typeof val !== 'string') {
      return false;
    }
  }
  return true;
}

/**
 * Parses required persisted JSON text and wraps syntax/emptiness/nullability defects
 * in PersistedDataCorruptionError without echoing the raw JSON payload.
 */
export function parsePersistedJson(
  raw: string | null | undefined,
  entity: string,
  field: string,
  recordId: string
): unknown {
  if (raw === null || raw === undefined) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'required JSON value is missing');
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected non-empty JSON text');
  }
  try {
    return JSON.parse(raw);
  } catch (err: unknown) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'invalid JSON syntax', err);
  }
}

/**
 * Parses nullable persisted JSON text.
 * Returns undefined exclusively when SQL value is null or undefined;
 * empty or whitespace-only strings are still rejected as corrupted persisted text.
 */
export function parseNullablePersistedJson(
  raw: string | null | undefined,
  entity: string,
  field: string,
  recordId: string
): unknown | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  return parsePersistedJson(raw, entity, field, recordId);
}
