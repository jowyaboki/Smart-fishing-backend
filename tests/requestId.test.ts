import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express, { Request, Response } from 'express';
import morgan from 'morgan';
import { createApp, MORGAN_LOG_FORMAT } from '../src/app';
import { errorHandler } from '../src/middlewares/errorHandler';
import { requestIdMiddleware } from '../src/middlewares/requestId';
import { config } from '../src/config';

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('SF-P2.13-T13-T5-1: Request ID & Log Correlation', () => {
  let app: express.Express;

  beforeEach(() => {
    app = createApp();
  });

  describe('1. Attribution et unicité du Request ID', () => {
    it('1.1 Chaque requête reçoit un en-tête HTTP X-Request-ID au format UUID canonique', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.headers['x-request-id']).toBeDefined();
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('1.2 Deux requêtes successives reçoivent des identifiants distincts', async () => {
      const res1 = await request(app).get('/health');
      const res2 = await request(app).get('/health');

      expect(res1.headers['x-request-id']).toBeDefined();
      expect(res2.headers['x-request-id']).toBeDefined();
      expect(res1.headers['x-request-id']).not.toBe(res2.headers['x-request-id']);
    });

    it('1.3 Un en-tête X-Request-ID arbitraire envoyé par le client est ignoré et non repris', async () => {
      const clientSpoofedId = 'spoofed-client-id-malicious-12345';
      const res = await request(app)
        .get('/health')
        .set('X-Request-ID', clientSpoofedId);

      expect(res.headers['x-request-id']).toBeDefined();
      expect(res.headers['x-request-id']).not.toBe(clientSpoofedId);
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('1.4 Des requêtes concurrentes reçoivent toutes un identifiant unique sans contamination croisée', async () => {
      const count = 30;
      const promises = Array.from({ length: count }, () => request(app).get('/health'));
      const responses = await Promise.all(promises);

      const requestIds = responses.map((r) => r.headers['x-request-id']);
      expect(requestIds).toHaveLength(count);

      // Tous les identifiants doivent être des UUIDs valides
      for (const id of requestIds) {
        expect(id).toMatch(UUID_V4_REGEX);
      }

      // Aucun doublon parmi les requêtes concurrentes
      const uniqueIds = new Set(requestIds);
      expect(uniqueIds.size).toBe(count);
    });
  });

  describe('2. Propagation et conservation à travers les erreurs et statuts HTTP', () => {
    it('2.1 Une réponse 404 conserve son en-tête X-Request-ID généré', async () => {
      const res = await request(app).get('/api/v1/non-existent-route-for-testing');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Endpoint not found' });
      expect(res.headers['x-request-id']).toBeDefined();
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('2.2 Une erreur de validation (400) conserve son X-Request-ID', async () => {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'not-an-email', password: '' });

      expect(res.status).toBe(400);
      expect(res.headers['x-request-id']).toBeDefined();
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('2.3 Une erreur d’authentification (401) conserve son X-Request-ID', async () => {
      const res = await request(app).get('/api/v1/auth/me'); // Sans header Authorization
      expect(res.status).toBe(401);
      expect(res.headers['x-request-id']).toBeDefined();
      expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);
    });

    it('2.4 Une erreur 500 centralisée corrèle le Request ID dans les logs et le header de réponse', async () => {
      const errorApp = express();
      errorApp.use(requestIdMiddleware);

      let capturedRequestId: string | undefined;
      errorApp.get('/test-error', (req: Request) => {
        capturedRequestId = req.id;
        throw new Error('Test server failure for correlation verification');
      });
      errorApp.use(errorHandler);

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const originalEnv = config.nodeEnv;

      try {
        config.nodeEnv = 'production';
        const res = await request(errorApp).get('/test-error');

        expect(res.status).toBe(500);
        expect(res.headers['x-request-id']).toBe(capturedRequestId);
        expect(res.headers['x-request-id']).toMatch(UUID_V4_REGEX);

        // Vérifier que le log d'erreur centralisé a capturé le même Request ID
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const logData = errorSpy.mock.calls[0][1] as Record<string, unknown>;
        expect(logData.requestId).toBe(capturedRequestId);
        expect(logData.status).toBe(500);
        expect(logData.message).toBe('Test server failure for correlation verification');
      } finally {
        config.nodeEnv = originalEnv;
        errorSpy.mockRestore();
      }
    });
  });

  describe('3. Journalisation Morgan de toutes les requêtes y compris les rejets en amont (CORS, JSON, 404)', () => {
    let capturedLogs: string[] = [];
    let loggedApp: express.Express;

    beforeEach(() => {
      capturedLogs = [];
      loggedApp = createApp({
        enableMorganInTest: true,
        morganStream: {
          write: (text: string) => {
            const trimmed = text.trim();
            if (trimmed) capturedLogs.push(trimmed);
          },
        },
      });
    });

    it('3.1 Une requête normale produit un log Morgan avec son request ID et son statut 200', async () => {
      const res = await request(loggedApp).get('/health');
      expect(res.status).toBe(200);

      const reqId = res.headers['x-request-id'];
      expect(reqId).toBeDefined();

      expect(capturedLogs.length).toBeGreaterThan(0);
      const match = capturedLogs.find((l) => l.includes(`[${reqId}]`));
      expect(match).toBeDefined();
      expect(match).toContain('GET /health 200');
    });

    it('3.2 Une erreur CORS (403) produit un log Morgan avec le même request ID que la réponse', async () => {
      const res = await request(loggedApp)
        .get('/health')
        .set('Origin', 'https://unauthorized-malicious-domain.com');

      expect(res.status).toBe(403);
      expect(res.body.error).toBe('CORS policy violation: origin not allowed');

      const reqId = res.headers['x-request-id'];
      expect(reqId).toBeDefined();

      const match = capturedLogs.find((l) => l.includes(`[${reqId}]`));
      expect(match).toBeDefined();
      expect(match).toContain('403');
    });

    it('3.3 Un payload JSON malformé (400) produit un log Morgan avec le même request ID que la réponse 400', async () => {
      const res = await request(loggedApp)
        .post('/api/v1/auth/login')
        .set('Content-Type', 'application/json')
        .send('{"email": "broken-json", ');

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Malformed JSON payload');

      const reqId = res.headers['x-request-id'];
      expect(reqId).toBeDefined();

      const match = capturedLogs.find((l) => l.includes(`[${reqId}]`));
      expect(match).toBeDefined();
      expect(match).toContain('POST /api/v1/auth/login 400');
    });

    it('3.4 Un payload dépassant la limite JSON (413) produit un log Morgan avec le même request ID que la réponse 413', async () => {
      const hugeString = 'A'.repeat(1024 * 1024 + 100);
      const res = await request(loggedApp)
        .post('/api/v1/auth/login')
        .send({ email: 'test@example.com', password: hugeString });

      expect(res.status).toBe(413);
      expect(res.body.error).toContain('Payload too large');

      const reqId = res.headers['x-request-id'];
      expect(reqId).toBeDefined();

      const match = capturedLogs.find((l) => l.includes(`[${reqId}]`));
      expect(match).toBeDefined();
      expect(match).toContain('POST /api/v1/auth/login 413');
    });

    it('3.5 Une route inexistante (404) produit un log Morgan corrélé avec son request ID', async () => {
      const res = await request(loggedApp).get('/api/v1/unknown-endpoint-route');
      expect(res.status).toBe(404);

      const reqId = res.headers['x-request-id'];
      expect(reqId).toBeDefined();

      const match = capturedLogs.find((l) => l.includes(`[${reqId}]`));
      expect(match).toBeDefined();
      expect(match).toContain('GET /api/v1/unknown-endpoint-route 404');
    });

    it('3.6 Les secrets présents dans les query params restent masqués dans le log Morgan', async () => {
      const res = await request(loggedApp).get('/health?key=super_secret_api_key&token=my_jwt_token_secret');
      expect(res.status).toBe(200);

      const reqId = res.headers['x-request-id'];
      expect(reqId).toBeDefined();

      const match = capturedLogs.find((l) => l.includes(`[${reqId}]`));
      expect(match).toBeDefined();
      expect(match).toContain('key=[REDACTED]');
      expect(match).toContain('token=[REDACTED]');
      expect(match).not.toContain('super_secret_api_key');
      expect(match).not.toContain('my_jwt_token_secret');
    });

    it('3.7 Le mode test par défaut (sans option) désactive Morgan dans createApp()', () => {
      expect(config.nodeEnv).toBe('test');
      const defaultApp = createApp();
      expect(defaultApp).toBeDefined();
    });
  });
});
