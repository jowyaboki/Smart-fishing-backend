# P0-03 Hydrographic Async Jobs Report

Initial SHA: 2da730c3dd9ca670e859dc59df2a9ab2ffe2b10e

Final SHA: (pending commit)

## Modified files
- src/services/hydrographic/validationJobWorker.ts

## Shutdown defect
HydrographicValidationJobWorker.stop() waited a bounded time then abandoned active jobs, but executeJob() could still resolve afterwards and touch SQLite after closeDatabase(). Added stopped guards before repo writes.

## Strategy
Cooperative shutdown flag: executeJob returns without DB access when stopped. Engine lacks cancellation; result may still be persisted during calculation; documented limit.

## Association job/result
result.id = val-${job.id}; completeJobSuccessIfResultExists verifies row existence.

## Tests
Partial adaptation pending; full suite not yet green.

## Reserves
Test injection of worker pending; not all historical tests adapted.