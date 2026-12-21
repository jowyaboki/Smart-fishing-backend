import {
  ITidePredictionProvider,
  TidePredictionParams,
  NormalizedTidePrediction,
  TideEvent,
  TideType,
  SolunarRating,
  DEFAULT_MARINE_UNITS,
  isValidCoordinate,
  MarineDataValidationError,
} from '../../../domain/marineModels';

const KNOWN_NEW_MOON_UTC_MS = Date.UTC(2000, 0, 6, 18, 14, 0, 0);
const LUNAR_CYCLE_MS = 29.53058770576 * 86400 * 1000;

function normalizeCyclicPhaseRatio(timestampMs: number): number {
  const diffMs = timestampMs - KNOWN_NEW_MOON_UTC_MS;
  const wrappedMs = ((diffMs % LUNAR_CYCLE_MS) + LUNAR_CYCLE_MS) % LUNAR_CYCLE_MS;
  const phaseRatio = wrappedMs / LUNAR_CYCLE_MS;
  if (!Number.isFinite(phaseRatio) || phaseRatio < 0 || phaseRatio >= 1) {
    return 0;
  }
  return phaseRatio;
}

export class SimulatedTideProvider implements ITidePredictionProvider {
  public readonly providerId = 'simulated-tide-engine';

  public async isAvailable(): Promise<boolean> {
    return true;
  }

  public async getTidePrediction(params: TidePredictionParams): Promise<NormalizedTidePrediction> {
    const { latitude, longitude, targetDate } = params;

    if (!isValidCoordinate(latitude, longitude)) {
      throw new MarineDataValidationError(
        `Invalid coordinates for tide prediction: latitude=${latitude}, longitude=${longitude}`
      );
    }

    if (!(targetDate instanceof Date) || !Number.isFinite(targetDate.getTime())) {
      throw new MarineDataValidationError('Invalid targetDate for tide prediction');
    }

    const year = targetDate.getUTCFullYear();
    const month = targetDate.getUTCMonth();
    const day = targetDate.getUTCDate();
    const isoDate = new Date(Date.UTC(year, month, day, 0, 0, 0, 0)).toISOString().split('T')[0];

    // Atlantic & Mediterranean tide cycles (approx 12h 25m semi-diurnal)
    const baseHour = Math.abs(Math.sin(day)) * 4 + 1;
    const baseHourInt = Math.floor(baseHour);
    const buildUtcEventTime = (hourOffset: number, minute: number): string =>
      new Date(Date.UTC(year, month, day, baseHourInt + hourOffset, minute, 0, 0)).toISOString();

    const tideEvents: TideEvent[] = [
      {
        time: buildUtcEventTime(0, 15),
        type: 'Low',
        heightMeters: 0.65,
      },
      {
        time: buildUtcEventTime(6, 28),
        type: 'High',
        heightMeters: 2.85,
      },
      {
        time: buildUtcEventTime(12, 40),
        type: 'Low',
        heightMeters: 0.72,
      },
      {
        time: buildUtcEventTime(18, 55),
        type: 'High',
        heightMeters: 2.9,
      },
    ];

    // Hour estimation derived strictly from targetDate UTC clock
    const currentHour = targetDate.getUTCHours();
    let currentTide: { type: TideType; heightMeters: number } = { type: 'Rising', heightMeters: 1.8 };
    if (currentHour >= 4 && currentHour <= 8) {
      currentTide = { type: 'Rising', heightMeters: 2.1 };
    } else if (currentHour > 8 && currentHour <= 12) {
      currentTide = { type: 'High', heightMeters: 2.8 };
    } else if (currentHour > 12 && currentHour <= 17) {
      currentTide = { type: 'Falling', heightMeters: 1.5 };
    } else {
      currentTide = { type: 'Low', heightMeters: 0.7 };
    }

    const solunar = this.calculateSolunar(targetDate);
    const targetIsoTimestamp = targetDate.toISOString();

    return {
      location: { latitude, longitude },
      date: isoDate,
      currentTide,
      tideEvents,
      solunar,
      provenance: {
        provider: this.providerId,
        retrievedAt: targetIsoTimestamp,
        quality: 'simulated',
        status: 'simulated',
        sourceGeneratedAt: targetIsoTimestamp,
        forecastHorizonHours: 24,
        coordinates: { latitude, longitude },
        units: { ...DEFAULT_MARINE_UNITS },
        isSimulatedFallback: true,
        confidenceScore: 0.3,
        disclaimer:
          'Notice: Tide predictions for these coordinates are approximate semi-diurnal estimations and not hydrographic tidal gauge measurements.',
      },
      disclaimer: 'Approximate astronomical estimation. Not for navigation.',
    };
  }

  private calculateSolunar(date: Date): SolunarRating {
    const phaseRatio = normalizeCyclicPhaseRatio(date.getTime());

    let moonPhase = 'New Moon';
    let rating = 65;

    if (phaseRatio < 0.05 || phaseRatio > 0.95) {
      moonPhase = 'New Moon';
      rating = 92;
    } else if (phaseRatio < 0.22) {
      moonPhase = 'Waxing Crescent';
      rating = 68;
    } else if (phaseRatio < 0.28) {
      moonPhase = 'First Quarter';
      rating = 75;
    } else if (phaseRatio < 0.45) {
      moonPhase = 'Waxing Gibbous';
      rating = 82;
    } else if (phaseRatio < 0.55) {
      moonPhase = 'Full Moon';
      rating = 95;
    } else if (phaseRatio < 0.72) {
      moonPhase = 'Waning Gibbous';
      rating = 78;
    } else if (phaseRatio < 0.78) {
      moonPhase = 'Last Quarter';
      rating = 72;
    } else {
      moonPhase = 'Waning Crescent';
      rating = 64;
    }

    const moonIlluminationPercentage = Math.round(
      ((1 - Math.cos(phaseRatio * 2 * Math.PI)) / 2) * 100
    );

    return {
      moonPhase,
      moonIlluminationPercentage,
      rating,
      majorPeriods: ['06:15 - 08:15', '18:45 - 20:45'],
      minorPeriods: ['00:30 - 01:30', '12:30 - 13:30'],
    };
  }
}
