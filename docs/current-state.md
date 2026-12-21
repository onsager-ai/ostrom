# Current-state model

This is the first implementation slice for the control-plane cleanup. It deliberately keeps the
existing tables and treats them as evidence sources.

## Phase 0 invariants

- A lane is an organizational workstream.
- An agent is an execution identity.
- A run is one execution attempt and its latest observed source state.
- A decision is authorization or direction.
- A checkpoint is evidence of a meaningful state change.
- Delivery records do not define business state.
- Active operational reads exclude paused and archived lanes by default.
- Missing or stale source evidence is reported as a gap. It is never treated as success.

## Phase 1 and 2 implementation

`src/platform/current-state.ts` provides the first canonical read helpers.

- `listEffectiveDecisions` excludes rejected, retracted, expired and superseded records.
- `listEffectiveDecisions` includes only pending, approved and deferred decisions attached to an
  active lane or the explicit global bucket. Resolved decisions are historical.
- `listCurrentCheckpoints` returns one latest checkpoint for each active lane and checkpoint kind
  through a windowed SQL query, without a global row cap.
- `readCurrentStateAudit` combines active lanes, effective decisions, active runs and current
  checkpoints without changing the historical tables.
- `GET /v1/current-state` exposes the audit through the existing authenticated read boundary.
- `asOf=ISO_TIMESTAMP` lets local and service readers use the same clock during shadow comparison.
- `revision` is a deterministic SHA-256 fingerprint of the current projection. It lets shadow
  readers reject a comparison when the two stores do not describe the same snapshot.
- `ostrom current state --json` emits the complete projection. It is exempt from the CLI's ordinary
  20 KiB read cap because truncation would make a shadow comparison unsafe.
- Global decisions and runs without an active lane are returned in explicit buckets.

The existing history endpoints remain available. A later API revision can make these projections
the default once callers have migrated to the current-state contract.

The response is versioned as `ostrom.current-state/v1`. `asOf` controls the observation clock and
does not reconstruct historical rows. Permission labels remain internal
implementation details. The API-facing model is a tier, a binding and an operation.

## Phase 3 data-gap decision

The audit reports whether the existing model can express three possible entities.

- `work_item` is currently not represented. The audit reports active runs and lanes with multiple
  active runs as evidence for whether lane-plus-run is becoming ambiguous.
- `assignment` is currently inferred from lane ownership and agent membership.
- `run_event` is currently not represented. `run` stores only its latest state, so source history
  cannot be reconstructed from the table alone.

No new table is justified by this phase alone. Add `work_item` or `assignment` only when the audit
shows an active relationship that cannot be represented unambiguously by the existing records.
Add `run_event` only when a demonstrated incident requires source observation history for recovery
or audit.
