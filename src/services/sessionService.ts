import { createHash, randomBytes, randomUUID } from 'crypto';
import { getDatabase } from '../data/database';
import { config } from '../config';
import type {
  ActiveSession,
  AuthSessionRecord,
  IssuedSession,
  RefreshRotationResult,
} from '../domain/authModels';

function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function nowIso(): string {
  return new Date().toISOString();
}

function sessionExpiry(): string {
  return new Date(Date.now() + config.refreshTokenTtlMs).toISOString();
}

interface SessionDbRow {
  id: string;
  user_id: string;
  family_id: string;
  refresh_token_hash: string;
  previous_refresh_token_hash: string | null;
  previous_refresh_rotated_at: string | null;
  issued_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
  last_used_at: string | null;
}

function toSessionRecord(row: SessionDbRow): AuthSessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    familyId: row.family_id,
    refreshTokenHash: row.refresh_token_hash,
    previousRefreshTokenHash: row.previous_refresh_token_hash,
    previousRefreshRotatedAt: row.previous_refresh_rotated_at,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
    lastUsedAt: row.last_used_at,
  };
}

export class SessionService {
  public static createSession(userId: string): IssuedSession {
    const db = getDatabase();
    const refreshToken = randomBytes(32).toString('base64url');
    const refreshTokenHash = hashRefreshToken(refreshToken);
    const sessionId = randomUUID();
    const issuedAt = nowIso();
    const expiresAt = sessionExpiry();

    db.prepare(`
      INSERT INTO auth_sessions (
        id, user_id, family_id, refresh_token_hash, previous_refresh_token_hash,
        previous_refresh_rotated_at, issued_at, expires_at, revoked_at, revoked_reason, last_used_at
      ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, ?)
    `).run(sessionId, userId, sessionId, refreshTokenHash, issuedAt, expiresAt, issuedAt);

    db.prepare(`
      INSERT INTO auth_refresh_token_history (
        refresh_token_hash, session_id, family_id, used_at, rotated_at
      ) VALUES (?, ?, ?, ?, NULL)
    `).run(refreshTokenHash, sessionId, sessionId, issuedAt);

    return { sessionId, refreshToken, expiresAt };
  }

  public static rotateRefreshToken(refreshToken: string): RefreshRotationResult {
    const db = getDatabase();
    const tokenHash = hashRefreshToken(refreshToken);
    const current = db
      .prepare('SELECT * FROM auth_sessions WHERE refresh_token_hash = ?')
      .get(tokenHash) as SessionDbRow | undefined;

    if (!current) {
      const history = db
        .prepare('SELECT * FROM auth_refresh_token_history WHERE refresh_token_hash = ?')
        .get(tokenHash) as
        | {
            session_id: string;
            family_id: string;
            rotated_at: string | null;
          }
        | undefined;

      if (!history) {
        return { status: 'invalid' };
      }

      if (history.rotated_at) {
        const rotatedAtMs = Date.parse(history.rotated_at);
        if (Number.isFinite(rotatedAtMs) && Date.now() - rotatedAtMs <= config.refreshReplayGraceMs) {
          return { status: 'replay_grace' };
        }
        db.prepare(`
          UPDATE auth_sessions
          SET revoked_at = ?, revoked_reason = 'reuse_detected'
          WHERE family_id = ? AND revoked_at IS NULL
        `).run(nowIso(), history.family_id);
        return { status: 'reuse_detected' };
      }

      return { status: 'invalid' };
    }

    if (current.revoked_at) {
      return { status: 'revoked' };
    }

    if (Date.parse(current.expires_at) <= Date.now()) {
      return { status: 'expired' };
    }

    const nextRefreshToken = randomBytes(32).toString('base64url');
    const nextRefreshTokenHash = hashRefreshToken(nextRefreshToken);
    const rotatedAt = nowIso();

    const rotate = db.transaction(() => {
      const claim = db.prepare(`
        UPDATE auth_sessions
        SET
          refresh_token_hash = ?,
          previous_refresh_token_hash = ?,
          previous_refresh_rotated_at = ?,
          last_used_at = ?
        WHERE id = ? AND refresh_token_hash = ? AND revoked_at IS NULL AND expires_at > ?
      `).run(
        nextRefreshTokenHash,
        current.refresh_token_hash,
        rotatedAt,
        rotatedAt,
        current.id,
        current.refresh_token_hash,
        rotatedAt
      );

      if (claim.changes !== 1) {
        return { status: 'race' as const };
      }

      db.prepare(`
        INSERT INTO auth_refresh_token_history (
          refresh_token_hash, session_id, family_id, used_at, rotated_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(current.refresh_token_hash, current.id, current.family_id, rotatedAt, rotatedAt);

      return {
        status: 'rotated' as const,
        userId: current.user_id,
        sessionId: current.id,
        refreshToken: nextRefreshToken,
        expiresAt: current.expires_at,
      };
    });

    return rotate.immediate();
  }

  public static revokeSession(sessionId: string, reason: string): boolean {
    const db = getDatabase();
    const result = db.prepare(`
      UPDATE auth_sessions
      SET revoked_at = ?, revoked_reason = ?
      WHERE id = ? AND revoked_at IS NULL
    `).run(nowIso(), reason, sessionId);
    return result.changes > 0;
  }

  public static revokeSessionsForUser(userId: string, reason: string): number {
    const db = getDatabase();
    const result = db.prepare(`
      UPDATE auth_sessions
      SET revoked_at = ?, revoked_reason = ?
      WHERE user_id = ? AND revoked_at IS NULL
    `).run(nowIso(), reason, userId);
    return result.changes;
  }

  public static revokeSessionByRefreshToken(refreshToken: string, reason: string): boolean {
    const db = getDatabase();
    const tokenHash = hashRefreshToken(refreshToken);
    const session = db
      .prepare('SELECT id FROM auth_sessions WHERE refresh_token_hash = ?')
      .get(tokenHash) as { id: string } | undefined;
    if (!session) return false;
    return SessionService.revokeSession(session.id, reason);
  }

  public static getActiveSession(sessionId: string): ActiveSession | null {
    const db = getDatabase();
    const row = db.prepare(`
      SELECT
        s.id AS session_id,
        s.user_id AS user_id,
        s.expires_at AS expires_at,
        s.revoked_at AS revoked_at,
        u.email AS email,
        u.role AS role
      FROM auth_sessions s
      INNER JOIN users u ON u.id = s.user_id
      WHERE s.id = ?
    `).get(sessionId) as
      | {
          session_id: string;
          user_id: string;
          expires_at: string;
          revoked_at: string | null;
          email: string;
          role: string;
        }
      | undefined;

    if (!row || row.revoked_at || Date.parse(row.expires_at) <= Date.now()) {
      return null;
    }

    return {
      sessionId: row.session_id,
      userId: row.user_id,
      email: row.email,
      role: row.role as ActiveSession['role'],
      expiresAt: row.expires_at,
    };
  }

  public static getSessionIdByRefreshToken(refreshToken: string): string | null {
    const db = getDatabase();
    const tokenHash = hashRefreshToken(refreshToken);
    const row = db
      .prepare('SELECT id FROM auth_sessions WHERE refresh_token_hash = ?')
      .get(tokenHash) as { id: string } | undefined;
    return row?.id ?? null;
  }
}