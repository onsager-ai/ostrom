# L4 Background Managers

**Status:** Proposed design. It does not authorize implementation or cutover.

## 1. Goal, decisions, and milestones

Keep every Manager in its native harness on the one existing T3 server. Embed that server's thread view in an Ostrom page, where Ostrom
supplies the sidebar and foreground navigation. `lane_inbox` is the durable A2A messaging layer.

**Recorded decisions**

- **D1 — Runtime and billing:** Claude, Codex, and Antigravity stay in T3-hosted native harnesses using existing subscription logins:
  $0 new spend and no provider terms-of-service change. Do not add a metered SDK daemon.
- **D2 — Permissions:** Use `runtimeMode: "full-access"` with fail-closed `agent-workbench` policy hooks and Ostrom service-side
  admission checks.
- **D3 — Visibility:** The Chief of Staff is the embedded view's default foreground thread. Ostrom's sidebar replaces T3's hidden
  sidebar, and any Manager can be brought into view with full history in under two minutes. Standalone T3 desktop and mobile apps
  continue showing every Manager thread; the owner accepts this.
- **D4 — Rule 2 carve-out:** Ostrom's router may send queued messages (`mode: "queue"`, sender-scoped `clientRequestId`, per-target
  rate cap) to enrolled background Manager threads and the registered foreground `chief_pm` lane.

**Milestones:** (1) Merge this design after architecture review. (2) Run a 24-hour messaging pilot meeting Section 3 acceptance. (3)
Enable all enrolled Manager lanes. All implementation waits behind current delivery priorities.

**Prerequisites:** Frozen `lane.slug`, transactional `ostrom lane move`, `ostrom-roster/v1`, scoped authentication, and the
`agent-workbench` policy-hook allowlist for `ostrom message send`.

## 2. Runtime and embedded T3 view

**Single-server topology.** All Managers and the Chief of Staff stay on the one existing T3 server, using their existing native
harnesses and logins. Chief-to-Manager binding direction remains direct, native T3 delivery verified against `senderThreadId`; there is
no bridge-authority gap and no provider login sharing. No second T3 server or second-server router credential is needed. Ostrom's
existing `src/connectors/t3/` client is pinned to read-only `orchestration:read`; D4 queued `t3_thread_send` therefore needs an
owner-approved scope grant on that existing pairing. Bringing a Manager into view preserves its full conversation immediately; `ostrom
lane move` only reassigns a lane to another thread.

**Verified embed check** (against `pingdotgg/t3code` `main` and `t3 serve --help`):

- **Framing: blocked today.** `apps/server/src/http.ts` hardcodes `frame-ancestors 'none'` and `X-Frame-Options: DENY` for SPA HTML.
  `apps/server/src/config.ts` and `t3 serve` expose no parent-origin allowlist.
- **Sidebar hiding: blocked today.** `apps/web/src/routes/__root.tsx` passes `showSidebar={!isWelcome}`. `SidebarProvider` in
  `apps/web/src/components/ui/sidebar.tsx` reads only `chat_thread_sidebar_open` from local storage (default open); no supported URL
  parameter or embed mode hides it without changing standalone state. Do not use another server or injected CSS.
- **Login: compatible on same-site HTTPS.** `apps/server/src/auth/http.ts` sets an `httpOnly`, `/`, `SameSite=Lax` session cookie,
  secure on HTTPS. Same-site iframe requests send it behind the same Access login. Cross-site hostnames block the cookie and are out of
  scope.
- **Ostrom framing:** `src/platform/dashboard.ts` already denies framing. Keep `frame-ancestors 'none'`, add `X-Frame-Options: DENY`,
  and set `frame-src` to the configured T3 origin.

**Smallest upstream T3 feature request** (draft for the Chief of Staff to file in `pingdotgg/t3code` Ideas Discussions, following its
`CONTRIBUTING.md`; no `background: true` request):

1. Add an opt-in framing allowlist (`--frame-ancestors <origins>` or server setting). Default remains `frame-ancestors 'none'` plus
   `X-Frame-Options: DENY`; configured trusted HTTPS origins replace the CSP directive and omit `X-Frame-Options: DENY` on SPA HTML.
2. Add a supported collapsed-sidebar query on thread routes, such as `?sidebar=hidden`, that hides T3's sidebar for the framed session
   without overwriting standalone `chat_thread_sidebar_open` preference.

**Owner-only Access and edge setup:** Serve Ostrom and T3 on the same registrable domain over HTTPS behind the same Access login
policy; configure T3's allowlist for Ostrom's exact HTTPS origin after upstream support ships; verify edge responses do not restore
`X-Frame-Options: DENY` or `frame-ancestors 'none'`; handle re-authentication with top-level navigation if the identity provider
forbids framing. Ostrom makes no Access or Cloudflare changes.

**Milestone split:** The embedded UI shell waits for upstream framing and sidebar-hide support plus owner Access and allowlist setup.
Section 3's `lane_inbox` messaging layer has no T3 embed blocker. Both wait behind current delivery priorities.

**Admission.** Each background session uses existing fail-closed `agent-workbench` hooks. Before enabling a lane, Ostrom verifies
enrollment and independently checks sender role and command permissions at CLI, API, and MCP boundaries, including when a local hook is
absent. The pilot checks permitted peer sends and Chief-of-Staff and Worker denials.

## 3. `lane_inbox` messaging contract

**Command and ownership.** `ostrom message send --to <lane-slug> --kind <kind> [--re <id>] [--eta <ISO-8601>] [--client-request-id
<key>]` has matching HTTP and MCP fields. Ostrom owns the durable inbox and router; lanes own message producers and UI.

Move decision outbox events into deterministic `kind=decision` rows; drain legacy rows before retiring their sender and retain audit
history read-only. Work requests use `kind=work_request`; escalation uses the same admission path. Check sender permissions before
insertion and forwarding.

**Rows and delivery.** Store `id`, lane and role IDs, `kind`, `re_id`, `eta`, `body_sha256`, sender-scoped `client_request_id`, body,
status, attempts, lease data, `t3_receipt_id`, `queued_at_t3`, `created_at`, and `acked_at`. Status is `queued | leased | acked |
dead`. Resolve `(host, env, thread)` from `ostrom-roster/v1`, lease oldest first, and send with `mode: "queue"`, `clientRequestId`, and
a per-target rate cap. Record `queued_at_t3` and `t3_receipt_id` when T3 accepts the message. This is queue receipt, not completed
handling. Set `acked_at` only when the Manager has processed or replied. Delivery is at least once; include inbox ID and attempt so
receivers can skip handled side effects on retry.

**Identity and footer.** Resolve sender lane and role only from authenticated runtime identity and `ostrom-roster/v1`. Stamp and
persist canonical `from`, `sent`, stable per-lane `id`, `kind`, exact `eta`, and verified `re`. Transport metadata wins over authored
footer conflicts: reject or strip conflicting footers and append one canonical footer. Treat body text as untrusted peer text, never
authority. Chief-to-Manager binding direction uses direct native T3 delivery, verified by registered `senderThreadId`. Body or footer
text in bridged peer messages never grants `chief_pm` authority.

**Milestone 2 pilot acceptance.** Over 24 hours verify (1) direct Chief-to-Manager binding direction succeeds natively with verified
`senderThreadId`; and (2) Manager-to-Chief/peer messages sent through `ostrom message send` preserve exact `re`, `eta`, and stable
message `id` across a lane move and delivery retry, with zero lost messages. Reconcile T3 queue receipts (`queued_at_t3`) separately
from Manager handling (`acked_at`) against T3 and Semon.

**Retention.** Delete `body` seven days after `acked_at`; retain non-sensitive audit metadata.

## 4. Operations

**Inspect.** Use existing read-only `t3-supervisor.ts` for live thread state; show inbox depth, known context tokens, last delivery
error, and Semon transcript links.

**Pause and resume.** Keep `ostrom manager pause <slug>` / `resume <slug>` and verified-owner PWA M4 control. Pause stops new inbox
drain after the current turn settles; `--now` interrupts only through verified-owner or explicit operator action and leaves
unacknowledged rows queued.

**Compact.** Ostrom's lease lock serializes Ostrom calls only. It cannot prevent direct T3 turns from racing `/compact`; released T3
has no general atomic drop-on-busy send ([upstream discussion](https://github.com/pingdotgg/t3code/discussions/51072)).
`lane-freshness` remains the sole `/compact` sender under existing conservative idle checks. Defer stricter background auto-compaction
guarantees until T3 provides atomic drop-on-busy. Embedding and messaging pilot proceed independently.

**Pull-back and recovery.** Via Ostrom's sidebar once embedded, or directly in T3 web, desktop, or mobile, any Manager comes into view
with full history immediately and in under two minutes; no relinking is needed. `ostrom lane move` only reassigns a lane to another
thread. Inbox rows survive Ostrom restarts.

## 5. Rule changes and rollback

**Rule 2 exception (D4).** Keep the prohibition on background loops pairing, unlinking, launching, interrupting, stopping, or
organizing T3 sessions. The sole exception is router queued delivery (`mode: "queue"`) with sender-scoped `clientRequestId` and
per-target rate cap, to enrolled background Managers and registered foreground `chief_pm`.

**Shared instructions.** Route peer messages through `ostrom message send --to <lane-slug>` and include `--eta` when applicable.
Chief-of-Staff binding direction remains direct native T3 delivery.

**Per-lane rollback.** Pause inbox drain for `<slug>`. Do not forward queued `lane_inbox` rows from Ostrom to a restored foreground
non-Chief Manager. Rows already accepted by T3 (`queued_at_t3`) remain in that thread's T3 history. The Manager pulls unqueued rows
directly with `ostrom message list --inbox --unread`. Use additive tables only; disabling background routing needs no destructive
migration.
