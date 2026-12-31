import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import {
  MetricsService,
  ALLOWED_HTTP_METHODS,
} from '../src/services/observability/metricsService';
import { MarineService } from '../src/services/marineService';
import { CircuitBreaker } from '../src/services/marine/resilience/circuitBreaker';
import { setDatabaseForTesting, closeDatabase } from '../src/data/database';

describe('MetricsService Unit Tests (SF-P2.13-T13-T5-3)', () => {
  let service: MetricsService;

  beforeEach(() => {
    const testDb = new Database(':memory:');
    setDatabaseForTesting(testDb);
    service = new MetricsService();
    MarineService.clearCache();
    MarineService.resetCircuitBreakers();
  });

  afterEach(() => {
    closeDatabase();
    MarineService.clearCache();
    MarineService.resetCircuitBreakers();
  });

  describe('1. Compteurs HTTP et classes de statut', () => {
    it('incrémente le total des requêtes et catégorise correctement chaque classe de statut', () => {
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 5 });
      service.recordCompletedRequest({ method: 'POST', statusCode: 201, durationMs: 15 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 301, durationMs: 25 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 400, durationMs: 8 });
      service.recordCompletedRequest({ method: 'DELETE', statusCode: 404, durationMs: 12 });
      service.recordCompletedRequest({ method: 'POST', statusCode: 500, durationMs: 120 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 503, durationMs: 600 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 101, durationMs: 2 }); // Other (1xx)

      const snap = service.getMetricsSnapshot();

      expect(snap.http.totalRequests).toBe(8);
      expect(snap.http.status['2xx']).toBe(2);
      expect(snap.http.status['3xx']).toBe(1);
      expect(snap.http.status['4xx']).toBe(2);
      expect(snap.http.status['5xx']).toBe(2);
      expect(snap.http.status.other).toBe(1);
    });

    it('gère les codes de statut inhabituels ou non entiers dans "other"', () => {
      service.recordCompletedRequest({ method: 'GET', statusCode: 600, durationMs: 5 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 99, durationMs: 5 });
      service.recordCompletedRequest({ method: 'GET', statusCode: NaN as any, durationMs: 5 });

      const snap = service.getMetricsSnapshot();
      expect(snap.http.status.other).toBe(3);
    });
  });

  describe('2. Normalisation stricte des méthodes HTTP et cardinalité bornée', () => {
    it('normalise les méthodes autorisées et classe toute méthode inconnue dans OTHER', () => {
      for (const m of ALLOWED_HTTP_METHODS) {
        service.recordCompletedRequest({ method: m, statusCode: 200, durationMs: 5 });
      }

      // Méthodes arbitraires / inconnues / injections
      service.recordCompletedRequest({ method: 'PURGE', statusCode: 200, durationMs: 5 });
      service.recordCompletedRequest({ method: 'PROPFIND', statusCode: 200, durationMs: 5 });
      service.recordCompletedRequest({ method: 'CUSTOM_UNKNOWN_METHOD', statusCode: 200, durationMs: 5 });
      service.recordCompletedRequest({ method: undefined as any, statusCode: 200, durationMs: 5 });
      service.recordCompletedRequest({ method: '' as any, statusCode: 200, durationMs: 5 });

      const snap = service.getMetricsSnapshot();

      for (const m of ALLOWED_HTTP_METHODS) {
        expect(snap.http.methods[m]).toBe(1);
      }
      expect(snap.http.methods.OTHER).toBe(5);

      // Vérifier que snap.http.methods ne contient aucune clé dynamique
      const methodKeys = Object.keys(snap.http.methods);
      expect(methodKeys.sort()).toEqual([...ALLOWED_HTTP_METHODS, 'OTHER'].sort());
    });
  });

  describe('3. Buckets de latence aux frontières exactes', () => {
    it('classe rigoureusement chaque latence aux frontières exactes [0, 10, 50, 100, 500, 1000]', () => {
      // lt10: < 10 ms
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 0 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 9.999 });

      // lt50: 10 <= ms < 50
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 10.0 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 49.999 });

      // lt100: 50 <= ms < 100
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 50.0 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 99.999 });

      // lt500: 100 <= ms < 500
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 100.0 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 499.999 });

      // lt1000: 500 <= ms < 1000
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 500.0 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 999.999 });

      // gte1000: >= 1000
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 1000.0 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 3500.0 });

      const snap = service.getMetricsSnapshot();

      expect(snap.http.latencyMs.lt10).toBe(2);
      expect(snap.http.latencyMs.lt50).toBe(2);
      expect(snap.http.latencyMs.lt100).toBe(2);
      expect(snap.http.latencyMs.lt500).toBe(2);
      expect(snap.http.latencyMs.lt1000).toBe(2);
      expect(snap.http.latencyMs.gte1000).toBe(2);
    });

    it('gère les latences négatives ou non finies en toute sécurité dans lt10', () => {
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: -5 });
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: NaN });

      const snap = service.getMetricsSnapshot();
      expect(snap.http.latencyMs.lt10).toBe(2);
    });
  });

  describe('4. Sécurité des nombres et dépassement de capacité', () => {
    it('ne dépasse pas Number.MAX_SAFE_INTEGER et évite les valeurs incohérentes', () => {
      const edgeService = new MetricsService();
      // Simuler un compteur proche de la limite
      (edgeService as any).totalRequests = Number.MAX_SAFE_INTEGER;
      (edgeService as any).statusCounts['2xx'] = Number.MAX_SAFE_INTEGER;

      edgeService.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 5 });

      const snap = edgeService.getMetricsSnapshot();
      expect(snap.http.totalRequests).toBe(Number.MAX_SAFE_INTEGER);
      expect(snap.http.status['2xx']).toBe(Number.MAX_SAFE_INTEGER);
      expect(Number.isSafeInteger(snap.http.totalRequests)).toBe(true);
    });
  });

  describe('5. Absence de Request IDs, adresses IP ou clés utilisateur dans les métriques', () => {
    it('ne stocke aucun identifiant individuel ou donnée personnelle dans sa mémoire interne', () => {
      for (let i = 0; i < 20; i++) {
        service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: i * 10 });
      }

      const snap = service.getMetricsSnapshot();
      const serialized = JSON.stringify(snap);

      expect(serialized).not.toContain('requestId');
      expect(serialized).not.toContain('X-Request-ID');
      expect(serialized).not.toContain('127.0.0.1');
      expect(serialized).not.toContain('user');
      expect(serialized).not.toContain('email');
      expect(serialized).not.toContain('password');
      expect(serialized).not.toContain('secret');
      expect(serialized).not.toContain('token');
      expect(serialized).not.toContain('latitude');
      expect(serialized).not.toContain('longitude');

      // Nombre de clés dans l'objet http reste constant
      expect(Object.keys(snap.http)).toEqual(['totalRequests', 'status', 'methods', 'latencyMs']);
    });
  });

  describe('6. Idempotence et absence d’effet de bord lors de la lecture des métriques', () => {
    it('la consultation répétée ne modifie aucun compteur ni l’état des Circuit Breakers', () => {
      let now = 1000;
      const customBreaker = new CircuitBreaker('open-meteo', {
        cooldownMs: 5000,
        clock: () => now,
      });
      customBreaker.trip();
      expect((customBreaker as any).state).toBe('OPEN');
      MarineService.setForecastCircuitBreaker(customBreaker);

      // Avancer le temps au-delà du cooldown (cooldown expiré)
      now += 6000;

      // La lecture des métriques via service ne doit PAS déclencher de transition vers HALF_OPEN
      const snap1 = service.getMetricsSnapshot();
      expect(snap1.circuitBreakers['open-meteo'].state).toBe('OPEN');
      expect((customBreaker as any).state).toBe('OPEN');

      const snap2 = service.getMetricsSnapshot();
      expect(snap2.circuitBreakers['open-meteo'].state).toBe('OPEN');
      expect((customBreaker as any).state).toBe('OPEN');

      // Comparer les deux snapshots : identiques (hormis timestamp ISO)
      expect(snap1.http).toEqual(snap2.http);
      expect(snap1.cache).toEqual(snap2.cache);
      expect(snap1.circuitBreakers).toEqual(snap2.circuitBreakers);
    });

    it('la remise à zéro (reset) réinitialise tous les compteurs HTTP', () => {
      service.recordCompletedRequest({ method: 'GET', statusCode: 200, durationMs: 15 });
      expect(service.getMetricsSnapshot().http.totalRequests).toBe(1);

      service.reset();
      const snap = service.getMetricsSnapshot();
      expect(snap.http.totalRequests).toBe(0);
      expect(snap.http.status['2xx']).toBe(0);
      expect(snap.http.methods.GET).toBe(0);
      expect(snap.http.latencyMs.lt50).toBe(0);
    });
  });

  describe('7. Métriques taxonomiques passives et bornées (ENC-04)', () => {
    it('expose circuitBreakers.worms et taxonomy.cache de manière passive sans clé ni requête', () => {
      let circuitCalls = 0;
      let cacheCalls = 0;
      service.setWormsMetricsReader({
        getCircuitMetrics: () => {
          circuitCalls += 1;
          return {
            state: 'OPEN',
            totalCalls: 10,
            totalSuccesses: 7,
            totalFailures: 3,
            totalRejections: 2,
            consecutiveFailures: 3,
          };
        },
        getCacheMetrics: () => {
          cacheCalls += 1;
          return {
            hits: 7,
            misses: 4,
            evictions: 1,
            size: 5,
          };
        },
      });

      const snap1 = service.getMetricsSnapshot();
      const snap2 = service.getMetricsSnapshot();

      expect(circuitCalls).toBe(2);
      expect(cacheCalls).toBe(2);
      expect(snap1.circuitBreakers.worms).toEqual({
        state: 'OPEN',
        totalCalls: 10,
        totalSuccesses: 7,
        totalFailures: 3,
        totalRejections: 2,
        consecutiveFailures: 3,
      });
      expect(snap1.taxonomy.cache).toEqual({
        hits: 7,
        misses: 4,
        evictions: 1,
        size: 5,
      });
      expect(snap1.taxonomy).toEqual(snap2.taxonomy);
      expect(Object.keys(snap1.circuitBreakers).sort()).toEqual(['gemini', 'open-meteo', 'worms']);
    });

    it('enregistre les compteurs et buckets de latence discovery et les réinitialise au reset', () => {
      service.recordTaxonomyDiscovery({ durationMs: 5 });
      service.recordTaxonomyDiscovery({ durationMs: 75, partialFailure: true });
      service.recordTaxonomyDiscovery({ durationMs: 1200, unavailable: true });

      const snap = service.getMetricsSnapshot();
      expect(snap.taxonomy.discovery.totalSearches).toBe(3);
      expect(snap.taxonomy.discovery.partialFailures).toBe(1);
      expect(snap.taxonomy.discovery.unavailable).toBe(1);
      expect(snap.taxonomy.discovery.latencyMs.lt10).toBe(1);
      expect(snap.taxonomy.discovery.latencyMs.lt100).toBe(1);
      expect(snap.taxonomy.discovery.latencyMs.gte1000).toBe(1);

      const serialized = JSON.stringify(snap.taxonomy);
      expect(serialized).not.toContain('query');
      expect(serialized).not.toContain('token');

      service.reset();
      const afterReset = service.getMetricsSnapshot();
      expect(afterReset.taxonomy.discovery.totalSearches).toBe(0);
      expect(afterReset.taxonomy.discovery.partialFailures).toBe(0);
      expect(afterReset.taxonomy.discovery.unavailable).toBe(0);
      expect(afterReset.taxonomy.discovery.latencyMs.lt10).toBe(0);
    });
  });
});
