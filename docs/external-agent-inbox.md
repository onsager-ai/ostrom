# External-Agent Inbox

**Status:** Proposed. The first milestone is an internal-only trial of one read-only action on
synthetic data. An owner decision is required before exposing any inbound endpoint to an external
caller. This proposal follows pick 2 and the impersonation, prompt injection and consent findings in
the December 2, 2026 research brief. [Hayek #24](https://github.com/onsager-ai/hayek/pull/24)

## 1. Allowlisted inbound A2A bridge

Run the trial on a separate, opt-in loopback listener, with a fresh platform store and a manually
configured allowlist. An entry names one stable caller principal, its pinned request-signing key,
its verified Agent Card, and its one permitted action. The default is deny. The bridge exposes only
the RPC path below. The platform socket and operator routes remain private. Dashboard, Status MCP
and the paired connector edge grant no A2A permissions. Production starts with the bridge
disabled. External binding or proxy routing, discovery, self-registration, and partner credentials
require a later owner decision. The prototype has no write action, external callback, or live-data
connector.

Pin A2A v1.0.0 at commit
`173695755607e884aa9acf8ce4feed90e32727a1`, with JSON-RPC 2.0 over HTTP and
`A2A-Version: 1.0`. Use `POST /a2a/rpc` without a query, with a single UTF-8
`application/json` object and a string RPC ID of 1–64 ASCII letters, digits, hyphens or
underscores. Use camelCase JSON field names and the proto enum names. CI agreement fixtures pin the
request, response and error shapes. The signed request headers and refusal HTTP statuses below
form the trial's additional contract. [A2A specification and schema at the pinned revision](https://github.com/a2aproject/A2A/tree/173695755607e884aa9acf8ce4feed90e32727a1)

| Method | Accepted `params` | Successful `result` |
| --- | --- | --- |
| `SendMessage` | `message` with a caller-generated UUID `messageId`, `role: "ROLE_USER"`, and exactly one `parts` entry of shape `{"data":{"action":"read_fixture_status","fixtureId":"demo"}}`. Also require `configuration: {"returnImmediately":true}`. | `{"task":{…}}` with server-generated opaque UUIDs `id` and `contextId` and `status.state: "TASK_STATE_SUBMITTED"` while approval is pending. Receipt acknowledges intake only. |
| `GetTask` | `{"id":"<task UUID>"}`. Authenticate again and look up only tasks owned by the verified principal. | A `Task` directly, with the same IDs and status. On completion, `status.state` is `TASK_STATE_COMPLETED` and the single artifact has a server-generated `artifactId` and `parts: [{"data":{"status":"ready"}}]`. |

The bridge accepts only the listed fields and operations. The one action reads the single
synthetic fixture status from a local trial store and returns only the status enum
(`ready` or `waiting`). Caller-supplied paths, URLs, text, task continuations, attachments,
tenants and extensions are outside the schema. There is no polling history, streaming, connector
dispatch or outbound delivery.

- Cap headers at 8 KiB and the streamed body at 16 KiB, with a five-second request deadline.
  Reject compressed bodies, duplicate keys or signature headers, invalid UTF-8 and browser
  requests with an `Origin` header. Require the listener's configured HTTP authority and disable
  CORS. Limit the edge to 120 requests per minute and each principal to 6 submissions and 30 polls
  per minute, with at most 10 pending proposals per principal. Rate-limited requests return 429.
- After successful authentication, consume the request nonce before dispatch. Deduplicate
  `SendMessage` by verified principal and `messageId` for seven days. A fresh signed retry
  with the same action and message returns the original task or its terminal refusal, using the
  new RPC ID. Compare the RFC 8785 canonical `params.message` digest, separate from the raw-body
  digest. Changed content for the same message ID returns 409. Reserve the message ID with the
  quarantine receipt under a unique key and link the task and card once, including after restart
  or concurrent submissions. Nonce replay is always refused, including byte-for-byte retries.
- Return a JSON-RPC `error` with a fixed code and message, and `id: null` if there is no validated
  RPC ID. Use 405 for non-POST and 404 for a path other than `/a2a/rpc`, both with `-32010`.
  Use 400 for a query string, malformed or duplicate-key JSON, invalid envelopes or parameters, or
  unsupported methods or versions. Use 403 with `-32010` for the wrong Host, any browser Origin,
  invalid auth or freshness, a revoked key, or a terminal refusal. Use 404 for absent or foreign task
  IDs.
  Use 413 for excess body bytes, 431 for excess header bytes, 408 for an exceeded request
  deadline, and 415 for media type or encoding. Use the pinned §9.5 codes and
  messages for JSON, envelope, method, parameter and internal errors (500). Use `-32001` for
  task lookup, `-32005` for media type or encoding, and `-32009` for version, with the §9.5
  `ErrorInfo` shape and no metadata. Auth, terminal refusal, message conflict, size and rate
  errors use `-32010` with the fixed message “Request refused”.
  Responses use `Cache-Control: no-store` and never include raw data, internal IDs, credentials
  or private reasons. The trial client exits non-zero on any non-2xx response or JSON-RPC error.

## 2. Agent Card verification and per-request authentication

**Agent Card onboarding.** An operator imports the Card and publisher verification key through a
trusted out-of-band channel. Validate the pinned A2A schema and the advertised A2A 1.0 interface
using JSON-RPC,
and verify an ES256 JWS with the approved publisher key and key ID using A2A's RFC 8785
canonicalization and signature rules. Pin the protocol version and SHA-256 of the exact verified
Card bytes to the allowlist entry. Revalidate the pinned artifact before enabling an entry or
loading a replacement. Refuse unsigned, invalid or changed Cards until explicitly re-onboarded.
No runtime fetch uses Card interface URLs, JWS key URLs, or request-supplied discovery data.
This prevents a supplied document from causing server-side network requests. The Card provides
untrusted capability metadata. Its name, skill claims and publisher signature confer no
caller identity, authority or owner consent.

**Request authentication.** Provision a separate Ed25519 public key per caller, pinned by SPKI
SHA-256 to its configured key ID, independent of the Card signing key. Every `SendMessage` and
`GetTask` carries `X-Ostrom-Key-Id`, `X-Ostrom-Timestamp`, `X-Ostrom-Nonce` and
`X-Ostrom-Signature`. The signature is standard base64 over the Ed25519 signature bytes. Verify
against the UTF-8 encoding of this compact JSON array in the exact order shown.

```text
["ostrom-a2a-inbox-v1", audience, keyId, "POST", "/a2a/rpc", "1.0", timestamp, nonce, bodySha256]
```

The audience is an exact recipient identifier issued at onboarding and unique to that deployment.
The timestamp is a decimal Unix milliseconds string less than 30 seconds from the server clock.
The nonce is 16 random bytes encoded as unpadded base64url. Hash the exact body bytes as lowercase
SHA-256 hex. Reject any absent, repeated, expired, unknown or invalid credential with the same
403 response. Store accepted nonces under the stable principal for 60 seconds from acceptance
in the trial store so a restart or key rotation cannot reopen the freshness window. Follow the
existing Ed25519 proof-of-possession pattern in [connector-protocol.ts](../src/platform/connector-protocol.ts)
without using paired connector credentials or their signature domain.

Rotation introduces a newly pinned key ID for the same principal and retires the old ID after an
explicit overlap. Retirement blocks new requests signed with the old key. Revoking a key also
blocks any pending proposals it sponsored. Disabling a principal blocks its pending work and
polling. Execution checks that the principal remains enabled for the action and that the
sponsoring key has not been revoked. This separates the
publisher of a signed Card from the holder of a caller key and prevents an impersonator reusing a
valid Card from borrowing Ostrom's authority. [Hayek #24, §3.3](https://github.com/onsager-ai/hayek/pull/24/files)

## 3. Payload quarantine

The first durable destination for an authenticated, bounded submission is an isolated quarantine
record. Store the exact request body bytes, receipt time, principal, sponsoring key ID, body
SHA-256, and expiry. The private trial store is accessible only to the platform process and trusted
operator. No generic Decision Inbox, connector, status or digest projection reads the raw bytes.
Transport failures such as oversize, missing auth or unsupported media record only a bounded
reason and time, without storing the body. Structurally invalid authenticated submissions remain
in quarantine without a card or any executable action. Unknown fields and extra free text are
invalid even when the rest of the action is valid.

Promote only after deterministic validation. Build the summary from server-owned labels, the
configured principal and typed enum values. Omit Card-supplied names, prose and formatting entirely.
Render every dynamic value as plain text with normal HTML escaping, and never interpolate it as
Markdown, HTML or a link. Treat the raw document as untrusted data outside every prompt boundary.
Quarantine and promotion never invoke a model, tools, Router, Worker, T3 thread, or outbox. The
only path from a validated proposal to execution is a sanitized Decision Card, a verified owner
answer and the bounded handler described below.

Expire proposals and erase raw bytes within 24 hours of receipt, or immediately on Quarantine-Drop.
Keep bounded receipt metadata (time, principal if verified, digest if available, decision link and
fixed disposition) for seven days for deduplication and trial review. Audit receipt, promotion,
denial, owner resolution, execution outcome and purge without body, Card text or credential
material. Use the existing decision event trail for card changes. Include a purge check for the
trial store and its journal or snapshots. Keep immutable decisions under the Inbox's existing
retention rules and put only the typed action summary and digests in them.

## 4. Every action requires an owner Decision Card

Use `Decision` and `DecisionEvent` from [types.ts](../src/platform/types.ts), the
`decision` and `decision_event` tables and immutability rules in
[migrations.ts](../src/platform/migrations.ts), and the Inbox operations in
[store.ts](../src/platform/store.ts). Create one pending card per valid proposal, with
`authority: "owner"`, `category: "owner_action"`, `urgency: "digest"`, and
`requestedBy` set to the verified principal. Use `title`, `recommendation` and
`evidence` for the fixed action summary, fixture scope, risk and expiry. State the blast radius
on the card as one synthetic fixture status disclosed to that principal, with no writes. Store
the opaque quarantine reference, raw body digest, typed parameters and action digest in
`evidence`. Set `options` to **Approve**, **Reject**, and **Quarantine-Drop**. For the latter two,
record `rejected` with the chosen disposition in `answer`. Drop also erases the body. Pending
cards reach `expired` through `expireDecision` and its existing event. A late executor refuses
even if an approved card already exists.

Define the action digest as SHA-256 of the UTF-8 RFC 8785 canonical form of
`["ostrom-external-action-v1", principal, bodySha256, action, parameters, expiresAt]`,
where `parameters` is the typed object `{"fixtureId":"demo"}` and `expiresAt` is the stored UTC
ISO timestamp with millisecond precision. Freeze the evidence and options when creating the card.
The owner UI displays that same scope and digest. Use the verified-owner and one-time confirmation
boundary in [m4-control.ts](../src/platform/m4-control.ts) and extend it for these three choices.
Bind confirmation to the owner, decision ID, choice and digest the UI displayed. The loopback
trial uses a test-only verified-owner fixture at that boundary. Generic `/answer` and `/decide`
accept an actor attestation over the private socket, and `verifyDecision` checks approved status
only. The bridge requires the dedicated confirmed resolution, recorded with the action digest in
`answer` and the existing decision/audit trail. [api.ts](../src/platform/api.ts)

An explicit owner approval invokes only the fixed fixture handler. Record the verified answer
and its execution outcome in one store transaction. Within that transaction, check the owner
authority, decision/task link, principal and key status, expiry and unused execution state.
Rehash the stored raw bytes, revalidate and normalize the action,
and match the computed digest against both the card and its recorded answer. Execute from those
same checked values and commit the single result with the execution marker. If anything changed,
fail closed and require a new proposal and decision. Rejection, drop, expiry or integrity failure
ends the caller's task with the same fixed 403 refusal on polling. A completed result can be
polled for the life of the receipt. Once the seven-day receipt expires, lookup returns 404.
There is no auto-approval and no autonomous side effect.

## 5. Two-endpoint internal test and owner decision

In CI, start a mock external agent on `127.0.0.1:0` serving a signed Card fixture, and the opt-in
Ostrom RPC bridge on a second `127.0.0.1:0` listener with a fresh trial store. The fixture runner
imports the Card out of band and provisions one approved caller key. The same mock process drives
requests with both the approved and an unlisted key. Use the existing owner confirmation flow via
the private platform boundary and a test owner identity. Use a controlled clock for replay,
expiry and purge tests. The runner needs no production credentials or services.

Run `npm run external-inbox-trial` in an interactive owner terminal. The command creates
a fresh owner-only database, binds both TCP listeners to ephemeral ports on `127.0.0.1`, and
prints the database path for the soak review. Keep the session open during the soak. Each
`submit` displays the pending task and the owner card's exact scope and digest before asking
for a choice. The trial owner fixture works only over the private Unix socket. Reject and
Quarantine-Drop produce a fixed refusal on the follow-up poll and a non-zero client exit.
The trial database uses SQLite secure deletion and a rollback journal. The trial takes no
snapshots.

| Exercise | Required evidence |
| --- | --- |
| Approved caller submits the pinned fixture request, polls, and the owner approves | One quarantine receipt and one card show the verified principal and exact scope. Pending polling performs zero reads. One explicit approval causes one fixture read, with one audit trail and a completed task containing the fixed expected status. Subsequent polls reuse that result. |
| Unlisted caller, missing auth, wrong or rotated-out key, and cross-principal polling | A valid Card grants no access. Invalid credentials return 403. An authenticated different principal cannot distinguish a foreign task from an unknown one. Revocation blocks pending execution. No proposal or action is created by denied ingress. |
| Spoofed publisher or mutated Card | Invalid signature or digest fails onboarding. Submitting Card fields on an ordinary request cannot change the caller principal, register an agent or cause a network fetch. |
| Oversize, wrong media type, malformed body and prompt injection | 413 or 415 at the transport boundary, or 400 for invalid JSON, fields or instructions. Persist only bounded metadata for transport failures. Authenticated invalid bytes stay isolated. No raw data reaches a card, prompt, thread, connector, or result. |
| Mutation after approval or attempted generic answer | Changing the stored body or parameters breaks the digest check. Exercise the executor after recording the approval but before consuming it, using a test transaction seam. A generic answer or a confirmation for another digest cannot trigger execution. |
| Replay, duplicate, rate limit and restart | Reject the same nonce, expired timestamp and a reused message ID with changed content. A fresh signed retry with identical message data, including concurrent retries across a restart, leaves one card and at most one execution. Excess traffic returns 429. |
| Reject, Drop and expire | Each leaves zero executions, a terminal receipt and a non-2xx poll with a non-zero client exit. Raw payload purge follows the configured deadlines. Responses and audits contain no internal details or raw payloads. |

- [ ] Pinned agreement fixtures and the two-endpoint matrix pass in CI. An independent review
  verifies owner authority, digest binding, quarantine isolation, key revocation and zero
  unapproved work using the receipts, decisions and the mock's invocation count.
- [ ] Complete Hayek's seven calendar days of internal use with only the approved fixture operation.
  Review the existing decision events and quarantine dispositions for mismatches, unexpected
  invocations and successful purge. Verify that disabling the listener stops intake and revoking
  the caller prevents further use.
- [ ] Present those results to the owner for a separate exposure decision that names the proposed
  caller, exact action and data scope, listener and TLS boundary, credential ownership and
  revocation, retention and how to disable access. Keep external ingress disabled until recorded
  owner approval. An internal pass grants no live-data access or deployment authority.
