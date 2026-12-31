import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import express from 'express';
import { createApp } from '../src/app';
import { closeDatabase, setDatabaseForTesting } from '../src/data/database';
import { TaxonomyRepository } from '../src/data/taxonomyRepository';
import { TaxonomyDiscoveryService } from '../src/services/encyclopedia/taxonomyDiscoveryService';
import type {
  ProviderLookupResult,
  ProviderTaxonObservation,
  TaxonomyProvider,
} from '../src/services/encyclopedia/providers/taxonomyProviderTypes';
import { createEncyclopediaAdminRouter } from '../src/routes/encyclopediaAdminRoutes';
import { createEncyclopediaAdminReadRateLimiter } from '../src/middlewares/rateLimiter';
import { metricsService } from '../src/services/observability/metricsService';

async function registerAndLogin(
  app: express.Express,
  db: DatabaseType,
  email: string,
  role: 'USER' | 'ADMIN'
): Promise<{ userId: string; token: string }> {
  const password = 'StrongSecurityPass!123';
  const reg = await request(app).post('/api/v1/auth/register').send({
    email,
    password,
    name: role === 'ADMIN' ? 'Security Admin' : 'Security User',
  });
  expect(reg.status).toBe(201);
  const userId = reg.body.user.id as string;
  if (role === 'ADMIN') {
    db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(userId);
  }
  const login = await request(app).post('/api/v1/auth/login').send({ email, password });
  expect(login.status).toBe(200);
  return { userId, token: login.body.token as string };
}

function makeFakeObservation(
  sourceId: 'worms' | 'fao-asfis',
  scientificName: string,
  externalId: string
): ProviderTaxonObservation {
  return {
    sourceId,
    externalId,
    externalLsidOrUri:
      sourceId === 'worms' ? `urn:lsid:marinespecies.org:taxname:${externalId}` : null,
    validExternalId: sourceId === 'worms' ? externalId : null,
    externalStatusRaw: sourceId === 'worms' ? 'accepted' : null,
    taxonomicStatus: sourceId === 'worms' ? 'ACCEPTED' : 'UNKNOWN',
    unacceptReason: null,
    scientificName,
    scientificAuthority: '(Linnaeus, 1758)',
    acceptedScientificName: sourceId === 'worms' ? scientificName : null,
    acceptedAuthority: sourceId === 'worms' ? '(Linnaeus, 1758)' : null,
    taxonomicRank: 'Species',
    classification: {
      kingdom: 'Animalia',
      phylum: 'Chordata',
      class: 'Teleostei',
      order: 'Perciformes',
      family: 'Sciaenidae',
      genus: scientificName.split(' ')[0] ?? null,
    },
    environmentFlags:
      sourceId === 'worms'
        ? { isMarine: true, isBrackish: true, isFreshwater: false, isTerrestrial: false, isExtinct: false }
        : null,
    vernaculars: [
      {
        rawName: 'Ombrine côtière test',
        languageTag: 'fr',
        languageCodeRaw: 'fra',
        script: 'LATN',
        regionScope: null,
        isPreferred: true,
      },
      {
        rawName: 'Ombrena',
        languageTag: 'ary-Latn',
        languageCodeRaw: 'ary',
        script: 'LATN',
        regionScope: 'MA',
        isPreferred: false,
      },
    ],
    attributionText: `${sourceId} test attribution`,
    referenceUrl: 'https://www.marinespecies.org/',
    sourceModifiedAt: null,
    snapshotVersion: sourceId === 'fao-asfis' ? '2025.1' : null,
    fetchedAtUtc: '2026-12-31T00:00:00.000Z',
    expiresAtUtc: '2027-01-01T00:00:00.000Z',
    isStale: false,
    fromCache: 'NONE',
    payloadSha256: sourceId === 'worms' ? 'c'.repeat(64) : 'd'.repeat(64),
    certainty: {
      authority: 'VERIFIED',
      taxonomicStatus: sourceId === 'worms' ? 'VERIFIED' : 'UNDOCUMENTED',
      classification: 'VERIFIED',
      environmentFlags: sourceId === 'worms' ? 'VERIFIED' : 'UNDOCUMENTED',
      vernaculars: 'VERIFIED',
    },
    normalizedPayload: { sourceId, scientificName, externalId },
  };
}

function makeFakeProvider(
  sourceId: 'worms' | 'fao-asfis',
  observations: ProviderTaxonObservation[]
): TaxonomyProvider {
  const result: ProviderLookupResult = {
    sourceId,
    status: 'OK',
    observations,
    fromCache: false,
    isStale: false,
    durationMs: 12,
    errorCode: null,
    errorMessage: null,
  };
  return {
    sourceId,
    isEnabled: true,
    lookup: vi.fn().mockResolvedValue(result),
  };
}

describe('ENC-04 Encyclopedia Security & Offline E2E Suite', () => {
  let db: DatabaseType;
  let app: express.Express;
  let repo: TaxonomyRepository;
  let adminToken: string;
  let userToken: string;
  const originalFetch = globalThis.fetch;
  let fetchGuard: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    setDatabaseForTesting(db);
    metricsService.reset();

    fetchGuard = vi.fn().mockRejectedValue(new Error('Real network call forbidden in E2E test'));
    globalThis.fetch = fetchGuard as unknown as typeof globalThis.fetch;

    repo = new TaxonomyRepository(db);
    const wormsObs = makeFakeObservation('worms', 'Umbrina cirrosa', '127010');
    const faoObs = makeFakeObservation('fao-asfis', 'Umbrina cirrosa', 'COB');
    const discoveryService = new TaxonomyDiscoveryService({
      repository: repo,
      providers: {
        worms: makeFakeProvider('worms', [wormsObs]),
        'fao-asfis': makeFakeProvider('fao-asfis', [faoObs]),
      },
    });

    app = createApp({ taxonomyDiscoveryService: discoveryService });
    metricsService.setWormsMetricsReader({
      getCircuitMetrics: () => ({
        state: 'CLOSED',
        totalCalls: 2,
        totalSuccesses: 2,
        totalFailures: 0,
        totalRejections: 0,
        consecutiveFailures: 0,
      }),
      getCacheMetrics: () => ({ hits: 3, misses: 1, evictions: 0, size: 1 }),
    });
    adminToken = (await registerAndLogin(app, db, 'e2e-admin@example.com', 'ADMIN')).token;
    userToken = (await registerAndLogin(app, db, 'e2e-user@example.com', 'USER')).token;
  });

  afterEach(() => {
    expect(fetchGuard).not.toHaveBeenCalled();
    globalThis.fetch = originalFetch;
    closeDatabase();
    metricsService.reset();
    vi.restoreAllMocks();
  });

  it('parcourt le cycle E2E complet hors ligne jusqu’à /metrics sans fuite de données', async () => {
    const querySecret = 'Umbrina cirrosa';

    // 1. Discovery with persistCandidates=false -> ZERO SQLite candidate writes
    const dryRun = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        query: querySecret,
        queryType: 'scientific',
        sources: ['worms', 'fao-asfis'],
        persistCandidates: false,
      });
    expect(dryRun.status).toBe(200);
    expect(repo.listCandidates().total).toBe(0);

    // 2. Discovery with persistCandidates=true -> PENDING_REVIEW
    const persistRes = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        query: querySecret,
        queryType: 'scientific',
        sources: ['worms', 'fao-asfis'],
        persistCandidates: true,
      });
    expect(persistRes.status).toBe(200);

    // 3. Queue listing + detail read
    const listRes = await request(app)
      .get('/api/v1/encyclopedia/admin/candidates?status=PENDING_REVIEW&q=Umbrina')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.total).toBe(1);
    const candidateId = listRes.body.candidates[0].id as string;

    const detailRes = await request(app)
      .get(`/api/v1/encyclopedia/admin/candidates/${candidateId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.candidate.id).toBe(candidateId);
    expect(detailRes.body.version).toBe(1);
    expect(detailRes.body.sourceRecords.length).toBeGreaterThanOrEqual(1);
    expect(detailRes.body.reviewEvents.length).toBe(1);

    // 4. Approve -> STILL invisible in public encyclopedia
    const approveRes = await request(app)
      .post(`/api/v1/encyclopedia/admin/candidates/${candidateId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ expectedVersion: 1, note: 'Validation complète E2E.' });
    expect(approveRes.status).toBe(200);

    const beforePublishPublic = await request(app).get('/api/v1/encyclopedia/species/umbrina-cirrosa');
    expect(beforePublishPublic.status).toBe(404);

    // 5. Publish -> NOW visible in public /species, /species/:id, /search
    const publishRes = await request(app)
      .post(`/api/v1/encyclopedia/admin/candidates/${candidateId}/publish`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', 'e2e-publish-umbrina')
      .send({
        expectedVersion: 2,
        speciesId: 'umbrina-cirrosa',
        fishingProfile: {
          commonName: 'Ombrine côtière',
          moroccanName: 'Ombrena',
          category: 'beach',
          preferredBait: ['Ver marin', 'Crevette'],
          optimalTide: 'Rising',
          optimalWaterTempMin: 15,
          optimalWaterTempMax: 23,
          optimalWindMaxKmh: 22,
          description: 'Espèce de surfcasting recherchée sur les plages sableuses atlantiques.',
        },
        editorialConfirmation: true,
      });
    expect(publishRes.status).toBe(201);

    expect((await request(app).get('/api/v1/encyclopedia/species/umbrina-cirrosa')).status).toBe(200);
    const searchAfter = await request(app).get('/api/v1/encyclopedia/search?q=Umbrina');
    expect(searchAfter.status).toBe(200);
    expect(
      searchAfter.body.results.some(
        (r: { species: { id: string } }) => r.species.id === 'umbrina-cirrosa'
      )
    ).toBe(true);

    // 6. Withdraw (curation-only) -> public species stays accessible
    const withdrawRes = await request(app)
      .post(`/api/v1/encyclopedia/admin/candidates/${candidateId}/withdraw`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        expectedVersion: 3,
        reasonCode: 'EDITORIAL_CORRECTION',
        note: 'Révision éditoriale sans impact catalogue.',
      });
    expect(withdrawRes.status).toBe(200);
    expect((await request(app).get('/api/v1/encyclopedia/species/umbrina-cirrosa')).status).toBe(200);

    // 7. Reopen -> PENDING_REVIEW
    const reopenRes = await request(app)
      .post(`/api/v1/encyclopedia/admin/candidates/${candidateId}/reopen`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ expectedVersion: 4, note: 'Réouverture post-retrait E2E.' });
    expect(reopenRes.status).toBe(200);
    expect(reopenRes.body.candidate.status).toBe('PENDING_REVIEW');

    // 8. Check /metrics reflects passive WoRMS + discovery counters with zero leaks
    const metricsRes = await request(app)
      .get('/metrics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.body.circuitBreakers.worms.state).toBe('CLOSED');
    expect(metricsRes.body.taxonomy.cache.hits).toBe(3);
    expect(metricsRes.body.taxonomy.discovery.totalSearches).toBe(2);

    const metricsJson = JSON.stringify(metricsRes.body);
    expect(metricsJson).not.toContain(querySecret);
    expect(metricsJson).not.toContain('e2e-admin@example.com');
    expect(metricsJson).not.toContain('e2e-publish-umbrina');
    expect(metricsJson).not.toContain('worms:');
  });

  it('applique 401/403 sur toutes les routes ADMIN, rejette FishBase et l’usurpation d’acteur', async () => {
    const sampleId = 'tc-00000000-0000-4000-8000-000000000001';
    const routes: Array<{ method: 'get' | 'post'; path: string }> = [
      { method: 'get', path: '/api/v1/encyclopedia/admin/candidates' },
      { method: 'get', path: `/api/v1/encyclopedia/admin/candidates/${sampleId}` },
      { method: 'post', path: `/api/v1/encyclopedia/admin/candidates/${sampleId}/approve` },
      { method: 'post', path: `/api/v1/encyclopedia/admin/candidates/${sampleId}/reject` },
      { method: 'post', path: `/api/v1/encyclopedia/admin/candidates/${sampleId}/duplicate` },
      { method: 'post', path: `/api/v1/encyclopedia/admin/candidates/${sampleId}/publish` },
      { method: 'post', path: `/api/v1/encyclopedia/admin/candidates/${sampleId}/withdraw` },
      { method: 'post', path: `/api/v1/encyclopedia/admin/candidates/${sampleId}/reopen` },
      { method: 'post', path: '/api/v1/encyclopedia/admin/discovery/search' },
    ];

    for (const r of routes) {
      const unauth = await request(app)[r.method](r.path);
      expect(unauth.status).toBe(401);

      const forbidden = await request(app)[r.method](r.path).set('Authorization', `Bearer ${userToken}`);
      expect(forbidden.status).toBe(403);
    }

    // Actor spoofing rejected by Zod .strict()
    const spoofRes = await request(app)
      .post(`/api/v1/encyclopedia/admin/candidates/${sampleId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ expectedVersion: 1, actorUserId: 'spoofed-id' });
    expect(spoofRes.status).toBe(400);

    // Invalid Idempotency-Key rejected with 400
    const badKeyRes = await request(app)
      .post(`/api/v1/encyclopedia/admin/candidates/${sampleId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', 'x'.repeat(129))
      .send({ expectedVersion: 1 });
    expect(badKeyRes.status).toBe(400);

    // XSS / SQLi strings rejected cleanly (markup) or parameterized (SQLi)
    const xssRes = await request(app)
      .get('/api/v1/encyclopedia/admin/candidates?q=<script>alert(1)</script>')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(xssRes.status).toBe(400);

    const sqliRes = await request(app)
      .get("/api/v1/encyclopedia/admin/candidates?q='; DROP TABLE fish_species; --")
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sqliRes.status).toBe(200);
    expect((await request(app).get('/api/v1/encyclopedia/species')).body.count).toBeGreaterThan(0);

    // FishBase rejected & remains disabled
    const fishbaseRes = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'Sparus aurata', queryType: 'scientific', sources: ['fishbase'] });
    expect(fishbaseRes.status).toBe(400);

    const fishbaseSource = repo.getSourceById('fishbase');
    expect(fishbaseSource?.isEnabled).toBe(false);
    expect(fishbaseSource?.commercialUseAllowed).toBe(false);
  });

  it('applique le rate limiting par utilisateur ADMIN (Admin A bloqué n’affecte pas Admin B)', async () => {
    const limitedApp = express();
    limitedApp.use(express.json());
    limitedApp.use(
      '/api/v1/encyclopedia/admin',
      createEncyclopediaAdminRouter({
        readRateLimiter: createEncyclopediaAdminReadRateLimiter({ windowMs: 60_000, max: 2 }),
      })
    );

    const admin2 = await registerAndLogin(app, db, 'e2e-admin-2@example.com', 'ADMIN');

    const a1 = await request(limitedApp)
      .get('/api/v1/encyclopedia/admin/candidates')
      .set('Authorization', `Bearer ${adminToken}`);
    const a2 = await request(limitedApp)
      .get('/api/v1/encyclopedia/admin/candidates')
      .set('Authorization', `Bearer ${adminToken}`);
    const a3 = await request(limitedApp)
      .get('/api/v1/encyclopedia/admin/candidates')
      .set('Authorization', `Bearer ${adminToken}`);
    const b1 = await request(limitedApp)
      .get('/api/v1/encyclopedia/admin/candidates')
      .set('Authorization', `Bearer ${admin2.token}`);

    expect(a1.status).toBe(200);
    expect(a2.status).toBe(200);
    expect(a3.status).toBe(429);
    expect(b1.status).toBe(200);
  });
});
