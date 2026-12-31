import { MarineService } from '../marineService';
import { getPassiveGeminiCircuitMetrics } from '../aiAssistantService';
import { checkDatabaseReadiness } from '../../data/database';

export const ALLOWED_HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const;

export type HttpMethod = (typeof ALLOWED_HTTP_METHODS)[number] | 'OTHER';

export interface LatencyBuckets {
  lt10: number;
  lt50: number;
  lt100: number;
  lt500: number;
  lt1000: number;
  gte1000: number;
}

export interface HttpStatusCounts {
  '2xx': number;
  '3xx': number;
  '4xx': number;
  '5xx': number;
  other: number;
}

export type HttpMethodCounts = Record<HttpMethod, number>;

export interface HttpMetricsSnapshot {
  totalRequests: number;
  status: HttpStatusCounts;
  methods: HttpMethodCounts;
  latencyMs: LatencyBuckets;
}

export interface CacheMetricsSnapshot {
  hits: number;
  misses: number;
  size: number;
  evictions: number;
}

export interface CircuitBreakerMetricsSnapshot {
  state: string;
  totalCalls: number;
  totalSuccesses: number;
  totalFailures: number;
  totalRejections: number;
  consecutiveFailures: number;
}

export interface DatabaseMetricsSnapshot {
  ready: boolean;
}

export interface TaxonomyDiscoveryMetricsSnapshot {
  totalSearches: number;
  partialFailures: number;
  unavailable: number;
  latencyMs: LatencyBuckets;
}

export interface TaxonomyMetricsSnapshot {
  cache: CacheMetricsSnapshot;
  discovery: TaxonomyDiscoveryMetricsSnapshot;
}

export interface PassiveWormsMetricsReader {
  getCircuitMetrics: () => CircuitBreakerMetricsSnapshot;
  getCacheMetrics: () => CacheMetricsSnapshot;
}

export interface MetricsSnapshot {
  status: 'ok';
  uptimeSeconds: number;
  http: HttpMetricsSnapshot;
  cache: CacheMetricsSnapshot;
  circuitBreakers: {
    'open-meteo': CircuitBreakerMetricsSnapshot;
    gemini: CircuitBreakerMetricsSnapshot;
    worms: CircuitBreakerMetricsSnapshot;
  };
  taxonomy: TaxonomyMetricsSnapshot;
  database: DatabaseMetricsSnapshot;
  timestamp: string;
}

const DEFAULT_CLOSED_BREAKER: CircuitBreakerMetricsSnapshot = {
  state: 'CLOSED',
  totalCalls: 0,
  totalSuccesses: 0,
  totalFailures: 0,
  totalRejections: 0,
  consecutiveFailures: 0,
};

const EMPTY_CACHE_METRICS: CacheMetricsSnapshot = {
  hits: 0,
  misses: 0,
  size: 0,
  evictions: 0,
};

function safeIncrement(current: number): number {
  if (current >= Number.MAX_SAFE_INTEGER) {
    return Number.MAX_SAFE_INTEGER;
  }
  return current + 1;
}

function normalizeMethod(rawMethod?: string): HttpMethod {
  if (!rawMethod || typeof rawMethod !== 'string') {
    return 'OTHER';
  }
  const upper = rawMethod.trim().toUpperCase();
  if ((ALLOWED_HTTP_METHODS as readonly string[]).includes(upper)) {
    return upper as HttpMethod;
  }
  return 'OTHER';
}

function categorizeStatus(statusCode: number): keyof HttpStatusCounts {
  if (!Number.isInteger(statusCode)) {
    return 'other';
  }
  if (statusCode >= 200 && statusCode <= 299) return '2xx';
  if (statusCode >= 300 && statusCode <= 399) return '3xx';
  if (statusCode >= 400 && statusCode <= 499) return '4xx';
  if (statusCode >= 500 && statusCode <= 599) return '5xx';
  return 'other';
}

function assignLatencyBucket(durationMs: number, buckets: LatencyBuckets): void {
  // Ensure duration is non-negative and finite
  const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;

  if (safeMs < 10) {
    buckets.lt10 = safeIncrement(buckets.lt10);
  } else if (safeMs < 50) {
    buckets.lt50 = safeIncrement(buckets.lt50);
  } else if (safeMs < 100) {
    buckets.lt100 = safeIncrement(buckets.lt100);
  } else if (safeMs < 500) {
    buckets.lt500 = safeIncrement(buckets.lt500);
  } else if (safeMs < 1000) {
    buckets.lt1000 = safeIncrement(buckets.lt1000);
  } else {
    buckets.gte1000 = safeIncrement(buckets.gte1000);
  }
}

export class MetricsService {
  private totalRequests = 0;

  private statusCounts: HttpStatusCounts = {
    '2xx': 0,
    '3xx': 0,
    '4xx': 0,
    '5xx': 0,
    other: 0,
  };

  private methodCounts: HttpMethodCounts = {
    GET: 0,
    POST: 0,
    PUT: 0,
    PATCH: 0,
    DELETE: 0,
    HEAD: 0,
    OPTIONS: 0,
    OTHER: 0,
  };

  private latencyBuckets: LatencyBuckets = {
    lt10: 0,
    lt50: 0,
    lt100: 0,
    lt500: 0,
    lt1000: 0,
    gte1000: 0,
  };

  private taxonomyDiscoveryTotal = 0;
  private taxonomyDiscoveryPartialFailures = 0;
  private taxonomyDiscoveryUnavailable = 0;
  private taxonomyDiscoveryLatencyBuckets: LatencyBuckets = {
    lt10: 0,
    lt50: 0,
    lt100: 0,
    lt500: 0,
    lt1000: 0,
    gte1000: 0,
  };

  private wormsMetricsReader: PassiveWormsMetricsReader | null = null;

  /**
   * Registers a passive, side-effect-free reader for WoRMS circuit breaker and cache metrics.
   * Never triggers outbound network calls or circuit breaker state transitions.
   */
  public setWormsMetricsReader(reader: PassiveWormsMetricsReader | null): void {
    this.wormsMetricsReader = reader;
  }

  /**
   * Records a completed taxonomy discovery operation using bounded counters and buckets only.
   * Never stores queries, user IDs, tokens, cache keys, or raw provider payloads.
   */
  public recordTaxonomyDiscovery(params: {
    durationMs: number;
    partialFailure?: boolean;
    unavailable?: boolean;
  }): void {
    this.taxonomyDiscoveryTotal = safeIncrement(this.taxonomyDiscoveryTotal);
    if (params.partialFailure) {
      this.taxonomyDiscoveryPartialFailures = safeIncrement(this.taxonomyDiscoveryPartialFailures);
    }
    if (params.unavailable) {
      this.taxonomyDiscoveryUnavailable = safeIncrement(this.taxonomyDiscoveryUnavailable);
    }
    assignLatencyBucket(params.durationMs, this.taxonomyDiscoveryLatencyBuckets);
  }

  /**
   * Records a completed HTTP response once.
   * Method is strictly normalized against a fixed whitelist.
   * Status code is categorized into bounded classes.
   * Duration is assigned to a fixed latency bucket.
   * No user ID, request ID, URL, query param, or IP address is ever stored.
   */
  public recordCompletedRequest(params: {
    method?: string;
    statusCode: number;
    durationMs: number;
  }): void {
    this.totalRequests = safeIncrement(this.totalRequests);

    const normMethod = normalizeMethod(params.method);
    this.methodCounts[normMethod] = safeIncrement(this.methodCounts[normMethod]);

    const statusCategory = categorizeStatus(params.statusCode);
    this.statusCounts[statusCategory] = safeIncrement(this.statusCounts[statusCategory]);

    assignLatencyBucket(params.durationMs, this.latencyBuckets);
  }

  /**
   * Returns a complete, bounded, side-effect-free metrics snapshot.
   * Circuit breaker states and metrics are read passively without triggering transitions.
   * Cache metrics do not expose keys or coordinates.
   * Database check uses existing non-intrusive readiness probe.
   */
  public getMetricsSnapshot(): MetricsSnapshot {
    const uptimeSeconds = Math.max(0, Math.floor(process.uptime()));
    const marineCache = MarineService.getCacheMetrics();
    const openMeteoBreaker = MarineService.getPassiveForecastCircuitMetrics();
    const geminiBreaker = getPassiveGeminiCircuitMetrics();
    const wormsBreaker = this.wormsMetricsReader
      ? this.wormsMetricsReader.getCircuitMetrics()
      : DEFAULT_CLOSED_BREAKER;
    const wormsCache = this.wormsMetricsReader
      ? this.wormsMetricsReader.getCacheMetrics()
      : EMPTY_CACHE_METRICS;
    const dbReadiness = checkDatabaseReadiness();

    return {
      status: 'ok',
      uptimeSeconds,
      http: {
        totalRequests: this.totalRequests,
        status: { ...this.statusCounts },
        methods: { ...this.methodCounts },
        latencyMs: { ...this.latencyBuckets },
      },
      cache: {
        hits: marineCache.hits,
        misses: marineCache.misses,
        size: marineCache.size,
        evictions: marineCache.evictions,
      },
      circuitBreakers: {
        'open-meteo': {
          state: openMeteoBreaker.state,
          totalCalls: openMeteoBreaker.totalCalls,
          totalSuccesses: openMeteoBreaker.totalSuccesses,
          totalFailures: openMeteoBreaker.totalFailures,
          totalRejections: openMeteoBreaker.totalRejections,
          consecutiveFailures: openMeteoBreaker.consecutiveFailures,
        },
        gemini: {
          state: geminiBreaker.state,
          totalCalls: geminiBreaker.totalCalls,
          totalSuccesses: geminiBreaker.totalSuccesses,
          totalFailures: geminiBreaker.totalFailures,
          totalRejections: geminiBreaker.totalRejections,
          consecutiveFailures: geminiBreaker.consecutiveFailures,
        },
        worms: {
          state: wormsBreaker.state,
          totalCalls: wormsBreaker.totalCalls,
          totalSuccesses: wormsBreaker.totalSuccesses,
          totalFailures: wormsBreaker.totalFailures,
          totalRejections: wormsBreaker.totalRejections,
          consecutiveFailures: wormsBreaker.consecutiveFailures,
        },
      },
      taxonomy: {
        cache: {
          hits: wormsCache.hits,
          misses: wormsCache.misses,
          size: wormsCache.size,
          evictions: wormsCache.evictions,
        },
        discovery: {
          totalSearches: this.taxonomyDiscoveryTotal,
          partialFailures: this.taxonomyDiscoveryPartialFailures,
          unavailable: this.taxonomyDiscoveryUnavailable,
          latencyMs: { ...this.taxonomyDiscoveryLatencyBuckets },
        },
      },
      database: {
        ready: dbReadiness.isReady,
      },
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Resets all HTTP and taxonomy discovery counters to zero.
   * Primarily used for deterministic testing isolation.
   */
  public reset(): void {
    this.totalRequests = 0;
    this.statusCounts = {
      '2xx': 0,
      '3xx': 0,
      '4xx': 0,
      '5xx': 0,
      other: 0,
    };
    this.methodCounts = {
      GET: 0,
      POST: 0,
      PUT: 0,
      PATCH: 0,
      DELETE: 0,
      HEAD: 0,
      OPTIONS: 0,
      OTHER: 0,
    };
    this.latencyBuckets = {
      lt10: 0,
      lt50: 0,
      lt100: 0,
      lt500: 0,
      lt1000: 0,
      gte1000: 0,
    };
    this.taxonomyDiscoveryTotal = 0;
    this.taxonomyDiscoveryPartialFailures = 0;
    this.taxonomyDiscoveryUnavailable = 0;
    this.taxonomyDiscoveryLatencyBuckets = {
      lt10: 0,
      lt50: 0,
      lt100: 0,
      lt500: 0,
      lt1000: 0,
      gte1000: 0,
    };
  }
}

export const metricsService = new MetricsService();
