# P0-03 Hydrographic Async Jobs Report

Initial SHA: 96a2ee66e20e63567508d0c6cf3ce7cb86ecff0d

Ticket 2 commit (GitHub `origin/main` verified via git): `2d3262db9fa3352d27c2f988a2cf0e2dea9ae69d` — "feat(shutdown): implement operation tracking for safe database shutdown". Present in GitHub history.

Corrective task P0-03 R1 commit (GitHub `origin/main` verified via git): `40b4969bccad44cd241c78196d2be683af2ba7b3` — "refactor(app): enhance operation tracking integration and testability". Present in GitHub history.

Follow-up corrective hardening commit (GitHub `origin/main` verified via git): `0111a9dd2596df671c888e89417e1281620a00d2` — "fix(shutdown): enforce fail-closed behavior in operation tracking". Present in GitHub history (`origin/main` == `0111a9d`); all three steps (`2d3262d`, `40b4969`, `0111a9d`) are in GitHub history.

Corrective task P0-03 R3.4 (local working-tree changes against `HEAD` `89e599c`, uncommitted awaiting review): enforces strict fail-closed refusal in `runDetachedTrackedOperation()` when `req.operationTracker` is absent or shutdown has started (no `operation()`, `onOutcome()`, `onError()`, or `onCallbackError()` executed), with tests 25-26. No commit or push performed.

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

Follow-up corrective hardening (committed in `0111a9d`, GitHub `origin/main` verified):
- src/shutdown/operationTracker.ts — `runTrackedOperation()` fails closed when `req.operationTracker` is absent: the operation is NOT executed and the outcome is `{ ran: false, reason: 'untracked' }`. The `TrackedOperationOutcome` union is extended with the `'untracked'` reason; the `'shutdown'` refusal path, `finally` release, and unmasked error propagation are unchanged.
- tests/appOperationTracking.test.ts — 3 additional integration tests (11-13) covering the untracked refusal, the shutdown refusal outcome, and error propagation with handle release; total 13 tests in the file.
- docs/audits/P0-03-HYDROGRAPHIC-ASYNC-JOBS-REPORT.md — report documentation updates.

Corrective task P0-03 R3.4 (local working-tree changes against `89e599c`, uncommitted):
- src/shutdown/operationTracker.ts — `runDetachedTrackedOperation()` no longer invokes `onOutcome` (nor `operation()`, `onError()`, or `onCallbackError()`) when `req.operationTracker` is absent or `beginOperation()` returns `null` during shutdown, preventing any untracked async callback work.
- tests/appOperationTracking.test.ts — adds tests 25-26 verifying strict fail-closed refusal for `runDetachedTrackedOperation()` when the tracker is absent (25) or shutdown has started (26), while keeping tests 1-24 (including concurrent shutdown tests 22-24) intact.
- docs/audits/P0-03-HYDROGRAPHIC-ASYNC-JOBS-REPORT.md — documents the R3.4 strict fail-closed refusal behavior and tests 25-26.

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

Commands and results (corrective task P0-03 R3.4):
- `npx vitest run --testTimeout=20000 --reporter=dot` -> 47 files, 663 tests passed (including the 26 `createApp()` integration tests).
- `npx vitest run tests/appOperationTracking.test.ts --testTimeout=20000 --reporter=verbose` -> 26 tests passed.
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
13. operation rejects -> rejection carries original error, `tracker.getActiveCount()` returns to 0, no unhandled rejection;
14. post-response deferred operation via `runDetachedTrackedOperation()` rejects -> `onError` receives original error, `onOutcome` is not called, `tracker.getActiveCount()` returns to 0, no unhandled rejection, and SQLite closes cleanly;
15. `onError` throws synchronously -> original error preserved, `onOutcome` not called, secondary error reported to `onCallbackError`, no unhandled rejection, `getActiveCount()` 0, SQLite closes;
16. `onError` returns a Promise that rejects after delay -> original error preserved, `onOutcome` not called, secondary error reported to `onCallbackError`, no unhandled rejection, `getActiveCount()` 0, SQLite closes;
17. `onOutcome` throws synchronously -> `onError` not called, secondary error reported to `onCallbackError`, no unhandled rejection, `getActiveCount()` 0, SQLite closes;
18. `onOutcome` returns a Promise that rejects after delay -> `onError` not called, secondary error reported via default `console.error`, no unhandled rejection, `getActiveCount()` 0, SQLite closes;
19. `onCallbackError` throws synchronously -> initial secondary error preserved and reporter error logged via `console.error`, no unhandled rejection, `getActiveCount()` 0, SQLite closes;
20. `onCallbackError` returns an immediately rejected Promise -> initial secondary error preserved and reporter error logged via `console.error`, no unhandled rejection, `getActiveCount()` 0, SQLite closes;
21. `onCallbackError` returns a Promise that rejects after `await` -> initial secondary error preserved and reporter error logged via `console.error`, no unhandled rejection, `getActiveCount()` 0, SQLite closes;
22. (TEST A) async `onOutcome` waiting on a gate during shutdown -> `getActiveCount()` stays 1 and SQLite stays open until gate resolves, then drains and closes;
23. (TEST B) async `onError` waiting on a gate during shutdown -> `getActiveCount()` stays 1 and SQLite stays open until gate resolves, then drains and closes;
24. (TEST C) async `onCallbackError` waiting on a gate during shutdown -> `getActiveCount()` stays 1 and SQLite stays open until gate resolves, no unhandled rejection, then drains and closes;
25. `runDetachedTrackedOperation()` when tracker is absent -> `operation()`, `onOutcome()`, `onError()`, and `onCallbackError()` are not executed, no unhandled rejection;
26. `runDetachedTrackedOperation()` when shutdown has started -> `operation()`, `onOutcome()`, `onError()`, and `onCallbackError()` are not executed, `getActiveCount()` stays 0, no unhandled rejection.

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
- GitHub state vs. local working-tree state (P0-03 R3.4): Prior steps `2d3262d`, `40b4969`, `0111a9d`, `d40c30f`, `35dd37a`, `ed791b2`, and `89e599c` are committed (`HEAD == main == origin/main == 89e599c28ad28ff79ade9e68273d8fcdeab50c79`). The R3.4 changes (`runDetachedTrackedOperation()` strict fail-closed callback refusal on `'untracked'`/`'shutdown'`, tests 25-26, and this report update) remain uncommitted in the local working tree awaiting review; no commit or push was performed.
## Verdict

Ticket 1 (worker crash recovery) retained. Ticket 2 (`2d3262d`), R1 (`40b4969`), Hardening (`0111a9d`), R3 (`d40c30f`), R3.1 (`35dd37a`), R3.2 (`ed791b2`), and R3.3 (`89e599c`) are committed. Corrective task P0-03 R3.4 (uncommitted in the local working tree) enforces strict fail-closed refusal on `runDetachedTrackedOperation()` when the tracker is absent or shutdown has started (no `operation()`, `onOutcome()`, `onError()`, or `onCallbackError()` executed), covered by 26 integration tests in `tests/appOperationTracking.test.ts`. Full suite (47 files / 663 tests), typecheck, and build are green. P0-03 is NOT declared closed; awaiting CTO review.
