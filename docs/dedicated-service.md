# Dedicated-service preparation

Phase 6 prepares a migration without changing deployment or write routing.

1. Treat `GET /v1/current-state` and `ostrom current state --json` as the read contract.
2. Request both implementations with the same `asOf` timestamp, then compare their canonical
   content with `compareCurrentState` in `src/platform/service-shadow.ts`.
3. Ignore observation timestamps only. Compare the full routing, decision, checkpoint, run, data
   gap and entity-coverage fields. Differences are reported at field paths.
4. Move reads first after a sustained zero-difference window.
5. Move writes by operation class only after read parity, with the local implementation retained as
   rollback.

The service should remain stateful and hosted while SQLite, ordered writes and audit history remain
requirements. Serverless is a later option if those guarantees can be demonstrated without adding a
new coordination store.
