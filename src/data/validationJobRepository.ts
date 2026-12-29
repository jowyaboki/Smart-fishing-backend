import { randomUUID } from 'crypto';
import type { Database as DatabaseType } from 'better-sqlite3';
import { getDatabase } from './database';
import { nowUtcIso } from '../utils/temporal';
import {
  DEFAULT_HYDROGRAPHIC_VALIDATION_JOB_MAX_ATTEMPTS,
  HydrographicValidationJob,
  HydrographicValidationJobStatus,
  ValidationJobListFilters,
  ValidationJobListPage,
  ValidationJobRecord,
} from '../domain/validationJob';
import type { TideValidationRun } from '../domain/tideValidationModels';

interface ValidationJobRow {
  id: string;
  station_id: string;
  status: HydrographicValidationJobStatus;
  parameters: string;
  result_id: string | null;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  max_attempts: number;
  lease_token: string | null;
  worker_id: string | null;
  lease_expires_at_utc: string | null;
  created_at_utc: string;
  started_at_utc: string | null;
  completed_at_utc: string | null;
  updated_at_utc: string;
}

export class ValidationJobReservationContendedError extends Error {
  constructor() {
    super('Another worker reserved the job first');
    this.name = 'ValidationJobReservationContendedError';
    Object.setPrototypeOf(this, ValidationJobReservationContendedError.prototype);
  }
}

function mapValidationJobRow(row: ValidationJobRow): ValidationJobRecord {
  let parameters: HydrographicValidationJob['parameters'];
  try {
    parameters = JSON.parse(row.parameters) as HydrographicValidationJob['parameters'];
  } catch {
    throw new Error(`Corrupted validation job parameters for job '${row.id}'`);
  }

  return {
    id: row.id,
    stationId: row.station_id,
    status: row.status,
    parameters,
    resultId: row.result_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    createdAtUtc: row.created_at_utc,
    startedAtUtc: row.started_at_utc,
    completedAtUtc: row.completed_at_utc,
    updatedAtUtc: row.updated_at_utc,
    leaseExpiresAtUtc: row.lease_expires_at_utc,
    leaseToken: row.lease_token,
    workerId: row.worker_id,
  };
}

export class ValidationJobRepository {
  private readonly db: DatabaseType;

  constructor(db?: DatabaseType) {
    this.db = db ?? getDatabase();
  }

  private runImmediate<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve the original error
      }
      throw err;
    }
  }

  public createJob(params: {
    id: string;
    stationId: string;
    parameters: unknown;
    maxAttempts?: number;
    createdAtUtc?: string;
  }): void {
    const createdAtUtc = params.createdAtUtc ?? nowUtcIso();
    const maxAttempts = params.maxAttempts ?? DEFAULT_HYDROGRAPHIC_VALIDATION_JOB_MAX_ATTEMPTS;

    this.db
      .prepare(
        `INSERT INTO hydrographic_validation_jobs (
          id, station_id, status, parameters, attempts, max_attempts,
          created_at_utc, updated_at_utc
        ) VALUES (?, ?, 'QUEUED', ?, 0, ?, ?, ?)`
      )
      .run(
        params.id,
        params.stationId,
        JSON.stringify(params.parameters),
        maxAttempts,
        createdAtUtc,
        createdAtUtc
      );
  }

  public getJob(jobId: string): ValidationJobRecord | null {
    const row = this.db
      .prepare('SELECT * FROM hydrographic_validation_jobs WHERE id = ?')
      .get(jobId) as ValidationJobRow | undefined;
    return row ? mapValidationJobRow(row) : null;
  }

  public listJobs(
    filters: ValidationJobListFilters,
    limit: number,
    offset: number
  ): ValidationJobListPage {
    const safeLimit =
      Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 100;
    const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;

    const whereClauses: string[] = [];
    const params: unknown[] = [];

    if (filters.status) {
      whereClauses.push('status = ?');
      params.push(filters.status);
    }
    if (filters.stationId) {
      whereClauses.push('station_id = ?');
      params.push(filters.stationId);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const total = this.db
      .prepare(`SELECT COUNT(*) AS total FROM hydrographic_validation_jobs ${whereSql}`)
      .get(...params) as { total: number };

    const jobs = this.db
      .prepare(
        `SELECT * FROM hydrographic_validation_jobs
         ${whereSql}
         ORDER BY created_at_utc DESC, id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, safeLimit, safeOffset) as ValidationJobRow[];

    return {
      jobs: jobs.map(mapValidationJobRow),
      total: total.total,
      limit: safeLimit,
      offset: safeOffset,
    };
  }

  public reserveNextJob(params: {
    workerId: string;
    leaseExpiresAtUtc: string;
    nowUtc: string;
  }): ValidationJobRecord | null {
    return this.runImmediate(() => {
      const candidate = this.db
        .prepare(
          `SELECT * FROM hydrographic_validation_jobs
           WHERE status = 'QUEUED'
           ORDER BY created_at_utc ASC, id ASC
           LIMIT 1`
        )
        .get() as ValidationJobRow | undefined;

      if (!candidate) return null;

      const leaseToken = randomUUID();
      const info = this.db
        .prepare(
          `UPDATE hydrographic_validation_jobs
           SET status = 'RUNNING',
               started_at_utc = ?,
               updated_at_utc = ?,
               attempts = attempts + 1,
               lease_token = ?,
               worker_id = ?,
                lease_expires_at_utc = ?,
                result_id = NULL
            WHERE id = ? AND status = 'QUEUED'`
        )
        .run(
          params.nowUtc,
          params.nowUtc,
          leaseToken,
          params.workerId,
          params.leaseExpiresAtUtc,
          candidate.id
        );

      if (info.changes !== 1) {
        throw new ValidationJobReservationContendedError();
      }

      const reserved = this.db
        .prepare('SELECT * FROM hydrographic_validation_jobs WHERE id = ?')
        .get(candidate.id) as ValidationJobRow;
      return mapValidationJobRow(reserved);
    });
  }

  public completeJobSuccess(params: {
    jobId: string;
    resultId: string;
    leaseToken: string;
    completedAtUtc: string;
  }): boolean {
    const info = this.db
      .prepare(
        `UPDATE hydrographic_validation_jobs
         SET status = 'SUCCEEDED',
             result_id = ?,
             completed_at_utc = ?,
             updated_at_utc = ?,
             lease_token = NULL,
             worker_id = NULL,
             lease_expires_at_utc = NULL,
             error_code = NULL,
             error_message = NULL
         WHERE id = ? AND status = 'RUNNING' AND lease_token = ?`
      )
      .run(
        params.resultId,
        params.completedAtUtc,
        params.completedAtUtc,
        params.jobId,
        params.leaseToken
      );
    return info.changes === 1;
  }

  public completeJobSuccessIfResultExists(params: {
    jobId: string;
    resultId: string;
    leaseToken: string;
    completedAtUtc: string;
  }): boolean {
    return this.runImmediate(() => {
      const job = this.db
        .prepare(
          `SELECT id, station_id, status, lease_token
           FROM hydrographic_validation_jobs
           WHERE id = ?`
        )
        .get(params.jobId) as
        | { id: string; station_id: string; status: HydrographicValidationJobStatus; lease_token: string | null }
        | undefined;

      if (!job) return false;
      if (job.status !== 'RUNNING' || job.lease_token !== params.leaseToken) return false;
      if (!this.resultBelongsToJob(params.resultId, params.jobId, job.station_id)) return false;

      const info = this.db
        .prepare(
          `UPDATE hydrographic_validation_jobs
           SET status = 'SUCCEEDED',
               result_id = ?,
               completed_at_utc = ?,
               updated_at_utc = ?,
               lease_token = NULL,
               worker_id = NULL,
               lease_expires_at_utc = NULL,
               error_code = NULL,
               error_message = NULL
           WHERE id = ? AND status = 'RUNNING' AND lease_token = ?`
        )
        .run(
          params.resultId,
          params.completedAtUtc,
          params.completedAtUtc,
          params.jobId,
          params.leaseToken
        );
      return info.changes === 1;
    });
  }

  /**
   * Atomically persists a validation run and transitions the owning job to
   * SUCCEEDED inside a single BEGIN IMMEDIATE transaction, fenced on job
   * existence, RUNNING status, matching lease_token, and non-expired lease
   * evaluated strictly after acquiring the SQLite write lock.
   */
  public persistResultAndCompleteJob(params: {
    jobId: string;
    leaseToken: string;
    nowUtc?: string;
    getNowUtc?: () => string;
    validationRun: TideValidationRun;
  }): boolean {
    if (!params.jobId || !params.leaseToken) {
      return false;
    }

    const resolveNowUtc = params.getNowUtc ?? nowUtcIso;
    class LeaseExpiredDuringCommitError extends Error {}

    try {
      return this.runImmediate(() => {
        // Recompute reference time only AFTER BEGIN IMMEDIATE has acquired the lock.
        const lockNowUtc = resolveNowUtc();
        const lockNowMs = Date.parse(lockNowUtc);
        if (!Number.isFinite(lockNowMs)) {
          throw new Error(`Invalid lockNowUtc timestamp: '${lockNowUtc}'`);
        }

        const job = this.db
          .prepare(
            `SELECT id, station_id, status, lease_token, lease_expires_at_utc
             FROM hydrographic_validation_jobs
             WHERE id = ?`
          )
          .get(params.jobId) as
          | {
              id: string;
              station_id: string;
              status: HydrographicValidationJobStatus;
              lease_token: string | null;
              lease_expires_at_utc: string | null;
            }
          | undefined;

        if (!job) return false;
        if (job.status !== 'RUNNING') return false;
        if (job.lease_token !== params.leaseToken) return false;
        if (!job.lease_expires_at_utc) return false;

        const expiresMs = Date.parse(job.lease_expires_at_utc);
        if (!Number.isFinite(expiresMs) || expiresMs <= lockNowMs) {
          return false;
        }

        if (params.validationRun.stationId !== job.station_id) {
          return false;
        }

        const run = params.validationRun;
        const saveInfo = this.db
          .prepare(
            `INSERT INTO tide_validation_runs (
              id, station_id, station_name, period_start_utc, period_end_utc,
              executed_at_utc, status, suitability, statistics, peak_metrics,
              excluded_count, exclusion_reasons, is_calibration_enabled, metadata,
              created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(id) DO UPDATE SET
              station_name = excluded.station_name,
              period_start_utc = excluded.period_start_utc,
              period_end_utc = excluded.period_end_utc,
              executed_at_utc = excluded.executed_at_utc,
              status = excluded.status,
              suitability = excluded.suitability,
              statistics = excluded.statistics,
              peak_metrics = excluded.peak_metrics,
              excluded_count = excluded.excluded_count,
              exclusion_reasons = excluded.exclusion_reasons,
              is_calibration_enabled = excluded.is_calibration_enabled,
              metadata = excluded.metadata`
          )
          .run(
            run.id,
            run.stationId,
            run.stationName,
            run.periodStartUtc,
            run.periodEndUtc,
            run.executedAtUtc,
            run.status,
            JSON.stringify(run.suitability),
            run.statistics ? JSON.stringify(run.statistics) : null,
            run.peakMetrics ? JSON.stringify(run.peakMetrics) : null,
            run.excludedCount,
            JSON.stringify(run.exclusionReasons),
            run.isCalibrationEnabled ? 1 : 0,
            JSON.stringify(run.metadata)
          );

        if (saveInfo.changes !== 1) {
          throw new Error(
            `Expected 1 row affected when persisting validation run '${run.id}', got ${saveInfo.changes}`
          );
        }

        // Final temporal revalidation immediately before transitioning to SUCCEEDED.
        const finalNowUtc = resolveNowUtc();
        const finalNowMs = Date.parse(finalNowUtc);
        if (!Number.isFinite(finalNowMs)) {
          throw new Error(`Invalid finalNowUtc timestamp: '${finalNowUtc}'`);
        }
        if (expiresMs <= finalNowMs) {
          throw new LeaseExpiredDuringCommitError('Lease expired before final job transition');
        }

        const updateInfo = this.db
          .prepare(
            `UPDATE hydrographic_validation_jobs
             SET status = 'SUCCEEDED',
                 result_id = ?,
                 completed_at_utc = ?,
                 updated_at_utc = ?,
                 lease_token = NULL,
                 worker_id = NULL,
                 lease_expires_at_utc = NULL,
                 error_code = NULL,
                 error_message = NULL
             WHERE id = ?
               AND status = 'RUNNING'
               AND lease_token = ?
               AND lease_expires_at_utc IS NOT NULL
               AND lease_expires_at_utc = ?
               AND julianday(lease_expires_at_utc) > julianday(?)`
          )
          .run(
            run.id,
            finalNowUtc,
            finalNowUtc,
            params.jobId,
            params.leaseToken,
            job.lease_expires_at_utc,
            finalNowUtc
          );

        if (updateInfo.changes !== 1) {
          throw new LeaseExpiredDuringCommitError(
            `Expected 1 row affected when completing job '${params.jobId}', got ${updateInfo.changes}`
          );
        }

        return true;
      });
    } catch (err) {
      if (err instanceof LeaseExpiredDuringCommitError) {
        return false;
      }
      throw err;
    }
  }

  /**
   * Extends a running job lease. Returns false when the lease was lost
   * (job requeued/completed by another worker or token mismatch).
   */
  public renewLease(params: {
    jobId: string;
    leaseToken: string;
    leaseExpiresAtUtc: string;
    nowUtc: string;
  }): boolean {
    const info = this.db
      .prepare(
        `UPDATE hydrographic_validation_jobs
         SET lease_expires_at_utc = ?,
             updated_at_utc = ?
         WHERE id = ? AND status = 'RUNNING' AND lease_token = ?`
      )
      .run(params.leaseExpiresAtUtc, params.nowUtc, params.jobId, params.leaseToken);
    return info.changes === 1;
  }

  private resultBelongsToJob(
    resultId: string,
    jobId: string,
    stationId: string
  ): boolean {
    const result = this.db
      .prepare('SELECT station_id, metadata FROM tide_validation_runs WHERE id = ?')
      .get(resultId) as { station_id: string; metadata: string } | undefined;
    if (!result) return false;
    if (result.station_id !== stationId) return false;

    let metadata: unknown;
    try {
      metadata = JSON.parse(result.metadata);
    } catch {
      return false;
    }

    if (metadata && typeof metadata === 'object') {
      const metadataJobId = (metadata as { jobId?: unknown }).jobId;
      if (metadataJobId !== undefined && metadataJobId !== null) {
        return metadataJobId === jobId;
      }
      // Legacy result rows predate the job association: only the deterministic
      // per-job id convention can prove ownership.
      return resultId === `val-${jobId}`;
    }

    return resultId === `val-${jobId}`;
  }

  public failJob(params: {
    jobId: string;
    leaseToken: string;
    errorCode: string;
    errorMessage: string;
    completedAtUtc: string;
  }): boolean {
    const info = this.db
      .prepare(
        `UPDATE hydrographic_validation_jobs
         SET status = 'FAILED',
             result_id = NULL,
             completed_at_utc = ?,
             updated_at_utc = ?,
             lease_token = NULL,
             worker_id = NULL,
             lease_expires_at_utc = NULL,
             error_code = ?,
             error_message = ?
         WHERE id = ? AND status = 'RUNNING' AND lease_token = ?`
      )
      .run(
        params.completedAtUtc,
        params.completedAtUtc,
        params.errorCode,
        params.errorMessage,
        params.jobId,
        params.leaseToken
      );
    return info.changes === 1;
  }

  public requeueJob(params: {
    jobId: string;
    leaseToken: string;
    updatedAtUtc: string;
  }): 'requeued' | 'failed' | 'lost' {
    const info = this.db
      .prepare(
        `UPDATE hydrographic_validation_jobs
         SET status = CASE WHEN attempts >= max_attempts THEN 'FAILED' ELSE 'QUEUED' END,
             result_id = NULL,
             completed_at_utc = CASE WHEN attempts >= max_attempts THEN ? ELSE NULL END,
             updated_at_utc = ?,
             lease_token = NULL,
             worker_id = NULL,
             lease_expires_at_utc = NULL,
             error_code = CASE WHEN attempts >= max_attempts THEN 'MAX_ATTEMPTS_EXCEEDED' ELSE NULL END,
             error_message = CASE WHEN attempts >= max_attempts THEN 'Maximum attempts exceeded' ELSE NULL END
         WHERE id = ? AND status = 'RUNNING' AND lease_token = ?`
      )
      .run(
        params.updatedAtUtc,
        params.updatedAtUtc,
        params.jobId,
        params.leaseToken
      );

    if (info.changes !== 1) return 'lost';

    const row = this.db
      .prepare('SELECT status FROM hydrographic_validation_jobs WHERE id = ?')
      .get(params.jobId) as { status: HydrographicValidationJobStatus };
    return row.status === 'QUEUED' ? 'requeued' : 'failed';
  }

  public recoverInterruptedJobs(params: {
    cutoffUtc: string;
    nowUtc: string;
    excludeJobIds?: string[];
  }): { requeued: number; failed: number; completed: number } {
    const excludeClause =
      params.excludeJobIds && params.excludeJobIds.length > 0
        ? `AND id NOT IN (${params.excludeJobIds.map(() => '?').join(', ')})`
        : '';
    const excludeParams = params.excludeJobIds ?? [];

    const interrupted = this.db
      .prepare(
        `SELECT * FROM hydrographic_validation_jobs
         WHERE status = 'RUNNING'
           AND (lease_expires_at_utc IS NULL OR lease_expires_at_utc < ?)
           ${excludeClause}
         ORDER BY lease_expires_at_utc ASC, id ASC`
      )
      .all(params.cutoffUtc, ...excludeParams) as ValidationJobRow[];

    let requeued = 0;
    let failed = 0;
    let completed = 0;

    this.runImmediate(() => {
      for (const row of interrupted) {
        const candidateResultId = row.result_id ?? `val-${row.id}`;
        if (this.resultBelongsToJob(candidateResultId, row.id, row.station_id)) {
          const info = this.db
            .prepare(
              `UPDATE hydrographic_validation_jobs
               SET status = 'SUCCEEDED',
                   result_id = ?,
                   completed_at_utc = ?,
                   updated_at_utc = ?,
                   lease_token = NULL,
                   worker_id = NULL,
                   lease_expires_at_utc = NULL,
                   error_code = NULL,
                   error_message = NULL
               WHERE id = ? AND status = 'RUNNING' AND lease_token = ?`
            )
            .run(candidateResultId, params.nowUtc, params.nowUtc, row.id, row.lease_token);
          if (info.changes === 1) {
            completed++;
            continue;
          }
          // The lease was handed over concurrently; the current owner resolves it.
          continue;
        }
        // A result row exists but does not belong to this job: drop the stale
        // association so the job is recomputed instead of inheriting foreign data.

        if (row.attempts >= row.max_attempts) {
          this.db
            .prepare(
              `UPDATE hydrographic_validation_jobs
               SET status = 'FAILED',
                   result_id = NULL,
                   completed_at_utc = ?,
                   updated_at_utc = ?,
                   lease_token = NULL,
                   worker_id = NULL,
                   lease_expires_at_utc = NULL,
                   error_code = 'MAX_ATTEMPTS_EXCEEDED',
                   error_message = 'Maximum attempts exceeded after interruption'
               WHERE id = ? AND status = 'RUNNING'`
            )
            .run(params.nowUtc, params.nowUtc, row.id);
          failed++;
          continue;
        }

        this.db
          .prepare(
            `UPDATE hydrographic_validation_jobs
             SET status = 'QUEUED',
                 result_id = NULL,
                 started_at_utc = NULL,
                 completed_at_utc = NULL,
                 updated_at_utc = ?,
                 lease_token = NULL,
                 worker_id = NULL,
                 lease_expires_at_utc = NULL,
                 error_code = NULL,
                 error_message = NULL
             WHERE id = ? AND status = 'RUNNING'`
          )
          .run(params.nowUtc, row.id);
        requeued++;
      }
    });

    return { requeued, failed, completed };
  }
}