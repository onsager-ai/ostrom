# Dashboard metrics architecture

**Proposed architecture, 2026-12-10.** The first slice uses seeded API data. The review items
at the end cover the remaining contract, storage, and live source decisions.

## Start from Analytics

[Cost, Delivery, and Adoption](dashboard.md#analytics) already answer different parts of the same
questions. Cost has exact metered spend, pricing coverage, selected windows, and source freshness.
Delivery shows verified delivery and change flow. Adoption has product snapshots, traffic,
publications, and blog views. Home has small delivery and cost charts, Quality has elapsed-time
summaries, and System already reads optional host metrics. Preserve those views and their
definitions during migration. Introduce total cost as a separately named metric with its own
coverage, so the exact metered figure keeps its meaning.

Use one versioned connector contract to read observations and one versioned metric-definition
contract to calculate and display them. Local Ostrom facts and owner-published feeds enter through
registered streams. The connector reader validates observations, the query service resolves the
registered metric definitions, and the dashboard renders the result. A chart selects metric IDs,
time grain, supported breakdowns, and an evidence view. New metrics that use existing field
types and aggregations need only definitions and chart declarations. A new provider that
publishes an existing observation schema needs a connector registration and field mapping.

The [PWA gate](../scripts/pwa-gate/run.sh) already separates the seeded API used by Duhem from the
sanitized recording used for comparisons. Extend the [seeded API layout](../scripts/pwa-gate/seed.ts)
for contract and display evidence. Reuse the current Cost, Delivery, and Adoption shapes as parity
references. The seeded examples use synthetic public data.

## Connector contract

Proposed `ostrom.metrics.connector/v1` covers both an in-process reader and a separately deployed
adapter. Each source stream also declares its own record schema and version. An adapter maps
provider fields to the declared wire schema and retains their source units and meaning.
Normalization and accounting belong to the owner of the derived facts. Every adapter returns
the same typed envelope.

| Part | Proposed v1 fields and behavior |
| --- | --- |
| Registration | Stable connector ID and configured instance ID, source owner, allowed stream/schema versions, dimension and unit mappings, supported history and granularity, cadence, freshness limit, and a reference to the credential binding. Register permitted endpoints, scopes, and fixed HTTPS request templates or PromQL with typed parameters. Charts select metric IDs and declared filters. Adapters reject redirects off the registered origin. |
| Auth | Local readers use the existing service's read scope. Network readers use a scoped read credential from the service's credential file or secret mount, restricted to its service identity (for a local file, mode `0600`). Configuration carries references only. Use TLS and authorization headers for remote pull. Keep token values out of environment variables, URLs, fixtures, logs, and records. A metrics credential confers no dashboard, intake, or source-write authority. |
| Request and page | Read by stream, half-open UTC bounds `[from,to)`, and optional opaque page cursor. Return schema version, records, next cursor, snapshot ID, source watermark `asOf`, generated time, covered ranges, gaps/reasons, and the bounded backfill horizon. Every page uses the same snapshot. The reader records its poll time separately. |
| Observation | Stable source key, source revision, optional tombstone, time instant or interval, typed fields, units and temporality, canonical dimensions, and access-scoped evidence reference. Amounts retain currency and valuation basis. Source IDs and timestamps come from the source. Unavailable fields carry a reason and have no numeric value. |
| Identity and revisions | Upsert by configured instance + stream + stable source key. An event uses its provider ID. A bucket uses the provider's stable series key and its original time bounds. Billing keys and invoice replacement are defined below. Keep revision and value out of the identity. A replay of a revision is a no-op, a newer revision supersedes it, an older revision cannot overwrite it, and a conflicting payload for the same revision fails validation. An explicit tombstone removes the observation from current results. For a correction to a key-defining field, the source withdraws the old key and supplies the replacement. |
| Schedule and recovery | Proposed start: use each published source's cadence and watermark (for example five minutes for canonical Semon spend), daily for adoption and billing, and existing monitoring cadence for optional Prometheus. Serialize polls per instance/stream. Resume an interrupted snapshot or reread its bounded range. Advance the durable cursor/watermark only after a complete validated batch is visible. Reprocess affected rollups after corrections. An omitted interval is missing coverage unless the stream explicitly attests to its completeness. |
| Health and replay | Report last attempt/success, last complete watermark, age against source limit, covered ranges, lag, rejected records/schema errors, and whether a query is using a prior snapshot. Replays use pinned source snapshots and definition revisions within the retention limits below. Keep the last valid view on a rejected batch and report the error. A mapping for an existing snapshot API declares the guarantees that source actually supplies. |
| Transport | Start with an in-process reader and scoped HTTPS JSON pull from owner-published sources, with bounded pagination. PromQL runs in its adapter when configured. A later push transport would need a separate decision on sender authentication, allowed streams, and acknowledgement/replay semantics. |

Map time, lane, product, model, harness, and host (the UI-29 dimensions) through the stream's
declared fields or an explicit historical mapping with a revision. Use stable lane/product/host
IDs and canonical model/harness IDs. Keep historical attribution at observation time. If a
dimension applies and the mapping is absent or ambiguous, retain an **Unknown** bucket. If the
concept does not apply at that grain, mark it **Unsupported** and explain it in the breakdown
selector. Report matched and eligible record counts or interval durations for each applicable
dimension, including combinations. Recompute coverage after filtering. Keep source-specific
labels on an allowlist to bound cardinality and prevent exposing private IDs as chart labels.

Key a point sample by series and original sample time and a window by series and original bounds.
Use the source's sample time when available. If the provider omits it, the stream contract may
allow the adapter to assign collection time once to an independently identified point sample.
Persist that time with its adapter-assigned provenance and reuse it on replay. Billing dates,
service bounds, and finality require source evidence. Where the provider has no ordered
revisions, the adapter must persist ordered corrections for the
same key before publishing them. A new poll or page generation alone creates neither a charge
nor a correction. Track freshness for a series or interval by its data time, separately from
poll and page generation times. Replayed samples retain their original freshness, and a missing
interval leaves the retained history intact.

## Metric definitions and query results

Propose strict versioned YAML for definitions, connector registrations, and accounting policy,
with schema-validated JSON for observation transport. [AWB #390](https://github.com/onsager-ai/agent-workbench/blob/819fc2badfe4b961ae6aba6c0d918edb29569778/docs/organization-policy-configuration.md#5-owner-decisions-on-format-versioning-and-migration)
requires strict parsing, independent schema versioning, normalized snapshot hashing, and staged
migration with rollback for future organization packs. It leaves the pack's version field,
version pattern, parser, and exact hash encoding unspecified. The linked v0.4 repository
contract uses top-level `version: 1` and rejects duplicate keys and IDs, unknown fields, includes,
and exceptions. Follow its integer `version` convention and use a namespaced `kind` for each
Ostrom document type, with independent version sequences. The AWB repository reader uses the
vendored `yaml` parser with `uniqueKeys: true` and checks decoded
string keys. Ostrom adds an explicit core schema and stricter lexical rules. For example, AWB's
reader permits an explicit core scalar tag where Ostrom rejects all explicit tags. Ostrom also
hashes a canonical document and pins its inputs separately. AWB's proposed pack hash incorporates
effective policy, target context, input revisions, and adapter capabilities. Parser parity with
the future pack format is unverified. [AWB repository contract](https://github.com/onsager-ai/agent-workbench/blob/819fc2badfe4b961ae6aba6c0d918edb29569778/docs/v0.3-policy-contract.md#repository-configuration) · [AWB repository reader](https://github.com/onsager-ai/agent-workbench/blob/819fc2badfe4b961ae6aba6c0d918edb29569778/skills/workbench-setup/scripts/repository-config.mjs)

- **Parsing.** One UTF-8 document with a mapping root, using the YAML 1.2 core schema subset.
  Use the existing npm `yaml` package pinned at `2.9.1`, with `parseDocument` configured for
  `version: '1.2'`, `schema: 'core'`, `strict: true`, `uniqueKeys: true`, and `merge: false`.
  Reject parser errors and warnings. Before converting nodes, reject directives, anchors, aliases,
  explicit tags, merge keys, non-string or complex keys, and duplicate decoded keys within every
  mapping. Extra documents and includes are invalid. Quoted scalars stay strings, and dates,
  durations, IDs, and decimal parameters are strings validated by their declared types. Core
  booleans are accepted only for Boolean fields. Null, including an empty YAML value, requires an
  explicitly nullable field. Reject NaN, infinities, floats, and implicit coercion. Numeric fields
  accept integer tokens matching `0|-?[1-9][0-9]*` in full. Validate the token against the safe
  integer range (`−(2^53−1)` through `2^53−1`) and field bounds before converting it to a
  JavaScript number. Decimal parameters, where a field permits them, use validated base-10 strings with
  field-defined precision and no exponent, and normalize equivalent spellings exactly.
- **Validation and hashing.** Reject unknown fields, duplicate IDs, invalid field references or
  units, circular metric references, and incompatible breakdowns. Validate chart options against
  their metrics. Normalize typed data under the declared version, including declared defaults.
  Sort collections keyed by ID by ID and sort declared sets by their canonical element encoding.
  Keep ordered lists such as chart series in authored order. Hash the UTF-8 bytes of the
  [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) canonical JSON with SHA-256, including
  `kind` and `version`. Comments, YAML formatting, and diagnostic source locations stay out of the
  hash. Pin the definition hash, applicable accounting policy hash, connector registration
  revision, and input snapshot IDs with each result.
- **Versions and migration.** Each field addition, including optional fields, and each change
  to field meaning or defaults requires a schema version bump. Definitions and schemas have
  their own revisions and release cadence. Deploy readers for new schemas before activating
  files that use them. Support the current and immediately previous versions side by side (v1
  only at launch). Older pinned results require their exact stored representation and matching
  version semantics. Dry-run the validated candidate, then compare its results and coverage on
  the same snapshots alongside the active reader. Resolve unexplained differences and promote
  the exact reviewed hash for each verified scope. Keep prior hashes immutable and select the
  previous reviewed revision for rollback. An unsupported version or invalid candidate leaves
  the active revision in place.
- **Storage and approval.** Keep public defaults in Ostrom's version-controlled configuration and
  instance-specific registrations and accounting policy in operator-controlled configuration.
  Persist the approved canonical representation, hash, schema version, and source revision in
  SQLite for replay.
  The proposed review path has Ostrom maintainers review formula and chart changes in the
  repository, source owners verify stream semantics and scope, and the operator activates the
  exact approved revisions. Credentials stay in their file or secret mount. Registration
  approval and live access authorization are separate decisions.

Definitions carry parameters and references to typed operations such as field projection,
allowed filters, counts, latest, reset-aware deltas, duration, percentiles, compatible sums, and
ratios of aggregates. Source-owned facts retain their published meaning. In particular,
`cost.total_usd` selects a Semon-published fact for the requested scope and accounting basis.

This excerpt references `cost.total_usd` from the proposed Semon-backed catalog.

```yaml
kind: ostrom.metrics.definitions
version: 1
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
  - id: cost.window_cash_per_verified_goal
    aggregation: ratio
    numerator: cost.total_usd
    denominator: output.verified_goals
    unit: USD/goal
    dimensions: [time]
    freshness: {watermark: oldest_required_input}
    coverage: {partial: show_components, missing: gap, zeroDenominator: gap}
charts:
  - id: cost.window_cash_per_verified_goal_chart
    series: [cost.window_cash_per_verified_goal]
    kind: line
    grains: [day, week]
    breakdowns: [time]
    drillIn: components
```

Use the same ratio operation for owner interactions per verified goal. Resolve both operands
in the defined scope, requested time window, and dimension slice, then divide their aggregates.
For **Window cash per verified goal**, use cash on the selected service-period or posted-invoice
basis and count goals by verification time within the same compatible bounds. A usage-valuation
quotient buckets its numerator by usage time. [Spend by output](#spend-by-output) defines the
delivery cohort and the evidence needed to measure lifetime spend.
Recompute at each grain. Coverage, evidence, and freshness follow both operands. A complete
zero denominator yields an undefined ratio with a reason. Missing inputs leave a gap and show
available components. A partial lower bound requires an explicit declaration in the definition
and source evidence for the bound, such as a known positive denominator and a numerator whose
omitted contributions can only increase it. Cross-source breakdowns require comparable scope
and an agreed allocation rule. The time-only window cash quotient can link to independently
labeled spend slices and verified goal evidence.

A query returns bucket bounds and timezone, values and units, aggregate parts, active definition
and applicable accounting policy hashes, source watermarks, state and cause, and bounded evidence
pointers. `zero` requires complete source coverage and a measured zero or a proven empty event
set. `partial` indicates known gaps.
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
| Cost · Total cash, window cash per verified goal | Read the proposed authoritative Semon cash fact for the fixed infrastructure, metered infrastructure, and token charge classes with its coverage. Divide by the count of verified goals in the same scope and compatible window. Show published cash components and label usage valuations separately. | Time only for all-in metrics pending shared cost allocation |
| Cost · Spend slices and price coverage | Semon billing charge classes and normalized `priced_tokens, eligible_tokens, model, harness, host` plus valuation classes and supported spend totals. Divide compatible published counts. Show infrastructure by charge type, service/host where sourced, and currency. Show exact, proxy, range, plan amortization, and list-price equivalents with their bases. | Infra X*; token L*, P*, M, H, X |
| Flow · Lane idle hours | Ostrom roster eligibility and observed lane state intervals. Union observed idle intervals within enrolled time, with disconnected intervals marked unknown. Expose observed hours alongside eligible hours. | L, P* |
| Flow · Queue depth and wait | Ostrom queue `item_id, enqueued_at, started_at, ended_at, outcome`. Depth at cutoff or maximum per bucket. Wait percentiles for started items with both timestamps. Show age of still-waiting items separately and keep cancellations classified. | L, P*, X* where queue is bound to a host |
| Flow · Three-attempt rework | Ostrom `work_id, attempt_id, attempt_number, outcome, occurred_at` and recorded rework/stops. Count work reaching each failed-attempt threshold, with second-failure pauses and third-failure stops distinguished. A retry event or repeated status update cannot produce a new attempt. | L, P* |
| Flow · Estimates vs actual and largest elapsed stage | Semon task snapshots supply estimate and actual wall-clock minutes, matched to Ostrom lane/goal. Compare total actual to total estimates for completed tasks with both values, with matched/eligible counts. Rank unioned elapsed stages in seconds per work item, then aggregate per cohort with the rules below. | L*, P* at work grain. M/H/X* for attributed session-stage drill-ins only |
| Adoption · Active installs, stars, traffic, outside issues, npm, Docker Hub | Adoption publisher collects existing GitHub snapshots and package activity. Use active installs as a count over its defined active window and identity scope. Use stars as latest stock and period change. Use traffic, issues opened by outside contributors, and npm downloads over their source windows. Label Docker Hub pulls as such and take a bounded delta for a cumulative pull counter. npm or pull counts carry their own meaning when active installs are unavailable. | P, L* |
| Adoption · Publishing receipts and blog | Publishing owner supplies posted receipts with stable `receipt_id, channel, posted_at`; count distinct channel publications. Blog owner supplies `page_id, window_start, window_end, views, unique_visitors`; sum eligible non-overlapping page views and show uniques at their source grain. | P*, L* |

**Source boundaries.** Ostrom owns the built-in goal, decision, lane, queue, and attempt records
and joins. The infrastructure billing producer supplies observations from provider APIs. Adoption
publishers supply their source observations. Semon owns normalized telemetry counts, token pricing,
and USD cost facts. GitHub owns CI and PR timestamps, Kirzner owns publication receipts, and
the blog publisher owns blog counts. Duhem supplies
verification evidence. Keep raw billing responses, transcripts, owner message bodies, detailed
access identities, per-install identifiers, and private URLs with their source. Ostrom reads
scoped facts. The existing authenticated dashboard/API authorizes each drill-in and exposes an
evidence link only where the viewer can read it.

### Billing observations and cost ownership

The proposed billing producer publishes provider-native observations through a registered
connector consumed by Semon. Register the account scope, schema versions, billing windows,
granularity, lookback, and read scope. Each page carries a snapshot and watermark. Records carry
the available source identity and revisions, service and posting bounds, charge class, signed
native amount and currency, and scoped evidence references. Provider payloads and credentials
stay at the source.

The [published Semon spend contract](https://github.com/onsager-ai/semon/blob/2946b6522fe9300ee9a18cf1f6722dcca735f4c2/docs/reference/analytics-spend.md)
already describes usage counts, pricing coverage, exact metered spend, estimates, and plan
valuations. Its `combined_usd` combines verified and estimated token spend. Semon would own
a **new normalized cash contract** for all-in cost. All-in includes only distinct, reconciled
paid charges with source evidence, including evidenced refunds and credits as signed adjustments.
Reconcile cross-feed duplicates to the same paid charge and count it once. Exact metered spend
and `combined_usd` measure usage valuation and cannot establish that a separate charge was paid.
For example, a paid subscription counts once, and the list-price valuation of its included
tokens stays in the usage view. Semon retains the signed native amount and currency and pins
the conversion rate, effective time, source, and rate-table revision for any USD conversion.
An unavailable approved conversion leaves USD coverage incomplete.

**Identity and correction.** Key a charge by provider, source, account, and source charge ID.
Use invoice ID plus line ID when a line ID is local to an invoice. Key an allocation by parent
charge, accounting basis, and canonical allocation period. Key a total by canonical scope,
half-open bounds, currency, and accounting basis. Immutable snapshot IDs, source pins, and
adapter revisions record provenance separately from those fact keys. A source correction
that changes service bounds tombstones obsolete allocation keys and republishes affected
allocations and totals together in one atomic snapshot, withdrawing any obsolete totals.
Replays of accepted revisions are idempotent, and older revisions cannot revive withdrawn
keys or overwrite replacements.

When stable line IDs are absent, the only replacement unit is a complete, reconciled,
versioned invoice snapshot. Scope it to provider, source, account, and invoice ID, with an
ordered adapter revision for that invoice. Require all pages and verify that the signed
line totals and any separately documented header adjustments reconcile to the invoice header
amount before replacing the prior snapshot. Retain identical rows with their multiplicity.
Use snapshot-local row identities for their allocations. Replace the invoice's entire
contribution and its affected allocations and totals atomically, withdrawing obsolete keys.
Preserve the assigned revision on replay. The adapter must establish snapshot supersession
before assigning a new revision. Fetch time alone establishes freshness of the read.
A partial fetch, unreconciled invoice, or stale revision cannot replace the accepted snapshot.
The public Vultr invoice item shape has no stable line ID. Real Vultr line ingestion is
pending review of the adapter contract and fixture, including proof of snapshot completeness,
header reconciliation, and revision ordering. [Vultr invoice and item schemas](https://github.com/vultr/govultr/blob/2ce9f8a13a66e1d4bc99a8d0a83c384f25082627/billing.go)

**Coverage and finality.** Pin a versioned roster of expected provider, account, and charge
class combinations for each canonical scope, with effective bounds. For each expected class
in each window, report covered bounds, finality, and any gap reason. Final coverage requires
evidence for final paid charges, a covered-empty window, or charges included elsewhere with
a reference to the reconciled component. An omitted class supplies no evidence of zero.
Cash coverage and finality are independent of eligible/priced token counts and fetch times.
A pending invoice, uncertain scope attribution, or unresolved overlap yields a labeled
subtotal of confirmed, attributable, nonoverlapping components, with the reason and affected
class or bounds. With no usable components, return a missing value. A subtotal with
unresolved signed adjustments has no guaranteed direction relative to the final total.

**Time and allocation.** Use the accounting policy's `fixedBillingCalendar` for half-open
service-day bounds, independent of display timezone. Keep source service, posting, and payment
dates distinct. The posted-invoice basis groups reconciled paid charges by posting period.
The service-period basis groups those charges by their supported service period or by
explicitly agreed allocations, counted once per basis. Use equal daily allocation only for
a charge whose source and accounting policy support spreading over a whole number of
canonical days. In native signed minor units, divide the absolute amount by the full
service-period day count, assign one extra unit to each of the earliest days up to the
remainder, then restore the original sign. For three UTC days, a synthetic 100-cent fixed
charge allocates 34, 33, and 33 cents, summing to 100. A separate −5-cent credit allocates
−2, −2, and −1, summing to −5. The exact signed daily net is 32, 31, and 32 cents, summing
to 95. Materialize the full allocation before filtering. Corrections use the same rule
over the corrected full period, independent of query bounds and correction arrival order.
An unsupported source period or grain provides no implicit proration.

Semon publishes totals and components only for agreed combinations of scope, grain, and
basis, including their coverage and pins. Ostrom caches the published facts by canonical
key and immutable snapshot and computes window quotients from compatible bounds and scope.
A request that cannot use a compatible pinned fact returns a missing total with the specific mismatch
(scope, window/grain, currency, or basis), plus any available labeled slices.

### Semon handoff and elapsed-stage accounting

Use the published spend contract and current ASI and task snapshots where their coverage fits.
The mapping below uses snapshot pins. The current ASI and task snapshots provide no assumed
record-level revision, tombstone, or lookback guarantee. Source-provided linkage and timing are
conditional capabilities. [ASI schema](https://github.com/onsager-ai/semon/blob/2946b6522fe9300ee9a18cf1f6722dcca735f4c2/docs/reference/asi-schema.md) · [Task output](https://github.com/onsager-ai/semon/blob/2946b6522fe9300ee9a18cf1f6722dcca735f4c2/crates/semon-cli/src/analytics_tasks.rs)

| Stream | Current mapping and conditional evidence |
| --- | --- |
| Identity and task | Treat `session_uid`, `turn_uid`, and `step_uid` as opaque. `(session_uid, step_uid, ord)` locates a published tool row only within its pinned snapshot. T3 run IDs are origin-local. A native call ID is optional and scoped to its origin/session. Carry parent, task, and span links only when observed with evidence. Keep time-window attribution labeled as inferred, including concurrent overlap. Current task output supplies `taskId`, UTC `openedAt`, nullable `closedAt`, `estimateMinutes` (initial ETA minus opening), and `actualWallClockMinutes`. Keep unlinked records visible. |
| Tokens and prices | Use each published window, series key, counts, valuation class or range, and `as_of` as documented. Preserve authoritative totals alongside subset coverage and reasons for missing splits or prices. A complete measured zero stays numeric zero. Use disjoint published buckets where a calculation needs compatible counts. |
| Session stages | ASI `fact_step.ts` and `model_ms` are nullable. `model_ms` reports model invocation time. Active reasoning requires explicit boundaries. ASI `fact_tool_call.ts` and `tool_ms` are nullable and generally lack end timestamps, parent links, and child-time inclusion semantics. An observed linked call/result pair with a common clock can measure elapsed time including wait. Subprocess runtime needs its own measurement. A missing end stays unknown unless independent liveness establishes an open interval. Keep duration-only values outside the clipped wall-time union. |
| CI correlation | The forge owns PR, workflow run, attempt, and job records at their respective grains. Semon may link an exact observed forge identity to a task, turn, or span with provenance. Branch, head SHA, or timestamp proximity alone is insufficient. Queue wait needs authoritative job enqueue and start. A missing enqueue can leave queue wait unknown while job start and completion still support elapsed time. Report run-level wait separately. |

Report source freshness, timing coverage, and linkage coverage separately. For each harness show
observed steps and calls, valid bounded pairs, duration-only records, and missing or invalid
timing. Report matched and eligible task and CI links with their grain and provenance. An
unknown denominator yields unknown coverage. These mappings establish no live coverage.

Measure task elapsed from opened to closed (or to the as-of cutoff for open tasks, separately).
Clip eligible intervals to task and query bounds. Review wait uses
review-request/ready and matching review-completed or withdrawn events. Owner wait uses a
recorded request and its answer, withdrawal, or as-of cutoff while pending. Source clocks and
correlation determine which intervals are usable. Expose the union per stage, rank the largest
elapsed stage first with a stable tie order, and show overlapping time and uncovered wall time.
Parallel jobs and nested tool spans within a stage count once. Cross-stage overlap remains
visible, including a tool waiting on CI. Stage totals can exceed wall time. A wall-time chart
uses mutually exclusive single-stage, overlap, and unknown segments. A gap never becomes
thinking or idle. For a cohort, sum per-item elapsed with cohort size and coverage, label it
as task-hours, and let the viewer drill into the recorded intervals.

## Spend by output

### Accounting policy configuration

An operator-controlled YAML document of kind `ostrom.metrics.accounting`, schema version 1,
uses the [same parsing, hashing, and promotion contract](#metric-definitions-and-query-results)
as metric definitions. Its root contains `kind`, `version`, a stable namespaced `id`, and the six
required fields below. These are typed reporting settings consumed by Ostrom and Semon. AWB's
typed `when` and `decide` rules govern agent actions. The accounting document has one selected
revision per reporting scope, with no defaults, includes, or implicit overrides.

The approved reporting policy is represented by this v1 document:

```yaml
kind: ostrom.metrics.accounting
version: 1
id: ostrom.accounting.output-spend
outputs:
  merge: verified-merge
  goal: verified-goal-rollup
  task: accepted-task
coordination: separate-overhead
attribution: single-primary-output
correctionWindow: "P30D"
headline: finalized-with-excluded-counts
fixedBillingCalendar: utc-service-day
```

| Field | Type and required behavior |
| --- | --- |
| `outputs` | Closed mapping to delivery criteria. `verified-merge` requires a verified forge merge at `merged_at`. `verified-goal-rollup` requires accepted `verified_at` and includes the goal's owned work. `accepted-task` requires a recorded acceptance event for the deliverable. Task closure by itself measures flow. |
| `coordination` | Closed string enum. `separate-overhead` keeps evidenced coordination and administrative work unallocated. Include direct review when evidence binds it to the output. |
| `attribution` | Closed string enum. `single-primary-output` assigns at most one evidenced primary output per canonical event and accounting basis. Report ambiguous or indivisible shared work as unassigned, with its reason. |
| `correctionWindow` | Required ISO 8601 duration string in positive whole days, within the retained detail horizon. Measure it from accepted delivery time. The lifetime is provisional through the open correction window and finalized at its end. |
| `headline` | Closed string enum. `finalized-with-excluded-counts` computes the headline from complete finalized lifetimes and displays finalized and excluded counts beside each headline. |
| `fixedBillingCalendar` | String ID of a registered service-day calendar for fixed cash allocation. `utc-service-day` uses half-open intervals between consecutive UTC midnights, independently of the viewer's timezone. |

Validate criterion, mode, and calendar IDs against the supported v1 values. A criterion must
resolve to the named output type and its authoritative delivery timestamp and evidence. Reject missing fields,
unknown IDs, incompatible contracts, and durations outside the retention bound. The operator
activates a reviewed revision in private configuration when implementation is ready. Retain the
source revision and field locations alongside the normalized hash. Semon and Ostrom pin the same policy hash and
reporting scope with classifications and derived results. Review the effective scope, input
revisions, and adapter capabilities with the candidate before activation.

### Source facts and attribution

Perrow supplies provider facts. Semon owns reconciliation, usage coverage, pricing, and
authoritative USD. Ostrom owns goal, task, and assignment links, reads forge identities and
delivery events, and selects the views and cohort statistics. Ostrom would resolve output
links against pinned evidence and supply versioned classifications keyed to Semon's
deduplicated usage records. Semon would publish reconciled USD and coverage grouped by
those classifications against the same source snapshot. Keep exact metered, proxy, range,
plan-amortized, and list-equivalent valuations labeled. Keep service-period and posted-invoice
cash in their own views. Start with exact metered usage by output. Shared invoices and
subscription cash stay on their published accounting bases.

| Checked-in evidence | What it supports and what still needs proof |
| --- | --- |
| [Semon spend v2](https://github.com/onsager-ai/semon/blob/2946b6522fe9300ee9a18cf1f6722dcca735f4c2/docs/reference/analytics-spend.md#L33-L85) | Hourly and daily buckets, pricing coverage, and scope rows keyed by host, workspace, repo, and `thread_id`. These support window and lane reporting. Output attribution requires finer grain when a root serves several outputs. |
| [ASI model steps](https://github.com/onsager-ai/semon/blob/26290eae9403ff5b59631125918b46eaa722071a/docs/reference/asi-schema.md#L47-L82) and [turns and runs](https://github.com/onsager-ai/semon/blob/26290eae9403ff5b59631125918b46eaa722071a/docs/reference/asi-schema.md#L101-L149) | For native usage use qualified session and turn identities with `fact_step.step_uid`, taking exclusive usage only. For managed Google use the attributed `fact_turn.turn_uid` with session and origin. T3 run and Antigravity provider-turn IDs are origin-local and require machine qualification. Selected and executed model are separate fields. Semon prices using the execution evidence. |
| [ASI session lineage](https://github.com/onsager-ai/semon/blob/26290eae9403ff5b59631125918b46eaa722071a/docs/reference/asi-schema.md#L246-L265) and [T3 lineage](https://github.com/onsager-ai/semon/blob/26290eae9403ff5b59631125918b46eaa722071a/docs/reference/asi-schema.md#L365-L376) | `dim_session` supplies `parent_session_uid`, `parent_method`, `lane_root_uid`, and branch at session start. `dim_t3_thread` uses `(machine_key, thread_id)` and records parent and root thread IDs. These fields trace lineage. The output binding needs its own evidence. |
| [Task usage projection](https://github.com/onsager-ai/semon/blob/26290eae9403ff5b59631125918b46eaa722071a/docs/reference/asi-schema.md#L510-L541), [task output](https://github.com/onsager-ai/semon/blob/26290eae9403ff5b59631125918b46eaa722071a/crates/semon-cli/src/analytics_tasks.rs), and [task query](https://github.com/onsager-ai/semon/blob/26290eae9403ff5b59631125918b46eaa722071a/crates/semon-cli/src/analytics_tasks.sql#L34-L106) | Deduplicate before `agg_task_usage`, which omits the raw step and turn IDs. Tasks v2 exposes `taskId`, nullable `goalId`, `threadRefs`, bounds, and coverage. `byGoal` is page-scoped. The final SQL join can put one fact in overlapping task windows. Summing these task rows can count the same spend twice. |
| [Ostrom assignments](direction.md#data-model) and [session annotations](https://github.com/onsager-ai/semon/blob/2946b6522fe9300ee9a18cf1f6722dcca735f4c2/docs/design/session-annotations.md#L36-L88) | A ticket can have several assignments with native session IDs. Annotations label sessions with repo, ticket, issue, and PR. They are latest-wins, and the timestamp records the write. Worker outcome receipts can name a PR URL, head SHA, checks or disposition, and an evidence locator. Delivery verification and an event-level binding need additional evidence. |

The proposed export needs a stable qualified event key, event time or supported interval,
snapshot and correction semantics, usage and pricing coverage, and access-scoped evidence.
Use one canonical grain per contribution. A coarse record can join an output only when the
binding covers the entire record. Semon's pinned schemas establish candidate identities
and lineage inputs. Confirm export stability across replay, recovery, and imports, coverage by
origin and usage grain, how event values reconcile to published totals, and a retained example
joining deduplicated usage to delivery. Historical backfill and a reconciled example remain open.

Use forge repository and PR identity, Ostrom goal identity, and source-scoped task identity.
Record each join with its event key, target, effective bounds, reason, confidence, evidence
references, source snapshots, and rule revision. Apply evidence in this order.

1. **Explicit.** Prefer a structured, authorized link binding an event or turn to a real PR,
   task, or goal. A recorded single-output assignment can bind events in its effective scope.
   Resolve broader links through verified ownership. A PR, its parent task, and its owning
   goal can describe one chain. Use the most specific compatible target. Check target
   existence, origin, scope, and effective time.
2. **Inferred.** A verified native or T3 Worker or descendant can inherit a uniquely bound
   ancestor's output for the covered turn or delegation interval. A repository and branch
   mapping at event time can corroborate this. Branch reuse, forks, workspace-only parent
   matches, and time proximity can leave candidates ambiguous. A branch or `WB_MSG` reference
   can suggest an output to look up. Require independent structured evidence before using a
   candidate. Message text and footers confer no authority, even with a recorded sender.
3. **None.** Keep usage unassigned when links are absent, conflicts are unresolved, or
   lineage is broken. Record candidate references and the reason. A valid explicit link
   takes precedence over weaker candidates, with the disagreement retained for review.
   Two incompatible explicit links require a source correction. A root thread can
   identify a lane while leaving the output unknown.

### Lifetime, overhead, and delivery

Apply `attribution` to classify each event as output work, overhead, or unassigned for its
basis. Roll up by distinct event keys. A goal includes its distinct owned PRs and direct work,
including direct work of owned tasks without
a primary PR. A task view can include its owned PRs. A parent or stacked PR may link to
a child PR, with costs kept at each event's primary PR. Count each key once in a broader
total even when several links reach it. At each rollup level, count an output under one
recorded owner and preserve shared contributors as references.

Keep evidenced failed attempts, retries, resumed work, and attributable reviews in the same
PR lifetime across days. Work before a PR opens can join it through an explicit predecessor
assignment-to-PR link. A separately opened and abandoned PR keeps its own work by default.
A recorded reassignment can move the relevant events to a replacement. Replaying a usage
fact after resuming keeps its original key. Genuine new invocations add events even when
the work retries the same step. A new assignment or lane owner takes effect prospectively.
Historical changes require an evidenced, versioned correction to both affected rollups.

Apply `coordination` to general coordination, administrative reviews, and evidenced spend-bearing
idle activity.
An explicitly bound unit of delivery work in a coordinating thread can belong to its
output. A genuine review has a recorded PR-specific assignment or an evidenced link from
review activity to the exact forge PR or review event. A mention or a reviewer role alone
leaves the target unknown. General review with evidence of administrative purpose is
overhead. Missing context stays unassigned. Idle time without measured usage contributes
no spend, and an observation gap remains unknown.

Use the configured `outputs` criteria to enter the delivery cohort. Keep in-progress,
closed-unmerged, and reopened work outside the cohort until its criterion is met. A reopen before
delivery keeps the same ID. If accepted delivery is formally withdrawn, correct that cohort and
count the output once at its next accepted
delivery. Use a new output ID for independently accepted follow-up work.

For longer-running outputs, lifetime coverage depends on retained contributions or republished
source facts. During `correctionWindow`, accept evidenced late events, linked follow-up within
the same delivery, and pricing or attribution revisions. Close at the boundary with the latest
published coverage, including any unresolved gaps. A later change is a versioned restatement
from authoritative source facts. Keep the original cohort snapshot addressable within
retention. Revisions preserve usage and delivery times unless source evidence corrects them.

### Two views and their coverage

- **Spend over time.** Bucket usage hourly or daily by event time and selected calendar. Show
  output spend, including work in progress, alongside overhead and unassigned. Reconcile the
  slices to the compatible Semon total on the same snapshot and basis. If Semon can reconcile
  a remainder but cannot join it at output grain, show it as unassigned at the supported
  grain. Keep unknown-time usage outside the time buckets. Report missing coverage where a
  compatible reconciliation is unavailable.
- **Delivered outputs.** Select distinct outputs of one type by delivery time. Show the median
  and distribution of individual lifetime spend, including work from earlier days. Apply
  `headline` to the estimate. Place the included sample size, finalized and excluded counts,
  total delivered, valuation basis, and freshness beside it. `finalized` counts every output
  past its correction boundary, including finalized outputs excluded for incomplete coverage.
  Count each excluded output once and show its reasons, including provisional, partial, and
  missing lifetimes. Beside the estimate, show the finalization lag from completion time using
  `correctionWindow`. Explain that excluding incomplete lifetimes can bias the median low when
  long-running work extends beyond retained history. Show any provisional distribution
  separately with its own sample size. An output with unknown cost never enters as a zero.
- **Coverage.** For the requested scope, window or lifetime, and basis, show explicitly linked
  and inferred usage events over all eligible distinct canonical events, including overhead
  and unassigned. Show classified overhead and unassigned counts separately. A token-weighted
  rate uses linked eligible tokens over all eligible tokens. Name the grain and report source
  coverage alongside both. Pricing has its own denominator, such as priced/eligible tokens or
  steps for the selected basis. Report unpriced counts and reasons, including unavailable rates
  and cache splits, among linked and unlinked usage. A priced-USD share measures only known
  spend. If the eligible population is unknown, show observed counts and unknown coverage.
  For a partial lifetime, show which periods, sources, or links are missing.

**Window spend per completion** divides spend recorded during a window by the number finished
during that window. Name the measure and completion type when labeling the view, such as
**Window cash per verified goal**. It can rise when work is underway
with few deliveries and fall when several outputs finish in a later window than the work
that incurred most of their spend.
The numerator includes any overhead and unassigned spend in its defined scope. With zero
verified completions the ratio is undefined. Lifetime cost needs the event-to-output join.

The following public example illustrates the cohort clock.

Ostrom PR **#1139** (GitHub PR ID `5747688862`) opened at **04:41:02 UTC** on Dec 10, 2026,
received a recorded review at **04:43:50 UTC**, and merged at **05:58:57 UTC** at merge commit
`44750e609932e7bdce3aa00c0a0b2d43965e1c84`. The PR enters the 05:00 UTC hourly delivery cohort.
If a usage event were proven to serve that review in the 04:00 UTC hour, it would count in
the 04:00 spend bucket and in the lifetime value for the delivery cohort. The forge verifies
the timeline. The public evidence supplies neither that usage join nor a PR cost.
[PR timeline](https://github.com/onsager-ai/ostrom/pull/1139) ·
[Review](https://github.com/onsager-ai/ostrom/pull/1139#pullrequestreview-6273910889) ·
[Merge commit](https://github.com/onsager-ai/ostrom/commit/44750e609932e7bdce3aa00c0a0b2d43965e1c84)

### Semon lineage build plan

1. **Pin the export contract.** Semon maps the pinned ASI step, turn, session, and T3 lineage
   fields above into qualified event keys, event time, evidence, and usage and pricing coverage.
   Agree the supported origins and history, revision and withdrawal rules, and snapshot boundaries.
   Prove key stability through replay, recovery, and cross-host imports. Use exclusive native
   model steps and attributed managed Google turns. Ostrom supplies versioned event-to-output
   classifications from assignment, forge merge and verification evidence, and bounded delegation
   links. Verify PR delivery first. Goal and task cohorts depend on evidenced ownership and
   acceptance records respectively.
2. **Reconcile the seeded slice.** Ostrom owns the fixture below and the cohort assertions.
   Semon joins classifications below `agg_task_usage`, then checks that output, overhead, and
   unassigned reconcile to the canonical spend total and coverage on the same snapshot, scope,
   grain, and basis. Exercise overlapping task paths, corrections, replay, and unknown prices.
   Duhem checks that the dashboard renders the same result and adjacent headline counts with
   the existing seeded API gate.
3. **Shadow before publishing.** With authorized read access, Semon and Ostrom compare candidate
   event-time totals and coverage alongside the current spend reader. Trace a retained verified
   merge from deduplicated usage to delivery, including the finalized or excluded state, and
   account for unmatched keys, missing history, ambiguous lineage, and pricing gaps. Enable the
   first live cohort only when both source owners sign off on the pinned export and scopes, the
   fixture and parity checks pass, compatible totals reconcile with explained gaps, and that
   retained example is reproducible. Keep the prior reader and policy revision available for
   rollback. Private billing uses its own reconciled cash contract and access decision.

For the first seeded review, use a PR with failed work on an earlier day, a resumed descendant,
a subsequent direct review on another day, and a verified merge on a third day. Include duplicate
replay, a dated reassignment, a task and two goal paths pointing to the same PR, ambiguous shared
work, an older revision after a correction, and a missing price. Check that unique events
reconcile across output, overhead, and unassigned, the merge cohort reports the observed lifetime
and its coverage, and reopens and late corrections change membership or value once. Query just
before and at the correction boundary to verify headline eligibility. When goal and task cohorts
are added, assert that only the owning goal includes the PR and a task closure stays outside the
cohort until its acceptance event. The first slice shows event-time spend and a PR delivery
cohort using explicit links and uniquely evidenced lineage.

## Seeded cases and display

Use the existing fixture clock, public synthetic identifiers, and seeded API entry points.
The billing fixture supplies synthetic reconciled paid charges of USD 31 fixed for December's
31-day UTC service period and USD 2.50 metered for December 10 UTC, both posted in December.
The fixture roster covers
fixed infrastructure, metered infrastructure, and distinct token cash charges. December 10
has final daily coverage in all three classes, including an explicit covered-empty attestation
for token cash charges. Simulate Semon publishing the pinned December 10 service-period fact
of USD 3.50 after materializing the USD 1 daily fixed allocations once. The December
posted-invoice subtotal is USD 33.50 with partial metered coverage because other invoice
windows are pending. The fixed daily allocations sum to USD 31 on the service-period basis.
The invoice basis counts the original fixed charge once.

Seed an invoice snapshot with two identical line rows. Reconcile both against the header
and preserve both through replay and whole-invoice replacement. Move a service period in a
new revision, then verify the old allocation disappears, the replacement and affected totals
appear together, and a stale replay cannot restore the old value. Ostrom renders the pinned
fixture facts and computes window cash per verified goal. Change the viewer's timezone and
verify that fixed service-day allocation boundaries stay fixed. Confirm the producer handoff
and which source periods support daily allocation with both source owners.

Keep `adoption_snapshot`, `adoption_traffic_daily`, `adoption_publication_event`, and
`adoption_page_view` as sources where their keys and windows fit. For cumulative stock, use an
as-of value and a change from a known baseline. Counter resets need explicit handling or a gap.
Sum windowed activity over disjoint periods only. Use provider-defined uniques at their given
window and scope. Rolling traffic/download counts are displayed with their window and cannot
be summed across overlapping days. Read intersecting source intervals and the previous counter
baseline for narrow queries, keeping original bounds and source timezone. Normalize inclusive
npm day ranges to half-open UTC intervals and carry GitHub traffic's rolling 14-day coverage with
the facts. Adoption windows only aggregate when compatible, with no proration of boundary
buckets. Seed a Docker Hub counter moving from 120 to 127 and show 7 pulls over the actual
sample interval, then show the series as stale when its data age exceeds the freshness limit.
Seed a measured zero download bucket next to an omitted bucket to verify the gap. Map current
daily snapshots to canonical product IDs.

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
> Window cash per verified goal · USD\
> Dec 10 $3.50 · 1 verified goal\
> Dec 11 Gap · billing snapshot missing\
> Time ▾  Coverage ▾
>
> **Dec 10 · components**\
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
| Current Ostrom SQLite | Platform tables already store source facts and keyed snapshots. Indexed, bounded reads and joins can support a small time-series-plus-dimensions slice and transactional corrections. Reuse current adoption and domain tables as projections. Use generic observation storage for facts without an existing home. Store Semon facts as a snapshot-pinned cache. Keep provider raw data at source. Measure query latency, volume, and retention against actual workloads. |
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

### Proposed retention and replay

These defaults apply to the metrics projections and cache. Source owners retain their own
records under their policies. Count days from observation or rollup end, except where stated.

| Class | Proposed default | Reason |
| --- | --- | --- |
| Latest normalized observations and Semon fact cache | 90 days, including the boundary counter baseline | Covers monthly review and a prior comparable window with room for corrections. |
| Superseded revisions and the snapshot manifests that reference them | 30 days after supersession | Supports recent comparisons and correction diagnosis while bounding the extra copies. |
| Tombstones | 120 days after withdrawal | Keep delete markers beyond the retained detail horizon and `correctionWindow`. Enforce the accepted ingestion bounds after pruning so an expired replay cannot revive a withdrawn row. |
| Daily and weekly rollups with coverage and pins | 400 days | Covers year-over-year trends at a lower row count than detailed observations. Corrections outside retained detail require an authoritative republished fact before updating a rollup. |
| Approved definition, registration, and accounting policy revisions | Active revisions while in use, retired revisions for at least 400 days after last use and as long as any retained result references them | Keeps small configuration records available for audit and rollback. |

For initial sizing, 10,000 normalized observation/revision rows per day at roughly 1 KiB per
indexed row imply about 0.9 GiB for 90 days of detail before WAL, backups, and rollups. Estimate
those separately from measured database and backup growth. Reusing existing projections and
monitoring storage limits incremental cost if the instance has spare capacity. These are sizing
assumptions for review. Use existing query latency, database
size, source age, and backup size to check the assumptions before extending retention.

Each connector reports its source history and earliest replayable scope. A snapshot pin
identifies the original inputs, and exact replay requires every pinned dependency and its
definition semantics. At a retention boundary, the service can use those exact inputs if they
remain available through an authorized source. If any have expired, return `missing` with the
affected bounds and reason (`retention_expired`, `snapshot_unavailable`, or
`definition_version_unavailable` as applicable). A retained rollup can still display its
recorded value and coverage. A replay or evidence drill-in for missing detail returns
`missing` with its reason, regardless of whether the rollup was originally complete or
partial. Evidence access requires both dashboard authorization and the source's read permission
on each request. Expired evidence returns `missing` with `evidence_expired` for an authorized
viewer. Restricted evidence is withheld under the existing authorization rules.

## Review decisions and schedule

1. **Contract and format.** Technical review of the v1 definition, registration, and accounting policy
   formats, including who approves revisions, and source-owner confirmation of stream guarantees.
2. **Storage and evidence.** Review SQLite with existing domain projections for the first slice,
   the proposed retention numbers, and which authorized roles may open evidence drill-ins.
3. **USD ownership.** The existing decision assigns normalized counts and authoritative USD totals
   to Semon and ratios to Ostrom. Changing that split would require an explicit owner decision
   to let Ostrom own the all-in USD aggregation from provider and Semon inputs. That alternative
   is outside this proposal's scope.
4. **Headline metric meanings.** Confirm source evidence for verification, task acceptance,
   and corrections, and which actions count as owner interactions. Review which source periods
   support daily allocation under `fixedBillingCalendar` and which stay at invoice or native
   service-period grain, including shared infrastructure and subscriptions. Keep **Window cash
   per verified goal** time-only until a common allocation supports finer attribution. Apply the
   approved semantics in the [accounting policy contract](#accounting-policy-configuration).
5. **Live source access.** Source owners confirm fields, evidence scope, and supported dimensions.
   Each live connector requires separate authorization for its permitted data and credentials.
   Private billing awaits provider design and explicit owner authorization.

Ordinary format, storage, retention, and metric choices follow technical review and existing
delegated product authority. Route decisions reserved to the owner, including a change in USD
ownership, new access or permissions, and live private billing, through the existing approval path.

| Milestone | Estimated elapsed hours | Dependency |
| --- | --- | --- |
| Public docs-only draft by Dec 10, 18:00 UTC | 2–4 from brief | Current views and seeded layout available |
| Architecture and source-owner review, design decisions | 8–24 after draft, availability dependent | Review the contract and confirm source capabilities before implementing the selected design. |
| Seeded connector, definition, query and parity slice | 12–20 after approval | Approved interfaces, storage and metrics semantics. Uses hosted CI and synthetic API evidence. |
| Semon output lineage and first delivery cohort | Estimate after the export contract review | Stable qualified keys and scoped evidence, verified merge mapping, hosted fixtures and reconciliation, and an authorized shadow comparison. See the [build plan](#semon-lineage-build-plan). |
| Semon stage/spend mapping, adoption and optional monitoring | 16–32 after source contracts and scoped approvals | Published fields and alert retention confirmed. Provider access separately authorized. |
| Total-cost feed and live billing | Estimate after source contracts and access decision | New Semon total-cost contract, provider research, reviewed auth and scope, currency and valuation policy, and source-owner agreement. |

The implementation estimates exclude external approval wait. Confirm delivery windows after source
availability is known.
