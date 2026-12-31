import { randomUUID } from 'crypto';
import type { Database as DatabaseType } from 'better-sqlite3';
import { getDatabase } from './database';
import {
  CreateTaxonomyCandidateInput,
  CreateTaxonomyCandidateNameInput,
  CreateTaxonomyReviewEventInput,
  CreateTaxonomySourceRecordInput,
  EditorialFishingProfileInput,
  ListTaxonomyCandidatesFilters,
  TaxonomicStatus,
  TaxonomyCandidate,
  TaxonomyCandidateName,
  TaxonomyCandidateStatus,
  TaxonomyClassification,
  TaxonomyEnvironmentFlags,
  TaxonomyNameType,
  TaxonomyProvenanceOrigin,
  TaxonomyProviderKind,
  TaxonomyReviewActorType,
  TaxonomyReviewEvent,
  TaxonomyReviewEventType,
  TaxonomyScript,
  TaxonomySource,
  TaxonomySourceRecord,
} from '../domain/taxonomyModels';
import type { FishSpecies } from '../domain/models';
import {
  PersistedDataCorruptionError,
  isPlainObject,
  parseNullablePersistedJson,
  parsePersistedJson,
} from '../utils/persistedJson';
import { nowUtcIso } from '../utils/temporal';

interface TaxonomySourceRow {
  id: string;
  display_name: string;
  provider_kind: TaxonomyProviderKind;
  base_url: string | null;
  documentation_url: string;
  license_identifier: string;
  commercial_use_allowed: number;
  redistribution_policy: string;
  attribution_template: string;
  is_enabled: number;
  cache_ttl_seconds: number;
  last_snapshot_version: string | null;
  last_synced_at_utc: string | null;
  created_at_utc: string;
  updated_at_utc: string;
}

interface TaxonomyCandidateRow {
  id: string;
  status: TaxonomyCandidateStatus;
  canonical_scientific_name: string;
  scientific_name_key: string;
  scientific_authority: string | null;
  taxonomic_rank: string | null;
  taxonomic_status: TaxonomicStatus;
  accepted_scientific_name: string | null;
  primary_source_id: string | null;
  primary_external_id: string | null;
  classification_json: string | null;
  environment_flags_json: string | null;
  match_score: number;
  match_breakdown_json: string;
  has_provider_conflict: number;
  conflict_flags_json: string;
  editorial_draft_json: string | null;
  published_species_id: string | null;
  duplicate_of_candidate_id: string | null;
  duplicate_of_species_id: string | null;
  decision_reason_code: string | null;
  decision_note: string | null;
  decided_by_user_id: string | null;
  decided_at_utc: string | null;
  published_at_utc: string | null;
  withdrawn_at_utc: string | null;
  row_version: number;
  created_at_utc: string;
  updated_at_utc: string;
}

interface TaxonomyCandidateNameRow {
  id: string;
  candidate_id: string;
  source_record_id: string | null;
  name_type: TaxonomyNameType;
  language_tag: string;
  script: TaxonomyScript;
  region_scope: string | null;
  raw_name: string;
  normalized_name: string;
  search_key: string;
  translit_key: string | null;
  is_preferred: number;
  provenance_origin: TaxonomyProvenanceOrigin;
  created_at_utc: string;
}

interface TaxonomySourceRecordRow {
  id: string;
  source_id: string;
  candidate_id: string | null;
  external_id: string;
  external_lsid_or_uri: string | null;
  valid_external_id: string | null;
  external_status: string | null;
  external_scientific_name: string;
  external_authority: string | null;
  source_modified_at: string | null;
  snapshot_version: string | null;
  normalized_payload_json: string;
  payload_sha256: string;
  attribution_text: string;
  fetched_at_utc: string;
  expires_at_utc: string | null;
  is_stale: number;
}

interface TaxonomyReviewEventRow {
  id: string;
  candidate_id: string;
  event_type: TaxonomyReviewEventType;
  from_status: TaxonomyCandidateStatus | null;
  to_status: TaxonomyCandidateStatus;
  actor_type: TaxonomyReviewActorType;
  actor_user_id: string | null;
  actor_role_snapshot: string | null;
  reason_code: string | null;
  note: string | null;
  published_species_id: string | null;
  duplicate_target_id: string | null;
  metadata_json: string;
  request_id: string | null;
  created_at_utc: string;
}

function parseRequiredJsonObject(
  raw: string,
  entity: string,
  field: string,
  recordId: string
): Record<string, unknown> {
  const parsed = parsePersistedJson(raw, entity, field, recordId);
  if (!isPlainObject(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON object');
  }
  return parsed;
}

function parseNullableJsonObject(
  raw: string | null,
  entity: string,
  field: string,
  recordId: string
): Record<string, unknown> | null {
  const parsed = parseNullablePersistedJson(raw, entity, field, recordId);
  if (parsed === undefined) {
    return null;
  }
  if (!isPlainObject(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON object');
  }
  return parsed;
}

function parseRequiredStringArray(
  raw: string,
  entity: string,
  field: string,
  recordId: string
): string[] {
  const parsed = parsePersistedJson(raw, entity, field, recordId);
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON string array');
  }
  return parsed as string[];
}

function mapSourceRow(row: TaxonomySourceRow): TaxonomySource {
  return {
    id: row.id,
    displayName: row.display_name,
    providerKind: row.provider_kind,
    baseUrl: row.base_url,
    documentationUrl: row.documentation_url,
    licenseIdentifier: row.license_identifier,
    commercialUseAllowed: row.commercial_use_allowed === 1,
    redistributionPolicy: row.redistribution_policy,
    attributionTemplate: row.attribution_template,
    isEnabled: row.is_enabled === 1,
    cacheTtlSeconds: row.cache_ttl_seconds,
    lastSnapshotVersion: row.last_snapshot_version,
    lastSyncedAtUtc: row.last_synced_at_utc,
    createdAtUtc: row.created_at_utc,
    updatedAtUtc: row.updated_at_utc,
  };
}

function mapCandidateRow(row: TaxonomyCandidateRow): TaxonomyCandidate {
  return {
    id: row.id,
    status: row.status,
    canonicalScientificName: row.canonical_scientific_name,
    scientificNameKey: row.scientific_name_key,
    scientificAuthority: row.scientific_authority,
    taxonomicRank: row.taxonomic_rank,
    taxonomicStatus: row.taxonomic_status,
    acceptedScientificName: row.accepted_scientific_name,
    primarySourceId: row.primary_source_id,
    primaryExternalId: row.primary_external_id,
    classification: parseNullableJsonObject(
      row.classification_json,
      'taxonomy_candidates',
      'classification_json',
      row.id
    ) as TaxonomyClassification | null,
    environmentFlags: parseNullableJsonObject(
      row.environment_flags_json,
      'taxonomy_candidates',
      'environment_flags_json',
      row.id
    ) as TaxonomyEnvironmentFlags | null,
    matchScore: row.match_score,
    matchBreakdown: parseRequiredJsonObject(
      row.match_breakdown_json,
      'taxonomy_candidates',
      'match_breakdown_json',
      row.id
    ),
    hasProviderConflict: row.has_provider_conflict === 1,
    conflictFlags: parseRequiredStringArray(
      row.conflict_flags_json,
      'taxonomy_candidates',
      'conflict_flags_json',
      row.id
    ),
    editorialDraft: parseNullableJsonObject(
      row.editorial_draft_json,
      'taxonomy_candidates',
      'editorial_draft_json',
      row.id
    ),
    publishedSpeciesId: row.published_species_id,
    duplicateOfCandidateId: row.duplicate_of_candidate_id,
    duplicateOfSpeciesId: row.duplicate_of_species_id,
    decisionReasonCode: row.decision_reason_code,
    decisionNote: row.decision_note,
    decidedByUserId: row.decided_by_user_id,
    decidedAtUtc: row.decided_at_utc,
    publishedAtUtc: row.published_at_utc,
    withdrawnAtUtc: row.withdrawn_at_utc,
    rowVersion: row.row_version,
    createdAtUtc: row.created_at_utc,
    updatedAtUtc: row.updated_at_utc,
  };
}

function mapCandidateNameRow(row: TaxonomyCandidateNameRow): TaxonomyCandidateName {
  return {
    id: row.id,
    candidateId: row.candidate_id,
    sourceRecordId: row.source_record_id,
    nameType: row.name_type,
    languageTag: row.language_tag,
    script: row.script,
    regionScope: row.region_scope,
    rawName: row.raw_name,
    normalizedName: row.normalized_name,
    searchKey: row.search_key,
    translitKey: row.translit_key,
    isPreferred: row.is_preferred === 1,
    provenanceOrigin: row.provenance_origin,
    createdAtUtc: row.created_at_utc,
  };
}

function mapSourceRecordRow(row: TaxonomySourceRecordRow): TaxonomySourceRecord {
  return {
    id: row.id,
    sourceId: row.source_id,
    candidateId: row.candidate_id,
    externalId: row.external_id,
    externalLsidOrUri: row.external_lsid_or_uri,
    validExternalId: row.valid_external_id,
    externalStatus: row.external_status,
    externalScientificName: row.external_scientific_name,
    externalAuthority: row.external_authority,
    sourceModifiedAt: row.source_modified_at,
    snapshotVersion: row.snapshot_version,
    normalizedPayload: parseRequiredJsonObject(
      row.normalized_payload_json,
      'taxonomy_source_records',
      'normalized_payload_json',
      row.id
    ),
    payloadSha256: row.payload_sha256,
    attributionText: row.attribution_text,
    fetchedAtUtc: row.fetched_at_utc,
    expiresAtUtc: row.expires_at_utc,
    isStale: row.is_stale === 1,
  };
}

function mapReviewEventRow(row: TaxonomyReviewEventRow): TaxonomyReviewEvent {
  return {
    id: row.id,
    candidateId: row.candidate_id,
    eventType: row.event_type,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    actorType: row.actor_type,
    actorUserId: row.actor_user_id,
    actorRoleSnapshot: row.actor_role_snapshot,
    reasonCode: row.reason_code,
    note: row.note,
    publishedSpeciesId: row.published_species_id,
    duplicateTargetId: row.duplicate_target_id,
    metadata: parseRequiredJsonObject(
      row.metadata_json,
      'taxonomy_review_events',
      'metadata_json',
      row.id
    ),
    requestId: row.request_id,
    createdAtUtc: row.created_at_utc,
  };
}

/**
 * Data-access repository for the V8 encyclopedia taxonomy foundation.
 * Strictly separated from fish_species publication and fishing operational profiles.
 * Exposes NO publication method and NO update/delete methods on append-only audit events.
 */
export class TaxonomyRepository {
  private readonly db: DatabaseType;

  constructor(db?: DatabaseType) {
    this.db = db ?? getDatabase();
  }

  // ---------------------------------------------------------------------------
  // Sources (read-only in ENC-02)
  // ---------------------------------------------------------------------------

  public listSources(): TaxonomySource[] {
    const rows = this.db
      .prepare('SELECT * FROM taxonomy_sources ORDER BY id ASC')
      .all() as TaxonomySourceRow[];
    return rows.map(mapSourceRow);
  }

  public getSourceById(sourceId: string): TaxonomySource | null {
    const row = this.db
      .prepare('SELECT * FROM taxonomy_sources WHERE id = ?')
      .get(sourceId) as TaxonomySourceRow | undefined;
    return row ? mapSourceRow(row) : null;
  }

  // ---------------------------------------------------------------------------
  // Candidates
  // ---------------------------------------------------------------------------

  public createCandidate(input: CreateTaxonomyCandidateInput): TaxonomyCandidate {
    const id = input.id ?? `tc-${randomUUID()}`;
    const createdAtUtc = input.createdAtUtc ?? nowUtcIso();
    const updatedAtUtc = input.updatedAtUtc ?? createdAtUtc;
    const status: TaxonomyCandidateStatus = input.status ?? 'PENDING_REVIEW';

    this.db
      .prepare(
        `INSERT INTO taxonomy_candidates (
          id, status, canonical_scientific_name, scientific_name_key,
          scientific_authority, taxonomic_rank, taxonomic_status, accepted_scientific_name,
          primary_source_id, primary_external_id, classification_json, environment_flags_json,
          match_score, match_breakdown_json, has_provider_conflict, conflict_flags_json,
          editorial_draft_json, published_species_id, duplicate_of_candidate_id,
          duplicate_of_species_id, decision_reason_code, decision_note,
          decided_by_user_id, decided_at_utc, published_at_utc, withdrawn_at_utc,
          row_version, created_at_utc, updated_at_utc
        ) VALUES (
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          1, ?, ?
        )`
      )
      .run(
        id,
        status,
        input.canonicalScientificName,
        input.scientificNameKey,
        input.scientificAuthority ?? null,
        input.taxonomicRank ?? null,
        input.taxonomicStatus ?? 'UNKNOWN',
        input.acceptedScientificName ?? null,
        input.primarySourceId ?? null,
        input.primaryExternalId ?? null,
        input.classification ? JSON.stringify(input.classification) : null,
        input.environmentFlags ? JSON.stringify(input.environmentFlags) : null,
        input.matchScore ?? 0,
        JSON.stringify(input.matchBreakdown ?? {}),
        input.hasProviderConflict ? 1 : 0,
        JSON.stringify(input.conflictFlags ?? []),
        input.editorialDraft ? JSON.stringify(input.editorialDraft) : null,
        input.publishedSpeciesId ?? null,
        input.duplicateOfCandidateId ?? null,
        input.duplicateOfSpeciesId ?? null,
        input.decisionReasonCode ?? null,
        input.decisionNote ?? null,
        input.decidedByUserId ?? null,
        input.decidedAtUtc ?? null,
        input.publishedAtUtc ?? null,
        input.withdrawnAtUtc ?? null,
        createdAtUtc,
        updatedAtUtc
      );

    return this.getCandidateById(id)!;
  }

  /**
   * Atomically creates a taxonomy candidate together with its initial CREATED review event
   * and optional multilingual names inside a single SQLite transaction.
   */
  public createCandidateWithAudit(params: {
    candidate: CreateTaxonomyCandidateInput;
    names?: Omit<CreateTaxonomyCandidateNameInput, 'candidateId'>[];
    actorType: TaxonomyReviewActorType;
    actorUserId?: string | null;
    actorRoleSnapshot?: string | null;
    note?: string | null;
    requestId?: string | null;
    metadata?: Record<string, unknown>;
  }): {
    candidate: TaxonomyCandidate;
    names: TaxonomyCandidateName[];
    event: TaxonomyReviewEvent;
  } {
    const tx = this.db.transaction(() => {
      const candidate = this.createCandidate(params.candidate);
      const names = (params.names ?? []).map((nameInput) =>
        this.addCandidateName({
          ...nameInput,
          candidateId: candidate.id,
          createdAtUtc: nameInput.createdAtUtc ?? candidate.createdAtUtc,
        })
      );
      const event = this.appendReviewEvent({
        candidateId: candidate.id,
        eventType: 'CREATED',
        fromStatus: null,
        toStatus: candidate.status,
        actorType: params.actorType,
        actorUserId: params.actorUserId ?? null,
        actorRoleSnapshot: params.actorRoleSnapshot ?? null,
        note: params.note ?? null,
        metadata: params.metadata ?? {},
        requestId: params.requestId ?? null,
        createdAtUtc: candidate.createdAtUtc,
      });
      return { candidate, names, event };
    });

    return tx();
  }

  public getCandidateById(candidateId: string): TaxonomyCandidate | null {
    const row = this.db
      .prepare('SELECT * FROM taxonomy_candidates WHERE id = ?')
      .get(candidateId) as TaxonomyCandidateRow | undefined;
    return row ? mapCandidateRow(row) : null;
  }

  public listCandidates(filters: ListTaxonomyCandidatesFilters = {}): {
    total: number;
    candidates: TaxonomyCandidate[];
  } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters.status !== undefined) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    if (filters.hasProviderConflict !== undefined) {
      clauses.push('has_provider_conflict = ?');
      params.push(filters.hasProviderConflict ? 1 : 0);
    }
    if (filters.minScore !== undefined) {
      clauses.push('match_score >= ?');
      params.push(filters.minScore);
    }
    if (filters.primarySourceId !== undefined) {
      clauses.push('primary_source_id = ?');
      params.push(filters.primarySourceId);
    }
    if (filters.scientificNameKey !== undefined) {
      clauses.push('scientific_name_key = ?');
      params.push(filters.scientificNameKey);
    }
    if (filters.q !== undefined && filters.q.trim().length > 0) {
      const trimmedQ = filters.q.trim();
      const escaped = trimmedQ.replace(/[\\%_]/g, '\\$&');
      const pattern = `%${escaped}%`;
      const lowerPattern = `%${escaped.toLowerCase()}%`;
      clauses.push(
        `(canonical_scientific_name LIKE ? ESCAPE '\\' COLLATE NOCASE
          OR scientific_name_key LIKE ? ESCAPE '\\'
          OR primary_external_id LIKE ? ESCAPE '\\' COLLATE NOCASE
          OR EXISTS (
            SELECT 1 FROM taxonomy_candidate_names tcn
            WHERE tcn.candidate_id = taxonomy_candidates.id
              AND (
                tcn.raw_name LIKE ? ESCAPE '\\' COLLATE NOCASE
                OR tcn.search_key LIKE ? ESCAPE '\\'
              )
          ))`
      );
      params.push(pattern, lowerPattern, pattern, pattern, lowerPattern);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(100, Math.floor(filters.limit ?? 25)));
    const offset = Math.max(0, Math.floor(filters.offset ?? 0));

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM taxonomy_candidates ${whereSql}`)
      .get(...params) as { count: number };

    const rows = this.db
      .prepare(
        `SELECT * FROM taxonomy_candidates
         ${whereSql}
         ORDER BY has_provider_conflict DESC, match_score DESC, updated_at_utc DESC, id ASC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as TaxonomyCandidateRow[];

    return {
      total: totalRow.count,
      candidates: rows.map(mapCandidateRow),
    };
  }

  // ---------------------------------------------------------------------------
  // Candidate Names
  // ---------------------------------------------------------------------------

  public addCandidateName(input: CreateTaxonomyCandidateNameInput): TaxonomyCandidateName {
    const id = input.id ?? `tcn-${randomUUID()}`;
    const createdAtUtc = input.createdAtUtc ?? nowUtcIso();

    this.db
      .prepare(
        `INSERT INTO taxonomy_candidate_names (
          id, candidate_id, source_record_id, name_type, language_tag, script,
          region_scope, raw_name, normalized_name, search_key, translit_key,
          is_preferred, provenance_origin, created_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.candidateId,
        input.sourceRecordId ?? null,
        input.nameType,
        input.languageTag,
        input.script,
        input.regionScope ?? null,
        input.rawName,
        input.normalizedName,
        input.searchKey,
        input.translitKey ?? null,
        input.isPreferred ? 1 : 0,
        input.provenanceOrigin,
        createdAtUtc
      );

    const row = this.db
      .prepare('SELECT * FROM taxonomy_candidate_names WHERE id = ?')
      .get(id) as TaxonomyCandidateNameRow;
    return mapCandidateNameRow(row);
  }

  public addCandidateNamesBulk(
    inputs: readonly CreateTaxonomyCandidateNameInput[]
  ): TaxonomyCandidateName[] {
    const tx = this.db.transaction((items: readonly CreateTaxonomyCandidateNameInput[]) =>
      items.map((item) => this.addCandidateName(item))
    );
    return tx(inputs);
  }

  public listCandidateNames(candidateId: string): TaxonomyCandidateName[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM taxonomy_candidate_names
         WHERE candidate_id = ?
         ORDER BY is_preferred DESC, language_tag ASC, name_type ASC, raw_name ASC, id ASC`
      )
      .all(candidateId) as TaxonomyCandidateNameRow[];
    return rows.map(mapCandidateNameRow);
  }

  public removeCandidateName(nameId: string): boolean {
    const result = this.db
      .prepare('DELETE FROM taxonomy_candidate_names WHERE id = ?')
      .run(nameId);
    return result.changes > 0;
  }

  // ---------------------------------------------------------------------------
  // External Source Records
  // ---------------------------------------------------------------------------

  public recordSourceObservation(input: CreateTaxonomySourceRecordInput): TaxonomySourceRecord {
    const id = input.id ?? `tsr-${randomUUID()}`;
    const fetchedAtUtc = input.fetchedAtUtc ?? nowUtcIso();

    this.db
      .prepare(
        `INSERT INTO taxonomy_source_records (
          id, source_id, candidate_id, external_id, external_lsid_or_uri,
          valid_external_id, external_status, external_scientific_name,
          external_authority, source_modified_at, snapshot_version,
          normalized_payload_json, payload_sha256, attribution_text,
          fetched_at_utc, expires_at_utc, is_stale
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.sourceId,
        input.candidateId ?? null,
        input.externalId,
        input.externalLsidOrUri ?? null,
        input.validExternalId ?? null,
        input.externalStatus ?? null,
        input.externalScientificName,
        input.externalAuthority ?? null,
        input.sourceModifiedAt ?? null,
        input.snapshotVersion ?? null,
        JSON.stringify(input.normalizedPayload),
        input.payloadSha256,
        input.attributionText,
        fetchedAtUtc,
        input.expiresAtUtc ?? null,
        input.isStale ? 1 : 0
      );

    return this.getSourceRecordById(id)!;
  }

  public getSourceRecordById(recordId: string): TaxonomySourceRecord | null {
    const row = this.db
      .prepare('SELECT * FROM taxonomy_source_records WHERE id = ?')
      .get(recordId) as TaxonomySourceRecordRow | undefined;
    return row ? mapSourceRecordRow(row) : null;
  }

  public listSourceRecordsByCandidate(candidateId: string): TaxonomySourceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM taxonomy_source_records
         WHERE candidate_id = ?
         ORDER BY fetched_at_utc DESC, id ASC`
      )
      .all(candidateId) as TaxonomySourceRecordRow[];
    return rows.map(mapSourceRecordRow);
  }

  public listSourceRecordsByExternalId(
    sourceId: string,
    externalId: string
  ): TaxonomySourceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM taxonomy_source_records
         WHERE source_id = ? AND external_id = ?
         ORDER BY fetched_at_utc DESC, id ASC`
      )
      .all(sourceId, externalId) as TaxonomySourceRecordRow[];
    return rows.map(mapSourceRecordRow);
  }

  // ---------------------------------------------------------------------------
  // Review Events (strictly append-only)
  // ---------------------------------------------------------------------------

  public appendReviewEvent(input: CreateTaxonomyReviewEventInput): TaxonomyReviewEvent {
    const id = input.id ?? `tre-${randomUUID()}`;
    const createdAtUtc = input.createdAtUtc ?? nowUtcIso();

    this.db
      .prepare(
        `INSERT INTO taxonomy_review_events (
          id, candidate_id, event_type, from_status, to_status,
          actor_type, actor_user_id, actor_role_snapshot,
          reason_code, note, published_species_id, duplicate_target_id,
          metadata_json, request_id, created_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.candidateId,
        input.eventType,
        input.fromStatus,
        input.toStatus,
        input.actorType,
        input.actorUserId ?? null,
        input.actorRoleSnapshot ?? null,
        input.reasonCode ?? null,
        input.note ?? null,
        input.publishedSpeciesId ?? null,
        input.duplicateTargetId ?? null,
        JSON.stringify(input.metadata ?? {}),
        input.requestId ?? null,
        createdAtUtc
      );

    const row = this.db
      .prepare('SELECT * FROM taxonomy_review_events WHERE id = ?')
      .get(id) as TaxonomyReviewEventRow;
    return mapReviewEventRow(row);
  }

  public listReviewEventsByCandidate(candidateId: string): TaxonomyReviewEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM taxonomy_review_events
         WHERE candidate_id = ?
         ORDER BY created_at_utc ASC, id ASC`
      )
      .all(candidateId) as TaxonomyReviewEventRow[];
    return rows.map(mapReviewEventRow);
  }

  // ---------------------------------------------------------------------------
  // ENC-03 Discovery & Importer helpers (NO publication, NO FishBase activation)
  // ---------------------------------------------------------------------------

  public updateSourceSyncMetadata(
    sourceId: string,
    update: { lastSnapshotVersion: string | null; lastSyncedAtUtc: string }
  ): TaxonomySource | null {
    const existing = this.getSourceById(sourceId);
    if (!existing) {
      return null;
    }
    this.db
      .prepare(
        `UPDATE taxonomy_sources
         SET last_snapshot_version = ?,
             last_synced_at_utc = ?,
             updated_at_utc = ?
         WHERE id = ?`
      )
      .run(update.lastSnapshotVersion, update.lastSyncedAtUtc, nowUtcIso(), sourceId);
    return this.getSourceById(sourceId);
  }

  public findCandidateByPrimaryExternalId(
    sourceId: string,
    externalId: string
  ): TaxonomyCandidate | null {
    const row = this.db
      .prepare(
        `SELECT * FROM taxonomy_candidates
         WHERE primary_source_id = ? AND primary_external_id = ?
         ORDER BY created_at_utc ASC, id ASC
         LIMIT 1`
      )
      .get(sourceId, externalId) as TaxonomyCandidateRow | undefined;
    return row ? mapCandidateRow(row) : null;
  }

  public findCandidatesByScientificNameKey(scientificNameKey: string): TaxonomyCandidate[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM taxonomy_candidates
         WHERE scientific_name_key = ?
         ORDER BY created_at_utc ASC, id ASC`
      )
      .all(scientificNameKey) as TaxonomyCandidateRow[];
    return rows.map(mapCandidateRow);
  }

  public findCandidateNamesBySearchKeys(
    searchKeys: readonly string[],
    limit: number = 50
  ): TaxonomyCandidateName[] {
    const uniqueKeys = [...new Set(searchKeys.filter((k) => k.trim().length > 0))];
    if (uniqueKeys.length === 0) {
      return [];
    }
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const placeholders = uniqueKeys.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM taxonomy_candidate_names
         WHERE search_key IN (${placeholders})
         ORDER BY is_preferred DESC, id ASC
         LIMIT ?`
      )
      .all(...uniqueKeys, safeLimit) as TaxonomyCandidateNameRow[];
    return rows.map(mapCandidateNameRow);
  }

  /**
   * Updates descriptive and scoring metadata ONLY for a PENDING_REVIEW candidate.
   * Never transitions status and never touches published_species_id.
   */
  public refreshPendingCandidateMetadata(
    candidateId: string,
    patch: {
      scientificAuthority?: string | null;
      taxonomicRank?: string | null;
      taxonomicStatus?: TaxonomicStatus;
      acceptedScientificName?: string | null;
      classification?: TaxonomyClassification | null;
      environmentFlags?: TaxonomyEnvironmentFlags | null;
      matchScore: number;
      matchBreakdown: Record<string, unknown>;
      hasProviderConflict: boolean;
      conflictFlags: string[];
      updatedAtUtc?: string;
    }
  ): TaxonomyCandidate | null {
    const updatedAtUtc = patch.updatedAtUtc ?? nowUtcIso();
    const result = this.db
      .prepare(
        `UPDATE taxonomy_candidates
         SET scientific_authority = COALESCE(?, scientific_authority),
             taxonomic_rank = COALESCE(?, taxonomic_rank),
             taxonomic_status = COALESCE(?, taxonomic_status),
             accepted_scientific_name = COALESCE(?, accepted_scientific_name),
             classification_json = COALESCE(?, classification_json),
             environment_flags_json = COALESCE(?, environment_flags_json),
             match_score = ?,
             match_breakdown_json = ?,
             has_provider_conflict = ?,
             conflict_flags_json = ?,
             row_version = row_version + 1,
             updated_at_utc = ?
         WHERE id = ? AND status = 'PENDING_REVIEW'`
      )
      .run(
        patch.scientificAuthority ?? null,
        patch.taxonomicRank ?? null,
        patch.taxonomicStatus ?? null,
        patch.acceptedScientificName ?? null,
        patch.classification ? JSON.stringify(patch.classification) : null,
        patch.environmentFlags ? JSON.stringify(patch.environmentFlags) : null,
        Math.max(0, Math.min(100, Math.round(patch.matchScore))),
        JSON.stringify(patch.matchBreakdown),
        patch.hasProviderConflict ? 1 : 0,
        JSON.stringify(patch.conflictFlags),
        updatedAtUtc,
        candidateId
      );

    if (result.changes === 0) {
      return null;
    }
    return this.getCandidateById(candidateId);
  }

  public ensureCandidateName(input: CreateTaxonomyCandidateNameInput): {
    name: TaxonomyCandidateName;
    created: boolean;
  } {
    const existing = this.db
      .prepare(
        `SELECT * FROM taxonomy_candidate_names
         WHERE candidate_id = ?
           AND name_type = ?
           AND language_tag = ?
           AND normalized_name = ?
         LIMIT 1`
      )
      .get(
        input.candidateId,
        input.nameType,
        input.languageTag,
        input.normalizedName
      ) as TaxonomyCandidateNameRow | undefined;

    if (existing) {
      return { name: mapCandidateNameRow(existing), created: false };
    }
    return { name: this.addCandidateName(input), created: true };
  }

  public findLatestSourceRecord(
    sourceId: string,
    externalId: string
  ): TaxonomySourceRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM taxonomy_source_records
         WHERE source_id = ? AND external_id = ?
         ORDER BY fetched_at_utc DESC, id DESC
         LIMIT 1`
      )
      .get(sourceId, externalId) as TaxonomySourceRecordRow | undefined;
    return row ? mapSourceRecordRow(row) : null;
  }

  public findSourceRecordsByScientificName(
    sourceId: string,
    query: string,
    limit: number = 25
  ): TaxonomySourceRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const trimmed = query.trim();
    if (!trimmed) {
      return [];
    }
    const escaped = trimmed.replace(/[\\%_]/g, '\\$&');
    const rows = this.db
      .prepare(
        `SELECT * FROM taxonomy_source_records
         WHERE source_id = ?
           AND (
             external_scientific_name = ? COLLATE NOCASE
             OR external_scientific_name LIKE ? ESCAPE '\\' COLLATE NOCASE
           )
         ORDER BY
           CASE WHEN external_scientific_name = ? COLLATE NOCASE THEN 0 ELSE 1 END ASC,
           fetched_at_utc DESC,
           id ASC
         LIMIT ?`
      )
      .all(sourceId, trimmed, `${escaped}%`, trimmed, safeLimit) as TaxonomySourceRecordRow[];
    return rows.map(mapSourceRecordRow);
  }

  public listRecentSourceRecordsBySource(
    sourceId: string,
    limit: number = 200
  ): TaxonomySourceRecord[] {
    const safeLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM taxonomy_source_records
         WHERE source_id = ?
         ORDER BY fetched_at_utc DESC, id ASC
         LIMIT ?`
      )
      .all(sourceId, safeLimit) as TaxonomySourceRecordRow[];
    return rows.map(mapSourceRecordRow);
  }

  public findSourceRecordByHash(
    sourceId: string,
    externalId: string,
    payloadSha256: string,
    snapshotVersion: string | null
  ): TaxonomySourceRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM taxonomy_source_records
         WHERE source_id = ?
           AND external_id = ?
           AND payload_sha256 = ?
           AND (
             (snapshot_version IS NULL AND ? IS NULL)
             OR snapshot_version = ?
           )
         LIMIT 1`
      )
      .get(
        sourceId,
        externalId,
        payloadSha256,
        snapshotVersion,
        snapshotVersion
      ) as TaxonomySourceRecordRow | undefined;
    return row ? mapSourceRecordRow(row) : null;
  }

  public upsertSourceRecordForSnapshot(input: CreateTaxonomySourceRecordInput): {
    record: TaxonomySourceRecord;
    created: boolean;
  } {
    const existing = this.findSourceRecordByHash(
      input.sourceId,
      input.externalId,
      input.payloadSha256,
      input.snapshotVersion ?? null
    );
    if (existing) {
      if (input.candidateId && !existing.candidateId) {
        this.linkSourceRecordToCandidate(existing.id, input.candidateId);
        return { record: this.getSourceRecordById(existing.id)!, created: false };
      }
      return { record: existing, created: false };
    }
    return { record: this.recordSourceObservation(input), created: true };
  }

  public linkSourceRecordToCandidate(recordId: string, candidateId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE taxonomy_source_records
         SET candidate_id = ?
         WHERE id = ? AND (candidate_id IS NULL OR candidate_id = ?)`
      )
      .run(candidateId, recordId, candidateId);
    return result.changes > 0;
  }

  public markSourceRecordStale(recordId: string, isStale: boolean): boolean {
    const result = this.db
      .prepare(
        `UPDATE taxonomy_source_records
         SET is_stale = ?
         WHERE id = ?`
      )
      .run(isStale ? 1 : 0, recordId);
    return result.changes > 0;
  }

  public runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  public runInImmediateTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  // ---------------------------------------------------------------------------
  // ENC-04 Review workflow & controlled atomic publication helpers
  // Strictly NO update/delete methods on append-only taxonomy_review_events.
  // ---------------------------------------------------------------------------

  public speciesExistsById(speciesId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS found FROM fish_species WHERE id = ? LIMIT 1')
      .get(speciesId) as { found: number } | undefined;
    return row !== undefined;
  }

  /**
   * Atomically transitions a candidate using optimistic locking
   * (`WHERE id = ? AND status = ? AND row_version = ?`) and appends
   * an immutable audit event in the same SQLite transaction.
   * Returns null when the optimistic lock or expected status does not match.
   */
  public transitionCandidateStatusAtomic(params: {
    candidateId: string;
    fromStatus: TaxonomyCandidateStatus;
    toStatus: TaxonomyCandidateStatus;
    expectedVersion: number;
    eventType: TaxonomyReviewEventType;
    actorUserId: string;
    actorRoleSnapshot: string;
    reasonCode?: string | null;
    note?: string | null;
    duplicateOfCandidateId?: string | null;
    duplicateOfSpeciesId?: string | null;
    clearDuplicateTargets?: boolean;
    editorialDraft?: Record<string, unknown> | null;
    withdrawnAtUtc?: string | null;
    requestId?: string | null;
    metadata?: Record<string, unknown>;
    decidedAtUtc?: string;
  }): { candidate: TaxonomyCandidate; event: TaxonomyReviewEvent } | null {
    return this.runInTransaction(() => {
      const now = params.decidedAtUtc ?? nowUtcIso();
      const setClauses: string[] = [
        'status = ?',
        'decision_reason_code = ?',
        'decision_note = ?',
        'decided_by_user_id = ?',
        'decided_at_utc = ?',
        'row_version = row_version + 1',
        'updated_at_utc = ?',
      ];
      const setParams: Array<string | number | null> = [
        params.toStatus,
        params.reasonCode ?? null,
        params.note ?? null,
        params.actorUserId,
        now,
        now,
      ];

      if (params.clearDuplicateTargets) {
        setClauses.push('duplicate_of_candidate_id = NULL');
        setClauses.push('duplicate_of_species_id = NULL');
      } else if (
        params.duplicateOfCandidateId !== undefined ||
        params.duplicateOfSpeciesId !== undefined
      ) {
        setClauses.push('duplicate_of_candidate_id = ?');
        setParams.push(params.duplicateOfCandidateId ?? null);
        setClauses.push('duplicate_of_species_id = ?');
        setParams.push(params.duplicateOfSpeciesId ?? null);
      }

      if (params.editorialDraft !== undefined) {
        setClauses.push('editorial_draft_json = ?');
        setParams.push(params.editorialDraft ? JSON.stringify(params.editorialDraft) : null);
      }

      if (params.withdrawnAtUtc !== undefined) {
        setClauses.push('withdrawn_at_utc = ?');
        setParams.push(params.withdrawnAtUtc);
      }

      const result = this.db
        .prepare(
          `UPDATE taxonomy_candidates
           SET ${setClauses.join(', ')}
           WHERE id = ? AND status = ? AND row_version = ?`
        )
        .run(...setParams, params.candidateId, params.fromStatus, params.expectedVersion);

      if (result.changes === 0) {
        return null;
      }

      const updated = this.getCandidateById(params.candidateId)!;
      const duplicateTargetId =
        params.duplicateOfCandidateId ?? params.duplicateOfSpeciesId ?? null;
      const publishedSpeciesId =
        params.toStatus === 'WITHDRAWN' ? updated.publishedSpeciesId : null;

      const event = this.appendReviewEvent({
        candidateId: params.candidateId,
        eventType: params.eventType,
        fromStatus: params.fromStatus,
        toStatus: params.toStatus,
        actorType: 'ADMIN_USER',
        actorUserId: params.actorUserId,
        actorRoleSnapshot: params.actorRoleSnapshot,
        reasonCode: params.reasonCode ?? null,
        note: params.note ?? null,
        publishedSpeciesId,
        duplicateTargetId,
        metadata: params.metadata ?? {},
        requestId: params.requestId ?? null,
        createdAtUtc: now,
      });

      return { candidate: updated, event };
    });
  }

  /**
   * Atomically publishes an APPROVED candidate into fish_species.
   * Uses strictly candidate.canonical_scientific_name for fish_species.scientific_name.
   * Any failure rolls back fish_species, taxonomy_candidates, and taxonomy_review_events.
   */
  public publishCandidateAtomically(params: {
    candidateId: string;
    expectedVersion: number;
    speciesId: string;
    fishingProfile: EditorialFishingProfileInput;
    actorUserId: string;
    actorRoleSnapshot: string;
    note?: string | null;
    requestId?: string | null;
    metadata?: Record<string, unknown>;
    publishedAtUtc?: string;
  }):
    | { outcome: 'OK'; species: FishSpecies; candidate: TaxonomyCandidate; event: TaxonomyReviewEvent }
    | {
        outcome: 'CONFLICT';
        reason: 'STATUS_OR_VERSION_MISMATCH' | 'SPECIES_ID_EXISTS' | 'ALREADY_PUBLISHED';
      } {
    const tx = this.db.transaction(() => {
      const candidate = this.getCandidateById(params.candidateId);
      if (
        !candidate ||
        candidate.status !== 'APPROVED' ||
        candidate.rowVersion !== params.expectedVersion
      ) {
        return { outcome: 'CONFLICT' as const, reason: 'STATUS_OR_VERSION_MISMATCH' as const };
      }

      if (candidate.publishedSpeciesId !== null) {
        return { outcome: 'CONFLICT' as const, reason: 'ALREADY_PUBLISHED' as const };
      }

      if (this.speciesExistsById(params.speciesId)) {
        return { outcome: 'CONFLICT' as const, reason: 'SPECIES_ID_EXISTS' as const };
      }

      const now = params.publishedAtUtc ?? nowUtcIso();
      const profile = params.fishingProfile;
      const moroccanName =
        profile.moroccanName !== undefined && profile.moroccanName.trim().length > 0
          ? profile.moroccanName.trim()
          : null;
      const minLegalSizeCm =
        profile.minLegalSizeCm !== undefined ? profile.minLegalSizeCm : null;

      // 1. Insert official public species row using strictly canonicalScientificName
      this.db
        .prepare(
          `INSERT INTO fish_species (
            id, common_name, scientific_name, moroccan_name, category,
            preferred_bait, optimal_tide, optimal_water_temp_min,
            optimal_water_temp_max, optimal_wind_max_kmh, description, min_legal_size_cm
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.speciesId,
          profile.commonName,
          candidate.canonicalScientificName,
          moroccanName,
          profile.category,
          JSON.stringify(profile.preferredBait),
          profile.optimalTide,
          profile.optimalWaterTempMin,
          profile.optimalWaterTempMax,
          profile.optimalWindMaxKmh,
          profile.description,
          minLegalSizeCm
        );

      // 2. Atomically transition candidate to PUBLISHED with optimistic lock and single-publish guard
      const updateResult = this.db
        .prepare(
          `UPDATE taxonomy_candidates
           SET status = 'PUBLISHED',
               published_species_id = ?,
               published_at_utc = ?,
               decision_reason_code = 'PUBLISHED_BY_ADMIN',
               decision_note = ?,
               decided_by_user_id = ?,
               decided_at_utc = ?,
               row_version = row_version + 1,
               updated_at_utc = ?
           WHERE id = ?
             AND status = 'APPROVED'
             AND row_version = ?
             AND published_species_id IS NULL`
        )
        .run(
          params.speciesId,
          now,
          params.note ?? null,
          params.actorUserId,
          now,
          now,
          params.candidateId,
          params.expectedVersion
        );

      if (updateResult.changes === 0) {
        // Trigger full transaction rollback by throwing
        throw new Error('CONCURRENT_PUBLISH_CONFLICT');
      }

      const updatedCandidate = this.getCandidateById(params.candidateId)!;

      // 3. Append immutable PUBLISHED audit event inside the same transaction
      const event = this.appendReviewEvent({
        candidateId: params.candidateId,
        eventType: 'PUBLISHED',
        fromStatus: 'APPROVED',
        toStatus: 'PUBLISHED',
        actorType: 'ADMIN_USER',
        actorUserId: params.actorUserId,
        actorRoleSnapshot: params.actorRoleSnapshot,
        reasonCode: 'PUBLISHED_BY_ADMIN',
        note: params.note ?? null,
        publishedSpeciesId: params.speciesId,
        metadata: {
          ...(params.metadata ?? {}),
          editorialConfirmation: true,
          ...(profile.minLegalSizeReference
            ? { minLegalSizeReference: profile.minLegalSizeReference }
            : {}),
        },
        requestId: params.requestId ?? null,
        createdAtUtc: now,
      });

      const species: FishSpecies = {
        id: params.speciesId,
        commonName: profile.commonName,
        scientificName: candidate.canonicalScientificName,
        ...(moroccanName !== null ? { moroccanName } : {}),
        category: profile.category,
        preferredBait: [...profile.preferredBait],
        optimalTide: profile.optimalTide,
        optimalWaterTempMin: profile.optimalWaterTempMin,
        optimalWaterTempMax: profile.optimalWaterTempMax,
        optimalWindMaxKmh: profile.optimalWindMaxKmh,
        description: profile.description,
        ...(minLegalSizeCm !== null ? { minLegalSizeCm } : {}),
      };

      return { outcome: 'OK' as const, species, candidate: updatedCandidate, event };
    });

    return tx.immediate();
  }
}
