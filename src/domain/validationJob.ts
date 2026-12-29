import { TideValidationOptions, TideValidationRun } from './tideValidationModels';

export interface ValidationJobLeaseContext {
  jobId: string;
  leaseToken: string;
  persistFencedResult: (validationRun: TideValidationRun) => boolean;
}

export type HydrographicValidationJobStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED';

export const HYDROGRAPHIC_VALIDATION_JOB_STATUSES: HydrographicValidationJobStatus[] = [
  'QUEUED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
];

export const DEFAULT_HYDROGRAPHIC_VALIDATION_JOB_MAX_ATTEMPTS = 3;
export const DEFAULT_HYDROGRAPHIC_VALIDATION_JOB_CONCURRENCY = 1;
export const MAX_SAFE_HYDROGRAPHIC_VALIDATION_JOB_CONCURRENCY = 4;

export interface HydrographicValidationJob {
  id: string;
  stationId: string;
  status: HydrographicValidationJobStatus;
  parameters: TideValidationOptions;
  resultId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempts: number;
  maxAttempts: number;
  createdAtUtc: string;
  startedAtUtc: string | null;
  completedAtUtc: string | null;
  updatedAtUtc: string;
  leaseExpiresAtUtc: string | null;
}

export interface ValidationJobRecord extends HydrographicValidationJob {
  leaseToken: string | null;
  workerId: string | null;
}

export interface ValidationJobListFilters {
  status?: HydrographicValidationJobStatus;
  stationId?: string;
}

export interface ValidationJobListPage {
  jobs: HydrographicValidationJob[];
  total: number;
  limit: number;
  offset: number;
}

export interface ValidationJobApiResponse {
  jobId: string;
  stationId: string;
  status: HydrographicValidationJobStatus;
  statusUrl: string;
  parameters: TideValidationOptions;
  createdAtUtc: string;
  startedAtUtc: string | null;
  completedAtUtc: string | null;
  updatedAtUtc: string;
  attempts: number;
  maxAttempts: number;
  resultId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface ValidationJobCreateResponse {
  jobId: string;
  stationId: string;
  status: Extract<HydrographicValidationJobStatus, 'QUEUED'>;
  statusUrl: string;
  createdAtUtc: string;
}

export interface ValidationJobListResponse {
  count: number;
  total: number;
  limit: number;
  offset: number;
  jobs: ValidationJobApiResponse[];
}

export function toValidationJobApi(job: HydrographicValidationJob): ValidationJobApiResponse {
  return {
    jobId: job.id,
    stationId: job.stationId,
    status: job.status,
    statusUrl: `/api/v1/hydrographic/validation-jobs/${job.id}`,
    parameters: job.parameters,
    createdAtUtc: job.createdAtUtc,
    startedAtUtc: job.startedAtUtc,
    completedAtUtc: job.completedAtUtc,
    updatedAtUtc: job.updatedAtUtc,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    resultId: job.resultId,
    errorCode: job.errorCode,
    errorMessage: job.errorMessage,
  };
}