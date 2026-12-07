# Ostrom Control Model

**Part 1 — Measure & Signal Inventory, Control Levers, and Draft Decision Rules**
(2026-12-07). Owner decision “Control model first” (Coase `3cbc4675:2494`, amended
by `3cbc4675:2496` and `3cbc4675:2497`).

The Cockpit mockup is parked. This part has **no UI and no automated actuation**.
Actuation waits for signed per-agent identity (OM-08, OM-14). **Section 3 is DRAFT**
pending Hayek’s scaling-control research (Coase `3cbc4675:2495`).

Inputs from December 6, 2026.

- Hayek’s [Agent Communication study (`d88a308d`)][comm].
- Hayek’s [Final Worker-tier Pilot readout (`3e8b0f64`)][pilot].
- Onsager’s [dependency-layer rules OM-11–OM-16 (`36ea8f3b`)][om], adopted in onsager#11.

## 1. System health measures

1. **Cost per accepted deliverable (USD / accepted unit).** Divide in-window spend by
   accepted units at fleet, lane, and model scope where the denominator exists. Show
   priced-token coverage (%) and valuation basis (exact, proxy, or range).
2. **Quality.**
   - **First-pass CI / Duhem (%).** Report each verifier’s first-attempt passes
     divided by eligible first attempts with an observed verdict. Show coverage.
   - **Rework (counts and %).** Count multi-fail PRs (`consecutive_failures > 1`),
     `two_failure_stop` events and friction `correction`s. Track the share of Worker
     tasks with a retry or re-dispatch.
   - **Incidents (counts and %).** Count P0/P1 outages, thermal shutdowns, rollbacks,
     and postmortems. Track monthly owner-action success against 99.5% and flag 7d
     consumption above 50% of the monthly error budget.
   - **Avoidable owner ops (Hayek KR2).** Count avoidable owner messages per day
     and their share of owner messages. Targets are ≤10/day, ≤20% when N ≥30,
     and zero roster or memory slips.
3. **Throughput (accepted deliverables/day).** Count merged PRs, completed weekly
   goals and completed tasks by type. A single fleet total needs deduplication.
4. **Velocity, ask to live (minutes, p50/p90).** Measure ask or decision → dispatch
   → merge → live production promotion. Show owner decision wait, task wall-clock
   and Worker active time, dispatch-to-merge, and merge-to-live.
5. **Coordination load.** Track tagged `WB_MSG` per accepted deliverable and routine
   direct messages as a share of Chief of Staff inbound. Track Chief hub share
   (% of tagged peer traffic touching Coase, with the remainder lateral).
   Watch backlog depth and oldest age, `meanPickupMinutes`, p90 queue wait and open
   turnaround waits. Hayek observed a hub share of 72.7% → 40.8% and about 67%
   routine-tagged inbound on Dec 6. The Dec 6 window was partial with one stale host.
   Coase’s 17.6 min p90 queue wait and 19.6 s median turn measure different intervals. [Study][comm]

## 2. Control levers

Authority follows `team-policy.md` §2. Each lever remains a human decision in Part 1.

| Lever | Control surface and bounds | Current authority | Actuation precondition |
| --- | --- | --- | --- |
| Agent count per lane | Set roster status or park/wake via `PUT /v1/lanes/:slug/roster`. Adjust concurrent Worker dispatches within host CPU caps and the thermal gate on `hp-code-1` and `hp-code-2`. Queue eligible work sequentially on `build-sg`. | Manager adjusts in-lane Worker concurrency within caps. Chief of Staff parks or wakes pooled lanes. Owner approves new standing lanes or cap raises. | Signed per-agent identity and verified authority on the owner API. |
| Model mix per job kind | `workers.yml` ladder has L1 luna / hydrogen / haiku-review, L2 sol / neon / sonnet-review, and L3 opus with owner approval. Job routing covers `repo-change`, `repo-change-broad`, `review`, `ci-log`, `research`, `docs-draft`, `infra`, `browser`, and `data`. Ostrom’s [Router model selection](model-selection.md) works within operator-selected models and efforts. | Manager routes within the ladder. Chief of Staff owns ladder edits through a PR under §2. Owner approves L3 overrides and the three-way model split. | Signed per-agent identity and verified routing authority for automated lever changes. |
| Communication allowance | Set who may message whom and the budget in messages per accepted deliverable. Pull status, ETAs and acknowledgements from Ostrom checkpoints and announcements (OM-09, AMS Ch. 3). Use lateral T3 for peer action and Coase for Chief/owner decisions. Push decisions, blockers, reviews, handoffs, urgent alerts and explicit direct requests. Bypass batching for owner gates and deadlines under 1h (4/12 routine-tagged messages in the Dec 5 audit). | `team-policy.md` sets routing. AWB’s Chief intake hook advises and delivers all messages. | Enforced per-sender budgets or allowlists require signed per-agent identity (OM-14). |

Dec 1–6 pilot (2,767 attempts across jobs). For `repo-change`, luna accepted 60.1%
at $0.0309 per acceptance and 2.10 min p50 active time. Sol accepted 58.3% at
$1.3157 and 5.52 min. Managers routed harder work to sol. These observational
results cannot establish a tier effect, and the roughly 42× priced cost spread
makes unnecessary upshifts expensive. [Pilot readout][pilot]

## 3. Decision rules — DRAFT

**DRAFT.** Calibrate and finalize this section after Hayek’s scaling-control study
(`3cbc4675:2495`). Standing policy continues to apply.

| Rule | Measure trigger | Lever move | Guardrail | Calibration status |
| --- | --- | --- | --- | --- |
| R1 · Scaling brake | Messages/deliverable or queue wait grows faster than accepted throughput across comparable windows, or Coase p90 exceeds 17.6 min while throughput is flat. | Stop scaling or cap lane concurrency. | Compare matched windows and feed coverage. Treat 17.6 min as an observed baseline. | Draft · Hayek to calibrate marginal returns, comparison window and ratio. |
| R2 · Scale-up gate | Queue waits stay bounded, first-pass CI/Duhem stays stable, thermal headroom is clear and Chief hub share is flat or falling. | Raise Worker concurrency or wake a pooled lane. | Stay within host caps and roster authority. Track accepted throughput after the move. | Draft · Hayek to calibrate. |
| R3 · Model downshift | Cost per acceptance rises without a gain in first-pass rate, rework, or incidents. | Shift the job kind from L2 toward L1. | Match task complexity and spend coverage across cohorts. | Draft · Hayek to calibrate. |
| R4 · Upshift and stop rework | Failure is due to task complexity, or two attempts on one task or PR have failed. | Consider a one-tier upshift for complexity. Stop after two failures. | Written diagnosis logged in Ostrom and a clean-slate brief before attempt three. Never a fourth attempt. | Stop rule is standing. Hayek to test escalation triggers by job kind. |
| R5 · Communication tightening | Routine direct share to Coase or messages per deliverable spikes. Dec 6 showed ~67% routine-tagged inbound and 46 tagged messages on one 5.5h share-link chain. | Tighten the budget and move routine updates to Ostrom pull reads (OM-09). | Keep deterministic urgency bypass for owner gates and deadlines under 1h (4/12 in Dec 5 audit). | Draft · Hayek to calibrate. |
| R6 · Reliability freeze | Failures in 7d consume >50% of the monthly 0.5% owner-action error budget, or any owner action breaks. | Freeze unrelated shipping and hold scale-up on the affected lane. | Live verification before resuming. A second incident of the same class across lanes triggers shared design review. | Shipping freeze and repeat-incident review are standing. Scale-up hold is draft. |

## 4. Measure & signal inventory

| Layer | Owners |
| --- | --- |
| L1 · Outside | T3, GitHub, Magpie, Alertmanager |
| L2 · Facts | Semon, Duhem, Tolmap, Kirzner |
| L3 · Control | Ostrom |
| L4 · Read | Hayek, Ostrom UI and digest, Budget alerts, AWB contact list |

Reads go strictly downward, live through the owner’s documented API
(OM-11/12). Show source age and keep the last value with its observation time
or show unavailable on failure (OM-10/11). Duhem, Tolmap, and Alertmanager probes
may check any layer read-only. Ostrom reads their verdicts as facts.
OM-13 prohibits cross-app timer copies. OM-14 requires writes to the owner API
with verified caller identity. OM-15 allows pinned shared design tokens.
OM-16 requires Chief of Staff review of new connections and owner approval
for layer changes. [Operating model][om]

**Live** means an owner read or a current Ostrom-owned rollup. **Partial** means
a proxy, limited coverage, or a scheduled copy. **Gap** means the measure lacks
a durable signal. Route and field references are pinned to the
[Ostrom API][api], [capabilities](platform-capabilities.md), [store][store],
and [Semon wire contracts][semon].

| Measure | Owner (Layer) | Existing Owner API & Age | Status | Gaps & OM-11..OM-16 Notes |
| --- | --- | --- | --- | --- |
| Cost per accepted deliverable | Semon (L2), Ostrom (L3) | Semon `GET /api/analytics/spend` (`semon-analytics-spend/v2`, `pricing_coverage`). [`SemonSpendClient`][client] reads live with a 60s cache, serving the last value or unavailable on failure. Ostrom maps scopes via [roster attribution][attribution] and derives per-window `observedAt` from `generated_at_utc`. Read `GET /v1/analytics/summary`, `/v1/factory`, `/v1/spend/summary`, `/v1/dashboard`, `/v1/digest`. | **Live** PR/goal, **partial** fleet units | `costPerMergedPr` and `costPerGoalDone` use priced spend. Live path follows OM-11–13 ([42231267][base]). Briefings, QA and ops lack a common denominator. Per-task USD comes from the Semon tasks timer copy. |
| First-pass CI | GitHub (L1), Ostrom (L3) | `GET /v1/analytics/summary` (`quality.repoChecks`), `GET /v1/factory` (`ciFailureRate`, `ciVerifiedMergeRate`), and `GET /v1/github/prs` (`lastCheckedAt`, `consecutiveFailures`). | **Partial** | Current rollups, failing head streaks and verified merges are available. First-push verdict history is a gap. |
| First-pass Duhem | Duhem (L2 probe) | Dashboard defines `GET /api/runs.json`, `/api/overview.json`, `/api/verifications.json`, `/api/verifications/{name}/history.json`. Verdicts arrive through GitHub checks or `WB_MSG` receipts. [Duhem routes][duhem] | **Gap** | Ostrom has no live shared Duhem verdict read or cross-lane first-pass/retry rollup. A shared connection needs OM-16 review. |
| Rework | GitHub (L1), Ostrom (L3), Semon (L2 historical) | `GET /v1/analytics/summary` (`quality.repoChecks[].multiFailPrs`, `quality.policyEvents`, `quality.openFriction`), `GET /v1/policy/events` (`two_failure_stop`), `GET /v1/friction` (`correction` and `policy_break`). Use check and record timestamps. | **Partial** PR and policy, **gap** Worker retry rate | Semon retired `GET /api/analytics/pilot-attempts` (404 after Dec 6 stop, `3cbc4675:2468`). Historical attempts cannot supply a current first-attempt or re-dispatch denominator. [Semon retirement][retired] |
| Incidents and owner-action SLO | Alertmanager/Prometheus (L1), Ostrom (L3) | `GET /v1/health/summary` and `/v1/dashboard`. `ownerActionSlo` shows 24h/7d/30d success and burn. Fail-soft `hostMetrics` uses a 30s cache and `observedAt`. | **Partial** | Live host alerts and Ostrom operator-action/decision-delivery SLO. Structured P0/P1, revert/rollback, thermal-shutdown and postmortem counts are missing. Postmortems are Markdown records. |
| Avoidable owner ops and audits | Semon (L2 raw), Ostrom (L3 legacy), Hayek (L4 KR2) | Semon `GET /api/analytics/owner-interactions` (`semon-owner-interactions/v1`, `generatedAt`, source coverage). Ostrom `GET /v1/owner-interactions` and `/v1/factory` overlap via legacy rollups. KR2 tags (`avoidable_ops`, memory slips) and dated audits lack an owner API. | **Partial** raw, **gap** KR2 | Retire collector overlap after parity (OM-13). Ostrom cannot read upward from Hayek (OM-11). [`OSTROM_QUALITY_AUDITS_PATH`][audits] crosses OM-12 if fed another app’s file. Keep KR2 at L4 beside Ostrom ratios, or use an approved L2/L3 source (OM-16). |
| Accepted deliverables/day | GitHub (L1), Semon (L2), Ostrom (L3) | `GET /v1/analytics/summary` (`delivery.mergedPrsByRepo`) and `/v1/factory` (`ownerInteractionsPerUnit.{mergedPrs,completedGoals}`) for the requested window. Semon `GET /api/analytics/tasks` (`semon-analytics-tasks/v1`, `totals.byStatus.done`, `byLane`, `byGoal`, `generatedAt`). | **Live** PRs/goals, **partial** tasks and other units | Semon task facts arrive in Ostrom via the 10-minute [`ostrom-semon-sync.timer`][timer] (OM-13). A cross-lane accepted-deliverable registry is missing. |
| Velocity, ask to live | Semon (L2), Ostrom (L3) | Semon `GET /api/analytics/tasks` (`actualWallClockMinutes`, `workerActiveMinutes`, `estimateMinutes`, `isPastEta`, from timer copy). Ostrom `GET /v1/analytics/summary` has `quality.feedbackLoops` (`taskTurnaround`, `ownerDecisionWait`, `dispatchToMerge`). `GET /v1/factory` has `goalCycleTime`. | **Partial** segments, **gap** ask-to-live | `dispatchToMerge` joins `github_merged_pr` to historical `pilot_attempt.head_sha`. Needs non-pilot dispatch linkage. Checkpoints can carry free-text production promotions. A structured promotion timestamp is missing. |
| Messages/deliverable and routine-direct share | Semon (L2), Ostrom (L3 denominator) | Semon `GET /api/analytics/communication` (`semon-analytics-communication/v1`, `generatedAt`, `asiSnapshot`). `summary.current` and `summary.prior` contain `messages`, `routineStatusDirect`, `routineStatusDirectShare`, `triageKeep` and `triageDropCandidate`. Also `byLaneDay` and `byPair`. | **Partial** traffic, **gap** ratio | Semon covers tagged `WB_MSG`. Check `/api/analytics/completeness` and `/api/analytics/checkpoints` for source age. Ostrom’s timer saves `semon_analytics_snapshot`. `GET /v1/semon/analytics` returns snapshot metadata without the communication payload. No live join to accepted units (OM-13). |
| Chief hub share | Semon (L2), Ostrom (L3 lane mapping) | The live communication report has `messages` and inbound `directToChief` in `summary.current` and `summary.prior`, plus `byPair` and `sources.chiefThreadId`. | **Partial** | Bidirectional hub share also needs Coase outbound from `byPair`. Ostrom lacks a live read. `byPair` exposes Semon lane labels. Emit host/thread facts and apply roster attribution in Ostrom, following spend v2 (OM-11/12). |
| Queue and turnaround waits | T3 (L1), Semon (L2), Ostrom (L3) | Semon communication has `queueBacklog` (`host`, `lane`, `status`, `count`, `oldestRequestedAt`, `oldestAgeMinutes`), `summary.current.meanPickupMinutes` and `turnaround.laneToCoase` / `coaseToOwner` medians plus `coaseToOwner.openWaits`. Ostrom `GET /v1/waits`, `/v1/lanes/checkin`, and `/v1/analytics/summary` (`quality.feedbackLoops.ownerDecisionWait`) expose local waits. | **Partial**, **gap** p90 | Semon supplies live backlog, mean pickup and median turnaround at the report’s age. The Dec 6 Coase p90 came from ad hoc ASI analysis and has no field in the live API. |

### Priority signal gaps and layer-rule cleanups

- Replace non-spend Semon timer copies with live owner reads and retire the legacy interaction collector after parity (OM-13).
- Read coordination live with feed age, add p90 pickup to Semon, and map host/thread scopes in Ostrom.
- Define accepted-unit records, production promotion timestamps and post-pilot dispatch-to-merge linkage.
- Review a Duhem verdict connection (OM-16) and restore strict first-push CI and Worker retry measures.
- Keep KR2 at L4 or approve a lower-layer facts API. Remove cross-app quality-audit file reads.
- Capture structured incident, shutdown, and rollback counts linked to the existing postmortems.

[comm]: https://github.com/onsager-ai/hayek/blob/d88a308d/briefings/2026-12/2026-12-06-agent-communication-landscape.md
[pilot]: https://github.com/onsager-ai/hayek/blob/3e8b0f64/briefings/2026-12/2026-12-06-worker-tier-pilot-final-readout.md
[om]: https://github.com/onsager-ai/onsager/blob/36ea8f3b/docs/operating-model.md#dependency-layer-rules-owner-adopted--2026-12-06
[api]: ../src/platform/api.ts
[store]: ../src/platform/store.ts
[semon]: ../src/platform/semon-api.ts
[client]: ../src/platform/semon-spend-client.ts
[attribution]: ../src/platform/semon-spend-attribution.ts
[base]: https://github.com/onsager-ai/ostrom/commit/42231267
[duhem]: https://github.com/onsager-ai/duhem/blob/4fdacbeb22ff7e640813f8001ddd58068b720e3e/crates/duhem-dashboard/src/server.rs
[retired]: https://github.com/onsager-ai/semon/pull/895
[audits]: ../src/platform/quality-audits.ts
[timer]: ../contrib/systemd/ostrom-semon-sync.timer
