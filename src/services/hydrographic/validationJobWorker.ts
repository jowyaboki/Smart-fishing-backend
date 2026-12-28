import { randomUUID } from 'crypto';
import { nowUtcIso } from '../../utils/temporal';
import {
  DEFAULT_HYDROGRAPHIC_VALIDATION_JOB_CONCURRENCY,
  MAX_SAFE_HYDROGRAPHIC_VALIDATION_JOB_CONCURRENCY,
} from '../../domain/validationJob';
import { ValidationJobRepository, ValidationJobReservationContendedError } from '../../data/validationJobRepository';
import type { EmpiricalValidationEngine } from './empiricalValidationService';
import type { ValidationJobRecord } from '../../domain/validationJob';

export interface JobErrorClassification {
  code: string;
  message: string;
}

export interface JobStopResult {
  idle: boolean;
  activeJobCount: number;
  jobIds: string[];
}

export interface HydrographicValidationJobWorkerOptions {
  repo: ValidationJobRepository;
  validationEngine: EmpiricalValidationEngine;
  maxConcurrency?: number;
  leaseMs?: number;
  pollIntervalMs?: number;
  shutdownGraceMs?: number;
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>) => void;
  };
}

const defaultLogger = {
  info: (message: string, meta?: Record<string, unknown>) => {
    if (meta) console.info(message, meta);
    else console.info(message);
  },
  warn: (message: string, meta?: Record<string, unknown>) => {
    if (meta) console.warn(message, meta);
    else console.warn(message);
  },
  error: (message: string, meta?: Record<string, unknown>) => {
    if (meta) console.error(message, meta);
    else console.error(message);
  },
};

interface ActiveJob {
  job: ValidationJobRecord;
  promise: Promise<void>;
  controller: AbortController;
  heartbeat?: NodeJS.Timeout;
}

function classifyValidationError(err: unknown): JobErrorClassification {
  const message = err instanceof Error ? err.message : '';

  if (message.includes('Station not found')) {
    return { code: 'VALIDATION_STATION_NOT_FOUND', message: 'Station not found' };
  }

  if (
    message.includes('Invalid prediction period bounds') ||
    message.includes('Excessive prediction workload') ||
    message.includes('Excessive hourly slots') ||
    message.includes('Invalid predictionResolutionMinutes') ||
    message.includes('Invalid hourlySlotToleranceMinutes')
  ) {
    return {
      code: 'INVALID_PARAMETERS',
      message: 'Validation parameters are invalid or exceed the allowed workload',
    };
  }

  return { code: 'VALIDATION_FAILED', message: 'Validation failed' };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class HydrographicValidationJobWorker {
  private readonly repo: ValidationJobRepository;
  private readonly validationEngine: EmpiricalValidationEngine;
  private readonly maxConcurrency: number;
  private readonly leaseMs: number;
  private readonly pollIntervalMs: number;
  private readonly shutdownGraceMs: number;
  private readonly logger: NonNullable<HydrographicValidationJobWorkerOptions['logger']>;

  private started = false;
  private accepting = true;
  private stopped = false;
  private readonly active: ActiveJob[] = [];
  private workWaiters: Array<() => void> = [];
  private readonly idleWaiters: Array<() => void> = [];
  private loopPromise: Promise<void> | null = null;

  constructor(options: HydrographicValidationJobWorkerOptions) {
    this.repo = options.repo;
    this.validationEngine = options.validationEngine;
    this.maxConcurrency =
      options.maxConcurrency ?? DEFAULT_HYDROGRAPHIC_VALIDATION_JOB_CONCURRENCY;
    this.leaseMs = options.leaseMs ?? 60_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.shutdownGraceMs = options.shutdownGraceMs ?? 5_000;
    this.logger = options.logger ?? defaultLogger;

    if (
      !Number.isInteger(this.maxConcurrency) ||
      this.maxConcurrency < 1 ||
      this.maxConcurrency > MAX_SAFE_HYDROGRAPHIC_VALIDATION_JOB_CONCURRENCY
    ) {
      throw new RangeError(
        `maxConcurrency must be an integer in [1, ${MAX_SAFE_HYDROGRAPHIC_VALIDATION_JOB_CONCURRENCY}]`
      );
    }
    if (!Number.isInteger(this.leaseMs) || this.leaseMs <= 0) {
      throw new RangeError('leaseMs must be a positive integer');
    }
    if (!Number.isInteger(this.pollIntervalMs) || this.pollIntervalMs <= 0) {
      throw new RangeError('pollIntervalMs must be a positive integer');
    }
    if (!Number.isInteger(this.shutdownGraceMs) || this.shutdownGraceMs <= 0) {
      throw new RangeError('shutdownGraceMs must be a positive integer');
    }
  }

  public start(): void {
    if (this.started) return;

    this.started = true;
    this.accepting = true;
    this.stopped = false;

    const nowUtc = nowUtcIso();
    const recovery = this.repo.recoverInterruptedJobs({
      cutoffUtc: nowUtc,
      nowUtc,
    });
    if (recovery.requeued > 0 || recovery.failed > 0 || recovery.completed > 0) {
      this.logger.info('Recovered interrupted hydrographic validation jobs', recovery);
    }

    this.loopPromise = this.runLoop();
  }

  public enqueue(jobId: string): void {
    if (!this.started || !this.accepting || this.stopped) return;
    void jobId;
    this.resolveWorkWaiters();
  }

  public isAcceptingJobs(): boolean {
    return this.started && this.accepting && !this.stopped;
  }

  public getRepository(): ValidationJobRepository {
    return this.repo;
  }

  public getActiveJobCount(): number {
    return this.active.length;
  }

  /**
   * Stops accepting work, cancels every in-flight job cooperatively, and waits for
   * them to reach a terminal DB transition. Returns idle=false when a job ignores
   * cancellation within the grace period; the caller MUST NOT close SQLite in that
   * case because the job may still perform repository writes.
   */
  public async stop(timeoutMs: number = this.shutdownGraceMs): Promise<JobStopResult> {
    this.accepting = false;
    this.stopped = true;
    this.resolveWorkWaiters();
    this.resolveIdleWaiters();

    for (const entry of [...this.active]) {
      if (entry.heartbeat !== undefined) {
        clearInterval(entry.heartbeat);
        entry.heartbeat = undefined;
      }
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new Error('Hydrographic validation job worker stopped'));
      }
    }

    const deadline = Date.now() + timeoutMs;
    while (this.active.length > 0 && Date.now() < deadline) {
      await sleep(10);
    }

    const jobIds = this.active.map((entry) => entry.job.id);
    const idle = this.active.length === 0;

    if (idle) {
      this.started = false;
      this.loopPromise = null;
    } else {
      this.logger.error('Job worker shutdown incomplete: active jobs still running after cancellation grace', {
        activeJobCount: jobIds.length,
        jobIds,
        graceMs: timeoutMs,
      });
    }

    this.started = false;
    this.loopPromise = null;

    return { idle, activeJobCount: this.active.length, jobIds };
  }

  private async runLoop(): Promise<void> {
    try {
      while (this.started && !this.stopped) {
        try {
          const nowUtc = nowUtcIso();
          const recovery = this.repo.recoverInterruptedJobs({
            cutoffUtc: nowUtc,
            nowUtc,
            excludeJobIds: this.active.map((entry) => entry.job.id),
          });
          if (recovery.requeued > 0 || recovery.failed > 0 || recovery.completed > 0) {
            this.logger.info('Recovered interrupted hydrographic validation jobs', recovery);
          }
        } catch (err) {
          this.logger.error('Failed to recover hydrographic validation jobs', {
            message: err instanceof Error ? err.message : 'Unknown error',
          });
          await sleep(this.pollIntervalMs);
          continue;
        }

        if (this.stopped) break;

        if (this.active.length >= this.maxConcurrency) {
          await this.waitForIdle();
          continue;
        }

        let job: ValidationJobRecord | null;
        try {
          job = this.repo.reserveNextJob({
            workerId: randomUUID(),
            leaseExpiresAtUtc: new Date(Date.now() + this.leaseMs).toISOString(),
            nowUtc: nowUtcIso(),
          });
        } catch (err) {
          if (err instanceof ValidationJobReservationContendedError) {
            await sleep(20);
            continue;
          }
          this.logger.error('Failed to reserve hydrographic validation job', {
            message: err instanceof Error ? err.message : 'Unknown error',
          });
          await sleep(this.pollIntervalMs);
          continue;
        }

        if (!job) {
          await this.waitForWorkOrStop();
          continue;
        }

        if (this.stopped) {
          this.repo.requeueJob({
            jobId: job.id,
            leaseToken: job.leaseToken ?? '',
            updatedAtUtc: nowUtcIso(),
          });
          continue;
        }

        this.startExecution(job);
      }
    } finally {
      this.started = false;
      this.loopPromise = null;
      this.resolveIdleWaiters();
    }
  }

  private startExecution(job: ValidationJobRecord): void {
    const entry: ActiveJob = {
      job,
      promise: Promise.resolve(),
      controller: new AbortController(),
    };
    this.active.push(entry);
    entry.promise = this.executeJob(entry);
  }

  private async executeJob(entry: ActiveJob): Promise<void> {
    const { job } = entry;
    const signal = entry.controller.signal;
    const leaseToken = job.leaseToken;
    if (!leaseToken) {
      this.logger.error('Cannot execute job without a lease token', { jobId: job.id });
      return;
    }

    let heartbeat: NodeJS.Timeout | undefined;
    let leaseLost = false;

    const stopHeartbeat = (): void => {
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };

    const startHeartbeat = (): void => {
      const intervalMs = Math.max(50, Math.floor(this.leaseMs / 3));
      heartbeat = setInterval(() => {
        if (this.stopped || signal.aborted) return;
        try {
          const renewed = this.repo.renewLease({
            jobId: job.id,
            leaseToken,
            leaseExpiresAtUtc: new Date(Date.now() + this.leaseMs).toISOString(),
            nowUtc: nowUtcIso(),
          });
          if (!renewed) {
            leaseLost = true;
            entry.controller.abort(
              new Error('Hydrographic validation job lease lost before renewal')
            );
          }
        } catch (err) {
          leaseLost = true;
          entry.controller.abort(
            new Error('Hydrographic validation job lease renewal failed')
          );
          this.logger.error('Failed to renew hydrographic validation job lease', {
            jobId: job.id,
            message: err instanceof Error ? err.message : 'Unknown error',
          });
        }
      }, intervalMs);
      heartbeat.unref?.();
    };

    startHeartbeat();

    try {
      const result = await this.validationEngine.validateStation(
        { ...job.parameters, stationId: job.stationId },
        job.id,
        signal
      );

      if (signal.aborted) {
        // The engine may have persisted its result before the cancellation
        // checkpoint. Finalize that exact result instead of losing it.
        await this.finalizeAfterCancellation(entry, result.id);
        return;
      }

      const completed = this.repo.completeJobSuccessIfResultExists({
        jobId: job.id,
        resultId: result.id,
        leaseToken,
        completedAtUtc: nowUtcIso(),
      });

      if (completed) return;

      const outcome = this.repo.requeueJob({
        jobId: job.id,
        leaseToken,
        updatedAtUtc: nowUtcIso(),
      });
      if (outcome === 'requeued') {
        this.logger.warn('Requeued job after its result could not be finalized', { jobId: job.id });
      } else if (outcome === 'lost') {
        this.logger.warn('Lost lease while completing validation job', {
          jobId: job.id,
          leaseLost,
        });
      } else {
        this.logger.error('Failed job after max attempts while completing validation job', {
          jobId: job.id,
        });
      }
    } catch (err) {
      stopHeartbeat();

      if (signal.aborted || leaseLost) {
        await this.finalizeAfterCancellation(entry, null);
        return;
      }

      if (this.stopped) {
        await this.finalizeAfterCancellation(entry, null);
        return;
      }

      const classification = classifyValidationError(err);
      const completed = this.repo.failJob({
        jobId: job.id,
        leaseToken,
        errorCode: classification.code,
        errorMessage: classification.message,
        completedAtUtc: nowUtcIso(),
      });

      if (!completed) {
        this.logger.warn('Lost lease while failing validation job', { jobId: job.id });
      } else {
        this.logger.warn('Hydrographic validation job failed', {
          jobId: job.id,
          errorCode: classification.code,
        });
      }
    } finally {
      stopHeartbeat();
      const index = this.active.indexOf(entry);
      if (index >= 0) this.active.splice(index, 1);
      this.resolveIdleWaiters();
    }
  }

  /**
   * Completes the job when its result is already persisted (cancellation after
   * save, or lease loss on an already-written row) and requeues it otherwise.
   * Every write is a compare-and-swap on the lease token, so a worker that lost
   * its lease can never overwrite another owner's result or transition.
   */
  private async finalizeAfterCancellation(
    entry: ActiveJob,
    knownResultId: string | null
  ): Promise<void> {
    const { job } = entry;
    const leaseToken = job.leaseToken;
    if (!leaseToken) return;

    // The engine only returns a result after it has persisted it, so a non-null
    // result id proves the current attempt wrote it. When the engine threw, it
    // did not write: never reuse a result from a previous attempt, otherwise a
    // cancelled retry could silently return stale data.
    if (knownResultId) {
      try {
        const completed = this.repo.completeJobSuccessIfResultExists({
          jobId: job.id,
          resultId: knownResultId,
          leaseToken,
          completedAtUtc: nowUtcIso(),
        });
        if (completed) {
          this.logger.info('Completed job after cancellation because its result was persisted', {
            jobId: job.id,
            resultId: knownResultId,
          });
          return;
        }
      } catch (err) {
        this.logger.error('Failed to finalize cancelled job result', {
          jobId: job.id,
          resultId: knownResultId,
          message: err instanceof Error ? err.message : 'Unknown error',
        });
        return;
      }
    }

    try {
      const outcome = this.repo.requeueJob({
        jobId: job.id,
        leaseToken,
        updatedAtUtc: nowUtcIso(),
      });
      if (outcome === 'requeued') {
        this.logger.warn('Requeued cancelled job for retry', { jobId: job.id });
      } else if (outcome === 'lost') {
        this.logger.warn('Lost lease while cancelling job', { jobId: job.id });
      } else {
        this.logger.error('Failed job after max attempts while cancelling', { jobId: job.id });
      }
    } catch (err) {
      this.logger.error('Failed to requeue cancelled job', {
        jobId: job.id,
        message: err instanceof Error ? err.message : 'Unknown error',
      });
    }
  }

  private waitForWorkOrStop(): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.workWaiters = this.workWaiters.filter((callback) => callback !== waiter);
        resolve();
      }, this.pollIntervalMs);
      timer.unref?.();

      const waiter = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.workWaiters = this.workWaiters.filter((callback) => callback !== waiter);
        resolve();
      };

      this.workWaiters.push(waiter);
    });
  }

  private waitForIdle(): Promise<void> {
    if (this.active.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private resolveWorkWaiters(): void {
    const waiters = this.workWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  private resolveIdleWaiters(): void {
    if (this.active.length > 0) return;
    const waiters = this.idleWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }
}