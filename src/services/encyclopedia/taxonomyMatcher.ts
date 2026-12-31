import type {
  TaxonomicStatus,
  TaxonomyClassification,
  TaxonomyEnvironmentFlags,
} from '../../domain/taxonomyModels';
import {
  normalizeMultilingualName,
  normalizeScientificName,
} from './nameNormalization';
import type {
  ActiveDiscoverySourceId,
  ProviderTaxonObservation,
  TaxonomyDiscoveryQueryType,
} from './providers/taxonomyProviderTypes';

export const TAXONOMY_MATCH_SCORE_VERSION = '1.0.0' as const;

export type MatchAlignmentBand =
  | 'STRONG_MATCH'
  | 'PROBABLE_MATCH'
  | 'WEAK_MATCH'
  | 'LOW_OR_CONFLICT';

export type TaxonomyConflictFlag =
  | 'STATUS_DISAGREEMENT'
  | 'SYNONYM_CHAIN_MISMATCH'
  | 'CLASSIFICATION_DIVERGENCE'
  | 'AUTHORITY_MISMATCH'
  | 'ENVIRONMENT_FLAG_CONFLICT'
  | 'VERNACULAR_HOMONYM_CONFLICT'
  | 'STALE_SOURCE_RECORD';

export type TaxonomyPenaltyCode =
  | 'CONFLICT_TAXONOMIC_STATUS'
  | 'CONFLICT_CLASSIFICATION_FAMILY'
  | 'CONFLICT_SCIENTIFIC_NAME'
  | 'NON_MARINE_OR_EXTINCT_FLAG'
  | 'AMBIGUOUS_VERNACULAR_COLLISION';

export interface ScoreComponentDetail {
  score: number;
  maxScore: number;
  reason: string;
}

export interface ScorePenaltyDetail {
  code: TaxonomyPenaltyCode;
  penalty: number;
  reason: string;
}

export interface MatchBreakdown {
  scoreVersion: typeof TAXONOMY_MATCH_SCORE_VERSION;
  components: {
    external_id_match: ScoreComponentDetail;
    scientific_name_match: ScoreComponentDetail;
    taxonomic_status_score: ScoreComponentDetail;
    classification_match: ScoreComponentDetail;
    vernacular_match: ScoreComponentDetail;
    cross_source_concordance: ScoreComponentDetail;
  };
  penalties: ScorePenaltyDetail[];
  rawScore: number;
  totalPenalty: number;
  finalScore: number;
  alignmentBand: MatchAlignmentBand;
  conflictFlags: TaxonomyConflictFlag[];
  hasProviderConflict: boolean;
  sourceIds: ActiveDiscoverySourceId[];
  autoDecisionAllowed: false;
}

export interface LocalReferenceContext {
  existingSpeciesCountByScientificKey: number;
  existingCandidateIdsByExternalId: string[];
  existingCandidateIdsByScientificKey: string[];
  vernacularCollisionSpeciesCount: number;
  referenceClassification?: TaxonomyClassification | null;
}

export interface MatchEvaluationInput {
  query: string;
  queryType: TaxonomyDiscoveryQueryType;
  externalSource?: ActiveDiscoverySourceId;
  observations: readonly ProviderTaxonObservation[];
  localContext?: LocalReferenceContext;
}

export interface MatchEvaluationResult {
  score: number;
  alignmentBand: MatchAlignmentBand;
  hasProviderConflict: boolean;
  conflictFlags: TaxonomyConflictFlag[];
  breakdown: MatchBreakdown;
}

function normalizeToken(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase().replace(/\s+/g, ' ');
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeAuthority(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[(),.]/g, '')
    .replace(/\s+/g, ' ');
  return cleaned.length > 0 ? cleaned : null;
}

function getAlignmentBand(score: number): MatchAlignmentBand {
  if (score >= 80) return 'STRONG_MATCH';
  if (score >= 60) return 'PROBABLE_MATCH';
  if (score >= 35) return 'WEAK_MATCH';
  return 'LOW_OR_CONFLICT';
}

function computeExternalIdComponent(
  input: MatchEvaluationInput,
  observations: readonly ProviderTaxonObservation[]
): ScoreComponentDetail {
  const maxScore = 30;
  const normalizedQuery = input.query.trim().toLowerCase();

  if (input.queryType === 'external_id') {
    const matched = observations.some(
      (obs) =>
        (!input.externalSource || obs.sourceId === input.externalSource) &&
        obs.externalId.trim().toLowerCase() === normalizedQuery
    );
    if (matched) {
      return {
        score: 30,
        maxScore,
        reason: 'Exact external identifier match from requested source',
      };
    }
    return {
      score: 0,
      maxScore,
      reason: 'Requested external identifier did not match returned observations',
    };
  }

  if ((input.localContext?.existingCandidateIdsByExternalId.length ?? 0) > 0) {
    return {
      score: 30,
      maxScore,
      reason: 'Matches existing candidate primary external identifier',
    };
  }

  if (observations.some((obs) => Boolean(obs.validExternalId))) {
    return {
      score: 12,
      maxScore,
      reason: 'Observation includes authoritative valid external identifier pointer',
    };
  }

  return {
    score: 0,
    maxScore,
    reason: 'No direct external identifier correspondence',
  };
}

function computeScientificNameComponent(
  input: MatchEvaluationInput,
  observations: readonly ProviderTaxonObservation[]
): { component: ScoreComponentDetail; nameConflict: boolean } {
  const maxScore = 25;
  const distinctKeys = new Set<string>();
  const queryNorm =
    input.queryType === 'scientific' ? normalizeScientificName(input.query) : null;

  for (const obs of observations) {
    const obsNorm = normalizeScientificName(obs.scientificName);
    if (obsNorm.scientificNameKey) {
      distinctKeys.add(obsNorm.scientificNameKey);
    }
  }

  const nameConflict = distinctKeys.size > 1;

  if (input.queryType === 'scientific' && queryNorm?.scientificNameKey) {
    if (queryNorm.isOpenNomenclature) {
      return {
        component: {
          score: 8,
          maxScore,
          reason: 'Open nomenclature query (sp./spp./cf./aff./nr.) cannot match a species with full certainty',
        },
        nameConflict,
      };
    }

    const exactMatch = observations.some(
      (obs) => normalizeScientificName(obs.scientificName).scientificNameKey === queryNorm.scientificNameKey
    );
    if (exactMatch) {
      return {
        component: {
          score: nameConflict ? 18 : 25,
          maxScore,
          reason: nameConflict
            ? 'Exact normalized scientific name match, though multiple distinct names appear across observations'
            : 'Exact normalized scientific name match',
        },
        nameConflict,
      };
    }

    const acceptedMatch = observations.some(
      (obs) =>
        obs.acceptedScientificName &&
        normalizeScientificName(obs.acceptedScientificName).scientificNameKey ===
          queryNorm.scientificNameKey
    );
    if (acceptedMatch) {
      return {
        component: {
          score: 20,
          maxScore,
          reason: 'Query matches accepted scientific name linked to synonym observation',
        },
        nameConflict,
      };
    }

    const prefixMatch = observations.some((obs) =>
      normalizeScientificName(obs.scientificName).scientificNameKey.startsWith(
        queryNorm.scientificNameKey
      )
    );
    if (prefixMatch) {
      return {
        component: {
          score: 12,
          maxScore,
          reason: 'Partial scientific name prefix match',
        },
        nameConflict,
      };
    }

    return {
      component: {
        score: 0,
        maxScore,
        reason: 'Scientific name did not match query',
      },
      nameConflict,
    };
  }

  // Non-scientific query (external_id / vernacular): score internal scientific consistency
  if (distinctKeys.size === 1) {
    return {
      component: {
        score: 25,
        maxScore,
        reason: 'Consistent normalized scientific name across observations',
      },
      nameConflict: false,
    };
  }

  if (distinctKeys.size > 1) {
    return {
      component: {
        score: 8,
        maxScore,
        reason: 'Multiple distinct normalized scientific names detected across observations',
      },
      nameConflict: true,
    };
  }

  return {
    component: { score: 0, maxScore, reason: 'No scientific name available' },
    nameConflict: false,
  };
}

function computeTaxonomicStatusComponent(
  observations: readonly ProviderTaxonObservation[]
): {
  component: ScoreComponentDetail;
  statusDisagreement: boolean;
  synonymChainMismatch: boolean;
} {
  const maxScore = 10;
  const knownStatuses = new Set<TaxonomicStatus>();
  const acceptedTargets = new Set<string>();

  for (const obs of observations) {
    if (obs.taxonomicStatus !== 'UNKNOWN') {
      knownStatuses.add(obs.taxonomicStatus);
    }
    if (obs.acceptedScientificName) {
      acceptedTargets.add(normalizeScientificName(obs.acceptedScientificName).scientificNameKey);
    } else if (obs.taxonomicStatus === 'ACCEPTED') {
      acceptedTargets.add(normalizeScientificName(obs.scientificName).scientificNameKey);
    }
  }

  const statusDisagreement =
    knownStatuses.has('ACCEPTED') &&
    (knownStatuses.has('SYNONYM') || knownStatuses.has('UNACCEPTED'));

  const synonymChainMismatch = acceptedTargets.size > 1;

  if (knownStatuses.size === 0) {
    return {
      component: {
        score: 4,
        maxScore,
        reason: 'No formal nomenclatural acceptance status provided by source(s)',
      },
      statusDisagreement: false,
      synonymChainMismatch,
    };
  }

  if (statusDisagreement) {
    return {
      component: {
        score: 2,
        maxScore,
        reason: 'Conflicting taxonomic statuses (ACCEPTED vs SYNONYM/UNACCEPTED) across sources',
      },
      statusDisagreement: true,
      synonymChainMismatch,
    };
  }

  if (knownStatuses.has('ACCEPTED')) {
    return {
      component: {
        score: 10,
        maxScore,
        reason: 'Verified ACCEPTED taxonomic status',
      },
      statusDisagreement: false,
      synonymChainMismatch,
    };
  }

  if (knownStatuses.has('SYNONYM')) {
    return {
      component: {
        score: 6,
        maxScore,
        reason: 'Taxon marked as SYNONYM (requires reviewer verification against accepted target)',
      },
      statusDisagreement: false,
      synonymChainMismatch,
    };
  }

  if (knownStatuses.has('TAXON_INQUIRENDUM')) {
    return {
      component: {
        score: 3,
        maxScore,
        reason: 'Uncertain taxonomic status (TAXON_INQUIRENDUM)',
      },
      statusDisagreement: false,
      synonymChainMismatch,
    };
  }

  return {
    component: {
      score: 1,
      maxScore,
      reason: 'Unaccepted taxonomic status',
    },
    statusDisagreement: false,
    synonymChainMismatch,
  };
}

function computeClassificationComponent(
  observations: readonly ProviderTaxonObservation[],
  referenceClassification?: TaxonomyClassification | null
): {
  component: ScoreComponentDetail;
  familyConflict: boolean;
  classificationDivergence: boolean;
} {
  const maxScore = 15;
  const families = new Set<string>();
  const orders = new Set<string>();
  const classes = new Set<string>();
  const genera = new Set<string>();

  const collect = (cls?: TaxonomyClassification | null) => {
    if (!cls) return;
    const f = normalizeToken(cls.family);
    const o = normalizeToken(cls.order);
    const c = normalizeToken(cls.class);
    const g = normalizeToken(cls.genus);
    if (f) families.add(f);
    if (o) orders.add(o);
    if (c) classes.add(c);
    if (g) genera.add(g);
  };

  for (const obs of observations) {
    collect(obs.classification);
  }
  if (referenceClassification) {
    collect(referenceClassification);
  }

  const familyConflict = families.size > 1;
  const classificationDivergence =
    familyConflict || orders.size > 1 || classes.size > 1 || genera.size > 1;

  if (families.size === 0 && orders.size === 0 && genera.size === 0) {
    return {
      component: {
        score: 0,
        maxScore,
        reason: 'No classification hierarchy available',
      },
      familyConflict: false,
      classificationDivergence: false,
    };
  }

  if (familyConflict) {
    return {
      component: {
        score: 3,
        maxScore,
        reason: `Conflicting family assignments detected: ${[...families].sort().join(' vs ')}`,
      },
      familyConflict: true,
      classificationDivergence: true,
    };
  }

  let score = 0;
  const parts: string[] = [];
  if (families.size === 1) {
    score += 7;
    parts.push('family');
  }
  if (orders.size === 1) {
    score += 4;
    parts.push('order');
  }
  if (genera.size === 1) {
    score += 4;
    parts.push('genus');
  }

  if (observations.length >= 2 && !classificationDivergence && score > 0) {
    score = Math.min(maxScore, score);
  } else if (observations.length === 1 && !referenceClassification && score > 0) {
    // Single uncorroborated source receives up to 10/15 on classification
    score = Math.min(10, score);
  }

  if (classificationDivergence) {
    score = Math.max(0, score - 4);
  }

  return {
    component: {
      score,
      maxScore,
      reason: classificationDivergence
        ? `Partial classification match with divergence in higher ranks (${parts.join(', ') || 'none'})`
        : `Consistent classification ranks: ${parts.join(', ')}`,
    },
    familyConflict: false,
    classificationDivergence,
  };
}

function computeVernacularComponent(
  input: MatchEvaluationInput,
  observations: readonly ProviderTaxonObservation[]
): ScoreComponentDetail {
  const maxScore = 10;
  const allVernaculars = observations.flatMap((o) => o.vernaculars);

  if (input.queryType === 'vernacular') {
    const queryNorm = normalizeMultilingualName(input.query);
    const exactMatch = allVernaculars.some((v) => {
      const n = normalizeMultilingualName(v.rawName, v.languageTag);
      return n.searchKey === queryNorm.searchKey;
    });
    if (exactMatch) {
      return {
        score: 10,
        maxScore,
        reason: 'Exact normalized vernacular name match',
      };
    }

    const partialMatch = allVernaculars.some((v) => {
      const n = normalizeMultilingualName(v.rawName, v.languageTag);
      return (
        queryNorm.searchKey.length >= 3 &&
        (n.searchKey.includes(queryNorm.searchKey) || queryNorm.searchKey.includes(n.searchKey))
      );
    });
    if (partialMatch) {
      return {
        score: 5,
        maxScore,
        reason: 'Partial normalized vernacular name match',
      };
    }

    return {
      score: 0,
      maxScore,
      reason: 'Vernacular query did not match observation common names',
    };
  }

  if (allVernaculars.length === 0) {
    return {
      score: 0,
      maxScore,
      reason: 'No vernacular names available',
    };
  }

  const distinctLanguages = new Set(allVernaculars.map((v) => v.languageTag));
  const score = Math.min(maxScore, Math.max(4, distinctLanguages.size * 3));
  return {
    score,
    maxScore,
    reason: `Multilingual vernacular coverage across ${distinctLanguages.size} language tag(s)`,
  };
}

function computeCrossSourceConcordance(
  observations: readonly ProviderTaxonObservation[]
): ScoreComponentDetail {
  const maxScore = 10;
  const distinctSources = new Set(observations.map((o) => o.sourceId));

  if (distinctSources.size < 2) {
    return {
      score: 0,
      maxScore,
      reason: 'Single source observation; cross-source concordance unavailable',
    };
  }

  const sciKeys = new Set(
    observations.map((o) => normalizeScientificName(o.scientificName).scientificNameKey)
  );
  const families = new Set(
    observations.map((o) => normalizeToken(o.classification.family)).filter(Boolean)
  );

  let score = 0;
  if (sciKeys.size === 1) {
    score += 6;
  }
  if (families.size === 1) {
    score += 4;
  } else if (families.size === 0) {
    score += 2;
  }

  return {
    score: Math.min(maxScore, score),
    maxScore,
    reason:
      score === 10
        ? `Full scientific and family concordance across ${distinctSources.size} sources`
        : `Partial cross-source concordance across ${distinctSources.size} sources`,
  };
}

function detectAuthorityMismatch(observations: readonly ProviderTaxonObservation[]): boolean {
  const authorities = new Set<string>();
  for (const obs of observations) {
    const auth = normalizeAuthority(obs.scientificAuthority);
    if (auth) authorities.add(auth);
  }
  return authorities.size > 1;
}

function detectEnvironmentConflicts(observations: readonly ProviderTaxonObservation[]): {
  envConflict: boolean;
  nonMarineOrExtinct: boolean;
} {
  const flagSets = observations
    .map((o) => o.environmentFlags)
    .filter((f): f is TaxonomyEnvironmentFlags => f !== null);

  let envConflict = false;
  let nonMarineOrExtinct = false;

  const marineValues = new Set<boolean>();
  const freshwaterValues = new Set<boolean>();
  const extinctValues = new Set<boolean>();

  for (const flags of flagSets) {
    if (typeof flags.isMarine === 'boolean') marineValues.add(flags.isMarine);
    if (typeof flags.isFreshwater === 'boolean') freshwaterValues.add(flags.isFreshwater);
    if (typeof flags.isExtinct === 'boolean') extinctValues.add(flags.isExtinct);

    if (flags.isMarine === false || flags.isExtinct === true) {
      nonMarineOrExtinct = true;
    }
  }

  if (marineValues.size > 1 || freshwaterValues.size > 1 || extinctValues.size > 1) {
    envConflict = true;
  }

  return { envConflict, nonMarineOrExtinct };
}

/**
 * Deterministic, explainable taxonomic scoring engine (Section 6).
 * Strictly read-only: NEVER auto-approves, NEVER auto-merges, NEVER publishes.
 */
export function evaluateTaxonMatch(input: MatchEvaluationInput): MatchEvaluationResult {
  const observations = input.observations;
  const sourceIds = [...new Set(observations.map((o) => o.sourceId))].sort();
  const conflictFlags = new Set<TaxonomyConflictFlag>();
  const penalties: ScorePenaltyDetail[] = [];

  if (observations.length === 0) {
    const emptyComponent = (maxScore: number): ScoreComponentDetail => ({
      score: 0,
      maxScore,
      reason: 'No observations available',
    });
    return {
      score: 0,
      alignmentBand: 'LOW_OR_CONFLICT',
      hasProviderConflict: false,
      conflictFlags: [],
      breakdown: {
        scoreVersion: TAXONOMY_MATCH_SCORE_VERSION,
        components: {
          external_id_match: emptyComponent(30),
          scientific_name_match: emptyComponent(25),
          taxonomic_status_score: emptyComponent(10),
          classification_match: emptyComponent(15),
          vernacular_match: emptyComponent(10),
          cross_source_concordance: emptyComponent(10),
        },
        penalties: [],
        rawScore: 0,
        totalPenalty: 0,
        finalScore: 0,
        alignmentBand: 'LOW_OR_CONFLICT',
        conflictFlags: [],
        hasProviderConflict: false,
        sourceIds: [],
        autoDecisionAllowed: false,
      },
    };
  }

  const externalIdMatch = computeExternalIdComponent(input, observations);
  const sciResult = computeScientificNameComponent(input, observations);
  const statusResult = computeTaxonomicStatusComponent(observations);
  const clsResult = computeClassificationComponent(
    observations,
    input.localContext?.referenceClassification
  );
  const vernacularMatch = computeVernacularComponent(input, observations);
  const crossSourceConcordance = computeCrossSourceConcordance(observations);

  // Conflicts & penalties (Section 6.2 & 6.3)
  if (statusResult.statusDisagreement) {
    conflictFlags.add('STATUS_DISAGREEMENT');
    penalties.push({
      code: 'CONFLICT_TAXONOMIC_STATUS',
      penalty: -15,
      reason: 'Contradictory taxonomic statuses across provider observations',
    });
  }

  if (statusResult.synonymChainMismatch) {
    conflictFlags.add('SYNONYM_CHAIN_MISMATCH');
  }

  if (clsResult.familyConflict) {
    conflictFlags.add('CLASSIFICATION_DIVERGENCE');
    penalties.push({
      code: 'CONFLICT_CLASSIFICATION_FAMILY',
      penalty: -20,
      reason: 'Conflicting taxonomic family across observations or local reference',
    });
  } else if (clsResult.classificationDivergence) {
    conflictFlags.add('CLASSIFICATION_DIVERGENCE');
  }

  if (sciResult.nameConflict) {
    penalties.push({
      code: 'CONFLICT_SCIENTIFIC_NAME',
      penalty: -15,
      reason: 'Divergent canonical scientific names across observations',
    });
  }

  if (detectAuthorityMismatch(observations)) {
    conflictFlags.add('AUTHORITY_MISMATCH');
  }

  const envCheck = detectEnvironmentConflicts(observations);
  if (envCheck.envConflict) {
    conflictFlags.add('ENVIRONMENT_FLAG_CONFLICT');
  }
  if (envCheck.nonMarineOrExtinct) {
    penalties.push({
      code: 'NON_MARINE_OR_EXTINCT_FLAG',
      penalty: -10,
      reason: 'At least one observation is flagged non-marine or extinct',
    });
  }

  const vernacularCollision =
    input.queryType === 'vernacular' &&
    ((input.localContext?.vernacularCollisionSpeciesCount ?? 0) > 1 ||
      new Set(
        observations.map((o) => normalizeScientificName(o.scientificName).scientificNameKey)
      ).size > 1);
  if (vernacularCollision) {
    conflictFlags.add('VERNACULAR_HOMONYM_CONFLICT');
    penalties.push({
      code: 'AMBIGUOUS_VERNACULAR_COLLISION',
      penalty: -10,
      reason: 'Vernacular name collides across multiple distinct scientific taxa',
    });
  }

  if (observations.some((o) => o.isStale)) {
    conflictFlags.add('STALE_SOURCE_RECORD');
  }

  const rawScore =
    externalIdMatch.score +
    sciResult.component.score +
    statusResult.component.score +
    clsResult.component.score +
    vernacularMatch.score +
    crossSourceConcordance.score;

  const totalPenalty = penalties.reduce((sum, p) => sum + p.penalty, 0);
  const finalScore = Math.max(0, Math.min(100, Math.round(rawScore + totalPenalty)));
  const sortedFlags = [...conflictFlags].sort();
  const hasProviderConflict = sortedFlags.some((f) => f !== 'STALE_SOURCE_RECORD');
  const alignmentBand = getAlignmentBand(finalScore);

  const breakdown: MatchBreakdown = {
    scoreVersion: TAXONOMY_MATCH_SCORE_VERSION,
    components: {
      external_id_match: externalIdMatch,
      scientific_name_match: sciResult.component,
      taxonomic_status_score: statusResult.component,
      classification_match: clsResult.component,
      vernacular_match: vernacularMatch,
      cross_source_concordance: crossSourceConcordance,
    },
    penalties,
    rawScore,
    totalPenalty,
    finalScore,
    alignmentBand,
    conflictFlags: sortedFlags,
    hasProviderConflict,
    sourceIds,
    autoDecisionAllowed: false,
  };

  return {
    score: finalScore,
    alignmentBand,
    hasProviderConflict,
    conflictFlags: sortedFlags,
    breakdown,
  };
}
