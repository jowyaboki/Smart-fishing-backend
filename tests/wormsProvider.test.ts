import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Resolver as DnsResolver } from 'dns/promises';
import { EventEmitter } from 'events';
import type { IncomingMessage } from 'http';
import type https from 'https';
import type { PeerCertificate } from 'tls';
import { closeDatabase, getDatabase } from '../src/data/database';
import { TaxonomyRepository } from '../src/data/taxonomyRepository';
import {
  WORMS_ALLOWED_HOST,
  WormsHttpsRequestFn,
  WormsProvider,
  assertAllowedWormsUrl,
  buildWormsRecordByIdUrl,
  buildWormsRecordsByNameUrl,
  buildWormsRecordsByVernacularUrl,
  isDisallowedIpAddress,
  mapWormsLanguageCode,
} from '../src/services/encyclopedia/providers/wormsProvider';

function enableSource(sourceId: 'worms' | 'fao-asfis'): void {
  const db = getDatabase();
  db.prepare('UPDATE taxonomy_sources SET is_enabled = 1 WHERE id = ?').run(sourceId);
}

interface MockResponseSpec {
  statusCode?: number;
  headers?: Record<string, string | string[]>;
  body?: unknown;
  chunks?: Array<Buffer | string>;
  hang?: boolean;
  onDestroy?: () => void;
  delayMs?: number;
}

class FakeIncomingMessage extends EventEmitter {
  public statusCode: number;
  public headers: Record<string, string | string[]>;
  public destroyed = false;
  private readonly onDestroyCb?: () => void;

  constructor(spec: MockResponseSpec) {
    super();
    this.statusCode = spec.statusCode ?? 200;
    this.headers = Object.fromEntries(
      Object.entries(spec.headers ?? { 'content-type': 'application/json; charset=utf-8' }).map(
        ([k, v]) => [k.toLowerCase(), v]
      )
    );
    this.onDestroyCb = spec.onDestroy;
  }

  public resume(): this {
    return this;
  }

  public destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.onDestroyCb?.();
    }
    return this;
  }
}

class FakeClientRequest extends EventEmitter {
  public destroyed = false;
  private ended = false;
  private readonly dispatch: () => void;

  constructor(dispatch: () => void) {
    super();
    this.dispatch = dispatch;
  }

  public end(): this {
    if (!this.ended && !this.destroyed) {
      this.ended = true;
      this.dispatch();
    }
    return this;
  }

  public destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
    }
    return this;
  }
}

function createMockHttpsRequest(
  handler: (options: https.RequestOptions) => MockResponseSpec | Promise<MockResponseSpec>
): {
  httpRequestFn: WormsHttpsRequestFn;
  capturedOptions: https.RequestOptions[];
} {
  const capturedOptions: https.RequestOptions[] = [];

  const httpRequestFn: WormsHttpsRequestFn = (options, callback) => {
    capturedOptions.push(options);
    const req = new FakeClientRequest(() => {
      void (async () => {
        try {
          const spec = await handler(options);
          if (req.destroyed) return;
          if (spec.hang) {
            // Keep request open until destroyed by timeout/abort
            return;
          }
          if (spec.delayMs && spec.delayMs > 0) {
            await new Promise((r) => setTimeout(r, spec.delayMs));
            if (req.destroyed) return;
          }

          const res = new FakeIncomingMessage(spec);
          callback(res as unknown as IncomingMessage);

          if (res.destroyed || req.destroyed) return;

          if (spec.chunks) {
            for (const chunk of spec.chunks) {
              if (res.destroyed || req.destroyed) return;
              res.emit('data', chunk);
            }
            if (!res.destroyed && !req.destroyed) {
              res.emit('end');
            }
          } else if (spec.body !== undefined) {
            const payload =
              typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body);
            if (payload.length > 0) {
              res.emit('data', Buffer.from(payload, 'utf8'));
            }
            if (!res.destroyed && !req.destroyed) {
              res.emit('end');
            }
          } else {
            res.emit('end');
          }
        } catch (err) {
          if (!req.destroyed) {
            req.emit('error', err);
          }
        }
      })();
    });
    return req as unknown as ReturnType<typeof https.request>;
  };

  return { httpRequestFn, capturedOptions };
}

function getAllTaxonomyTableCounts(): Record<string, number> {
  const db = getDatabase();
  const tables = [
    'taxonomy_source_records',
    'taxonomy_candidates',
    'taxonomy_candidate_names',
    'taxonomy_review_events',
    'fish_species',
  ];
  const counts: Record<string, number> = {};
  for (const table of tables) {
    counts[table] = (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
  }
  return counts;
}

const SAMPLE_APHIA_RECORD = {
  AphiaID: 126975,
  url: 'https://www.marinespecies.org/aphia.php?p=taxdetails&id=126975',
  scientificname: 'Dicentrarchus labrax',
  authority: '(Linnaeus, 1758)',
  status: 'accepted',
  unacceptreason: null,
  taxonRankID: 220,
  rank: 'Species',
  valid_AphiaID: 126975,
  valid_name: 'Dicentrarchus labrax',
  valid_authority: '(Linnaeus, 1758)',
  parentNameUsageID: 125981,
  kingdom: 'Animalia',
  phylum: 'Chordata',
  class: 'Teleostei',
  order: 'Moroniformes',
  family: 'Moronidae',
  genus: 'Dicentrarchus',
  citation: 'WoRMS Editorial Board (2025). Dicentrarchus labrax.',
  lsid: 'urn:lsid:marinespecies.org:taxname:126975',
  isMarine: 1,
  isBrackish: 1,
  isFreshwater: 0,
  isTerrestrial: 0,
  isExtinct: 0,
  modified: '2024-01-15T10:00:00.000Z',
};

const SAMPLE_VERNACULARS = [
  { vernacular: 'European seabass', language_code: 'eng', language: 'English' },
  { vernacular: 'Bar commun', language_code: 'fra', language: 'French' },
  { vernacular: 'Lubina', language_code: 'spa', language: 'Spanish' },
  { vernacular: 'قاروص', language_code: 'ara', language: 'Arabic' },
];

const PUBLIC_IP = '193.191.209.10';
const PUBLIC_DNS = async () => [{ address: PUBLIC_IP, family: 4 }];

describe('WormsProvider security & resilience (offline, pinned HTTPS)', () => {
  beforeEach(() => {
    closeDatabase();
    getDatabase(':memory:');
  });

  afterEach(() => {
    closeDatabase();
    vi.restoreAllMocks();
  });

  describe('URL allowlist and SSRF IP guards', () => {
    it('accepts strictly allowed HTTPS www.marinespecies.org/rest/ URLs', () => {
      const u1 = buildWormsRecordByIdUrl(126975);
      expect(u1.toString()).toBe('https://www.marinespecies.org/rest/AphiaRecordByAphiaID/126975');

      const u2 = buildWormsRecordsByNameUrl('Dicentrarchus labrax', { marineOnly: true });
      expect(u2.hostname).toBe(WORMS_ALLOWED_HOST);
      expect(u2.pathname).toBe('/rest/AphiaRecordsByName/Dicentrarchus%20labrax');
      expect(u2.searchParams.get('marine_only')).toBe('true');

      const u3 = buildWormsRecordsByVernacularUrl('European seabass');
      expect(u3.pathname).toBe('/rest/AphiaRecordsByVernacular/European%20seabass');
    });

    it('rejects forbidden protocols, hosts, ports, credentials, paths, traversal, and fragments', () => {
      const forbidden = [
        'http://www.marinespecies.org/rest/AphiaRecordByAphiaID/126975',
        'https://evil.example/rest/AphiaRecordByAphiaID/126975',
        'https://www.marinespecies.org:8443/rest/AphiaRecordByAphiaID/126975',
        'https://user:pass@www.marinespecies.org/rest/AphiaRecordByAphiaID/126975',
        'https://www.marinespecies.org/admin/secret',
        'https://www.marinespecies.org/rest/../admin/secret',
        'https://www.marinespecies.org/rest/AphiaRecordByAphiaID/126975#frag',
        'ftp://www.marinespecies.org/rest/test',
        'file:///etc/passwd',
      ];
      for (const badUrl of forbidden) {
        expect(() => assertAllowedWormsUrl(badUrl), badUrl).toThrow();
      }
    });

    it('rejects path injection characters in builder parameters', () => {
      expect(() => buildWormsRecordByIdUrl('126975/../../admin')).toThrow();
      expect(() => buildWormsRecordByIdUrl('0')).toThrow();
      expect(() => buildWormsRecordByIdUrl('abc')).toThrow();
      expect(() => buildWormsRecordsByNameUrl('foo/bar')).toThrow();
      expect(() => buildWormsRecordsByNameUrl('foo\\bar')).toThrow();
      expect(() => buildWormsRecordsByNameUrl('foo..bar')).toThrow();
      expect(() => buildWormsRecordsByNameUrl('foo%2fbar')).toThrow();
      expect(() => buildWormsRecordsByNameUrl('<script>')).toThrow();
    });

    it('blocks private, loopback, link-local, CGNAT, multicast, reserved, NAT64, and IPv4-mapped IPv6 addresses', () => {
      const blocked = [
        '127.0.0.1',
        '10.0.0.5',
        '172.16.0.1',
        '172.31.255.255',
        '192.168.1.1',
        '169.254.169.254',
        '100.64.0.1',
        '0.0.0.0',
        '224.0.0.1',
        '240.0.0.1',
        '192.0.2.1',
        '198.51.100.1',
        '203.0.113.1',
        '::',
        '::1',
        '::ffff:127.0.0.1',
        '::ffff:169.254.169.254',
        'fe80::1',
        'fc00::1',
        'fd12:3456::1',
        'ff02::1',
        '2001:db8::1',
        '64:ff9b::10.0.0.1',
        'not-an-ip',
      ];
      for (const ip of blocked) {
        expect(isDisallowedIpAddress(ip), ip).toBe(true);
      }
      expect(isDisallowedIpAddress(PUBLIC_IP)).toBe(false);
      expect(isDisallowedIpAddress('2001:6a8:1d80::1')).toBe(false);
    });

    it('maps WoRMS ISO-639 codes safely without inventing Moroccan Darija tags', () => {
      expect(mapWormsLanguageCode('eng')).toBe('en');
      expect(mapWormsLanguageCode('fra')).toBe('fr');
      expect(mapWormsLanguageCode('fre')).toBe('fr');
      expect(mapWormsLanguageCode('spa')).toBe('es');
      expect(mapWormsLanguageCode('ara')).toBe('ar');
      expect(mapWormsLanguageCode('nld')).toBe('und');
      expect(mapWormsLanguageCode(null)).toBe('und');
    });
  });

  describe('DNS rebinding & TLS pinning guarantees', () => {
    it('connects to the validated public IP while preserving TLS SNI, Host header, and certificate hostname verification', async () => {
      enableSource('worms');
      const mock = createMockHttpsRequest((opts) => {
        if ((opts.path ?? '').includes('AphiaRecordByAphiaID/126975')) {
          return { body: SAMPLE_APHIA_RECORD };
        }
        return { body: SAMPLE_VERNACULARS };
      });

      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
      });

      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        limit: 5,
      });

      expect(res.status).toBe('OK');
      expect(mock.capturedOptions).toHaveLength(2);

      const opts = mock.capturedOptions[0];
      expect(opts.protocol).toBe('https:');
      expect(opts.host).toBe(PUBLIC_IP);
      expect(opts.hostname).toBe(PUBLIC_IP);
      expect(opts.port).toBe(443);
      expect(opts.family).toBe(4);
      expect(opts.servername).toBe(WORMS_ALLOWED_HOST);
      expect(opts.rejectUnauthorized).toBe(true);
      expect(opts.agent).toBe(false);
      expect((opts.headers as Record<string, string>).Host).toBe(WORMS_ALLOWED_HOST);

      // Verify checkServerIdentity strictly checks www.marinespecies.org (not the raw IP)
      expect(typeof opts.checkServerIdentity).toBe('function');
      const wrongCert = {
        subject: { CN: 'evil.example' },
        subjectaltname: 'DNS:evil.example',
      } as unknown as PeerCertificate;
      const validCert = {
        subject: { CN: WORMS_ALLOWED_HOST },
        subjectaltname: `DNS:${WORMS_ALLOWED_HOST}`,
      } as unknown as PeerCertificate;
      expect(opts.checkServerIdentity!(PUBLIC_IP, wrongCert)).toBeInstanceOf(Error);
      expect(opts.checkServerIdentity!(PUBLIC_IP, validCert)).toBeUndefined();
    });

    it('blocks DNS resolving to a private IP before opening any connection', async () => {
      enableSource('worms');
      const mock = createMockHttpsRequest(() => ({ body: SAMPLE_APHIA_RECORD }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
        minIntervalMs: 0,
      });

      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        limit: 5,
      });

      expect(res.status).toBe('ERROR');
      expect(res.errorCode).toBe('SSRF_BLOCKED_IP');
      expect(mock.capturedOptions).toHaveLength(0);
    });

    it('blocks DNS returning multiple IPs if even one IP is forbidden', async () => {
      enableSource('worms');
      const mock = createMockHttpsRequest(() => ({ body: SAMPLE_APHIA_RECORD }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: async () => [
          { address: PUBLIC_IP, family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
        minIntervalMs: 0,
      });

      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        limit: 5,
      });

      expect(res.status).toBe('ERROR');
      expect(res.errorCode).toBe('SSRF_BLOCKED_IP');
      expect(mock.capturedOptions).toHaveLength(0);
    });

    it('prevents DNS rebinding between validation and socket connection (single lookup pinned IP)', async () => {
      enableSource('worms');
      let dnsCalls = 0;
      const dnsLookupFn = vi.fn(async () => {
        dnsCalls++;
        if (dnsCalls === 1) {
          return [{ address: PUBLIC_IP, family: 4 }];
        }
        // Simulated attacker DNS flip to cloud metadata on any subsequent resolution
        return [{ address: '169.254.169.254', family: 4 }];
      });

      let pinnedCallbackResult: { address?: string; family?: number; err?: Error | null } = {};
      let allCallbackResult: Array<{ address: string; family: number }> = [];
      let foreignHostError: Error | null = null;

      const mock = createMockHttpsRequest((opts) => {
        // Simulate Node's socket layer invoking opts.lookup for www.marinespecies.org
        opts.lookup!(WORMS_ALLOWED_HOST, {}, (err, address, family) => {
          pinnedCallbackResult = { err, address, family };
        });
        opts.lookup!(WORMS_ALLOWED_HOST, { all: true }, (_err, addresses) => {
          allCallbackResult = addresses as unknown as Array<{ address: string; family: number }>;
        });
        opts.lookup!('evil.example', {}, (err) => {
          foreignHostError = err;
        });
        return { body: SAMPLE_APHIA_RECORD };
      });

      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn,
        minIntervalMs: 0,
        fetchVernaculars: false,
      });

      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        limit: 5,
      });

      expect(res.status).toBe('OK');
      expect(dnsLookupFn).toHaveBeenCalledTimes(1);
      expect(mock.capturedOptions[0].host).toBe(PUBLIC_IP);
      expect(pinnedCallbackResult).toEqual({ err: null, address: PUBLIC_IP, family: 4 });
      expect(allCallbackResult).toEqual([{ address: PUBLIC_IP, family: 4 }]);
      expect(foreignHostError).toBeInstanceOf(Error);
    });

    it('blocks HTTP 3xx redirects without reading or following Location header', async () => {
      enableSource('worms');
      let destroyed = false;
      const mock = createMockHttpsRequest(() => ({
        statusCode: 302,
        headers: {
          location: 'http://169.254.169.254/latest/meta-data/',
        },
        onDestroy: () => {
          destroyed = true;
        },
      }));

      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
      });

      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        limit: 5,
      });

      expect(res.status).toBe('ERROR');
      expect(res.errorCode).toBe('REDIRECT_BLOCKED');
      expect(destroyed).toBe(true);
      expect(mock.capturedOptions).toHaveLength(1);
    });
  });

  describe('DNS timeout, abort cancellation, and cleanup guarantees', () => {
    it('guarantees TIMEOUT when DNS never resolves and never opens an HTTPS connection', async () => {
      enableSource('worms');
      const mock = createMockHttpsRequest(() => ({ body: SAMPLE_APHIA_RECORD }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: () => new Promise(() => {
          // Intentionally never settles and ignores AbortSignal
        }),
        timeoutMs: 45,
        minIntervalMs: 0,
      });

      const started = Date.now();
      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        limit: 1,
      });
      const elapsed = Date.now() - started;

      expect(res.status).toBe('TIMEOUT');
      expect(res.errorCode).toBe('TIMEOUT');
      expect(mock.capturedOptions).toHaveLength(0);
      expect(elapsed).toBeLessThan(1000);
      expect(provider.getPassiveCircuitMetrics().totalFailures).toBe(1);
    });

    it('times out when DNS resolves after timeoutMs and never opens HTTPS even after late resolution', async () => {
      enableSource('worms');
      let lateDnsResolved = false;
      const mock = createMockHttpsRequest(() => ({ body: SAMPLE_APHIA_RECORD }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: () =>
          new Promise((resolve) => {
            setTimeout(() => {
              lateDnsResolved = true;
              resolve([{ address: PUBLIC_IP, family: 4 }]);
            }, 120);
          }),
        timeoutMs: 35,
        minIntervalMs: 0,
      });

      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        limit: 1,
      });

      expect(res.status).toBe('TIMEOUT');
      expect(res.errorCode).toBe('TIMEOUT');
      expect(mock.capturedOptions).toHaveLength(0);

      // Wait until the delayed DNS promise finishes and confirm no background HTTPS connection opens
      await new Promise((r) => setTimeout(r, 140));
      expect(lateDnsResolved).toBe(true);
      expect(mock.capturedOptions).toHaveLength(0);
    });

    it('shares a single global timeout budget across DNS resolution and HTTPS request', async () => {
      enableSource('worms');
      const mock = createMockHttpsRequest(() => ({
        delayMs: 45,
        body: SAMPLE_APHIA_RECORD,
      }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: async () => {
          await new Promise((r) => setTimeout(r, 45));
          return [{ address: PUBLIC_IP, family: 4 }];
        },
        timeoutMs: 65,
        minIntervalMs: 0,
        fetchVernaculars: false,
      });

      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        limit: 1,
      });

      expect(res.status).toBe('TIMEOUT');
      expect(res.errorCode).toBe('TIMEOUT');
      expect(mock.capturedOptions).toHaveLength(1);
    });

    it('aborts in-flight DNS on explicit caller cancellation, returns ABORTED (never TIMEOUT), opens no HTTPS, and does not trip circuit breaker', async () => {
      enableSource('worms');
      const callerController = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      let dnsAbortListenerTriggered = false;
      let lateDnsResolved = false;

      const mock = createMockHttpsRequest(() => ({ body: SAMPLE_APHIA_RECORD }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: (_hostname, signal) => {
          receivedSignal = signal;
          return new Promise((resolve) => {
            const onAbort = () => {
              dnsAbortListenerTriggered = true;
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            setTimeout(() => {
              lateDnsResolved = true;
              resolve([{ address: PUBLIC_IP, family: 4 }]);
            }, 150);
          });
        },
        timeoutMs: 500,
        minIntervalMs: 0,
      });

      const lookupPromise = provider.lookup({
        query: '126975',
        queryType: 'external_id',
        limit: 1,
        signal: callerController.signal,
      });

      // Trigger abort while DNS is still in flight
      await new Promise((r) => setTimeout(r, 20));
      callerController.abort();

      const res = await lookupPromise;
      expect(res.status).toBe('ERROR');
      expect(res.errorCode).toBe('ABORTED');
      expect(receivedSignal?.aborted).toBe(true);
      expect(dnsAbortListenerTriggered).toBe(true);
      expect(mock.capturedOptions).toHaveLength(0);
      expect(provider.getPassiveCircuitMetrics().totalFailures).toBe(0);

      // Wait for late DNS settlement and confirm still no HTTPS connection opened
      await new Promise((r) => setTimeout(r, 170));
      expect(lateDnsResolved).toBe(true);
      expect(mock.capturedOptions).toHaveLength(0);
    });

    it('returns ABORTED immediately without calling DNS or HTTPS when signal is already aborted', async () => {
      enableSource('worms');
      const callerController = new AbortController();
      callerController.abort();

      const dnsLookupFn = vi.fn(async () => [{ address: PUBLIC_IP, family: 4 }]);
      const mock = createMockHttpsRequest(() => ({ body: SAMPLE_APHIA_RECORD }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn,
        timeoutMs: 500,
        minIntervalMs: 0,
      });

      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        limit: 1,
        signal: callerController.signal,
      });

      expect(res.status).toBe('ERROR');
      expect(res.errorCode).toBe('ABORTED');
      expect(dnsLookupFn).not.toHaveBeenCalled();
      expect(mock.capturedOptions).toHaveLength(0);
    });

    it('cancels the default dns/promises Resolver on timeout and caller abort', async () => {
      enableSource('worms');
      const resolve4Spy = vi
        .spyOn(DnsResolver.prototype, 'resolve4')
        .mockImplementation(() => new Promise(() => {}));
      const resolve6Spy = vi
        .spyOn(DnsResolver.prototype, 'resolve6')
        .mockImplementation(() => new Promise(() => {}));
      const cancelSpy = vi
        .spyOn(DnsResolver.prototype, 'cancel')
        .mockImplementation(() => {});

      const mock = createMockHttpsRequest(() => ({ body: SAMPLE_APHIA_RECORD }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        timeoutMs: 40,
        minIntervalMs: 0,
      });

      // 1) Timeout path calls resolver.cancel()
      const timeoutRes = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        limit: 1,
      });
      expect(timeoutRes.status).toBe('TIMEOUT');
      expect(timeoutRes.errorCode).toBe('TIMEOUT');
      expect(resolve4Spy).toHaveBeenCalledTimes(1);
      expect(resolve6Spy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(mock.capturedOptions).toHaveLength(0);

      // 2) Caller abort path calls resolver.cancel() and returns ABORTED
      const abortController = new AbortController();
      const abortPromise = provider.lookup({
        query: '126976',
        queryType: 'external_id',
        limit: 1,
        signal: abortController.signal,
      });
      await new Promise((r) => setTimeout(r, 10));
      abortController.abort();

      const abortRes = await abortPromise;
      expect(abortRes.status).toBe('ERROR');
      expect(abortRes.errorCode).toBe('ABORTED');
      expect(cancelSpy).toHaveBeenCalledTimes(2);
      expect(mock.capturedOptions).toHaveLength(0);
    });

    it('cleans up timeout timers and abort listeners, and releases the concurrency gate after DNS timeout or abort', async () => {
      enableSource('worms');
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      let shouldHangDns = true;
      let dnsAttempt = 0;

      const mock = createMockHttpsRequest(() => ({ body: SAMPLE_APHIA_RECORD }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: () => {
          dnsAttempt++;
          if (shouldHangDns) {
            return new Promise(() => {});
          }
          return Promise.resolve([{ address: PUBLIC_IP, family: 4 }]);
        },
        timeoutMs: 40,
        maxConcurrent: 1,
        minIntervalMs: 0,
        fetchVernaculars: false,
      });

      // 1) DNS timeout with listener spy
      const timeoutController = new AbortController();
      const addSpy1 = vi.spyOn(timeoutController.signal, 'addEventListener');
      const removeSpy1 = vi.spyOn(timeoutController.signal, 'removeEventListener');

      const rTimeout = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        limit: 1,
        signal: timeoutController.signal,
      });
      expect(rTimeout.status).toBe('TIMEOUT');
      expect(addSpy1).toHaveBeenCalled();
      expect(removeSpy1.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(clearTimeoutSpy).toHaveBeenCalled();

      // 2) DNS abort with listener spy
      const abortController = new AbortController();
      const removeSpy2 = vi.spyOn(abortController.signal, 'removeEventListener');
      const clearsBeforeAbort = clearTimeoutSpy.mock.calls.length;

      const rAbortPromise = provider.lookup({
        query: '126976',
        queryType: 'external_id',
        limit: 1,
        signal: abortController.signal,
      });
      await new Promise((r) => setTimeout(r, 10));
      abortController.abort();

      const rAbort = await rAbortPromise;
      expect(rAbort.status).toBe('ERROR');
      expect(rAbort.errorCode).toBe('ABORTED');
      expect(removeSpy2.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(clearsBeforeAbort);

      // 3) Gate (maxConcurrent: 1) MUST be free for subsequent healthy request
      shouldHangDns = false;
      const rOk = await provider.lookup({
        query: '126977',
        queryType: 'external_id',
        limit: 1,
      });
      expect(rOk.status).toBe('OK');
      expect(dnsAttempt).toBe(3);
      expect(mock.capturedOptions).toHaveLength(1);
      expect(mock.capturedOptions[0].host).toBe(PUBLIC_IP);
      expect(mock.capturedOptions[0].servername).toBe(WORMS_ALLOWED_HOST);
      expect(mock.capturedOptions[0].rejectUnauthorized).toBe(true);
    });
  });

  describe('Provider execution, zero SQLite writes, L1/L2 cache, and resilience', () => {
    it('returns DISABLED without making outbound calls or DB writes when worms is disabled', async () => {
      const mock = createMockHttpsRequest(() => ({ body: SAMPLE_APHIA_RECORD }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
      });

      const beforeCounts = getAllTaxonomyTableCounts();
      const result = await provider.lookup({
        query: 'Dicentrarchus labrax',
        queryType: 'scientific',
        limit: 5,
      });

      expect(result.status).toBe('DISABLED');
      expect(result.observations).toEqual([]);
      expect(mock.capturedOptions).toHaveLength(0);
      expect(getAllTaxonomyTableCounts()).toEqual(beforeCounts);
    });

    it('performs ZERO SQLite writes on uncached lookup, populates L1 memory cache, and reads pre-existing L2 cache', async () => {
      enableSource('worms');
      const maliciousRecord = {
        ...SAMPLE_APHIA_RECORD,
        url: 'https://evil-attacker.example/ssrf',
      };
      const mock = createMockHttpsRequest((opts) => {
        if ((opts.path ?? '').includes('AphiaRecordByAphiaID/126975')) {
          return { body: maliciousRecord };
        }
        if ((opts.path ?? '').includes('AphiaVernacularsByAphiaID/126975')) {
          return { body: SAMPLE_VERNACULARS };
        }
        throw new Error(`Unexpected path: ${opts.path}`);
      });

      const repo = new TaxonomyRepository(getDatabase());
      const provider = new WormsProvider({
        repository: repo,
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
      });

      const beforeCounts = getAllTaxonomyTableCounts();

      const first = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        limit: 5,
      });

      expect(first.status).toBe('OK');
      expect(first.fromCache).toBe(false);
      expect(first.isStale).toBe(false);
      expect(first.observations).toHaveLength(1);
      expect(first.observations[0].externalId).toBe('126975');
      expect(first.observations[0].referenceUrl).toBe(
        'https://www.marinespecies.org/aphia.php?p=taxdetails&id=126975'
      );
      expect(first.observations[0].vernaculars.map((v) => v.languageTag)).toEqual([
        'en',
        'fr',
        'es',
        'ar',
      ]);
      expect(mock.capturedOptions).toHaveLength(2);

      // STRICT zero-write assertion across ALL taxonomy tables and fish_species
      expect(getAllTaxonomyTableCounts()).toEqual(beforeCounts);

      // Second lookup hits L1 memory cache (still 0 SQLite writes, 0 extra network calls)
      const second = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        limit: 5,
      });
      expect(second.status).toBe('OK');
      expect(second.fromCache).toBe(true);
      expect(second.observations[0].fromCache).toBe('L1_MEMORY');
      expect(mock.capturedOptions).toHaveLength(2);
      expect(getAllTaxonomyTableCounts()).toEqual(beforeCounts);

      // After clearing L1, an empty L2 still fetches upstream without writing to SQLite
      provider.clearL1Cache();
      const afterClear = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        limit: 5,
      });
      expect(afterClear.status).toBe('OK');
      expect(afterClear.fromCache).toBe(false);
      expect(mock.capturedOptions).toHaveLength(4);
      expect(getAllTaxonomyTableCounts()).toEqual(beforeCounts);

      // Explicitly persisted L2 record is read cleanly without network call or extra writes
      const obs = first.observations[0];
      repo.upsertSourceRecordForSnapshot({
        sourceId: 'worms',
        externalId: obs.externalId,
        externalLsidOrUri: obs.externalLsidOrUri,
        validExternalId: obs.validExternalId,
        externalStatus: obs.externalStatusRaw,
        externalScientificName: obs.scientificName,
        externalAuthority: obs.scientificAuthority,
        sourceModifiedAt: obs.sourceModifiedAt,
        snapshotVersion: null,
        normalizedPayload: obs.normalizedPayload,
        payloadSha256: obs.payloadSha256,
        attributionText: obs.attributionText,
        fetchedAtUtc: obs.fetchedAtUtc,
        expiresAtUtc: obs.expiresAtUtc,
        isStale: false,
      });

      const countsWithL2 = getAllTaxonomyTableCounts();
      provider.clearL1Cache();
      const third = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        limit: 5,
      });
      expect(third.status).toBe('OK');
      expect(third.fromCache).toBe(true);
      expect(third.observations[0].fromCache).toBe('L2_SQLITE');
      expect(mock.capturedOptions).toHaveLength(4);
      expect(getAllTaxonomyTableCounts()).toEqual(countsWithL2);
    });

    it('treats HTTP 204 No Content as empty result array', async () => {
      enableSource('worms');
      const mock = createMockHttpsRequest(() => ({ statusCode: 204 }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
      });

      const res = await provider.lookup({
        query: 'Nonexistent species',
        queryType: 'scientific',
        limit: 5,
      });
      expect(res.status).toBe('OK');
      expect(res.observations).toEqual([]);
    });

    it('rejects HTML response, invalid JSON, and oversized streaming body (destroying stream)', async () => {
      enableSource('worms');

      const htmlMock = createMockHttpsRequest(() => ({
        headers: { 'content-type': 'text/html' },
        body: '<html><body>Error</body></html>',
      }));
      const htmlProvider = new WormsProvider({
        httpRequestFn: htmlMock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
      });
      const htmlRes = await htmlProvider.lookup({ query: '126975', queryType: 'external_id', limit: 1 });
      expect(htmlRes.status).toBe('ERROR');
      expect(htmlRes.errorCode).toBe('HTML_RESPONSE');

      const badJsonMock = createMockHttpsRequest(() => ({
        headers: { 'content-type': 'application/json' },
        body: '{invalid-json',
      }));
      const badJsonProvider = new WormsProvider({
        httpRequestFn: badJsonMock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
      });
      const badJsonRes = await badJsonProvider.lookup({ query: '126975', queryType: 'external_id', limit: 1 });
      expect(badJsonRes.status).toBe('ERROR');
      expect(badJsonRes.errorCode).toBe('INVALID_JSON');

      // Streaming chunk overflow without Content-Length header
      let destroyed = false;
      const overflowMock = createMockHttpsRequest(() => ({
        headers: { 'content-type': 'application/json' },
        chunks: [Buffer.alloc(600, 0x61), Buffer.alloc(600, 0x62)],
        onDestroy: () => {
          destroyed = true;
        },
      }));
      const overflowProvider = new WormsProvider({
        httpRequestFn: overflowMock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        maxResponseBytes: 1000,
        minIntervalMs: 0,
      });
      const overflowRes = await overflowProvider.lookup({
        query: '126975',
        queryType: 'external_id',
        limit: 1,
      });
      expect(overflowRes.status).toBe('ERROR');
      expect(overflowRes.errorCode).toBe('RESPONSE_TOO_LARGE');
      expect(destroyed).toBe(true);
    });

    it('rejects malformed Zod payload containing markup or missing required fields', async () => {
      enableSource('worms');
      const mock = createMockHttpsRequest(() => ({
        body: {
          ...SAMPLE_APHIA_RECORD,
          scientificname: '<script>alert(1)</script>',
        },
      }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
      });

      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        limit: 1,
      });
      expect(res.status).toBe('ERROR');
      expect(res.errorCode).toBe('INVALID_SCHEMA');
    });

    it('enforces timeout and cancels hung requests', async () => {
      enableSource('worms');
      const mock = createMockHttpsRequest(() => ({ hang: true }));
      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        timeoutMs: 60,
        minIntervalMs: 0,
      });

      const res = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        limit: 1,
      });
      expect(res.status).toBe('TIMEOUT');
      expect(res.errorCode).toBe('TIMEOUT');
    });

    it('deduplicates concurrent identical requests (single-flight) and bounds concurrency', async () => {
      enableSource('worms');
      let calls = 0;
      let inFlightCount = 0;
      let maxObservedInFlight = 0;

      const mock = createMockHttpsRequest(async (opts) => {
        calls++;
        inFlightCount++;
        maxObservedInFlight = Math.max(maxObservedInFlight, inFlightCount);
        await new Promise((r) => setTimeout(r, 25));
        inFlightCount--;
        if ((opts.path ?? '').includes('Vernacular')) {
          return { body: [] };
        }
        return { body: [SAMPLE_APHIA_RECORD] };
      });

      const provider = new WormsProvider({
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
        maxConcurrent: 2,
        fetchVernaculars: false,
      });

      // Single-flight for identical query
      const [a, b, c] = await Promise.all([
        provider.lookup({ query: 'Dicentrarchus labrax', queryType: 'scientific', limit: 5 }),
        provider.lookup({ query: 'Dicentrarchus labrax', queryType: 'scientific', limit: 5 }),
        provider.lookup({ query: 'Dicentrarchus labrax', queryType: 'scientific', limit: 5 }),
      ]);
      expect(a.status).toBe('OK');
      expect(b.status).toBe('OK');
      expect(c.status).toBe('OK');
      expect(calls).toBe(1);

      // Concurrency bound <= 2 across distinct queries
      await Promise.all([
        provider.lookup({ query: 'Sparus aurata', queryType: 'scientific', limit: 5 }),
        provider.lookup({ query: 'Sarda sarda', queryType: 'scientific', limit: 5 }),
        provider.lookup({ query: 'Diplodus sargus', queryType: 'scientific', limit: 5 }),
        provider.lookup({ query: 'Merluccius merluccius', queryType: 'scientific', limit: 5 }),
      ]);
      expect(maxObservedInFlight).toBeLessThanOrEqual(2);
    });

    it('opens circuit breaker after threshold failures and falls back to stale L2 cache', async () => {
      enableSource('worms');
      const nowMs = 1_700_000_000_000;
      const repo = new TaxonomyRepository(getDatabase());

      // Seed an expired L2 record for AphiaID 126975
      repo.recordSourceObservation({
        sourceId: 'worms',
        externalId: '126975',
        externalStatus: 'accepted',
        externalScientificName: 'Dicentrarchus labrax',
        externalAuthority: '(Linnaeus, 1758)',
        normalizedPayload: {
          scientificName: 'Dicentrarchus labrax',
          authority: '(Linnaeus, 1758)',
          classification: { family: 'Moronidae', order: 'Moroniformes', genus: 'Dicentrarchus' },
          vernaculars: [],
        },
        payloadSha256: 'deadbeef'.repeat(8),
        attributionText: 'WoRMS cached',
        fetchedAtUtc: new Date(nowMs - 200_000).toISOString(),
        expiresAtUtc: new Date(nowMs - 10_000).toISOString(),
        isStale: false,
      });

      const mock = createMockHttpsRequest(() => ({
        statusCode: 503,
        body: { error: 'down' },
      }));
      const provider = new WormsProvider({
        repository: repo,
        httpRequestFn: mock.httpRequestFn,
        dnsLookupFn: PUBLIC_DNS,
        circuitFailureThreshold: 2,
        circuitCooldownMs: 60_000,
        minIntervalMs: 0,
        clock: () => nowMs,
      });

      const r1 = await provider.lookup({ query: '126975', queryType: 'external_id', limit: 1 });
      expect(r1.status).toBe('ERROR');
      expect(r1.fromCache).toBe(true);
      expect(r1.isStale).toBe(true);
      expect(r1.observations[0].externalId).toBe('126975');

      const r2 = await provider.lookup({ query: '126975', queryType: 'external_id', limit: 1 });
      expect(r2.status).toBe('ERROR');
      expect(provider.getPassiveCircuitMetrics().state).toBe('OPEN');

      // While OPEN, upstream request is NOT called
      const r3 = await provider.lookup({ query: '126975', queryType: 'external_id', limit: 1 });
      expect(r3.status).toBe('CIRCUIT_OPEN');
      expect(r3.fromCache).toBe(true);
      expect(r3.isStale).toBe(true);
      expect(mock.capturedOptions).toHaveLength(2);
    });
  });
});
