# P0-03 Hydrographic Async Jobs Report

Initial SHA: 96a2ee66e20e63567508d0c6cf3ce7cb86ecff0d

Final SHA: 6d74da2b5376d0066b83d92a14fc4e3697e0bf7f (HEAD; working tree contains the Ticket 2 changes and is intentionally uncommitted; no commit/push/deploy performed)

## Modified files
- src/shutdown/operationTracker.ts (new)
- src/server.ts
- src/app.ts
- tests/serverShutdown.test.ts

Previously modified (Ticket 1, retained unchanged):
- src/services/hydrographic/validationJobWorker.ts
- src/services/hydrographic/empiricalValidationService.ts
- src/data/validationJobRepository.ts
- src/domain/tideValidationModels.ts
- src/routes/hydrographicRoutes.ts
- tests/hydrographicValidationJobWorker.test.ts (new)
- tests/hydrographicValidationProtection.test.ts
- tests/apiContractCompatibility.test.ts
- tests/hydrographicDataIntegrity.test.ts
- tests/authRbacIntegration.test.ts
- tests/tideValidationEngine.test.ts

## HTTP contract
`POST /api/v1/hydrographic/stations/:id/validate` returns `202` with `jobId`, `id` alias, `stationId`, `status: 'QUEUED'`, `statusUrl`, and `createdAtUtc`; it does not return a synchronous run. Poll `GET /api/v1/hydrographic/validation-jobs/:jobId`, then use `job.resultId` with `GET /api/v1/hydrographic/validations/:resultId`. Job IDs are UUIDs and result IDs follow `val-${job.id}`. Statuses are `QUEUED|RUNNING|SUCCEEDED|FAILED` with attempts/max-attempts, lease/worker metadata, and error code/message. `503` is returned when no worker is installed or the worker is not accepting jobs; `400` (Zod/workload), `404` (station/run), `401/43`, and `429` behavior is preserved. A single-bound request whose implied period (missing bound completed with `now`) exceeds 50,000 prediction points returns the legacy `400` before job creation.

## Shutdown (Ticket 1 + Ticket 2)

### Ticket 1 (crash recovery / worker) — unchanged
`HydrographicValidationJobWorker.stop()` waits for active jobs to reach a terminal state or acknowledge cancellation, with per-job `AbortController`, heartbeat `renewLease`, lease-loss abort/write-stop, and CAS lease/status fencing. `stop(timeoutMs?)` returns `{ idle, activeJobCount, jobIds }` and never reports idle while jobs remain active.

### Ticket 2 (HTTP shutdown safety) — new
`src/server.ts` `createGracefulShutdown()` now guarantees `closeDatabase()` is never called while a request handler or application operation susceptible to using SQLite may still be active.

#### Operation tracking mechanism (`src/shutdown/operationTracker.ts`)
A single `OperationTracker` instance is shared between the Express request-tracking middleware and the shutdown controller. It exposes:
- `beginOperation(): OperationHandle | null` — registers an operation likely to touch SQLite. Returns `null` (refusal) once `beginShutdown()` has been called. The returned handle must be released exactly once when the operation finishes; double release is a safe no-op.
- `beginShutdown()` — marks shutdown started; no new operation is admitted afterward.
- `waitForDrain(timeoutMs)` — resolves `'completed'` when the active count reaches 0, `'timeout'` otherwise.
- `getActiveCount()` / `isShuttingDown()` — observable state.

The Express middleware (registered in `src/app.ts` when `operationTracker` is provided) calls `beginOperation()` on every request and releases the handle on `res.finish`/`res.close`. Handlers that keep working after sending the response (e.g. deferred DB writes) must additionally call `tracker.beginOperation()` themselves and release it when done, so the response closing is not mistaken for handler termination.

#### Shutdown order (strict)
A. `tracker.beginShutdown()` — refuse new operations and new requests (503).
B. `stopWorker()` — stop and drain the hydrographic worker before touching HTTP/SQLite.
C. `server.close()` (+ `closeAllConnections()` on failure) — stop admitting HTTP and drain connections.
D. `tracker.waitForDrain(timeoutMs)` — wait for in-flight requests and tracked application DB operations to finish. A socket close / `closeAllConnections()` is NOT accepted as proof a handler completed.
E. Verify `workerIdle && !httpHadError && dbDrained && !startupTimedOut && activeCount === 0`.
F. `closeDatabase()` only if all guarantees are satisfied.
G. Otherwise leave SQLite open, log the refusal, and exit `1`.

#### Timeout / error behavior
If HTTP drainage or DB operation drainage exceeds the delay, or `server.close()` errors/fails, or startup times out, or the worker is not idle:
- an explicit error is logged;
- the process exits with code `1`;
- `closeDatabase()` is NOT called;
- `closeAllConnections()` is not considered proof of handler termination;
- the process must be stopped/restarted by the supervisor without premature SQLite closure.

The shutdown is idempotent: concurrent SIGTERM/SIGINT signals result in a single shutdown run.

## Tests / verification
Commands and results:
- `npx vitest run --testTimeout=20000 --reporter=dot` -> 46 files, 637 tests passed.
- `npx vitest run tests/serverShutdown.test.ts --testTimeout=20000 --reporter=dot` -> 29 tests passed.
- `npx tsc --noEmit` -> clean.
- `npm run build` -> clean.

No skipped/ignored/disabled or removed tests. No `// TODO`/`// FIXME`.

`tests/serverShutdown.test.ts` now demonstrates, with a real HTTP server and a real SQLite database:
- normal handler completion -> SQLite closes after the handler ends;
- async handler continuing after an await -> SQLite stays open during execution;
- client disconnect while handler keeps doing DB work -> SQLite not closed prematurely;
- several concurrent active requests -> SQLite closes only after all finish;
- HTTP timeout with active handler -> SQLite stays open;
- DB operation drain timeout -> SQLite stays open;
- `server.close()` error -> SQLite stays open;
- handler error -> operation counter released correctly (no double/deferred leak);
- no active handler/operation -> normal SQLite close;
- worker not idle -> SQLite close forbidden;
- concurrent SIGTERM/SIGINT -> idempotent shutdown;
- refusal of new operations after shutdown start; immediate drain when idle; drain waiting on active operations; drain timeout; double-release safety.

Tests verify event ordering and that SQLite cannot be used after close. No test merely validates `closeAllConnections()`.

## Limitations
- In-process worker and single SQLite database; no distributed lease/cluster coordination.
- If shutdown grace expires with active jobs or operations, SQLite is intentionally left open and the process exits `1`; the operator/supervisor must resolve and restart.
- Engine cancellation is cooperative at checkpoints; a provider call already in flight may complete until the next checkpoint.
- Job retries are capped by `maxAttempts`; long jobs rely on the lease heartbeat.
- API contract change: `POST /validate` is asynchronous `202` (was synchronous `200`); clients must poll.
- No commit/push/deploy performed.

## Verdict
Ticket 1 (worker crash recovery) retained. Ticket 2 (HTTP shutdown safety) implemented: operation tracking, strict shutdown order, refusal to close SQLite on timeout/error, idempotent signals, and 29 shutdown tests. Full suite, typecheck, and build are green. Ticket 2 is NOT declared complete; awaiting CTO review. No commit/push/deploy performed.
