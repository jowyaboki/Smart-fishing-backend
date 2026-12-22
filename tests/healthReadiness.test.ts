import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createApp } from '../src/app';
import {
  setDatabaseForTesting,
  closeDatabase,
  checkDatabaseReadiness,
  getDatabase,
  getSchemaVersion,
  CURRENT_SCHEMA_VERSION,
} from '../src/data/database';

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('SF-P2.13-T13-T5-2: Health Check (Liveness) & SQLite Readiness', () => {
  beforeEach(() => {
    // Isolate tests onto a fresh in-memory database
    const testDb = new Database(':memory:');
    setDatabaseForTesting(testDb);
  });

  afterEach(() => {
    closeDatabase();
  });

  describe('1. Liveness — GET /health', () => {
    it('1.1 retourne HTTP 200 et préserve la structure de réponse existante', async () => {
      const app = createApp();
      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'ok',
        service: 'smart-fishing-backend',
        timestamp: expect.any(String),
      });
      expect(new Date(res.body.timestamp).getTime()).not.toBeNaN();
    });

    it('1.2 contient l’en-tête X-Request-ID au format UUID', async () => {
      const app = createApp();
      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
      expect(res.headers['x-request-id']).toBeDefined();
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('1.3 continue de répondre HTTP 200 même lorsque SQLite est fermée/indisponible', async () => {
      const app = createApp();

      // Fermer explicitement la connexion SQLite
      closeDatabase();
      expect(checkDatabaseReadiness().isReady).toBe(false);

      // /health doit continuer de répondre 200 indépendamment de SQLite
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.service).toBe('smart-fishing-backend');

      // Vérifier que /health n'a pas réinitialisé SQLite
      expect(checkDatabaseReadiness().isReady).toBe(false);
    });
  });

  describe('2. Readiness — GET /ready', () => {
    it('2.1 retourne HTTP 200 quand SQLite est connectée et opérationnelle', async () => {
      const app = createApp();
      const res = await request(app).get('/ready');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'ready',
        checks: {
          database: 'ok',
        },
        timestamp: expect.any(String),
      });
      expect(res.headers['x-request-id']).toBeDefined();
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('2.2 retourne HTTP 503 quand la connexion SQLite est fermée', async () => {
      const app = createApp();

      closeDatabase();

      const res = await request(app).get('/ready');
      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        status: 'not_ready',
        checks: {
          database: 'unavailable',
        },
        timestamp: expect.any(String),
      });
      expect(res.headers['x-request-id']).toBeDefined();
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('2.3 ne provoque aucune initialisation ou migration implicite de SQLite', async () => {
      closeDatabase();
      // Aucune instance active
      expect(checkDatabaseReadiness().isReady).toBe(false);

      const app = createApp();
      // Fermer après createApp pour tester l'absence de recréation
      closeDatabase();

      const res = await request(app).get('/ready');
      expect(res.status).toBe(503);

      // checkDatabaseReadiness ne doit pas avoir recréé la connexion
      expect(checkDatabaseReadiness().isReady).toBe(false);
    });

    it('2.4 ne modifie aucune donnée ni aucun schéma SQLite (read-only)', async () => {
      const app = createApp();
      const db = getDatabase();

      const initialVersion = getSchemaVersion(db);
      expect(initialVersion).toBe(CURRENT_SCHEMA_VERSION);

      const countBefore = (db.prepare('SELECT COUNT(*) as c FROM fish_species').get() as { c: number }).c;

      // Exécuter plusieurs requêtes readiness
      for (let i = 0; i < 5; i++) {
        const res = await request(app).get('/ready');
        expect(res.status).toBe(200);
      }

      const versionAfter = getSchemaVersion(db);
      const countAfter = (db.prepare('SELECT COUNT(*) as c FROM fish_species').get() as { c: number }).c;

      expect(versionAfter).toBe(initialVersion);
      expect(countAfter).toBe(countBefore);
    });

    it('2.5 ne divulgue aucun détail interne (chemin, stack trace, sql) dans la réponse', async () => {
      const app = createApp();
      closeDatabase();

      const res = await request(app).get('/ready');
      expect(res.status).toBe(503);

      const jsonStr = JSON.stringify(res.body);
      expect(jsonStr).not.toContain('smart_fishing.db');
      expect(jsonStr).not.toContain('SELECT');
      expect(jsonStr).not.toContain('Database');
      expect(jsonStr).not.toContain('stack');
      expect(jsonStr).not.toContain('Error');
    });

    it('2.6 plusieurs requêtes readiness successives n’endommagent pas la connexion', async () => {
      const app = createApp();

      for (let i = 0; i < 10; i++) {
        const res = await request(app).get('/ready');
        expect(res.status).toBe(200);
        expect(res.body.checks.database).toBe('ok');
      }

      // La connexion est toujours fonctionnelle pour des requêtes applicatives
      const db = getDatabase();
      const row = db.prepare('SELECT 42 as num').get() as { num: number };
      expect(row.num).toBe(42);
    });
  });
});
