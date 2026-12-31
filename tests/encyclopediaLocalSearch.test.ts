import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import { ipKeyGenerator } from 'express-rate-limit';
import { createApp } from '../src/app';
import { closeDatabase, setDatabaseForTesting } from '../src/data/database';
import { TaxonomyRepository } from '../src/data/taxonomyRepository';
import {
  ENCYCLOPEDIA_SEARCH_RATE_LIMIT_MAX,
  ENCYCLOPEDIA_SEARCH_RATE_LIMIT_WINDOW_MS,
  ENCYCLOPEDIA_SEARCH_UNKNOWN_IP_KEY,
  createEncyclopediaSearchRateLimiter,
  encyclopediaSearchRateLimiter,
} from '../src/middlewares/rateLimiter';
import { createEncyclopediaRouter } from '../src/routes/encyclopediaRoutes';
import { errorHandler } from '../src/middlewares/errorHandler';
import { normalizeMultilingualName, normalizeScientificName } from '../src/services/encyclopedia/nameNormalization';
import {
  LocalEncyclopediaSearchService,
  __compileSearchQueryForTesting,
  buildFilteredFishSpeciesTokenQuery,
  buildFilteredTaxonomyTokenQuery,
  buildHydratePublishedNamesBySpeciesIdsQuery,
  buildHydrateSpeciesByIdsQuery,
  buildIndexedFishSpeciesQuery,
  buildIndexedTaxonomyNameQuery,
} from '../src/services/encyclopedia/localSearchService';

const TS = '2026-12-31T11:00:00.000Z';

function seedPublishedTaxonomyNames(db: DatabaseType): void {
  const repo = new TaxonomyRepository(db);

  // Published candidate linked to existing sea-bass with Arabic, Darija Arabic, and scientific synonym
  const pubBass = repo.createCandidate({
    status: 'PUBLISHED',
    canonicalScientificName: 'Dicentrarchus labrax',
    scientificNameKey: 'dicentrarchus labrax',
    publishedSpeciesId: 'sea-bass',
    publishedAtUtc: TS,
    createdAtUtc: TS,
    updatedAtUtc: TS,
  });

  const arName = normalizeMultilingualName('القاروص الأوروبي', 'ar');
  const aryArabName = normalizeMultilingualName('لوبينة', 'ary-Arab');
  const synSci = normalizeScientificName('Morone labrax');

  repo.addCandidateNamesBulk([
    {
      candidateId: pubBass.id,
      nameType: 'VERNACULAR',
      languageTag: 'ar',
      script: 'ARAB',
      rawName: arName.rawName,
      normalizedName: arName.normalizedName,
      searchKey: arName.searchKey,
      isPreferred: true,
      provenanceOrigin: 'EDITORIAL_CURATED',
      createdAtUtc: TS,
    },
    {
      candidateId: pubBass.id,
      nameType: 'VERNACULAR',
      languageTag: 'ary-Arab',
      script: 'ARAB',
      rawName: aryArabName.rawName,
      normalizedName: aryArabName.normalizedName,
      searchKey: aryArabName.searchKey,
      isPreferred: true,
      provenanceOrigin: 'EDITORIAL_CURATED',
      createdAtUtc: TS,
    },
    {
      candidateId: pubBass.id,
      nameType: 'SCIENTIFIC_SYNONYM',
      languageTag: 'la-x-taxon',
      script: 'LATN',
      rawName: synSci.rawName,
      normalizedName: synSci.scientificNameKey,
      searchKey: synSci.scientificNameKey,
      provenanceOrigin: 'EXTERNAL_SOURCE',
      createdAtUtc: TS,
    },
  ]);

  // Published second species sharing ambiguous vernacular name "Sar"
  db.prepare(
    `INSERT INTO fish_species (
      id, common_name, scientific_name, moroccan_name, category, preferred_bait,
      optimal_tide, optimal_water_temp_min, optimal_water_temp_max, optimal_wind_max_kmh,
      description, min_legal_size_cm
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'two-banded-bream',
    'Common Two-banded Seabream',
    'Diplodus vulgaris',
    'Sar (Haddad)',
    'rock',
    '["Shrimp"]',
    'Rising',
    14,
    22,
    28,
    'Closely related sparid commonly called Sar along Moroccan shores.',
    18
  );

  // Unpublished candidates across ALL non-published statuses — MUST NEVER be exposed!
  const unpublishedStatuses = [
    { id: 'tc-pending', status: 'PENDING_REVIEW', sci: 'Secretus pendens', name: 'PendingFishToken' },
    { id: 'tc-approved', status: 'APPROVED', sci: 'Secretus approbatus', name: 'ApprovedFishToken' },
    { id: 'tc-rejected', status: 'REJECTED', sci: 'Secretus rejectus', name: 'RejectedFishToken' },
    { id: 'tc-duplicate', status: 'DUPLICATE', sci: 'Secretus duplicatus', name: 'DuplicateFishToken', dupSpecies: 'sea-bass' },
    { id: 'tc-withdrawn', status: 'WITHDRAWN', sci: 'Secretus retractus', name: 'WithdrawnFishToken', withdrawnAt: TS },
  ] as const;

  for (const item of unpublishedStatuses) {
    const norm = normalizeMultilingualName(item.name, 'ary-Latn');
    const c = repo.createCandidate({
      id: item.id,
      status: item.status,
      canonicalScientificName: item.sci,
      scientificNameKey: item.sci.toLowerCase(),
      duplicateOfSpeciesId: 'dupSpecies' in item ? item.dupSpecies : null,
      withdrawnAtUtc: 'withdrawnAt' in item ? item.withdrawnAt : null,
      createdAtUtc: TS,
      updatedAtUtc: TS,
    });
    repo.addCandidateName({
      candidateId: c.id,
      nameType: 'VERNACULAR',
      languageTag: 'ary-Latn',
      script: 'LATN',
      rawName: norm.rawName,
      normalizedName: norm.normalizedName,
      searchKey: norm.searchKey,
      translitKey: norm.translitKey,
      provenanceOrigin: 'EXTERNAL_SOURCE',
      createdAtUtc: TS,
    });
  }
}

async function resetEncyclopediaSearchLimiter(): Promise<void> {
  const keys = [
    ipKeyGenerator('127.0.0.1'),
    ipKeyGenerator('::1'),
    ENCYCLOPEDIA_SEARCH_UNKNOWN_IP_KEY,
  ];
  for (const key of keys) {
    await Promise.resolve(encyclopediaSearchRateLimiter.resetKey(key));
  }
}

describe('Encyclopedia Local Multilingual Search API (ENC-02)', () => {
  let db: DatabaseType;

  beforeEach(async () => {
    await resetEncyclopediaSearchLimiter();
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    setDatabaseForTesting(db);
    seedPublishedTaxonomyNames(db);
  });

  afterEach(async () => {
    closeDatabase();
    await resetEncyclopediaSearchLimiter();
  });

  it('returns 200 for valid queries across FR, EN, AR, Darija Arabic, Darija Latin, and scientific names/synonyms', async () => {
    const app = createApp();

    // Darija Latin exact
    const loubina = await request(app).get('/api/v1/encyclopedia/search?q=loubina');
    expect(loubina.status).toBe(200);
    expect(loubina.body.searchBackend).toBe('indexed_sql');
    expect(loubina.body.count).toBe(1);
    expect(loubina.body.ambiguous).toBe(false);
    expect(loubina.body.results[0].species.id).toBe('sea-bass');
    expect(loubina.body.results[0].match.kind).toBe('EXACT_VERNACULAR');

    // Darija Latin transliteration variant
    const lubina = await request(app).get('/api/v1/encyclopedia/search?q=lubina');
    expect(lubina.status).toBe(200);
    expect(lubina.body.count).toBe(1);
    expect(lubina.body.results[0].species.id).toBe('sea-bass');
    expect(lubina.body.results[0].match.kind).toBe('TRANSLITERATION');

    // French alias
    const fr = await request(app).get('/api/v1/encyclopedia/search?q=loup%20de%20mer');
    expect(fr.status).toBe(200);
    expect(fr.body.results[0].species.id).toBe('sea-bass');

    // English common name
    const en = await request(app).get('/api/v1/encyclopedia/search?q=gilt-head%20bream');
    expect(en.status).toBe(200);
    expect(en.body.results[0].species.id).toBe('gilt-head-bream');

    // Standard Arabic with tashkil & alef variants
    const ar = await request(app)
      .get('/api/v1/encyclopedia/search')
      .query({ q: 'الْقَارُوصُ الاوروبي', lang: 'ar' });
    expect(ar.status).toBe(200);
    expect(ar.body.count).toBe(1);
    expect(ar.body.results[0].species.id).toBe('sea-bass');

    // Darija Arabic with ta marbuta variation (ة -> ه)
    const aryArab = await request(app)
      .get('/api/v1/encyclopedia/search')
      .query({ q: 'لوبينه', lang: 'ary-Arab' });
    expect(aryArab.status).toBe(200);
    expect(aryArab.body.count).toBe(1);
    expect(aryArab.body.results[0].species.id).toBe('sea-bass');

    // Scientific name with taxonomic authority stripped
    const sci = await request(app)
      .get('/api/v1/encyclopedia/search')
      .query({ q: 'Dicentrarchus labrax (Linnaeus, 1758)', lang: 'la-x-taxon' });
    expect(sci.status).toBe(200);
    expect(sci.body.results[0].species.id).toBe('sea-bass');
    expect(sci.body.results[0].match.kind).toBe('EXACT_SCIENTIFIC');

    // Scientific synonym linked to PUBLISHED candidate
    const syn = await request(app)
      .get('/api/v1/encyclopedia/search')
      .query({ q: 'Morone labrax' });
    expect(syn.status).toBe(200);
    expect(syn.body.results[0].species.id).toBe('sea-bass');
    expect(syn.body.results[0].match.kind).toBe('EXACT_SYNONYM');
  });

  it('flags ambiguous matches without merging distinct species and handles open nomenclature (sp.)', async () => {
    const app = createApp();

    const sar = await request(app).get('/api/v1/encyclopedia/search?q=Sar');
    expect(sar.status).toBe(200);
    expect(sar.body.ambiguous).toBe(true);
    expect(sar.body.count).toBe(3);
    expect(sar.body.results.map((r: any) => r.species.id)).toEqual([
      'two-banded-bream',
      'white-seabream',
      'atlantic-bonito',
    ]);
    expect(sar.body.results.map((r: any) => r.match.kind)).toEqual([
      'EXACT_VERNACULAR',
      'EXACT_VERNACULAR',
      'PREFIX',
    ]);

    const openNom = await request(app).get('/api/v1/encyclopedia/search?q=Diplodus%20sp.');
    expect(openNom.status).toBe(200);
    expect(openNom.body.ambiguous).toBe(true);
    expect(openNom.body.count).toBe(2);
    expect(openNom.body.results.every((r: any) => r.match.kind === 'OPEN_NOMENCLATURE')).toBe(true);
  });

  it('respects category and limit filters deterministically', async () => {
    const app = createApp();

    const limited = await request(app).get('/api/v1/encyclopedia/search?q=Sar&limit=1');
    expect(limited.status).toBe(200);
    expect(limited.body.count).toBe(1);
    expect(limited.body.ambiguous).toBe(true);

    const beachOnly = await request(app).get('/api/v1/encyclopedia/search?q=Sar&category=beach');
    expect(beachOnly.status).toBe(200);
    expect(beachOnly.body.count).toBe(0);
  });

  it('never exposes PENDING_REVIEW, APPROVED, REJECTED, DUPLICATE, or WITHDRAWN candidates', async () => {
    const app = createApp();
    const secretTokens = [
      'PendingFishToken',
      'ApprovedFishToken',
      'RejectedFishToken',
      'DuplicateFishToken',
      'WithdrawnFishToken',
      'Secretus pendens',
      'Secretus approbatus',
      'Secretus rejectus',
      'Secretus duplicatus',
      'Secretus retractus',
    ];

    for (const token of secretTokens) {
      const res = await request(app).get('/api/v1/encyclopedia/search').query({ q: token });
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(0);
      expect(res.body.results).toEqual([]);
    }
  });

  it('rejects invalid query parameters strictly with 400', async () => {
    const app = createApp();

    const badQueries = [
      '/api/v1/encyclopedia/search',
      '/api/v1/encyclopedia/search?q=',
      '/api/v1/encyclopedia/search?q=%20%20',
      `/api/v1/encyclopedia/search?q=${'a'.repeat(121)}`,
      '/api/v1/encyclopedia/search?q=loubina&lang=de',
      '/api/v1/encyclopedia/search?q=loubina&category=freshwater',
      '/api/v1/encyclopedia/search?q=loubina&limit=0',
      '/api/v1/encyclopedia/search?q=loubina&limit=51',
      '/api/v1/encyclopedia/search?q=loubina&limit=abc',
      '/api/v1/encyclopedia/search?q=loubina&unknown=1',
      '/api/v1/encyclopedia/search?q=loubina&q=sar',
    ];

    for (const url of badQueries) {
      const res = await request(app).get(url);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Validation failed');
    }
  });

  it('enforces encyclopediaSearchRateLimiter with standard RateLimit headers, no legacy headers, and 429', async () => {
    expect(ENCYCLOPEDIA_SEARCH_RATE_LIMIT_WINDOW_MS).toBe(60 * 1000);
    expect(ENCYCLOPEDIA_SEARCH_RATE_LIMIT_MAX).toBe(60);
    expect(ENCYCLOPEDIA_SEARCH_UNKNOWN_IP_KEY).not.toBe('127.0.0.1');

    const testApp = express();
    testApp.use((req, _res, next) => {
      if (req.headers['x-simulate-missing-ip'] === '1') {
        Object.defineProperty(req, 'ip', { value: undefined, configurable: true });
        Object.defineProperty(req, 'socket', {
          value: { remoteAddress: undefined },
          configurable: true,
        });
      }
      next();
    });
    testApp.use(
      '/api/v1/encyclopedia',
      createEncyclopediaRouter({
        searchRateLimiter: createEncyclopediaSearchRateLimiter({ max: 2 }),
      })
    );
    testApp.use(errorHandler);

    const r1 = await request(testApp).get('/api/v1/encyclopedia/search?q=loubina');
    expect(r1.status).toBe(200);
    expect(r1.headers['ratelimit-limit']).toBe('2');
    expect(r1.headers['ratelimit-remaining']).toBe('1');
    expect(r1.headers['x-ratelimit-limit']).toBeUndefined();

    const r2 = await request(testApp).get('/api/v1/encyclopedia/search?q=loubina');
    expect(r2.status).toBe(200);
    expect(r2.headers['ratelimit-remaining']).toBe('0');

    const blocked = await request(testApp).get('/api/v1/encyclopedia/search?q=loubina');
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(blocked.body).toEqual({
      error: 'Too many encyclopedia search requests from this IP, please try again shortly',
    });

    // Missing-IP bucket is isolated from localhost
    const missingIpOk = await request(testApp)
      .get('/api/v1/encyclopedia/search?q=loubina')
      .set('x-simulate-missing-ip', '1');
    expect(missingIpOk.status).toBe(200);
  });

  it('does not persist raw user queries anywhere in SQLite and preserves the 4 historical endpoints', async () => {
    const app = createApp();
    const countAllTables = () => {
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>
      ).map((t) => t.name);
      return tables.map((t) => ({
        table: t,
        count: (db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get() as { c: number }).c,
      }));
    };

    const before = countAllTables();
    const res = await request(app).get('/api/v1/encyclopedia/search?q=loubina-secret-query-99');
    expect(res.status).toBe(200);
    expect(countAllTables()).toEqual(before);

    // Historical endpoints remain unchanged and unthrottled
    const species = await request(app).get('/api/v1/encyclopedia/species');
    expect(species.status).toBe(200);
    expect(species.headers['ratelimit-limit']).toBeUndefined();
    expect(species.body.count).toBe(species.body.species.length);

    const bass = await request(app).get('/api/v1/encyclopedia/species/sea-bass');
    expect(bass.status).toBe(200);
    expect(bass.body.commonName).toBe('European Seabass');

    const knots = await request(app).get('/api/v1/encyclopedia/knots');
    expect(knots.status).toBe(200);
    expect(knots.body.count).toBe(knots.body.knots.length);

    const knotMissing = await request(app).get('/api/v1/encyclopedia/knots/nope');
    expect(knotMissing.status).toBe(404);
    expect(knotMissing.body).toEqual({ error: 'Knot not found' });
  });
});

function seedBulkDecoyCatalog(db: DatabaseType, count: number): void {
  const repo = new TaxonomyRepository(db);
  const insertSpecies = db.prepare(
    `INSERT INTO fish_species (
      id, common_name, scientific_name, moroccan_name, category, preferred_bait,
      optimal_tide, optimal_water_temp_min, optimal_water_temp_max, optimal_wind_max_kmh,
      description, min_legal_size_cm
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  for (let i = 0; i < count; i++) {
    const id = `decoy-sp-${i}`;
    insertSpecies.run(
      id,
      `Decoy Reef Fish ${i}`,
      `Decoyus specimen${i}`,
      `Deko${i}`,
      i % 2 === 0 ? 'rock' : 'beach',
      '["Sardine"]',
      'Rising',
      15,
      22,
      25,
      'Decoy published row for indexed SQL query plan verification.',
      20
    );

    const candidate = repo.createCandidate({
      id: `decoy-tc-${i}`,
      status: 'PUBLISHED',
      canonicalScientificName: `Decoyus specimen${i}`,
      scientificNameKey: `decoyus specimen${i}`,
      publishedSpeciesId: id,
      publishedAtUtc: TS,
      createdAtUtc: TS,
      updatedAtUtc: TS,
    });

    const norm = normalizeMultilingualName(`Deko${i}`, 'ary-Latn');
    repo.addCandidateName({
      candidateId: candidate.id,
      nameType: 'VERNACULAR',
      languageTag: 'ary-Latn',
      script: 'LATN',
      rawName: norm.rawName,
      normalizedName: norm.normalizedName,
      searchKey: norm.searchKey,
      translitKey: norm.translitKey,
      provenanceOrigin: 'EDITORIAL_CURATED',
      createdAtUtc: TS,
    });
  }

  // Add a published candidate exercising Arabizi + Darija variants (sergho / 7addad / 9arous)
  const extraPub = repo.createCandidate({
    id: 'tc-pub-bream-variants',
    status: 'PUBLISHED',
    canonicalScientificName: 'Diplodus sargus',
    scientificNameKey: 'diplodus sargus',
    publishedSpeciesId: 'white-seabream',
    publishedAtUtc: TS,
    createdAtUtc: TS,
    updatedAtUtc: TS,
  });
  for (const variant of ['Sarghou', 'Sergho', '9arous', '7out']) {
    const norm = normalizeMultilingualName(variant, 'ary-Latn');
    repo.addCandidateName({
      candidateId: extraPub.id,
      nameType: 'VERNACULAR',
      languageTag: 'ary-Latn',
      script: 'LATN',
      rawName: norm.rawName,
      normalizedName: norm.normalizedName,
      searchKey: norm.searchKey,
      translitKey: norm.translitKey,
      provenanceOrigin: 'EDITORIAL_CURATED',
      createdAtUtc: TS,
    });
  }
}

function explainDetails(db: DatabaseType, sql: string, params: unknown[]): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((r) => r.detail);
}

describe('ENC-02-R1: Indexed SQL local search verification', () => {
  let db: DatabaseType;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    setDatabaseForTesting(db);
    seedPublishedTaxonomyNames(db);
    seedBulkDecoyCatalog(db, 150);
    db.exec('ANALYZE');
  });

  afterEach(() => {
    closeDatabase();
  });

  it('uses idx_tcn_normalized_name, idx_tcn_search_key, and idx_tcn_translit_key in EXPLAIN QUERY PLAN', () => {
    const latinCompiled = __compileSearchQueryForTesting({ q: 'sergho', lang: 'ary-Latn' });
    const tcnQuery = buildIndexedTaxonomyNameQuery(latinCompiled);
    expect(tcnQuery).not.toBeNull();
    const tcnPlan = explainDetails(db, tcnQuery!.sql, tcnQuery!.params).join('\n');

    expect(tcnPlan).toContain('idx_tcn_normalized_name');
    expect(tcnPlan).toContain('idx_tcn_search_key');
    expect(tcnPlan).toContain('idx_tcn_translit_key');
    expect(tcnPlan).not.toMatch(/\bSCAN (?:tcn|taxonomy_candidate_names)\b/);
    expect(tcnPlan).not.toMatch(/\bSCAN (?:fs|fish_species)\b/);

    // Arabic query uses idx_tcn_normalized_name and idx_tcn_search_key
    const arCompiled = __compileSearchQueryForTesting({ q: 'القاروص', lang: 'ar' });
    const arQuery = buildIndexedTaxonomyNameQuery(arCompiled);
    expect(arQuery).not.toBeNull();
    const arPlan = explainDetails(db, arQuery!.sql, arQuery!.params).join('\n');

    expect(arPlan).toContain('idx_tcn_normalized_name');
    expect(arPlan).toContain('idx_tcn_search_key');
    expect(arPlan).not.toMatch(/\bSCAN (?:tcn|taxonomy_candidate_names)\b/);

    // Open nomenclature query uses idx_tcn_search_key without full table scan
    const openCompiled = __compileSearchQueryForTesting({ q: 'Diplodus sp.' });
    const openTcn = buildIndexedTaxonomyNameQuery(openCompiled);
    expect(openTcn).not.toBeNull();
    const openTcnPlan = explainDetails(db, openTcn!.sql, openTcn!.params).join('\n');
    expect(openTcnPlan).toContain('idx_tcn_search_key');
    expect(openTcnPlan).not.toMatch(/\bSCAN (?:tcn|taxonomy_candidate_names)\b/);
  });

  it('uses fish_species COLLATE NOCASE indexes and PK hydration indexes in EXPLAIN QUERY PLAN', () => {
    const compiled = __compileSearchQueryForTesting({ q: 'loubina' });
    const fsQuery = buildIndexedFishSpeciesQuery(compiled);
    expect(fsQuery).not.toBeNull();
    const fsPlan = explainDetails(db, fsQuery!.sql, fsQuery!.params).join('\n');

    expect(fsPlan).toContain('idx_fish_species_scientific_name_nocase');
    expect(fsPlan).toContain('idx_fish_species_common_name_nocase');
    expect(fsPlan).toContain('idx_fish_species_moroccan_name_nocase');
    expect(fsPlan).not.toMatch(/\bSCAN fish_species\b/);

    // Hydration queries strictly use primary key / unique published index lookups
    const hydrateFs = buildHydrateSpeciesByIdsQuery(['sea-bass', 'white-seabream']);
    const hydrateFsPlan = explainDetails(db, hydrateFs.sql, hydrateFs.params).join('\n');
    expect(hydrateFsPlan).toContain('sqlite_autoindex_fish_species_1');
    expect(hydrateFsPlan).not.toMatch(/\bSCAN fish_species\b/);

    const hydrateNames = buildHydratePublishedNamesBySpeciesIdsQuery(['sea-bass', 'white-seabream']);
    const hydrateNamesPlan = explainDetails(db, hydrateNames.sql, hydrateNames.params).join('\n');
    expect(hydrateNamesPlan).toContain('uq_taxonomy_candidates_active_published_species');
    expect(hydrateNamesPlan).toContain('idx_tcn_candidate');
    expect(hydrateNamesPlan).not.toMatch(/\bSCAN (?:tcn|taxonomy_candidate_names)\b/);
  });

  it('filters candidates in SQL before loading rows into memory (never executes full-table loads)', () => {
    const recorded: Array<{ sql: string; rowsReturned: number }> = [];
    const originalPrepare = db.prepare.bind(db);

    const spyingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = originalPrepare(sql);
            return new Proxy(stmt, {
              get(sTarget, sProp) {
                if (sProp === 'all') {
                  return (...args: unknown[]) => {
                    const rows = sTarget.all(...args) as unknown[];
                    recorded.push({ sql, rowsReturned: rows.length });
                    return rows;
                  };
                }
                const value = Reflect.get(sTarget, sProp, sTarget);
                return typeof value === 'function' ? value.bind(sTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as DatabaseType;

    const service = new LocalEncyclopediaSearchService(spyingDb);

    // 1. Indexed exact match loads only 1 fish_species row out of 156 total rows
    recorded.length = 0;
    const loubina = service.search({ q: 'loubina' });
    expect(loubina.searchBackend).toBe('indexed_sql');
    expect(loubina.count).toBe(1);
    expect(loubina.results[0].species.id).toBe('sea-bass');

    for (const entry of recorded) {
      expect(entry.sql).not.toMatch(/SELECT \* FROM fish_species\s+(?:WHERE category = \?\s+)?ORDER BY/i);
      expect(entry.rowsReturned).toBeLessThanOrEqual(5);
    }
    const hydratedSpeciesCalls = recorded.filter((r) => r.sql.includes('SELECT * FROM fish_species WHERE id IN'));
    expect(hydratedSpeciesCalls).toHaveLength(1);
    expect(hydratedSpeciesCalls[0].rowsReturned).toBe(1);

    // 2. Unpublished candidate token returns 0 rows and never calls hydration
    recorded.length = 0;
    const pending = service.search({ q: 'PendingFishToken' });
    expect(pending.count).toBe(0);
    expect(recorded.every((r) => r.rowsReturned === 0)).toBe(true);
    expect(recorded.some((r) => r.sql.includes('SELECT * FROM fish_species WHERE id IN'))).toBe(false);

    // 3. Alias/token partial match ("corvina") filters inside SQL and loads only 1 species row
    recorded.length = 0;
    const corvina = service.search({ q: 'corvina' });
    expect(corvina.count).toBe(1);
    expect(corvina.results[0].species.id).toBe('meagre');
    const corvinaHydrate = recorded.filter((r) => r.sql.includes('SELECT * FROM fish_species WHERE id IN'));
    expect(corvinaHydrate).toHaveLength(1);
    expect(corvinaHydrate[0].rowsReturned).toBe(1);

    // 4. Transliteration query ("lubina") filters inside SQL and loads only 1 species row
    recorded.length = 0;
    const lubina = service.search({ q: 'lubina' });
    expect(lubina.count).toBe(1);
    expect(lubina.results[0].species.id).toBe('sea-bass');
    expect(lubina.results[0].match.kind).toBe('TRANSLITERATION');
    const lubinaHydrate = recorded.filter((r) => r.sql.includes('SELECT * FROM fish_species WHERE id IN'));
    expect(lubinaHydrate).toHaveLength(1);
    expect(lubinaHydrate[0].rowsReturned).toBe(1);
  });

  it('preserves multilingual, Arabizi, phonetic, alias, token-partial, and Arabic article-less recall at scale', () => {
    const service = new LocalEncyclopediaSearchService(db);

    expect(service.search({ q: 'sarrghou' }).results.map((r) => r.species.id)).toContain('white-seabream');
    expect(service.search({ q: 'sarrghou' }).results.find((r) => r.species.id === 'white-seabream')?.match.kind).toBe('TRANSLITERATION');
    expect(service.search({ q: 'sergho' }).results.map((r) => r.species.id)).toContain('white-seabream');
    expect(service.search({ q: 'kourbine' }).results[0].species.id).toBe('meagre');
    expect(service.search({ q: '9arous' }).results.map((r) => r.species.id)).toContain('white-seabream');
    expect(service.search({ q: '7out' }).results.map((r) => r.species.id)).toContain('white-seabream');
    expect(service.search({ q: 'seabass' }).results[0].species.id).toBe('sea-bass');
    expect(service.search({ q: 'haddad' }).results[0].species.id).toBe('two-banded-bream');
    expect(service.search({ q: 'قاروص', lang: 'ar' }).results[0].species.id).toBe('sea-bass');
    expect(service.search({ q: 'Morone labrax' }).results[0].match.kind).toBe('EXACT_SYNONYM');
    expect(service.search({ q: 'Diplodus sp.' }).ambiguous).toBe(true);
    expect(service.search({ q: 'Diplodus sp.' }).results.map((r) => r.species.id)).toEqual([
      'two-banded-bream',
      'white-seabream',
    ]);
    expect(service.search({ q: 'Deko42' }).count).toBe(1);
    expect(service.search({ q: 'Deko42' }).results[0].species.id).toBe('decoy-sp-42');

    // Unpublished statuses remain completely hidden across the 150+ row catalog
    for (const secret of ['PendingFishToken', 'ApprovedFishToken', 'RejectedFishToken', 'DuplicateFishToken', 'WithdrawnFishToken']) {
      expect(service.search({ q: secret }).count).toBe(0);
    }
  });
});

describe('ENC-02-R2: Secondary SQL scan audit, covering indexes, and large catalog guarantees', () => {
  let db: DatabaseType;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    setDatabaseForTesting(db);
    seedPublishedTaxonomyNames(db);

    // Build a realistic large catalog: 2,000 published species, 6,000 published names,
    // and 4,000 unpublished PENDING_REVIEW names (10,000 taxonomy_candidate_names total).
    const insFs = db.prepare(
      `INSERT INTO fish_species (
        id, common_name, scientific_name, moroccan_name, category, preferred_bait,
        optimal_tide, optimal_water_temp_min, optimal_water_temp_max, optimal_wind_max_kmh,
        description, min_legal_size_cm
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insTc = db.prepare(
      `INSERT INTO taxonomy_candidates (
        id, status, canonical_scientific_name, scientific_name_key, published_species_id,
        published_at_utc, created_at_utc, updated_at_utc
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insTcn = db.prepare(
      `INSERT INTO taxonomy_candidate_names (
        id, candidate_id, name_type, language_tag, script, raw_name, normalized_name,
        search_key, translit_key, provenance_origin, created_at_utc
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const descPadding = 'Published catalog record for ENC-02-R2 covering-index scan audit and determinism verification.';

    db.transaction(() => {
      for (let i = 0; i < 2000; i++) {
        const id = `bulk-sp-${i}`;
        const category = i % 3 === 0 ? 'rock' : i % 3 === 1 ? 'beach' : 'pelagic';
        insFs.run(
          id,
          `Bulk Reef Fish ${i}`,
          `Bulkgenus${i} epitheton${i}`,
          `Bulklocal${i}`,
          category,
          '["Sardine"]',
          'Rising',
          15,
          22,
          25,
          descPadding,
          20
        );
        insTc.run(`bulk-tc-pub-${i}`, 'PUBLISHED', `Bulkgenus${i} epitheton${i}`, `bulkgenus${i} epitheton${i}`, id, TS, TS, TS);
        insTcn.run(`bulk-tcn-1-${i}`, `bulk-tc-pub-${i}`, 'VERNACULAR', 'ary-Latn', 'LATN', `Bulklocal${i}`, `bulklocal${i}`, `bulklocal${i}`, `bulklukal${i}`, 'EDITORIAL_CURATED', TS);
        insTcn.run(`bulk-tcn-2-${i}`, `bulk-tc-pub-${i}`, 'VERNACULAR', 'fr', 'LATN', `Poisson Atlantique ${i}`, `poisson atlantique ${i}`, `poisson atlantique ${i}`, null, 'EDITORIAL_CURATED', TS);
        insTcn.run(`bulk-tcn-3-${i}`, `bulk-tc-pub-${i}`, 'VERNACULAR', 'ar', 'ARAB', `سمكة البحر ${i}`, `سمكة البحر ${i}`, `سمكه البحر ${i}`, null, 'EDITORIAL_CURATED', TS);
      }

      for (let i = 0; i < 4000; i++) {
        insTc.run(`bulk-tc-pend-${i}`, 'PENDING_REVIEW', `Hiddenus secret${i}`, `hiddenus secret${i}`, null, null, TS, TS);
        insTcn.run(`bulk-tcn-pend-${i}`, `bulk-tc-pend-${i}`, 'VERNACULAR', 'ary-Latn', 'LATN', `HiddenBulkToken${i}`, `hiddenbulktoken${i}`, `hiddenbulktoken${i}`, `hiddenbulktoken${i}`, 'EXTERNAL_SOURCE', TS);
      }
    })();

    db.exec('ANALYZE');
  });

  afterEach(() => {
    closeDatabase();
  });

  it('uses covering indexes in secondary taxonomy and category-scoped fish_species queries', () => {
    // 1. Secondary taxonomy token query with lang='all' uses published index + covering index
    const tcnAll = buildFilteredTaxonomyTokenQuery(__compileSearchQueryForTesting({ q: 'seabass' }), ['sea-bass']);
    expect(tcnAll).not.toBeNull();
    const tcnAllPlan = explainDetails(db, tcnAll!.sql, tcnAll!.params).join('\n');
    expect(tcnAllPlan).toContain('uq_taxonomy_candidates_active_published_species');
    expect(tcnAllPlan).toContain('COVERING INDEX idx_tcn_candidate_lang_search_key');
    expect(tcnAllPlan).not.toMatch(/\bSCAN (?:tcn|taxonomy_candidate_names)\b/);

    // 2. Secondary taxonomy token query with lang='ar' constrains language_tag inside the covering index
    const tcnAr = buildFilteredTaxonomyTokenQuery(__compileSearchQueryForTesting({ q: 'قاروص', lang: 'ar' }), []);
    expect(tcnAr).not.toBeNull();
    const tcnArPlan = explainDetails(db, tcnAr!.sql, tcnAr!.params).join('\n');
    expect(tcnArPlan).toContain('uq_taxonomy_candidates_active_published_species');
    expect(tcnArPlan).toContain('COVERING INDEX idx_tcn_candidate_lang_search_key (candidate_id=? AND language_tag=?)');

    // 3. Secondary taxonomy token query with lang='fr' AND category='rock' is 100% covering across all 3 tables
    const tcnFrRock = buildFilteredTaxonomyTokenQuery(
      __compileSearchQueryForTesting({ q: 'atlantique 1422', lang: 'fr', category: 'rock' }),
      []
    );
    expect(tcnFrRock).not.toBeNull();
    const tcnFrRockPlan = explainDetails(db, tcnFrRock!.sql, tcnFrRock!.params).join('\n');
    expect(tcnFrRockPlan).toContain('COVERING INDEX idx_tcn_candidate_lang_search_key (candidate_id=? AND language_tag=?)');
    expect(tcnFrRockPlan).toContain('COVERING INDEX idx_fish_species_category_names (category=? AND id=?)');

    // 4. Secondary fish_species token query with category uses covering index seek (category=?)
    const fsRock = buildFilteredFishSpeciesTokenQuery(
      __compileSearchQueryForTesting({ q: 'corvina', category: 'beach' }),
      []
    );
    expect(fsRock).not.toBeNull();
    const fsRockPlan = explainDetails(db, fsRock!.sql, fsRock!.params).join('\n');
    expect(fsRockPlan).toContain('COVERING INDEX idx_fish_species_category_names (category=?)');
    expect(fsRockPlan).not.toMatch(/\bSCAN fish_species\b/);

    // 5. Phase 1 pruning reduces redundant UNION branches on Latin transliteration queries
    const loubinaPhase1 = buildIndexedFishSpeciesQuery(__compileSearchQueryForTesting({ q: 'loubina' }));
    expect(loubinaPhase1).not.toBeNull();
    const unionCount = (loubinaPhase1!.sql.match(/\bUNION\b/g) ?? []).length;
    expect(unionCount).toBeLessThanOrEqual(15);
  });

  it('prevents mid-word false-positive SQL candidate hydrations via word-boundary predicates', () => {
    const hydratedCounts: number[] = [];
    const originalPrepare = db.prepare.bind(db);

    const spyingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = originalPrepare(sql);
            return new Proxy(stmt, {
              get(sTarget, sProp) {
                if (sProp === 'all') {
                  return (...args: unknown[]) => {
                    const rows = sTarget.all(...args) as unknown[];
                    if (sql.includes('SELECT * FROM fish_species WHERE id IN')) {
                      hydratedCounts.push(rows.length);
                    }
                    return rows;
                  };
                }
                const value = Reflect.get(sTarget, sProp, sTarget);
                return typeof value === 'function' ? value.bind(sTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as DatabaseType;

    const service = new LocalEncyclopediaSearchService(spyingDb);

    // Mid-word substrings ("ass" in "Seabass", "ina" in "Loubina"/"Corvina", "tlantique" in "Atlantique")
    // MUST be rejected inside SQLite with zero hydrated fish_species rows.
    for (const midWord of ['ass', 'ina', 'tlantique', 'HiddenBulkToken42']) {
      hydratedCounts.length = 0;
      const res = service.search({ q: midWord });
      expect(res.count).toBe(0);
      expect(res.results).toEqual([]);
      expect(hydratedCounts).toEqual([]);
    }
  });

  it('preserves exact, partial, alias, Arabic, Darija, deterministic ranking, and unpublished isolation at 10k-name scale', () => {
    const service = new LocalEncyclopediaSearchService(db);

    // Alias & token-partial matches across 2,000+ species
    expect(service.search({ q: 'loup de mer' }).results[0].species.id).toBe('sea-bass');
    expect(service.search({ q: 'corvina' }).results[0].species.id).toBe('meagre');
    expect(service.search({ q: 'seabass' }).results[0].species.id).toBe('sea-bass');
    expect(service.search({ q: 'haddad' }).results[0].species.id).toBe('two-banded-bream');

    // Multi-word non-prefix French & Arabic tokens inside published taxonomy_candidate_names
    const frRes = service.search({ q: 'atlantique 1422', lang: 'fr', category: 'rock' });
    expect(frRes.count).toBe(1);
    expect(frRes.results[0].species.id).toBe('bulk-sp-1422');

    const arArticleLess = service.search({ q: 'سمكة بحر 1422', lang: 'ar' });
    expect(arArticleLess.count).toBe(1);
    expect(arArticleLess.results[0].species.id).toBe('bulk-sp-1422');

    const arWithAl = service.search({ q: 'قاروص', lang: 'ar' });
    expect(arWithAl.results[0].species.id).toBe('sea-bass');

    // Exact / scientific / synonym / translit / open nomenclature
    expect(service.search({ q: 'Dicentrarchus labrax (Linnaeus, 1758)', lang: 'la-x-taxon' }).results[0].match.kind).toBe('EXACT_SCIENTIFIC');
    expect(service.search({ q: 'Morone labrax' }).results[0].match.kind).toBe('EXACT_SYNONYM');
    expect(service.search({ q: 'lubina' }).results[0].match.kind).toBe('TRANSLITERATION');

    const sar = service.search({ q: 'Sar' });
    expect(sar.ambiguous).toBe(true);
    expect(sar.results.map((r) => r.species.id)).toEqual([
      'two-banded-bream',
      'white-seabream',
      'atlantic-bonito',
    ]);

    // Zero leakage from 4,000 unpublished PENDING_REVIEW candidates and all 5 blocked statuses
    for (const secret of [
      'PendingFishToken',
      'ApprovedFishToken',
      'RejectedFishToken',
      'DuplicateFishToken',
      'WithdrawnFishToken',
      'HiddenBulkToken0',
      'HiddenBulkToken3999',
    ]) {
      expect(service.search({ q: secret }).count).toBe(0);
    }
  });
});
