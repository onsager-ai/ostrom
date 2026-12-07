# Ostrom Control Model

**Finalized Control Model (Shadow / Advisory Mode)**
(2026-12-07). Owner decision “Control model first” (Coase `3cbc4675:2494`, amended
by `3cbc4675:2496` and `3cbc4675:2497`).

The Cockpit mockup is parked. **No UI and no automated actuation.**
Run the rules in **shadow/advisory mode for 14 calendar days** after closing the priority signal gaps.
Automated actuation waits for signed per-agent identity (`OM-08`, `OM-14`) and separate approval.

Inputs from December 6–7, 2026.

- Hayek’s [scaling-controllability study][control-briefing] and [research brief][control-brief] (`onsager-ai/hayek@2960f530`, Coase `3cbc4675:2495`). [Hayek PR #116](https://github.com/onsager-ai/hayek/pull/116)
- Semon’s Dec 6 cost breakdown (`7d4b112e:296`, Coase `3cbc4675:2509`) and Hayek’s alignment notes (`52ed9c4d:418`).
- Hayek’s [Agent Communication study (`d88a308d`)][comm].
- Hayek’s [Final Worker-tier Pilot readout (`3e8b0f64`)][pilot].
- Onsager’s [dependency-layer rules OM-11–OM-16 (`36ea8f3b`)][om], adopted in onsager#11.

## 1. System health measures

1. **Cost per accepted deliverable (USD / accepted unit).** Divide in-window spend by
   accepted units at fleet, lane, and model scope where the denominator exists. Show priced-token coverage (%).
   Always report the three money classes separately. Never sum them into one headline as the Dec 6 `$916` figure did.
   - **Exact real compute** (`metered_exact_usd` / `exact_usd`) was `$370` on Dec 6.
   - **Flat-subscription list-price shadow** (`antigravity_list_usd`) was `$401` at notional list prices. The flat plan charges no marginal cash for that usage.
   - **Proxy / range estimates** (`proxy` / `range`) were `$145`, about `$120` overstated.
2. **Quality.**
   - **First-pass CI / Duhem (%).** Report each verifier’s first-attempt passes
     divided by eligible first attempts with an observed verdict. Show coverage.
   - **Rework (counts and %).** Track multi-fail PRs (`consecutive_failures > 1`), friction
     corrections, stops and Worker retry/re-dispatch rates. Dec 1–7, 58/81 friction entries
     were `two_failure_stop` and 59/100 recent policy events were `pr_green_ci`. [Controllability brief][control-brief]
   - **Rework cost (USD and %).** Track exact real compute spent on failed attempts, re-checks and rework loops, and its share of real compute.
     Duhem re-checks (`$163`, the largest driver) and Ostrom Phase-2 rework loops accounted for the bulk of Dec 6’s `$370` real compute (Semon `7d4b112e:296`, Coase `3cbc4675:2509`).
   - **Incidents (counts and %).** Count P0/P1 outages, thermal shutdowns, rollbacks and postmortems.
     Track unplanned reverts per PR and monthly owner-action success against 99.5%. The Dec 4
     local-check trial logged 57 thermal-gate exits on `hp-code-2`, then 0 on Dec 5–7 after the CI-only revert. [Controllability brief][control-brief]
   - **Owner ops and audits.** Hayek’s weekly KR2 (`goal_49efb0478597`) is “Run independent
     verification trial and Coase Rules audit”. Window 1 starts `2026-12-07T00:00Z`. Window 2
     retirement requires ≤5 min/week of owner time and ≤10 min p90 delay. The paired KR2
     avoidable-ops ledger targets ≤10 messages/day, ≤20% of owner messages when N ≥30, and zero roster or memory slips.
3. **Throughput (accepted deliverables/day).** Count merged PRs, completed weekly
   goals and completed tasks by type. A single fleet total needs deduplication.
   Dec 1–6 across 11 active lanes, Ostrom tracked 747 merged PRs and 18 completed goals.
   Through `2026-12-07T01:05Z`, real metered exact spend was `$2,222.71`, or `$2.98` per merged PR
   and `$123.48` per completed goal. Separate proxy spend was `$281.74`.
   [Controllability brief][control-brief]
4. **Velocity, ask to live (minutes, p50/p90).** Measure ask or decision → dispatch
   → merge → live production promotion. Show owner decision wait, task wall-clock
   and Worker active time, dispatch-to-merge, and merge-to-live.
5. **Coordination load.** Track tagged `WB_MSG` per accepted deliverable and routine
   direct messages as a share of Chief of Staff inbound. Track Chief hub share
   (% of tagged peer traffic touching Coase, with the remainder lateral).
   Watch backlog depth and oldest age, `meanPickupMinutes`, p90 queue wait and open
   turnaround waits. Hayek observed hub share of 72.7% → 40.8% and 66.7% routine inbound
   on Dec 6, a partial window with one stale host. Coase’s 17.6 min (1,058.8 s) p90 queue wait
   and 19.6 s median turn measure different intervals. [Study][comm]
   Coase had 34 compactions Dec 1–6 (272.6k mean tokens) and 25.4% of Dec 1–4 exact metered USD (`$418.46` / `$1,649.00`). [Controllability brief][control-brief]

## 2. Control levers

Authority follows `team-policy.md` §2. Each lever remains a human decision during the advisory period.

| Lever | Control surface and bounds | Current authority | Actuation precondition |
| --- | --- | --- | --- |
| Agent count per lane | Set roster status or park/wake via `PUT /v1/lanes/:slug/roster`. Adjust concurrent Worker dispatches within host CPU caps and the thermal gate on `hp-code-1` and `hp-code-2`. Queue eligible work sequentially on `build-sg`. | Manager adjusts in-lane Worker concurrency within caps. Chief of Staff parks or wakes pooled lanes. Owner approves new standing lanes or cap raises. | Signed per-agent identity and verified authority on the owner API. |
| Model mix per job kind | `workers.yml` ladder has L1 luna / hydrogen / haiku-review, L2 sol / neon / sonnet-review, and L3 opus with owner approval. Job routing covers `repo-change`, `repo-change-broad`, `review`, `ci-log`, `research`, `docs-draft`, `infra`, `browser`, and `data`. Ostrom’s [Router model selection](model-selection.md) works within operator-selected models and efforts. | Manager routes within the ladder. Chief of Staff owns ladder edits through a PR under §2. Owner approves L3 overrides and the three-way model split. | Signed per-agent identity and verified routing authority for automated lever changes. |
| Communication allowance | Set who may message whom and the budget in messages per accepted deliverable. Pull status, ETAs and acknowledgements from Ostrom checkpoints and announcements (OM-09, AMS Ch. 3). Use lateral T3 for peer action and Coase for Chief/owner decisions. Push decisions, blockers, reviews, handoffs, urgent alerts and explicit direct requests. Bypass batching for owner gates and deadlines under 1h (4/12 routine-tagged messages in the Dec 5 audit). | `team-policy.md` sets routing. AWB’s Chief intake hook advises and delivers all messages. | Enforced per-sender budgets or allowlists require signed per-agent identity (OM-14). |

Scale finite batches `0 → N → 0`. A single hub works at **1–5** agents. At **5–15** (11 active lanes today), hub contention and crosstalk bite first. Use Ostrom pull reads, sparse lateral edges and tiered models.
At **15–50+**, use **5–9-lane** domains, headless `ostromd` reconciliation, pre-run admission caps and signed per-agent identity (`OM-08`/`OM-14`).
Stop adding agents when work is sequential, specs are unclear, or one agent solves most easy cases (~45% crossover in the cited benchmark). [Scaling study][control-briefing]

Hayek’s Dec 1–7 tier shares through `2026-12-07T01:05Z` used `$2,504.45` exact+proxy (`$2,222.71` exact + `$281.74` proxy).
On that basis, `luna` accounted for 1.18% (2,018 sessions), `sol` 49.5%, `opus` 29.4% (13 sessions) and `astra` 19.4% (16 sessions).
Evaluate real-compute decisions on exact metered spend separately from flat-subscription shadow and proxy estimates. [Controllability brief][control-brief]

The Dec 1–6 pilot covered 2,767 attempts across jobs. For `repo-change`, `luna` accepted 60.1%
at $0.031 per acceptance (2.10 min p50 active time). `sol` accepted 58.3% at $1.316
(58.1% first-pass, 5.52 min p50 active time). Managers preferentially routed harder work
to `sol`, so the comparison is observational. [Pilot readout][pilot]

## 3. Decision rules (shadow / advisory mode)

Finalized from Hayek’s [scaling-controllability study][control-briefing] (`3cbc4675:2495`).
Apply **Safety > Quality > Resilience > Cost** (`team-policy.md` §1). Hard incidents and permission failures bypass trend confirmation.
For ordinary drift, use a relative **±10%** Kubernetes HPA deadband and two SRE confirmation windows (`5 min` + `1 h` where samples suffice, or daily + `7d` cohorts with minimum sample sizes for sparse PR classes).
Change one lever at a time. Hold when any input is stale or missing. With additive increase and multiplicative decrease (AIMD), shed discretionary admissions quickly (**×0.5**, rounded down) and add slowly (**+1 slot** only after both windows are green). Keep tightly coupled tasks sequential.
Allow **30–60 min** for concurrency to stabilize after a move, as with Kubernetes HPA. For R4/R5 tier shifts, wait at least **7 days** and require **n ≥ 20–30 attempts** in the affected job class, using each rule’s threshold.
Log proposed moves and outcomes in **shadow/advisory mode for 14 calendar days** after closing the priority signal gaps before considering automated actuation.

| Rule and lever | Measure trigger | Shadow / advisory response | Calibration |
| --- | --- | --- | --- |
| R1 · Safety, SLO & thermal shed (Agent count / Shipping) | Unauthorized action, broken owner action, or 7d owner-action SLO burn >50% of the monthly 0.5% error budget. >3 thermal kills/exits per host/day (57 on Dec 4). Unplanned reverts. | On a safety or SLO breach, pause affected work, route the exception directly and freeze unrelated shipping on the affected lane until a live check verifies recovery. On thermal breach, shed discretionary host load (×0.5, rounded down) and keep builds/checks on CI or designated `build-sg`. Investigate each unplanned revert. A second incident of the same class triggers shared design review. | **Empirically calibrated** owner-action, safety and thermal policies. ×0.5 shed and a fleet revert-rate threshold are an **initial baseline to observe**. |
| R2 · Hub saturation & communication tightening (Communication allowance + Lanes) | Coase p90 queue wait >120 s (warn) or >300 s (act), routine inbound >30% (66.7% on Dec 6), >4 compactions/day, >5 peer messages per merged PR (3.53 on Dec 2–3), or >15 messages in one chain without PR or state progress (46 in the Dec 6 share chain). | Freeze additional slots into the bottleneck. Move routine status to Ostrom pull reads (OM-09), write one state summary with a named next owner and prune redundant relays. Batch non-urgent asks for 5–10 min and preserve deterministic urgency bypass (4/12 in the Dec 5 audit). Above 10–12 active lanes, split into 5–9-lane domains. | **Initial baseline to observe**. The separate between-turn 272k compaction policy is **empirically calibrated**. |
| R3 · Spend brake (Agent count + Model mix) | Projected daily exact real compute spend >1.5× its 7d average (warn) or >3.0× (owner alert). Track flat-subscription shadow and proxy estimates separately. | At 1.5×, hold discretionary scale-up and review routing. At 3.0×, send the owner alert, shed discretionary admissions if authorized, check pricing coverage and audit `opus` + `astra` share of exact real compute (provisional target <35%). | **Empirically calibrated** 1.5×/3.0× alerts (`budget-alerts`). Lever moves and <35% spend share are an **initial baseline to observe**. |
| R4 · Model downshift (Model mix) | Exact real compute cost per acceptance rises with no gain in first-pass rate, rework or incidents, or first-pass acceptance ≥75% (n ≥ 30) with unit cost above the provisional target (`$0.50` routine, `$1.50` complex). Compare flat-subscription shadow and proxy estimates separately. | Shift a comparable job class one tier down (`sol → luna`), matching task complexity and pricing coverage. | **Initial baseline to observe**. |
| R5 · Model upshift & stop rework (Model mix) | Two failures on one task, or first-pass acceptance <45% or `two_failure_stop` >15% of starts in the same class (n ≥ 20 in a rolling 7d window). | After two failures, freeze the task for a written root-cause diagnosis in Ostrom and a clean-slate brief before attempt 3. Never attempt 4. Use rising rework cost alongside rework rate to decide whether to fix the spec, verification or tier routing. If capability limits results, upshift one tier (`luna → sol`) on matched work. | **Empirically calibrated** two-failure stop (`team-policy.md` §2). <45% acceptance, >15% stops and the tier move are an **initial baseline to observe**. |
| R6 · Scale-up gate (Agent count) | Ready backlog > active slots, p90 queue wait <60 s, host utilization <75%, first-pass acceptance ≥55%, projected exact real compute spend <1.2× its 7d average, and Chief hub share flat or falling across both windows. | Add +1 slot for one reversible job class within host caps and a proposed global concurrency cap. Hold if any input is stale or missing. Keep tightly coupled tasks sequential. Revert if verified quality drops or waits and work in progress rise without more accepted output. | **Initial baseline to observe** with both windows green. |

## 4. Measure & signal inventory

| Layer | Owners |
| --- | --- |
| L1 · Outside | T3, GitHub, Magpie, Alertmanager |
| L2 · Facts | Semon, Duhem, Tolmap, Kirzner |
| L3 · Control | Ostrom |
| L4 · Read | Hayek, Ostrom UI and digest, Budget alerts, AWB contact list |

Reads go strictly downward, live through the owner’s documented API (OM-11/12).
Ostrom reads Semon facts through Semon’s owner HTTP APIs. SQL views stay inside Semon.
Show source age and keep the last value with its observation time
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
| Cost per accepted deliverable | Semon (L2), Ostrom (L3) | Semon `GET /api/analytics/spend` (`semon-analytics-spend/v2`) already separates `metered_exact_usd`, `exact_usd`, `antigravity_list_usd`, `billing_headline` and `pricing_coverage.by_method`. [`SemonSpendClient`][client] reads live with a 60s cache, serving the last value or unavailable on failure. Ostrom maps scopes via [roster attribution][attribution] and derives per-window `observedAt` from `generated_at_utc`. Read `GET /v1/analytics/summary`, `/v1/factory`, `/v1/spend/summary`, `/v1/dashboard`, `/v1/digest`. | **Live** PR/goal, **partial** fleet units | Ostrom’s `costPerMergedPr` and `costPerGoalDone` collapse spend into one `pricedUsd` bucket (OM-11–13, [42231267][base]). Split the derived readouts by money class. Briefings, QA and ops lack a common denominator. Per-task USD uses a timer copy. Valuation gaps include `reasoning_tokens` coverage (0% on Codex/Claude, 100% on Antigravity), Kiro-flipped Anthropic falling back to `proxy_cache_50_50`, and Antigravity subscription amortization versus list-equivalent USD. [Controllability brief][control-brief] |
| First-pass CI | GitHub (L1), Ostrom (L3) | `GET /v1/analytics/summary` (`quality.repoChecks`), `GET /v1/factory` (`ciFailureRate`, `ciVerifiedMergeRate`), and `GET /v1/github/prs` (`lastCheckedAt`, `consecutiveFailures`). | **Partial** | Current rollups, failing head streaks and verified merges are available. First-push verdict history is a gap. |
| First-pass Duhem | Duhem (L2 probe) | Dashboard defines `GET /api/runs.json`, `/api/overview.json`, `/api/verifications.json`, `/api/verifications/{name}/history.json`. Verdicts arrive through GitHub checks or `WB_MSG` receipts. [Duhem routes][duhem] | **Gap** | Ostrom has no live shared Duhem verdict read or cross-lane first-pass/retry rollup. A shared connection needs OM-16 review. |
| Rework | GitHub (L1), Ostrom (L3), Semon (L2 historical) | `GET /v1/analytics/summary` (`quality.repoChecks[].multiFailPrs`, `quality.policyEvents`, `quality.openFriction`), `GET /v1/policy/events` (`two_failure_stop`), `GET /v1/friction` (`correction` and `policy_break`). Use check and record timestamps. | **Partial** PR and policy, **gap** Worker retry rate | Semon retired `GET /api/analytics/pilot-attempts` (404 after Dec 6 stop, `3cbc4675:2468`). Historical attempts cannot supply a current first-attempt or re-dispatch denominator. [Semon retirement][retired] |
| Rework cost | Semon (L2), Ostrom (L3) | Semon spend v2 reports exact USD by scope and model. Ostrom maps scopes to lanes. | **Gap** | Neither joins session/run spend to first attempts, retries or re-check passes. |
| Incidents and owner-action SLO | Alertmanager/Prometheus (L1), Ostrom (L3) | `GET /v1/health/summary` and `/v1/dashboard`. `ownerActionSlo` shows 24h/7d/30d success and burn. Fail-soft `hostMetrics` uses a 30s cache and `observedAt`. | **Partial** | Live host alerts and operator-action/decision-delivery SLO. Gaps include unplanned revert rate per PR and structured P0/P1, rollback, thermal shutdown and postmortem counts. Postmortems are Markdown records. |
| Avoidable owner ops and audits | Semon (L2 raw), Ostrom (L3 legacy), Hayek (L4 KR2) | Semon `GET /api/analytics/owner-interactions` (`semon-owner-interactions/v1`, `generatedAt`, source coverage). Ostrom `GET /v1/owner-interactions` and `/v1/factory` overlap via legacy rollups. The KR2 trial and Coase Rules audit (`goal_49efb0478597`) and avoidable-ops message ledger lack an owner API. | **Partial** raw, **gap** KR2 | Hayek’s portal serves static manifests and proxied owner routes, with zero live telemetry APIs of its own (all four audited families are gaps on Hayek). Retire collector overlap after parity (OM-13). L4 KR2 stays beside Ostrom ratios or moves to an approved L2/L3 source (OM-11/16). [`OSTROM_QUALITY_AUDITS_PATH`][audits] breaches OM-12 if fed another app’s file. |
| Accepted deliverables/day | GitHub (L1), Semon (L2), Ostrom (L3) | `GET /v1/analytics/summary` (`delivery.mergedPrsByRepo`) and `/v1/factory` (`ownerInteractionsPerUnit.{mergedPrs,completedGoals}`) for the requested window. Semon `GET /api/analytics/tasks` (`semon-analytics-tasks/v1`, `totals.byStatus.done`, `byLane`, `byGoal`, `generatedAt`). | **Live** PRs/goals, **partial** tasks and other units | Semon task facts arrive in Ostrom via the 10-minute [`ostrom-semon-sync.timer`][timer] (OM-13). A cross-lane accepted-deliverable registry is missing. |
| Velocity, ask to live | Semon (L2), Ostrom (L3) | Semon `GET /api/analytics/tasks` (`actualWallClockMinutes`, `workerActiveMinutes`, `estimateMinutes`, `isPastEta`, from timer copy). Ostrom `GET /v1/analytics/summary` has `quality.feedbackLoops` (`taskTurnaround`, `ownerDecisionWait`, `dispatchToMerge`). `GET /v1/factory` has `goalCycleTime`. | **Partial** segments, **gap** ask-to-live | `dispatchToMerge` joins `github_merged_pr` to historical `pilot_attempt.head_sha`. Needs non-pilot dispatch linkage. Checkpoints can carry free-text production promotions. A structured promotion timestamp is missing. |
| Messages/deliverable and routine-direct share | Semon (L2), Ostrom (L3 denominator) | Semon `GET /api/analytics/communication` (`semon-analytics-communication/v1`, `generatedAt`, `asiSnapshot`). `summary.current` and `summary.prior` contain `messages`, `routineStatusDirect`, `routineStatusDirectShare`, `triageKeep` and `triageDropCandidate`. Also `byLaneDay` and `byPair`. | **Partial** traffic, **gap** ratio | Semon covers tagged `WB_MSG`. Check `/api/analytics/completeness` and `/api/analytics/checkpoints` for source age. Ostrom’s timer saves `semon_analytics_snapshot`. `GET /v1/semon/analytics` returns snapshot metadata without the communication payload. No live join to accepted units (OM-13). |
| Chief hub share | Semon (L2), Ostrom (L3 lane mapping) | The live communication report has `messages` and inbound `directToChief` in `summary.current` and `summary.prior`, plus `byPair` and `sources.chiefThreadId`. | **Partial** | Bidirectional hub share also needs Coase outbound from `byPair`. Ostrom lacks a live read. `byPair` exposes Semon lane labels. Emit host/thread facts and apply roster attribution in Ostrom, following spend v2 (OM-11/12). |
| Queue and turnaround waits | T3 (L1), Semon (L2), Ostrom (L3) | Semon communication has `queueBacklog` (`host`, `lane`, `status`, `count`, `oldestRequestedAt`, `oldestAgeMinutes`), `summary.current.meanPickupMinutes` and `turnaround.laneToCoase` / `coaseToOwner` medians plus `coaseToOwner.openWaits`. Ostrom `GET /v1/waits`, `/v1/lanes/checkin`, and `/v1/analytics/summary` (`quality.feedbackLoops.ownerDecisionWait`) expose local waits. | **Partial**, **gap** p90 | Semon supplies live backlog, mean pickup and median turnaround at the report’s age. The Dec 6 Coase p90 came from ad hoc ASI analysis and has no field in the live API. |

### Priority signal gaps and layer-rule cleanups

- Split Ostrom’s derived cost per PR and goal into exact real compute, flat-subscription list-price shadow and proxy/range estimates. Attribute session/run spend to first attempts, retries and re-checks to measure rework cost.
- Replace non-spend Semon timer copies with live owner reads and retire the legacy interaction collector after parity (OM-13).
- Read coordination live with feed age, add p90 pickup to Semon, and map host/thread scopes in Ostrom.
- Define accepted-unit records, production promotion timestamps and post-pilot dispatch-to-merge linkage.
- Review a Duhem verdict connection (OM-16) and restore strict first-push CI and Worker retry measures.
- Keep KR2 at L4 or approve a lower-layer facts API. Remove cross-app quality-audit file reads.
- Capture structured incident, shutdown and rollback counts and unplanned reverts per PR, linked to existing postmortems.

[control-briefing]: https://github.com/onsager-ai/hayek/blob/2960f530244f7fc4c6d4c95d4cc5699826a05394/briefings/2026-12/2026-12-07-agent-system-controllability.md
[control-brief]: https://github.com/onsager-ai/hayek/blob/2960f530244f7fc4c6d4c95d4cc5699826a05394/briefs/2026-12-07-agent-system-controllability.md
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
