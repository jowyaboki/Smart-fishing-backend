import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { closeDatabase, getDatabase } from '../src/data/database';
import { TaxonomyRepository } from '../src/data/taxonomyRepository';
import {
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

function makeJsonResponse(
  body: unknown,
  init: { status?: number; contentType?: string; contentLength?: string; retryAfter?: string } = {}
): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = new Headers();
  if (init.contentType !== '') {
    headers.set('content-type', init.contentType ?? 'application/json; charset=utf-8');
  }
  if (init.contentLength !== undefined) {
    headers.set('content-length', init.contentLength);
  }
  if (init.retryAfter !== undefined) {
    headers.set('retry-after', init.retryAfter);
  }
  return new Response(text, {
    status: init.status ?? 200,
    headers,
  });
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

const PUBLIC_DNS = async () => [{ address: '193.191.209.10', family: 4 }];

describe('WormsProvider security & resilience (offline)', () => {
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
      expect(u2.hostname).toBe('www.marinespecies.org');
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

    it('blocks private, loopback, link-local, CGNAT, multicast, reserved, and IPv4-mapped IPv6 addresses', () => {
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
      expect(isDisallowedIpAddress('193.191.209.10')).toBe(false);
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

  describe('Provider execution, disabled gate, and error handling', () => {
    it('returns DISABLED without making outbound calls when worms is disabled in DB', async () => {
      const fetchFn = vi.fn<typeof fetch>();
      const provider = new WormsProvider({ fetchFn, dnsLookupFn: PUBLIC_DNS });

      const result = await provider.lookup({
        query: 'Dicentrarchus labrax',
        queryType: 'scientific',
        limit: 5,
      });

      expect(result.status).toBe('DISABLED');
      expect(result.observations).toEqual([]);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('fetches, validates, normalizes, and caches record + vernaculars without following response URLs', async () => {
      enableSource('worms');
      const maliciousRecord = {
        ...SAMPLE_APHIA_RECORD,
        url: 'https://evil-attacker.example/ssrf',
      };
      const fetchFn = vi.fn<typeof fetch>(async (url) => {
        const u = String(url);
        if (u.includes('AphiaRecordByAphiaID/126975')) {
          return makeJsonResponse(maliciousRecord);
        }
        if (u.includes('AphiaVernacularsByAphiaID/126975')) {
          return makeJsonResponse(SAMPLE_VERNACULARS);
        }
        throw new Error(`Unexpected URL: ${u}`);
      });

      const provider = new WormsProvider({
        fetchFn,
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
      });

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
      // Ensure caller enforced redirect: 'error'
      expect(fetchFn).toHaveBeenCalledWith(
        expect.stringContaining('https://www.marinespecies.org/rest/'),
        expect.objectContaining({ redirect: 'error' })
      );
      expect(fetchFn).toHaveBeenCalledTimes(2);

      // Second lookup hits L1 cache
      const second = await provider.lookup({
        query: '126975',
        queryType: 'external_id',
        externalSource: 'worms',
        limit: 5,
      });
      expect(second.status).toBe('OK');
      expect(second.fromCache).toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(2);

      // After clearing L1, hits L2 SQLite cache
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
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('blocks DNS resolving to private/loopback IP (SSRF protection)', async () => {
      enableSource('worms');
      const fetchFn = vi.fn<typeof fetch>();
      const provider = new WormsProvider({
        fetchFn,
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
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('treats HTTP 204 No Content as empty result array', async () => {
      enableSource('worms');
      const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
      const provider = new WormsProvider({
        fetchFn,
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

    it('rejects HTML response, invalid JSON, and oversized streaming body', async () => {
      enableSource('worms');

      const htmlProvider = new WormsProvider({
        fetchFn: async () => makeJsonResponse('<html><body>Error</body></html>', { contentType: 'text/html' }),
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
      });
      const htmlRes = await htmlProvider.lookup({ query: '126975', queryType: 'external_id', limit: 1 });
      expect(htmlRes.status).toBe('ERROR');
      expect(htmlRes.errorCode).toBe('HTML_RESPONSE');

      const badJsonProvider = new WormsProvider({
        fetchFn: async () => makeJsonResponse('{invalid-json', { contentType: 'application/json' }),
        dnsLookupFn: PUBLIC_DNS,
        minIntervalMs: 0,
      });
      const badJsonRes = await badJsonProvider.lookup({ query: '126975', queryType: 'external_id', limit: 1 });
      expect(badJsonRes.status).toBe('ERROR');
      expect(badJsonRes.errorCode).toBe('INVALID_JSON');

      // Streaming chunk overflow without Content-Length header
      let cancelled = false;
      const hugeStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(600));
        },
        cancel() {
          cancelled = true;
        },
      });
      const overflowProvider = new WormsProvider({
        fetchFn: async () =>
          new Response(hugeStream, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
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
      expect(cancelled).toBe(true);
    });

    it('rejects malformed Zod payload containing markup or missing required fields', async () => {
      enableSource('worms');
      const provider = new WormsProvider({
        fetchFn: async () =>
          makeJsonResponse({
            ...SAMPLE_APHIA_RECORD,
            scientificname: '<script>alert(1)</script>',
          }),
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
      const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      });
      const provider = new WormsProvider({
        fetchFn,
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

      const fetchFn = vi.fn<typeof fetch>(async (url) => {
        calls++;
        inFlightCount++;
        maxObservedInFlight = Math.max(maxObservedInFlight, inFlightCount);
        await new Promise((r) => setTimeout(r, 25));
        inFlightCount--;
        if (String(url).includes('Vernacular')) {
          return makeJsonResponse([]);
        }
        return makeJsonResponse([SAMPLE_APHIA_RECORD]);
      });

      const provider = new WormsProvider({
        fetchFn,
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
      let nowMs = 1_700_000_000_000;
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

      const fetchFn = vi.fn<typeof fetch>(async () => makeJsonResponse({ error: 'down' }, { status: 503 }));
      const provider = new WormsProvider({
        repository: repo,
        fetchFn,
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

      // While OPEN, upstream fetch is NOT called
      const r3 = await provider.lookup({ query: '126975', queryType: 'external_id', limit: 1 });
      expect(r3.status).toBe('CIRCUIT_OPEN');
      expect(r3.fromCache).toBe(true);
      expect(r3.isStale).toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
  });
});
