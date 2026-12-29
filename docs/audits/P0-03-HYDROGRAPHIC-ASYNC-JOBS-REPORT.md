# P0-03 Hydrographic Async Jobs Report

Initial SHA: 96a2ee66e20e63567508d0c6cf3ce7cb86ecff0d

Ticket 2 commit (GitHub origin/main verified via git): 2d3262db9fa3352d27c2f988a2cf0e2dea9ae69d — "feat(shutdown): implement operation tracking for safe database shutdown". The Ticket 2 changes ARE committed and pushed at 2d3262d (later superseded by R1 at 40b4969). The working tree was clean at that commit before the corrective work below.

Corrective task P0-03 R1 commit: 40b4969bccad44cd241c78196d2be683af2ba7b3 — "refactor(app): enhance operation tracking integration and testability". Committed and pushed; origin/main == local HEAD == 40b4969 (verified via git). The working tree at 40b4969 was clean before the follow-up hardening below.

Follow-up corrective hardening (P0-03 R1 hardening): applies the fail-closed behavior when no tracker is present, adds 3 integration tests (11-13, for a total of 13), and corrects this report. These changes remain UNCOMMITTED in the working tree (this environment's working tree) awaiting CTO review; no commit or push was performed for them. GitHub origin/main remains at 40b4969.

## Modified files
Ticket 2 (committed in 2d3262d, origin/main verified):
- src/shutdown/operationTracker.ts (new)
- src/server.ts
- src/app.ts
- tests/serverShutdown.test.ts

Corrective task P0-03 R1 (committed in 40b4969, origin/main verified):
- src/shutdown/operationTracker.ts — added the Express `Request` augmentation (`req.operationTracker`) and the `runTrackedOperation(req, operation)` helper for explicitly deferred DB work (handle released in a finally; the operation is refused without execution when the shutdown has already begun).
- src/app.ts — the request-tracking middleware now exposes the injected tracker on `req.operationTracker` and fails closed (503) if `beginOperation()` throws; new optional `configureApp` hook, invoked after the standard route registrations and before the 404 handler, allows integration tests to register routes that traverse the real tracking middleware.
- tests/appOperationTracking.test.ts (new) — 10 real `createApp()` middleware integration tests.
- docs/audits/P0-03-HYDROGRAPHIC-ASYNC-JOBS-REPORT.md — report documentation updates.

Follow-up corrective hardening (uncommitted working-tree changes in this environment, awaiting CTO review):
- src/shutdown/operationTracker.ts — `runTrackedOperation()` now fails closed when `req.operationTracker` is absent: the operation is NOT executed and the outcome is `{ ran: false, reason: 'untracked' }`. The `TrackedOperationOutcome` union is extended with the `'untracked'` reason; the `'shutdown'` refusal path, `finally` release, and unmasked error propagation are unchanged.
- tests/appOperationTracking.test.ts — 3 additional integration tests (11-13) covering the untracked refusal, the shutdown refusal outcome, and error propagation with handle release; total 13 tests in the file.
- docs/audits/P0-03-HYDROGRAPHIC-ASYNC-JOBS-REPORT.md — this correction (SHAs, git-state claims, test counts, mechanism description, 401/43 typo fixed).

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
`POST /api/v1/hydrographic/stations/:id/validate` returns `202` with `jobId`, `id` alias, `stationId`, `status: 'QUEUED'`, `statusUrl`, and `createdAtUtc`; it does not return a synchronous run. Poll `GET /api/v1/hydrographic/validation-jobs/:jobId`, then use `job.resultId` with `GET /api/v1/hydrographic/validations/:resultId`. Job IDs are UUIDs and result IDs follow `val-${job.id}`. Statuses are `QUEUED|RUNNING|SUCCEEDED|FAILED` with attempts/max-attempts, lease/worker metadata, and error code/message. `503` is returned when no worker is installed or the worker is not accepting jobs; `400` (Zod/workload), `404` (station/run), `401` and `403`, and `429` behavior is preserved. A single-bound request whose implied period (missing bound completed with `now`) exceeds 50,000 prediction points returns the legacy `400` before job creation.

## Execution path trace (TASK 1 findings)

Inspected: `src/app.ts`, `src/server.ts`, `src/routes/*.ts`, `src/services/**`, `src/shutdown/operationTracker.ts`, `tests/serverShutdown.test.ts`.

- `src/routes/` — all handlers complete their SQLite work (better-sqlite3 synchronous `db.prepare(...).get/all/run` via the services: `authService`, `sessionService`, `journalService`, `encyclopediaService`, `hydrographicService`/`validationJobRepository`) before sending the HTTP response, or `await` an external async provider (marine forecast/tides) and respond afterwards. No production route currently continues DB work after sending the response.
- `src/services/` — no fire-and-forget / deferred SQLite access found. `BoundedMarineCache` and `RequestDeduplicator` are in-memory only.
- Background SQLite consumer: `HydrographicValidationJobWorker` (background poll loop executing validation jobs against the repositories/engine). It is drained by `stopWorker()` in shutdown step B (before HTTP/SQLite), not by the operation tracker, and its cancellation/lease/recovery logic is unchanged by this correction.
- `src/app.ts` — the tracking middleware automatically covers every request until `res.finish`/`res.close`; it did NOT expose the injected tracker to handlers, so post-response work had no accessible tracking mechanism. That was the integration gap corrected by P0-03 R1.
- `tests/serverShutdown.test.ts` — the Ticket 2 tests used raw `http.createServer()` handlers that manually called `tracker.beginOperation()`, so the real `createApp()` middleware was never exercised.

The corrected mechanism (below) covers both cases: request-scoped operations are tracked by the middleware, and explicitly deferred post-response DB work is tracked via `runTrackedOperation(req, ...)` using the injected tracker exposed on the request.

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

The Express middleware (registered in `src/app.ts` when `operationTracker` is provided) calls `beginOperation()` on every request, exposes the tracker on `req.operationTracker`, and releases the request handle on `res.finish`/`res.close`. If `beginOperation()` throws, the request is refused with 503 before any handler runs (fail closed, no false zero active count). Handlers that keep working after sending the response register a separate tracked operation via `runTrackedOperation(req, ...)` and release it in a finally block, so a response close is never mistaken for handler termination. `runTrackedOperation()` fails closed when `req.operationTracker` is absent: the operation is NOT executed and the outcome is `{ ran: false, reason: 'untracked' }`; when the tracker is draining it returns `{ ran: false, reason: 'shutdown' }`. Handlers that call `beginOperation()` when `beginShutdown()` has already been called receive `null` (refusal) — new operations are forbidden during shutdown.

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

Commands and results (corrective task P0-03 R1):
- `npx vitest run --testTimeout=20000 --reporter=dot` -> 47 files, 650 tests passed (including the 13 new `createApp()` integration tests).
- `npx vitest run tests/appOperationTracking.test.ts --testTimeout=20000 --reporter=verbose` -> 13 tests passed.
- `npx vitest run tests/serverShutdown.test.ts --testTimeout=20000 --reporter=dot` -> 29 tests passed (unchanged).
- `npx tsc --noEmit` -> clean.
- `npm run build` -> clean.

No skipped/ignored/disabled or removed tests. No `// TODO`/`// FIXME`.

`tests/appOperationTracking.test.ts` (new, P0-03 R1) drives the REAL `createApp()` middleware (no hand-rolled HTTP handlers) with the real `OperationTracker` and a real in-memory SQLite database:

1. a normal DB-backed HTTP request is tracked (active count 1 while the handler performs SQLite work; tracker exposed on `req.operationTracker`);
2. shutdown begins while a request is active -> SQLite stays open, the request completes, exit 0;
3. new requests are rejected with 503 after shutdown begins;
4. a handler that continues async work after response completion remains tracked until its work finishes;
5. a deferred DB operation remains tracked until completion (SQLite refused close until it finished);
6. client disconnect does not release a still-active DB operation (request handle released on close; deferred op survives);
7. SQLite is not closed while a tracked operation remains active and closes after the drain;
8. SQLite closes normally after all operations drain;
9. a tracking exception fails closed (503, handler never executed, no false zero active count);
10. `createApp()` without a tracker is unaffected;
11. `runTrackedOperation()` fails closed when no tracker is present -> outcome `{ ran: false, reason: 'untracked' }`, operation not executed;
12. after `tracker.beginShutdown()` -> outcome `{ ran: false, reason: 'shutdown' }`, no execution, `getActiveCount()` stays 0;
13. operation rejects -> rejection carries original error, `tracker.getActiveCount()` returns to 0, no unhandled rejection.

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
- GitHub state vs. AI Studio working-tree state (P0-03 R1): GitHub `origin/main` == local HEAD == `40b4969bccad44cd241c78196d2be683af2ba7b3` (corrective R1 commit present and verified; supersedes Ticket 2 at `2d3262db9fa3352d27c2f988a2cf0e2dea9ae69d`). The working tree at R1 was clean; the follow-up corrective hardening (fail-closed `untracked` branch, integration tests 11-13, and this report correction) remains UNCOMMITTED in this environment's working tree awaiting CTO review; no commit or push was performed for it.
## Verdict

Ticket 1 (worker crash recovery) retained. Ticket 2 (HTTP shutdown safety) implemented: operation tracking, strict shutdown order, refusal to close SQLite on timeout/error, idempotent signals, and 29 shutdown tests; committed and pushed as `2d3262d` (origin/main verified). Corrective task P0-03 R1 (commit `40b4969bccad44cd241c78196d2be683af2ba7b3`) closed the integration gap: the injected tracker is now exposed to handlers on `req.operationTracker`, deferred post-response DB work is tracked through `runTrackedOperation()` until actual completion, tracking failures fail closed (absent tracker -> `{ ran: false, reason: 'untracked' }`; shutdown in progress -> `{ ran: false, reason: 'shutdown' }`), and the real `createApp()` middleware is covered by 13 dedicated integration tests (up from 10). Full suite (47 files / 650 tests), typecheck, and build are green. P0-03 is NOT declared closed; awaiting CTO review. The R1 commit at `40b4969` includes the original corrective work; the follow-up hardening (`untracked` branch, tests 11-13, this report correction) remains uncommitted in the working tree, awaiting CTO review, with no commit or push performed.
