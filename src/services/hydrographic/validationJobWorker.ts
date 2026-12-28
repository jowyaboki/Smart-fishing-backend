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
      cutoffUtc: new Date(0).toISOString(),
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

  public async stop(timeoutMs: number = this.shutdownGraceMs): Promise<void> {
    this.accepting = false;
    this.stopped = true;
    this.resolveWorkWaiters();
    this.resolveIdleWaiters();

    if (this.loopPromise) {
      this.loopPromise.catch(() => {
        // Loop exit is expected during shutdown
      });
    }

    const deadline = Date.now() + timeoutMs;
    while (this.active.length > 0 && Date.now() < deadline) {
      await sleep(20);
    }

     if (this.active.length > 0) {
       const abandoned = [...this.active];
       for (const entry of abandoned) {
         await this.abandonActiveJob(entry);
       }
     }

    this.started = false;
    this.loopPromise = null;
  }

  private async runLoop(): Promise<void> {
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
  }

  private startExecution(job: ValidationJobRecord): void {
    const entry: ActiveJob = { job, promise: Promise.resolve() };
    this.active.push(entry);
    entry.promise = this.executeJob(job).finally(() => {
      const index = this.active.indexOf(entry);
      if (index >= 0) this.active.splice(index, 1);
      this.resolveIdleWaiters();
    });
  }

  private async executeJob(job: ValidationJobRecord): Promise<void> {
    const leaseToken = job.leaseToken;
    if (!leaseToken) {
      this.logger.error('Cannot execute job without a lease token', { jobId: job.id });
      return;
    }

    try {
      const result = await this.validationEngine.validateStation(
        { ...job.parameters, stationId: job.stationId },
        job.id
      );

      if (this.stopped) {
        return;
      }

      const completed = this.repo.completeJobSuccessIfResultExists({
        jobId: job.id,
        resultId: result.id,
        leaseToken,
        completedAtUtc: nowUtcIso(),
      });

      if (!completed) {
        this.logger.warn('Lost lease while completing validation job', { jobId: job.id });
      }
    } catch (err) {
      if (this.stopped) {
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
    }
  }

  private async abandonActiveJob(entry: ActiveJob): Promise<void> {
    const job = entry.job;
    const leaseToken = job.leaseToken;
    if (!leaseToken) return;

    const nowUtc = nowUtcIso();
    const completed = this.repo.completeJobSuccessIfResultExists({
      jobId: job.id,
      resultId: job.resultId ?? '',
      leaseToken,
      completedAtUtc: nowUtc,
    });

    if (completed) {
      this.logger.info('Completed active job during shutdown after result was persisted', {
        jobId: job.id,
      });
      return;
    }

    const outcome = this.repo.requeueJob({
      jobId: job.id,
      leaseToken,
      updatedAtUtc: nowUtc,
    });

    if (outcome === 'requeued') {
      this.logger.warn('Requeued active job after shutdown timeout', { jobId: job.id });
    } else if (outcome === 'failed') {
      this.logger.error('Failed active job after shutdown timeout and max attempts', {
        jobId: job.id,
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