import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RequestDeduplicator } from '../src/services/marine/cache/requestDeduplicator';
import { MarineService } from '../src/services/marineService';
import {
  DEFAULT_MARINE_UNITS,
  IMarineForecastProvider,
  NormalizedMarineForecast,
} from '../src/domain/marineModels';

describe('RequestDeduplicator & Concurrency Control', () => {
  const originalFetch = global.fetch;
  let fetchGuard: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchGuard = vi.fn().mockRejectedValue(new Error('Unexpected real network call in test'));
    global.fetch = fetchGuard as unknown as typeof global.fetch;
    MarineService.clearCache();
  });

  afterEach(() => {
    MarineService.resetProviders();
    MarineService.clearCache();
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });
  it('deduplicates identical concurrent operations into a single execution', async () => {
    const deduplicator = new RequestDeduplicator();
    let executionCount = 0;

    const factory = () =>
      new Promise<string>((resolve) => {
        executionCount++;
        setTimeout(() => resolve('success-data'), 50);
      });

    // Fire 5 identical requests concurrently
    const [r1, r2, r3, r4, r5] = await Promise.all([
      deduplicator.execute('task-1', factory),
      deduplicator.execute('task-1', factory),
      deduplicator.execute('task-1', factory),
      deduplicator.execute('task-1', factory),
      deduplicator.execute('task-1', factory),
    ]);

    expect(executionCount).toBe(1);
    expect(r1).toBe('success-data');
    expect(r2).toBe('success-data');
    expect(r3).toBe('success-data');
    expect(r4).toBe('success-data');
    expect(r5).toBe('success-data');
    expect(deduplicator.inFlightCount).toBe(0);
  });

  it('executes different concurrent keys independently', async () => {
    const deduplicator = new RequestDeduplicator();
    let countA = 0;
    let countB = 0;

    const factoryA = () =>
      new Promise<string>((resolve) => {
        countA++;
        setTimeout(() => resolve('data-A'), 30);
      });

    const factoryB = () =>
      new Promise<string>((resolve) => {
        countB++;
        setTimeout(() => resolve('data-B'), 30);
      });

    const [resA, resB] = await Promise.all([
      deduplicator.execute('key-A', factoryA),
      deduplicator.execute('key-B', factoryB),
    ]);

    expect(countA).toBe(1);
    expect(countB).toBe(1);
    expect(resA).toBe('data-A');
    expect(resB).toBe('data-B');
    expect(deduplicator.inFlightCount).toBe(0);
  });

  it('cleans up in-flight registry on rejection and propagates error to all callers', async () => {
    const deduplicator = new RequestDeduplicator();
    let executionCount = 0;

    const failingFactory = () =>
      new Promise<string>((_, reject) => {
        executionCount++;
        setTimeout(() => reject(new Error('Network failure')), 30);
      });

    const call1 = deduplicator.execute('fail-task', failingFactory);
    const call2 = deduplicator.execute('fail-task', failingFactory);

    await expect(call1).rejects.toThrow('Network failure');
    await expect(call2).rejects.toThrow('Network failure');

    expect(executionCount).toBe(1);
    expect(deduplicator.inFlightCount).toBe(0);
    expect(deduplicator.isInFlight('fail-task')).toBe(false);

    // Subsequent request should execute again freshly
    let retryRan = false;
    const retryRes = await deduplicator.execute('fail-task', async () => {
      retryRan = true;
      return 'recovered';
    });

    expect(retryRan).toBe(true);
    expect(retryRes).toBe('recovered');
  });

  it('integrates deduplication into MarineService for concurrent calls', async () => {
    let providerCalls = 0;
    const mockProvider: IMarineForecastProvider = {
      providerId: 'mock-dedup-provider',
      isAvailable: async () => true,
      getForecast: async (params): Promise<NormalizedMarineForecast> => {
        providerCalls++;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return {
          location: {
            latitude: params.latitude,
            longitude: params.longitude,
            name: 'Rabat - Casablanca Atlantic Coast',
          },
          hourly: [
            {
              time: '2026-11-08T00:00:00.000Z',
              waveHeightMeters: 1.4,
              wavePeriodSeconds: 10,
              waveDirectionDegrees: 310,
              windSpeedKmh: 16,
              windDirectionDegrees: 40,
              surfaceTemperatureCelsius: 18.5,
              pressureHpa: 1016,
            },
          ],
          dailySummary: {
            maxWaveHeight: 1.4,
            minWaveHeight: 1.4,
            avgWindSpeed: 16,
            recommendedTime: '2026-11-08T00:00:00.000Z',
          },
          provenance: {
            provider: 'mock-dedup-provider',
            retrievedAt: '2026-11-08T00:00:00.000Z',
            sourceGeneratedAt: '2026-11-08T00:00:00.000Z',
            forecastHorizonHours: 1,
            quality: 'numerical_forecast',
            status: 'forecast',
            coordinates: { latitude: params.latitude, longitude: params.longitude },
            units: { ...DEFAULT_MARINE_UNITS },
            isSimulatedFallback: false,
            confidenceScore: 0.9,
          },
        };
      },
    };

    MarineService.setProviders({ forecastProvider: mockProvider });

    // Fire 3 simultaneous getForecast calls for identical coordinates
    const [f1, f2, f3] = await Promise.all([
      MarineService.getForecast({ latitude: 33.58, longitude: -7.61, days: 2 }),
      MarineService.getForecast({ latitude: 33.58, longitude: -7.61, days: 2 }),
      MarineService.getForecast({ latitude: 33.58, longitude: -7.61, days: 2 }),
    ]);

    expect(providerCalls).toBe(1);
    expect(fetchGuard).not.toHaveBeenCalled();
    expect(f1.location.latitude).toBe(33.58);
    expect(f2.location.latitude).toBe(33.58);
    expect(f3.location.latitude).toBe(33.58);
    expect(f1.provenance?.provider).toBe('mock-dedup-provider');
    expect(f1.provenance?.isSimulatedFallback).toBe(false);
    expect(MarineService.getCacheSize()).toBe(1);
  });
});
