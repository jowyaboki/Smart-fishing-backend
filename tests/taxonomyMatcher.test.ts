import { describe, it, expect } from 'vitest';
import type { ProviderTaxonObservation } from '../src/services/encyclopedia/providers/taxonomyProviderTypes';
import {
  TAXONOMY_MATCH_SCORE_VERSION,
  evaluateTaxonMatch,
} from '../src/services/encyclopedia/taxonomyMatcher';

function makeObs(overrides: Partial<ProviderTaxonObservation> = {}): ProviderTaxonObservation {
  return {
    sourceId: 'worms',
    externalId: '126975',
    externalLsidOrUri: 'urn:lsid:marinespecies.org:taxname:126975',
    validExternalId: '126975',
    externalStatusRaw: 'accepted',
    taxonomicStatus: 'ACCEPTED',
    unacceptReason: null,
    scientificName: 'Dicentrarchus labrax',
    scientificAuthority: '(Linnaeus, 1758)',
    acceptedScientificName: 'Dicentrarchus labrax',
    acceptedAuthority: '(Linnaeus, 1758)',
    taxonomicRank: 'Species',
    classification: {
      kingdom: 'Animalia',
      phylum: 'Chordata',
      class: 'Teleostei',
      order: 'Moroniformes',
      family: 'Moronidae',
      genus: 'Dicentrarchus',
    },
    environmentFlags: {
      isMarine: true,
      isBrackish: true,
      isFreshwater: false,
      isTerrestrial: false,
      isExtinct: false,
    },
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
        rawName: 'European seabass',
        languageTag: 'en',
        languageCodeRaw: 'eng',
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
    attributionText: 'WoRMS',
    referenceUrl: 'https://www.marinespecies.org/aphia.php?p=taxdetails&id=126975',
    sourceModifiedAt: null,
    snapshotVersion: null,
    fetchedAtUtc: '2026-01-01T00:00:00.000Z',
    expiresAtUtc: '2026-01-02T00:00:00.000Z',
    isStale: false,
    fromCache: 'NONE',
    payloadSha256: 'abc123',
    certainty: {
      authority: 'VERIFIED',
      taxonomicStatus: 'VERIFIED',
      classification: 'VERIFIED',
      environmentFlags: 'VERIFIED',
      vernaculars: 'VERIFIED',
    },
    normalizedPayload: {},
    ...overrides,
  };
}

describe('taxonomyMatcher deterministic explainable scoring', () => {
  it('computes high STRONG_MATCH score for concordant WoRMS + FAO ASFIS observations with autoDecisionAllowed = false', () => {
    const wormsObs = makeObs();
    const asfisObs = makeObs({
      sourceId: 'fao-asfis',
      externalId: 'BSS',
      validExternalId: null,
      taxonomicStatus: 'UNKNOWN',
      externalStatusRaw: null,
      environmentFlags: null,
    });

    const result = evaluateTaxonMatch({
      query: '126975',
      queryType: 'external_id',
      externalSource: 'worms',
      observations: [wormsObs, asfisObs],
    });

    expect(result.breakdown.scoreVersion).toBe(TAXONOMY_MATCH_SCORE_VERSION);
    expect(result.breakdown.autoDecisionAllowed).toBe(false);
    expect(result.breakdown.components.external_id_match.score).toBe(30);
    expect(result.breakdown.components.scientific_name_match.score).toBe(25);
    expect(result.breakdown.components.taxonomic_status_score.score).toBe(10);
    expect(result.breakdown.components.classification_match.score).toBe(15);
    expect(result.breakdown.components.cross_source_concordance.score).toBe(10);
    expect(result.score).toBeGreaterThanOrEqual(80);
    expect(result.alignmentBand).toBe('STRONG_MATCH');
    expect(result.hasProviderConflict).toBe(false);
    expect(result.conflictFlags).toEqual([]);
  });

  it('applies exact penalties for taxonomic status conflict, family conflict, and divergent names', () => {
    const obsA = makeObs({
      sourceId: 'worms',
      externalId: '100',
      taxonomicStatus: 'ACCEPTED',
      scientificName: 'Dicentrarchus labrax',
      acceptedScientificName: 'Dicentrarchus labrax',
      classification: { family: 'Moronidae', order: 'Moroniformes', genus: 'Dicentrarchus' },
      scientificAuthority: 'Linnaeus, 1758',
    });
    const obsB = makeObs({
      sourceId: 'fao-asfis',
      externalId: 'XYZ',
      taxonomicStatus: 'SYNONYM',
      scientificName: 'Morone labrax',
      acceptedScientificName: 'Other species',
      classification: { family: 'Serranidae', order: 'Perciformes', genus: 'Morone' },
      scientificAuthority: 'Different, 1900',
    });

    const result = evaluateTaxonMatch({
      query: 'Dicentrarchus labrax',
      queryType: 'scientific',
      observations: [obsA, obsB],
    });

    const penaltyCodes = result.breakdown.penalties.map((p) => p.code);
    expect(penaltyCodes).toContain('CONFLICT_TAXONOMIC_STATUS');
    expect(penaltyCodes).toContain('CONFLICT_CLASSIFICATION_FAMILY');
    expect(penaltyCodes).toContain('CONFLICT_SCIENTIFIC_NAME');
    expect(result.conflictFlags).toContain('STATUS_DISAGREEMENT');
    expect(result.conflictFlags).toContain('SYNONYM_CHAIN_MISMATCH');
    expect(result.conflictFlags).toContain('CLASSIFICATION_DIVERGENCE');
    expect(result.conflictFlags).toContain('AUTHORITY_MISMATCH');
    expect(result.hasProviderConflict).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThan(60);
  });

  it('applies non-marine/extinct penalty and vernacular homonym collision penalty, clamped >= 0', () => {
    const obsA = makeObs({
      sourceId: 'worms',
      externalId: '1',
      scientificName: 'Species alpha',
      environmentFlags: { isMarine: false, isExtinct: true },
      vernaculars: [
        { rawName: 'Pageot', languageTag: 'fr', languageCodeRaw: 'fra', script: 'LATN', regionScope: null, isPreferred: false },
      ],
    });
    const obsB = makeObs({
      sourceId: 'fao-asfis',
      externalId: '2',
      scientificName: 'Species beta',
      environmentFlags: { isMarine: true, isExtinct: false },
      vernaculars: [
        { rawName: 'Pageot', languageTag: 'fr', languageCodeRaw: 'fra', script: 'LATN', regionScope: null, isPreferred: false },
      ],
    });

    const result = evaluateTaxonMatch({
      query: 'Pageot',
      queryType: 'vernacular',
      observations: [obsA, obsB],
      localContext: {
        existingSpeciesCountByScientificKey: 0,
        existingCandidateIdsByExternalId: [],
        existingCandidateIdsByScientificKey: [],
        vernacularCollisionSpeciesCount: 2,
      },
    });

    const penaltyCodes = result.breakdown.penalties.map((p) => p.code);
    expect(penaltyCodes).toContain('NON_MARINE_OR_EXTINCT_FLAG');
    expect(penaltyCodes).toContain('AMBIGUOUS_VERNACULAR_COLLISION');
    expect(result.conflictFlags).toContain('ENVIRONMENT_FLAG_CONFLICT');
    expect(result.conflictFlags).toContain('VERNACULAR_HOMONYM_CONFLICT');
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThanOrEqual(100);
  });

  it('marks STALE_SOURCE_RECORD without falsely flagging provider conflict', () => {
    const result = evaluateTaxonMatch({
      query: '126975',
      queryType: 'external_id',
      externalSource: 'worms',
      observations: [makeObs({ isStale: true })],
    });

    expect(result.conflictFlags).toEqual(['STALE_SOURCE_RECORD']);
    expect(result.hasProviderConflict).toBe(false);
  });

  it('is strictly deterministic across repeated invocations', () => {
    const input = {
      query: 'Dicentrarchus labrax',
      queryType: 'scientific' as const,
      observations: [makeObs()],
    };
    expect(evaluateTaxonMatch(input)).toEqual(evaluateTaxonMatch(input));
  });
});
