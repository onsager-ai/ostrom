# Barnard · Boards weekly plan

**Week of 2026-12-07** · Goal: Ship the owner boards and reliable delivery for decisions and work requests.

Approved sequence: Coase decisions `3cbc4675:3358` and `3cbc4675:3455`.

1. **BA1 — Extract shared code.** Extract decision, M4, and outbox code from shared files with behavior parity and Ostrom review. Preserve decision persistence.
2. **BA2 — Extract dashboard views.** Move existing Barnard dashboard views into `createPanel` modules before adding board UI. Verify existing journeys and obtain Duhem QA.
3. **BA3 — Ship product cards.** Ship the approved product cards per Brooks #4 and verify the live owner flow with Duhem. Keep the separate M4 Control confirmation layout and keyboard focus placement/restoration at 390/1280 open under BA3 (Coase decision `3cbc4675:3438`); live promotion requires separate clearance. Product storage and authenticated reads are merged (Ostrom #1122 and #1123); BA3 is in progress. Preserve the approved BA3 split under `3cbc4675:3444` without reviving #1120. Product reference freshness is seven days after the first newer release or main merge; unknown evidence displays stale with a reason.
4. **BA4 — Work-request pilot.** Ship the approved Brooks review and gate the work-request pilot per Brooks #5. Enqueue `work_request` on shared `lane_inbox` when live and eligible; use manual pointers while Brooks is foreground or shared inbox admission is unavailable.
5. **BA5 — Automatic wakes.** Use Ostrom’s shared inbox/router for automatic wakes at enrolled target lanes under the approved T3 limits. Wait for required shared #1049 live dependency; verify router health, Chief of Staff roster resolution, and a queued canary before cutover. Migrate decision notices to `kind=decision` with `client_request_id` `decision:<id>:<event>`, preserving queued/deduplicated delivery and staged legacy default. Barnard owns producers and UI; Ostrom owns the shared inbox/router and decision auto-ingest.

**Readback:** BA1 and BA2 done; 2/5. Home/Cost and other lanes' work are outside this plan.
