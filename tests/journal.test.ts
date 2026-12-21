import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import { createApp } from '../src/app';
import { setDatabaseForTesting, closeDatabase } from '../src/data/database';
import { JournalService } from '../src/services/journalService';

describe('Journal & Catch Log User Isolation (/api/v1/journal)', () => {
  let app: any;
  let db: DatabaseType;

  let userAId: string;
  let tokenA: string;
  let userBId: string;
  let tokenB: string;

  let sessionA1Id: string;
  let sessionA2Id: string;
  let sessionB1Id: string;

  beforeAll(async () => {
    db = new Database(':memory:');
    setDatabaseForTesting(db);
    app = createApp();

    const regA = await request(app).post('/api/v1/auth/register').send({
      email: 'angler.a@morocco.ma',
      password: 'strongPasswordA123',
      name: 'Angler Alpha',
      preferredRegion: 'Casablanca',
    });
    expect(regA.status).toBe(201);
    userAId = regA.body.user.id;
    tokenA = regA.body.token;

    const regB = await request(app).post('/api/v1/auth/register').send({
      email: 'angler.b@morocco.ma',
      password: 'strongPasswordB123',
      name: 'Angler Beta',
      preferredRegion: 'Agadir',
    });
    expect(regB.status).toBe(201);
    userBId = regB.body.user.id;
    tokenB = regB.body.token;

    expect(userAId).not.toBe(userBId);
  });

  afterAll(() => {
    closeDatabase();
  });

  describe('Authentication enforcement', () => {
    it('rejects unauthenticated requests on all journal endpoints with 401', async () => {
      const resCreateSession = await request(app).post('/api/v1/journal/sessions').send({
        title: 'No Auth Session',
        spotName: 'Secret Spot',
        latitude: 33.5,
        longitude: -7.6,
        startTime: '2026-12-18T06:00:00.000Z',
      });
      expect(resCreateSession.status).toBe(401);

      const resListSessions = await request(app).get('/api/v1/journal/sessions');
      expect(resListSessions.status).toBe(401);

      const resGetSession = await request(app).get('/api/v1/journal/sessions/any-id');
      expect(resGetSession.status).toBe(401);

      const resAddCatch = await request(app).post('/api/v1/journal/catches').send({
        sessionId: 'any-id',
        speciesName: 'Sargo',
      });
      expect(resAddCatch.status).toBe(401);

      const resListCatches = await request(app).get('/api/v1/journal/catches');
      expect(resListCatches.status).toBe(401);
    });
  });

  describe('Session isolation between User A and User B', () => {
    it('allows User A and User B to create their own sessions', async () => {
      const resA1 = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          title: 'User A Dawn Session',
          spotName: 'Ain Diab Rocks',
          latitude: 33.59,
          longitude: -7.67,
          startTime: '2026-12-18T06:30:00.000Z',
          waterTemperature: 0,
          notes: 'Private notes of User A',
        });
      expect(resA1.status).toBe(201);
      expect(resA1.body.userId).toBe(userAId);
      expect(resA1.body.waterTemperature).toBe(0);
      sessionA1Id = resA1.body.id;

      // Attempt body userId spoofing as User B while authenticated as User A
      const resA2 = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          userId: userBId,
          title: 'User A Second Session',
          spotName: 'Mohammedia Jetty',
          latitude: 33.7,
          longitude: -7.39,
          startTime: '2026-12-18T08:00:00.000Z',
        });
      expect(resA2.status).toBe(201);
      expect(resA2.body.userId).toBe(userAId);
      sessionA2Id = resA2.body.id;

      const resB1 = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          title: 'User B Sunset Session',
          spotName: 'Taghazout Point',
          latitude: 30.54,
          longitude: -9.71,
          startTime: '2026-12-18T17:00:00.000Z',
          notes: 'Confidential spot notes of User B',
        });
      expect(resB1.status).toBe(201);
      expect(resB1.body.userId).toBe(userBId);
      sessionB1Id = resB1.body.id;
    });

    it('returns only own sessions in GET /api/v1/journal/sessions and ignores query userId spoofing', async () => {
      const resA = await request(app)
        .get(`/api/v1/journal/sessions?userId=${userBId}`)
        .set('Authorization', `Bearer ${tokenA}`);

      expect(resA.status).toBe(200);
      expect(Array.isArray(resA.body.sessions)).toBe(true);
      expect(resA.body.sessions).toHaveLength(2);
      const idsA = resA.body.sessions.map((s: any) => s.id);
      expect(idsA).toContain(sessionA1Id);
      expect(idsA).toContain(sessionA2Id);
      expect(idsA).not.toContain(sessionB1Id);
      for (const session of resA.body.sessions) {
        expect(session.userId).toBe(userAId);
      }

      const resB = await request(app)
        .get(`/api/v1/journal/sessions?userId=${userAId}`)
        .set('Authorization', `Bearer ${tokenB}`);

      expect(resB.status).toBe(200);
      expect(Array.isArray(resB.body.sessions)).toBe(true);
      expect(resB.body.sessions).toHaveLength(1);
      expect(resB.body.sessions[0].id).toBe(sessionB1Id);
      expect(resB.body.sessions[0].userId).toBe(userBId);
    });

    it('allows each user to inspect their own session by id', async () => {
      const resA = await request(app)
        .get(`/api/v1/journal/sessions/${sessionA1Id}`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(resA.status).toBe(200);
      expect(resA.body.id).toBe(sessionA1Id);
      expect(resA.body.userId).toBe(userAId);
      expect(resA.body.waterTemperature).toBe(0);
      expect(resA.body.notes).toBe('Private notes of User A');

      const resB = await request(app)
        .get(`/api/v1/journal/sessions/${sessionB1Id}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(resB.status).toBe(200);
      expect(resB.body.id).toBe(sessionB1Id);
      expect(resB.body.userId).toBe(userBId);
      expect(resB.body.notes).toBe('Confidential spot notes of User B');
    });

    it('prevents User A from accessing User B session and reveals no data or existence difference', async () => {
      const crossRes = await request(app)
        .get(`/api/v1/journal/sessions/${sessionB1Id}?userId=${userBId}`)
        .set('Authorization', `Bearer ${tokenA}`);

      const unknownRes = await request(app)
        .get('/api/v1/journal/sessions/00000000-0000-0000-0000-000000000000')
        .set('Authorization', `Bearer ${tokenA}`);

      expect(crossRes.status).toBe(404);
      expect(unknownRes.status).toBe(404);
      expect(crossRes.body).toEqual({ error: 'Fishing session not found' });
      expect(unknownRes.body).toEqual(crossRes.body);
      expect(JSON.stringify(crossRes.body)).not.toContain('Taghazout');
      expect(JSON.stringify(crossRes.body)).not.toContain('Confidential');
      expect(JSON.stringify(crossRes.body)).not.toContain(userBId);
    });

    it('prevents User B from accessing User A session and handles SQL injection payloads safely', async () => {
      const crossRes = await request(app)
        .get(`/api/v1/journal/sessions/${sessionA1Id}`)
        .set('Authorization', `Bearer ${tokenB}`);

      expect(crossRes.status).toBe(404);
      expect(crossRes.body).toEqual({ error: 'Fishing session not found' });
      expect(JSON.stringify(crossRes.body)).not.toContain('Ain Diab');

      const sqliRes = await request(app)
        .get(`/api/v1/journal/sessions/${encodeURIComponent("' OR '1'='1")}`)
        .set('Authorization', `Bearer ${tokenB}`);

      expect(sqliRes.status).toBe(404);
      expect(sqliRes.body).toEqual({ error: 'Fishing session not found' });
    });
  });

  describe('Catch log isolation between User A and User B', () => {
    let catchAId: string;
    let catchBId: string;

    it('allows each user to log catches in their own sessions while ignoring body userId spoofing', async () => {
      const resA = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          userId: userBId,
          sessionId: sessionA1Id,
          speciesName: 'Loubina (Seabass)',
          weightKg: 1.8,
          lengthCm: 52,
          notes: 'Catch A secret note',
        });

      expect(resA.status).toBe(201);
      expect(resA.body.userId).toBe(userAId);
      expect(resA.body.sessionId).toBe(sessionA1Id);
      catchAId = resA.body.id;

      const resB = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          userId: userAId,
          sessionId: sessionB1Id,
          speciesName: 'Dorade Royale',
          weightKg: 2.1,
          lengthCm: 48,
          notes: 'Catch B secret note',
        });

      expect(resB.status).toBe(201);
      expect(resB.body.userId).toBe(userBId);
      expect(resB.body.sessionId).toBe(sessionB1Id);
      catchBId = resB.body.id;
    });

    it('blocks User A from creating a catch on User B session with the same safe 404 response as unknown session', async () => {
      const crossRes = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          sessionId: sessionB1Id,
          speciesName: 'Injected Catch',
          weightKg: 3.0,
        });

      const unknownRes = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          sessionId: '00000000-0000-0000-0000-000000000000',
          speciesName: 'Unknown Session Catch',
          weightKg: 3.0,
        });

      expect(crossRes.status).toBe(404);
      expect(unknownRes.status).toBe(404);
      expect(crossRes.body).toEqual({ error: 'Session not found or does not belong to user' });
      expect(unknownRes.body).toEqual(crossRes.body);

      // Confirm no catch was persisted in B's session by A
      const bSessionRes = await request(app)
        .get(`/api/v1/journal/sessions/${sessionB1Id}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(bSessionRes.status).toBe(200);
      expect(bSessionRes.body.catches).toHaveLength(1);
      expect(bSessionRes.body.catches[0].id).toBe(catchBId);
    });

    it('blocks User B from creating a catch on User A session', async () => {
      const crossRes = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          sessionId: sessionA1Id,
          speciesName: 'Unauthorized B Catch',
        });

      expect(crossRes.status).toBe(404);
      expect(crossRes.body).toEqual({ error: 'Session not found or does not belong to user' });
    });

    it('returns only own catches in GET /api/v1/journal/catches and ignores query userId spoofing', async () => {
      const resA = await request(app)
        .get(`/api/v1/journal/catches?userId=${userBId}`)
        .set('Authorization', `Bearer ${tokenA}`);

      expect(resA.status).toBe(200);
      expect(resA.body.catches).toHaveLength(1);
      expect(resA.body.catches[0].id).toBe(catchAId);
      expect(resA.body.catches[0].userId).toBe(userAId);
      expect(JSON.stringify(resA.body)).not.toContain('Dorade Royale');
      expect(JSON.stringify(resA.body)).not.toContain('Catch B secret note');

      const resB = await request(app)
        .get(`/api/v1/journal/catches?userId=${userAId}`)
        .set('Authorization', `Bearer ${tokenB}`);

      expect(resB.status).toBe(200);
      expect(resB.body.catches).toHaveLength(1);
      expect(resB.body.catches[0].id).toBe(catchBId);
      expect(resB.body.catches[0].userId).toBe(userBId);
      expect(JSON.stringify(resB.body)).not.toContain('Loubina');
      expect(JSON.stringify(resB.body)).not.toContain('Catch A secret note');
    });

    it('never leaks catches owned by another user in GET /api/v1/journal/sessions/:id even if linked to the session in DB', async () => {
      // Simulate an anomalous/legacy catch row referencing sessionA1Id but owned by User B
      db.prepare(`
        INSERT INTO catch_records (
          id, session_id, user_id, species_name, weight_kg, length_cm,
          bait_used, depth_meters, caught_at, notes, photo_url, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'foreign-catch-in-session-a',
        sessionA1Id,
        userBId,
        'Secret Foreign Catch',
        5.5,
        75,
        'Secret Lure',
        10,
        '2026-12-18T07:00:00.000Z',
        'Private User B note inside A session',
        'https://example.com/private-b.jpg',
        '2026-12-18T07:00:00.000Z'
      );

      const resA = await request(app)
        .get(`/api/v1/journal/sessions/${sessionA1Id}`)
        .set('Authorization', `Bearer ${tokenA}`);

      expect(resA.status).toBe(200);
      expect(resA.body.catches).toHaveLength(1);
      expect(resA.body.catches[0].id).toBe(catchAId);
      expect(resA.body.catches[0].userId).toBe(userAId);
      expect(JSON.stringify(resA.body)).not.toContain('foreign-catch-in-session-a');
      expect(JSON.stringify(resA.body)).not.toContain('Secret Foreign Catch');
      expect(JSON.stringify(resA.body)).not.toContain('Private User B note');

      // Clean up synthetic DB row so subsequent assertions remain deterministic
      db.prepare('DELETE FROM catch_records WHERE id = ?').run('foreign-catch-in-session-a');
    });
  });

  describe('Input validation & payload hardening', () => {
    it('accepts valid HTTP and HTTPS photoUrl values on catch creation', async () => {
      const httpsRes = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          sessionId: sessionA1Id,
          speciesName: 'Sargo',
          photoUrl: 'https://example.com/catches/sargo-1.jpg?size=large',
          caughtAt: '2026-12-18T07:15:00+01:00',
          weightKg: 1.2,
          lengthCm: 35,
          depthMeters: 4.5,
          baitUsed: 'Shrimp',
        });

      expect(httpsRes.status).toBe(201);
      expect(httpsRes.body.photoUrl).toBe('https://example.com/catches/sargo-1.jpg?size=large');

      const httpRes = await request(app)
        .post('/api/v1/journal/catches')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          sessionId: sessionA1Id,
          speciesName: 'Bream',
          photoUrl: 'http://example.com/catches/bream.png',
        });

      expect(httpRes.status).toBe(201);
      expect(httpRes.body.photoUrl).toBe('http://example.com/catches/bream.png');
    });

    it('rejects dangerous schemes, empty strings, surrounding spaces, control chars, and oversized photoUrl values', async () => {
      const invalidUrls = [
        'javascript:alert(1)',
        'JAVASCRIPT:alert(1)',
        'data:image/png;base64,iVBORw0KGgo=',
        'file:///etc/passwd',
        'ftp://example.com/photo.jpg',
        'vbscript:msgbox(1)',
        '',
        '   ',
        '  https://example.com/photo.jpg  ',
        'https://example.com/photo\n.jpg',
        'https://example.com/photo\u0000.jpg',
        'https://example.com/photo\t.jpg',
        `https://example.com/${'a'.repeat(2040)}`,
        'https://',
      ];

      for (const photoUrl of invalidUrls) {
        const res = await request(app)
          .post('/api/v1/journal/catches')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({
            sessionId: sessionA1Id,
            speciesName: 'Sargo',
            photoUrl,
          });

        expect(res.status, `Expected 400 for photoUrl=${JSON.stringify(photoUrl)}`).toBe(400);
        expect(res.body.error).toBe('Validation failed');
      }
    });

    it('validates session timestamps, endTime ordering, string lengths, and finite numeric bounds', async () => {
      const validWithOffset = await request(app)
        .post('/api/v1/journal/sessions')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          title: 'Afternoon Session',
          spotName: 'Skhirat Beach',
          latitude: 33.85,
          longitude: -7.06,
          startTime: '2026-12-18T14:00:00+01:00',
          endTime: '2026-12-18T17:30:00+01:00',
          waterTemperature: 19.5,
        });
      expect(validWithOffset.status).toBe(201);

      const invalidSessions: Array<Record<string, unknown>> = [
        // Missing required fields / whitespace-only
        { spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: '2026-12-18T06:00:00Z' },
        { title: '   ', spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: '2026-12-18T06:00:00Z' },
        // Oversized strings
        { title: 'a'.repeat(201), spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: '2026-12-18T06:00:00Z' },
        { title: 'Title', spotName: 'b'.repeat(201), latitude: 33.5, longitude: -7.6, startTime: '2026-12-18T06:00:00Z' },
        { title: 'Title', spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: '2026-12-18T06:00:00Z', notes: 'n'.repeat(2001) },
        // Invalid coordinates and water temperature
        { title: 'Title', spotName: 'Spot', latitude: 95, longitude: -7.6, startTime: '2026-12-18T06:00:00Z' },
        { title: 'Title', spotName: 'Spot', latitude: '33.5', longitude: -7.6, startTime: '2026-12-18T06:00:00Z' },
        { title: 'Title', spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: '2026-12-18T06:00:00Z', waterTemperature: 80 },
        { title: 'Title', spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: '2026-12-18T06:00:00Z', waterTemperature: -20 },
        // Invalid timestamps and reversed endTime
        { title: 'Title', spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: 'not-a-timestamp' },
        { title: 'Title', spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: '2026-02-30T06:00:00Z' },
        { title: 'Title', spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: '2026-12-18T06:00:00+25:00' },
        { title: 'Title', spotName: 'Spot', latitude: 33.5, longitude: -7.6, startTime: '2026-12-18T10:00:00Z', endTime: '2026-12-18T09:00:00Z' },
      ];

      for (const payload of invalidSessions) {
        const res = await request(app)
          .post('/api/v1/journal/sessions')
          .set('Authorization', `Bearer ${tokenA}`)
          .send(payload);
        expect(res.status, `Expected 400 for session payload ${JSON.stringify(payload)}`).toBe(400);
        expect(res.body.error).toBe('Validation failed');
      }
    });

    it('validates catch field types, string lengths, timestamps, and numeric upper bounds', async () => {
      const invalidCatches: Array<Record<string, unknown>> = [
        { sessionId: sessionA1Id, speciesName: '   ' },
        { sessionId: sessionA1Id, speciesName: 's'.repeat(121) },
        { sessionId: 'x'.repeat(129), speciesName: 'Sargo' },
        { sessionId: sessionA1Id, speciesName: 'Sargo', weightKg: 0 },
        { sessionId: sessionA1Id, speciesName: 'Sargo', weightKg: 1001 },
        { sessionId: sessionA1Id, speciesName: 'Sargo', weightKg: '2.5' },
        { sessionId: sessionA1Id, speciesName: 'Sargo', lengthCm: 1001 },
        { sessionId: sessionA1Id, speciesName: 'Sargo', depthMeters: 12000 },
        { sessionId: sessionA1Id, speciesName: 'Sargo', baitUsed: 'b'.repeat(201) },
        { sessionId: sessionA1Id, speciesName: 'Sargo', notes: 'n'.repeat(2001) },
        { sessionId: sessionA1Id, speciesName: 'Sargo', caughtAt: '2026-13-01T10:00:00Z' },
      ];

      for (const payload of invalidCatches) {
        const res = await request(app)
          .post('/api/v1/journal/catches')
          .set('Authorization', `Bearer ${tokenA}`)
          .send(payload);
        expect(res.status, `Expected 400 for catch payload ${JSON.stringify(payload)}`).toBe(400);
        expect(res.body.error).toBe('Validation failed');
      }
    });
  });

  describe('Service-level defensive guards', () => {
    it('safely handles empty or whitespace userId/sessionId parameters', () => {
      expect(JournalService.getSessions('')).toEqual([]);
      expect(JournalService.getSessions('   ')).toEqual([]);
      expect(JournalService.getCatches('')).toEqual([]);
      expect(JournalService.getCatches('   ')).toEqual([]);
      expect(JournalService.getSessionById('', sessionA1Id)).toBeNull();
      expect(JournalService.getSessionById(userAId, '')).toBeNull();
      expect(JournalService.getSessionById(userAId, '   ')).toBeNull();
    });
  });
});
