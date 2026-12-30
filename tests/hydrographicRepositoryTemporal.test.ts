import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import { closeDatabase, setDatabaseForTesting } from '../src/data/database';
import { HydrographicRepository } from '../src/data/hydrographicRepository';
import {
  HydrographicObservation,
  HydrographicValidationError,
} from '../src/domain/hydrographicModels';
import { EmpiricalValidationEngine } from '../src/services/hydrographic/empiricalValidationService';
import { MoroccanHarmonicTideProvider } from '../src/services/marine/tides/harmonicTideProvider';
import { parseValidCalendarUtcIsoMs } from '../src/utils/utcDate';

function makeValidObs(
  id: string,
  timestampUtc: string,
  waterLevelMeters: number = 2.0
): HydrographicObservation {
  return {
    id,
    stationId: 'casablanca-port',
    timestampUtc,
    waterLevelMeters,
    verticalDatum: 'ZH',
    rawValue: waterLevelMeters,
    rawUnit: 'm',
    qualityTier: 'observed',
    dataStatus: 'observation',
    provenance: {
      provider: 'ANP',
      retrievedAt: '2026-01-15T12:05:00Z',
      quality: 'observed',
      status: 'observation',
      coordinates: { latitude: 33.6, longitude: -7.6 },
      units: { waterLevel: 'm', rawUnit: 'm' },
      isSimulatedFallback: false,
    },
  };
}

function makeMockHarmonicProvider(): MoroccanHarmonicTideProvider {
  return {
    providerId: 'mock-repo-temporal-provider',
    isAvailable: async () => true,
    getTidePrediction: async ({ targetDate }: { targetDate: Date }) => ({
      location: { latitude: 33.6, longitude: -7.6 },
      date: targetDate.toISOString().split('T')[0],
      currentTide: { type: 'Rising' as const, heightMeters: 2.0 },
      tideEvents: [],
      solunar: {
        moonPhase: 'New Moon',
        moonIlluminationPercentage: 0,
        rating: 70,
        majorPeriods: [],
        minorPeriods: [],
      },
      provenance: {
        provider: 'mock-repo-temporal-provider',
        retrievedAt: targetDate.toISOString(),
        quality: 'astronomical_forecast' as const,
        status: 'forecast' as const,
        coordinates: { latitude: 33.6, longitude: -7.6 },
        units: { waterLevel: 'm', tideHeight: 'm' },
        isSimulatedFallback: false,
      },
      disclaimer: 'Mock provider for temporal repository verification',
    }),
  } as unknown as MoroccanHarmonicTideProvider;
}

describe('SF-P2.13-T13-T3-3 — F004 Cohérence temporelle SQLite (HydrographicRepository)', () => {
  let db: DatabaseType;
  let repo: HydrographicRepository;
  let originalFetch: typeof globalThis.fetch;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    originalFetch = globalThis.fetch;
    fetchSpy = vi.fn(() => {
      throw new Error('Unexpected real network call in repository temporal test');
    });
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    fetchSpy.mockClear();
    db = new Database(':memory:');
    setDatabaseForTesting(db);
    repo = new HydrographicRepository(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('1. filtre exactement les bornes inclusives et trie chronologiquement à travers Z / .000Z / .001Z / .1Z / .10Z / .100Z / .500Z', () => {
    // Insère volontairement dans un ordre non chronologique et hétérogène
    const rows: HydrographicObservation[] = [
      makeValidObs('obs-after-1', '2026-01-15T12:00:01Z'),
      makeValidObs('obs-500z', '2026-01-15T12:00:00.500Z'),
      makeValidObs('obs-z', '2026-01-15T12:00:00Z'),
      makeValidObs('obs-100z', '2026-01-15T12:00:00.100Z'),
      makeValidObs('obs-001z', '2026-01-15T12:00:00.001Z'),
      makeValidObs('obs-10z', '2026-01-15T12:00:00.10Z'),
      makeValidObs('obs-before-1', '2026-01-15T11:59:59.999Z'),
      makeValidObs('obs-000z', '2026-01-15T12:00:00.000Z'),
      makeValidObs('obs-1z', '2026-01-15T12:00:00.1Z'),
    ];
    repo.saveObservationsBatch(rows);

    // a) Borne inférieure '2026-01-15T12:00:00Z' doit inclure Z, .000Z, .001Z, .1Z, .10Z, .100Z, .500Z, after-1
    const fromZ = repo.getObservations({
      stationId: 'casablanca-port',
      fromTimestampUtc: '2026-01-15T12:00:00Z',
    });
    expect(fromZ.map((o) => o.id)).toEqual([
      'obs-000z',
      'obs-z',
      'obs-001z',
      'obs-100z',
      'obs-10z',
      'obs-1z',
      'obs-500z',
      'obs-after-1',
    ]);

    // b) Borne supérieure '2026-01-15T12:00:00Z' doit inclure before-1, .000Z et Z, mais JAMAIS .001Z/.1Z/.500Z
    const toZ = repo.getObservations({
      stationId: 'casablanca-port',
      toTimestampUtc: '2026-01-15T12:00:00Z',
    });
    expect(toZ.map((o) => o.id)).toEqual(['obs-before-1', 'obs-000z', 'obs-z']);

    // c) Borne supérieure '2026-01-15T12:00:00.000Z' doit inclure aussi '2026-01-15T12:00:00Z'
    const to000Z = repo.getObservations({
      stationId: 'casablanca-port',
      toTimestampUtc: '2026-01-15T12:00:00.000Z',
    });
    expect(to000Z.map((o) => o.id)).toEqual(['obs-before-1', 'obs-000z', 'obs-z']);

    // d) Fenêtre fermée exacte sur l'instant 12:00:00.000Z
    const exactPoint = repo.getObservations({
      stationId: 'casablanca-port',
      fromTimestampUtc: '2026-01-15T12:00:00Z',
      toTimestampUtc: '2026-01-15T12:00:00.000Z',
    });
    expect(exactPoint.map((o) => o.id)).toEqual(['obs-000z', 'obs-z']);

    // e) Fenêtre exacte sur .1Z === .10Z === .100Z
    const exactTenth = repo.getObservations({
      stationId: 'casablanca-port',
      fromTimestampUtc: '2026-01-15T12:00:00.1Z',
      toTimestampUtc: '2026-01-15T12:00:00.100Z',
    });
    expect(exactTenth.map((o) => o.id)).toEqual(['obs-100z', 'obs-10z', 'obs-1z']);
  });

  it('2. discrimine exactement à 1 ms près aux frontières de seconde et de jour UTC', () => {
    repo.saveObservationsBatch([
      makeValidObs('obs-day1-end', '2026-01-15T23:59:59.999Z'),
      makeValidObs('obs-day2-start-z', '2026-01-16T00:00:00Z'),
      makeValidObs('obs-day2-start-1ms', '2026-01-16T00:00:00.001Z'),
    ]);

    expect(
      repo
        .getObservations({
          stationId: 'casablanca-port',
          fromTimestampUtc: '2026-01-16T00:00:00Z',
          toTimestampUtc: '2026-01-16T00:00:00.000Z',
        })
        .map((o) => o.id)
    ).toEqual(['obs-day2-start-z']);

    expect(
      repo
        .getObservations({
          stationId: 'casablanca-port',
          fromTimestampUtc: '2026-01-15T23:59:59.999Z',
          toTimestampUtc: '2026-01-15T23:59:59.999Z',
        })
        .map((o) => o.id)
    ).toEqual(['obs-day1-end']);

    expect(
      repo
        .getObservations({
          stationId: 'casablanca-port',
          fromTimestampUtc: '2026-01-16T00:00:00.001Z',
        })
        .map((o) => o.id)
    ).toEqual(['obs-day2-start-1ms']);
  });

  it('3. correspond exactement à un oracle TypeScript parseValidCalendarUtcIsoMs() sur un jeu de données mixte', () => {
    const dataset: HydrographicObservation[] = [
      makeValidObs('o-1', '2026-01-15T11:59:59Z'),
      makeValidObs('o-2', '2026-01-15T11:59:59.999Z'),
      makeValidObs('o-3', '2026-01-15T12:00:00Z'),
      makeValidObs('o-4', '2026-01-15T12:00:00.000Z'),
      makeValidObs('o-5', '2026-01-15T12:00:00.001Z'),
      makeValidObs('o-6', '2026-01-15T12:00:00.1Z'),
      makeValidObs('o-7', '2026-01-15T12:00:00.10Z'),
      makeValidObs('o-8', '2026-01-15T12:00:00.100Z'),
      makeValidObs('o-9', '2026-01-15T12:00:00.999Z'),
      makeValidObs('o-10', '2026-01-15T12:00:01Z'),
      makeValidObs('o-11', '2026-01-15T12:00:01.000Z'),
      makeValidObs('o-bad', '2026-02-31T12:00:00.000Z'),
    ];
    repo.saveObservationsBatch(dataset);

    const windows: Array<{ from?: string; to?: string }> = [
      { from: '2026-01-15T12:00:00Z', to: '2026-01-15T12:00:00.500Z' },
      { from: '2026-01-15T12:00:00.000Z', to: '2026-01-15T12:00:00.10Z' },
      { from: '2026-01-15T12:00:00.001Z', to: '2026-01-15T12:00:01Z' },
      { from: '2026-01-15T12:00:00Z' },
      { to: '2026-01-15T12:00:00Z' },
      { to: '2026-01-15T12:00:00.000Z' },
    ];

    for (const w of windows) {
      const fromMs = w.from ? parseValidCalendarUtcIsoMs(w.from)! : -Infinity;
      const toMs = w.to ? parseValidCalendarUtcIsoMs(w.to)! : Infinity;

      const expectedIds = dataset
        .map((obs) => ({ obs, ms: parseValidCalendarUtcIsoMs(obs.timestampUtc) }))
        .filter((e): e is { obs: HydrographicObservation; ms: number } => e.ms !== null && e.ms >= fromMs && e.ms <= toMs)
        .sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.obs.id < b.obs.id ? -1 : a.obs.id > b.obs.id ? 1 : 0))
        .map((e) => e.obs.id);

      const actualIds = repo
        .getObservations({
          stationId: 'casablanca-port',
          fromTimestampUtc: w.from,
          toTimestampUtc: w.to,
        })
        .map((o) => o.id);

      expect(actualIds).toEqual(expectedIds);
    }
  });

  it('4. préserve les timestamps historiques invalides en requête sans bornes et les exclut uniquement sur requête bornée', async () => {
    repo.saveObservationsBatch([
      makeValidObs('obs-invalid-feb31', '2026-02-31T12:00:00.000Z'),
      makeValidObs('obs-invalid-no-z', '2026-01-15T12:00:00'),
      makeValidObs('obs-valid-mid', '2026-01-15T12:00:00Z'),
    ]);

    const unbounded = repo.getObservations({ stationId: 'casablanca-port' });
    expect(unbounded.map((o) => o.id)).toEqual([
      'obs-valid-mid',
      'obs-invalid-no-z',
      'obs-invalid-feb31',
    ]);

    const bounded = repo.getObservations({
      stationId: 'casablanca-port',
      fromTimestampUtc: '2026-01-15T00:00:00Z',
      toTimestampUtc: '2026-03-31T00:00:00Z',
    });
    expect(bounded.map((o) => o.id)).toEqual(['obs-valid-mid']);

    // validateStation() sans bornes continue de classer les historiques invalides en INVALID_TIMESTAMP
    const engine = new EmpiricalValidationEngine(repo, makeMockHarmonicProvider());
    const run = await engine.validateStation({ stationId: 'casablanca-port' });
    expect(run.suitability.observationCount).toBe(1);
    expect(run.exclusionReasons.INVALID_TIMESTAMP).toBe(2);
    expect(run.excludedCount).toBe(2);
    expect(run.status).toBe('NOT_VERIFIED');
    expect(run.isCalibrationEnabled).toBe(false);
  });

  it('5. rejette les bornes invalides dans getObservations() et retourne [] si fromTimestampUtc > toTimestampUtc', () => {
    expect(() =>
      repo.getObservations({
        stationId: 'casablanca-port',
        fromTimestampUtc: '2026-02-31T00:00:00Z',
      })
    ).toThrow(HydrographicValidationError);

    expect(() =>
      repo.getObservations({
        stationId: 'casablanca-port',
        toTimestampUtc: '2026-01-15T12:00:00',
      })
    ).toThrow(HydrographicValidationError);

    repo.saveObservationsBatch([makeValidObs('obs-1', '2026-01-15T12:00:00Z')]);
    expect(
      repo.getObservations({
        stationId: 'casablanca-port',
        fromTimestampUtc: '2026-01-15T12:00:01Z',
        toTimestampUtc: '2026-01-15T12:00:00Z',
      })
    ).toEqual([]);
  });

  it('5b. démontre la sémantique exacte de limit et offset dans getObservations()', () => {
    repo.saveObservationsBatch([
      makeValidObs('o-1', '2026-01-15T10:00:00Z'),
      makeValidObs('o-2', '2026-01-15T11:00:00Z'),
      makeValidObs('o-3', '2026-01-15T12:00:00Z'),
      makeValidObs('o-4', '2026-01-15T13:00:00Z'),
      makeValidObs('o-5', '2026-01-15T14:00:00Z'),
    ]);

    // limit = 0 -> []
    expect(repo.getObservations({ stationId: 'casablanca-port', limit: 0 })).toEqual([]);

    // limit positif et offset positif
    expect(
      repo.getObservations({ stationId: 'casablanca-port', limit: 2, offset: 1 }).map((o) => o.id)
    ).toEqual(['o-2', 'o-3']);

    // offset supérieur au total -> []
    expect(repo.getObservations({ stationId: 'casablanca-port', offset: 10 })).toEqual([]);

    // limit supérieur au total restant
    expect(
      repo.getObservations({ stationId: 'casablanca-port', limit: 10, offset: 3 }).map((o) => o.id)
    ).toEqual(['o-4', 'o-5']);

    // Rejet de limit / offset invalides
    expect(() => repo.getObservations({ stationId: 'casablanca-port', limit: -1 })).toThrow(
      HydrographicValidationError
    );
    expect(() => repo.getObservations({ stationId: 'casablanca-port', limit: NaN as any })).toThrow(
      HydrographicValidationError
    );
    expect(() => repo.getObservations({ stationId: 'casablanca-port', offset: -2 })).toThrow(
      HydrographicValidationError
    );
  });

  it('6. intègre correctement validateStation() sur des bornes frontières hétérogènes Z/.000Z/.500Z', async () => {
    repo.saveObservationsBatch([
      makeValidObs('obs-a-before', '2026-01-15T11:59:59.999Z'),
      makeValidObs('obs-b-z', '2026-01-15T12:00:00Z'),
      makeValidObs('obs-c-500', '2026-01-15T12:00:00.500Z'),
      makeValidObs('obs-d-end-z', '2026-01-15T14:00:00Z'),
      makeValidObs('obs-e-after', '2026-01-15T14:00:00.001Z'),
    ]);

    const engine = new EmpiricalValidationEngine(repo, makeMockHarmonicProvider());
    const run = await engine.validateStation({
      stationId: 'casablanca-port',
      startDateUtc: '2026-01-15T12:00:00.000Z',
      endDateUtc: '2026-01-15T14:00:00.000Z',
    });

    expect(run.suitability.observationCount).toBe(3);
    expect(run.excludedCount).toBe(0);
    expect(run.status).toBe('NOT_VERIFIED');
    expect(run.isCalibrationEnabled).toBe(false);
  });

  it('7. pagine par curseur déterministe sans perte ni doublon même avec timestamps égaux et >1000 lignes (batch keyset SQLite)', () => {
    // 1005 observations mélangées + plusieurs timestamps identiques à la frontière de page
    const batch: HydrographicObservation[] = [];
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
    for (let i = 0; i < 1000; i++) {
      // Ordre d'insertion mélangé
      const iso = new Date(baseMs + ((i * 7919) % 1000) * 60_000).toISOString();
      batch.push(makeValidObs(`obs-bulk-${String(i).padStart(4, '0')}`, iso));
    }
    // Ajouter 5 observations au même instant avec variantes ISO UTC
    batch.push(makeValidObs('obs-tie-a', '2026-01-02T00:00:00Z'));
    batch.push(makeValidObs('obs-tie-b', '2026-01-02T00:00:00.000Z'));
    batch.push(makeValidObs('obs-tie-c', '2026-01-02T00:00:00.1Z'));
    batch.push(makeValidObs('obs-tie-d', '2026-01-02T00:00:00.10Z'));
    batch.push(makeValidObs('obs-tie-e', '2026-01-02T00:00:00.100Z'));

    repo.saveObservationsBatch(batch);

    const allDirect = repo.getObservations({ stationId: 'casablanca-port' });
    expect(allDirect).toHaveLength(1005);

    // Parcours complet via curseur avec pageSize=101 (traverse les égalités de timestamps et >1000 lignes)
    const collected: HydrographicObservation[] = [];
    let cursor: string | undefined;
    let pages = 0;
    while (true) {
      const page = repo.getObservationsPaginated({
        stationId: 'casablanca-port',
        pageSize: 101,
        cursor,
      });
      pages++;
      collected.push(...page.observations);
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(page.nextCursor).not.toBeNull();
      cursor = page.nextCursor!;
    }

    expect(pages).toBe(10);
    expect(collected).toHaveLength(1005);
    expect(collected.map((o) => o.id)).toEqual(allDirect.map((o) => o.id));

    // Curseur invalide rejeté explicitement
    expect(() =>
      repo.getObservationsPaginated({
        stationId: 'casablanca-port',
        cursor: 'not-valid-base64-json',
      })
    ).toThrow(HydrographicValidationError);
  });

  it('8. getStationQualityReport() calcule first/last/spanDays et statistiques sur instants UTC exacts sans MIN/MAX lexical', () => {
    repo.saveObservationsBatch([
      makeValidObs('obs-rep-z', '2026-01-15T12:00:00Z', 1.5),
      makeValidObs('obs-rep-500', '2026-01-15T12:00:00.500Z', 2.5),
      makeValidObs('obs-rep-end', '2026-02-15T12:00:00.500Z', 3.5),
      // Ligne historique à timestamp invalide et ligne à valeur infinie
      makeValidObs('obs-rep-bad-ts', '2026-02-31T12:00:00Z', 2.0),
      makeValidObs('obs-rep-inf', '2026-01-20T12:00:00Z', Infinity),
    ]);

    const report = repo.getStationQualityReport('casablanca-port');
    expect(report.totalObservations).toBe(5);
    // Sans le correctif, MIN(timestamp_utc) sur ces deux variantes prenait .500Z avant Z
    expect(report.firstObservationUtc).toBe('2026-01-15T12:00:00Z');
    expect(report.lastObservationUtc).toBe('2026-02-15T12:00:00.500Z');
    expect(report.observationSpanDays).toBe(31);
    expect(report.minWaterLevelMeters).toBe(1.5);
    expect(report.maxWaterLevelMeters).toBe(3.5);
    expect(report.averageWaterLevelMeters).toBe(2.375);
    expect(Number.isFinite(report.averageWaterLevelMeters)).toBe(true);
    expect(report.calibrationReadiness.isCalibrationEnabled).toBe(false);
  });

  it('9. getObservationWorkloadBounds returns inclusive count and chronological min/max across mixed ISO formats', () => {
    repo.saveObservationsBatch([
      makeValidObs('wlb-after', '2026-01-15T12:00:01Z'),
      makeValidObs('wlb-500', '2026-01-15T12:00:00.500Z'),
      makeValidObs('wlb-z', '2026-01-15T12:00:00Z'),
      makeValidObs('wlb-100', '2026-01-15T12:00:00.100Z'),
      makeValidObs('wlb-001', '2026-01-15T12:00:00.001Z'),
      makeValidObs('wlb-10', '2026-01-15T12:00:00.10Z'),
      makeValidObs('wlb-before', '2026-01-15T11:59:59.999Z'),
      makeValidObs('wlb-000', '2026-01-15T12:00:00.000Z'),
      makeValidObs('wlb-1', '2026-01-15T12:00:00.1Z'),
    ]);

    const bounds = repo.getObservationWorkloadBounds({
      stationId: 'casablanca-port',
      fromTimestampUtc: '2026-01-15T12:00:00Z',
      toTimestampUtc: '2026-01-15T12:00:03Z',
    });

    expect(bounds.observationCount).toBe(8);
    expect(parseValidCalendarUtcIsoMs(bounds.firstTimestampUtc)).toBe(
      Date.parse('2026-01-15T12:00:00Z')
    );
    expect(parseValidCalendarUtcIsoMs(bounds.lastTimestampUtc)).toBe(
      Date.parse('2026-01-15T12:00:01Z')
    );
  });

  it('10. getObservationWorkloadBounds returns all rows and chronological bounds when unbounded', () => {
    repo.saveObservationsBatch([
      makeValidObs('wlb-all-end', '2026-02-01T00:00:00Z'),
      makeValidObs('wlb-all-start', '2026-01-01T00:00:00.500Z'),
      makeValidObs('wlb-all-mid', '2026-01-15T12:00:00.001Z'),
    ]);

    const bounds = repo.getObservationWorkloadBounds({
      stationId: 'casablanca-port',
    });

    expect(bounds.observationCount).toBe(3);
    expect(parseValidCalendarUtcIsoMs(bounds.firstTimestampUtc)).toBe(
      Date.parse('2026-01-01T00:00:00.500Z')
    );
    expect(parseValidCalendarUtcIsoMs(bounds.lastTimestampUtc)).toBe(
      Date.parse('2026-02-01T00:00:00Z')
    );
  });

  it('11. getObservationWorkloadBounds returns zero/null for an empty or reversed range', () => {
    repo.saveObservationsBatch([
      makeValidObs('wlb-empty', '2026-01-01T00:00:00Z'),
    ]);

    expect(
      repo.getObservationWorkloadBounds({
        stationId: 'casablanca-port',
        fromTimestampUtc: '2027-01-01T00:00:00Z',
        toTimestampUtc: '2027-01-02T00:00:00Z',
      })
    ).toEqual({
      observationCount: 0,
      firstTimestampUtc: null,
      lastTimestampUtc: null,
    });

    expect(
      repo.getObservationWorkloadBounds({
        stationId: 'casablanca-port',
        fromTimestampUtc: '2027-01-02T00:00:00Z',
        toTimestampUtc: '2027-01-01T00:00:00Z',
      })
    ).toEqual({
      observationCount: 0,
      firstTimestampUtc: null,
      lastTimestampUtc: null,
    });
  });
});
