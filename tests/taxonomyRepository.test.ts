import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import { closeDatabase, setDatabaseForTesting } from '../src/data/database';
import { TaxonomyRepository } from '../src/data/taxonomyRepository';
import { PersistedDataCorruptionError } from '../src/utils/persistedJson';

const TS = '2026-12-31T10:30:00.000Z';
const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);

describe('TaxonomyRepository (ENC-02)', () => {
  let db: DatabaseType;
  let repo: TaxonomyRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    setDatabaseForTesting(db);
    repo = new TaxonomyRepository(db);
  });

  afterEach(() => {
    closeDatabase();
  });

  it('lists seeded institutional sources and keeps FishBase disabled & non-commercial', () => {
    const sources = repo.listSources();
    expect(sources.map((s) => s.id)).toEqual(['fao-asfis', 'fishbase', 'worms']);

    const fishbase = repo.getSourceById('fishbase');
    expect(fishbase).not.toBeNull();
    expect(fishbase?.isEnabled).toBe(false);
    expect(fishbase?.commercialUseAllowed).toBe(false);
    expect(fishbase?.providerKind).toBe('BATCH_PARQUET');

    const worms = repo.getSourceById('worms');
    expect(worms?.providerKind).toBe('REST_API');
    expect(worms?.commercialUseAllowed).toBe(true);
    expect(repo.getSourceById('nonexistent')).toBeNull();
  });

  it('creates, retrieves, and filters candidates deterministically', () => {
    const c1 = repo.createCandidate({
      canonicalScientificName: 'Dicentrarchus labrax',
      scientificNameKey: 'dicentrarchus labrax',
      scientificAuthority: '(Linnaeus, 1758)',
      taxonomicRank: 'Species',
      taxonomicStatus: 'ACCEPTED',
      primarySourceId: 'worms',
      primaryExternalId: '126975',
      classification: { kingdom: 'Animalia', family: 'Moronidae', genus: 'Dicentrarchus' },
      environmentFlags: { isMarine: true, isBrackish: true, isFreshwater: false, isExtinct: false },
      matchScore: 92,
      matchBreakdown: { finalScore: 92 },
      hasProviderConflict: false,
      conflictFlags: [],
      createdAtUtc: TS,
      updatedAtUtc: TS,
    });

    const c2 = repo.createCandidate({
      canonicalScientificName: 'Diplodus sargus',
      scientificNameKey: 'diplodus sargus',
      primarySourceId: 'fao-asfis',
      primaryExternalId: 'SWA',
      matchScore: 65,
      hasProviderConflict: true,
      conflictFlags: ['STATUS_DISAGREEMENT'],
      createdAtUtc: TS,
      updatedAtUtc: TS,
    });

    expect(repo.getCandidateById(c1.id)?.classification?.family).toBe('Moronidae');
    expect(repo.getCandidateById('missing')).toBeNull();

    // Default queue ordering puts provider conflicts first
    const all = repo.listCandidates();
    expect(all.total).toBe(2);
    expect(all.candidates.map((c) => c.id)).toEqual([c2.id, c1.id]);

    const conflictsOnly = repo.listCandidates({ hasProviderConflict: true });
    expect(conflictsOnly.total).toBe(1);
    expect(conflictsOnly.candidates[0].id).toBe(c2.id);

    const highScore = repo.listCandidates({ minScore: 80, primarySourceId: 'worms' });
    expect(highScore.total).toBe(1);
    expect(highScore.candidates[0].id).toBe(c1.id);

    const bySciKey = repo.listCandidates({ scientificNameKey: 'diplodus sargus' });
    expect(bySciKey.total).toBe(1);
    expect(bySciKey.candidates[0].id).toBe(c2.id);
  });

  it('creates candidate, names, and initial CREATED audit event atomically', () => {
    const result = repo.createCandidateWithAudit({
      candidate: {
        canonicalScientificName: 'Argyrosomus regius',
        scientificNameKey: 'argyrosomus regius',
        taxonomicStatus: 'ACCEPTED',
        primarySourceId: 'worms',
        primaryExternalId: '127007',
        createdAtUtc: TS,
        updatedAtUtc: TS,
      },
      names: [
        {
          nameType: 'VERNACULAR',
          languageTag: 'fr',
          script: 'LATN',
          rawName: 'Courbine',
          normalizedName: 'courbine',
          searchKey: 'courbine',
          isPreferred: true,
          provenanceOrigin: 'EDITORIAL_CURATED',
        },
        {
          nameType: 'VERNACULAR',
          languageTag: 'ary-Latn',
          script: 'LATN',
          rawName: 'Kourbina',
          normalizedName: 'kourbina',
          searchKey: 'kourbina',
          translitKey: 'kurbina',
          provenanceOrigin: 'EDITORIAL_CURATED',
        },
      ],
      actorType: 'SYSTEM_INGEST',
      note: 'Imported from test fixture',
      metadata: { origin: 'unit-test' },
    });

    expect(result.candidate.status).toBe('PENDING_REVIEW');
    expect(result.names).toHaveLength(2);
    expect(result.event.eventType).toBe('CREATED');
    expect(result.event.fromStatus).toBeNull();
    expect(result.event.toStatus).toBe('PENDING_REVIEW');

    // Rolls back candidate and names if audit event fails (e.g., ADMIN_USER without actorUserId)
    expect(() =>
      repo.createCandidateWithAudit({
        candidate: {
          canonicalScientificName: 'Sarda sarda',
          scientificNameKey: 'sarda sarda',
          createdAtUtc: TS,
          updatedAtUtc: TS,
        },
        names: [
          {
            nameType: 'VERNACULAR',
            languageTag: 'ary-Latn',
            script: 'LATN',
            rawName: 'Balamit',
            normalizedName: 'balamit',
            searchKey: 'balamit',
            provenanceOrigin: 'EDITORIAL_CURATED',
          },
        ],
        actorType: 'ADMIN_USER',
        actorUserId: null,
      })
    ).toThrow();

    expect(repo.listCandidates({ scientificNameKey: 'sarda sarda' }).total).toBe(0);
  });

  it('manages candidate names and allows distinct candidates to share an ambiguous vernacular name', () => {
    const c1 = repo.createCandidate({
      canonicalScientificName: 'Diplodus sargus',
      scientificNameKey: 'diplodus sargus',
      createdAtUtc: TS,
      updatedAtUtc: TS,
    });
    const c2 = repo.createCandidate({
      canonicalScientificName: 'Diplodus vulgaris',
      scientificNameKey: 'diplodus vulgaris',
      createdAtUtc: TS,
      updatedAtUtc: TS,
    });

    const bulk = repo.addCandidateNamesBulk([
      {
        candidateId: c1.id,
        nameType: 'VERNACULAR',
        languageTag: 'ary-Latn',
        script: 'LATN',
        rawName: 'Sar',
        normalizedName: 'sar',
        searchKey: 'sar',
        provenanceOrigin: 'EDITORIAL_CURATED',
        createdAtUtc: TS,
      },
      {
        candidateId: c2.id,
        nameType: 'VERNACULAR',
        languageTag: 'ary-Latn',
        script: 'LATN',
        rawName: 'Sar',
        normalizedName: 'sar',
        searchKey: 'sar',
        provenanceOrigin: 'EDITORIAL_CURATED',
        createdAtUtc: TS,
      },
    ]);

    expect(bulk).toHaveLength(2);
    expect(repo.listCandidateNames(c1.id)).toHaveLength(1);
    expect(repo.listCandidateNames(c2.id)).toHaveLength(1);

    // Duplicate on same candidate fails
    expect(() =>
      repo.addCandidateName({
        candidateId: c1.id,
        nameType: 'VERNACULAR',
        languageTag: 'ary-Latn',
        script: 'LATN',
        rawName: 'Sar',
        normalizedName: 'sar',
        searchKey: 'sar',
        provenanceOrigin: 'EDITORIAL_CURATED',
        createdAtUtc: TS,
      })
    ).toThrow();

    expect(repo.removeCandidateName(bulk[1].id)).toBe(true);
    expect(repo.removeCandidateName(bulk[1].id)).toBe(false);
  });

  it('records external source observations with SHA-256 deduplication and history retention', () => {
    const candidate = repo.createCandidate({
      canonicalScientificName: 'Sparus aurata',
      scientificNameKey: 'sparus aurata',
      createdAtUtc: TS,
      updatedAtUtc: TS,
    });

    const rec1 = repo.recordSourceObservation({
      sourceId: 'worms',
      candidateId: candidate.id,
      externalId: '127067',
      externalLsidOrUri: 'urn:lsid:marinespecies.org:taxname:127067',
      externalStatus: 'accepted',
      externalScientificName: 'Sparus aurata',
      externalAuthority: 'Linnaeus, 1758',
      normalizedPayload: { aphiaId: 127067, status: 'accepted' },
      payloadSha256: SHA_1,
      attributionText: 'WoRMS Editorial Board. AphiaID: 127067.',
      fetchedAtUtc: '2026-12-30T10:00:00.000Z',
    });

    // Exact same hash rejected (deduplicated)
    expect(() =>
      repo.recordSourceObservation({
        sourceId: 'worms',
        candidateId: candidate.id,
        externalId: '127067',
        externalScientificName: 'Sparus aurata',
        normalizedPayload: { aphiaId: 127067, status: 'accepted' },
        payloadSha256: SHA_1,
        attributionText: 'WoRMS Editorial Board. AphiaID: 127067.',
        fetchedAtUtc: TS,
      })
    ).toThrow();

    // Updated payload hash creates a new historical record
    const rec2 = repo.recordSourceObservation({
      sourceId: 'worms',
      candidateId: candidate.id,
      externalId: '127067',
      externalScientificName: 'Sparus aurata',
      normalizedPayload: { aphiaId: 127067, status: 'accepted', rev: 2 },
      payloadSha256: SHA_2,
      attributionText: 'WoRMS Editorial Board. AphiaID: 127067.',
      fetchedAtUtc: TS,
    });

    expect(repo.getSourceRecordById(rec1.id)?.normalizedPayload).toEqual({
      aphiaId: 127067,
      status: 'accepted',
    });
    expect(repo.listSourceRecordsByCandidate(candidate.id).map((r) => r.id)).toEqual([
      rec2.id,
      rec1.id,
    ]);
    expect(repo.listSourceRecordsByExternalId('worms', '127067')).toHaveLength(2);
  });

  it('handles parameterized SQL-injection-like strings safely and preserves audit ordering', () => {
    const injectedName = "Pagrus pagrus'; DROP TABLE taxonomy_sources; --";
    const candidate = repo.createCandidate({
      canonicalScientificName: injectedName,
      scientificNameKey: injectedName.toLowerCase(),
      createdAtUtc: TS,
      updatedAtUtc: TS,
    });

    repo.appendReviewEvent({
      candidateId: candidate.id,
      eventType: 'CREATED',
      fromStatus: null,
      toStatus: 'PENDING_REVIEW',
      actorType: 'SYSTEM_INGEST',
      createdAtUtc: '2026-12-31T10:00:00.000Z',
    });
    repo.appendReviewEvent({
      candidateId: candidate.id,
      eventType: 'RESCORED',
      fromStatus: 'PENDING_REVIEW',
      toStatus: 'PENDING_REVIEW',
      actorType: 'SYSTEM_INGEST',
      createdAtUtc: '2026-12-31T10:05:00.000Z',
    });

    expect(repo.listSources()).toHaveLength(3);
    expect(repo.getCandidateById(candidate.id)?.canonicalScientificName).toBe(injectedName);
    expect(repo.listReviewEventsByCandidate(candidate.id).map((e) => e.eventType)).toEqual([
      'CREATED',
      'RESCORED',
    ]);
  });

  it('exposes only controlled atomic publication and never exposes audit mutation methods', () => {
    const proto = Object.getOwnPropertyNames(TaxonomyRepository.prototype);
    expect(proto.filter((name) => /publish/i.test(name))).toEqual(['publishCandidateAtomically']);
    expect(proto.some((name) => /(update|delete).*event/i.test(name))).toBe(false);
  });

  it('supports escaped text search (q) across candidate names and scientific keys', () => {
    const c1 = repo.createCandidateWithAudit({
      candidate: {
        canonicalScientificName: 'Sparus aurata',
        scientificNameKey: 'sparus aurata',
        primarySourceId: 'worms',
        primaryExternalId: '127067',
        createdAtUtc: TS,
        updatedAtUtc: TS,
      },
      names: [
        {
          nameType: 'VERNACULAR',
          languageTag: 'ary-Latn',
          script: 'LATN',
          rawName: 'Dorade_100%',
          normalizedName: 'dorade_100%',
          searchKey: 'dorade_100%',
          provenanceOrigin: 'EDITORIAL_CURATED',
        },
      ],
      actorType: 'SYSTEM_INGEST',
    });

    repo.createCandidate({
      canonicalScientificName: 'Diplodus vulgaris',
      scientificNameKey: 'diplodus vulgaris',
      primarySourceId: 'worms',
      primaryExternalId: '127053',
      createdAtUtc: TS,
      updatedAtUtc: TS,
    });

    expect(repo.listCandidates({ q: 'dorade_100%' }).candidates.map((c) => c.id)).toEqual([
      c1.candidate.id,
    ]);
    expect(repo.listCandidates({ q: '100%' }).total).toBe(1);
    expect(repo.listCandidates({ q: '_____' }).total).toBe(0);
    expect(repo.listCandidates({ q: '127067' }).candidates.map((c) => c.id)).toEqual([
      c1.candidate.id,
    ]);
  });

  it('enforces optimistic locking on transitionCandidateStatusAtomic and rolls back failed publish', () => {
    db.prepare(
      `INSERT INTO users (id, email, password_hash, name, role, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run('admin-1', 'admin-1@example.com', 'hash', 'Admin One', 'ADMIN', TS);

    const created = repo.createCandidateWithAudit({
      candidate: {
        canonicalScientificName: 'Dentex dentex',
        scientificNameKey: 'dentex dentex',
        primarySourceId: 'worms',
        primaryExternalId: '127050',
        createdAtUtc: TS,
        updatedAtUtc: TS,
      },
      actorType: 'SYSTEM_INGEST',
    });

    // Wrong version returns null and leaves row untouched
    expect(
      repo.transitionCandidateStatusAtomic({
        candidateId: created.candidate.id,
        fromStatus: 'PENDING_REVIEW',
        toStatus: 'APPROVED',
        expectedVersion: 99,
        eventType: 'APPROVED',
        actorUserId: 'admin-1',
        actorRoleSnapshot: 'ADMIN',
      })
    ).toBeNull();

    const approved = repo.transitionCandidateStatusAtomic({
      candidateId: created.candidate.id,
      fromStatus: 'PENDING_REVIEW',
      toStatus: 'APPROVED',
      expectedVersion: 1,
      eventType: 'APPROVED',
      actorUserId: 'admin-1',
      actorRoleSnapshot: 'ADMIN',
      note: 'Validated by curator',
    });
    expect(approved).not.toBeNull();
    expect(approved?.candidate.status).toBe('APPROVED');
    expect(approved?.candidate.rowVersion).toBe(2);

    // Force an audit insert failure via temporary trigger to verify full rollback of fish_species
    db.exec(`
      CREATE TRIGGER tmp_fail_publish_audit
      BEFORE INSERT ON taxonomy_review_events
      WHEN NEW.event_type = 'PUBLISHED'
      BEGIN
        SELECT RAISE(ABORT, 'SIMULATED_AUDIT_FAILURE');
      END;
    `);

    expect(() =>
      repo.publishCandidateAtomically({
        candidateId: created.candidate.id,
        expectedVersion: 2,
        speciesId: 'dentex-dentex-rollback-test',
        fishingProfile: {
          commonName: 'Denti commun',
          category: 'rock',
          preferredBait: ['Calmar'],
          optimalTide: 'Rising',
          optimalWaterTempMin: 16,
          optimalWaterTempMax: 22,
          optimalWindMaxKmh: 20,
          description: 'Espèce de roche méditerranéenne et atlantique.',
        },
        actorUserId: 'admin-1',
        actorRoleSnapshot: 'ADMIN',
      })
    ).toThrow(/SIMULATED_AUDIT_FAILURE/);

    db.exec('DROP TRIGGER tmp_fail_publish_audit;');

    expect(repo.speciesExistsById('dentex-dentex-rollback-test')).toBe(false);
    expect(repo.getCandidateById(created.candidate.id)?.status).toBe('APPROVED');
    expect(repo.getCandidateById(created.candidate.id)?.publishedSpeciesId).toBeNull();
    expect(repo.listReviewEventsByCandidate(created.candidate.id)).toHaveLength(2);
  });

  it('throws PersistedDataCorruptionError cleanly when persisted JSON fails structural expectation', () => {
    const candidate = repo.createCandidate({
      canonicalScientificName: 'Dentex gibbosus',
      scientificNameKey: 'dentex gibbosus',
      createdAtUtc: TS,
      updatedAtUtc: TS,
    });

    // Replace trigger-allowed JSON object with JSON array directly via non-null valid text isn't allowed
    // by CHECK, so verify repository throws PersistedDataCorruptionError if conflict_flags_json has non-string items
    db.prepare('UPDATE taxonomy_candidates SET conflict_flags_json = ? WHERE id = ?').run(
      '[123]',
      candidate.id
    );

    expect(() => repo.getCandidateById(candidate.id)).toThrow(PersistedDataCorruptionError);
  });
});
