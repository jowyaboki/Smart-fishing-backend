import { Resolver as DnsResolver } from 'dns/promises';
import type { IncomingMessage } from 'http';
import https from 'https';
import { isIP } from 'net';
import tls from 'tls';
import { z } from 'zod';
import { config } from '../../../config';
import { TaxonomyRepository } from '../../../data/taxonomyRepository';
import type {
  TaxonomicStatus,
  TaxonomyClassification,
  TaxonomyEnvironmentFlags,
  TaxonomyLanguageTag,
  TaxonomySourceRecord,
} from '../../../domain/taxonomyModels';
import { detectScript } from '../nameNormalization';
import {
  ProviderAbortError,
  ProviderCircuitOpenError,
  ProviderHttpStatusError,
  ProviderInvalidPayloadError,
  ProviderLookupQuery,
  ProviderLookupResult,
  ProviderResponseTooLargeError,
  ProviderSecurityError,
  ProviderTaxonObservation,
  ProviderTimeoutError,
  ProviderVernacularObservation,
  TaxonomyProvider,
  computePayloadSha256,
  isTimestampFresh,
} from './taxonomyProviderTypes';

export const WORMS_SOURCE_ID = 'worms' as const;
export const WORMS_ALLOWED_HOST = 'www.marinespecies.org';
export const WORMS_ALLOWED_PATH_PREFIX = '/rest/';
export const WORMS_BASE_URL = `https://${WORMS_ALLOWED_HOST}${WORMS_ALLOWED_PATH_PREFIX}`;
export const WORMS_DEFAULT_MAX_CONCURRENT = 2;
export const WORMS_DEFAULT_L1_MAX_ENTRIES = 500;
export const WORMS_CIRCUIT_FAILURE_THRESHOLD = 5;
export const WORMS_CIRCUIT_COOLDOWN_MS = 60_000;
export const WORMS_MAX_RETRY_AFTER_MS = 300_000;
export const WORMS_MAX_VERNACULARS_PER_RECORD = 100;
export const WORMS_MAX_RECORDS_PER_RESPONSE = 50;

const SAFE_TEXT_NO_MARKUP_RE = /^[^<>\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]*$/;
const APHIA_ID_RE = /^[1-9]\d{0,9}$/;
const CONTENT_LENGTH_RE = /^\d+$/;
const RETRY_AFTER_SECONDS_RE = /^\d+$/;

function boundedOptionalString(maxLen: number) {
  return z
    .union([z.string(), z.null(), z.undefined()])
    .transform((val) => {
      if (typeof val !== 'string') return null;
      const trimmed = val.trim();
      return trimmed.length === 0 ? null : trimmed;
    })
    .refine((val) => val === null || val.length <= maxLen, {
      message: `Field exceeds maximum length ${maxLen}`,
    })
    .refine((val) => val === null || SAFE_TEXT_NO_MARKUP_RE.test(val), {
      message: 'Field contains disallowed markup or control characters',
    });
}

function wormsFlagSchema() {
  return z
    .union([z.boolean(), z.number().int().min(0).max(1), z.null(), z.undefined()])
    .transform((val) => {
      if (val === null || val === undefined) return null;
      if (typeof val === 'boolean') return val;
      return val === 1;
    });
}

export const wormsAphiaRecordSchema = z
  .object({
    AphiaID: z.number().int().positive().max(2_147_483_647),
    url: z.string().max(512).optional().nullable(),
    scientificname: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(SAFE_TEXT_NO_MARKUP_RE, 'scientificname contains disallowed characters'),
    authority: boundedOptionalString(255),
    status: boundedOptionalString(80),
    unacceptreason: boundedOptionalString(255),
    taxonRankID: z.number().int().min(0).max(10_000).optional().nullable(),
    rank: boundedOptionalString(80),
    valid_AphiaID: z.number().int().positive().max(2_147_483_647).optional().nullable(),
    valid_name: boundedOptionalString(255),
    valid_authority: boundedOptionalString(255),
    parentNameUsageID: z.number().int().positive().max(2_147_483_647).optional().nullable(),
    kingdom: boundedOptionalString(120),
    phylum: boundedOptionalString(120),
    class: boundedOptionalString(120),
    order: boundedOptionalString(120),
    family: boundedOptionalString(120),
    genus: boundedOptionalString(120),
    citation: boundedOptionalString(1024),
    lsid: boundedOptionalString(255),
    isMarine: wormsFlagSchema(),
    isBrackish: wormsFlagSchema(),
    isFreshwater: wormsFlagSchema(),
    isTerrestrial: wormsFlagSchema(),
    isExtinct: wormsFlagSchema(),
    modified: boundedOptionalString(64),
  })
  .passthrough();

export type WormsAphiaRecord = z.infer<typeof wormsAphiaRecordSchema>;

export const wormsAphiaVernacularSchema = z
  .object({
    vernacular: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(SAFE_TEXT_NO_MARKUP_RE, 'vernacular contains disallowed characters'),
    language_code: boundedOptionalString(16),
    language: boundedOptionalString(80),
  })
  .passthrough();

export type WormsAphiaVernacular = z.infer<typeof wormsAphiaVernacularSchema>;

const wormsRecordsArraySchema = z.array(wormsAphiaRecordSchema).max(WORMS_MAX_RECORDS_PER_RESPONSE);
const wormsVernacularsArraySchema = z
  .array(wormsAphiaVernacularSchema)
  .max(WORMS_MAX_VERNACULARS_PER_RECORD);

// -----------------------------------------------------------------------------
// Strict URL & SSRF guards
// -----------------------------------------------------------------------------

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    result = ((result << 8) | n) >>> 0;
  }
  return result;
}

function isDisallowedIpv4(ip: string): boolean {
  const addr = parseIpv4ToUint32(ip);
  if (addr === null) return true;
  const inCidr = (baseIp: string, prefixLen: number): boolean => {
    const base = parseIpv4ToUint32(baseIp);
    if (base === null) return false;
    const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
    return (addr & mask) === (base & mask);
  };

  return (
    inCidr('0.0.0.0', 8) || // Current network / unspecified
    inCidr('10.0.0.0', 8) || // RFC1918 private
    inCidr('100.64.0.0', 10) || // CGNAT RFC6598
    inCidr('127.0.0.0', 8) || // Loopback
    inCidr('169.254.0.0', 16) || // Link-local / cloud metadata
    inCidr('172.16.0.0', 12) || // RFC1918 private
    inCidr('192.0.0.0', 24) || // IETF protocol assignments
    inCidr('192.0.2.0', 24) || // TEST-NET-1
    inCidr('192.168.0.0', 16) || // RFC1918 private
    inCidr('198.18.0.0', 15) || // Benchmarking
    inCidr('198.51.100.0', 24) || // TEST-NET-2
    inCidr('203.0.113.0', 24) || // TEST-NET-3
    inCidr('224.0.0.0', 4) || // Multicast
    inCidr('240.0.0.0', 4) // Reserved / broadcast
  );
}

function expandIpv6(ip: string): number[] | null {
  const withoutZone = ip.split('%')[0];
  let normalized = withoutZone.toLowerCase();

  // Handle dotted-quad IPv4 suffix inside IPv6 (e.g. ::ffff:127.0.0.1)
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.includes('.')) {
    const ipv4Tail = normalized.slice(lastColon + 1);
    const v4 = parseIpv4ToUint32(ipv4Tail);
    if (v4 === null) return null;
    const high = ((v4 >>> 16) & 0xffff).toString(16);
    const low = (v4 & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${high}:${low}`;
  }

  const sides = normalized.split('::');
  if (sides.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  const left = parseGroups(sides[0]);
  if (!left) return null;

  if (sides.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseGroups(sides[1]);
  if (!right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isDisallowedIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups) return true;

  const isAllZero = groups.every((g) => g === 0);
  if (isAllZero) return true; // ::

  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isLoopback) return true; // ::1

  // IPv4-mapped IPv6 ::ffff:0:0/96
  const isIpv4Mapped =
    groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (isIpv4Mapped) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isDisallowedIpv4(v4);
  }

  // NAT64 well-known prefix 64:ff9b::/96 — check embedded IPv4
  const isNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups.slice(2, 6).every((g) => g === 0);
  if (isNat64) {
    const v4 = `${(groups[6] >>> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >>> 8) & 0xff}.${groups[7] & 0xff}`;
    return isDisallowedIpv4(v4);
  }

  // ULA fc00::/7
  if ((groups[0] & 0xfe00) === 0xfc00) return true;

  // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) return true;

  // Site-local deprecated fec0::/10
  if ((groups[0] & 0xffc0) === 0xfec0) return true;

  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) return true;

  // Documentation 2001:db8::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;

  // Discard prefix 0100::/64
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;

  return false;
}

export function isDisallowedIpAddress(ip: string): boolean {
  const version = isIP(ip.trim());
  if (version === 4) {
    return isDisallowedIpv4(ip.trim());
  }
  if (version === 6) {
    return isDisallowedIpv6(ip.trim());
  }
  return true;
}

export function assertAllowedWormsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProviderSecurityError('INVALID_URL', 'Malformed WoRMS URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new ProviderSecurityError('FORBIDDEN_PROTOCOL', 'Only HTTPS is permitted for WoRMS');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ProviderSecurityError('FORBIDDEN_CREDENTIALS', 'Credentials in WoRMS URL are forbidden');
  }
  if (parsed.hostname.toLowerCase() !== WORMS_ALLOWED_HOST) {
    throw new ProviderSecurityError('FORBIDDEN_HOST', 'Host is not in the WoRMS allowlist');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new ProviderSecurityError('FORBIDDEN_PORT', 'Non-default port is forbidden for WoRMS');
  }
  if (!parsed.pathname.startsWith(WORMS_ALLOWED_PATH_PREFIX)) {
    throw new ProviderSecurityError('FORBIDDEN_PATH', 'URL path is outside the /rest/ allowlist');
  }
  if (parsed.pathname.includes('..') || parsed.pathname.includes('\\') || rawUrl.includes('\0')) {
    throw new ProviderSecurityError('PATH_TRAVERSAL', 'Path traversal sequence detected in WoRMS URL');
  }
  if (parsed.hash !== '') {
    throw new ProviderSecurityError('FORBIDDEN_FRAGMENT', 'URL fragments are forbidden for WoRMS');
  }

  return parsed;
}

function sanitizePathSegment(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 180) {
    throw new ProviderSecurityError('INVALID_PARAM', 'WoRMS query parameter has invalid length');
  }
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('%') ||
    /[\u0000-\u001F\u007F<>]/.test(trimmed)
  ) {
    throw new ProviderSecurityError(
      'INVALID_PARAM',
      'WoRMS query parameter contains disallowed characters'
    );
  }
  return encodeURIComponent(trimmed);
}

export function buildWormsRecordByIdUrl(aphiaId: string | number): URL {
  const asString = String(aphiaId).trim();
  if (!APHIA_ID_RE.test(asString)) {
    throw new ProviderSecurityError('INVALID_APHIA_ID', 'Invalid WoRMS AphiaID format');
  }
  return assertAllowedWormsUrl(`${WORMS_BASE_URL}AphiaRecordByAphiaID/${asString}`);
}

export function buildWormsVernacularsByIdUrl(aphiaId: string | number): URL {
  const asString = String(aphiaId).trim();
  if (!APHIA_ID_RE.test(asString)) {
    throw new ProviderSecurityError('INVALID_APHIA_ID', 'Invalid WoRMS AphiaID format');
  }
  return assertAllowedWormsUrl(`${WORMS_BASE_URL}AphiaVernacularsByAphiaID/${asString}`);
}

export function buildWormsRecordsByNameUrl(
  scientificName: string,
  options: { like?: boolean; marineOnly?: boolean } = {}
): URL {
  const encoded = sanitizePathSegment(scientificName);
  const url = new URL(`${WORMS_BASE_URL}AphiaRecordsByName/${encoded}`);
  url.searchParams.set('like', options.like === false ? 'false' : 'true');
  url.searchParams.set('marine_only', options.marineOnly === false ? 'false' : 'true');
  return assertAllowedWormsUrl(url.toString());
}

export function buildWormsRecordsByVernacularUrl(vernacularName: string): URL {
  const encoded = sanitizePathSegment(vernacularName);
  const url = new URL(`${WORMS_BASE_URL}AphiaRecordsByVernacular/${encoded}`);
  url.searchParams.set('like', 'false');
  return assertAllowedWormsUrl(url.toString());
}

// -----------------------------------------------------------------------------
// Mapping helpers
// -----------------------------------------------------------------------------

export function mapWormsStatusToTaxonomicStatus(rawStatus: string | null): TaxonomicStatus {
  if (!rawStatus) return 'UNKNOWN';
  const normalized = rawStatus.trim().toLowerCase();
  if (normalized === 'accepted') return 'ACCEPTED';
  if (normalized === 'synonym' || normalized.includes('synonym')) return 'SYNONYM';
  if (normalized.includes('unaccepted') || normalized.includes('superseded')) return 'UNACCEPTED';
  if (normalized.includes('inquirendum') || normalized.includes('uncertain')) {
    return 'TAXON_INQUIRENDUM';
  }
  return 'UNKNOWN';
}

export function mapWormsLanguageCode(rawCode: string | null): TaxonomyLanguageTag {
  if (!rawCode) return 'und';
  const normalized = rawCode.trim().toLowerCase();
  if (normalized === 'fra' || normalized === 'fre' || normalized === 'fr') return 'fr';
  if (normalized === 'eng' || normalized === 'en') return 'en';
  if (normalized === 'spa' || normalized === 'es') return 'es';
  if (normalized === 'ara' || normalized === 'ar') return 'ar';
  // Never fabricate Moroccan Darija tags (ary-Arab / ary-Latn) from generic ISO codes
  return 'und';
}

function safeWormsReferenceUrl(aphiaId: number, candidateUrl?: string | null): string {
  // Always construct canonical reference URL rather than trusting arbitrary upstream links
  if (candidateUrl) {
    try {
      const parsed = new URL(candidateUrl);
      if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === WORMS_ALLOWED_HOST) {
        return parsed.toString();
      }
    } catch {
      // Fall through to canonical URL
    }
  }
  return `https://${WORMS_ALLOWED_HOST}/aphia.php?p=taxdetails&id=${aphiaId}`;
}

function buildWormsAttribution(record: WormsAphiaRecord, fetchedAtUtc: string): string {
  const datePart = fetchedAtUtc.slice(0, 10);
  if (record.citation) {
    return `${record.citation} (accessed ${datePart})`;
  }
  return `WoRMS Editorial Board. World Register of Marine Species. AphiaID:${record.AphiaID}. https://${WORMS_ALLOWED_HOST} (accessed ${datePart}).`;
}

// -----------------------------------------------------------------------------
// Bounded L1 Cache + Circuit Breaker + Concurrency/Spacing Gate
// -----------------------------------------------------------------------------

interface L1CacheEntry {
  observations: ProviderTaxonObservation[];
  expiresAtMs: number;
}

export type WormsCircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface WormsCircuitMetrics {
  state: WormsCircuitState;
  consecutiveFailures: number;
  openUntilMs: number | null;
  totalCalls: number;
  totalFailures: number;
  totalSuccesses: number;
  totalRejections: number;
}

export interface WormsCacheMetrics {
  hits: number;
  misses: number;
  size: number;
  evictions: number;
}

class WormsCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly clock: () => number;

  private state: WormsCircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private openUntilMs: number | null = null;
  private halfOpenProbeInFlight = false;
  private totalCalls = 0;
  private totalFailures = 0;
  private totalSuccesses = 0;
  private totalRejections = 0;

  constructor(options: {
    failureThreshold?: number;
    cooldownMs?: number;
    clock?: () => number;
  }) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? WORMS_CIRCUIT_FAILURE_THRESHOLD);
    this.cooldownMs = Math.max(50, options.cooldownMs ?? WORMS_CIRCUIT_COOLDOWN_MS);
    this.clock = options.clock ?? (() => Date.now());
  }

  public async execute<T>(action: () => Promise<T>): Promise<T> {
    const now = this.clock();
    this.totalCalls++;

    if (this.state === 'OPEN') {
      if (this.openUntilMs !== null && now < this.openUntilMs) {
        this.totalRejections++;
        throw new ProviderCircuitOpenError(WORMS_SOURCE_ID, this.openUntilMs - now);
      }
      this.state = 'HALF_OPEN';
    }

    if (this.state === 'HALF_OPEN') {
      if (this.halfOpenProbeInFlight) {
        this.totalRejections++;
        throw new ProviderCircuitOpenError(WORMS_SOURCE_ID, 0);
      }
      this.halfOpenProbeInFlight = true;
    }

    try {
      const value = await action();
      this.onSuccess();
      return value;
    } catch (err) {
      this.onFailure(err);
      throw err;
    } finally {
      if (this.state === 'HALF_OPEN') {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  public getPassiveMetrics(): WormsCircuitMetrics {
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      openUntilMs: this.openUntilMs,
      totalCalls: this.totalCalls,
      totalFailures: this.totalFailures,
      totalSuccesses: this.totalSuccesses,
      totalRejections: this.totalRejections,
    };
  }

  public reset(): void {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.openUntilMs = null;
    this.halfOpenProbeInFlight = false;
  }

  private onSuccess(): void {
    this.totalSuccesses++;
    this.consecutiveFailures = 0;
    this.openUntilMs = null;
    this.halfOpenProbeInFlight = false;
    this.state = 'CLOSED';
  }

  private onFailure(err: unknown): void {
    // Do not open circuit for caller cancellations or strict local input validation errors
    if (err instanceof ProviderAbortError || err instanceof ProviderSecurityError) {
      return;
    }
    if (err instanceof ProviderHttpStatusError) {
      const code = err.statusCode;
      if (code >= 400 && code < 500 && code !== 408 && code !== 429) {
        return;
      }
    }

    const now = this.clock();
    this.totalFailures++;
    this.consecutiveFailures++;

    const retryAfterMs =
      err instanceof ProviderHttpStatusError &&
      typeof err.retryAfterMs === 'number' &&
      Number.isFinite(err.retryAfterMs) &&
      err.retryAfterMs > 0
        ? Math.min(err.retryAfterMs, WORMS_MAX_RETRY_AFTER_MS)
        : null;

    if (
      this.state === 'HALF_OPEN' ||
      this.consecutiveFailures >= this.failureThreshold ||
      retryAfterMs !== null
    ) {
      this.state = 'OPEN';
      this.halfOpenProbeInFlight = false;
      const waitMs = Math.max(this.cooldownMs, retryAfterMs ?? 0);
      this.openUntilMs = Math.max(this.openUntilMs ?? 0, now + waitMs);
    }
  }
}

class AsyncConcurrencyGate {
  private active = 0;
  private lastDispatchMs = 0;
  private readonly queue: Array<() => void> = [];
  private readonly maxConcurrent: number;
  private readonly minIntervalMs: number;
  private readonly clock: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: {
    maxConcurrent: number;
    minIntervalMs: number;
    clock: () => number;
    sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  }) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent);
    this.minIntervalMs = Math.max(0, options.minIntervalMs);
    this.clock = options.clock;
    this.sleepFn = options.sleepFn;
  }

  public async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new ProviderAbortError();
    }

    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.queue.indexOf(grant);
          if (idx !== -1) this.queue.splice(idx, 1);
          reject(new ProviderAbortError());
        };
        const grant = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.queue.push(grant);
      });
    }

    this.active++;
    try {
      if (this.minIntervalMs > 0) {
        const elapsed = this.clock() - this.lastDispatchMs;
        if (this.lastDispatchMs > 0 && elapsed < this.minIntervalMs) {
          await this.sleepFn(this.minIntervalMs - elapsed, signal);
        }
      }
      if (signal?.aborted) {
        throw new ProviderAbortError();
      }
      this.lastDispatchMs = this.clock();
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ProviderAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!RETRY_AFTER_SECONDS_RE.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(WORMS_MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000));
}

function getHeaderString(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') {
    return value[0];
  }
  return null;
}

export interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

export type WormsHttpsRequestFn = (
  options: https.RequestOptions,
  callback: (res: IncomingMessage) => void
) => ReturnType<typeof https.request>;

function buildPinnedLookupFn(pinned: PinnedAddress): NonNullable<https.RequestOptions['lookup']> {
  return (hostname, opts, cb) => {
    const callback = (typeof opts === 'function' ? opts : cb) as (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number
    ) => void;

    // Reject any attempt to resolve a hostname outside the strict allowlist
    if (hostname.toLowerCase() !== WORMS_ALLOWED_HOST && hostname !== pinned.address) {
      callback(
        new ProviderSecurityError(
          'FORBIDDEN_HOST',
          'Connection lookup attempted for a non-allowlisted host'
        ),
        '',
        4
      );
      return;
    }

    const wantsAll = typeof opts === 'object' && opts !== null && opts.all === true;
    if (wantsAll) {
      callback(null, [{ address: pinned.address, family: pinned.family }]);
      return;
    }

    callback(null, pinned.address, pinned.family);
  };
}

function parseValidatedJsonText(rawText: string): unknown {
  const trimmed = rawText.trimStart();
  if (trimmed.length === 0) {
    throw new ProviderInvalidPayloadError('EMPTY_BODY', 'Upstream returned empty body');
  }
  if (trimmed.startsWith('<')) {
    throw new ProviderInvalidPayloadError('HTML_RESPONSE', 'Upstream returned HTML/XML instead of JSON');
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    throw new ProviderInvalidPayloadError('INVALID_JSON', 'Upstream returned malformed JSON');
  }
}

function raceWithAbortSignal<T>(
  work: () => Promise<T>,
  signal: AbortSignal
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new ProviderAbortError());
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(signal.reason ?? new ProviderAbortError());
    };

    signal.addEventListener('abort', onAbort, { once: true });

    let promise: Promise<T>;
    try {
      promise = work();
    } catch (err) {
      signal.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
      return;
    }

    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          resolve(value);
        }
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    );
  });
}

async function defaultCancellableDnsLookup(
  hostname: string,
  signal?: AbortSignal
): Promise<Array<{ address: string; family: number }>> {
  if (signal?.aborted) {
    throw signal.reason ?? new ProviderAbortError();
  }

  const resolver = new DnsResolver({ tries: 1 });
  let cancelled = false;
  const onAbort = () => {
    cancelled = true;
    resolver.cancel();
  };

  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const [v4Result, v6Result] = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);

    if (cancelled || signal?.aborted) {
      throw signal?.reason ?? new ProviderAbortError();
    }

    const addresses: Array<{ address: string; family: number }> = [];
    if (v4Result.status === 'fulfilled') {
      for (const address of v4Result.value) {
        addresses.push({ address, family: 4 });
      }
    }
    if (v6Result.status === 'fulfilled') {
      for (const address of v6Result.value) {
        addresses.push({ address, family: 6 });
      }
    }

    if (addresses.length > 0) {
      return addresses;
    }

    const firstError =
      v4Result.status === 'rejected'
        ? v4Result.reason
        : v6Result.status === 'rejected'
          ? v6Result.reason
          : new ProviderSecurityError(
              'DNS_RESOLUTION_EMPTY',
              'DNS resolution returned no addresses'
            );
    throw firstError;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export type DnsLookupFn = (
  hostname: string,
  signal?: AbortSignal
) => Promise<Array<{ address: string; family: number }>>;

export interface WormsProviderOptions {
  repository?: TaxonomyRepository;
  httpRequestFn?: WormsHttpsRequestFn;
  dnsLookupFn?: DnsLookupFn;
  timeoutMs?: number;
  maxResponseBytes?: number;
  minIntervalMs?: number;
  maxConcurrent?: number;
  cacheTtlSeconds?: number;
  l1MaxEntries?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
  clock?: () => number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fetchVernaculars?: boolean;
}

export class WormsProvider implements TaxonomyProvider {
  public readonly sourceId = WORMS_SOURCE_ID;

  private readonly repository: TaxonomyRepository;
  private readonly httpRequestFn: WormsHttpsRequestFn;
  private readonly dnsLookupFn: DnsLookupFn;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly cacheTtlSeconds: number;
  private readonly l1MaxEntries: number;
  private readonly clock: () => number;
  private readonly fetchVernaculars: boolean;

  private readonly l1Cache = new Map<string, L1CacheEntry>();
  private l1CacheHits = 0;
  private l1CacheMisses = 0;
  private l1CacheEvictions = 0;
  private readonly inFlight = new Map<string, Promise<ProviderTaxonObservation[]>>();
  private readonly circuitBreaker: WormsCircuitBreaker;
  private readonly gate: AsyncConcurrencyGate;

  constructor(options: WormsProviderOptions = {}) {
    this.repository = options.repository ?? new TaxonomyRepository();
    this.httpRequestFn =
      options.httpRequestFn ??
      ((reqOptions, cb) => https.request(reqOptions, cb));
    this.dnsLookupFn = options.dnsLookupFn ?? defaultCancellableDnsLookup;
    this.timeoutMs = options.timeoutMs ?? config.wormsTimeoutMs;
    this.maxResponseBytes = options.maxResponseBytes ?? config.wormsMaxResponseBytes;
    this.cacheTtlSeconds = options.cacheTtlSeconds ?? config.wormsCacheTtlSeconds;
    this.l1MaxEntries = Math.max(10, options.l1MaxEntries ?? WORMS_DEFAULT_L1_MAX_ENTRIES);
    this.clock = options.clock ?? (() => Date.now());
    this.fetchVernaculars = options.fetchVernaculars ?? true;

    this.circuitBreaker = new WormsCircuitBreaker({
      failureThreshold: options.circuitFailureThreshold ?? WORMS_CIRCUIT_FAILURE_THRESHOLD,
      cooldownMs: options.circuitCooldownMs ?? WORMS_CIRCUIT_COOLDOWN_MS,
      clock: this.clock,
    });

    this.gate = new AsyncConcurrencyGate({
      maxConcurrent: options.maxConcurrent ?? WORMS_DEFAULT_MAX_CONCURRENT,
      minIntervalMs: options.minIntervalMs ?? config.wormsMinIntervalMs,
      clock: this.clock,
      sleepFn: options.sleepFn ?? defaultSleep,
    });
  }

  public getPassiveCircuitMetrics(): WormsCircuitMetrics {
    return this.circuitBreaker.getPassiveMetrics();
  }

  public getPassiveCacheMetrics(): WormsCacheMetrics {
    return {
      hits: this.l1CacheHits,
      misses: this.l1CacheMisses,
      size: this.l1Cache.size,
      evictions: this.l1CacheEvictions,
    };
  }

  public clearL1Cache(): void {
    this.l1Cache.clear();
  }

  public resetCircuitBreaker(): void {
    this.circuitBreaker.reset();
  }

  public async lookup(query: ProviderLookupQuery): Promise<ProviderLookupResult> {
    const startedAt = this.clock();

    const source = this.repository.getSourceById(WORMS_SOURCE_ID);
    if (!source || !source.isEnabled) {
      return {
        sourceId: WORMS_SOURCE_ID,
        status: 'DISABLED',
        observations: [],
        fromCache: false,
        isStale: false,
        durationMs: Math.max(0, this.clock() - startedAt),
      };
    }

    const effectiveTtlSeconds = source.cacheTtlSeconds > 0 ? source.cacheTtlSeconds : this.cacheTtlSeconds;
    const cacheKey = this.buildCacheKey(query);

    // L1 fresh memory cache
    const l1Hit = this.readL1Cache(cacheKey);
    if (l1Hit) {
      return {
        sourceId: WORMS_SOURCE_ID,
        status: 'OK',
        observations: l1Hit.slice(0, query.limit),
        fromCache: true,
        isStale: false,
        durationMs: Math.max(0, this.clock() - startedAt),
      };
    }

    // L2 SQLite persistent cache (fresh or stale fallback)
    const l2Lookup = this.readL2Cache(query);
    if (l2Lookup.fresh.length > 0) {
      this.writeL1Cache(cacheKey, l2Lookup.fresh, effectiveTtlSeconds);
      return {
        sourceId: WORMS_SOURCE_ID,
        status: 'OK',
        observations: l2Lookup.fresh.slice(0, query.limit),
        fromCache: true,
        isStale: false,
        durationMs: Math.max(0, this.clock() - startedAt),
      };
    }

    try {
      const observations = await this.executeSingleFlight(cacheKey, () =>
        this.fetchAndNormalize(query, effectiveTtlSeconds)
      );

      this.writeL1Cache(cacheKey, observations, effectiveTtlSeconds);

      return {
        sourceId: WORMS_SOURCE_ID,
        status: 'OK',
        observations: observations.slice(0, query.limit),
        fromCache: false,
        isStale: false,
        durationMs: Math.max(0, this.clock() - startedAt),
      };
    } catch (err) {
      const status = this.classifyErrorStatus(err);
      const { code, message } = this.sanitizeError(err);

      // Stale fallback ONLY if an expired L2 record exists
      if (l2Lookup.stale.length > 0 && !(err instanceof ProviderSecurityError)) {
        return {
          sourceId: WORMS_SOURCE_ID,
          status,
          observations: l2Lookup.stale.slice(0, query.limit),
          fromCache: true,
          isStale: true,
          durationMs: Math.max(0, this.clock() - startedAt),
          errorCode: code,
          errorMessage: message,
        };
      }

      return {
        sourceId: WORMS_SOURCE_ID,
        status,
        observations: [],
        fromCache: false,
        isStale: false,
        durationMs: Math.max(0, this.clock() - startedAt),
        errorCode: code,
        errorMessage: message,
      };
    }
  }

  private buildCacheKey(query: ProviderLookupQuery): string {
    return `${query.queryType}|${query.marineOnly === false ? 'all' : 'marine'}|${query.query.trim().toLowerCase()}`;
  }

  private readL1Cache(key: string): ProviderTaxonObservation[] | null {
    const entry = this.l1Cache.get(key);
    if (!entry) {
      this.l1CacheMisses++;
      return null;
    }
    if (this.clock() >= entry.expiresAtMs) {
      this.l1Cache.delete(key);
      this.l1CacheEvictions++;
      this.l1CacheMisses++;
      return null;
    }
    // Refresh LRU order
    this.l1Cache.delete(key);
    this.l1Cache.set(key, entry);
    this.l1CacheHits++;
    return entry.observations.map((obs) => ({ ...obs, fromCache: 'L1_MEMORY' }));
  }

  private writeL1Cache(
    key: string,
    observations: ProviderTaxonObservation[],
    ttlSeconds: number
  ): void {
    if (this.l1Cache.has(key)) {
      this.l1Cache.delete(key);
    }
    while (this.l1Cache.size >= this.l1MaxEntries) {
      const oldestKey = this.l1Cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.l1Cache.delete(oldestKey);
      this.l1CacheEvictions++;
    }
    this.l1Cache.set(key, {
      observations,
      expiresAtMs: this.clock() + ttlSeconds * 1000,
    });
  }

  private readL2Cache(query: ProviderLookupQuery): {
    fresh: ProviderTaxonObservation[];
    stale: ProviderTaxonObservation[];
  } {
    const nowMs = this.clock();
    let records: TaxonomySourceRecord[] = [];

    if (query.queryType === 'external_id') {
      const latest = this.repository.findLatestSourceRecord(WORMS_SOURCE_ID, query.query.trim());
      if (latest) records = [latest];
    } else if (query.queryType === 'scientific') {
      records = this.repository.findSourceRecordsByScientificName(
        WORMS_SOURCE_ID,
        query.query,
        query.limit
      );
    } else {
      return { fresh: [], stale: [] };
    }

    const fresh: ProviderTaxonObservation[] = [];
    const stale: ProviderTaxonObservation[] = [];

    for (const record of records) {
      const obs = this.hydrateObservationFromSourceRecord(record, nowMs);
      if (!obs) continue;
      if (obs.isStale) {
        stale.push({ ...obs, fromCache: 'L2_STALE_FALLBACK' });
      } else {
        fresh.push({ ...obs, fromCache: 'L2_SQLITE' });
      }
    }

    return { fresh, stale };
  }

  private hydrateObservationFromSourceRecord(
    record: TaxonomySourceRecord,
    nowMs: number
  ): ProviderTaxonObservation | null {
    const payload = record.normalizedPayload;
    if (!payload || typeof payload !== 'object') return null;

    const scientificName =
      typeof payload.scientificName === 'string'
        ? payload.scientificName
        : record.externalScientificName;
    if (!scientificName) return null;

    const isFresh = !record.isStale && isTimestampFresh(record.expiresAtUtc, nowMs);
    const vernaculars = Array.isArray(payload.vernaculars)
      ? (payload.vernaculars as ProviderVernacularObservation[])
      : [];
    const classification =
      payload.classification && typeof payload.classification === 'object'
        ? (payload.classification as TaxonomyClassification)
        : {};
    const environmentFlags =
      payload.environmentFlags && typeof payload.environmentFlags === 'object'
        ? (payload.environmentFlags as TaxonomyEnvironmentFlags)
        : null;

    return {
      sourceId: WORMS_SOURCE_ID,
      externalId: record.externalId,
      externalLsidOrUri: record.externalLsidOrUri,
      validExternalId: record.validExternalId,
      externalStatusRaw: record.externalStatus,
      taxonomicStatus: mapWormsStatusToTaxonomicStatus(record.externalStatus),
      unacceptReason:
        typeof payload.unacceptReason === 'string' ? payload.unacceptReason : null,
      scientificName,
      scientificAuthority: record.externalAuthority,
      acceptedScientificName:
        typeof payload.acceptedScientificName === 'string' ? payload.acceptedScientificName : null,
      acceptedAuthority:
        typeof payload.acceptedAuthority === 'string' ? payload.acceptedAuthority : null,
      taxonomicRank: typeof payload.taxonomicRank === 'string' ? payload.taxonomicRank : null,
      classification,
      environmentFlags,
      vernaculars,
      attributionText: record.attributionText,
      referenceUrl:
        typeof payload.referenceUrl === 'string'
          ? payload.referenceUrl
          : safeWormsReferenceUrl(Number(record.externalId) || 0),
      sourceModifiedAt: record.sourceModifiedAt,
      snapshotVersion: record.snapshotVersion,
      fetchedAtUtc: record.fetchedAtUtc,
      expiresAtUtc: record.expiresAtUtc,
      isStale: !isFresh,
      fromCache: isFresh ? 'L2_SQLITE' : 'L2_STALE_FALLBACK',
      payloadSha256: record.payloadSha256,
      certainty: {
        authority: record.externalAuthority ? 'VERIFIED' : 'ABSENT',
        taxonomicStatus: record.externalStatus ? 'VERIFIED' : 'UNDOCUMENTED',
        classification: Object.keys(classification).length > 0 ? 'VERIFIED' : 'ABSENT',
        environmentFlags: environmentFlags ? 'VERIFIED' : 'ABSENT',
        vernaculars: vernaculars.length > 0 ? 'VERIFIED' : 'ABSENT',
      },
      normalizedPayload: payload,
    };
  }

  private async executeSingleFlight(
    key: string,
    fn: () => Promise<ProviderTaxonObservation[]>
  ): Promise<ProviderTaxonObservation[]> {
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const promise = fn().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  private async fetchAndNormalize(
    query: ProviderLookupQuery,
    ttlSeconds: number
  ): Promise<ProviderTaxonObservation[]> {
    const records = await this.fetchPrimaryRecords(query);
    const boundedRecords = records.slice(0, Math.max(1, Math.min(WORMS_MAX_RECORDS_PER_RESPONSE, query.limit)));

    const observations: ProviderTaxonObservation[] = [];
    for (const record of boundedRecords) {
      let vernaculars: ProviderVernacularObservation[] = [];
      if (this.fetchVernaculars) {
        try {
          const vernUrl = buildWormsVernacularsByIdUrl(record.AphiaID);
          const rawVern = await this.requestJson(vernUrl, query.signal);
          if (Array.isArray(rawVern)) {
            const parsedVern = wormsVernacularsArraySchema.safeParse(rawVern);
            if (parsedVern.success) {
              vernaculars = parsedVern.data.map((v) => ({
                rawName: v.vernacular,
                languageTag: mapWormsLanguageCode(v.language_code ?? null),
                languageCodeRaw: v.language_code ?? null,
                script: detectScript(v.vernacular),
                regionScope: null,
                isPreferred: false,
              }));
            }
          }
        } catch (err) {
          // Vernacular enrichment failure is non-fatal unless it's a caller abort or security error
          if (err instanceof ProviderAbortError || err instanceof ProviderSecurityError) {
            throw err;
          }
        }
      }

      const obs = this.normalizeRecord(record, vernaculars, ttlSeconds);
      // Strictly NO SQLite writes inside WormsProvider lookup().
      // Persistence is performed explicitly by the caller workflow (e.g. persistCandidates=true).
      observations.push(obs);
    }

    return observations;
  }

  private async fetchPrimaryRecords(query: ProviderLookupQuery): Promise<WormsAphiaRecord[]> {
    let url: URL;
    if (query.queryType === 'external_id') {
      url = buildWormsRecordByIdUrl(query.query);
    } else if (query.queryType === 'vernacular') {
      url = buildWormsRecordsByVernacularUrl(query.query);
    } else {
      url = buildWormsRecordsByNameUrl(query.query, {
        like: true,
        marineOnly: query.marineOnly ?? true,
      });
    }

    const payload = await this.requestJson(url, query.signal);
    if (payload === null) {
      return [];
    }

    if (query.queryType === 'external_id') {
      if (Array.isArray(payload) && payload.length === 0) {
        return [];
      }
      const parsedSingle = wormsAphiaRecordSchema.safeParse(payload);
      if (!parsedSingle.success) {
        throw new ProviderInvalidPayloadError(
          'INVALID_SCHEMA',
          'WoRMS AphiaRecord response failed schema validation'
        );
      }
      return [parsedSingle.data];
    }

    const parsedArray = wormsRecordsArraySchema.safeParse(payload);
    if (!parsedArray.success) {
      throw new ProviderInvalidPayloadError(
        'INVALID_SCHEMA',
        'WoRMS AphiaRecords response failed schema validation'
      );
    }
    return parsedArray.data;
  }

  private async requestJson(url: URL, callerSignal?: AbortSignal): Promise<unknown> {
    assertAllowedWormsUrl(url.toString());

    return this.circuitBreaker.execute(() =>
      this.gate.run(async () => {
        if (callerSignal?.aborted) {
          throw new ProviderAbortError();
        }

        const controller = new AbortController();
        let abortCause: 'timeout' | 'caller' | null = null;

        const timeoutTimer = setTimeout(() => {
          if (abortCause !== null) return;
          abortCause = 'timeout';
          controller.abort(new ProviderTimeoutError(this.timeoutMs));
        }, this.timeoutMs);

        const onCallerAbort = () => {
          if (abortCause !== null) return;
          abortCause = 'caller';
          clearTimeout(timeoutTimer);
          controller.abort(new ProviderAbortError());
        };

        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

        try {
          const pinnedAddress = await this.resolveAndValidatePinnedAddress(
            url.hostname,
            controller.signal
          );

          if (abortCause === 'caller' || callerSignal?.aborted) {
            throw new ProviderAbortError();
          }
          if (abortCause === 'timeout' || controller.signal.aborted) {
            throw controller.signal.reason instanceof ProviderAbortError
              ? controller.signal.reason
              : new ProviderTimeoutError(this.timeoutMs);
          }

          return await this.executePinnedHttpsRequest(url, pinnedAddress, controller.signal);
        } catch (err) {
          if (abortCause === 'caller') {
            throw new ProviderAbortError();
          }
          if (abortCause === 'timeout') {
            throw new ProviderTimeoutError(this.timeoutMs);
          }
          if (callerSignal?.aborted || err instanceof ProviderAbortError) {
            throw new ProviderAbortError();
          }
          if (err instanceof ProviderTimeoutError) {
            throw err;
          }
          if (err instanceof Error && err.name === 'TimeoutError') {
            throw new ProviderTimeoutError(this.timeoutMs);
          }
          if (err instanceof Error && err.name === 'AbortError') {
            throw new ProviderAbortError();
          }
          throw err;
        } finally {
          clearTimeout(timeoutTimer);
          callerSignal?.removeEventListener('abort', onCallerAbort);
        }
      }, callerSignal)
    );
  }

  private executePinnedHttpsRequest(
    url: URL,
    pinned: PinnedAddress,
    signal: AbortSignal
  ): Promise<unknown> {
    assertAllowedWormsUrl(url.toString());

    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let activeRes: IncomingMessage | null = null;
      let req: ReturnType<typeof https.request> | null = null;

      const finish = (outcome: { ok: true; value: unknown } | { ok: false; error: unknown }) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (outcome.ok) {
          resolve(outcome.value);
        } else {
          reject(outcome.error);
        }
      };

      const onAbort = () => {
        const reason = signal.reason ?? new ProviderAbortError();
        activeRes?.destroy();
        req?.destroy();
        finish({ ok: false, error: reason });
      };

      if (signal.aborted) {
        finish({ ok: false, error: signal.reason ?? new ProviderAbortError() });
        return;
      }

      signal.addEventListener('abort', onAbort, { once: true });

      const requestOptions: https.RequestOptions = {
        protocol: 'https:',
        host: pinned.address,
        hostname: pinned.address,
        port: 443,
        family: pinned.family,
        method: 'GET',
        path: `${url.pathname}${url.search}`,
        servername: WORMS_ALLOWED_HOST,
        rejectUnauthorized: true,
        agent: false,
        lookup: buildPinnedLookupFn(pinned),
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(WORMS_ALLOWED_HOST, cert),
        headers: {
          Host: WORMS_ALLOWED_HOST,
          Accept: 'application/json',
          'User-Agent': 'SmartFishingBackend/1.0 (taxonomy-discovery)',
        },
      };

      try {
        req = this.httpRequestFn(requestOptions, (res) => {
          activeRes = res;
          const statusCode = res.statusCode ?? 0;

          if (statusCode === 204 || statusCode === 404) {
            res.resume();
            finish({ ok: true, value: [] });
            return;
          }

          // Strict redirect: 'error' equivalent — never read or follow Location header
          if (statusCode >= 300 && statusCode < 400) {
            res.destroy();
            req?.destroy();
            finish({
              ok: false,
              error: new ProviderSecurityError(
                'REDIRECT_BLOCKED',
                'HTTP redirects are forbidden for WoRMS'
              ),
            });
            return;
          }

          if (statusCode < 200 || statusCode >= 300) {
            const retryAfterMs = parseRetryAfterMs(getHeaderString(res.headers['retry-after']));
            res.destroy();
            finish({
              ok: false,
              error: new ProviderHttpStatusError(statusCode, retryAfterMs),
            });
            return;
          }

          const contentType = (getHeaderString(res.headers['content-type']) ?? '').toLowerCase();
          if (contentType.includes('text/html') || contentType.includes('application/xhtml')) {
            res.destroy();
            finish({
              ok: false,
              error: new ProviderInvalidPayloadError(
                'HTML_RESPONSE',
                'Upstream returned HTML instead of JSON'
              ),
            });
            return;
          }
          if (
            contentType !== '' &&
            !contentType.includes('application/json') &&
            !contentType.includes('+json') &&
            !contentType.includes('text/json')
          ) {
            res.destroy();
            finish({
              ok: false,
              error: new ProviderInvalidPayloadError(
                'UNEXPECTED_CONTENT_TYPE',
                'Upstream returned non-JSON content type'
              ),
            });
            return;
          }

          const rawLength = getHeaderString(res.headers['content-length'])?.trim();
          if (rawLength && CONTENT_LENGTH_RE.test(rawLength)) {
            const declared = Number(rawLength);
            if (Number.isSafeInteger(declared) && declared > this.maxResponseBytes) {
              res.destroy();
              req?.destroy();
              finish({
                ok: false,
                error: new ProviderResponseTooLargeError(this.maxResponseBytes, declared),
              });
              return;
            }
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            if (buf.length === 0) return;

            const nextTotal = totalBytes + buf.length;
            if (nextTotal > this.maxResponseBytes) {
              res.destroy();
              req?.destroy();
              finish({
                ok: false,
                error: new ProviderResponseTooLargeError(this.maxResponseBytes, nextTotal),
              });
              return;
            }
            chunks.push(buf);
            totalBytes = nextTotal;
          });

          res.on('end', () => {
            if (settled) return;
            try {
              const combined = Buffer.concat(chunks, totalBytes);
              const rawText = new TextDecoder('utf-8', { fatal: true }).decode(combined);
              finish({ ok: true, value: parseValidatedJsonText(rawText) });
            } catch (err) {
              if (err instanceof ProviderInvalidPayloadError) {
                finish({ ok: false, error: err });
              } else {
                finish({
                  ok: false,
                  error: new ProviderInvalidPayloadError(
                    'INVALID_ENCODING',
                    'Upstream response is not valid UTF-8'
                  ),
                });
              }
            }
          });

          res.on('aborted', () => {
            if (settled) return;
            finish({
              ok: false,
              error: signal.aborted
                ? (signal.reason ?? new ProviderAbortError())
                : new ProviderInvalidPayloadError(
                    'CONNECTION_ABORTED',
                    'Upstream response stream was aborted'
                  ),
            });
          });

          res.on('error', (err) => {
            finish({ ok: false, error: err });
          });
        });

        req.on('error', (err) => {
          finish({ ok: false, error: err });
        });

        req.end();
      } catch (err) {
        finish({ ok: false, error: err });
      }
    });
  }

  private async resolveAndValidatePinnedAddress(
    hostname: string,
    signal: AbortSignal
  ): Promise<PinnedAddress> {
    if (hostname.toLowerCase() !== WORMS_ALLOWED_HOST) {
      throw new ProviderSecurityError('FORBIDDEN_HOST', 'Host is not in the WoRMS allowlist');
    }
    if (isIP(hostname) !== 0) {
      const version = isIP(hostname);
      if (isDisallowedIpAddress(hostname) || (version !== 4 && version !== 6)) {
        throw new ProviderSecurityError('SSRF_BLOCKED_IP', 'Resolved IP address is forbidden');
      }
      return { address: hostname.trim(), family: version };
    }

    const addresses = await raceWithAbortSignal(
      () => this.dnsLookupFn(hostname, signal),
      signal
    );
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new ProviderSecurityError('DNS_RESOLUTION_EMPTY', 'DNS resolution returned no addresses');
    }

    const validated: PinnedAddress[] = [];
    for (const entry of addresses) {
      if (!entry || typeof entry.address !== 'string') {
        throw new ProviderSecurityError(
          'SSRF_BLOCKED_IP',
          'Resolved host address entry is invalid'
        );
      }
      const trimmed = entry.address.trim();
      const detectedFamily = isIP(trimmed);
      if ((detectedFamily !== 4 && detectedFamily !== 6) || isDisallowedIpAddress(trimmed)) {
        throw new ProviderSecurityError(
          'SSRF_BLOCKED_IP',
          'Resolved host address falls inside a forbidden IP range'
        );
      }
      validated.push({ address: trimmed, family: detectedFamily });
    }

    return validated[0];
  }

  private normalizeRecord(
    record: WormsAphiaRecord,
    vernaculars: ProviderVernacularObservation[],
    ttlSeconds: number
  ): ProviderTaxonObservation {
    const nowMs = this.clock();
    const fetchedAtUtc = new Date(nowMs).toISOString();
    const expiresAtUtc = new Date(nowMs + ttlSeconds * 1000).toISOString();

    const classification: TaxonomyClassification = {
      kingdom: record.kingdom ?? null,
      phylum: record.phylum ?? null,
      class: record.class ?? null,
      order: record.order ?? null,
      family: record.family ?? null,
      genus: record.genus ?? null,
    };

    const hasEnvFlags =
      record.isMarine !== null ||
      record.isBrackish !== null ||
      record.isFreshwater !== null ||
      record.isTerrestrial !== null ||
      record.isExtinct !== null;

    const environmentFlags: TaxonomyEnvironmentFlags | null = hasEnvFlags
      ? {
          isMarine: record.isMarine,
          isBrackish: record.isBrackish,
          isFreshwater: record.isFreshwater,
          isTerrestrial: record.isTerrestrial,
          isExtinct: record.isExtinct,
        }
      : null;

    const referenceUrl = safeWormsReferenceUrl(record.AphiaID, record.url);
    const attributionText = buildWormsAttribution(record, fetchedAtUtc);
    const taxonomicStatus = mapWormsStatusToTaxonomicStatus(record.status ?? null);

    const normalizedPayload: Record<string, unknown> = {
      sourceId: WORMS_SOURCE_ID,
      aphiaId: record.AphiaID,
      scientificName: record.scientificname,
      authority: record.authority ?? null,
      status: record.status ?? null,
      unacceptReason: record.unacceptreason ?? null,
      taxonomicRank: record.rank ?? null,
      taxonRankId: record.taxonRankID ?? null,
      validAphiaId: record.valid_AphiaID ?? null,
      acceptedScientificName: record.valid_name ?? null,
      acceptedAuthority: record.valid_authority ?? null,
      parentNameUsageId: record.parentNameUsageID ?? null,
      classification,
      environmentFlags,
      vernaculars,
      referenceUrl,
      lsid: record.lsid ?? null,
      modified: record.modified ?? null,
    };

    return {
      sourceId: WORMS_SOURCE_ID,
      externalId: String(record.AphiaID),
      externalLsidOrUri: record.lsid ?? null,
      validExternalId: record.valid_AphiaID ? String(record.valid_AphiaID) : null,
      externalStatusRaw: record.status ?? null,
      taxonomicStatus,
      unacceptReason: record.unacceptreason ?? null,
      scientificName: record.scientificname,
      scientificAuthority: record.authority ?? null,
      acceptedScientificName: record.valid_name ?? null,
      acceptedAuthority: record.valid_authority ?? null,
      taxonomicRank: record.rank ?? null,
      classification,
      environmentFlags,
      vernaculars,
      attributionText,
      referenceUrl,
      sourceModifiedAt: record.modified ?? null,
      snapshotVersion: null,
      fetchedAtUtc,
      expiresAtUtc,
      isStale: false,
      fromCache: 'NONE',
      payloadSha256: computePayloadSha256(normalizedPayload),
      certainty: {
        authority: record.authority ? 'VERIFIED' : 'ABSENT',
        taxonomicStatus: record.status ? 'VERIFIED' : 'UNDOCUMENTED',
        classification: Object.values(classification).some((v) => v !== null)
          ? 'VERIFIED'
          : 'ABSENT',
        environmentFlags: environmentFlags ? 'VERIFIED' : 'ABSENT',
        vernaculars: vernaculars.length > 0 ? 'VERIFIED' : 'ABSENT',
      },
      normalizedPayload,
    };
  }

  private classifyErrorStatus(err: unknown): ProviderLookupResult['status'] {
    if (err instanceof ProviderCircuitOpenError) return 'CIRCUIT_OPEN';
    if (err instanceof ProviderTimeoutError) return 'TIMEOUT';
    return 'ERROR';
  }

  private sanitizeError(err: unknown): { code: string; message: string } {
    if (err instanceof ProviderSecurityError) {
      return { code: err.code, message: err.message };
    }
    if (err instanceof ProviderTimeoutError) {
      return { code: 'TIMEOUT', message: 'WoRMS request timed out' };
    }
    if (err instanceof ProviderCircuitOpenError) {
      return { code: 'CIRCUIT_OPEN', message: 'WoRMS circuit breaker is open' };
    }
    if (err instanceof ProviderResponseTooLargeError) {
      return { code: 'RESPONSE_TOO_LARGE', message: 'WoRMS response exceeded maximum allowed size' };
    }
    if (err instanceof ProviderInvalidPayloadError) {
      return { code: err.code, message: err.message };
    }
    if (err instanceof ProviderHttpStatusError) {
      return { code: `HTTP_${err.statusCode}`, message: `WoRMS returned HTTP status ${err.statusCode}` };
    }
    if (err instanceof ProviderAbortError) {
      return { code: 'ABORTED', message: 'WoRMS request was cancelled' };
    }
    return { code: 'UPSTREAM_ERROR', message: 'WoRMS request failed' };
  }
}
