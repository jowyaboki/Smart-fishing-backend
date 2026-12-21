import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import { closeDatabase, setDatabaseForTesting } from '../src/data/database';
import { HydrographicRepository } from '../src/data/hydrographicRepository';
import { HydrographicObservation } from '../src/domain/hydrographicModels';
import { EmpiricalValidationEngine } from '../src/services/hydrographic/empiricalValidationService';
import {
  isValidCalendarUtcIso,
  parseValidCalendarUtcIsoMs,
} from '../src/services/hydrographic/validationStatistics';
import { MoroccanHarmonicTideProvider } from '../src/services/marine/tides/harmonicTideProvider';

function makeDeterministicMockProvider(): MoroccanHarmonicTideProvider {
  return {
    providerId: 'mock-temporal-harmonic',
    isAvailable: async () => true,
    getTidePrediction: async ({ targetDate }: { targetDate: Date }) => ({
      location: { latitude: 33.6, longitude: -7.6 },
      date: targetDate.toISOString().split('T')[0],
      currentTide: {
        type: 'Rising' as const,
        heightMeters: 2.1,
      },
      tideEvents: [],
      solunar: {
        moonPhase: 'New Moon',
        moonIlluminationPercentage: 0,
        rating: 70,
        majorPeriods: [],
        minorPeriods: [],
      },
      provenance: {
        provider: 'mock-temporal-harmonic',
        retrievedAt: targetDate.toISOString(),
        quality: 'astronomical_forecast' as const,
        status: 'forecast' as const,
        coordinates: { latitude: 33.6, longitude: -7.6 },
        units: { waterLevel: 'm', tideHeight: 'm' },
        isSimulatedFallback: false,
      },
      disclaimer: 'Deterministic test mock',
    }),
  } as unknown as MoroccanHarmonicTideProvider;
}

function makeValidObs(
  id: string,
  timestampUtc: string,
  overrides: Partial<HydrographicObservation> = {}
): HydrographicObservation {
  return {
    id,
    stationId: 'casablanca-port',
    timestampUtc,
    waterLevelMeters: 2.1,
    verticalDatum: 'ZH',
    rawValue: 2.1,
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
    ...overrides,
  };
}

describe('SF-P2.13-T13-T3-2 — Validation temporelle stricte (F001 + F003)', () => {
  let db: DatabaseType;
  let repo: HydrographicRepository;
  let engine: EmpiricalValidationEngine;

  beforeEach(() => {
    db = new Database(':memory:');
    setDatabaseForTesting(db);
    repo = new HydrographicRepository(db);
    engine = new EmpiricalValidationEngine(repo, makeDeterministicMockProvider());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
  });

  describe('1. Contrat strict ISO 8601 UTC (parseValidCalendarUtcIsoMs / isValidCalendarUtcIso)', () => {
    it('rejette toutes les dates calendaires impossibles, formats locaux, valeurs vides et non textuelles', () => {
      const invalidCases: unknown[] = [
        '2026-02-31T12:00:00.000Z',
        '2026-02-29T12:00:00.000Z', // 2026 non bissextile
        '2025-02-29T12:00:00.000Z', // 2025 non bissextile
        '2026-13-01T00:00:00Z', // mois 13
        '2026-00-01T00:00:00Z', // mois 00
        '2026-04-31T00:00:00Z', // avril n'a que 30 jours
        '2026-01-00T00:00:00Z', // jour 00
        '2026-01-15T24:00:00Z', // heure 24 interdite
        '2026-01-15T12:60:00Z', // minute 60 interdite
        '2026-01-15T12:00:60Z', // seconde 60 (intercalaire non supportée)
        '2026-01-15T12:00:00', // absence de suffixe Z
        '2026-01-15T12:00:00+00:00', // décalage explicite au lieu de Z
        '2026-01-15T12:00:00+01:00',
        '2026-01-15T12:00:00z', // z minuscule
        '2026-01-15 12:00:00Z', // espace au lieu de T
        '2026-01-15', // date seule sans heure UTC
        '2026-01-15T12:00:00.Z', // fraction vide
        '2026-01-15T12:00:00.1234Z', // > 3 chiffres de fraction
        '', // chaîne vide
        '   ', // espaces
        'not-a-date', // Invalid Date
        'fooZ',
        null,
        undefined,
        1768478400000,
        Number.NaN,
        {},
      ];

      for (const bad of invalidCases) {
        expect(parseValidCalendarUtcIsoMs(bad), `parse(${String(bad)})`).toBeNull();
        expect(isValidCalendarUtcIso(bad as string), `isValid(${String(bad)})`).toBe(false);
      }
    });

    it('accepte les dates UTC valides (sans fraction, 1-3 chiffres de fraction, bissextiles, limites 0000..9999)', () => {
      const validCases = [
        '2026-01-15T12:00:00Z',
        '2026-01-15T12:00:00.0Z',
        '2026-01-15T12:00:00.00Z',
        '2026-01-15T12:00:00.000Z',
        '2024-02-29T12:00:00Z',
        '2000-02-29T23:59:59.999Z',
        '0000-01-01T00:00:00Z',
        '9999-12-31T23:59:59.999Z',
      ];

      for (const ok of validCases) {
        const ms = parseValidCalendarUtcIsoMs(ok);
        expect(ms, `parse(${ok})`).not.toBeNull();
        expect(Number.isFinite(ms)).toBe(true);
        expect(Number.isSafeInteger(ms)).toBe(true);
        expect(isValidCalendarUtcIso(ok)).toBe(true);
      }

      // Normalisation équivalente des fractions et suffixes
      expect(parseValidCalendarUtcIsoMs('2026-01-15T12:00:00Z')).toBe(
        parseValidCalendarUtcIsoMs('2026-01-15T12:00:00.000Z')
      );
      expect(parseValidCalendarUtcIsoMs('2026-01-15T12:00:00.5Z')).toBe(
        parseValidCalendarUtcIsoMs('2026-01-15T12:00:00.50Z')
      );
      expect(parseValidCalendarUtcIsoMs('2026-01-15T12:00:00.50Z')).toBe(
        parseValidCalendarUtcIsoMs('2026-01-15T12:00:00.500Z')
      );
      // Instants distincts séparés de 1 ms
      expect(parseValidCalendarUtcIsoMs('2026-01-15T12:00:00.001Z')).toBe(
        parseValidCalendarUtcIsoMs('2026-01-15T12:00:00.000Z')! + 1
      );
    });
  });

  describe('2. F001 — Rejet calendaire et détection normalisée des doublons dans validateStation()', () => {
    it('classe les observations à dates impossibles ou non-UTC en INVALID_TIMESTAMP sans planter le moteur', async () => {
      const invalidSqlTimestamps = [
        '2026-02-31T12:00:00.000Z',
        '2026-02-29T12:00:00.000Z',
        '2025-02-29T12:00:00.000Z',
        '2026-13-01T00:00:00Z',
        '2026-04-31T00:00:00Z',
        '2026-01-15T24:00:00Z',
        '2026-01-15T12:60:00Z',
        '2026-01-15T12:00:60Z',
        '2026-01-15T12:00:00',
        '2026-01-15T12:00:00.1234Z',
        'not-a-date',
      ];

      const batch: HydrographicObservation[] = invalidSqlTimestamps.map((ts, idx) =>
        makeValidObs(`obs-bad-ts-${idx}`, ts)
      );
      batch.push(makeValidObs('obs-valid-leap', '2024-02-29T12:00:00Z'));

      repo.saveObservationsBatch(batch);

      const run = await engine.validateStation({ stationId: 'casablanca-port' });

      expect(run.status).toBe('NOT_VERIFIED');
      expect(run.isCalibrationEnabled).toBe(false);
      expect(run.suitability.observationCount).toBe(1);
      expect(run.exclusionReasons.INVALID_TIMESTAMP).toBe(invalidSqlTimestamps.length);
      expect(run.excludedCount).toBe(invalidSqlTimestamps.length);

      // Chaîne vide et valeur non textuelle retournées par un repository simulé -> INVALID_TIMESTAMP
      const station = repo.getStation('casablanca-port')!;
      const stubRepo = {
        getStation: vi.fn(() => station),
        getObservations: vi.fn(() => [
          makeValidObs('obs-empty-ts', ''),
          makeValidObs('obs-nonstring-ts', null as unknown as string),
        ]),
        saveValidationRun: vi.fn(),
      } as unknown as HydrographicRepository;
      const stubEngine = new EmpiricalValidationEngine(stubRepo, makeDeterministicMockProvider());
      const stubRun = await stubEngine.validateStation({ stationId: 'casablanca-port' });
      expect(stubRun.exclusionReasons.INVALID_TIMESTAMP).toBe(2);
      expect(stubRun.excludedCount).toBe(2);
      expect(stubRun.suitability.observationCount).toBe(0);
    });

    it('détecte comme doublons deux représentations différentes du même instant UTC et conserve deux instants séparés de 1 ms', async () => {
      repo.saveObservationsBatch([
        // Doublon exact par instant normalisé (sans fraction vs .000Z)
        makeValidObs('obs-dup-nofrac', '2026-01-15T12:00:00Z'),
        makeValidObs('obs-dup-3frac', '2026-01-15T12:00:00.000Z'),
        // Doublons par fractions équivalentes (.5Z === .50Z === .500Z)
        makeValidObs('obs-frac-1', '2026-01-15T13:00:00.5Z'),
        makeValidObs('obs-frac-2', '2026-01-15T13:00:00.50Z'),
        makeValidObs('obs-frac-3', '2026-01-15T13:00:00.500Z'),
        // Instants distincts séparés de 1 ms -> aucun faux doublon
        makeValidObs('obs-1ms-a', '2026-01-15T14:00:00.000Z'),
        makeValidObs('obs-1ms-b', '2026-01-15T14:00:00.001Z'),
      ]);

      const run = await engine.validateStation({ stationId: 'casablanca-port' });

      expect(run.status).toBe('NOT_VERIFIED');
      expect(run.isCalibrationEnabled).toBe(false);
      expect(run.suitability.observationCount).toBe(4);
      expect(run.exclusionReasons.DUPLICATE_TIMESTAMP).toBe(3);
      expect(run.exclusionReasons.INVALID_TIMESTAMP).toBe(0);
      expect(run.excludedCount).toBe(3);
    });

    it('préserve l’ordre de classification et les compteurs (INVALID_UNIT, INVALID_PROVENANCE, retrievedAt invalide)', async () => {
      const obsBadUnit = makeValidObs('obs-bad-unit', '2026-01-15T10:00:00Z', {
        rawUnit: 'knots' as any,
      });
      const obsSimulated = makeValidObs('obs-sim-pred', '2026-01-15T11:00:00Z', {
        qualityTier: 'simulated',
        dataStatus: 'prediction',
      });
      const obsBadRetrievedAt = makeValidObs('obs-bad-retrieved', '2026-01-15T12:00:00Z');
      obsBadRetrievedAt.provenance.retrievedAt = '2026-02-31T12:00:00Z';

      // Défaut combiné : timestamp invalide + unité invalide -> reste classé au premier point de contrôle (INVALID_TIMESTAMP)
      const obsBadTsAndUnit = makeValidObs('obs-bad-ts-unit', '2026-02-29T12:00:00Z', {
        rawUnit: 'knots' as any,
      });

      const obsValid = makeValidObs('obs-ok', '2026-01-15T13:00:00Z');

      repo.saveObservationsBatch([
        obsBadUnit,
        obsSimulated,
        obsBadRetrievedAt,
        obsBadTsAndUnit,
        obsValid,
      ]);

      const run = await engine.validateStation({ stationId: 'casablanca-port' });

      expect(run.suitability.observationCount).toBe(1);
      expect(run.exclusionReasons.INVALID_UNIT).toBe(1);
      expect(run.exclusionReasons.INVALID_PROVENANCE).toBe(2);
      expect(run.exclusionReasons.INVALID_TIMESTAMP).toBe(1);
      expect(run.excludedCount).toBe(4);
      expect(run.status).toBe('NOT_VERIFIED');
      expect(run.isCalibrationEnabled).toBe(false);
    });
  });

  describe('3. F003 — Validation stricte des bornes avant tout accès repository / SQLite et sans persistance', () => {
    it('rejette startDateUtc/endDateUtc invalides ou inversées AVANT tout appel repository et sans persister', async () => {
      const getStationSpy = vi.spyOn(repo, 'getStation');
      const getObsSpy = vi.spyOn(repo, 'getObservations');
      const saveRunSpy = vi.spyOn(repo, 'saveValidationRun');

      const invalidBoundOptions = [
        // Début invalide
        { startDateUtc: '2026-02-31T12:00:00.000Z', endDateUtc: '2026-03-05T00:00:00Z' },
        { startDateUtc: '2026-02-29T12:00:00.000Z' },
        { startDateUtc: '2025-02-29T12:00:00.000Z' },
        { startDateUtc: '2026-13-01T00:00:00Z' },
        { startDateUtc: '2026-04-31T00:00:00Z' },
        { startDateUtc: '2026-01-15T24:00:00Z' },
        { startDateUtc: '2026-01-15T12:60:00Z' },
        { startDateUtc: '2026-01-15T12:00:60Z' },
        { startDateUtc: '2026-01-15T12:00:00' },
        { startDateUtc: '' },
        { startDateUtc: 'not-a-date' },
        { startDateUtc: 12345 as unknown as string },
        // Fin invalide
        { startDateUtc: '2026-01-15T00:00:00Z', endDateUtc: '2026-02-31T12:00:00.000Z' },
        { endDateUtc: '2026-02-29T12:00:00.000Z' },
        { endDateUtc: '2026-04-31T00:00:00Z' },
        { endDateUtc: '2026-01-15T24:00:00Z' },
        { endDateUtc: '' },
        { endDateUtc: null as unknown as string },
        // Début > Fin
        { startDateUtc: '2026-01-15T12:00:01Z', endDateUtc: '2026-01-15T12:00:00Z' },
        { startDateUtc: '2026-01-15T12:00:00.001Z', endDateUtc: '2026-01-15T12:00:00Z' },
      ];

      for (const opts of invalidBoundOptions) {
        await expect(
          engine.validateStation({
            stationId: 'casablanca-port',
            ...opts,
          })
        ).rejects.toThrow('Invalid prediction period bounds');
      }

      expect(getStationSpy).not.toHaveBeenCalled();
      expect(getObsSpy).not.toHaveBeenCalled();
      expect(saveRunSpy).not.toHaveBeenCalled();

      const persistedCount = (
        db.prepare('SELECT COUNT(*) as count FROM tide_validation_runs').get() as { count: number }
      ).count;
      expect(persistedCount).toBe(0);
    });

    it('garantit l’absence totale d’accès à un repository mocké (even before station lookup) pour bornes invalides', async () => {
      const mockRepo = {
        getStation: vi.fn(() => {
          throw new Error('getStation must not be called');
        }),
        getObservations: vi.fn(() => {
          throw new Error('getObservations must not be called');
        }),
        saveValidationRun: vi.fn(() => {
          throw new Error('saveValidationRun must not be called');
        }),
      } as unknown as HydrographicRepository;

      const isolatedEngine = new EmpiricalValidationEngine(mockRepo, makeDeterministicMockProvider());

      await expect(
        isolatedEngine.validateStation({
          stationId: 'casablanca-port',
          startDateUtc: '2026-02-31T12:00:00.000Z',
        })
      ).rejects.toThrow('Invalid prediction period bounds');

      await expect(
        isolatedEngine.validateStation({
          stationId: 'casablanca-port',
          startDateUtc: '2026-03-02T00:00:00Z',
          endDateUtc: '2026-03-01T00:00:00Z',
        })
      ).rejects.toThrow('Invalid prediction period bounds');

      expect(mockRepo.getStation).not.toHaveBeenCalled();
      expect(mockRepo.getObservations).not.toHaveBeenCalled();
      expect(mockRepo.saveValidationRun).not.toHaveBeenCalled();
    });

    it('accepte startDateUtc === endDateUtc, borne début seule, borne fin seule et deux bornes absentes', async () => {
      repo.saveObservationsBatch([
        makeValidObs('obs-win-1', '2026-01-15T10:00:00Z'),
        makeValidObs('obs-win-2', '2026-01-15T12:00:00Z'),
        makeValidObs('obs-win-3', '2026-01-15T14:00:00Z'),
      ]);

      // 1. Début égal à fin (avec représentations équivalentes)
      const equalRun = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-01-15T12:00:00Z',
        endDateUtc: '2026-01-15T12:00:00.000Z',
      });
      expect(equalRun.status).toBe('NOT_VERIFIED');
      expect(equalRun.isCalibrationEnabled).toBe(false);
      expect(equalRun.suitability.expectedHourlySlots).toBe(0);

      // 2. Seulement début fourni (avec observations)
      const startOnlyRun = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-01-15T11:00:00Z',
      });
      expect(startOnlyRun.periodStartUtc).toBe('2026-01-15T11:00:00Z');
      expect(startOnlyRun.periodEndUtc).toBe('2026-01-15T14:00:00Z');
      expect(startOnlyRun.suitability.observationCount).toBe(2);

      // 3. Seulement fin fournie (avec observations)
      const endOnlyRun = await engine.validateStation({
        stationId: 'casablanca-port',
        endDateUtc: '2026-01-15T12:00:00Z',
      });
      expect(endOnlyRun.periodStartUtc).toBe('2026-01-15T10:00:00Z');
      expect(endOnlyRun.periodEndUtc).toBe('2026-01-15T12:00:00Z');
      expect(endOnlyRun.suitability.observationCount).toBe(2);

      // 4. Deux bornes absentes (avec observations)
      const bothAbsentRun = await engine.validateStation({
        stationId: 'casablanca-port',
      });
      expect(bothAbsentRun.periodStartUtc).toBe('2026-01-15T10:00:00Z');
      expect(bothAbsentRun.periodEndUtc).toBe('2026-01-15T14:00:00Z');
      expect(bothAbsentRun.suitability.observationCount).toBe(3);

      // 5. Fenêtres partielles sur station sans observations -> jamais de bornes inversées
      const emptyEndOnly = await engine.validateStation({
        stationId: 'casablanca-port',
        endDateUtc: '2025-01-01T00:00:00Z',
      });
      expect(emptyEndOnly.suitability.observationCount).toBe(0);
      expect(new Date(emptyEndOnly.periodStartUtc).getTime()).toBeLessThanOrEqual(
        new Date(emptyEndOnly.periodEndUtc).getTime()
      );

      const emptyFutureStartOnly = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2035-01-01T00:00:00Z',
      });
      expect(emptyFutureStartOnly.suitability.observationCount).toBe(0);
      expect(new Date(emptyFutureStartOnly.periodStartUtc).getTime()).toBeLessThanOrEqual(
        new Date(emptyFutureStartOnly.periodEndUtc).getTime()
      );
    });
  });
});
