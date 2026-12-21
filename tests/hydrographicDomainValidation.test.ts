import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import { closeDatabase, setDatabaseForTesting } from '../src/data/database';
import {
  HydrographicRepository,
  PersistedDataCorruptionError,
} from '../src/data/hydrographicRepository';
import {
  HydrographicObservation,
  HydrographicValidationError,
  normalizeTimestampToUtc,
  normalizeWaterLevelToMeters,
  validateWaterLevelBounds,
} from '../src/domain/hydrographicModels';
import {
  DatumVerificationBenchmarkProof,
  isValidBenchmarkProof,
  TideValidationRun,
} from '../src/domain/tideValidationModels';
import { EmpiricalValidationEngine } from '../src/services/hydrographic/empiricalValidationService';
import { MoroccanHarmonicTideProvider } from '../src/services/marine/tides/harmonicTideProvider';

function makeMockProvider(): MoroccanHarmonicTideProvider {
  return {
    providerId: 'mock-domain-val-provider',
    isAvailable: async () => true,
    getTidePrediction: async ({ targetDate }: { targetDate: Date }) => ({
      location: { latitude: 33.6, longitude: -7.6 },
      date: targetDate.toISOString().split('T')[0],
      currentTide: { type: 'Rising' as const, heightMeters: 2.1 },
      tideEvents: [],
      solunar: {
        moonPhase: 'New Moon',
        moonIlluminationPercentage: 0,
        rating: 70,
        majorPeriods: [],
        minorPeriods: [],
      },
      provenance: {
        provider: 'mock-domain-val-provider',
        retrievedAt: targetDate.toISOString(),
        quality: 'astronomical_forecast' as const,
        status: 'forecast' as const,
        coordinates: { latitude: 33.6, longitude: -7.6 },
        units: { waterLevel: 'm', tideHeight: 'm' },
        isSimulatedFallback: false,
      },
      disclaimer: 'Mock provider for domain validation test',
    }),
  } as unknown as MoroccanHarmonicTideProvider;
}

function makeValidBenchmarkProof(): DatumVerificationBenchmarkProof {
  return {
    benchmarkCertificateId: 'BM-CERT-ANP-2026-0100',
    surveyReference: 'SURV-CASA-2026',
    verificationAuthority: 'ANP',
    verificationDateUtc: '2026-05-15T00:00:00Z',
    verificationDocumentReference: 'DOC-ANP-ZH-0100',
  };
}

function makeValidValidationRun(
  id: string,
  benchmarkProof?: DatumVerificationBenchmarkProof
): TideValidationRun {
  return {
    id,
    stationId: 'casablanca-port',
    stationName: 'Casablanca Port',
    periodStartUtc: '2026-10-01T00:00:00Z',
    periodEndUtc: '2026-10-31T00:00:00Z',
    executedAtUtc: '2026-11-01T00:00:00Z',
    status: 'NOT_VERIFIED',
    suitability: {
      classification: 'UNSUITABLE',
      observationCount: 0,
      timeSpanDays: 0,
      expectedHourlySlots: 0,
      coveredHourlySlots: 0,
      missingHourlySlots: 0,
      dataCompletenessPercentage: 0,
      coverageCheck: false,
      datumCheck: true,
      datumVerificationStatus: benchmarkProof ? 'INDEPENDENTLY_VERIFIED' : 'CONFIGURED',
      benchmarkProof,
      provenanceCheck: true,
      reasons: ['Test run'],
    },
    statistics: null,
    peakMetrics: null,
    excludedCount: 0,
    exclusionReasons: {
      DATUM_MISMATCH: 0,
      DATUM_NOT_VERIFIED: 0,
      INVALID_PROVENANCE: 0,
      INVALID_UNIT: 0,
      INVALID_COORDINATES: 0,
      INVALID_TIMESTAMP: 0,
      DUPLICATE_TIMESTAMP: 0,
      OUT_OF_BOUNDS: 0,
      INSUFFICIENT_COVERAGE: 0,
    },
    isCalibrationEnabled: false,
    metadata: {
      engineVersion: '2.4.5',
      predictionProviderId: 'mock',
      verticalDatum: 'ZH',
      datumVerificationStatus: benchmarkProof ? 'INDEPENDENTLY_VERIFIED' : 'CONFIGURED',
      benchmarkProof,
      predictionResolutionMinutes: 10,
      notes: 'Test run',
    },
  };
}

describe('SF-P2.13-T13-T3-3 — F005 Validation numérique stricte & BenchmarkProof unifié', () => {
  let db: DatabaseType;
  let repo: HydrographicRepository;
  let engine: EmpiricalValidationEngine;
  let originalFetch: typeof globalThis.fetch;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    originalFetch = globalThis.fetch;
    fetchSpy = vi.fn(() => {
      throw new Error('Unexpected real network call in domain validation test');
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
    engine = new EmpiricalValidationEngine(repo, makeMockProvider());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe('1. Contrôles Number.isFinite() sur les validateurs du domaine hydrographique', () => {
    it('normalizeWaterLevelToMeters() rejette NaN, Infinity, -Infinity, overflow et unités invalides', () => {
      for (const bad of [NaN, Infinity, -Infinity, 1e307, '2.5' as unknown as number, null as unknown as number]) {
        expect(() => normalizeWaterLevelToMeters(bad, 'm')).toThrow(HydrographicValidationError);
      }

      expect(() => normalizeWaterLevelToMeters(2.0, '' as string)).toThrow(HydrographicValidationError);
      expect(() => normalizeWaterLevelToMeters(2.0, null as unknown as string)).toThrow(
        HydrographicValidationError
      );

      // Conversions valides préservées
      expect(normalizeWaterLevelToMeters(250, 'cm')).toBe(2.5);
      expect(normalizeWaterLevelToMeters(2500, 'mm')).toBe(2.5);
      expect(normalizeWaterLevelToMeters(10, 'ft')).toBe(3.048);
    });

    it('validateWaterLevelBounds() rejette NaN, Infinity, -Infinity et bornes min/max invalides', () => {
      for (const bad of [NaN, Infinity, -Infinity, '3.0' as unknown as number, undefined as unknown as number]) {
        expect(() => validateWaterLevelBounds(bad)).toThrow(HydrographicValidationError);
        expect(() => validateWaterLevelBounds(bad)).toThrow(/valid number/);
      }

      // Bornes invalides rejetées explicitement
      expect(() => validateWaterLevelBounds(2.0, NaN, 12.0)).toThrow(HydrographicValidationError);
      expect(() => validateWaterLevelBounds(2.0, -2.0, Infinity)).toThrow(HydrographicValidationError);
      expect(() => validateWaterLevelBounds(2.0, 5.0, 2.0)).toThrow(HydrographicValidationError);

      // Frontières exactes et dépassements physiques
      expect(() => validateWaterLevelBounds(-2.0)).not.toThrow();
      expect(() => validateWaterLevelBounds(12.0)).not.toThrow();
      expect(() => validateWaterLevelBounds(-2.01)).toThrow(/outside physical threshold/);
      expect(() => validateWaterLevelBounds(12.01)).toThrow(/outside physical threshold/);
    });

    it('normalizeTimestampToUtc() rejette NaN, Infinity, -Infinity et Date invalide', () => {
      expect(() => normalizeTimestampToUtc(NaN)).toThrow(HydrographicValidationError);
      expect(() => normalizeTimestampToUtc(Infinity)).toThrow(HydrographicValidationError);
      expect(() => normalizeTimestampToUtc(-Infinity)).toThrow(HydrographicValidationError);
      expect(() => normalizeTimestampToUtc(new Date(NaN))).toThrow(HydrographicValidationError);
    });

    it('validateStation() classe waterLevel = +Infinity / -Infinity en INVALID_UNIT (jamais OUT_OF_BOUNDS)', async () => {
      const observations: HydrographicObservation[] = [
        {
          id: 'obs-inf-pos',
          stationId: 'casablanca-port',
          timestampUtc: '2026-01-15T10:00:00Z',
          waterLevelMeters: Infinity,
          verticalDatum: 'ZH',
          rawValue: 2.1,
          rawUnit: 'm',
          qualityTier: 'observed',
          dataStatus: 'observation',
          provenance: {
            provider: 'ANP',
            retrievedAt: '2026-01-15T10:05:00Z',
            quality: 'observed',
            status: 'observation',
            coordinates: { latitude: 33.6, longitude: -7.6 },
            units: { waterLevel: 'm', rawUnit: 'm' },
            isSimulatedFallback: false,
          },
        },
        {
          id: 'obs-inf-neg',
          stationId: 'casablanca-port',
          timestampUtc: '2026-01-15T11:00:00Z',
          waterLevelMeters: -Infinity,
          verticalDatum: 'ZH',
          rawValue: -Infinity,
          rawUnit: 'm',
          qualityTier: 'observed',
          dataStatus: 'observation',
          provenance: {
            provider: 'ANP',
            retrievedAt: '2026-01-15T11:05:00Z',
            quality: 'observed',
            status: 'observation',
            coordinates: { latitude: 33.6, longitude: -7.6 },
            units: { waterLevel: 'm', rawUnit: 'm' },
            isSimulatedFallback: false,
          },
        },
        {
          id: 'obs-oob-finite',
          stationId: 'casablanca-port',
          timestampUtc: '2026-01-15T12:00:00Z',
          waterLevelMeters: 15.0,
          verticalDatum: 'ZH',
          rawValue: 15.0,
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
        },
      ];

      repo.saveObservationsBatch(observations);

      const run = await engine.validateStation({ stationId: 'casablanca-port' });
      expect(run.exclusionReasons.INVALID_UNIT).toBe(2);
      expect(run.exclusionReasons.OUT_OF_BOUNDS).toBe(1);
      expect(run.excludedCount).toBe(3);
      expect(run.suitability.observationCount).toBe(0);
      expect(run.status).toBe('NOT_VERIFIED');
      expect(run.isCalibrationEnabled).toBe(false);
    });
  });

  describe('2. Fonction partagée isValidBenchmarkProof() et cohérence moteur / repository', () => {
    it('valide les preuves conformes et rejette dates impossibles, champs vides, non-objets et nombres non finis', () => {
      const valid = makeValidBenchmarkProof();
      expect(isValidBenchmarkProof(valid)).toBe(true);

      const arrayWithProps: unknown[] = [];
      (arrayWithProps as unknown as Record<string, unknown>).benchmarkCertificateId = valid.benchmarkCertificateId;
      (arrayWithProps as unknown as Record<string, unknown>).surveyReference = valid.surveyReference;
      (arrayWithProps as unknown as Record<string, unknown>).verificationAuthority = valid.verificationAuthority;
      (arrayWithProps as unknown as Record<string, unknown>).verificationDateUtc = valid.verificationDateUtc;
      (arrayWithProps as unknown as Record<string, unknown>).verificationDocumentReference =
        valid.verificationDocumentReference;

      const invalidCases: unknown[] = [
        null,
        undefined,
        'proof',
        arrayWithProps,
        { ...valid, benchmarkCertificateId: '   ' },
        { ...valid, surveyReference: '' },
        { ...valid, verificationAuthority: null },
        { ...valid, verificationDocumentReference: 123 },
        { ...valid, verificationDateUtc: '2026-02-31T00:00:00Z' },
        { ...valid, verificationDateUtc: '2026-02-29T00:00:00Z' },
        { ...valid, verificationDateUtc: '2026-05-15' },
        { ...valid, verificationDateUtc: '2026-05-15T00:00:00+01:00' },
        { ...valid, verificationDateUtc: '' },
        { ...valid, benchmarkElevationMeters: NaN },
        { ...valid, benchmarkElevationMeters: Infinity },
        { ...valid, benchmarkElevationMeters: -Infinity },
        { ...valid, nested: { offset: NaN } },
      ];

      for (const bad of invalidCases) {
        expect(isValidBenchmarkProof(bad)).toBe(false);
      }
    });

    it('refuse la promotion INDEPENDENTLY_VERIFIED dans le moteur et rejette en repository toute preuve persistée corrompue', async () => {
      const station = repo.getStation('casablanca-port')!;
      station.metadata = {
        ...station.metadata,
        datumBenchmarkProof: {
          ...makeValidBenchmarkProof(),
          verificationDateUtc: '2026-02-31T00:00:00Z',
        },
      };
      repo.saveStation(station);

      const engineRun = await engine.validateStation({ stationId: 'casablanca-port' });
      expect(engineRun.suitability.datumVerificationStatus).toBe('CONFIGURED');
      expect(engineRun.suitability.benchmarkProof).toBeUndefined();
      expect(engineRun.status).toBe('NOT_VERIFIED');
      expect(engineRun.isCalibrationEnabled).toBe(false);

      // En base, une preuve persistée avec une date calendaire impossible doit être rejetée par le repository
      // (auparavant HydrographicRepository ne vérifiait pas le format ISO UTC calendaire)
      const validRun = makeValidValidationRun('val-proof-valid', makeValidBenchmarkProof());
      repo.saveValidationRun(validRun);
      expect(repo.getValidationRun(validRun.id)?.suitability.benchmarkProof).toEqual(
        makeValidBenchmarkProof()
      );

      const badDateRun = makeValidValidationRun('val-proof-bad-date', {
        ...makeValidBenchmarkProof(),
        verificationDateUtc: '2026-02-31T00:00:00Z',
      });
      repo.saveValidationRun(badDateRun);

      expect(() => repo.getValidationRun(badDateRun.id)).toThrow(PersistedDataCorruptionError);
      expect(() => repo.getValidationRuns('casablanca-port')).toThrow(PersistedDataCorruptionError);
    });
  });
});
