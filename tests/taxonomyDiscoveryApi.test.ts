import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { closeDatabase, getDatabase } from '../src/data/database';
import { TaxonomyRepository } from '../src/data/taxonomyRepository';
import { TaxonomyDiscoveryService } from '../src/services/encyclopedia/taxonomyDiscoveryService';
import type {
  ProviderLookupResult,
  ProviderTaxonObservation,
  TaxonomyProvider,
} from '../src/services/encyclopedia/providers/taxonomyProviderTypes';
import { createEncyclopediaAdminRouter } from '../src/routes/encyclopediaAdminRoutes';
import { createEncyclopediaAdminDiscoveryRateLimiter } from '../src/middlewares/rateLimiter';
import { WormsProvider } from '../src/services/encyclopedia/providers/wormsProvider';
import { EventEmitter } from 'events';
import type { IncomingMessage } from 'http';
import type https from 'https';
import express from 'express';

async function registerAndPromote(
  app: ReturnType<typeof createApp>,
  email: string,
  role: 'USER' | 'ADMIN'
): Promise<string> {
  await request(app).post('/api/v1/auth/register').send({
    email,
    password: 'StrongTestPassword!123',
    name: role === 'ADMIN' ? 'Admin Tester' : 'User Tester',
  });
  if (role === 'ADMIN') {
    getDatabase().prepare("UPDATE users SET role = 'ADMIN' WHERE email = ?").run(email);
  }
  const login = await request(app).post('/api/v1/auth/login').send({
    email,
    password: 'StrongTestPassword!123',
  });
  expect(login.status).toBe(200);
  return login.body.token as string;
}

function makeFakeObservation(
  sourceId: 'worms' | 'fao-asfis',
  overrides: Partial<ProviderTaxonObservation> = {}
): ProviderTaxonObservation {
  return {
    sourceId,
    externalId: sourceId === 'worms' ? '126975' : 'BSS',
    externalLsidOrUri:
      sourceId === 'worms' ? 'urn:lsid:marinespecies.org:taxname:126975' : null,
    validExternalId: sourceId === 'worms' ? '126975' : null,
    externalStatusRaw: sourceId === 'worms' ? 'accepted' : null,
    taxonomicStatus: sourceId === 'worms' ? 'ACCEPTED' : 'UNKNOWN',
    unacceptReason: null,
    scientificName: 'Dicentrarchus labrax',
    scientificAuthority: '(Linnaeus, 1758)',
    acceptedScientificName: sourceId === 'worms' ? 'Dicentrarchus labrax' : null,
    acceptedAuthority: sourceId === 'worms' ? '(Linnaeus, 1758)' : null,
    taxonomicRank: 'Species',
    classification: {
      kingdom: sourceId === 'worms' ? 'Animalia' : null,
      phylum: sourceId === 'worms' ? 'Chordata' : null,
      class: sourceId === 'worms' ? 'Teleostei' : null,
      order: 'Moroniformes',
      family: 'Moronidae',
      genus: 'Dicentrarchus',
    },
    environmentFlags:
      sourceId === 'worms'
        ? {
            isMarine: true,
            isBrackish: true,
            isFreshwater: false,
            isTerrestrial: false,
            isExtinct: false,
          }
        : null,
    vernaculars: [
      {
        rawName: 'Bar commun',
        languageTag: 'fr',
        languageCodeRaw: 'fra',
        script: 'LATN',
        regionScope: null,
        isPreferred: false,
      },
      {
        rawName: 'قاروص',
        languageTag: 'ar',
        languageCodeRaw: 'ara',
        script: 'ARAB',
        regionScope: null,
        isPreferred: false,
      },
    ],
    attributionText: `${sourceId} attribution`,
    referenceUrl: 'https://www.marinespecies.org/aphia.php?p=taxdetails&id=126975',
    sourceModifiedAt: null,
    snapshotVersion: sourceId === 'fao-asfis' ? '2025.1' : null,
    fetchedAtUtc: '2026-01-01T00:00:00.000Z',
    expiresAtUtc: '2026-01-02T00:00:00.000Z',
    isStale: false,
    fromCache: 'NONE',
    payloadSha256: sourceId === 'worms' ? 'a'.repeat(64) : 'b'.repeat(64),
    certainty: {
      authority: 'VERIFIED',
      taxonomicStatus: sourceId === 'worms' ? 'VERIFIED' : 'UNDOCUMENTED',
      classification: 'VERIFIED',
      environmentFlags: sourceId === 'worms' ? 'VERIFIED' : 'UNDOCUMENTED',
      vernaculars: 'VERIFIED',
    },
    normalizedPayload: {
      sourceId,
      scientificName: 'Dicentrarchus labrax',
    },
    ...overrides,
  };
}

function makeFakeProvider(
  sourceId: 'worms' | 'fao-asfis',
  result: Partial<ProviderLookupResult>
): TaxonomyProvider {
  return {
    sourceId,
    lookup: vi.fn(async () => ({
      sourceId,
      status: 'OK' as const,
      observations: [],
      fromCache: false,
      isStale: false,
      durationMs: 1,
      ...result,
    })),
  };
}

describe('POST /api/v1/encyclopedia/admin/discovery/search (offline)', () => {
  beforeEach(() => {
    closeDatabase();
    getDatabase(':memory:');
  });

  afterEach(() => {
    closeDatabase();
    vi.restoreAllMocks();
  });

  it('enforces 401 for unauthenticated requests and 403 for USER role', async () => {
    const app = createApp({
      taxonomyDiscoveryService: new TaxonomyDiscoveryService({
        providers: {
          worms: makeFakeProvider('worms', { observations: [makeFakeObservation('worms')] }),
          'fao-asfis': makeFakeProvider('fao-asfis', { observations: [] }),
        },
      }),
    });

    const noAuth = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .send({ query: 'Dicentrarchus labrax', queryType: 'scientific' });
    expect(noAuth.status).toBe(401);

    const userToken = await registerAndPromote(app, 'angler@example.com', 'USER');
    const forbidden = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ query: 'Dicentrarchus labrax', queryType: 'scientific' });
    expect(forbidden.status).toBe(403);
  });

  it('rejects fishbase, arbitrary URLs, extra fields, and missing externalSource with 400', async () => {
    const app = createApp({
      taxonomyDiscoveryService: new TaxonomyDiscoveryService({
        providers: {
          worms: makeFakeProvider('worms', { observations: [] }),
          'fao-asfis': makeFakeProvider('fao-asfis', { observations: [] }),
        },
      }),
    });
    const adminToken = await registerAndPromote(app, 'admin@example.com', 'ADMIN');

    const fishbaseSources = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'Dicentrarchus', queryType: 'scientific', sources: ['fishbase'] });
    expect(fishbaseSources.status).toBe(400);

    const fishbaseExt = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: '1234', queryType: 'external_id', externalSource: 'fishbase' });
    expect(fishbaseExt.status).toBe(400);

    const urlInjection = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        query: 'Dicentrarchus',
        queryType: 'scientific',
        url: 'http://169.254.169.254/latest/meta-data',
      });
    expect(urlInjection.status).toBe(400);

    const missingExternalSource = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: '126975', queryType: 'external_id' });
    expect(missingExternalSource.status).toBe(400);
  });

  it('does zero SQLite writes when persistCandidates is false', async () => {
    const db = getDatabase();
    const app = createApp({
      taxonomyDiscoveryService: new TaxonomyDiscoveryService({
        db,
        providers: {
          worms: makeFakeProvider('worms', { observations: [makeFakeObservation('worms')] }),
          'fao-asfis': makeFakeProvider('fao-asfis', {
            observations: [makeFakeObservation('fao-asfis')],
          }),
        },
      }),
    });
    const adminToken = await registerAndPromote(app, 'admin@example.com', 'ADMIN');

    const beforeSpecies = (db.prepare('SELECT COUNT(*) AS c FROM fish_species').get() as { c: number }).c;
    const beforeCandidates = (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_candidates').get() as { c: number }).c;
    const beforeRecords = (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_source_records').get() as { c: number }).c;

    const res = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        query: 'Dicentrarchus labrax',
        queryType: 'scientific',
        persistCandidates: false,
      });

    expect(res.status).toBe(200);
    expect(res.body.persistCandidates).toBe(false);
    expect(res.body.groups).toHaveLength(1);
    expect(res.body.groups[0].persistenceAction).toBe('NOT_REQUESTED');
    expect(res.body.groups[0].persistedCandidateId).toBeNull();

    const afterSpecies = (db.prepare('SELECT COUNT(*) AS c FROM fish_species').get() as { c: number }).c;
    const afterCandidates = (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_candidates').get() as { c: number }).c;
    const afterRecords = (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_source_records').get() as { c: number }).c;

    expect(afterSpecies).toBe(beforeSpecies);
    expect(afterCandidates).toBe(beforeCandidates);
    expect(afterRecords).toBe(beforeRecords);
  });

  it('persists idempotently strictly as PENDING_REVIEW without touching fish_species or exposing candidates publicly', async () => {
    const db = getDatabase();
    const repo = new TaxonomyRepository(db);
    const app = createApp({
      taxonomyDiscoveryService: new TaxonomyDiscoveryService({
        db,
        repository: repo,
        providers: {
          worms: makeFakeProvider('worms', { observations: [makeFakeObservation('worms')] }),
          'fao-asfis': makeFakeProvider('fao-asfis', {
            observations: [makeFakeObservation('fao-asfis')],
          }),
        },
      }),
    });
    const adminToken = await registerAndPromote(app, 'admin@example.com', 'ADMIN');
    const beforeSpecies = (db.prepare('SELECT COUNT(*) AS c FROM fish_species').get() as { c: number }).c;

    const first = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        query: 'Dicentrarchus labrax',
        queryType: 'scientific',
        persistCandidates: true,
      });

    expect(first.status).toBe(200);
    expect(first.body.groups[0].persistenceAction).toBe('CREATED_PENDING_REVIEW');
    expect(first.body.groups[0].persistedCandidateStatus).toBe('PENDING_REVIEW');
    const candidateId = first.body.groups[0].persistedCandidateId as string;

    // Second identical call refreshes idempotently without duplicating candidate
    const second = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        query: 'Dicentrarchus labrax',
        queryType: 'scientific',
        persistCandidates: true,
      });

    expect(second.status).toBe(200);
    expect(second.body.groups[0].persistenceAction).toBe('REFRESHED_PENDING_REVIEW');
    expect(second.body.groups[0].persistedCandidateId).toBe(candidateId);

    const candidateCount = (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_candidates').get() as { c: number }).c;
    expect(candidateCount).toBe(1);
    const stored = repo.getCandidateById(candidateId);
    expect(stored?.status).toBe('PENDING_REVIEW');
    expect(stored?.publishedSpeciesId).toBeNull();

    const afterSpecies = (db.prepare('SELECT COUNT(*) AS c FROM fish_species').get() as { c: number }).c;
    expect(afterSpecies).toBe(beforeSpecies);

    // Ensure audit trail recorded CREATED then SOURCE_REFRESHED
    const events = repo.listReviewEventsByCandidate(candidateId);
    expect(events.map((e) => e.eventType)).toEqual(['CREATED', 'SOURCE_REFRESHED']);

    // Ensure public ENC-02 search never exposes PENDING_REVIEW candidate (even unique name)
    const uniqueRepo = new TaxonomyRepository(db);
    uniqueRepo.createCandidateWithAudit({
      candidate: {
        status: 'PENDING_REVIEW',
        canonicalScientificName: 'Unpublishedus secreta',
        scientificNameKey: 'unpublishedus secreta',
        primarySourceId: 'worms',
        primaryExternalId: '999999',
      },
      actorType: 'SYSTEM_INGEST',
    });
    const publicSearch = await request(app)
      .get('/api/v1/encyclopedia/search?q=Unpublishedus');
    expect(publicSearch.status).toBe(200);
    expect(publicSearch.body.results).toEqual([]);
  });

  it('handles partial failure gracefully and returns 503 when all enabled sources fail without cache', async () => {
    const partialApp = createApp({
      taxonomyDiscoveryService: new TaxonomyDiscoveryService({
        providers: {
          worms: makeFakeProvider('worms', {
            status: 'TIMEOUT',
            observations: [],
            errorCode: 'TIMEOUT',
            errorMessage: 'WoRMS request timed out',
          }),
          'fao-asfis': makeFakeProvider('fao-asfis', {
            status: 'OK',
            observations: [makeFakeObservation('fao-asfis')],
          }),
        },
      }),
    });
    const adminToken1 = await registerAndPromote(partialApp, 'admin1@example.com', 'ADMIN');

    const partialRes = await request(partialApp)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken1}`)
      .send({ query: 'Dicentrarchus labrax', queryType: 'scientific' });

    expect(partialRes.status).toBe(200);
    expect(partialRes.body.partialFailure).toBe(true);
    expect(partialRes.body.groups).toHaveLength(1);

    const outageApp = createApp({
      taxonomyDiscoveryService: new TaxonomyDiscoveryService({
        providers: {
          worms: makeFakeProvider('worms', {
            status: 'CIRCUIT_OPEN',
            observations: [],
            errorCode: 'CIRCUIT_OPEN',
          }),
          'fao-asfis': makeFakeProvider('fao-asfis', {
            status: 'ERROR',
            observations: [],
            errorCode: 'UPSTREAM_ERROR',
          }),
        },
      }),
    });
    const adminToken2 = await registerAndPromote(outageApp, 'admin2@example.com', 'ADMIN');

    const outageRes = await request(outageApp)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken2}`)
      .send({ query: 'Dicentrarchus labrax', queryType: 'scientific' });

    expect(outageRes.status).toBe(503);
    expect(outageRes.body.sources).toHaveLength(2);
  });

  it('enforces dedicated rate limiting on admin discovery route', async () => {
    const testApp = express();
    testApp.use(express.json());
    testApp.use(
      '/api/v1/encyclopedia/admin',
      createEncyclopediaAdminRouter({
        discoveryService: new TaxonomyDiscoveryService({
          providers: {
            worms: makeFakeProvider('worms', { observations: [makeFakeObservation('worms')] }),
            'fao-asfis': makeFakeProvider('fao-asfis', { observations: [] }),
          },
        }),
        rateLimiter: createEncyclopediaAdminDiscoveryRateLimiter({
          windowMs: 60_000,
          max: 2,
          skipInTests: false,
        }),
      })
    );

    const fullApp = createApp();
    const adminToken = await registerAndPromote(fullApp, 'rl-admin@example.com', 'ADMIN');

    const r1 = await request(testApp)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'Dicentrarchus', queryType: 'scientific' });
    const r2 = await request(testApp)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'Dicentrarchus', queryType: 'scientific' });
    const r3 = await request(testApp)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'Dicentrarchus', queryType: 'scientific' });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
  });

  it('preserves all four historical public encyclopedia routes unchanged', async () => {
    const app = createApp();
    expect((await request(app).get('/api/v1/encyclopedia/species')).status).toBe(200);
    expect((await request(app).get('/api/v1/encyclopedia/species/sea-bass')).status).toBe(200);
    expect((await request(app).get('/api/v1/encyclopedia/knots')).status).toBe(200);
    expect((await request(app).get('/api/v1/encyclopedia/knots/palomar-knot')).status).toBe(200);
  });

  it('real WormsProvider uncached discovery performs ZERO SQLite writes when persistCandidates=false, and persists cleanly from L1 cache when persistCandidates=true', async () => {
    const db = getDatabase();
    db.prepare("UPDATE taxonomy_sources SET is_enabled = 1 WHERE id = 'worms'").run();
    const repo = new TaxonomyRepository(db);

    let outboundCalls = 0;
    const mockHttpRequestFn = (
      options: https.RequestOptions,
      callback: (res: IncomingMessage) => void
    ) => {
      outboundCalls++;
      const req = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: () => void;
      };
      req.destroy = () => undefined;
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & {
          statusCode: number;
          headers: Record<string, string>;
          resume: () => void;
          destroy: () => void;
        };
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/json; charset=utf-8' };
        res.resume = () => undefined;
        res.destroy = () => undefined;
        callback(res as unknown as IncomingMessage);

        const body = (options.path ?? '').includes('Vernacular')
          ? [{ vernacular: 'Bar commun', language_code: 'fra', language: 'French' }]
          : {
              AphiaID: 126975,
              scientificname: 'Dicentrarchus labrax',
              authority: '(Linnaeus, 1758)',
              status: 'accepted',
              rank: 'Species',
              valid_AphiaID: 126975,
              valid_name: 'Dicentrarchus labrax',
              kingdom: 'Animalia',
              phylum: 'Chordata',
              class: 'Teleostei',
              order: 'Moroniformes',
              family: 'Moronidae',
              genus: 'Dicentrarchus',
              isMarine: 1,
              isBrackish: 1,
              isFreshwater: 0,
              isTerrestrial: 0,
              isExtinct: 0,
            };
        res.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
        res.emit('end');
      };
      return req as unknown as ReturnType<typeof https.request>;
    };

    const wormsProvider = new WormsProvider({
      repository: repo,
      httpRequestFn: mockHttpRequestFn,
      dnsLookupFn: async () => [{ address: '193.191.209.10', family: 4 }],
      minIntervalMs: 0,
    });

    const app = createApp({
      taxonomyDiscoveryService: new TaxonomyDiscoveryService({
        db,
        repository: repo,
        providers: {
          worms: wormsProvider,
          'fao-asfis': makeFakeProvider('fao-asfis', { status: 'DISABLED', observations: [] }),
        },
      }),
    });
    const adminToken = await registerAndPromote(app, 'real-worms-admin@example.com', 'ADMIN');

    const snapshotCounts = () => ({
      sourceRecords: (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_source_records').get() as { c: number }).c,
      candidates: (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_candidates').get() as { c: number }).c,
      names: (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_candidate_names').get() as { c: number }).c,
      events: (db.prepare('SELECT COUNT(*) AS c FROM taxonomy_review_events').get() as { c: number }).c,
      species: (db.prepare('SELECT COUNT(*) AS c FROM fish_species').get() as { c: number }).c,
    });

    const before = snapshotCounts();

    // 1. Uncached live lookup with persistCandidates=false -> ZERO SQLite writes
    const readOnlyRes = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        sources: ['worms'],
        persistCandidates: false,
      });

    expect(readOnlyRes.status).toBe(200);
    expect(outboundCalls).toBe(2);
    expect(readOnlyRes.body.groups).toHaveLength(1);
    expect(readOnlyRes.body.groups[0].observations[0].externalId).toBe('126975');
    expect(readOnlyRes.body.groups[0].observations[0].fromCache).toBe('NONE');
    expect(readOnlyRes.body.groups[0].persistenceAction).toBe('NOT_REQUESTED');
    expect(snapshotCounts()).toEqual(before);

    // 2. Same lookup with persistCandidates=true -> hits L1 memory cache, persists transactionally
    const persistRes = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        sources: ['worms'],
        persistCandidates: true,
      });

    expect(persistRes.status).toBe(200);
    expect(outboundCalls).toBe(2); // served from L1 memory cache
    expect(persistRes.body.groups[0].observations[0].fromCache).toBe('L1_MEMORY');
    expect(persistRes.body.groups[0].persistenceAction).toBe('CREATED_PENDING_REVIEW');
    expect(persistRes.body.groups[0].persistedCandidateStatus).toBe('PENDING_REVIEW');

    const afterPersist = snapshotCounts();
    expect(afterPersist.sourceRecords).toBe(before.sourceRecords + 1);
    expect(afterPersist.candidates).toBe(before.candidates + 1);
    expect(afterPersist.names).toBe(before.names + 2); // scientific + French vernacular
    expect(afterPersist.events).toBe(before.events + 1); // CREATED
    expect(afterPersist.species).toBe(before.species);

    // 3. After clearing L1, lookup hits L2 SQLite cache with 0 outbound calls and idempotent refresh
    wormsProvider.clearL1Cache();
    const l2PersistRes = await request(app)
      .post('/api/v1/encyclopedia/admin/discovery/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        sources: ['worms'],
        persistCandidates: true,
      });

    expect(l2PersistRes.status).toBe(200);
    expect(outboundCalls).toBe(2); // served from L2 SQLite cache
    expect(l2PersistRes.body.groups[0].observations[0].fromCache).toBe('L2_SQLITE');
    expect(l2PersistRes.body.groups[0].persistenceAction).toBe('REFRESHED_PENDING_REVIEW');

    const afterRefresh = snapshotCounts();
    expect(afterRefresh.sourceRecords).toBe(afterPersist.sourceRecords);
    expect(afterRefresh.candidates).toBe(afterPersist.candidates);
    expect(afterRefresh.names).toBe(afterPersist.names);
    expect(afterRefresh.events).toBe(afterPersist.events + 1); // SOURCE_REFRESHED
    expect(afterRefresh.species).toBe(before.species);
  });
});
