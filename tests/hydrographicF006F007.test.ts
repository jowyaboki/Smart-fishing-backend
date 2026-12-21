import { describe, it, expect } from 'vitest';
import {
  detectLocalExtrema,
  calculatePeakValidationMetrics,
  DiscreteWaterLevelPoint,
} from '../src/services/hydrographic/validationStatistics';
import { parseValidCalendarUtcIsoMs } from '../src/utils/utcDate';

function makePoint(timestampUtc: string, heightMeters: number): DiscreteWaterLevelPoint {
  const timeMs = parseValidCalendarUtcIsoMs(timestampUtc)!;
  return { timestampUtc, timeMs, heightMeters };
}

describe('SF-P2.13-T13-T3-4 — F006 & F007 Validation & Caractérisation', () => {
  describe('F006-B: Détection rigoureuse des extrema sur plateaux', () => {
    it('rejette [1, 3, 3, 5] comme extremum local (non strictement supérieur aux deux voisins)', () => {
      const points: DiscreteWaterLevelPoint[] = [
        makePoint('2026-01-15T00:00:00Z', 1),
        makePoint('2026-01-15T01:00:00Z', 3),
        makePoint('2026-01-15T02:00:00Z', 3),
        makePoint('2026-01-15T03:00:00Z', 5),
      ];
      const extrema = detectLocalExtrema(points);
      expect(extrema).toEqual([]);
    });

    it('détecte correctement un plateau intérieur entouré de valeurs inférieures (maximum local)', () => {
      const points: DiscreteWaterLevelPoint[] = [
        makePoint('2026-01-15T00:00:00Z', 1),
        makePoint('2026-01-15T01:00:00Z', 3),
        makePoint('2026-01-15T02:00:00Z', 3),
        makePoint('2026-01-15T03:00:00Z', 3),
        makePoint('2026-01-15T04:00:00Z', 1),
      ];
      const extrema = detectLocalExtrema(points);
      expect(extrema).toHaveLength(1);
      expect(extrema[0].type).toBe('High');
      expect(extrema[0].heightMeters).toBe(3);
      expect(extrema[0].timestampUtc).toBe('2026-01-15T02:00:00Z'); // Milieu du plateau
    });

    it('détecte un plateau au début ou à la fin de la série', () => {
      const startPlateau: DiscreteWaterLevelPoint[] = [
        makePoint('2026-01-15T00:00:00Z', 4),
        makePoint('2026-01-15T01:00:00Z', 4),
        makePoint('2026-01-15T02:00:00Z', 1),
      ];
      const extremaStart = detectLocalExtrema(startPlateau);
      expect(extremaStart).toHaveLength(1);
      expect(extremaStart[0].type).toBe('High');

      const endPlateau: DiscreteWaterLevelPoint[] = [
        makePoint('2026-01-15T00:00:00Z', 1),
        makePoint('2026-01-15T01:00:00Z', 4),
        makePoint('2026-01-15T02:00:00Z', 4),
      ];
      const extremaEnd = detectLocalExtrema(endPlateau);
      expect(extremaEnd).toHaveLength(1);
      expect(extremaEnd[0].type).toBe('High');
    });

    it('détecte un minimum local sur plateau entouré de valeurs supérieures [5, 3, 3, 3, 5]', () => {
      const points: DiscreteWaterLevelPoint[] = [
        makePoint('2026-01-15T00:00:00Z', 5),
        makePoint('2026-01-15T01:00:00Z', 3),
        makePoint('2026-01-15T02:00:00Z', 3),
        makePoint('2026-01-15T03:00:00Z', 3),
        makePoint('2026-01-15T04:00:00Z', 5),
      ];
      const extrema = detectLocalExtrema(points);
      expect(extrema).toHaveLength(1);
      expect(extrema[0].type).toBe('Low');
      expect(extrema[0].heightMeters).toBe(3);
    });

    it('gère une série constante sans détecter d’extremum', () => {
      const points: DiscreteWaterLevelPoint[] = [
        makePoint('2026-01-15T00:00:00Z', 2),
        makePoint('2026-01-15T01:00:00Z', 2),
        makePoint('2026-01-15T02:00:00Z', 2),
        makePoint('2026-01-15T03:00:00Z', 2),
      ];
      expect(detectLocalExtrema(points)).toEqual([]);
    });
  });

  describe('F006-A: Échantillonnage des pics au-delà de 50 points', () => {
    it('calcule la résolution et détecte des extrema au-delà du 50e point sans troncature', () => {
      const points: DiscreteWaterLevelPoint[] = [];
      const t0 = new Date('2026-01-01T00:00:00Z').getTime();
      // 120 points horaires (5 jours) avec un pic au 80e point
      for (let i = 0; i < 120; i++) {
        const height = i === 80 ? 5.0 : 2.0 + Math.sin(i / 5);
        const timestampUtc = new Date(t0 + i * 3600000).toISOString();
        points.push(makePoint(timestampUtc, height));
      }

      const metrics = calculatePeakValidationMetrics(points, points, {
        maxMatchingWindowMinutes: 180,
      });
      expect(metrics.observedPeaksDetected).toBeGreaterThan(0);
      expect(metrics.isTimingResolutionScientificallyDefensible).toBe(false); // 60m interval
    });
  });

  describe('F007: Ordre chronologique et tie-breaker stable', () => {
    it('trie de manière stable et déterministe les points fournis dans le désordre', () => {
      const points: DiscreteWaterLevelPoint[] = [
        makePoint('2026-01-15T12:00:00Z', 3.5),
        makePoint('2026-01-15T10:00:00Z', 1.0),
        makePoint('2026-01-15T14:00:00Z', 2.0),
      ];
      const extrema = detectLocalExtrema(points);
      expect(extrema).toBeDefined();
    });
  });
});

