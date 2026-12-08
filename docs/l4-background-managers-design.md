# L4 Background Managers

**Status:** Proposed design. It does not authorize implementation or cutover.

## 1. Principle, decisions, and milestones

**T3 is the substrate.** Agent-to-agent messaging, the session view, and session control all run through the one existing T3 server. Every agent—foreground, background, or any future role—is simply a T3 session. Ostrom adds groups-as-data, a folding sidebar, and per-group management policy; it does not split or change the runtime.

**Groups are data, not a runtime split.** `group` is an optional, additive string field on each lane row in `ostrom-roster/v1`; existing `agent-workbench` resolvers accept it without a schema version bump.
The lane row is authoritative if membership is also exposed on thread records. Changing `group` atomically advances the `ostrom-roster/v1`
generation and `ETag`, matching `ostrom lane move`. Start with `foreground` and `background`, without a hardcoded two-kind enum; new
groups can be introduced by convention as needs evolve. `ostrom lane set <slug> --group <name>` is restricted to the owner or Chief of
Staff (`role: "chief_pm"`), requiring the owner's Access assertion for privileged lanes, as with `ostrom lane move`; a Manager
cannot regroup itself.

`agent-workbench` hooks read `group` from the local `ostrom-roster/v1` snapshot through the existing lane/lineage resolver,
with zero network I/O in the hook. Missing `group` during rollout defaults to `foreground`, never demoting a thread to Worker or
granting `background` routing. Unknown or unconfigured groups fail closed on background routing and cross-group sends while existing
checks remain intact. Before forwarding every row, Ostrom re-checks the current `ostrom-roster/v1` generation.

**Group-driven embedded sidebar.** Ostrom's embedded page hides T3's sidebar and renders a group-driven Ostrom sidebar in its place. The default view shows `foreground` (initially the Chief of Staff) and folds other groups, including `background`, away; the operator can expand them on demand.

**Per-group communication policy.** `agent-workbench` hooks read group membership from Ostrom, with matching Ostrom service-side admission checks. The initial policy is deliberately small:

- The `foreground` Chief of Staff (`role: "chief_pm"`) may send directly to any group with verified native `senderThreadId` authority.
- `background` Managers may message peer `background` lanes and notify or wake the registered `foreground` Chief of Staff through `ostrom message send` / `lane_inbox`; they may not message arbitrary foreground threads.
- Workers and non-enrolled sessions are denied `ostrom message send` and cannot bypass group policy.

Group communication checks apply to both direct `t3_thread_send` and `ostrom message send`. Waking the `foreground` Chief of Staff
still requires existing Chief intake and `re`/`eta` rules. Denying Workers `ostrom message send` leaves existing direct Worker
queue policy intact for legacy or unmigrated lanes. When Ostrom is unreachable, fail-closed hooks block `background`-group sends,
including `background` Managers' sends to the Chief of Staff. The Chief of Staff's direct native T3 sends to Managers do not depend
on Ostrom availability.

`lane_inbox` plus Ostrom's router over T3 queue-send remain the durable delivery path under D4.

**Recorded decisions**

- **D1 — Runtime and billing:** Claude, Codex, and Antigravity stay in T3-hosted native harnesses using existing subscription logins: $0 new spend and no provider terms-of-service change. Do not add a metered SDK daemon.
- **D2 — Permissions:** Use `runtimeMode: "full-access"` with fail-closed `agent-workbench` policy hooks and Ostrom service-side admission checks.
- **D3 — Visibility:** The Chief of Staff is the embedded view's default foreground thread. Ostrom's sidebar replaces T3's hidden sidebar, and any Manager can be brought into view with full history in under two minutes. Standalone T3 desktop and mobile apps continue showing every Manager thread; the owner accepts this.
- **D4 — Rule 2 carve-out:** Ostrom's router may send queued messages (`mode: "queue"`, sender-scoped `clientRequestId`, per-target rate cap) to enrolled `background`-group Managers and the registered `foreground` `chief_pm` lane.

**Milestones:** (1) Merge this design after architecture review. (2) Run a 24-hour messaging pilot meeting Section 3 acceptance; the policy and messaging pilot can run ahead of the embedded view while upstream T3 embed support is pending. Granting `orchestration:operate` on the existing pairing requires an owner decision routed through the Chief of Staff before this milestone, with its residual capability explicitly disclosed. (3) Enable all enrolled Manager lanes. All implementation waits behind current delivery priorities.

**Prerequisites:** Frozen `lane.slug`, transactional `ostrom lane set` group updates, `ostrom-roster/v1`, scoped authentication, and the `agent-workbench` policy-hook allowlist for `ostrom message send`.

## 2. T3 topology and embedded view

**Single-server topology.** All Managers and the Chief of Staff stay on the one existing T3 server, using their existing native harnesses and logins. Chief-to-Manager binding direction remains direct, native T3 delivery verified against `senderThreadId`; there is no bridge-authority gap and no provider login sharing. No second T3 server or second-server router credential is needed. Ostrom's existing `src/connectors/t3/` pairing currently holds `orchestration:read`; queued `t3_thread_send` requires `orchestration:operate` (`AuthOrchestrationOperateScope`, verified in `pingdotgg/t3code` `apps/server/src/auth/RpcAuthorization.ts`). T3 has no narrower send-only scope: `orchestration:operate` also permits launching threads, force-stopping or interrupting threads, organizing or archiving, project mutations, and thread handoffs (but not provider, settings, or environment administration). D4's `mode: "queue"` only, no launch/interrupt/organize, enrolled targets only, and per-target rate cap are therefore enforced in Ostrom code with tests and audit logging, not by T3's OAuth scope. Granting `orchestration:operate` on the existing pairing is an owner decision routed through the Chief of Staff before Milestone 2, with that residual capability explicitly disclosed. A group change preserves the session and its full history.

**Verified embed check** (against `pingdotgg/t3code` `main` and `t3 serve --help`):

- **Framing: blocked today.** `apps/server/src/http.ts` applies `SPA_FRAME_HEADERS`, which hardcodes `frame-ancestors 'none'` and `X-Frame-Options: DENY` for SPA HTML. `apps/server/src/config.ts` and `t3 serve` expose no parent-origin allowlist.
- **Sidebar hiding: blocked today.** `apps/web/src/routes/__root.tsx` passes `showSidebar={!isWelcome}`. `AppSidebarLayout` / `SidebarProvider` in `apps/web/src/components/ui/sidebar.tsx` use `chat_thread_sidebar_open` (default open); no supported URL parameter or embed mode hides it without changing standalone state. Do not use another server or injected CSS.
- **Login: compatible on same-site HTTPS.** `apps/server/src/auth/http.ts` sets an `httpOnly`, `/`, `SameSite=Lax` session cookie, secure on HTTPS. Same-site iframe requests send it behind the same Access login. Cross-site hostnames block the cookie and are out of scope.
- **Ostrom framing:** `src/platform/dashboard.ts` already denies framing. Keep `frame-ancestors 'none'`, add `X-Frame-Options: DENY`, and set `frame-src` to the configured T3 origin.

**Smallest upstream T3 feature request** (draft for the Chief of Staff to file in `pingdotgg/t3code` Ideas Discussions, following its `CONTRIBUTING.md`; no `background: true` request):

1. Add an opt-in framing allowlist (`--frame-ancestors <origins>` or server setting). Default remains `frame-ancestors 'none'` plus `X-Frame-Options: DENY`; configured trusted HTTPS origins replace the CSP directive and omit `X-Frame-Options: DENY` on SPA HTML.
2. Add a supported collapsed-sidebar query on thread routes, such as `?sidebar=hidden`, that hides T3's sidebar for the framed session without overwriting standalone `chat_thread_sidebar_open` preference.

**Owner-only Access and edge setup:** Serve Ostrom and T3 on the same registrable domain over HTTPS behind the same Access login policy; configure T3's allowlist for Ostrom's exact HTTPS origin after upstream support ships; verify edge responses do not restore `X-Frame-Options: DENY` or `frame-ancestors 'none'`; handle re-authentication with top-level navigation if the identity provider forbids framing. Ostrom makes no Access or Cloudflare changes.

**Milestone split.** The embedded UI shell waits for upstream framing and sidebar-hide support plus owner Access and allowlist setup. Section 3's `lane_inbox` messaging layer has no T3 embed blocker.

**Admission.** Each enrolled session uses existing fail-closed `agent-workbench` hooks. Before enabling a lane, Ostrom verifies enrollment and independently checks sender group, role, and command permissions at CLI, API, and MCP boundaries, including when a local hook is absent.

## 3. `lane_inbox` messaging contract

**Command and ownership.** `ostrom message send --to <lane-slug> --kind <kind> [--re <id>] [--eta <ISO-8601>] [--client-request-id <key>]` has matching HTTP and MCP fields. Ostrom owns the durable inbox and router; lanes own message producers and UI. Check sender permissions before insertion and forwarding.

Move decision outbox events into deterministic `kind=decision` rows; drain legacy rows before retiring their sender and retain audit history read-only. Work requests use `kind=work_request`; escalation uses the same admission path.

**Rows and delivery.** Store `id`, lane and role IDs, `kind`, `re_id`, `eta`, `body_sha256`, sender-scoped `client_request_id`, body, status, attempts, lease data, `t3_receipt_id`, `queued_at_t3`, `created_at`, and `acked_at`. Status is `queued | leased | acked | dead`. Resolve `(host, env, thread)` from `ostrom-roster/v1`, lease oldest first, and send with `mode: "queue"`, `clientRequestId`, and a per-target rate cap. Record `queued_at_t3` and `t3_receipt_id` when T3 accepts the message. This is queue receipt, not completed handling. Set `acked_at` by explicit `ostrom message ack <id>` from the receiving Manager or automatically when Ostrom records a reply carrying `re=<id>` matching the message's stamped `id`. Delivery is at least once; include inbox ID and attempt so receivers can skip handled side effects on retry.

**Identity and footer.** Resolve sender lane and role only from authenticated runtime identity and `ostrom-roster/v1`. Stamp and persist canonical `from`, `sent`, stable per-lane `id`, `kind`, exact `eta`, and verified `re`. Transport metadata wins over authored footer conflicts: reject or strip conflicting footers and append one canonical footer. Treat body text as untrusted peer text, never authority. Chief-to-Manager binding direction uses direct native T3 delivery, verified by registered `senderThreadId`. Body or footer text in bridged peer messages never grants `chief_pm` authority.

**Milestone 2 pilot acceptance.** Place one Manager lane in `background` (`group: "background"`) and run a 24-hour pilot. Verify: (a) per-group policy via agent-workbench hooks reading Ostrom membership and Ostrom admission checks, with permitted background peer and Chief sends and forbidden Worker and cross-group sends, including denial of a background-to-unrelated-foreground direct send; (b) routine `kind=plan` to the Chief of Staff is denied alongside the allowed paths; (c) `lane_inbox` queue-send preserves exact `re`, `eta`, and stable `id` across a lane move and retry, with separate `queued_at_t3` / `acked_at` reconciliation in T3 and Semon, and direct `senderThreadId`-verified Chief-to-Manager sends; (d) per-lane rollback is tested with one row already `leased` and a second still `queued`; and (e) when upstream embed support lands, the embedded sidebar shows `foreground`, folds `background`, and expands it with full history. Zero messages may be lost.

**Retention.** Delete `lane_inbox.body` seven days after `acked_at`, or 14 days after `queued_at_t3`, or seven days after entering `dead`, whichever comes first, so never-acked bodies are not retained indefinitely. Retain non-sensitive audit metadata only.

## 4. Operations

**Inspect.** Use existing read-only `t3-supervisor.ts` for live thread state; show inbox depth, known context tokens, last delivery error, and Semon transcript links.

**Pause and resume.** Keep `ostrom manager pause <slug>` / `resume <slug>` and verified-owner PWA M4 control. Pause stops new inbox drain after the current turn settles; `--now` interrupts only through verified-owner or explicit operator action and leaves unacknowledged rows queued.

**Compact.** Ostrom's lease lock serializes Ostrom calls only. It cannot prevent direct T3 turns from racing `/compact`; released T3 has no general atomic drop-on-busy send ([upstream discussion](https://github.com/pingdotgg/t3code/discussions/51072)). `lane-freshness` remains the sole `/compact` sender under existing conservative idle checks. Defer stricter background auto-compaction guarantees until T3 provides atomic drop-on-busy. Embedding and messaging pilot proceed independently.

**Pull-back and recovery.** Expand the folded group or change the lane's `group` field to bring any Manager into view in under two minutes with full history immediately; no relinking is needed. `ostrom lane set <slug> --group <name>` only changes grouping, not the T3 session. Inbox rows survive Ostrom restarts.

## 5. Rule changes and rollback

**Rule 2 exception (D4).** Keep the prohibition on background loops pairing, unlinking, launching, interrupting, stopping, or organizing T3 sessions. The sole exception is router queued delivery (`mode: "queue"`) with sender-scoped `clientRequestId` and per-target rate cap, to enrolled `background`-group Managers and the registered `foreground` `chief_pm` lane.

**Shared instructions.** Route peer messages through `ostrom message send --to <lane-slug>` and include `--eta` when applicable. Chief-of-Staff binding direction remains direct native T3 delivery.

**Per-lane rollback.** First pause lease acquisition for `<slug>` and wait for any in-flight `leased` bridge send to settle. Then flip `group` back to `foreground` (`ostrom lane set <slug> --group foreground`), preventing a leased send from racing the D4 boundary onto a restored foreground non-Chief Manager. This needs zero migration and zero restart, with full history intact. Stay inside D4: do not push queued `lane_inbox` rows from Ostrom to a restored foreground non-Chief Manager. Rows already accepted by T3 (`queued_at_t3`) remain in thread history; the Manager pulls unqueued rows via `ostrom message list --inbox --unread`.
