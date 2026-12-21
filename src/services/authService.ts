import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { getDatabase } from '../data/database';
import { config } from '../config';
import { User } from '../domain/models';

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
  user: {
    id: string;
    email: string;
    name: string;
    preferredRegion?: string;
    createdAt: string;
  };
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
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
    if (existing) {
      throw new EmailAlreadyRegisteredError();
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(data.password, salt);
    const id = randomUUID();
    const createdAt = new Date().toISOString();

    const insert = db.prepare(`
      INSERT INTO users (id, email, password_hash, name, preferred_region, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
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
      // Complementary lookup confirms the UNIQUE violation is specifically on users.email
      // without fragile parsing of SQLite's error message text.
      if (isSqliteUniqueConstraintError(err)) {
        const conflict = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
        if (conflict) {
          throw new EmailAlreadyRegisteredError();
        }
      }
      throw err;
    }

    const token = this.generateToken(id, normalizedEmail);

    return {
      token,
      user: {
        id,
        email: normalizedEmail,
        name: normalizedName,
        preferredRegion: data.preferredRegion?.trim() || undefined,
        createdAt,
      },
    };
  }

  public static async login(data: LoginDTO): Promise<AuthTokens> {
    const normalizedEmail = data.email.toLowerCase().trim();

    const db = getDatabase();
    const row = db
      .prepare('SELECT id, email, password_hash, name, preferred_region, created_at FROM users WHERE email = ?')
      .get(normalizedEmail) as
      | {
          id: string;
          email: string;
          password_hash: string;
          name: string;
          preferred_region: string | null;
          created_at: string;
        }
      | undefined;

    if (!row) {
      throw new Error('Invalid email or password');
    }

    const isMatch = await bcrypt.compare(data.password, row.password_hash);
    if (!isMatch) {
      throw new Error('Invalid email or password');
    }

    const token = this.generateToken(row.id, row.email);

    return {
      token,
      user: {
        id: row.id,
        email: row.email,
        name: row.name,
        preferredRegion: row.preferred_region || undefined,
        createdAt: row.created_at,
      },
    };
  }

  public static getUserById(userId: string): Omit<User, 'passwordHash'> | null {
    const db = getDatabase();
    const row = db
      .prepare('SELECT id, email, name, preferred_region, created_at FROM users WHERE id = ?')
      .get(userId) as
      | {
          id: string;
          email: string;
          name: string;
          preferred_region: string | null;
          created_at: string;
        }
      | undefined;

    if (!row) return null;

    return {
      id: row.id,
      email: row.email,
      name: row.name,
      preferredRegion: row.preferred_region || undefined,
      createdAt: row.created_at,
    };
  }

  private static generateToken(userId: string, email: string): string {
    return jwt.sign({ sub: userId, email }, config.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: config.jwtExpiresIn as jwt.SignOptions['expiresIn'],
    });
  }
}
