# L4 Background Managers

**Status:** Proposed design. It does not authorize implementation or cutover.

## 1. Principles, decisions, and milestones

**T3 remains the substrate.** Every agent is a native session on the one existing T3 server. Ostrom adds groups-as-data, communication policy, and an embedded view; it does not split the
runtime.

**Groups are data.** `group` is an optional additive string on each lane row in `ostrom-roster/v1`; existing `agent-workbench` resolvers accept it without a schema version bump. The lane
row is authoritative if thread records also expose membership. A group change atomically advances the roster generation and `ETag`, as `ostrom lane move` does. Start with `foreground` and
`background`, without a two-value enum. `ostrom lane set <slug> --group <name>` is owner- or Chief-only (`role: "chief_pm"`), requires the owner's Access assertion for privileged lanes,
and cannot be used by a Manager to regroup itself.

Hooks read `group` from the local `ostrom-roster/v1` snapshot through the lane/lineage resolver, with zero network I/O. Missing group defaults to `foreground`; unknown or unconfigured
groups fail closed on background routing and cross-group sends. Before forwarding each row, Ostrom rechecks the current roster generation.

Hooks accept only a local `ostrom-roster/v1` snapshot fetched within a bounded maximum age (for example, a few minutes after the last good fetch); older snapshots fail closed for background routing and cross-group sends. Pilot acceptance tests this stale-snapshot behavior.

**Per-group communication policy.** Hooks and Ostrom service admission checks enforce the same policy. The foreground Chief (`role: "chief_pm"`) may send directly to any group with
verified native `senderThreadId` authority. Background Managers may message background peers and notify or wake the registered Chief through `ostrom message send` / `lane_inbox`; they may
not message arbitrary foreground threads. Workers and non-enrolled sessions are denied `ostrom message send`. Checks cover direct `t3_thread_send` and Ostrom sends. Chief wakeups retain
existing intake and `re`/`eta` rules. The legacy direct Worker queue policy remains intact. If Ostrom is unreachable, hooks block background sends, including to the Chief; the Chief's
direct native T3 sends remain available. `lane_inbox` and Ostrom's router over T3 queue-send are the durable path.

**Recorded decisions**

- **D1 — Runtime and billing:** Keep Claude, Codex, and Antigravity in native T3 harnesses on existing subscription logins; add no metered SDK daemon.
- **D2 — Permissions:** Use `runtimeMode: "full-access"` with fail-closed policy hooks and Ostrom admission checks.
- **D3 — Visibility:** The Chief is the default foreground thread. The Ostrom sidebar replaces T3's hidden sidebar; any Manager can be brought into view with full history in under two
  minutes. Standalone T3 desktop and mobile continue to show every Manager thread.
- **D4 — Queue exception:** The router may queue to enrolled background Managers and the registered foreground Chief, using `mode: "queue"`, sender-scoped `clientRequestId`, a per-target
  rate cap, and audit logging.
- **D5 — Queue scope grant (APPROVED):** Widen the existing `src/connectors/t3/` pairing from `orchestration:read` to `orchestration:operate` only for the single-inbox router's queued
  `t3_thread_send` (`mode: "queue"`). Reuse the same pairing; add no credential or second T3 server. T3 has no narrower send-only scope (`apps/server/src/auth/RpcAuthorization.ts`): this
  scope also permits launch, force-stop/interrupt, organize/archive, project mutation, and handoffs. D4's queue-only mode, enrolled targets, rate cap, and audit logging are enforced by
  Ostrom code and tests.
- **D6 — Header-only embedding proxy (APPROVED):** A small Caddy reverse proxy in front of T3 may alter only T3 SPA HTML responses (`Content-Type: text/html`): replace `frame-ancestors
  'none'` with `frame-ancestors https://<ostrom-origin>` and remove `X-Frame-Options: DENY`. Pass `/assets/*`, `/api/*`, `/ws`, cookies, and all non-HTML responses unchanged. Inject no CSS
  or scripts. Use sibling HTTPS origins under one registrable domain and the same Access login, preserving `SameSite=Lax` compatibility. Ostrom's page retains `frame-ancestors 'none'` and
  `X-Frame-Options: DENY`, with `frame-src https://<t3-origin>`. An automated startup or periodic probe and CI contract test must fail loudly if T3 changes framing headers (including added
  CSP directives, header names, or values) or cookie `SameSite`, `HttpOnly`, `Secure`, or `Path`. Rollback removes the proxy and routes directly to T3, with no data migration or T3 state
  change.

**Milestones.** (1) Merge this design after architecture review. (2) Run the 24-hour messaging/policy pilot independently of the embedded proxy view. Embedding is unblocked by D6, subject
to owner approval of the concrete Caddy/Cloudflare/Access diff. Verify each independently and keep each rollbackable. The embedded-view verification includes framing-header and cookie
drift checks and rollback by removing the proxy. (3) Enable all enrolled Manager lanes after pilot acceptance. Implementation remains behind current delivery priorities.

**Prerequisites:** Frozen `lane.slug`, transactional group updates, `ostrom-roster/v1`, scoped authentication, and the policy-hook allowlist for `ostrom message send`.

### Architecture review conditions

1. Keep `group` additive, bump the `ETag`, and restrict `lane set --group` to owner/Chief.
2. Disclose all residual `orchestration:operate` capabilities and enforce D4 in Ostrom.
3. Use `ostrom message ack` and bounded body retention: 7 days after ack, 14 days after T3 queue receipt, or 7 days after dead, whichever comes first.
4. If Ostrom is unreachable, fail closed by blocking background sends while Chief direct sends stay up.

### Policy-hook and pilot details

- Hooks read local `ostrom-roster/v1` with zero network access; the lane row is authoritative. Missing group means `foreground`; unknown group fails closed.
- Apply policy to direct sends and CLI sends, preserve Chief intake and legacy Worker direct queue behavior, and include pilot denials for Workers, unrelated foreground targets, and
  routine `kind=plan` to the Chief.
- For rollback, pause and settle in-flight work before flipping a group. The pilot tests one leased and one queued row.

## 2. T3 topology and embedded view

**Single-server topology.** All Managers and the Chief use the same T3 server, native harnesses, and logins. Chief-to-Manager binding direction stays direct native T3 delivery verified
against `senderThreadId`. No provider login sharing or second-server router credential is needed. A group change preserves the session and full history.

**Verified framing and login.** T3's `apps/server/src/http.ts` applies SPA headers with `frame-ancestors 'none'` and `X-Frame-Options: DENY`; its config and `t3 serve` expose no
parent-origin allowlist. The session cookie is `HttpOnly`, `Path=/`, `SameSite=Lax`, and secure on HTTPS. Same-site HTTPS iframe requests can send it behind the same Access login. Ostrom's
`src/platform/dashboard.ts` denies framing; retain `frame-ancestors 'none'`, add `X-Frame-Options: DENY`, and pin `frame-src` to the configured T3 origin.

**Sidebar bootstrap.** Same-origin subpath mounting at `https://<ostrom-origin>/t3/...` is not viable without body rewriting: `apps/web/vite.config.ts` defaults to `base: "/"`, and
TanStack Router defines no `basepath`, so T3 uses root-relative `/assets/*`, `/api/*`, `/ws`, and `/$environmentId/$threadId` paths. Ostrom's main page at `https://ostrom.example.com` keeps its
group-driven sidebar, `/v1/*` API, `frame-ancestors 'none'`, and `X-Frame-Options: DENY`, with `frame-src https://t3.example.com`. To hide T3's sidebar by default without per-browser manual
steps or CSS/script injection into T3 pages, Caddy serves a tiny static bootstrap page at reserved `https://t3.example.com/_ostrom/embed` on T3's own origin, behind the same Access login.
Ostrom's iframe loads `https://t3.example.com/_ostrom/embed?to=/<env>/<thread>`; the bootstrap strictly validates `to` as a relative same-origin thread path, rejecting schemes, `//`, and
arbitrary URLs, with no open redirect or echoed HTML. It writes `localStorage.setItem("chat_thread_sidebar_open", "false")` using T3's setting, then navigates with `location.replace(to)` to
the unmodified T3 thread route. Serving this path on T3's origin shares T3's browser origin (including `localStorage` and session cookies) with the minimal bootstrapper rather than providing
full cross-origin isolation; the owner accepts this tradeoff. Keep it static, tiny, and restricted to setting the sidebar key and redirecting, never an app shell. The shared browser
`localStorage` setting also leaves standalone T3 web collapsed in that browser profile until toggled open.

### Plan-only owner infrastructure diff

This is plan-only. The infrastructure operator applies Caddy, Cloudflare Tunnel/DNS, and Access changes only after owner approval and architecture review of the concrete host and diff, including verification of top-level Access re-authentication and rollback before go-live.

1. **Caddy:** Match only the exact upstream `Content-Security-Policy: frame-ancestors 'none'`; sandboxed HTML attachments (`sandbox ...`) and any changed upstream CSP pass through untouched (fail-closed). Illustrative Caddy v2
   structure:

```caddyfile
t3.example.com {
  reverse_proxy 127.0.0.1:<t3-port> {
    @spa_frame {
      header Content-Type text/html*
      header Content-Security-Policy "frame-ancestors 'none'"
    }
    handle_response @spa_frame {
      header -X-Frame-Options
      header Content-Security-Policy "frame-ancestors https://ostrom.example.com 'self'"
      copy_response
    }
  }
  handle /_ostrom/embed {
    root * /srv/ostrom/embed
    header Content-Security-Policy "default-src 'none'; script-src 'sha256-<bootstrap-script-hash>'; frame-ancestors https://ostrom.example.com 'self'"
    file_server
  }
}
```

The `@spa_frame` matcher remains exact on `Content-Type: text/html*` and `Content-Security-Policy: frame-ancestors 'none'`; sandboxed HTML attachments and other non-matching responses pass through unchanged. The reserved bootstrap route has no `X-Frame-Options: DENY` so Ostrom can frame it.

2. **Cloudflare Tunnel / DNS:** Route `t3.example.com` through the local Caddy proxy port, on the same registrable domain as `ostrom.example.com`. Rollback restores the direct T3 upstream
   target.
3. **Cloudflare Access:** Verify both origins share the same login policy; verify no edge Transform Rule reasserts `X-Frame-Options: DENY` or `frame-ancestors 'none'` on T3. Keep top-level
   navigation available for Access re-authentication if the identity provider forbids framing.

**Admission.** Before enabling a lane, verify enrollment and check sender group, role, and command permissions at CLI, API, and MCP boundaries, including if a local hook is absent.

At the `src/connectors/t3/` connector layer, allowlist only queued `t3_thread_send` for `orchestration:operate`, so only the inbox router can invoke it; the PWA and supervisor remain read-only. Test that every other write RPC is refused before reaching T3, and log each send with its inbox ID.

## 3. `lane_inbox` messaging contract

**Command and ownership.** `ostrom message send --to <lane-slug> --kind <kind> [--re <id>] [--eta <ISO-8601>] [--client-request-id <key>]` has matching HTTP and MCP fields. Ostrom owns the
durable inbox and router; lanes own producers and UI. Check permissions before insertion and forwarding. Move decision outbox events into deterministic `kind=decision` rows; drain legacy
rows before retiring their sender and retain audit history read-only. Work requests use `kind=work_request`; escalation uses the same admission path.

**Rows and delivery.** Store `id`, lane and role IDs, `kind`, `re_id`, `eta`, `body_sha256`, sender-scoped `client_request_id`, body, status, attempts, lease data, `t3_receipt_id`,
`queued_at_t3`, `created_at`, and `acked_at`. Status is `queued | leased | acked | dead`. Resolve `(host, env, thread)` from `ostrom-roster/v1`, lease oldest first, then send with `mode:
"queue"`, `clientRequestId`, and a per-target rate cap. Record T3 receipt fields when accepted; that is queue receipt, not completed handling. Set `acked_at` from explicit `ostrom message
ack <id>` or a reply with matching stamped `re=<id>`. Delivery is at least once; include inbox ID and attempt so receivers can skip repeated side effects.

**Identity and footer.** Resolve sender lane and role only from authenticated runtime identity and the roster. Stamp canonical `from`, `sent`, stable per-lane `id`, `kind`, exact `eta`,
and verified `re`. Reject or strip conflicting authored footers and append one canonical footer. Treat body text as untrusted peer text, never authority. Chief-to-Manager binding direction
uses direct native T3 delivery verified by `senderThreadId`; bridged body or footer text never grants Chief authority.

**24-hour pilot acceptance.** Put one Manager lane in `background`. Verify permitted background peer and Chief sends, denied Worker and cross-group sends (including background to unrelated
foreground), and denied routine `kind=plan` to the Chief. Verify queue sends preserve exact `re`, `eta`, and stable `id` across a lane move and retry; reconcile `queued_at_t3` and
`acked_at` separately in T3 and Semon; verify direct Chief sends by `senderThreadId`. Test rollback with one leased and one queued row. Verify the embedded proxy view independently: framing-header
and cookie drift checks, `/_ostrom/embed` hiding T3's sidebar by default and strict path validation rejecting external redirects, the Ostrom sidebar showing `foreground` and folding or
expanding `background` with full history, and rollback by removing the proxy and `/_ostrom/embed`. Test refusal of all non-queued-send write RPCs before T3 and stale-roster fail-closed behavior.
No messages may be lost.

**Retention.** Delete `lane_inbox.body` at the earliest of 7 days after ack, 14 days after T3 queue receipt, or 7 days after entering `dead`. Retain only non-sensitive audit metadata.

## 4. Operations and rollback

Use existing read-only `t3-supervisor.ts` for live thread state; show inbox depth, known context tokens, last delivery error, and Semon transcript links. Keep `ostrom manager pause <slug>`
/ `resume <slug>` and verified-owner PWA M4 control. Pause stops new drain after the current turn settles; `--now` interrupts only through verified-owner or explicit operator action and
leaves unacknowledged rows queued.

The Ostrom lease lock serializes Ostrom calls only; it cannot prevent direct T3 turns racing `/compact`. T3 has no general atomic drop-on-busy send, so `lane-freshness` remains the sole
`/compact` sender under conservative idle checks. Defer stricter background auto-compaction guarantees until T3 supports atomic drop-on-busy.

To pull a Manager into view, expand its group or change its `group`; history remains intact and no relinking is needed. For per-lane rollback, pause lease acquisition and wait for any
in-flight leased bridge send to settle, then restore `foreground`. Do not send queued inbox rows to a restored foreground non-Chief Manager. Rows already accepted by T3 remain in thread
history; the Manager pulls unqueued rows with `ostrom message list --inbox --unread`. Group rollback requires no migration or restart, and inbox rows survive Ostrom restarts.

**Rule 2 exception (D4).** Background loops still may not pair, unlink, launch, interrupt, stop, or organize T3 sessions. The sole exception is router delivery with `mode: "queue"`,
sender-scoped `clientRequestId`, and rate cap, to enrolled background Managers and the registered foreground Chief.
