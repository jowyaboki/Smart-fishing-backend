import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { getDatabase } from '../data/database';
import { config } from '../config';
import { User, PublicUser, Role } from '../domain/models';
import { SessionService } from './sessionService';

export interface RegisterDTO {
  email: string;
  password: string;
  name: string;
  preferredRegion?: string;
}

export interface LoginDTO {
  email: string;
  password: string;
}

export interface AuthTokens {
  token: string;
  refreshToken: string;
  expiresIn: number;
  refreshExpiresIn: number;
  user: PublicUser;
}

export class EmailAlreadyRegisteredError extends Error {
  constructor() {
    super('Email already registered');
    this.name = 'EmailAlreadyRegisteredError';
    Object.setPrototypeOf(this, EmailAlreadyRegisteredError.prototype);
  }
}

function isSqliteUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'SQLITE_CONSTRAINT_UNIQUE'
  );
}

export class AuthService {
  public static async register(data: RegisterDTO): Promise<AuthTokens> {
    const normalizedEmail = data.email.toLowerCase().trim();
    const normalizedName = data.name.trim();

    const db = getDatabase();
    const insertTx = db.transaction(() => {
      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
      if (existing) {
        throw new EmailAlreadyRegisteredError();
      }

      const id = randomUUID();
      const createdAt = new Date().toISOString();

      const insert = db.prepare(`
        INSERT INTO users (id, email, password_hash, name, preferred_region, created_at, role)
        VALUES (?, ?, ?, ?, ?, ?, 'USER')
      `);

      try {
        insert.run(
          id,
          normalizedEmail,
          passwordHash,
          normalizedName,
          data.preferredRegion?.trim() || null,
          createdAt
        );
      } catch (err: unknown) {
        if (isSqliteUniqueConstraintError(err)) {
          const conflict = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
          if (conflict) {
            throw new EmailAlreadyRegisteredError();
          }
        }
        throw err;
      }

      const session = SessionService.createSession(id);
      return { id, email: normalizedEmail, name: normalizedName, preferredRegion: data.preferredRegion?.trim() || undefined, createdAt, role: 'USER' as Role, session };
    });

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(data.password, salt);

    let created: {
      id: string;
      email: string;
      name: string;
      preferredRegion?: string;
      createdAt: string;
      role: Role;
      session: ReturnType<typeof SessionService.createSession>;
    };
    try {
      created = insertTx.immediate();
    } catch (err) {
      throw err;
    }

    const user: PublicUser = {
      id: created.id,
      email: created.email,
      name: created.name,
      preferredRegion: created.preferredRegion,
      createdAt: created.createdAt,
      role: created.role,
    };

    const token = this.generateAccessToken(user, created.session.sessionId);

    return {
      token,
      refreshToken: created.session.refreshToken,
      expiresIn: Math.floor(config.accessTokenTtlMs / 1000),
      refreshExpiresIn: Math.floor(config.refreshTokenTtlMs / 1000),
      user,
    };
  }

  public static async login(data: LoginDTO): Promise<AuthTokens> {
    const normalizedEmail = data.email.toLowerCase().trim();

    const db = getDatabase();
    const row = db
      .prepare('SELECT id, email, password_hash, name, preferred_region, created_at, role FROM users WHERE email = ?')
      .get(normalizedEmail) as
      | {
          id: string;
          email: string;
          password_hash: string;
          name: string;
          preferred_region: string | null;
          created_at: string;
          role: Role;
        }
      | undefined;

    if (!row) {
      throw new Error('Invalid email or password');
    }

    const isMatch = await bcrypt.compare(data.password, row.password_hash);
    if (!isMatch) {
      throw new Error('Invalid email or password');
    }

    const user: PublicUser = {
      id: row.id,
      email: row.email,
      name: row.name,
      preferredRegion: row.preferred_region || undefined,
      createdAt: row.created_at,
      role: row.role,
    };

    const session = SessionService.createSession(row.id);
    const token = this.generateAccessToken(user, session.sessionId);

    return {
      token,
      refreshToken: session.refreshToken,
      expiresIn: Math.floor(config.accessTokenTtlMs / 1000),
      refreshExpiresIn: Math.floor(config.refreshTokenTtlMs / 1000),
      user,
    };
  }

  public static getUserById(userId: string): PublicUser | null {
    const db = getDatabase();
    const row = db
      .prepare('SELECT id, email, name, preferred_region, created_at, role FROM users WHERE id = ?')
      .get(userId) as
      | {
          id: string;
          email: string;
          name: string;
          preferred_region: string | null;
          created_at: string;
          role: Role;
        }
      | undefined;

    if (!row) return null;

    return {
      id: row.id,
      email: row.email,
      name: row.name,
      preferredRegion: row.preferred_region || undefined,
      createdAt: row.created_at,
      role: row.role,
    };
  }

  public static generateAccessToken(user: PublicUser, sessionId: string): string {
    const jti = randomUUID();
    return jwt.sign(
      {
        sub: user.id,
        sid: sessionId,
        jti,
        token_type: 'access',
      },
      config.jwtSecret,
      {
        algorithm: 'HS256',
        issuer: config.authIssuer,
        audience: config.authAudience,
        expiresIn: config.accessTokenTtl as jwt.SignOptions['expiresIn'],
      }
    );
  }

  public static verifyAccessToken(token: string): { sub: string; sid: string } | null {
    try {
      const payload = jwt.verify(token, config.jwtSecret, {
        algorithms: ['HS256'],
        issuer: config.authIssuer,
        audience: config.authAudience,
        clockTolerance: 0,
      }) as { sub?: unknown; sid?: unknown; token_type?: unknown; jti?: unknown };

      if (
        typeof payload.sub !== 'string' ||
        typeof payload.sid !== 'string' ||
        payload.token_type !== 'access' ||
        typeof payload.jti !== 'string'
      ) {
        return null;
      }
      return { sub: payload.sub, sid: payload.sid };
    } catch {
      return null;
    }
  }
}