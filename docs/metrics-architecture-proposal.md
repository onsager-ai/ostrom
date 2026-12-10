# Dashboard metrics architecture

**Draft for architecture and owner review, 2026-12-10.** The first slice uses seeded API data.
The decisions at the end cover the contract, storage, and permission to use live sources.

## Start from Analytics

[Cost, Delivery, and Adoption](dashboard.md#analytics) already answer different parts of the same
questions. Cost has exact metered spend, pricing coverage, selected windows, and source freshness.
Delivery shows verified delivery and change flow. Adoption has product snapshots, traffic,
publications, and blog views. Home has small delivery and cost charts, Quality has elapsed-time
summaries, and System already reads optional host metrics. Preserve those views and their
definitions during migration. Introduce total cost as a separately named metric with its own
coverage, so the exact metered figure keeps its meaning.

Use one versioned connector contract to read observations and one versioned metric-definition
contract to calculate and display them. Local Ostrom data and provider data both enter through
those contracts. The connector reader validates observations, the query service resolves the
registered metric definitions, and the dashboard renders the result. A chart selects metric IDs,
time grain, supported breakdowns, and an evidence view. New metrics that use existing field
types and aggregations need only definitions and chart declarations. A new provider that
publishes an existing observation schema needs a connector registration and field mapping.

The [PWA gate](../scripts/pwa-gate/run.sh) already separates the seeded API used by Duhem from the
sanitized recording used for comparisons. Extend the [seeded API layout](../scripts/pwa-gate/seed.ts)
for contract and display evidence. Reuse the current Cost, Delivery, and Adoption shapes as parity
references. The examples below are synthetic public data.

## Connector contract

Proposed `ostrom.metrics.connector/v1` covers both an in-process reader and a separately deployed
adapter. Each source stream also declares its own record schema and version. Provider-specific
conversion happens at the adapter. Every adapter returns the same typed envelope.

| Part | Proposed v1 fields and behavior |
| --- | --- |
| Registration | Stable connector ID and configured instance ID, source owner, allowed stream/schema versions, dimension and unit mappings, supported history and granularity, cadence, freshness limit, and a reference to the credential binding. The operator registers permitted endpoints and scopes. A definition can reference a registered stream. |
| Auth | Local readers use the existing service's read scope. Network readers use a scoped read credential from the service's credential file or secret mount, restricted to its service identity (for a local file, mode `0600`). Configuration carries references only. Use TLS and authorization headers for remote pull. Keep token values out of environment variables, URLs, fixtures, logs, and records. A metrics credential confers no dashboard, intake, or source-write authority. |
| Request and page | Read by stream, half-open UTC bounds `[from,to)`, and optional opaque page cursor. Return schema version, records, next cursor, snapshot ID, source watermark `asOf`, generated time, covered ranges, gaps/reasons, and the bounded backfill horizon. Every page uses the same snapshot. The reader records its poll time separately. |
| Observation | Stable source key, source revision, optional tombstone, time instant or interval, typed fields, units and temporality, canonical dimensions, and access-scoped evidence reference. Amounts retain currency and valuation basis. Source IDs and timestamps come from the source. Unavailable fields carry a reason and have no numeric value. |
| Identity and revisions | Upsert by configured instance + stream + stable source key. An event uses its provider ID. A bucket uses the provider's stable series key and its original time bounds. A billing allocation uses the charge ID and allocation date. Keep revision and value out of the identity. A replay of a revision is a no-op, a newer revision supersedes it, an older revision cannot overwrite it, and a conflicting payload for the same revision fails validation. An explicit tombstone removes the observation from current results. For a correction to a key-defining field, the source withdraws the old key and supplies the replacement. |
| Schedule and recovery | Proposed start: use each published source's cadence and watermark (for example five minutes for canonical Semon spend), daily for adoption and billing, and existing monitoring cadence for optional Prometheus. Serialize polls per instance/stream. Resume an interrupted snapshot or reread its bounded range. Advance the durable cursor/watermark only after a complete validated batch is visible. Reprocess affected rollups after corrections. An omitted interval is missing coverage unless the stream explicitly attests to its completeness. |
| Health and replay | Report last attempt/success, last complete watermark, age against source limit, covered ranges, lag, rejected records/schema errors, and whether a query is using a prior snapshot. Replays use pinned source snapshots and definition revisions. Keep the last valid view on a rejected batch and report the error. Keep replay within configured bounds and scoped to that connector. |
| Transport | Start with an in-process reader and scoped HTTPS JSON pull from owner-published sources, with bounded pagination. PromQL runs in its adapter when configured. A later push transport would need a separate decision on sender authentication, allowed streams, and acknowledgement/replay semantics. |

Map time, lane, product, model, harness, and host (the UI-29 dimensions) through the stream's
declared fields or an explicit historical mapping with a revision. Use stable lane/product/host
IDs and canonical model/harness IDs. Keep historical attribution at observation time. If a
dimension applies and the mapping is absent or ambiguous, retain an **Unknown** bucket. If the
concept does not apply at that grain, mark it **Unsupported** and explain it in the breakdown
selector. Report matched and eligible record counts or interval durations for each applicable
dimension, including combinations. Recompute coverage after filtering. Keep source-specific
labels on an allowlist to bound cardinality and prevent exposing private IDs as chart labels.

## Metric definitions and query results

Propose strict versioned YAML for authored definitions and schema-validated JSON for transport.
[AWB #390](https://github.com/onsager-ai/agent-workbench/pull/390) specifies strict YAML,
independent schema versioning, canonical snapshot hashing, and retaining the last valid snapshot
in its proposed organization-pack format. Adopt those practices and stable namespaced IDs.
Metric definitions have their own schema and typed operations. AWB's policy actions, matching,
authority, and rule evaluator have a different purpose. The merged proposal does not establish
parser compatibility.

The loader rejects unknown fields, duplicate keys or IDs, ambiguous YAML constructs, invalid
field references and units, circular metric references, and incompatible breakdowns. Validate
declared chart options against their metrics. Normalize the typed definitions and pin their hash
with the input revisions used for each result. Keep source locations for validation errors.
Add only the operations needed here: typed field projection, allowed filters, count/distinct
count, sum, latest, delta/reset-aware increase, duration, percentiles, compatible sums, and
ratios of aggregates. Interval reconciliation and billing allocation have typed source semantics.
YAML carries parameters and references to those operations.

```yaml
schema: ostrom.metrics.definitions/v1
metrics:
  - id: output.verified_goals
    source: ostrom.goal_verification/v1
    valueField: goal_id
    timeField: verified_at
    aggregation: count_distinct
    filter: {outcome: verified}
    unit: goal
    dimensions: [time, lane, product]
    freshness: {watermark: source, maxAge: PT1H}
    coverage: {partial: show_with_reason, missing: gap}
  - id: cost.total_per_verified_goal
    aggregation: ratio
    numerator: cost.total_usd
    denominator: output.verified_goals
    unit: USD/goal
    dimensions: [time]
    freshness: {watermark: oldest_required_input}
    coverage: {partial: show_components, missing: gap, zeroDenominator: gap}
charts:
  - id: cost.goal_efficiency
    series: [cost.total_per_verified_goal]
    kind: line
    grains: [day, week]
    breakdowns: [time]
    drillIn: components
```

Use the same ratio operation for owner interactions per verified goal. Resolve both operands
in the same cohort, requested time window, and dimension slice, then divide their aggregates.
Recompute at each grain. Coverage, evidence, and freshness follow both operands. A complete
zero denominator yields an undefined ratio with a reason. Missing inputs leave a gap and show
available components. A partial lower bound may be labeled when justified. Cross-source
breakdowns require comparable scope and an agreed allocation rule. A time-only cost/goal
definition can still link to independently labeled spend slices and verified goal evidence.

A query returns bucket bounds and timezone, values and units, aggregate parts, active definition
hash, source watermarks, state and cause, and bounded evidence pointers. `zero` requires complete
source coverage and a measured zero or a proven empty event set. `partial` indicates known gaps.
`missing` means no usable value. Freshness is independent: a previously complete value can be
`stale`. Calendar buckets use the requested zone with explicit bounds. Source-day billing and
adoption data retain their native windows and only compose into compatible buckets.

## Catalog and dimension coverage

Every row supports time at its source's grain. **L** lane, **P** product, **M** model, **H** harness,
**X** host. Entries indicate intended support when a trusted source supplies it, with `*` marking
a conditional attribution or feed dependency. The remaining dimensions are unsupported for that
metric. The result still declares actual coverage (including Unknown) and reason per supported
dimension. Extra breakdowns like currency, channel, and stage are typed fields in the definition.

| Group and metric | Source fields and aggregation | Additional dimensions |
| --- | --- | --- |
| Output · Verified goals/week | Ostrom `goal_id, verified_at, outcome, evidence_ref`. Count distinct verified goals by verification time using accepted evidence. Replayed or corrected evidence resolves to the same goal. | L, P* |
| Output · Verified vs claimed features | Ostrom product claims and structured verification evidence by stable `feature_id`. Count distinct features claimed in the window, split by verified as of the query cutoff, with verification tied to the same feature/change. Keep unresolved evidence visible. | L*, P |
| Output · Duhem-passed merged PRs | GitHub `repo_id, pr_id, merged_at, merged_head_sha` and verification verdict with `tested_sha, suite_version, result`. Count distinct merges with a required passing verdict for the actual merged change using an attested SHA mapping if needed. Distinguish missing verdict evidence from a recorded failure. | L*, P* |
| Owner load · Interactions/verified goal | Ostrom normalized owner interaction `interaction_id, occurred_at, kind, actor_class` and verified goals. Distinct interactions divided by distinct verified goals in the same scope/window. Count recorded owner actions and corrections once, deduplicated across surfaces. Exclude automated updates. Coverage of owner actions outside Ostrom is explicit. | L*, P* |
| Owner load · Pending decisions age, owner corrections | Ostrom decision `requested_at, resolved_at, authority`: age at cutoff for still-pending owner decisions (count, median/p90, oldest). Count distinct explicit correction events by `interaction_id, occurred_at, corrected_ref`; a correction references an earlier decision or delivery claim. | L, P* |
| Cost · Total fixed + metered infrastructure and token costs, total cost/verified goal | Infrastructure billing owner charge/allocation records and Semon token costs. Sum cash components once in the same currency and window, then apply the ratio. Expose partial components, expected source set, and alternate valuations. | Time only for all-in metrics pending shared cost allocation |
| Cost · Spend slices and price coverage | Billing charge classes and Semon `priced_tokens, eligible_tokens, model, harness, host` plus valuation classes and supported spend totals. Aggregate priced/eligible token counts before dividing. Show infrastructure by charge type, service/host where sourced, and currency. Show exact, proxy, range, plan amortization, and list-price equivalents with their bases. | Infra X*; token L*, P*, M, H, X |
| Flow · Lane idle hours | Ostrom roster eligibility and observed lane state intervals. Union observed idle intervals within enrolled time, with disconnected intervals marked unknown. Expose observed hours alongside eligible hours. | L, P* |
| Flow · Queue depth and wait | Ostrom queue `item_id, enqueued_at, started_at, ended_at, outcome`. Depth at cutoff or maximum per bucket. Wait percentiles for started items with both timestamps. Show age of still-waiting items separately and keep cancellations classified. | L, P*, X* where queue is bound to a host |
| Flow · Three-attempt rework | Ostrom `work_id, attempt_id, attempt_number, outcome, occurred_at` and recorded rework/stops. Count work reaching each failed-attempt threshold, with second-failure pauses and third-failure stops distinguished. A retry event or repeated status update cannot produce a new attempt. | L, P* |
| Flow · Estimates vs actual and largest elapsed stage | Semon tasks `estimate_seconds, opened_at, closed_at`, matched to Ostrom lane/goal. Compare total actual wall seconds to total estimates for completed tasks with both values, with matched/eligible counts. Rank unioned elapsed stages in seconds per work item, then aggregate per cohort with the rules below. | L*, P* at work grain. M/H/X* for attributed session-stage drill-ins only |
| Adoption · Active installs, stars, traffic, outside issues, npm, Docker Hub | Adoption publisher collects existing GitHub snapshots and package activity. Use active installs as a count over its defined active window and identity scope. Use stars as latest stock and period change. Use traffic, issues opened by outside contributors, and npm downloads over their source windows. Label Docker Hub pulls as such and take a bounded delta for a cumulative pull counter. npm or pull counts carry their own meaning when active installs are unavailable. | P, L* |
| Adoption · Publishing receipts and blog | Publishing owner supplies posted receipts with stable `receipt_id, channel, posted_at`; count distinct channel publications. Blog owner supplies `page_id, window_start, window_end, views, unique_visitors`; sum eligible non-overlapping page views and show uniques at their source grain. | P*, L* |

**Source boundaries.** Ostrom owns the built-in goal, decision, lane, queue, and attempt records
and joins. The infrastructure/adoption owner supplies normalized provider billing and adoption
feeds. Semon owns token pricing and session/tool telemetry, GitHub owns CI and PR timestamps,
Kirzner owns publication receipts, and the blog publisher owns blog counts. Duhem supplies
verification evidence. Keep raw billing responses, transcripts, owner message bodies, detailed
access identities, per-install identifiers, and private URLs with their source. Ostrom reads
scoped facts. The existing authenticated dashboard/API authorizes each drill-in and exposes an
evidence link only where the viewer can read it.

### Semon handoff and elapsed-stage accounting

Use the current [published spend contract](https://github.com/onsager-ai/semon/blob/2946b6522fe9300ee9a18cf1f6722dcca735f4c2/docs/reference/analytics-spend.md)
and task snapshots where their coverage fits. The following is a proposed addition or mapping to
be confirmed with the telemetry owner, with availability reported by harness:

| Stream | Minimum shape |
| --- | --- |
| Identity and task | Stream version, snapshot ID, source revision, watermark, coverage and missing reasons. Stable `task_id, session_uid, turn_id` and span IDs. Provide exact session identity tuple `origin_namespace, native_harness, native_session_id` where exposed, parent session/turn link and `task_id` link where observed, and canonical or source model/harness/host keys. Task bounds are UTC; estimate and actual duration are seconds. Keep unlinked records visible. |
| Tokens and prices | Exact non-overlapping window bounds and series key; token counts by available usage class, priced and eligible counts, value with currency and price class or range, and `as_of`. Preserve authoritative totals alongside subset coverage. A missing cache split or price has a reason. A complete measured zero stays numeric zero. Overlapping aggregates such as rolling and daily snapshots cannot be added together. |
| Session stages | Stable `span_id, session_uid, turn_id, parent_span_id`, kind `thinking` or `tool`, UTC `start_at, end_at` and measured `elapsed_ms` when available, open/complete status, source event class, missing reason and overlap/clock quality. Report timestamps and whether the measurement includes child time or remote wait. For thinking use explicit active-reasoning boundaries only. A duration without bounds can be displayed separately as reported elapsed and cannot enter wall-clock unions. Record missing bounds as unknown; avoid inferring thinking from a turn remainder. |
| CI correlation | When observed, emit exact `forge, repo_id, pr_id, head_sha, workflow_run_id, run_attempt, job_id` for a dispatched or awaited job, with related task/turn/span ID and provenance. GitHub supplies enqueue, start and completion evidence keyed by run, attempt, and job. An ambiguous join or missing enqueue timestamp leaves the affected stage unknown. A run-level enqueue timestamp can support a separately labeled run-level measure. |

Measure task elapsed from opened to closed (or to the as-of cutoff for open tasks, separately).
Clip intervals to task and query bounds. Tool elapsed includes time waiting on the tool response.
CI queued spans enqueue to start and CI running spans start to completion. Review wait uses
review-request/ready and matching review-completed or withdrawn events. Owner wait uses a
recorded request and its answer, withdrawal, or as-of cutoff while pending. Source clocks and
correlation determine which intervals are usable. Expose the union per stage, rank the largest
elapsed stage first with a stable tie order, and show overlapping time and uncovered wall time.
Parallel jobs and nested tool spans within a stage count once. Cross-stage overlap remains
visible, including a tool waiting on CI. Stage totals can exceed wall time. A wall-time chart
uses mutually exclusive single-stage, overlap, and unknown segments. A gap never becomes
thinking or idle. For a cohort, sum per-item elapsed with cohort size and coverage, label it
as task-hours, and let the viewer drill into the recorded intervals.

## Seeded cases and display

Use the existing fixture clock, public synthetic identifiers, and seeded API entry points.
The billing fixture returns synthetic provider API records only. It models a USD 31 fixed
charge for a 31-day UTC service period and a USD 2.50 metered charge for one UTC day. The
fixed line generates a separate USD 1 daily allocation with its charge reference. The posted
charge is the invoice fact and the daily allocations are the accrual facts for the time series.
A day with both lines has USD 3.50 infrastructure cost and the fixed allocations reconcile to
USD 31 for the full period. Reporting selects one accounting basis, so invoice and accrual
representations of the same line never add together. Token costs can be included when their
valuation represents a distinct cash charge. Subscription estimates and equivalent token
valuations stay separate when the source cannot establish distinct cash spend. Keep native
currency, source amount, basis, and any conversion rate/timestamp/source. A currency without an
approved conversion stays separate and makes a single-currency total incomplete. The synthetic
numbers exercise ingest only. Live private billing requires a reviewed provider-backed intake and
credential scope. Provider design research proceeds separately from this fixture.

Keep `adoption_snapshot`, `adoption_traffic_daily`, `adoption_publication_event`, and
`adoption_page_view` as sources where their keys and windows fit. For cumulative stock, use an
as-of value and a change from a known baseline. Counter resets need explicit handling or a gap.
Sum windowed activity over disjoint periods only. Use provider-defined uniques at their given
window and scope. Rolling traffic/download counts are displayed with their window and cannot
be summed across overlapping days. Map current daily snapshots to canonical product IDs.

For seeded parity, compare the existing source values with the connector/query results for
matched definitions, including the current exact metered figure, Delivery verification, and
Adoption windows. Include identical replay, an older replay after a correction, corrected data,
missing required fields, a complete zero, a stale last-good result, partial dimensions, overlapping
CI stages, and unavailable alert history. Test billing within and across the service period and
mixed currency provenance. Check that drill-ins return the same filtered scope as the chart. The
existing hosted Duhem gate can verify these cases after implementation approval.
Compare per-window results and coverage alongside the current reader before switching a
view. Keep the previous dashboard definition revision available for rollback.

A chart declaration references metric IDs, chart kind, available grains, and a drill-in by
bucket and dimensions. A cost chart can mix exact metered and total series with distinct
labels and coverage. Render only supported selectors and show why a comparison is unavailable.
A selected bucket opens the filtered components, source ages, partial coverage, and evidence.
This text sketch shows the order for a single column.

> **Cost · 7 days**\
> Total USD per verified goal\
> Dec 3 $3.50 · 1 verified goal\
> Dec 4 Gap · billing snapshot missing\
> Time ▾  Coverage ▾
>
> **Dec 3 · components**\
> Fixed allocation $1.00\
> Metered infrastructure $2.50\
> Token charges $0.00 · complete\
> Verified goals 1  View evidence →

## Monitoring source and storage choice

Use optional Prometheus first for host/service uptime, alert counts and durations, and CI runner
load. Register read-only instant/range queries and map allowlisted labels such as `instance`,
`job`, `service`, and runner pool to host/product where a mapping exists. `up` primarily
measures scrape reachability. Service uptime needs a service-health signal (such as probe or
systemd state) and known sample coverage. Runner load needs exported runner capacity and busy
state. GitHub remains authoritative for job stages. Define alert counts as either firing now
or firing episodes in a window, with distinct label identity and grouping rules. An Alertmanager
current-state response can support a current count. Episode counts and durations need retained
firing-state history with known scrape coverage and edge censoring, or authoritative start/end
lifecycle records. Alertmanager notifications can group, repeat, and suppress alerts. Neither a
notification count nor disappearance between polls establishes a resolved timestamp. Show
estimated duration and scrape resolution for sampled series, and unknown duration when history
cannot support it. An equivalent Datadog or Grafana Cloud adapter can publish the same streams
and schema with mapped dimensions and provenance, with no Ostrom code change for the
equivalent metrics. A provider with incomplete coverage declares the gaps.

| Option | Fit for this proposal |
| --- | --- |
| Current Ostrom SQLite | Platform tables already store source facts and keyed snapshots. Indexed, bounded reads and joins can support a small time-series-plus-dimensions slice and transactional corrections. Reuse current adoption and domain tables as projections. Use reviewed generic observation storage only for facts without an existing home, with connector keys, revision, bounds, typed dimensions, value, and provenance. Keep provider raw data at source. Measure query latency, volume, and retention against actual workloads. |
| Prometheus local TSDB | Timestamped numeric samples with labels and PromQL work well for scrape-based counters/gauges and monitoring history. Native retention and label cardinality matter. Historical business corrections, record-level attribution, cross-source joins, and evidence lookups fit Ostrom's relational data model. |
| Prometheus-compatible stores | Remote systems such as Grafana Mimir offer Prometheus-compatible ingestion/query and longer or shared monitoring retention. Evaluate a compatible store if the existing monitoring source cannot cover required retention or query load. It adds infrastructure, retention cost, and a separate authorization boundary. |
| Alertmanager | Routes, groups, deduplicates and silences firing alerts. Its operational state can enrich current monitoring. Historical lifecycle reporting needs the source evidence described above. |
| OpenTelemetry metric model | Useful vocabulary for timestamped gauge/sum values, resource attributes, units, and cumulative/delta temporality. OpenTelemetry defines a model and transport. A backend supplies storage. Map compatible observations at an adapter boundary. The Ostrom envelope also carries business record identity, correction, coverage, currency, and evidence. |

Recommend **Ostrom SQLite and existing domain projections** for the first approved slice.
Keep monitoring history in the monitoring source and read the scoped query results through
the connector interface. Revisit storage using existing API latency, data age, retention and
database growth once the proposed metrics have real volume. This recommendation is independent
of **strict versioned YAML** for definitions and **versioned JSON** for normalized transport.

[Prometheus storage](https://prometheus.io/docs/prometheus/latest/storage/) ·
[Prometheus alerting rules](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/) ·
[Alertmanager](https://prometheus.io/docs/alerting/latest/alertmanager/) ·
[OpenTelemetry metric data model](https://opentelemetry.io/docs/specs/otel/metrics/data-model/) ·
[Grafana Mimir architecture](https://grafana.com/docs/mimir/latest/references/architecture/) ·
[Datadog metrics API](https://docs.datadoghq.com/api/latest/metrics/)

## Review decisions and schedule

1. **Contract and format.** Architecture review of stream identity, revisions, coverage,
   historical attribution, strict YAML, and the scope of the aggregation operators. Owner
   decision on the v1 format and approval path for definitions and connector registrations.
2. **Storage.** Architecture review of SQLite scope, indexes and expected retention, data-source
   ownership, and a future monitoring backend. Owner decision on storage, retention, and who may
   access evidence. Capture the accepted shape before any persistence work.
3. **Meaning of the headline metrics.** Owner decision on verification and correction evidence,
   which actions count as owner interactions, report timezone, and cash inclusion/allocation
   policy for shared infrastructure and subscription plans. Until scope and allocation agree,
   keep total cost/goal time-only and expose incomplete inputs.
4. **Source access.** Source owners confirm schemas, stable IDs, evidence bounds, and supported
   dimensions. Architecture reviews transport and credential scope. Owner separately authorizes
   each live connector and its allowed data. Private billing remains held pending provider design
   and authorization. A review or fixture pass grants no live access.

| Milestone | Estimated elapsed hours | Dependency |
| --- | --- | --- |
| Public docs-only draft by Dec 10, 18:00 UTC | 2–4 from brief | Current views and seeded layout available |
| Architecture and source-owner review, owner decision | 8–24 after draft, availability dependent | Architecture review and source confirmations inform owner decisions. Await decisions before selecting a durable contract or enabling intake. |
| Seeded connector, definition, query and parity slice | 12–20 after approval | Approved interfaces, storage and metrics semantics. Uses hosted CI and synthetic API evidence. |
| Semon stage/cost mapping, adoption and optional monitoring | 16–32 after source contracts and scoped approvals | Published fields and alert retention confirmed; provider access separately authorized |
| Live billing | Estimate after provider design and access decision | Provider research, reviewed auth and scope, currency/valuation policy and source-owner agreement |

The implementation estimates exclude external approval wait. Confirm delivery windows after source
availability is known.
