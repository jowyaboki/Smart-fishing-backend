import { randomUUID } from 'crypto';
import { getDatabase } from '../data/database';
import { CatchRecord, FishingSession } from '../domain/models';
import { nowUtcIso, parseInstantUtc, TemporalError } from '../utils/temporal';

export interface JournalTimeRange {
  fromIso?: string;
  toIso?: string;
}

function normalizeInstant(value: string, field: string): string {
  const parsed = parseInstantUtc(value);
  if (!parsed) {
    throw new TemporalError(
      'INVALID_INSTANT',
      `${field} must be a valid ISO 8601 date-time with an explicit UTC offset or Z suffix`
    );
  }
  return parsed.iso;
}

function parseRangeBound(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  return normalizeInstant(value, field);
}

function readInstant(value: string): string {
  return parseInstantUtc(value)?.iso ?? value;
}

export interface CreateSessionDTO {
  title: string;
  spotName: string;
  latitude: number;
  longitude: number;
  startTime: string;
  endTime?: string;
  waterTemperature?: number;
  notes?: string;
}

export interface CreateCatchDTO {
  sessionId: string;
  speciesName: string;
  weightKg?: number;
  lengthCm?: number;
  baitUsed?: string;
  depthMeters?: number;
  caughtAt?: string;
  notes?: string;
  photoUrl?: string;
}

export class JournalService {
  public static createSession(userId: string, data: CreateSessionDTO): FishingSession {
    if (!userId || typeof userId !== 'string' || userId.trim() === '') {
      throw new Error('Authenticated user ID is required');
    }

    const db = getDatabase();
    const id = randomUUID();
    const startParsed = parseInstantUtc(data.startTime);
    if (!startParsed) {
      throw new TemporalError(
        'INVALID_INSTANT',
        'startTime must be a valid ISO 8601 date-time with an explicit UTC offset or Z suffix'
      );
    }
    const endParsed = data.endTime ? parseInstantUtc(data.endTime) : null;
    if (data.endTime && !endParsed) {
      throw new TemporalError(
        'INVALID_INSTANT',
        'endTime must be a valid ISO 8601 date-time with an explicit UTC offset or Z suffix'
      );
    }
    if (endParsed && endParsed.epochMs < startParsed.epochMs) {
      throw new Error('endTime must not be earlier than startTime');
    }

    const createdAt = nowUtcIso();

    const stmt = db.prepare(`
      INSERT INTO fishing_sessions (
        id, user_id, title, spot_name, latitude, longitude,
        start_time, end_time, water_temperature, notes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      id,
      userId,
      data.title,
      data.spotName,
      data.latitude,
      data.longitude,
      startParsed.iso,
      endParsed?.iso ?? null,
      data.waterTemperature ?? null,
      data.notes || null,
      createdAt
    );

    return {
      id,
      userId,
      title: data.title,
      spotName: data.spotName,
      latitude: data.latitude,
      longitude: data.longitude,
      startTime: startParsed.iso,
      endTime: endParsed?.iso,
      waterTemperature: data.waterTemperature,
      notes: data.notes,
      createdAt,
    };
  }

  public static getSessions(userId: string, range?: JournalTimeRange): FishingSession[] {
    if (!userId || typeof userId !== 'string' || userId.trim() === '') {
      return [];
    }

    const fromIso = parseRangeBound(range?.fromIso, 'from');
    const toIso = parseRangeBound(range?.toIso, 'to');

    const conditions: string[] = ['user_id = ?'];
    const params: unknown[] = [userId];

    if (fromIso) {
      conditions.push('julianday(COALESCE(end_time, start_time)) >= julianday(?)');
      params.push(fromIso);
    }
    if (toIso) {
      conditions.push('julianday(start_time) < julianday(?)');
      params.push(toIso);
    }

    const db = getDatabase();
    const rows = db
      .prepare(
        `SELECT * FROM fishing_sessions
         WHERE ${conditions.join(' AND ')}
         ORDER BY julianday(start_time) DESC, id DESC`
      )
      .all(...params) as any[];

    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      title: r.title,
      spotName: r.spot_name,
      latitude: r.latitude,
      longitude: r.longitude,
      startTime: readInstant(r.start_time),
      endTime: r.end_time ? readInstant(r.end_time) : undefined,
      waterTemperature: r.water_temperature !== null ? r.water_temperature : undefined,
      notes: r.notes || undefined,
      createdAt: readInstant(r.created_at),
    }));
  }

  public static getSessionById(userId: string, sessionId: string): (FishingSession & { catches: CatchRecord[] }) | null {
    if (
      !userId ||
      typeof userId !== 'string' ||
      userId.trim() === '' ||
      !sessionId ||
      typeof sessionId !== 'string' ||
      sessionId.trim() === ''
    ) {
      return null;
    }

    const db = getDatabase();
    const session = db
      .prepare('SELECT * FROM fishing_sessions WHERE id = ? AND user_id = ?')
      .get(sessionId, userId) as any;

    if (!session) return null;

    // Enforce user_id isolation on catch_records as well as session ownership
    const catches = db
      .prepare('SELECT * FROM catch_records WHERE session_id = ? AND user_id = ? ORDER BY caught_at ASC')
      .all(sessionId, userId) as any[];

    return {
      id: session.id,
      userId: session.user_id,
      title: session.title,
      spotName: session.spot_name,
      latitude: session.latitude,
      longitude: session.longitude,
      startTime: readInstant(session.start_time),
      endTime: session.end_time ? readInstant(session.end_time) : undefined,
      waterTemperature: session.water_temperature !== null ? session.water_temperature : undefined,
      notes: session.notes || undefined,
      createdAt: readInstant(session.created_at),
      catches: catches.map((c) => ({
        id: c.id,
        sessionId: c.session_id,
        userId: c.user_id,
        speciesName: c.species_name,
        weightKg: c.weight_kg !== null ? c.weight_kg : undefined,
        lengthCm: c.length_cm !== null ? c.length_cm : undefined,
        baitUsed: c.bait_used || undefined,
        depthMeters: c.depth_meters !== null ? c.depth_meters : undefined,
        caughtAt: readInstant(c.caught_at),
        notes: c.notes || undefined,
        photoUrl: c.photo_url || undefined,
        createdAt: readInstant(c.created_at),
      })),
    };
  }

  public static addCatch(userId: string, data: CreateCatchDTO): CatchRecord {
    if (!userId || typeof userId !== 'string' || userId.trim() === '') {
      throw new Error('Authenticated user ID is required');
    }

    const db = getDatabase();
    // Validate session ownership
    const session = db
      .prepare('SELECT id FROM fishing_sessions WHERE id = ? AND user_id = ?')
      .get(data.sessionId, userId);

    if (!session) {
      throw new Error('Session not found or does not belong to user');
    }

    const id = randomUUID();
    const createdAt = nowUtcIso();
    const caughtParsed = parseInstantUtc(data.caughtAt ?? createdAt);
    if (!caughtParsed) {
      throw new TemporalError(
        'INVALID_INSTANT',
        'caughtAt must be a valid ISO 8601 date-time with an explicit UTC offset or Z suffix'
      );
    }
    const caughtAt = caughtParsed.iso;

    const stmt = db.prepare(`
      INSERT INTO catch_records (
        id, session_id, user_id, species_name, weight_kg, length_cm,
        bait_used, depth_meters, caught_at, notes, photo_url, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      id,
      data.sessionId,
      userId,
      data.speciesName,
      data.weightKg ?? null,
      data.lengthCm ?? null,
      data.baitUsed || null,
      data.depthMeters ?? null,
      caughtAt,
      data.notes || null,
      data.photoUrl || null,
      createdAt
    );

    return {
      id,
      sessionId: data.sessionId,
      userId,
      speciesName: data.speciesName,
      weightKg: data.weightKg,
      lengthCm: data.lengthCm,
      baitUsed: data.baitUsed,
      depthMeters: data.depthMeters,
      caughtAt,
      notes: data.notes,
      photoUrl: data.photoUrl,
      createdAt,
    };
  }

  public static updateSession(
    userId: string,
    sessionId: string,
    updates: { startTime?: string; endTime?: string }
  ): (FishingSession & { catches: CatchRecord[] }) | null {
    if (!userId || typeof userId !== 'string' || userId.trim() === '') {
      return null;
    }

    const db = getDatabase();
    const session = db
      .prepare('SELECT id, user_id, start_time, end_time FROM fishing_sessions WHERE id = ? AND user_id = ?')
      .get(sessionId, userId) as any;

    if (!session) return null;

    const startParsed = updates.startTime !== undefined ? parseInstantUtc(updates.startTime) : null;
    if (updates.startTime !== undefined && !startParsed) {
      throw new TemporalError(
        'INVALID_INSTANT',
        'startTime must be a valid ISO 8601 date-time with an explicit UTC offset or Z suffix'
      );
    }
    const endParsed = updates.endTime !== undefined ? parseInstantUtc(updates.endTime) : null;
    if (updates.endTime !== undefined && !endParsed) {
      throw new TemporalError(
        'INVALID_INSTANT',
        'endTime must be a valid ISO 8601 date-time with an explicit UTC offset or Z suffix'
      );
    }

    const startEpochMs = startParsed
      ? startParsed.epochMs
      : parseInstantUtc(session.start_time)!.epochMs;
    const endEpochMs = endParsed
      ? endParsed.epochMs
      : session.end_time !== null
      ? parseInstantUtc(session.end_time)!.epochMs
      : null;

    if (endEpochMs !== null && endEpochMs < startEpochMs) {
      throw new Error('endTime must not be earlier than startTime');
    }

    const assignments: string[] = [];
    const params: unknown[] = [];

    if (updates.startTime !== undefined) {
      assignments.push('start_time = ?');
      params.push(startParsed!.iso);
    }
    if (updates.endTime !== undefined) {
      assignments.push('end_time = ?');
      params.push(endParsed?.iso ?? null);
    }

    if (assignments.length === 0) {
      throw new Error('At least one of startTime or endTime must be provided');
    }

    params.push(sessionId, userId);
    db.prepare(`UPDATE fishing_sessions SET ${assignments.join(', ')} WHERE id = ? AND user_id = ?`).run(...params);

    return JournalService.getSessionById(userId, sessionId);
  }

  public static updateCatch(
    userId: string,
    catchId: string,
    updates: { caughtAt?: string }
  ): CatchRecord | null {
    if (!userId || typeof userId !== 'string' || userId.trim() === '') {
      return null;
    }

    const db = getDatabase();
    const row = db
      .prepare('SELECT id, session_id, user_id FROM catch_records WHERE id = ? AND user_id = ?')
      .get(catchId, userId);

    if (!row) return null;

    const caughtParsed = parseInstantUtc(updates.caughtAt);
    if (!caughtParsed) {
      throw new TemporalError(
        'INVALID_INSTANT',
        'caughtAt must be a valid ISO 8601 date-time with an explicit UTC offset or Z suffix'
      );
    }

    db.prepare('UPDATE catch_records SET caught_at = ? WHERE id = ? AND user_id = ?').run(
      caughtParsed.iso,
      catchId,
      userId
    );

    const updated = db
      .prepare('SELECT * FROM catch_records WHERE id = ? AND user_id = ?')
      .get(catchId, userId) as any;

    return {
      id: updated.id,
      sessionId: updated.session_id,
      userId: updated.user_id,
      speciesName: updated.species_name,
      weightKg: updated.weight_kg !== null ? updated.weight_kg : undefined,
      lengthCm: updated.length_cm !== null ? updated.length_cm : undefined,
      baitUsed: updated.bait_used || undefined,
      depthMeters: updated.depth_meters !== null ? updated.depth_meters : undefined,
      caughtAt: readInstant(updated.caught_at),
      notes: updated.notes || undefined,
      photoUrl: updated.photo_url || undefined,
      createdAt: readInstant(updated.created_at),
    };
  }

  public static getCatches(userId: string, range?: JournalTimeRange): CatchRecord[] {
    if (!userId || typeof userId !== 'string' || userId.trim() === '') {
      return [];
    }

    const fromIso = parseRangeBound(range?.fromIso, 'from');
    const toIso = parseRangeBound(range?.toIso, 'to');

    const conditions: string[] = ['user_id = ?'];
    const params: unknown[] = [userId];

    if (fromIso) {
      conditions.push('julianday(caught_at) >= julianday(?)');
      params.push(fromIso);
    }
    if (toIso) {
      conditions.push('julianday(caught_at) < julianday(?)');
      params.push(toIso);
    }

    const db = getDatabase();
    const rows = db
      .prepare(
        `SELECT * FROM catch_records
         WHERE ${conditions.join(' AND ')}
         ORDER BY julianday(caught_at) DESC, id DESC`
      )
      .all(...params) as any[];

    return rows.map((c) => ({
      id: c.id,
      sessionId: c.session_id,
      userId: c.user_id,
      speciesName: c.species_name,
      weightKg: c.weight_kg !== null ? c.weight_kg : undefined,
      lengthCm: c.length_cm !== null ? c.length_cm : undefined,
      baitUsed: c.bait_used || undefined,
      depthMeters: c.depth_meters !== null ? c.depth_meters : undefined,
      caughtAt: readInstant(c.caught_at),
      notes: c.notes || undefined,
      photoUrl: c.photo_url || undefined,
      createdAt: readInstant(c.created_at),
    }));
  }
}
