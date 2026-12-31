import type { Database as DatabaseType } from 'better-sqlite3';
import { getDatabase } from '../../data/database';
import { TaxonomyRepository } from '../../data/taxonomyRepository';
import type { TaxonomicStatus, TaxonomyCandidate } from '../../domain/taxonomyModels';
import {
  normalizeMultilingualName,
  normalizeScientificName,
} from './nameNormalization';
import { FaoAsfisLocalProvider } from './providers/faoAsfisImporter';
import {
  ACTIVE_DISCOVERY_SOURCE_IDS,
  ActiveDiscoverySourceId,
  ProviderExecutionStatus,
  ProviderLookupResult,
  ProviderTaxonObservation,
  TaxonomyDiscoveryQueryType,
  TaxonomyProvider,
} from './providers/taxonomyProviderTypes';
import { WormsProvider } from './providers/wormsProvider';
import {
  MatchBreakdown,
  TaxonomyConflictFlag,
  evaluateTaxonMatch,
} from './taxonomyMatcher';
import {
  metricsService,
  PassiveWormsMetricsReader,
} from '../observability/metricsService';

export interface DiscoverySearchRequest {
  query: string;
  queryType: TaxonomyDiscoveryQueryType;
  sources?: readonly ActiveDiscoverySourceId[];
  externalSource?: ActiveDiscoverySourceId;
  marineOnly?: boolean;
  persistCandidates: boolean;
  limit: number;
  actorUserId?: string | null;
  actorRole?: string | null;
  requestId?: string | null;
  signal?: AbortSignal;
}

export interface DiscoverySourceSummary {
  sourceId: ActiveDiscoverySourceId;
  status: ProviderExecutionStatus;
  fromCache: boolean;
  isStale: boolean;
  observationCount: number;
  durationMs: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface DiscoveryResultGroup {
  scientificNameKey: string;
  canonicalScientificName: string;
  matchScore: number;
  alignmentBand: MatchBreakdown['alignmentBand'];
  hasProviderConflict: boolean;
  conflictFlags: TaxonomyConflictFlag[];
  matchBreakdown: MatchBreakdown;
  persistedCandidateId: string | null;
  persistedCandidateStatus: 'PENDING_REVIEW' | null;
  persistenceAction: 'NOT_REQUESTED' | 'CREATED_PENDING_REVIEW' | 'REFRESHED_PENDING_REVIEW' | 'SKIPPED_EXISTING_NON_PENDING';
  observations: Array<{
    sourceId: ActiveDiscoverySourceId;
    externalId: string;
    externalLsidOrUri: string | null;
    validExternalId: string | null;
    scientificName: string;
    scientificAuthority: string | null;
    acceptedScientificName: string | null;
    taxonomicStatus: TaxonomicStatus;
    externalStatusRaw: string | null;
    taxonomicRank: string | null;
    classification: ProviderTaxonObservation['classification'];
    environmentFlags: ProviderTaxonObservation['environmentFlags'];
    vernaculars: ProviderTaxonObservation['vernaculars'];
    attributionText: string;
    referenceUrl: string | null;
    snapshotVersion: string | null;
    fetchedAtUtc: string;
    isStale: boolean;
    fromCache: ProviderTaxonObservation['fromCache'];
    certainty: ProviderTaxonObservation['certainty'];
  }>;
}

export interface DiscoverySearchResponse {
  query: string;
  queryType: TaxonomyDiscoveryQueryType;
  persistCandidates: boolean;
  partialFailure: boolean;
  sources: DiscoverySourceSummary[];
  groups: DiscoveryResultGroup[];
  totalGroups: number;
}

export class DiscoveryUnavailableError extends Error {
  public readonly status = 503;
  public readonly sources: DiscoverySourceSummary[];

  constructor(sources: DiscoverySourceSummary[]) {
    super('All requested taxonomy discovery sources are unavailable with no usable cache');
    this.name = 'DiscoveryUnavailableError';
    this.sources = sources;
    Object.setPrototypeOf(this, DiscoveryUnavailableError.prototype);
  }
}

export class DiscoveryValidationError extends Error {
  public readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'DiscoveryValidationError';
    Object.setPrototypeOf(this, DiscoveryValidationError.prototype);
  }
}

export interface TaxonomyDiscoveryServiceOptions {
  db?: DatabaseType;
  repository?: TaxonomyRepository;
  providers?: Partial<Record<ActiveDiscoverySourceId, TaxonomyProvider>>;
}

function selectPrimaryObservation(
  observations: readonly ProviderTaxonObservation[]
): ProviderTaxonObservation {
  // Deterministic preference: WoRMS ACCEPTED > WoRMS > any ACCEPTED > first sorted by sourceId/externalId
  const sorted = [...observations].sort((a, b) => {
    const score = (obs: ProviderTaxonObservation): number => {
      let s = 0;
      if (obs.sourceId === 'worms') s += 4;
      if (obs.taxonomicStatus === 'ACCEPTED') s += 2;
      if (!obs.isStale) s += 1;
      return s;
    };
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    if (a.sourceId !== b.sourceId) return a.sourceId.localeCompare(b.sourceId);
    return a.externalId.localeCompare(b.externalId);
  });
  return sorted[0];
}

export class TaxonomyDiscoveryService {
  private readonly db: DatabaseType;
  private readonly repository: TaxonomyRepository;
  private readonly providers: Record<ActiveDiscoverySourceId, TaxonomyProvider>;

  constructor(options: TaxonomyDiscoveryServiceOptions = {}) {
    this.db = options.db ?? getDatabase();
    this.repository = options.repository ?? new TaxonomyRepository(this.db);
    this.providers = {
      worms: options.providers?.worms ?? new WormsProvider({ repository: this.repository }),
      'fao-asfis':
        options.providers?.['fao-asfis'] ??
        new FaoAsfisLocalProvider({ repository: this.repository }),
    };
  }

  public getPassiveWormsMetricsReader(): PassiveWormsMetricsReader {
    const worms = this.providers.worms;
    return {
      getCircuitMetrics: () => {
        if (worms instanceof WormsProvider) {
          return worms.getPassiveCircuitMetrics();
        }
        return {
          state: 'CLOSED',
          totalCalls: 0,
          totalSuccesses: 0,
          totalFailures: 0,
          totalRejections: 0,
          consecutiveFailures: 0,
        };
      },
      getCacheMetrics: () => {
        if (worms instanceof WormsProvider) {
          return worms.getPassiveCacheMetrics();
        }
        return {
          hits: 0,
          misses: 0,
          size: 0,
          evictions: 0,
        };
      },
    };
  }

  public async search(req: DiscoverySearchRequest): Promise<DiscoverySearchResponse> {
    const searchStartedAt = Date.now();
    if (req.queryType === 'external_id' && !req.externalSource) {
      throw new DiscoveryValidationError(
        'externalSource is required when queryType is external_id'
      );
    }

    const requestedSources: ActiveDiscoverySourceId[] = req.sources?.length
      ? [...new Set(req.sources)]
      : req.queryType === 'external_id' && req.externalSource
        ? [req.externalSource]
        : [...ACTIVE_DISCOVERY_SOURCE_IDS];

    // Defense-in-depth: never allow FishBase or any unknown source
    for (const sourceId of requestedSources) {
      if (!ACTIVE_DISCOVERY_SOURCE_IDS.includes(sourceId)) {
        throw new DiscoveryValidationError(`Source '${sourceId}' is not permitted for discovery`);
      }
    }

    const providerResults: ProviderLookupResult[] = await Promise.all(
      requestedSources.map((sourceId) =>
        this.providers[sourceId].lookup({
          query: req.query,
          queryType: req.queryType,
          externalSource: req.externalSource,
          marineOnly: req.marineOnly,
          limit: req.limit,
          signal: req.signal,
          requestId: req.requestId ?? undefined,
        })
      )
    );

    const sourceSummaries: DiscoverySourceSummary[] = providerResults.map((res) => ({
      sourceId: res.sourceId,
      status: res.status,
      fromCache: res.fromCache,
      isStale: res.isStale,
      observationCount: res.observations.length,
      durationMs: res.durationMs,
      ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
    }));

    const enabledResults = providerResults.filter((r) => r.status !== 'DISABLED');
    const usableResults = enabledResults.filter(
      (r) => r.status === 'OK' || (r.fromCache && r.isStale && r.observations.length > 0)
    );

    if (enabledResults.length > 0 && usableResults.length === 0) {
      metricsService.recordTaxonomyDiscovery({
        durationMs: Math.max(0, Date.now() - searchStartedAt),
        partialFailure: false,
        unavailable: true,
      });
      throw new DiscoveryUnavailableError(sourceSummaries);
    }

    const partialFailure = providerResults.some(
      (r) =>
        r.status === 'TIMEOUT' ||
        r.status === 'ERROR' ||
        r.status === 'CIRCUIT_OPEN'
    );

    // Group observations by normalized scientific name key (never silently discard observations!)
    const groupedMap = new Map<string, ProviderTaxonObservation[]>();
    for (const res of usableResults) {
      for (const obs of res.observations) {
        const sciNorm = normalizeScientificName(obs.scientificName);
        const key = sciNorm.scientificNameKey || obs.scientificName.trim().toLowerCase();
        const existing = groupedMap.get(key);
        if (existing) {
          existing.push(obs);
        } else {
          groupedMap.set(key, [obs]);
        }
      }
    }

    // Read-only local collision context
    const vernacularCollisionSpeciesCount =
      req.queryType === 'vernacular' ? this.countLocalVernacularCollisions(req.query) : 0;

    const groups: DiscoveryResultGroup[] = [];
    for (const [scientificNameKey, observations] of groupedMap.entries()) {
      const primary = selectPrimaryObservation(observations);
      const existingByExt = this.repository.findCandidateByPrimaryExternalId(
        primary.sourceId,
        primary.externalId
      );
      const existingByKey = this.repository.findCandidatesByScientificNameKey(scientificNameKey);
      const speciesCount = this.countFishSpeciesByScientificName(primary.scientificName);

      const evaluation = evaluateTaxonMatch({
        query: req.query,
        queryType: req.queryType,
        externalSource: req.externalSource,
        observations,
        localContext: {
          existingSpeciesCountByScientificKey: speciesCount,
          existingCandidateIdsByExternalId: existingByExt ? [existingByExt.id] : [],
          existingCandidateIdsByScientificKey: existingByKey.map((c) => c.id),
          vernacularCollisionSpeciesCount,
        },
      });

      let persistedCandidateId: string | null = null;
      let persistedCandidateStatus: 'PENDING_REVIEW' | null = null;
      let persistenceAction: DiscoveryResultGroup['persistenceAction'] = 'NOT_REQUESTED';

      // Strictly persist ONLY when explicitly requested. ZERO writes when persistCandidates === false.
      if (req.persistCandidates) {
        const persisted = this.persistGroupAsPendingReview({
          scientificNameKey,
          primary,
          observations,
          evaluation,
          actorUserId: req.actorUserId ?? null,
          actorRole: req.actorRole ?? null,
          requestId: req.requestId ?? null,
        });
        persistedCandidateId = persisted.candidateId;
        persistedCandidateStatus = persisted.status;
        persistenceAction = persisted.action;
      }

      groups.push({
        scientificNameKey,
        canonicalScientificName:
          normalizeScientificName(primary.scientificName).canonicalScientificName ||
          primary.scientificName,
        matchScore: evaluation.score,
        alignmentBand: evaluation.alignmentBand,
        hasProviderConflict: evaluation.hasProviderConflict,
        conflictFlags: evaluation.conflictFlags,
        matchBreakdown: evaluation.breakdown,
        persistedCandidateId,
        persistedCandidateStatus,
        persistenceAction,
        observations: observations.map((obs) => ({
          sourceId: obs.sourceId,
          externalId: obs.externalId,
          externalLsidOrUri: obs.externalLsidOrUri,
          validExternalId: obs.validExternalId,
          scientificName: obs.scientificName,
          scientificAuthority: obs.scientificAuthority,
          acceptedScientificName: obs.acceptedScientificName,
          taxonomicStatus: obs.taxonomicStatus,
          externalStatusRaw: obs.externalStatusRaw,
          taxonomicRank: obs.taxonomicRank,
          classification: obs.classification,
          environmentFlags: obs.environmentFlags,
          vernaculars: obs.vernaculars,
          attributionText: obs.attributionText,
          referenceUrl: obs.referenceUrl,
          snapshotVersion: obs.snapshotVersion,
          fetchedAtUtc: obs.fetchedAtUtc,
          isStale: obs.isStale,
          fromCache: obs.fromCache,
          certainty: obs.certainty,
        })),
      });
    }

    // Deterministic ranking: score DESC, conflict ASC, canonicalScientificName ASC
    groups.sort((a, b) => {
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
      if (a.hasProviderConflict !== b.hasProviderConflict) {
        return a.hasProviderConflict ? 1 : -1;
      }
      return a.canonicalScientificName.localeCompare(b.canonicalScientificName);
    });

    const boundedGroups = groups.slice(0, req.limit);

    metricsService.recordTaxonomyDiscovery({
      durationMs: Math.max(0, Date.now() - searchStartedAt),
      partialFailure,
      unavailable: false,
    });

    return {
      query: req.query,
      queryType: req.queryType,
      persistCandidates: req.persistCandidates,
      partialFailure,
      sources: sourceSummaries,
      groups: boundedGroups,
      totalGroups: groups.length,
    };
  }

  private persistGroupAsPendingReview(params: {
    scientificNameKey: string;
    primary: ProviderTaxonObservation;
    observations: readonly ProviderTaxonObservation[];
    evaluation: ReturnType<typeof evaluateTaxonMatch>;
    actorUserId: string | null;
    actorRole: string | null;
    requestId: string | null;
  }): {
    candidateId: string | null;
    status: 'PENDING_REVIEW' | null;
    action: DiscoveryResultGroup['persistenceAction'];
  } {
    return this.repository.runInTransaction(() => {
      let existing: TaxonomyCandidate | null =
        this.repository.findCandidateByPrimaryExternalId(
          params.primary.sourceId,
          params.primary.externalId
        ) ??
        this.repository
          .findCandidatesByScientificNameKey(params.scientificNameKey)
          .find((c) => c.status !== 'WITHDRAWN' && c.status !== 'REJECTED') ??
        null;

      if (existing && existing.status !== 'PENDING_REVIEW') {
        // NEVER mutate APPROVED, PUBLISHED, DUPLICATE, REJECTED, or WITHDRAWN candidates
        return {
          candidateId: existing.id,
          status: null,
          action: 'SKIPPED_EXISTING_NON_PENDING',
        };
      }

      const sciNorm = normalizeScientificName(params.primary.scientificName);
      const canonicalName = sciNorm.canonicalScientificName || params.primary.scientificName;

      if (!existing) {
        const created = this.repository.createCandidateWithAudit({
          candidate: {
            status: 'PENDING_REVIEW',
            canonicalScientificName: canonicalName,
            scientificNameKey: params.scientificNameKey,
            scientificAuthority: params.primary.scientificAuthority,
            taxonomicRank: params.primary.taxonomicRank,
            taxonomicStatus: params.primary.taxonomicStatus,
            acceptedScientificName: params.primary.acceptedScientificName,
            primarySourceId: params.primary.sourceId,
            primaryExternalId: params.primary.externalId,
            classification: params.primary.classification,
            environmentFlags: params.primary.environmentFlags,
            matchScore: params.evaluation.score,
            matchBreakdown: params.evaluation.breakdown as unknown as Record<string, unknown>,
            hasProviderConflict: params.evaluation.hasProviderConflict,
            conflictFlags: params.evaluation.conflictFlags,
          },
          actorType: params.actorUserId ? 'ADMIN_USER' : 'SYSTEM_INGEST',
          actorUserId: params.actorUserId,
          actorRoleSnapshot: params.actorRole,
          note: 'Discovered via admin taxonomy discovery search',
          requestId: params.requestId,
          metadata: {
            sourceIds: params.evaluation.breakdown.sourceIds,
            scoreVersion: params.evaluation.breakdown.scoreVersion,
            finalScore: params.evaluation.score,
          },
        });
        existing = created.candidate;

        this.linkObservationsAndNames(existing.id, params.observations);

        return {
          candidateId: existing.id,
          status: 'PENDING_REVIEW',
          action: 'CREATED_PENDING_REVIEW',
        };
      }

      // Idempotent refresh of existing PENDING_REVIEW candidate
      this.repository.refreshPendingCandidateMetadata(existing.id, {
        scientificAuthority: params.primary.scientificAuthority,
        taxonomicRank: params.primary.taxonomicRank,
        taxonomicStatus: params.primary.taxonomicStatus,
        acceptedScientificName: params.primary.acceptedScientificName,
        classification: params.primary.classification,
        environmentFlags: params.primary.environmentFlags,
        matchScore: params.evaluation.score,
        matchBreakdown: params.evaluation.breakdown as unknown as Record<string, unknown>,
        hasProviderConflict: params.evaluation.hasProviderConflict,
        conflictFlags: params.evaluation.conflictFlags,
      });

      this.linkObservationsAndNames(existing.id, params.observations);

      this.repository.appendReviewEvent({
        candidateId: existing.id,
        eventType: 'SOURCE_REFRESHED',
        fromStatus: 'PENDING_REVIEW',
        toStatus: 'PENDING_REVIEW',
        actorType: params.actorUserId ? 'ADMIN_USER' : 'SYSTEM_INGEST',
        actorUserId: params.actorUserId,
        actorRoleSnapshot: params.actorRole,
        note: 'Refreshed PENDING_REVIEW candidate metadata from taxonomy discovery',
        requestId: params.requestId,
        metadata: {
          sourceIds: params.evaluation.breakdown.sourceIds,
          scoreVersion: params.evaluation.breakdown.scoreVersion,
          finalScore: params.evaluation.score,
        },
      });

      return {
        candidateId: existing.id,
        status: 'PENDING_REVIEW',
        action: 'REFRESHED_PENDING_REVIEW',
      };
    });
  }

  private linkObservationsAndNames(
    candidateId: string,
    observations: readonly ProviderTaxonObservation[]
  ): void {
    for (const obs of observations) {
      const upsertedRecord = this.repository.upsertSourceRecordForSnapshot({
        sourceId: obs.sourceId,
        candidateId,
        externalId: obs.externalId,
        externalLsidOrUri: obs.externalLsidOrUri,
        validExternalId: obs.validExternalId,
        externalStatus: obs.externalStatusRaw,
        externalScientificName: obs.scientificName,
        externalAuthority: obs.scientificAuthority,
        sourceModifiedAt: obs.sourceModifiedAt,
        snapshotVersion: obs.snapshotVersion,
        normalizedPayload: obs.normalizedPayload,
        payloadSha256: obs.payloadSha256,
        attributionText: obs.attributionText,
        fetchedAtUtc: obs.fetchedAtUtc,
        expiresAtUtc: obs.expiresAtUtc,
        isStale: obs.isStale,
      });

      const sciNorm = normalizeScientificName(obs.scientificName);
      const sciNameType =
        obs.taxonomicStatus === 'ACCEPTED'
          ? 'SCIENTIFIC_ACCEPTED'
          : obs.taxonomicStatus === 'SYNONYM'
            ? 'SCIENTIFIC_SYNONYM'
            : 'SCIENTIFIC_OTHER';

      this.repository.ensureCandidateName({
        candidateId,
        sourceRecordId: upsertedRecord.record.id,
        nameType: sciNameType,
        languageTag: 'la-x-taxon',
        script: 'LATN',
        rawName: obs.scientificName,
        normalizedName: sciNorm.canonicalScientificName.toLowerCase(),
        searchKey: sciNorm.scientificNameKey,
        translitKey: null,
        isPreferred: obs.taxonomicStatus === 'ACCEPTED',
        provenanceOrigin: 'EXTERNAL_SOURCE',
      });

      for (const vern of obs.vernaculars) {
        const n = normalizeMultilingualName(vern.rawName, vern.languageTag);
        if (!n.normalizedName || !n.searchKey) continue;
        this.repository.ensureCandidateName({
          candidateId,
          sourceRecordId: upsertedRecord.record.id,
          nameType: 'VERNACULAR',
          languageTag: vern.languageTag,
          script: n.script,
          regionScope: vern.regionScope,
          rawName: vern.rawName,
          normalizedName: n.normalizedName,
          searchKey: n.searchKey,
          translitKey: n.translitKey,
          isPreferred: vern.isPreferred,
          provenanceOrigin: 'EXTERNAL_SOURCE',
        });
      }
    }
  }

  private countFishSpeciesByScientificName(scientificName: string): number {
    const trimmed = scientificName.trim();
    if (!trimmed) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM fish_species
         WHERE scientific_name = ? COLLATE NOCASE`
      )
      .get(trimmed) as { count: number };
    return row.count;
  }

  private countLocalVernacularCollisions(query: string): number {
    const trimmed = query.trim();
    if (!trimmed) return 0;
    const key = normalizeMultilingualName(trimmed).searchKey;
    if (!key) return 0;

    const speciesRows = this.db
      .prepare(
        `SELECT COUNT(DISTINCT id) AS count
         FROM fish_species
         WHERE common_name = ? COLLATE NOCASE
            OR scientific_name = ? COLLATE NOCASE
            OR moroccan_name = ? COLLATE NOCASE`
      )
      .get(trimmed, trimmed, trimmed) as { count: number };

    const candidateNames = this.repository.findCandidateNamesBySearchKeys([key], 50);
    const distinctCandidates = new Set(candidateNames.map((n) => n.candidateId));
    return Math.max(speciesRows.count, distinctCandidates.size);
  }
}
