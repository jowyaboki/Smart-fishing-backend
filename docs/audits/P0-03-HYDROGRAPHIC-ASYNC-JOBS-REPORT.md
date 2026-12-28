# P0-03 Hydrographic Async Jobs Report

Initial SHA: 86398b9d7ac98060eb999117cc6b8f99e842b965

Final SHA: 86398b9d7ac98060eb999117cc6b8f99e842b965 (HEAD; working tree contains the P0-03 changes and is intentionally uncommitted; no commit/push/deploy performed)

## Modified files
- src/services/hydrographic/validationJobWorker.ts
- src/services/hydrographic/empiricalValidationService.ts
- src/data/validationJobRepository.ts
- src/domain/tideValidationModels.ts
- src/routes/hydrographicRoutes.ts
- src/server.ts
- tests/hydrographicValidationJobWorker.test.ts (new)
- tests/hydrographicValidationProtection.test.ts
- tests/apiContractCompatibility.test.ts
- tests/hydrographicDataIntegrity.test.ts
- tests/authRbacIntegration.test.ts
- tests/tideValidationEngine.test.ts
- tests/serverShutdown.test.ts

## HTTP contract
`POST /api/v1/hydrographic/stations/:id/validate` returns `202` with `jobId`, `id` alias, `stationId`, `status: 'QUEUED'`, `statusUrl`, and `createdAtUtc`; it does not return a synchronous run. Poll `GET /api/v1/hydrographic/validation-jobs/:jobId`, then use `job.resultId` with `GET /api/v1/hydrographic/validations/:resultId`. Job IDs are UUIDs and result IDs follow `val-${job.id}`. Statuses are `QUEUED|RUNNING|SUCCEEDED|FAILED` with attempts/max-attempts, lease/worker metadata, and error code/message. `503` is returned when no worker is installed or the worker is not accepting jobs; `400` (Zod/workload), `404` (station/run), `401/403`, and `429` behavior is preserved. A single-bound request whose implied period (missing bound completed with `now`) exceeds 50,000 prediction points returns the legacy `400` before job creation.

## Shutdown defect (resolved)
`HydrographicValidationJobWorker.stop()` previously waited a bounded time and then abandoned active jobs, while `executeJob()` could still resolve and touch SQLite after `closeDatabase()`. The worker now has a per-job `AbortController`, heartbeat `renewLease` every `max(50, leaseMs/3)`, lease-loss abort/write-stop, and fencing via CAS lease token/status. `stop(timeoutMs?)` aborts active jobs, waits the grace period, and returns `{ idle, activeJobCount, jobIds }`; it never reports idle while jobs remain active. `src/server.ts` shutdown order is: wait startup (timeout) -> `stopWorker()` -> close HTTP -> `closeDatabase()` only if the worker is idle; it exits `1` on timeout/error/non-idle and logs the refusal. Non-idle shutdown intentionally leaves SQLite open. Startup failure closes the DB and rethrows.

## Strategy / correctness
- Idempotent success: `completeJobSuccessIfResultExists` is transactional, CAS-guarded by `RUNNING` + lease token, and association-checked (station match; `metadata.jobId` when present must equal the job id; absent only the deterministic `val-${job.id}` convention). Recovery uses the row lease token, skips lease handoff, requeues/recomputes when the associated result belongs to another job, and marks an existing associated result `SUCCEEDED` without duplication.
- Cancellation: the engine checks the signal before work/after option validation/before `getStation`/`getObservations`, at the top/middle of loops, after each provider await, and before `repo.saveValidationRun`; it throws `signal.reason` when it is an `Error`, otherwise `ValidationJobCancelledError`. The worker finalizes after cancellation using the known result only and does not fall back to a stale `val-${job.id}` when the engine threw.
- Lease/fencing: `renewLease` is CAS on `RUNNING` + lease token; heartbeat renewal/loss and takeover requeue/recompute are covered by tests.
- Observation acceptance: only `qualityTier==='observed'`, `dataStatus==='observation'`, non-simulated provenance, non-simulated fallback, coordinates within 0.1 degrees, datum match, and unit conversion within 0.005 m are valid. The engine succeeds with zero observations (saves `NOT_VERIFIED`), so lifecycle tests seed observed rows to exercise provider calls and cancellation.

## Tests / verification
Commands and results:
- `npx vitest run --testTimeout=20000 --reporter=dot` -> 46 files, 621 tests passed.
- `npx vitest run tests/hydrographicValidationJobWorker.test.ts tests/hydrographicValidationProtection.test.ts tests/apiContractCompatibility.test.ts tests/hydrographicDataIntegrity.test.ts tests/authRbacIntegration.test.ts tests/tideValidationEngine.test.ts tests/serverShutdown.test.ts --testTimeout=20000 --reporter=dot` -> 7 files, 103 tests passed.
- `npx tsc --noEmit` -> clean.
- `npm run build` -> clean.

No skipped/ignored tests, no masked failures, no added `// TODO`/`// FIXME`. The new worker suite has 12 tests covering cancellation during calculation, cancellation during an async provider wait, gated completion-before-cancel, recovery with and without a result, foreign-result rejection, lost-lease takeover, concurrent workers, no SQLite access after `closeDatabase` once idle, and HTTP `202`/`503`/shutting-down behavior.

## Limitations
- In-process worker and single SQLite database; no distributed lease/cluster coordination.
- If shutdown grace expires with active jobs, `stop()` reports non-idle, SQLite is intentionally left open, and the process exits `1`; the operator must resolve/restart. This is a documented limitation.
- Engine cancellation is cooperative at checkpoints; a provider call already in flight may complete until the next checkpoint.
- Job retries are capped by `maxAttempts`; long jobs rely on the lease heartbeat.
- API contract change: `POST /validate` is asynchronous `202` (was synchronous `200`); clients must poll. Historical tests were adapted.
- No commit/push/deploy performed.

## Verdict
P0-03 implementation, tests, shutdown wiring, and audit report are complete; full suite, typecheck, and build are green. Awaiting CTO review. No commit/push/deploy.