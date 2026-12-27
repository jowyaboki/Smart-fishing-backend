import type { PublicUser, Role } from './models';

export interface AuthSessionRecord {
  id: string;
  userId: string;
  familyId: string;
  refreshTokenHash: string;
  previousRefreshTokenHash: string | null;
  previousRefreshRotatedAt: string | null;
  issuedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  lastUsedAt: string | null;
}

export interface IssuedSession {
  sessionId: string;
  refreshToken: string;
  expiresAt: string;
}

export type RefreshRotationStatus =
  | 'rotated'
  | 'replay_grace'
  | 'reuse_detected'
  | 'revoked'
  | 'expired'
  | 'invalid'
  | 'race';

export interface RefreshRotationResult {
  status: RefreshRotationStatus;
  userId?: string;
  sessionId?: string;
  refreshToken?: string;
  expiresAt?: string;
}

export interface ActiveSession {
  sessionId: string;
  userId: string;
  email: string;
  role: Role;
  expiresAt: string;
}