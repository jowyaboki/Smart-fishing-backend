import { describe, it, expect, vi } from 'vitest';
import { planValidationWorkload } from '../src/services/hydrographic/validationWorkload';
import type { HydrographicRepository } from '../src/data/hydrographicRepository';

const NOW_MS = Date.parse('2026-01-15T12:00:00.000Z');

function makeMockRepo(bounds: ReturnType<HydrographicRepository['getObservationWorkloadBounds']>) {
  return {
    getObservationWorkloadBounds: vi.fn().mockReturnValue(bounds),
  } as unknown as Pick<HydrographicRepository, 'getObservationWorkloadBounds'>;
}

describe('planValidationWorkload unit tests (P2.12)', () => {
  it('no dates, no observations: accepted zero-length run at now', () => {
    const repo = makeMockRepo({ observationCount: 0, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({ repo, stationId: 'casablanca-port', nowMs: NOW_MS });

    expect(plan.excessive).toBe(false);
    expect(plan.observationCount).toBe(0);
    expect(plan.points).toBe(1);
    expect(plan.effectiveStartUtc).toBe(new Date(NOW_MS).toISOString());
    expect(plan.effectiveEndUtc).toBe(new Date(NOW_MS).toISOString());
  });

  it('no dates, more than 50,000 observations: rejected observation_count', () => {
    const repo = makeMockRepo({ observationCount: 50_001, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({ repo, stationId: 'casablanca-port', nowMs: NOW_MS });

    expect(plan.excessive).toBe(true);
    expect(plan.reason).toBe('observation_count');
    expect(plan.observationCount).toBe(50_001);
  });

  it('no dates, exactly 50,000 observations: accepted', () => {
    const repo = makeMockRepo({ observationCount: 50_000, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({ repo, stationId: 'casablanca-port', nowMs: NOW_MS });

    expect(plan.excessive).toBe(false);
    expect(plan.observationCount).toBe(50_000);
  });

  it('startDateUtc only, observations before start: accepted with effective start at request', () => {
    const repo = makeMockRepo({
      observationCount: 3,
      firstTimestampUtc: '2026-01-14T00:00:00Z',
      lastTimestampUtc: '2026-01-14T23:59:59Z',
    });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      startDateUtc: '2026-01-15T00:00:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(false);
    expect(plan.observationCount).toBe(3);
    expect(plan.effectiveStartUtc).toBe('2026-01-15T00:00:00.000Z');
    expect(plan.effectiveEndUtc).toBe('2026-01-14T23:59:59.000Z');
  });

  it('startDateUtc only, future start with no observations: accepted zero-length run', () => {
    const repo = makeMockRepo({ observationCount: 0, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      startDateUtc: '2030-01-01T00:00:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(false);
    expect(plan.observationCount).toBe(0);
    expect(plan.points).toBe(1);
    expect(plan.effectiveStartUtc).toBe('2030-01-01T00:00:00.000Z');
    expect(plan.effectiveEndUtc).toBe('2030-01-01T00:00:00.000Z');
  });

  it('startDateUtc only, more than 50,000 observations: rejected observation_count', () => {
    const repo = makeMockRepo({ observationCount: 50_001, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      startDateUtc: '2026-01-15T00:00:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(true);
    expect(plan.reason).toBe('observation_count');
    expect(plan.observationCount).toBe(50_001);
  });

  it('endDateUtc only, observations after end: accepted with effective end at request', () => {
    const repo = makeMockRepo({
      observationCount: 3,
      firstTimestampUtc: '2026-01-16T00:00:00Z',
      lastTimestampUtc: '2026-01-16T23:59:59Z',
    });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      endDateUtc: '2026-01-15T00:00:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(false);
    expect(plan.observationCount).toBe(3);
    expect(plan.effectiveEndUtc).toBe('2026-01-15T00:00:00.000Z');
  });

  it('endDateUtc only, no observations: accepted zero-length run at end', () => {
    const repo = makeMockRepo({ observationCount: 0, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      endDateUtc: '2030-01-01T00:00:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(false);
    expect(plan.observationCount).toBe(0);
    expect(plan.points).toBe(1);
    expect(plan.effectiveStartUtc).toBe('2030-01-01T00:00:00.000Z');
    expect(plan.effectiveEndUtc).toBe('2030-01-01T00:00:00.000Z');
  });

  it('endDateUtc only, more than 50,000 observations: rejected observation_count', () => {
    const repo = makeMockRepo({ observationCount: 50_001, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      endDateUtc: '2026-01-15T00:00:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(true);
    expect(plan.reason).toBe('observation_count');
    expect(plan.observationCount).toBe(50_001);
  });

  it('both dates, few observations and few points: accepted', () => {
    const repo = makeMockRepo({ observationCount: 3, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      startDateUtc: '2026-01-15T00:00:00Z',
      endDateUtc: '2026-01-15T00:59:59Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(false);
    expect(plan.observationCount).toBe(3);
    expect(plan.points).toBe(6);
    expect(plan.effectiveStartUtc).toBe('2026-01-15T00:00:00Z');
    expect(plan.effectiveEndUtc).toBe('2026-01-15T00:59:59Z');
  });

  it('both dates, more than 50,000 observations in short period: rejected observation_count before points check', () => {
    const repo = makeMockRepo({ observationCount: 50_001, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      startDateUtc: '2026-01-15T00:00:00Z',
      endDateUtc: '2026-01-15T01:00:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(true);
    expect(plan.reason).toBe('observation_count');
    expect(plan.observationCount).toBe(50_001);
    expect(plan.points).toBe(7);
  });

  it('both dates, zero observations but >50,000 prediction points: rejected prediction_points', () => {
    const repo = makeMockRepo({ observationCount: 0, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      startDateUtc: '2020-01-01T00:00:00Z',
      endDateUtc: '2095-01-01T00:00:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(true);
    expect(plan.reason).toBe('prediction_points');
    expect(plan.observationCount).toBe(0);
    expect(plan.points).toBeGreaterThan(50_000);
  });

  it('both dates, exactly 50,000 observation count: accepted', () => {
    const repo = makeMockRepo({ observationCount: 50_000, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      startDateUtc: '2026-01-15T00:00:00Z',
      endDateUtc: '2026-01-15T00:01:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(false);
    expect(plan.observationCount).toBe(50_000);
  });

  it('both dates, invalid startDateUtc: rejected', () => {
    const repo = makeMockRepo({ observationCount: 0, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      startDateUtc: 'not-a-date',
      endDateUtc: '2026-01-15T01:00:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(true);
    expect(plan.observationCount).toBe(null);
  });

  it('both dates, startDateUtc after endDateUtc: rejected', () => {
    const repo = makeMockRepo({ observationCount: 0, firstTimestampUtc: null, lastTimestampUtc: null });

    const plan = planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      startDateUtc: '2026-01-16T00:00:00Z',
      endDateUtc: '2026-01-15T00:00:00Z',
      nowMs: NOW_MS,
    });

    expect(plan.excessive).toBe(true);
    expect(plan.observationCount).toBe(0);
  });

  it('calls getObservationWorkloadBounds once for both dates with exact bounds', () => {
    const repo = makeMockRepo({ observationCount: 0, firstTimestampUtc: null, lastTimestampUtc: null });

    planValidationWorkload({
      repo,
      stationId: 'casablanca-port',
      startDateUtc: '2026-01-15T00:00:00Z',
      endDateUtc: '2026-01-15T01:00:00Z',
      nowMs: NOW_MS,
    });

    expect(repo.getObservationWorkloadBounds).toHaveBeenCalledTimes(1);
    expect(repo.getObservationWorkloadBounds).toHaveBeenCalledWith({
      stationId: 'casablanca-port',
      fromTimestampUtc: '2026-01-15T00:00:00Z',
      toTimestampUtc: '2026-01-15T01:00:00Z',
    });
  });
});
