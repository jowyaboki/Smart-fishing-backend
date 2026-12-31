import { createHash } from 'crypto';
import type {
  TaxonomicStatus,
  TaxonomyClassification,
  TaxonomyEnvironmentFlags,
  TaxonomyLanguageTag,
  TaxonomyScript,
} from '../../../domain/taxonomyModels';

export type TaxonomySourceId = 'worms' | 'fao-asfis' | 'fishbase';

export type ActiveDiscoverySourceId = 'worms' | 'fao-asfis';

export const ACTIVE_DISCOVERY_SOURCE_IDS: readonly ActiveDiscoverySourceId[] = [
  'worms',
  'fao-asfis',
] as const;

export const DISABLED_COMMERCIAL_SOURCE_IDS: readonly TaxonomySourceId[] = ['fishbase'] as const;

export type ProviderExecutionStatus = 'OK' | 'TIMEOUT' | 'ERROR' | 'CIRCUIT_OPEN' | 'DISABLED';

export type TaxonomyDiscoveryQueryType = 'scientific' | 'vernacular' | 'external_id';

export type DataCertainty =
  | 'VERIFIED'
  | 'ABSENT'
  | 'UNDOCUMENTED'
  | 'UNVERIFIED'
  | 'CONFLICTING';

export interface ProviderVernacularObservation {
  rawName: string;
  languageTag: TaxonomyLanguageTag;
  languageCodeRaw: string | null;
  script: TaxonomyScript;
  regionScope: string | null;
  isPreferred: boolean;
}

export interface ProviderFieldProvenance {
  authority: DataCertainty;
  taxonomicStatus: DataCertainty;
  classification: DataCertainty;
  environmentFlags: DataCertainty;
  vernaculars: DataCertainty;
}

export interface ProviderTaxonObservation {
  sourceId: ActiveDiscoverySourceId;
  externalId: string;
  externalLsidOrUri: string | null;
  validExternalId: string | null;
  externalStatusRaw: string | null;
  taxonomicStatus: TaxonomicStatus;
  unacceptReason: string | null;
  scientificName: string;
  scientificAuthority: string | null;
  acceptedScientificName: string | null;
  acceptedAuthority: string | null;
  taxonomicRank: string | null;
  classification: TaxonomyClassification;
  environmentFlags: TaxonomyEnvironmentFlags | null;
  vernaculars: ProviderVernacularObservation[];
  attributionText: string;
  referenceUrl: string | null;
  sourceModifiedAt: string | null;
  snapshotVersion: string | null;
  fetchedAtUtc: string;
  expiresAtUtc: string | null;
  isStale: boolean;
  fromCache: 'NONE' | 'L1_MEMORY' | 'L2_SQLITE' | 'L2_STALE_FALLBACK';
  payloadSha256: string;
  certainty: ProviderFieldProvenance;
  normalizedPayload: Record<string, unknown>;
}

export interface ProviderLookupQuery {
  query: string;
  queryType: TaxonomyDiscoveryQueryType;
  externalSource?: ActiveDiscoverySourceId;
  marineOnly?: boolean;
  limit: number;
  signal?: AbortSignal;
  requestId?: string;
}

export interface ProviderLookupResult {
  sourceId: ActiveDiscoverySourceId;
  status: ProviderExecutionStatus;
  observations: ProviderTaxonObservation[];
  fromCache: boolean;
  isStale: boolean;
  durationMs: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface TaxonomyProvider {
  readonly sourceId: ActiveDiscoverySourceId;
  lookup(query: ProviderLookupQuery): Promise<ProviderLookupResult>;
}

export class ProviderSecurityError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProviderSecurityError';
    this.code = code;
    Object.setPrototypeOf(this, ProviderSecurityError.prototype);
  }
}

export class ProviderTimeoutError extends Error {
  public readonly timeoutMs: number;

  constructor(timeoutMs: number, message: string = `Provider request timed out after ${timeoutMs}ms`) {
    super(message);
    this.name = 'ProviderTimeoutError';
    this.timeoutMs = timeoutMs;
    Object.setPrototypeOf(this, ProviderTimeoutError.prototype);
  }
}

export class ProviderAbortError extends Error {
  constructor(message: string = 'Provider request was cancelled by caller') {
    super(message);
    this.name = 'ProviderAbortError';
    Object.setPrototypeOf(this, ProviderAbortError.prototype);
  }
}

export class ProviderCircuitOpenError extends Error {
  public readonly sourceId: TaxonomySourceId;
  public readonly cooldownRemainingMs: number;

  constructor(sourceId: TaxonomySourceId, cooldownRemainingMs: number) {
    super(`Provider '${sourceId}' circuit is OPEN (cooldown remaining: ${cooldownRemainingMs}ms)`);
    this.name = 'ProviderCircuitOpenError';
    this.sourceId = sourceId;
    this.cooldownRemainingMs = cooldownRemainingMs;
    Object.setPrototypeOf(this, ProviderCircuitOpenError.prototype);
  }
}

export class ProviderResponseTooLargeError extends Error {
  public readonly maxBytes: number;
  public readonly observedBytes: number;

  constructor(maxBytes: number, observedBytes: number) {
    super(`Provider response exceeded maximum allowed size (${observedBytes} > ${maxBytes} bytes)`);
    this.name = 'ProviderResponseTooLargeError';
    this.maxBytes = maxBytes;
    this.observedBytes = observedBytes;
    Object.setPrototypeOf(this, ProviderResponseTooLargeError.prototype);
  }
}

export class ProviderInvalidPayloadError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProviderInvalidPayloadError';
    this.code = code;
    Object.setPrototypeOf(this, ProviderInvalidPayloadError.prototype);
  }
}

export class ProviderHttpStatusError extends Error {
  public readonly statusCode: number;
  public readonly retryAfterMs?: number;

  constructor(statusCode: number, retryAfterMs?: number) {
    super(`Provider returned HTTP status ${statusCode}`);
    this.name = 'ProviderHttpStatusError';
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
    Object.setPrototypeOf(this, ProviderHttpStatusError.prototype);
  }
}

function stableSortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableSortKeys);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = stableSortKeys((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function computePayloadSha256(payload: unknown): string {
  const serialized =
    typeof payload === 'string' || Buffer.isBuffer(payload)
      ? payload
      : JSON.stringify(stableSortKeys(payload));
  return createHash('sha256').update(serialized).digest('hex');
}

export function isTimestampFresh(expiresAtUtc: string | null, nowMs: number = Date.now()): boolean {
  if (!expiresAtUtc) {
    return false;
  }
  const expiresMs = Date.parse(expiresAtUtc);
  if (!Number.isFinite(expiresMs)) {
    return false;
  }
  return expiresMs > nowMs;
}
