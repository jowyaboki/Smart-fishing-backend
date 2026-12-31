export type TaxonomyProviderKind = 'REST_API' | 'BATCH_CSV' | 'BATCH_PARQUET';

export type TaxonomyCandidateStatus =
  | 'PENDING_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'DUPLICATE'
  | 'PUBLISHED'
  | 'WITHDRAWN';

export type TaxonomicStatus =
  | 'ACCEPTED'
  | 'SYNONYM'
  | 'UNACCEPTED'
  | 'TAXON_INQUIRENDUM'
  | 'UNKNOWN';

export type TaxonomyNameType =
  | 'SCIENTIFIC_ACCEPTED'
  | 'SCIENTIFIC_SYNONYM'
  | 'SCIENTIFIC_OTHER'
  | 'VERNACULAR';

export type TaxonomyLanguageTag =
  | 'fr'
  | 'en'
  | 'ar'
  | 'ary-Arab'
  | 'ary-Latn'
  | 'la-x-taxon'
  | 'es'
  | 'und';

export type TaxonomyScript = 'LATN' | 'ARAB' | 'MIXED' | 'OTHER';

export type TaxonomyProvenanceOrigin = 'EXTERNAL_SOURCE' | 'EDITORIAL_CURATED';

export type TaxonomyReviewEventType =
  | 'CREATED'
  | 'SOURCE_REFRESHED'
  | 'RESCORED'
  | 'APPROVED'
  | 'REJECTED'
  | 'MARKED_DUPLICATE'
  | 'PUBLISHED'
  | 'WITHDRAWN'
  | 'REOPENED_FOR_REVIEW'
  | 'EDITORIAL_DRAFT_UPDATED';

export type TaxonomyReviewActorType = 'ADMIN_USER' | 'SYSTEM_INGEST';

export const TAXONOMY_PROVIDER_KINDS: readonly TaxonomyProviderKind[] = [
  'REST_API',
  'BATCH_CSV',
  'BATCH_PARQUET',
] as const;

export const TAXONOMY_CANDIDATE_STATUSES: readonly TaxonomyCandidateStatus[] = [
  'PENDING_REVIEW',
  'APPROVED',
  'REJECTED',
  'DUPLICATE',
  'PUBLISHED',
  'WITHDRAWN',
] as const;

export const TAXONOMIC_STATUSES: readonly TaxonomicStatus[] = [
  'ACCEPTED',
  'SYNONYM',
  'UNACCEPTED',
  'TAXON_INQUIRENDUM',
  'UNKNOWN',
] as const;

export const TAXONOMY_NAME_TYPES: readonly TaxonomyNameType[] = [
  'SCIENTIFIC_ACCEPTED',
  'SCIENTIFIC_SYNONYM',
  'SCIENTIFIC_OTHER',
  'VERNACULAR',
] as const;

export const TAXONOMY_LANGUAGE_TAGS: readonly TaxonomyLanguageTag[] = [
  'fr',
  'en',
  'ar',
  'ary-Arab',
  'ary-Latn',
  'la-x-taxon',
  'es',
  'und',
] as const;

export const TAXONOMY_SCRIPTS: readonly TaxonomyScript[] = [
  'LATN',
  'ARAB',
  'MIXED',
  'OTHER',
] as const;

export const TAXONOMY_PROVENANCE_ORIGINS: readonly TaxonomyProvenanceOrigin[] = [
  'EXTERNAL_SOURCE',
  'EDITORIAL_CURATED',
] as const;

export const TAXONOMY_REVIEW_EVENT_TYPES: readonly TaxonomyReviewEventType[] = [
  'CREATED',
  'SOURCE_REFRESHED',
  'RESCORED',
  'APPROVED',
  'REJECTED',
  'MARKED_DUPLICATE',
  'PUBLISHED',
  'WITHDRAWN',
  'REOPENED_FOR_REVIEW',
  'EDITORIAL_DRAFT_UPDATED',
] as const;

export interface TaxonomyClassification {
  kingdom?: string | null;
  phylum?: string | null;
  class?: string | null;
  order?: string | null;
  family?: string | null;
  genus?: string | null;
}

export interface TaxonomyEnvironmentFlags {
  isMarine?: boolean | null;
  isBrackish?: boolean | null;
  isFreshwater?: boolean | null;
  isTerrestrial?: boolean | null;
  isExtinct?: boolean | null;
}

export interface TaxonomySource {
  id: string;
  displayName: string;
  providerKind: TaxonomyProviderKind;
  baseUrl: string | null;
  documentationUrl: string;
  licenseIdentifier: string;
  commercialUseAllowed: boolean;
  redistributionPolicy: string;
  attributionTemplate: string;
  isEnabled: boolean;
  cacheTtlSeconds: number;
  lastSnapshotVersion: string | null;
  lastSyncedAtUtc: string | null;
  createdAtUtc: string;
  updatedAtUtc: string;
}

export interface TaxonomyCandidate {
  id: string;
  status: TaxonomyCandidateStatus;
  canonicalScientificName: string;
  scientificNameKey: string;
  scientificAuthority: string | null;
  taxonomicRank: string | null;
  taxonomicStatus: TaxonomicStatus;
  acceptedScientificName: string | null;
  primarySourceId: string | null;
  primaryExternalId: string | null;
  classification: TaxonomyClassification | null;
  environmentFlags: TaxonomyEnvironmentFlags | null;
  matchScore: number;
  matchBreakdown: Record<string, unknown>;
  hasProviderConflict: boolean;
  conflictFlags: string[];
  editorialDraft: Record<string, unknown> | null;
  publishedSpeciesId: string | null;
  duplicateOfCandidateId: string | null;
  duplicateOfSpeciesId: string | null;
  decisionReasonCode: string | null;
  decisionNote: string | null;
  decidedByUserId: string | null;
  decidedAtUtc: string | null;
  publishedAtUtc: string | null;
  withdrawnAtUtc: string | null;
  rowVersion: number;
  createdAtUtc: string;
  updatedAtUtc: string;
}

export interface TaxonomyCandidateName {
  id: string;
  candidateId: string;
  sourceRecordId: string | null;
  nameType: TaxonomyNameType;
  languageTag: string;
  script: TaxonomyScript;
  regionScope: string | null;
  rawName: string;
  normalizedName: string;
  searchKey: string;
  translitKey: string | null;
  isPreferred: boolean;
  provenanceOrigin: TaxonomyProvenanceOrigin;
  createdAtUtc: string;
}

export interface TaxonomySourceRecord {
  id: string;
  sourceId: string;
  candidateId: string | null;
  externalId: string;
  externalLsidOrUri: string | null;
  validExternalId: string | null;
  externalStatus: string | null;
  externalScientificName: string;
  externalAuthority: string | null;
  sourceModifiedAt: string | null;
  snapshotVersion: string | null;
  normalizedPayload: Record<string, unknown>;
  payloadSha256: string;
  attributionText: string;
  fetchedAtUtc: string;
  expiresAtUtc: string | null;
  isStale: boolean;
}

export interface TaxonomyReviewEvent {
  id: string;
  candidateId: string;
  eventType: TaxonomyReviewEventType;
  fromStatus: TaxonomyCandidateStatus | null;
  toStatus: TaxonomyCandidateStatus;
  actorType: TaxonomyReviewActorType;
  actorUserId: string | null;
  actorRoleSnapshot: string | null;
  reasonCode: string | null;
  note: string | null;
  publishedSpeciesId: string | null;
  duplicateTargetId: string | null;
  metadata: Record<string, unknown>;
  requestId: string | null;
  createdAtUtc: string;
}

export interface CreateTaxonomyCandidateInput {
  id?: string;
  status?: TaxonomyCandidateStatus;
  canonicalScientificName: string;
  scientificNameKey: string;
  scientificAuthority?: string | null;
  taxonomicRank?: string | null;
  taxonomicStatus?: TaxonomicStatus;
  acceptedScientificName?: string | null;
  primarySourceId?: string | null;
  primaryExternalId?: string | null;
  classification?: TaxonomyClassification | null;
  environmentFlags?: TaxonomyEnvironmentFlags | null;
  matchScore?: number;
  matchBreakdown?: Record<string, unknown>;
  hasProviderConflict?: boolean;
  conflictFlags?: string[];
  editorialDraft?: Record<string, unknown> | null;
  duplicateOfCandidateId?: string | null;
  duplicateOfSpeciesId?: string | null;
  decisionReasonCode?: string | null;
  decisionNote?: string | null;
  decidedByUserId?: string | null;
  decidedAtUtc?: string | null;
  publishedSpeciesId?: string | null;
  publishedAtUtc?: string | null;
  withdrawnAtUtc?: string | null;
  createdAtUtc?: string;
  updatedAtUtc?: string;
}

export interface CreateTaxonomyCandidateNameInput {
  id?: string;
  candidateId: string;
  sourceRecordId?: string | null;
  nameType: TaxonomyNameType;
  languageTag: string;
  script: TaxonomyScript;
  regionScope?: string | null;
  rawName: string;
  normalizedName: string;
  searchKey: string;
  translitKey?: string | null;
  isPreferred?: boolean;
  provenanceOrigin: TaxonomyProvenanceOrigin;
  createdAtUtc?: string;
}

export interface CreateTaxonomySourceRecordInput {
  id?: string;
  sourceId: string;
  candidateId?: string | null;
  externalId: string;
  externalLsidOrUri?: string | null;
  validExternalId?: string | null;
  externalStatus?: string | null;
  externalScientificName: string;
  externalAuthority?: string | null;
  sourceModifiedAt?: string | null;
  snapshotVersion?: string | null;
  normalizedPayload: Record<string, unknown>;
  payloadSha256: string;
  attributionText: string;
  fetchedAtUtc?: string;
  expiresAtUtc?: string | null;
  isStale?: boolean;
}

export interface CreateTaxonomyReviewEventInput {
  id?: string;
  candidateId: string;
  eventType: TaxonomyReviewEventType;
  fromStatus: TaxonomyCandidateStatus | null;
  toStatus: TaxonomyCandidateStatus;
  actorType: TaxonomyReviewActorType;
  actorUserId?: string | null;
  actorRoleSnapshot?: string | null;
  reasonCode?: string | null;
  note?: string | null;
  publishedSpeciesId?: string | null;
  duplicateTargetId?: string | null;
  metadata?: Record<string, unknown>;
  requestId?: string | null;
  createdAtUtc?: string;
}

export interface ListTaxonomyCandidatesFilters {
  status?: TaxonomyCandidateStatus;
  hasProviderConflict?: boolean;
  minScore?: number;
  primarySourceId?: string;
  scientificNameKey?: string;
  limit?: number;
  offset?: number;
}
