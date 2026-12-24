# Current-state model

This is the first implementation slice for the control-plane cleanup. It deliberately keeps the
existing tables and treats them as evidence sources.

## Phase 0 invariants

- A lane is an organizational workstream.
- An agent is an execution identity.
- A live run describes current harness activity. Semon owns attempt history.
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
- Adding a settled run to history leaves the current projection and revision unchanged. Settling
  a live run removes it from the projection and changes the revision.
- `ostrom current state --json` emits the complete projection. It is exempt from the CLI's ordinary
  20 KiB read cap because truncation would make a shadow comparison unsafe.
- Global decisions and runs without an active lane are returned in explicit buckets.

The existing run endpoint remains available for compatibility. See the
[history query and scope](platform.md#live-execution-and-history). Compare
revisions only between readers using the same projection contract. The change
to entity counts changes the revision even for identical source data when the
two readers run different versions.

The response is versioned as `ostrom.current-state/v1`. `asOf` controls the observation clock and
does not reconstruct historical rows. Permission labels remain internal
implementation details. The API-facing model is a tier, a binding and an operation.

## Entity coverage

The v1 audit retains `entityCoverage.workItem`, `entityCoverage.assignment` and
`entityCoverage.runEvent`. For each, `represented: false` and `observedCount: 0` mean the
projection models no records of that entity type. Zero describes coverage in this projection.

- Use `activeRunCount` and each lane's `activeRuns` to see live executions. Work items have no
  explicit representation in the current projection.
- Lane ownership and agent membership describe accountability. The projection has no explicit
  assignment records.
- Semon owns execution history and attributed usage. Ostrom reads the latest observed state of
  active runs from its own store without depending on Semon for the live projection.

No new table is justified by this phase alone. Add `work_item` or `assignment` only when the audit
shows an active relationship that cannot be represented unambiguously by the existing records.
