import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import jwt from 'jsonwebtoken';
import express, { Request, Response } from 'express';
import http from 'http';
import net from 'net';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { metricsService } from '../src/services/observability/metricsService';
import { MarineService } from '../src/services/marineService';
import { CircuitBreaker } from '../src/services/marine/resilience/circuitBreaker';
import {
  setDatabaseForTesting,
  closeDatabase,
  checkDatabaseReadiness,
} from '../src/data/database';
import { requestIdMiddleware } from '../src/middlewares/requestId';
import { errorHandler } from '../src/middlewares/errorHandler';
import { metricsMiddleware } from '../src/middlewares/metricsMiddleware';

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let db: Database;

async function createAdminToken(app: express.Express): Promise<string> {
  const email = `admin-metrics-${Date.now()}-${Math.random().toString(36).slice(2)}@morocco.ma`;
  const password = 'StrongAdminPass123!';
  const reg = await request(app).post('/api/v1/auth/register').send({ email, password, name: 'Admin Metrics' });
  db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(reg.body.user.id);
  const login = await request(app).post('/api/v1/auth/login').send({ email, password });
  return login.body.token;
}

describe('SF-P2.13-T13-T5-3: HTTP Metrics & Protected /metrics Endpoint', () => {
  let app: express.Express;
  let validToken: string;

  beforeEach(async () => {
    const testDb = new Database(':memory:');
    db = testDb;
    setDatabaseForTesting(testDb);
    metricsService.reset();
    MarineService.clearCache();
    MarineService.resetCircuitBreakers();

    app = createApp();
    validToken = await createAdminToken(app);
    metricsService.reset();
  });

  afterEach(() => {
    closeDatabase();
    metricsService.reset();
    MarineService.clearCache();
    MarineService.resetCircuitBreakers();
  });

  describe('1. Sécurité de l’endpoint /metrics', () => {
    it('1.1 rejette l’accès avec HTTP 401 si le header Authorization est absent', async () => {
      const res = await request(app).get('/metrics');

      expect(res.status).toBe(401);
      expect(res.body).toEqual({
        error: 'Unauthorized: missing or invalid authorization header',
      });
      expect(res.headers['x-request-id']).toBeDefined();
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('1.2 rejette l’accès avec HTTP 401 si le token est invalide ou altéré', async () => {
      const res = await request(app)
        .get('/metrics')
        .set('Authorization', 'Bearer invalid.jwt.signature');

      expect(res.status).toBe(401);
      expect(res.body.error).toContain('Unauthorized');
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('1.3 rejette l’accès avec HTTP 401 si le token a expiré', async () => {
      const decoded = jwt.decode(validToken) as { sub?: unknown; sid?: unknown; jti?: unknown };
      const expiredToken = jwt.sign(
        { sub: decoded.sub, sid: decoded.sid, jti: decoded.jti, token_type: 'access' },
        config.jwtSecret,
        { algorithm: 'HS256', issuer: config.authIssuer, audience: config.authAudience, expiresIn: '-10s' }
      );

      const res = await request(app)
        .get('/metrics')
        .set('Authorization', `Bearer ${expiredToken}`);

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('Unauthorized: token has expired');
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('1.4 autorise l’accès avec HTTP 200 pour un token valide et retourne le format structuré', async () => {
      const res = await request(app)
        .get('/metrics')
        .set('Authorization', `Bearer ${validToken}`);

      expect(res.status).toBe(200);
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);

      const body = res.body;
      expect(body.status).toBe('ok');
      expect(typeof body.uptimeSeconds).toBe('number');
      expect(body.http).toBeDefined();
      expect(body.http.totalRequests).toBeDefined();
      expect(body.http.status).toBeDefined();
      expect(body.http.methods).toBeDefined();
      expect(body.http.latencyMs).toBeDefined();
      expect(body.cache).toBeDefined();
      expect(body.circuitBreakers).toBeDefined();
      expect(body.circuitBreakers['open-meteo']).toBeDefined();
      expect(body.circuitBreakers.gemini).toBeDefined();
      expect(body.database).toBeDefined();
      expect(body.database.ready).toBe(true);
      expect(new Date(body.timestamp).getTime()).not.toBeNaN();
    });

    it('1.5 ne contient aucune donnée personnelle, secret, URL brute ou clé de cache', async () => {
      // Exécuter quelques requêtes fonctionnelles avant
      await request(app).get('/health');
      await request(app).get('/ready');

      const res = await request(app)
        .get('/metrics')
        .set('Authorization', `Bearer ${validToken}`);

      expect(res.status).toBe(200);
      const json = JSON.stringify(res.body);

      expect(json).not.toContain(config.jwtSecret);
      expect(json).not.toContain('password');
      expect(json).not.toContain('email');
      expect(json).not.toContain('test-operator-id');
      expect(json).not.toContain('forecast:');
      expect(json).not.toContain('tides:');
      expect(json).not.toContain('latitude');
      expect(json).not.toContain('longitude');
      expect(json).not.toContain('/api/v1');
    });

    it('1.6 l’appel à /metrics ne s’incrémente pas lui-même dans les statistiques HTTP', async () => {
      // Aucun appel fonctionnel pour le moment
      expect(metricsService.getMetricsSnapshot().http.totalRequests).toBe(0);

      // Appels successifs à /metrics (avec ou sans auth)
      await request(app).get('/metrics'); // 401
      await request(app).get('/metrics').set('Authorization', `Bearer ${validToken}`); // 200
      await request(app).get('/metrics').set('Authorization', `Bearer ${validToken}`); // 200
      await request(app).get('/metrics?foo=bar').set('Authorization', `Bearer ${validToken}`); // 200

      // Vérifier que /metrics n'a rien incrémenté
      const snap = metricsService.getMetricsSnapshot();
      expect(snap.http.totalRequests).toBe(0);
      expect(snap.http.status['2xx']).toBe(0);
      expect(snap.http.status['4xx']).toBe(0);
    });
  });

  describe('2. Instrumentation HTTP complète et gestionnaires d’erreurs', () => {
    it('2.1 compte exactement une fois une requête réussie (2xx)', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);

      const snap = metricsService.getMetricsSnapshot();
      expect(snap.http.totalRequests).toBe(1);
      expect(snap.http.status['2xx']).toBe(1);
      expect(snap.http.methods.GET).toBe(1);
    });

    it('2.2 comptabilise les erreurs 404', async () => {
      const res = await request(app).get('/api/v1/route-inconnue-pour-test');
      expect(res.status).toBe(404);

      const snap = metricsService.getMetricsSnapshot();
      expect(snap.http.totalRequests).toBe(1);
      expect(snap.http.status['4xx']).toBe(1);
      expect(snap.http.methods.GET).toBe(1);
    });

    it('2.3 comptabilise les erreurs 400 provenant de la validation des requêtes', async () => {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'bad-email', password: '' });

      expect(res.status).toBe(400);

      const snap = metricsService.getMetricsSnapshot();
      expect(snap.http.totalRequests).toBe(1);
      expect(snap.http.status['4xx']).toBe(1);
      expect(snap.http.methods.POST).toBe(1);
    });

    it('2.4 comptabilise les rejets CORS (403) via le gestionnaire d’erreurs', async () => {
      const res = await request(app)
        .get('/health')
        .set('Origin', 'https://unauthorized-evil-site.com');

      expect(res.status).toBe(403);

      const snap = metricsService.getMetricsSnapshot();
      expect(snap.http.totalRequests).toBe(1);
      expect(snap.http.status['4xx']).toBe(1);
    });

    it('2.5 comptabilise les erreurs de payload trop volumineux (413)', async () => {
      const hugeBody = 'B'.repeat(1024 * 1024 + 100);
      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'test@example.com', password: hugeBody });

      expect(res.status).toBe(413);

      const snap = metricsService.getMetricsSnapshot();
      expect(snap.http.totalRequests).toBe(1);
      expect(snap.http.status['4xx']).toBe(1);
    });

    it('2.6 comptabilise les erreurs 500 via le gestionnaire d’erreurs centralisé', async () => {
      const errorApp = express();
      errorApp.use(requestIdMiddleware);
      errorApp.use(metricsMiddleware);
      errorApp.get('/test-500', () => {
        throw new Error('Simulation de crash 500');
      });
      errorApp.use(errorHandler);

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await request(errorApp).get('/test-500');
        expect(res.status).toBe(500);

        const snap = metricsService.getMetricsSnapshot();
        expect(snap.http.totalRequests).toBe(1);
        expect(snap.http.status['5xx']).toBe(1);
      } finally {
        errSpy.mockRestore();
      }
    });

    it('2.7 gère 30 requêtes concurrentes sans perte ni double comptage', async () => {
      const count = 30;
      const promises = Array.from({ length: count }, () => request(app).get('/health'));
      const responses = await Promise.all(promises);

      for (const r of responses) {
        expect(r.status).toBe(200);
      }

      const snap = metricsService.getMetricsSnapshot();
      expect(snap.http.totalRequests).toBe(count);
      expect(snap.http.status['2xx']).toBe(count);
      expect(snap.http.methods.GET).toBe(count);
    });
  });

  describe('3. Requête interrompue / détruite avant la fin', () => {
    it('ne compte pas une requête interrompue prématurément avant l’envoi de la réponse', async () => {
      const testServer = http.createServer(app);
      await new Promise<void>((resolve) => testServer.listen(0, resolve));
      const port = (testServer.address() as net.AddressInfo).port;

      const initialTotal = metricsService.getMetricsSnapshot().http.totalRequests;

      // Ouvrir un socket TCP brut, envoyer un début de requête HTTP puis fermer brutalement
      await new Promise<void>((resolve) => {
        const client = net.createConnection({ port }, () => {
          client.write('GET /api/v1/auth/me HTTP/1.1\r\nHost: localhost\r\n');
          // Détruire immédiatement la connexion TCP sans terminer la requête HTTP
          setTimeout(() => {
            client.destroy();
            setTimeout(resolve, 50);
          }, 10);
        });
      });

      await new Promise<void>((resolve) => testServer.close(() => resolve()));

      // La requête interrompue ne doit pas être enregistrée comme réponse terminée
      const finalTotal = metricsService.getMetricsSnapshot().http.totalRequests;
      expect(finalTotal).toBe(initialTotal);
    });
  });

  describe('4. Métriques de cache marin', () => {
    it('reflète fidèlement les hits, misses et la taille du cache marin', async () => {
      // Le cache est initialement vide
      let snap = metricsService.getMetricsSnapshot();
      expect(snap.cache.hits).toBe(0);
      expect(snap.cache.misses).toBe(0);
      expect(snap.cache.size).toBe(0);

      // Effectuer une requête de prédiction de marées (miss)
      const res1 = await request(app).get('/api/v1/marine/tides?latitude=33.58&longitude=-7.61&date=2026-12-25');
      expect(res1.status).toBe(200);

      snap = metricsService.getMetricsSnapshot();
      expect(snap.cache.misses).toBeGreaterThanOrEqual(1);
      expect(snap.cache.size).toBeGreaterThanOrEqual(1);

      const missesAfterFirst = snap.cache.misses;

      // Deuxième requête identique -> cache HIT
      const res2 = await request(app).get('/api/v1/marine/tides?latitude=33.58&longitude=-7.61&date=2026-12-25');
      expect(res2.status).toBe(200);

      snap = metricsService.getMetricsSnapshot();
      expect(snap.cache.hits).toBeGreaterThanOrEqual(1);
      expect(snap.cache.misses).toBe(missesAfterFirst);
    });
  });

  describe('5. Métriques des Circuit Breakers', () => {
    it('reflète l’état réel et n’effectue aucune transition lors de la lecture', async () => {
      let snap = metricsService.getMetricsSnapshot();
      expect(snap.circuitBreakers['open-meteo'].state).toBe('CLOSED');
      expect(snap.circuitBreakers.gemini.state).toBe('CLOSED');

      // Simuler un breaker en état OPEN
      let clockTime = 1000;
      const customBreaker = new CircuitBreaker('open-meteo', {
        cooldownMs: 10000,
        clock: () => clockTime,
      });
      customBreaker.trip();
      MarineService.setForecastCircuitBreaker(customBreaker);

      snap = metricsService.getMetricsSnapshot();
      expect(snap.circuitBreakers['open-meteo'].state).toBe('OPEN');

      // Avancer le temps au-delà du cooldown
      clockTime += 15000;

      // Lire les métriques ne doit PAS provoquer de transition vers HALF_OPEN
      const snapPassive = metricsService.getMetricsSnapshot();
      expect(snapPassive.circuitBreakers['open-meteo'].state).toBe('OPEN');
      expect((customBreaker as any).state).toBe('OPEN');
    });

    it('la liste des Circuit Breakers exposés est bornée et fixe', async () => {
      const res = await request(app)
        .get('/metrics')
        .set('Authorization', `Bearer ${validToken}`);

      expect(res.status).toBe(200);
      const breakerKeys = Object.keys(res.body.circuitBreakers);
      expect(breakerKeys.sort()).toEqual(['gemini', 'open-meteo', 'worms'].sort());
      expect(res.body.taxonomy).toBeDefined();
      expect(Object.keys(res.body.taxonomy).sort()).toEqual(['cache', 'discovery']);
      expect(Object.keys(res.body.taxonomy.cache).sort()).toEqual([
        'evictions',
        'hits',
        'misses',
        'size',
      ]);
      expect(Object.keys(res.body.taxonomy.discovery).sort()).toEqual([
        'latencyMs',
        'partialFailures',
        'totalSearches',
        'unavailable',
      ]);
    });

    it('rejette l’accès à /metrics avec HTTP 403 pour un utilisateur USER', async () => {
      const userReg = await request(app).post('/api/v1/auth/register').send({
        email: 'metrics-user-role@morocco.ma',
        password: 'StrongUserPass123!',
        name: 'Simple User',
      });
      expect(userReg.status).toBe(201);

      const res = await request(app)
        .get('/metrics')
        .set('Authorization', `Bearer ${userReg.body.token}`);
      expect(res.status).toBe(403);
    });
  });

  describe('6. Métriques SQLite et intégrité', () => {
    it('expose l’état opérationnel de SQLite sans instrumentation invasive', async () => {
      const snap = metricsService.getMetricsSnapshot();
      expect(snap.database.ready).toBe(true);

      // Fermer la connexion SQLite
      closeDatabase();
      expect(checkDatabaseReadiness().isReady).toBe(false);

      const snapDisconnected = metricsService.getMetricsSnapshot();
      expect(snapDisconnected.database.ready).toBe(false);
    });
  });
});
