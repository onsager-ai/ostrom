# Dedicated-service preparation

Phase 6 prepares a migration without changing deployment or write routing.

1. Treat `GET /v1/current-state` and `ostrom current state --json` as the read contract.
2. Request both implementations with the same `asOf` timestamp, then compare their canonical
   content with `compareCurrentState` in `src/platform/service-shadow.ts`.
3. Ignore observation timestamps only. Compare the revision and the full routing, decision,
   checkpoint, run, data-gap and entity-coverage fields. Differences are reported at field paths.
   `asOf` is an observation clock for the current projection. It does not reconstruct historical
   rows, so a shadow result is admissible only when both sides report the same revision.
4. Move reads first after a sustained zero-difference window with equal revisions.
5. Move all writes in one drained cutover window. Do not split writes by operation class across two
   SQLite stores. Keep the old implementation read-only for rollback, or proxy every write to one
   authoritative store.

The service should remain stateful and hosted while SQLite, ordered writes and audit history remain
requirements. Serverless is a later option if those guarantees can be demonstrated without adding a
new coordination store.
