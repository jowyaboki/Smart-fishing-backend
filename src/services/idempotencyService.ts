import { createHash } from 'crypto';
import { getDatabase } from '../data/database';
import { nowUtcIso } from '../utils/temporal';

const RETENTION_MS = 24 * 60 * 60 * 1000;
const CLEANUP_LIMIT = 100;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      out[k] = canonicalize(obj[k]);
    }
    return out;
  }
  return value;
}

export function computeRequestHash(payload: unknown): string {
  const canonical = JSON.stringify(canonicalize(payload));
  return createHash('sha256').update(canonical).digest('hex');
}

export function expiresAtUtc(nowIso: string): string {
  const ms = new Date(nowIso).getTime() + RETENTION_MS;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, '.000Z'); // keep ms? nowUtcIso likely .000? 
}

// use nowUtcIso format
export interface IdempotentResult {
  status: number;
  body: unknown;
}

export type IdempotencyTransactionMode = 'deferred' | 'immediate';

export interface IdempotentOptions {
  responseStatus?: number;
  transactionMode?: IdempotencyTransactionMode;
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    return true;
  }
  const message = (err as { message?: unknown }).message;
  return (
    typeof message === 'string' &&
    (message.includes('UNIQUE constraint failed') ||
      message.includes('PRIMARY KEY constraint failed'))
  );
}

export function runIdempotent<T>(
  userId: string,
  operation: string,
  key: string | undefined,
  payload: unknown,
  create: () => T,
  options?: IdempotentOptions
): { idempotent: boolean; status: number; body: unknown } | null {
  if (!key) return null;
  const responseStatus = options?.responseStatus ?? 201;
  const transactionMode: IdempotencyTransactionMode = options?.transactionMode ?? 'deferred';
  const db = getDatabase();
  const hash = computeRequestHash(payload);
  const now = nowUtcIso();

  const cleanupExpired = () => {
    db.prepare(
      'DELETE FROM idempotency_keys WHERE id IN (SELECT id FROM idempotency_keys WHERE expires_at_utc < ? LIMIT ?)'
    ).run(now, CLEANUP_LIMIT);
  };

  // Preserve exact default behavior for existing deferred callers
  if (transactionMode === 'deferred') {
    cleanupExpired();
  }

  const readExisting = () =>
    db
      .prepare('SELECT request_hash, response_status, response_body, expires_at_utc FROM idempotency_keys WHERE user_id = ? AND operation = ? AND idempotency_key = ?')
      .get(userId, operation, key) as any;

  const txn = db.transaction(() => {
    if (transactionMode === 'immediate') {
      cleanupExpired();
    }
    const existing = readExisting();
    if (existing) {
      if (existing.expires_at_utc <= now) {
        db.prepare('DELETE FROM idempotency_keys WHERE user_id = ? AND operation = ? AND idempotency_key = ?').run(userId, operation, key);
      } else {
        if (existing.request_hash !== hash) {
          return { conflict: true };
        }
        return { replay: true, status: existing.response_status, body: JSON.parse(existing.response_body) };
      }
    }
    const result = create();
    const body = result;
    const expires = new Date(new Date(now).getTime() + RETENTION_MS).toISOString();
    db.prepare(
      'INSERT INTO idempotency_keys (user_id, operation, idempotency_key, request_hash, response_status, response_body, created_at_utc, expires_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(userId, operation, key, hash, responseStatus, JSON.stringify(body), now, expires);
    return { created: true, status: responseStatus, body };
  });

  try {
    const r: any = transactionMode === 'immediate' ? txn.immediate() : txn();
    if (r?.conflict) return { idempotent: true, status: 409, body: { error: 'Idempotency key reused with a different request payload' } };
    if (r?.replay) return { idempotent: true, status: r.status, body: r.body };
    if (r?.created) return { idempotent: true, status: r.status, body: r.body };
    return null;
  } catch (err: unknown) {
    if (isUniqueConstraintError(err)) {
      // unique constraint conflict -> re-read to distinguish idempotency key collision from other table conflicts
      const existing = readExisting();
      if (existing) {
        if (existing.request_hash !== hash) {
          return { idempotent: true, status: 409, body: { error: 'Idempotency key reused with a different request payload' } };
        }
        return { idempotent: true, status: existing.response_status, body: JSON.parse(existing.response_body) };
      }
    }
    throw err;
  }
}