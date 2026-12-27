import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database, { Database as DatabaseType } from 'better-sqlite3';
import { closeDatabase, setDatabaseForTesting } from '../src/data/database';
import { HydrographicRepository } from '../src/data/hydrographicRepository';
import { HydrographicObservation } from '../src/domain/hydrographicModels';
import {
  DataSuitabilityResult,
  DatumVerificationBenchmarkProof,
  ValidationObservationPair,
} from '../src/domain/tideValidationModels';
import {
  EmpiricalValidationEngine,
  ExcessiveHourlySlotsError,
  HOUR_MS,
  MAX_HOURLY_SLOTS,
  MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
} from '../src/services/hydrographic/empiricalValidationService';
import { MoroccanHarmonicTideProvider } from '../src/services/marine/tides/harmonicTideProvider';

function makeDeterministicMockProvider(): MoroccanHarmonicTideProvider {
  return {
    providerId: 'mock-deterministic-harmonic',
    isAvailable: async () => true,
    getTidePrediction: async ({ targetDate }: { targetDate: Date }) => {
      const hours = targetDate.getTime() / 3600000;
      const height = 2.0 + Math.sin((hours * 2 * Math.PI) / 12.42);
      return {
        location: { latitude: 33.6, longitude: -7.6 },
        date: targetDate.toISOString().split('T')[0],
        currentTide: {
          type: 'Rising' as const,
          heightMeters: Math.round(height * 1000) / 1000,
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
          provider: 'mock-deterministic-harmonic',
          retrievedAt: targetDate.toISOString(),
          quality: 'astronomical_forecast' as const,
          status: 'forecast' as const,
          coordinates: { latitude: 33.6, longitude: -7.6 },
          units: { waterLevel: 'm', tideHeight: 'm' },
          isSimulatedFallback: false,
        },
        disclaimer: 'Deterministic test mock',
      };
    },
  } as unknown as MoroccanHarmonicTideProvider;
}

function makeObs(id: string, timestampUtc: string, waterLevelMeters = 2.1): HydrographicObservation {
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
      retrievedAt: timestampUtc,
      quality: 'observed',
      status: 'observation',
      coordinates: { latitude: 33.6, longitude: -7.6 },
      units: { waterLevel: 'm', rawUnit: 'm' },
      isSimulatedFallback: false,
    },
  };
}

/**
 * Reference implementation of the original slotMap-based evaluateSuitability() algorithm
 * used strictly as an oracle on small/medium fixtures to prove 100% behavioral equivalence.
 */
function referenceOriginalSlotCoverage(params: {
  validPairs: ValidationObservationPair[];
  periodStartUtc: string;
  periodEndUtc: string;
  slotToleranceMinutes: number;
}): {
  expectedHourlySlots: number;
  coveredHourlySlots: number;
  missingHourlySlots: number;
  dataCompletenessPercentage: number;
} {
  const startMs = new Date(params.periodStartUtc).getTime();
  const endMs = new Date(params.periodEndUtc).getTime();

  if (params.validPairs.length === 0 || endMs <= startMs) {
    return {
      expectedHourlySlots: 0,
      coveredHourlySlots: 0,
      missingHourlySlots: 0,
      dataCompletenessPercentage: 0,
    };
  }

  const startDate = new Date(startMs);
  const startSlotMs = Date.UTC(
    startDate.getUTCFullYear(),
    startDate.getUTCMonth(),
    startDate.getUTCDate(),
    startDate.getUTCHours(),
    0,
    0,
    0
  );

  const toleranceMs = params.slotToleranceMinutes * 60 * 1000;
  const slotMap = new Map<number, boolean>();

  for (let slotTime = startSlotMs; slotTime <= endMs; slotTime += 3600 * 1000) {
    slotMap.set(slotTime, false);
  }
  const expectedHourlySlots = slotMap.size;

  for (const pair of params.validPairs) {
    const obsTime = new Date(pair.timestampUtc).getTime();
    for (const [slotTime, isCovered] of slotMap.entries()) {
      if (!isCovered && Math.abs(obsTime - slotTime) <= toleranceMs) {
        slotMap.set(slotTime, true);
        break;
      }
    }
  }

  let coveredHourlySlots = 0;
  let missingHourlySlots = 0;
  for (const isCovered of slotMap.values()) {
    if (isCovered) {
      coveredHourlySlots++;
    } else {
      missingHourlySlots++;
    }
  }

  const dataCompletenessPercentage =
    expectedHourlySlots > 0
      ? Math.round((coveredHourlySlots / expectedHourlySlots) * 1000) / 10
      : 0;

  return {
    expectedHourlySlots,
    coveredHourlySlots,
    missingHourlySlots,
    dataCompletenessPercentage,
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

describe('SF-P2.13-T13-T3-1 — Caractérisation, optimisation bornée et équivalence de evaluateSuitability()', () => {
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
    closeDatabase();
  });

  describe('1. Caractérisation du comportement de référence', () => {
    it('1. une observation pouvant correspondre à plusieurs créneaux choisit le premier créneau non couvert chronologiquement (et non le plus proche)', async () => {
      repo.saveObservationsBatch([
        makeObs('obs-multi-slot-1', '2026-11-08T10:40:00.000Z', 2.1),
        makeObs('obs-multi-slot-2', '2026-11-08T11:00:00.000Z', 2.3),
      ]);

      const run = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-11-08T10:00:00.000Z',
        endDateUtc: '2026-11-08T12:00:00.000Z',
        hourlySlotToleranceMinutes: 45,
      });

      expect(run.suitability.expectedHourlySlots).toBe(3);
      expect(run.suitability.coveredHourlySlots).toBe(2);
      expect(run.suitability.missingHourlySlots).toBe(1);
      expect(run.suitability.dataCompletenessPercentage).toBe(66.7);
      expect(run.exclusionReasons.INSUFFICIENT_COVERAGE).toBe(1);
    });

    it('2. plusieurs observations pouvant correspondre au même créneau: une seule couverture par créneau et report vers le suivant si dans la tolérance', async () => {
      repo.saveObservationsBatch([
        makeObs('obs-same-slot-1', '2026-11-08T10:05:00.000Z', 2.0),
        makeObs('obs-same-slot-2', '2026-11-08T10:15:00.000Z', 2.1),
        makeObs('obs-same-slot-3', '2026-11-08T10:25:00.000Z', 2.2),
      ]);

      const runClustered = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-11-08T10:00:00.000Z',
        endDateUtc: '2026-11-08T12:00:00.000Z',
        hourlySlotToleranceMinutes: 30,
      });

      expect(runClustered.suitability.expectedHourlySlots).toBe(3);
      expect(runClustered.suitability.coveredHourlySlots).toBe(1);
      expect(runClustered.suitability.missingHourlySlots).toBe(2);
      expect(runClustered.suitability.dataCompletenessPercentage).toBe(33.3);

      repo.saveObservationsBatch([makeObs('obs-same-slot-4', '2026-11-08T10:30:00.000Z', 2.4)]);

      const runWithSpill = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-11-08T10:00:00.000Z',
        endDateUtc: '2026-11-08T12:00:00.000Z',
        hourlySlotToleranceMinutes: 30,
      });

      expect(runWithSpill.suitability.coveredHourlySlots).toBe(2);
      expect(runWithSpill.suitability.missingHourlySlots).toBe(1);
    });

    it('3. distances identiques (équidistance exacte à 30 min): priorité au créneau antérieur', async () => {
      repo.saveObservationsBatch([
        makeObs('obs-equidist-1', '2026-11-08T10:30:00.000Z', 2.1),
        makeObs('obs-equidist-2', '2026-11-08T10:45:00.000Z', 2.3),
      ]);

      const run = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-11-08T10:00:00.000Z',
        endDateUtc: '2026-11-08T11:00:00.000Z',
        hourlySlotToleranceMinutes: 30,
      });

      expect(run.suitability.expectedHourlySlots).toBe(2);
      expect(run.suitability.coveredHourlySlots).toBe(2);
      expect(run.suitability.missingHourlySlots).toBe(0);
      expect(run.suitability.dataCompletenessPercentage).toBe(100);
    });

    it('4. observation exactement à la limite de tolérance (<= toleranceMs) est acceptée', async () => {
      repo.saveObservationsBatch([makeObs('obs-exact-tol', '2026-11-08T10:30:00.000Z', 2.2)]);

      const run = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-11-08T10:00:00.000Z',
        endDateUtc: '2026-11-08T10:30:00.000Z',
        hourlySlotToleranceMinutes: 30,
      });

      expect(run.suitability.expectedHourlySlots).toBe(1);
      expect(run.suitability.coveredHourlySlots).toBe(1);
      expect(run.suitability.missingHourlySlots).toBe(0);
      expect(run.suitability.dataCompletenessPercentage).toBe(100);
    });

    it('5. observation juste au-delà de la tolérance (toleranceMs + 1ms) ne couvre pas le créneau', async () => {
      repo.saveObservationsBatch([makeObs('obs-over-tol', '2026-11-08T10:30:00.001Z', 2.2)]);

      const run = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-11-08T10:00:00.000Z',
        endDateUtc: '2026-11-08T10:30:00.001Z',
        hourlySlotToleranceMinutes: 30,
      });

      expect(run.suitability.observationCount).toBe(1);
      expect(run.suitability.expectedHourlySlots).toBe(1);
      expect(run.suitability.coveredHourlySlots).toBe(0);
      expect(run.suitability.missingHourlySlots).toBe(1);
      expect(run.suitability.dataCompletenessPercentage).toBe(0);
      expect(run.exclusionReasons.INSUFFICIENT_COVERAGE).toBe(1);
    });

    it('6. créneaux sans observation et compteurs de couverture / motifs', async () => {
      repo.saveObservationsBatch([
        makeObs('obs-gap-1', '2026-11-08T10:00:00.000Z', 1.8),
        makeObs('obs-gap-2', '2026-11-08T14:00:00.000Z', 2.7),
      ]);

      const run = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-11-08T10:00:00.000Z',
        endDateUtc: '2026-11-08T14:00:00.000Z',
        hourlySlotToleranceMinutes: 30,
      });

      expect(run.suitability.expectedHourlySlots).toBe(5);
      expect(run.suitability.coveredHourlySlots).toBe(2);
      expect(run.suitability.missingHourlySlots).toBe(3);
      expect(run.suitability.dataCompletenessPercentage).toBe(40);
      expect(run.suitability.coverageCheck).toBe(false);
      expect(run.suitability.classification).toBe('UNSUITABLE');
      expect(run.exclusionReasons.INSUFFICIENT_COVERAGE).toBe(3);
      expect(run.suitability.reasons.some((r) => r.includes('40%, 2/5 slots'))).toBe(true);
    });

    it('7. observations proches des bornes temporelles non alignées (plancher UTC et fin de fenêtre)', async () => {
      repo.saveObservationsBatch([
        makeObs('obs-bound-1', '2026-11-08T10:40:00.000Z', 2.0),
        makeObs('obs-bound-2', '2026-11-08T13:45:00.000Z', 2.4),
      ]);

      const run = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-11-08T10:15:00.000Z',
        endDateUtc: '2026-11-08T13:45:00.000Z',
        hourlySlotToleranceMinutes: 30,
      });

      expect(run.suitability.expectedHourlySlots).toBe(4);
      expect(run.suitability.coveredHourlySlots).toBe(1);
      expect(run.suitability.missingHourlySlots).toBe(3);
      expect(run.suitability.dataCompletenessPercentage).toBe(25);

      repo.saveObservationsBatch([makeObs('obs-single', '2026-11-09T12:00:00.000Z', 2.0)]);
      const singleRun = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-11-09T12:00:00.000Z',
        endDateUtc: '2026-11-09T12:00:00.000Z',
      });
      expect(singleRun.suitability.expectedHourlySlots).toBe(0);
      expect(singleRun.suitability.coveredHourlySlots).toBe(0);
      expect(singleRun.suitability.missingHourlySlots).toBe(0);
      expect(singleRun.suitability.dataCompletenessPercentage).toBe(0);
    });
  });

  describe('2. Équivalence stricte avant/après sur cas limites et tolérances variées', () => {
    it('produit des compteurs strictement identiques à l’oracle slotMap pour plusieurs distributions et tolérances', () => {
      const baseMs = Date.UTC(2026, 9, 1, 10, 17, 0, 0);
      const scenarios: Array<{
        name: string;
        periodStartUtc: string;
        periodEndUtc: string;
        tolerance: number;
        offsetsMs: number[];
      }> = [
        {
          name: 'chevauchements + tolérance large 90m',
          periodStartUtc: new Date(baseMs).toISOString(),
          periodEndUtc: new Date(baseMs + 24 * HOUR_MS).toISOString(),
          tolerance: 90,
          offsetsMs: [
            -20 * 60000,
            15 * 60000,
            90 * 60000,
            95 * 60000,
            180 * 60000,
            181 * 60000,
            500 * 60000,
            1440 * 60000,
          ],
        },
        {
          name: 'équidistances répétées + tolérance 30m',
          periodStartUtc: '2026-10-01T00:00:00.000Z',
          periodEndUtc: '2026-10-01T12:00:00.000Z',
          tolerance: 30,
          offsetsMs: [30 * 60000, 90 * 60000, 90 * 60000 + 1, 150 * 60000, 210 * 60000, 720 * 60000],
        },
        {
          name: 'tolérance 60m avec trous et rafales',
          periodStartUtc: '2026-10-01T00:45:00.000Z',
          periodEndUtc: '2026-10-02T06:15:00.000Z',
          tolerance: 60,
          offsetsMs: [0, 5 * 60000, 10 * 60000, 120 * 60000, 600 * 60000, 1800 * 60000],
        },
        {
          name: 'série non triée en appel direct défensif',
          periodStartUtc: '2026-10-01T00:00:00.000Z',
          periodEndUtc: '2026-10-01T08:00:00.000Z',
          tolerance: 45,
          offsetsMs: [300 * 60000, 40 * 60000, 180 * 60000, 40 * 60000 + 1000, 60 * 60000],
        },
        {
          name: 'tolérance maximale 1440m + rafales sur créneaux déjà couverts (triée)',
          periodStartUtc: '2026-10-01T00:00:00.000Z',
          periodEndUtc: '2026-10-04T00:00:00.000Z',
          tolerance: MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
          offsetsMs: [
            -2000 * 60000,
            -1441 * 60000,
            0,
            1 * 60000,
            2 * 60000,
            3 * 60000,
            60 * 60000,
            120 * 60000,
            1440 * 60000,
            2880 * 60000,
            6000 * 60000,
          ],
        },
        {
          name: 'observations avant et après la fenêtre avec tolérance 1440m aux bornes exactes',
          periodStartUtc: '2026-10-01T00:00:00.000Z',
          periodEndUtc: '2026-10-02T00:00:00.000Z',
          tolerance: MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
          offsetsMs: [
            -1440 * 60000 - 1,
            -1440 * 60000,
            12 * HOUR_MS,
            24 * HOUR_MS + 1440 * 60000,
            24 * HOUR_MS + 1440 * 60000 + 1,
          ],
        },
        {
          name: 'repli défensif non trié avec tolérance 1440m et rafales sur zones couvertes',
          periodStartUtc: '2026-10-01T00:00:00.000Z',
          periodEndUtc: '2026-10-05T00:00:00.000Z',
          tolerance: MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
          offsetsMs: [
            48 * HOUR_MS,
            -1441 * 60000,
            12 * HOUR_MS,
            12 * HOUR_MS + 1000,
            12 * HOUR_MS + 2000,
            24 * HOUR_MS,
            0,
            96 * HOUR_MS + 1440 * 60000,
            96 * HOUR_MS + 1440 * 60000 + 1,
            36 * HOUR_MS,
          ],
        },
      ];

      const evaluateDirect = (engine as unknown as {
        evaluateSuitability: (params: {
          stationVerticalDatum: string;
          datumVerificationStatus: 'CONFIGURED' | 'SOURCE_DECLARED' | 'INDEPENDENTLY_VERIFIED';
          validPairs: ValidationObservationPair[];
          timeSpanDays: number;
          hasSimulatedOrInvalidData: boolean;
          periodStartUtc: string;
          periodEndUtc: string;
          slotToleranceMinutes: number;
        }) => DataSuitabilityResult;
      }).evaluateSuitability.bind(engine);

      for (const sc of scenarios) {
        const startAnchor = new Date(sc.periodStartUtc).getTime();
        const validPairs: ValidationObservationPair[] = sc.offsetsMs.map((offset) => ({
          timestampUtc: new Date(startAnchor + offset).toISOString(),
          observedWaterLevelMeters: 2.1,
          predictedWaterLevelMeters: 2.0,
          residualMeters: -0.1,
          verticalDatum: 'ZH',
          qualityTier: 'observed',
        }));

        const expected = referenceOriginalSlotCoverage({
          validPairs,
          periodStartUtc: sc.periodStartUtc,
          periodEndUtc: sc.periodEndUtc,
          slotToleranceMinutes: sc.tolerance,
        });

        const actual = evaluateDirect({
          stationVerticalDatum: 'ZH',
          datumVerificationStatus: 'SOURCE_DECLARED',
          validPairs,
          timeSpanDays: 1,
          hasSimulatedOrInvalidData: false,
          periodStartUtc: sc.periodStartUtc,
          periodEndUtc: sc.periodEndUtc,
          slotToleranceMinutes: sc.tolerance,
        });

        expect(actual.expectedHourlySlots, sc.name).toBe(expected.expectedHourlySlots);
        expect(actual.coveredHourlySlots, sc.name).toBe(expected.coveredHourlySlots);
        expect(actual.missingHourlySlots, sc.name).toBe(expected.missingHourlySlots);
        expect(actual.dataCompletenessPercentage, sc.name).toBe(expected.dataCompletenessPercentage);
      }
    });

    it('équivalence stricte avec l’oracle sur une série dense avec rafales sur créneaux déjà couverts (triée et non triée)', () => {
      const evaluateDirect = (engine as unknown as {
        evaluateSuitability: (params: {
          stationVerticalDatum: string;
          datumVerificationStatus: 'CONFIGURED' | 'SOURCE_DECLARED' | 'INDEPENDENTLY_VERIFIED';
          validPairs: ValidationObservationPair[];
          timeSpanDays: number;
          hasSimulatedOrInvalidData: boolean;
          periodStartUtc: string;
          periodEndUtc: string;
          slotToleranceMinutes: number;
        }) => DataSuitabilityResult;
      }).evaluateSuitability.bind(engine);

      const startMs = Date.UTC(2026, 9, 1, 0, 0, 0, 0);
      const periodStartUtc = new Date(startMs).toISOString();
      const periodEndUtc = new Date(startMs + 120 * HOUR_MS).toISOString();

      // Crée 1500 observations concentrées en rafales sur une sous-plage déjà couverte + quelques observations aux bornes
      const sortedPairs: ValidationObservationPair[] = [];
      for (let i = 0; i < 600; i++) {
        sortedPairs.push({
          timestampUtc: new Date(startMs + 10 * HOUR_MS + i * 10000).toISOString(),
          observedWaterLevelMeters: 2.0,
          predictedWaterLevelMeters: 2.0,
          residualMeters: 0,
          verticalDatum: 'ZH',
          qualityTier: 'observed',
        });
      }
      for (let i = 0; i < 400; i++) {
        sortedPairs.push({
          timestampUtc: new Date(startMs + 40 * HOUR_MS + i * 5000).toISOString(),
          observedWaterLevelMeters: 2.0,
          predictedWaterLevelMeters: 2.0,
          residualMeters: 0,
          verticalDatum: 'ZH',
          qualityTier: 'observed',
        });
      }

      const unsortedPairs = [...sortedPairs].reverse();

      for (const [label, pairs] of [
        ['triée', sortedPairs],
        ['non triée', unsortedPairs],
      ] as const) {
        const expected = referenceOriginalSlotCoverage({
          validPairs: pairs,
          periodStartUtc,
          periodEndUtc,
          slotToleranceMinutes: MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
        });
        const actual = evaluateDirect({
          stationVerticalDatum: 'ZH',
          datumVerificationStatus: 'SOURCE_DECLARED',
          validPairs: pairs,
          timeSpanDays: 5,
          hasSimulatedOrInvalidData: false,
          periodStartUtc,
          periodEndUtc,
          slotToleranceMinutes: MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
        });

        expect(actual.expectedHourlySlots, label).toBe(expected.expectedHourlySlots);
        expect(actual.coveredHourlySlots, label).toBe(expected.coveredHourlySlots);
        expect(actual.missingHourlySlots, label).toBe(expected.missingHourlySlots);
        expect(actual.dataCompletenessPercentage, label).toBe(expected.dataCompletenessPercentage);
      }
    });

    it('préserve les seuils SUITABLE (>=85.0%, >=720 obs, >=29.53j, INDEPENDENTLY_VERIFIED) et invariants', async () => {
      const fullProof: DatumVerificationBenchmarkProof = {
        benchmarkCertificateId: 'BM-CERT-T31-01',
        surveyReference: 'SURV-T31',
        verificationAuthority: 'ANP',
        verificationDateUtc: '2026-05-15T00:00:00.000Z',
        verificationDocumentReference: 'DOC-T31',
      };
      const station = repo.getStation('casablanca-port')!;
      station.metadata = { ...station.metadata, datumBenchmarkProof: fullProof };
      repo.saveStation(station);

      const baseMs = Date.UTC(2026, 9, 1, 0, 0, 0, 0);
      const batch: HydrographicObservation[] = [];
      for (let i = 0; i < 850; i++) {
        batch.push(makeObs(`obs-eq-850-${i}`, new Date(baseMs + i * HOUR_MS).toISOString(), 2.1));
      }
      repo.saveObservationsBatch(batch);

      const run = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: new Date(baseMs).toISOString(),
        endDateUtc: new Date(baseMs + 999 * HOUR_MS).toISOString(),
        predictionResolutionMinutes: 60,
      });

      expect(run.status).toBe('NOT_VERIFIED');
      expect(run.isCalibrationEnabled).toBe(false);
      expect(run.suitability.expectedHourlySlots).toBe(1000);
      expect(run.suitability.coveredHourlySlots).toBe(850);
      expect(run.suitability.missingHourlySlots).toBe(150);
      expect(run.suitability.dataCompletenessPercentage).toBe(85.0);
      expect(run.suitability.classification).toBe('SUITABLE');
    });
  });

  describe('3. Limites de ressources explicites sur le nombre de créneaux horaires', () => {
    it('définit MAX_HOURLY_SLOTS distinct de MAX_PREDICTION_POINTS (50000)', () => {
      expect(MAX_HOURLY_SLOTS).toBe(52560);
      expect(MAX_HOURLY_SLOTS).not.toBe(50000);
    });

    it('rejette proprement une fenêtre de résolution 1440m dépassant MAX_HOURLY_SLOTS avant allocation et sans rien persister', async () => {
      // 49 999 jours à pas 1440m = exactement 50 000 points (passe MAX_PREDICTION_POINTS!) mais 1 199 977 créneaux horaires
      const startMs = Date.UTC(1970, 0, 1, 0, 0, 0, 0);
      const startUtc = new Date(startMs).toISOString();
      const endUtc = new Date(startMs + 49999 * 24 * HOUR_MS).toISOString();
      repo.saveObservationsBatch([makeObs('obs-1440-anchor', '2026-11-08T12:00:00.000Z', 2.2)]);

      await expect(
        engine.validateStation({
          stationId: 'casablanca-port',
          startDateUtc: startUtc,
          endDateUtc: endUtc,
          predictionResolutionMinutes: 1440,
        })
      ).rejects.toThrow(ExcessiveHourlySlotsError);

      // Aucune exécution partielle ou corrompue ne doit être persistée
      expect(repo.getValidationRuns('casablanca-port')).toHaveLength(0);
    });

    it('rejette exactement à MAX_HOURLY_SLOTS + 1 (même sans observations valides) et accepte exactement MAX_HOURLY_SLOTS', async () => {
      const baseMs = Date.UTC(2020, 0, 1, 0, 0, 0, 0);
      const exactAllowedEndUtc = new Date(baseMs + (MAX_HOURLY_SLOTS - 1) * HOUR_MS).toISOString();
      const exceededEndUtc = new Date(baseMs + MAX_HOURLY_SLOTS * HOUR_MS).toISOString();

      repo.saveObservationsBatch([makeObs('obs-boundary-1', new Date(baseMs).toISOString(), 2.0)]);

      const allowedRun = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: new Date(baseMs).toISOString(),
        endDateUtc: exactAllowedEndUtc,
        predictionResolutionMinutes: 1440,
      });

      expect(allowedRun.suitability.expectedHourlySlots).toBe(MAX_HOURLY_SLOTS);
      expect(allowedRun.suitability.coveredHourlySlots).toBe(1);
      expect(allowedRun.suitability.missingHourlySlots).toBe(MAX_HOURLY_SLOTS - 1);

      await expect(
        engine.validateStation({
          stationId: 'casablanca-port',
          startDateUtc: new Date(baseMs).toISOString(),
          endDateUtc: exceededEndUtc,
          predictionResolutionMinutes: 1440,
        })
      ).rejects.toThrow(ExcessiveHourlySlotsError);

      // Même sans aucune observation sur la station, une fenêtre explicite dépassant MAX_HOURLY_SLOTS est rejetée
      const emptyDb = new Database(':memory:');
      setDatabaseForTesting(emptyDb);
      const emptyRepo = new HydrographicRepository(emptyDb);
      const emptyEngine = new EmpiricalValidationEngine(emptyRepo, makeDeterministicMockProvider());

      await expect(
        emptyEngine.validateStation({
          stationId: 'casablanca-port',
          startDateUtc: new Date(baseMs).toISOString(),
          endDateUtc: exceededEndUtc,
          predictionResolutionMinutes: 1440,
        })
      ).rejects.toThrow(ExcessiveHourlySlotsError);
      closeDatabase();
    });

    it('borne explicitement hourlySlotToleranceMinutes à MAX_HOURLY_SLOT_TOLERANCE_MINUTES (1440m) sur validateStation() et evaluateSuitability()', async () => {
      expect(MAX_HOURLY_SLOT_TOLERANCE_MINUTES).toBe(1440);

      repo.saveObservationsBatch([
        makeObs('obs-tol-bound-1', '2026-11-08T00:00:00.000Z', 2.0),
        makeObs('obs-tol-bound-2', '2026-11-09T00:00:00.000Z', 2.2),
      ]);

      // Valeur exactement égale à la borne maximale (1440m) acceptée sur validateStation()
      const maxTolRun = await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: '2026-11-07T00:00:00.000Z',
        endDateUtc: '2026-11-10T00:00:00.000Z',
        hourlySlotToleranceMinutes: MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
      });
      expect(maxTolRun.suitability.expectedHourlySlots).toBe(73);
      expect(maxTolRun.suitability.coveredHourlySlots).toBe(2);

      // Rejets sur validateStation() au-dessus de la borne et valeurs invalides
      for (const badTol of [1440.001, 1441, 1e20, 1e305, 0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(
          engine.validateStation({
            stationId: 'casablanca-port',
            hourlySlotToleranceMinutes: badTol,
          })
        ).rejects.toThrow('Invalid hourlySlotToleranceMinutes');
      }

      // Rejets et acceptation identiques sur appel direct evaluateSuitability()
      const evaluateDirect = (engine as unknown as {
        evaluateSuitability: (params: {
          stationVerticalDatum: string;
          datumVerificationStatus: 'CONFIGURED' | 'SOURCE_DECLARED' | 'INDEPENDENTLY_VERIFIED';
          validPairs: ValidationObservationPair[];
          timeSpanDays: number;
          hasSimulatedOrInvalidData: boolean;
          periodStartUtc: string;
          periodEndUtc: string;
          slotToleranceMinutes: number;
        }) => DataSuitabilityResult;
      }).evaluateSuitability.bind(engine);

      const samplePairs: ValidationObservationPair[] = [
        {
          timestampUtc: '2026-11-08T12:00:00.000Z',
          observedWaterLevelMeters: 2.0,
          predictedWaterLevelMeters: 2.0,
          residualMeters: 0,
          verticalDatum: 'ZH',
          qualityTier: 'observed',
        },
      ];

      const directAllowed = evaluateDirect({
        stationVerticalDatum: 'ZH',
        datumVerificationStatus: 'SOURCE_DECLARED',
        validPairs: samplePairs,
        timeSpanDays: 1,
        hasSimulatedOrInvalidData: false,
        periodStartUtc: '2026-11-08T00:00:00.000Z',
        periodEndUtc: '2026-11-09T00:00:00.000Z',
        slotToleranceMinutes: MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
      });
      expect(directAllowed.expectedHourlySlots).toBe(25);
      expect(directAllowed.coveredHourlySlots).toBe(1);

      for (const badTol of [1440.001, 1441, 1e20, 1e305, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() =>
          evaluateDirect({
            stationVerticalDatum: 'ZH',
            datumVerificationStatus: 'SOURCE_DECLARED',
            validPairs: samplePairs,
            timeSpanDays: 1,
            hasSimulatedOrInvalidData: false,
            periodStartUtc: '2026-11-08T00:00:00.000Z',
            periodEndUtc: '2026-11-09T00:00:00.000Z',
            slotToleranceMinutes: badTol,
          })
        ).toThrow('Invalid slotToleranceMinutes');
      }
    });
  });

  describe('4. Benchmarks reproductibles en mémoire (:memory:) et absence de croissance quadratique', () => {
    it('mesure les profils 30 jours, 1 an, résolution 1440m et charge proche de la limite (O(K+S))', async () => {
      const evaluateDirect = (engine as unknown as {
        evaluateSuitability: (params: {
          stationVerticalDatum: string;
          datumVerificationStatus: 'CONFIGURED' | 'SOURCE_DECLARED' | 'INDEPENDENTLY_VERIFIED';
          validPairs: ValidationObservationPair[];
          validPairTimesMs?: number[];
          timeSpanDays: number;
          hasSimulatedOrInvalidData: boolean;
          periodStartUtc: string;
          periodEndUtc: string;
          slotToleranceMinutes: number;
        }) => DataSuitabilityResult;
      }).evaluateSuitability.bind(engine);

      const buildSeries = (hoursCount: number) => {
        const startMs = Date.UTC(2020, 0, 1, 0, 0, 0, 0);
        const pairs: ValidationObservationPair[] = new Array(hoursCount);
        const timesMs: number[] = new Array(hoursCount);
        for (let i = 0; i < hoursCount; i++) {
          const t = startMs + i * HOUR_MS + (i % 3 === 0 ? 15 * 60000 : 0);
          timesMs[i] = t;
          pairs[i] = {
            timestampUtc: new Date(t).toISOString(),
            observedWaterLevelMeters: 2.0,
            predictedWaterLevelMeters: 2.0,
            residualMeters: 0,
            verticalDatum: 'ZH',
            qualityTier: 'observed',
          };
        }
        return {
          pairs,
          timesMs,
          periodStartUtc: new Date(startMs).toISOString(),
          periodEndUtc: new Date(startMs + (hoursCount - 1) * HOUR_MS).toISOString(),
        };
      };

      const benchEvaluate = (
        pairs: ValidationObservationPair[],
        timesMs: number[],
        periodStartUtc: string,
        periodEndUtc: string,
        expectedSlots: number
      ): number => {
        // Warmup
        for (let w = 0; w < 2; w++) {
          const warm = evaluateDirect({
            stationVerticalDatum: 'ZH',
            datumVerificationStatus: 'SOURCE_DECLARED',
            validPairs: pairs,
            validPairTimesMs: timesMs,
            timeSpanDays: expectedSlots / 24,
            hasSimulatedOrInvalidData: false,
            periodStartUtc,
            periodEndUtc,
            slotToleranceMinutes: 30,
          });
          expect(warm.expectedHourlySlots).toBe(expectedSlots);
        }

        const samples: number[] = [];
        for (let r = 0; r < 5; r++) {
          const t0 = performance.now();
          const res = evaluateDirect({
            stationVerticalDatum: 'ZH',
            datumVerificationStatus: 'SOURCE_DECLARED',
            validPairs: pairs,
            validPairTimesMs: timesMs,
            timeSpanDays: expectedSlots / 24,
            hasSimulatedOrInvalidData: false,
            periodStartUtc,
            periodEndUtc,
            slotToleranceMinutes: 30,
          });
          const elapsed = performance.now() - t0;
          expect(res.expectedHourlySlots).toBe(expectedSlots);
          expect(res.coveredHourlySlots).toBe(pairs.length);
          samples.push(elapsed);
        }
        return median(samples);
      };

      // Profil 1 : 30 jours (720 créneaux)
      const s30d = buildSeries(720);
      const med30dMs = benchEvaluate(s30d.pairs, s30d.timesMs, s30d.periodStartUtc, s30d.periodEndUtc, 720);

      // Profil 2 : 1 an (8 760 créneaux)
      const s1y = buildSeries(8760);
      const med1yMs = benchEvaluate(s1y.pairs, s1y.timesMs, s1y.periodStartUtc, s1y.periodEndUtc, 8760);

      // Profil 4 : charge proche de MAX_HOURLY_SLOTS (50 000 créneaux)
      const s50k = buildSeries(50000);
      const med50kMs = benchEvaluate(s50k.pairs, s50k.timesMs, s50k.periodStartUtc, s50k.periodEndUtc, 50000);

      // Profil 3 : bout-en-bout validateStation avec résolution 1440m sur 1 an et 5 ans (en :memory:)
      const yearStartMs = Date.UTC(2025, 0, 1, 0, 0, 0, 0);
      const fiveYearEndMs = yearStartMs + 5 * 365 * 24 * HOUR_MS; // 43 800 créneaux <= MAX_HOURLY_SLOTS
      repo.saveObservationsBatch([
        makeObs('obs-p3-1', new Date(yearStartMs).toISOString(), 2.0),
        makeObs('obs-p3-2', new Date(yearStartMs + 365 * 24 * HOUR_MS).toISOString(), 2.3),
      ]);

      // Warmup
      await engine.validateStation({
        stationId: 'casablanca-port',
        startDateUtc: new Date(yearStartMs).toISOString(),
        endDateUtc: new Date(fiveYearEndMs).toISOString(),
        predictionResolutionMinutes: 1440,
      });

      const samples1440: number[] = [];
      for (let r = 0; r < 5; r++) {
        const t0 = performance.now();
        const run1440 = await engine.validateStation({
          stationId: 'casablanca-port',
          startDateUtc: new Date(yearStartMs).toISOString(),
          endDateUtc: new Date(fiveYearEndMs).toISOString(),
          predictionResolutionMinutes: 1440,
        });
        samples1440.push(performance.now() - t0);
        expect(run1440.suitability.expectedHourlySlots).toBe(43801);
        expect(run1440.suitability.coveredHourlySlots).toBe(2);
      }
      const med1440Ms = median(samples1440);

      // Preuve de non-quadraticité : passer de 720 à 50 000 (~69.4x) reste très rapide (< 50 ms)
      // et n'exhibe aucune explosion quadratique (69.4^2 ~= 4822x).
      expect(med30dMs).toBeLessThan(15);
      expect(med1yMs).toBeLessThan(25);
      expect(med50kMs).toBeLessThan(50);
      expect(med1440Ms).toBeLessThan(250);
    });

    it('garantit l’absence de ré-examen des créneaux déjà couverts avec tolérance 1440m sur grande fenêtre (triée et non triée)', () => {
      const evaluateDirect = (engine as unknown as {
        evaluateSuitability: (params: {
          stationVerticalDatum: string;
          datumVerificationStatus: 'CONFIGURED' | 'SOURCE_DECLARED' | 'INDEPENDENTLY_VERIFIED';
          validPairs: ValidationObservationPair[];
          validPairTimesMs?: number[];
          timeSpanDays: number;
          hasSimulatedOrInvalidData: boolean;
          periodStartUtc: string;
          periodEndUtc: string;
          slotToleranceMinutes: number;
        }) => DataSuitabilityResult;
      }).evaluateSuitability.bind(engine);

      // Grande fenêtre de 50 000 créneaux avec tolérance maximale 1440m (49 créneaux éligibles par observation)
      const startMs = Date.UTC(2020, 0, 1, 0, 0, 0, 0);
      const totalSlots = 50000;
      const periodStartUtc = new Date(startMs).toISOString();
      const periodEndUtc = new Date(startMs + (totalSlots - 1) * HOUR_MS).toISOString();

      // 20 000 observations concentrées dans une sous-plage de 24h (tous les créneaux éligibles sont saturés dès les 49 premières)
      const burstCount = 20000;
      const sortedPairs: ValidationObservationPair[] = new Array(burstCount);
      const sortedTimesMs: number[] = new Array(burstCount);
      const clusterAnchorMs = startMs + 25000 * HOUR_MS;
      for (let i = 0; i < burstCount; i++) {
        const t = clusterAnchorMs + (i % 120) * 1000;
        sortedTimesMs[i] = t;
        sortedPairs[i] = {
          timestampUtc: new Date(t).toISOString(),
          observedWaterLevelMeters: 2.1,
          predictedWaterLevelMeters: 2.0,
          residualMeters: -0.1,
          verticalDatum: 'ZH',
          qualityTier: 'observed',
        };
      }
      // S'assurer que sortedTimesMs est bien non décroissant tout en restant sur les mêmes créneaux saturés
      sortedTimesMs.sort((a, b) => a - b);
      for (let i = 0; i < burstCount; i++) {
        sortedPairs[i].timestampUtc = new Date(sortedTimesMs[i]).toISOString();
      }

      // Version non triée : force le passage par le repli défensif (DSU path-compressed)
      const unsortedPairs = new Array<ValidationObservationPair>(burstCount);
      const unsortedTimesMs = new Array<number>(burstCount);
      for (let i = 0; i < burstCount; i++) {
        const srcIdx = i % 2 === 0 ? burstCount - 1 - i : i;
        unsortedTimesMs[i] = sortedTimesMs[srcIdx];
        unsortedPairs[i] = sortedPairs[srcIdx];
      }

      // Warmup
      evaluateDirect({
        stationVerticalDatum: 'ZH',
        datumVerificationStatus: 'SOURCE_DECLARED',
        validPairs: sortedPairs,
        validPairTimesMs: sortedTimesMs,
        timeSpanDays: 1,
        hasSimulatedOrInvalidData: false,
        periodStartUtc,
        periodEndUtc,
        slotToleranceMinutes: MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
      });

      const sortedSamples: number[] = [];
      const unsortedSamples: number[] = [];
      for (let r = 0; r < 5; r++) {
        const t0 = performance.now();
        const resSorted = evaluateDirect({
          stationVerticalDatum: 'ZH',
          datumVerificationStatus: 'SOURCE_DECLARED',
          validPairs: sortedPairs,
          validPairTimesMs: sortedTimesMs,
          timeSpanDays: 1,
          hasSimulatedOrInvalidData: false,
          periodStartUtc,
          periodEndUtc,
          slotToleranceMinutes: MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
        });
        sortedSamples.push(performance.now() - t0);
        expect(resSorted.expectedHourlySlots).toBe(totalSlots);
        expect(resSorted.coveredHourlySlots).toBe(49);

        const t1 = performance.now();
        const resUnsorted = evaluateDirect({
          stationVerticalDatum: 'ZH',
          datumVerificationStatus: 'SOURCE_DECLARED',
          validPairs: unsortedPairs,
          validPairTimesMs: unsortedTimesMs,
          timeSpanDays: 1,
          hasSimulatedOrInvalidData: false,
          periodStartUtc,
          periodEndUtc,
          slotToleranceMinutes: MAX_HOURLY_SLOT_TOLERANCE_MINUTES,
        });
        unsortedSamples.push(performance.now() - t1);
        expect(resUnsorted.expectedHourlySlots).toBe(totalSlots);
        expect(resUnsorted.coveredHourlySlots).toBe(49);
      }

      expect(median(sortedSamples)).toBeLessThan(20);
      expect(median(unsortedSamples)).toBeLessThan(35);
    });
  });
});
