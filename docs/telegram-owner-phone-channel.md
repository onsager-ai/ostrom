# KR4: Owner phone channel in the Ostrom hub

**Status:** Proposed for M4a, following the November 30, 2026 owner decision (Chief PM activity
1131). This is the v1 contract for the [earlier Telegram proposal](telegram-hub-proposal.md).

## 1. Purpose and scope

Ostrom delivers urgent incidents, owner-action summaries and digest notices to one private Telegram
chat. The owner can reply to Chief PM or choose an action on an eligible Ostrom Decision Card.
The [Decision Inbox](platform.md#4-decision-inbox-contract-m1-top-priority) remains authoritative.

**Chief PM and Fleet Manager are the only outbound senders.** All other Managers, Workers, cron jobs
and external agents receive HTTP 403 and a non-zero CLI exit. They route escalations through
Chief PM or Fleet Manager under team policy §4. Chief PM handles incidents and owner decisions that
block work today. Fleet Manager took over Sentinel’s outage-sender role (Chief PM activity 1149)
and sends incident alerts only. Routine activity stays in Ostrom and goes into the existing
01:00Z and 13:00Z digest windows.

This PR is documentation only. The next PR proves the loop against a mock on `127.0.0.1`.
Until a separate owner decision routed through Chief PM after that test passes, make zero live
Telegram Bot API calls, provision zero real credentials or owner IDs, and send nothing to the
owner's phone. Telegram has no public ingress, T3 session control, T3 pending-request responses,
permission approvals or direct execution path.

## 2. Outbound caller and message contract

Serve `POST /v1/telegram/deliveries` and the Chief PM reply routes in §3 on a dedicated listener
bound to `127.0.0.1`, with no proxy, CORS or generic platform dispatch. The existing Unix
socket authenticates an OS account. Registry roles, body attestations such as `callerThread`
and `decidedBy`, M4 Access identities and paired connector credentials grant no Telegram
authority. [api.ts](../src/platform/api.ts) · [connector-protocol.ts](../src/platform/connector-protocol.ts)

Require exactly one Authorization bearer credential. Pin the SHA-256 digest of a distinct
32-random-byte base64url credential for each of the two configured principals, `chief_pm`
and `fleet_manager`. Hash the presented credential and compare digests in constant time. Derive the
principal from the matching configuration. Missing, duplicate, unknown or revoked credentials
return 403 before payload parsing. Keep the credentials with their designated, isolated local
caller processes or OS accounts, outside shared agent environments, CLI arguments, prompts
and logs. Live activation requires evidence that other agents can neither read those secrets
nor invoke a credential-bearing process as a deputy.

Require a single UTF-8 JSON object of at most 4 KiB with `idempotencyKey` (a caller-generated
UUID), `kind`, and the exact fields below. Reject duplicate or unknown fields, including
`sender` and any recipient override. The hub selects the pinned owner chat.

| Kind | Sender | Fields |
| --- | --- | --- |
| `owner_action` | Chief PM | `decisionId` (an existing card ID, at most 128 ASCII characters), `summary`, optional `offerActions` (boolean, default false). Require a pending owner card with urgency `incident` or `blocking_today` on admission and again before sending. |
| `incident` | Chief PM or Fleet Manager | `category` (`outage`, `security`, `data_loss` or `spend_over_cap`) and `summary`. Send promptly, subject to the incident cap. |
| `digest` | Chief PM | `window` (`01:00Z` or `13:00Z`) and `summary`. Use a stable key per dated digest window. |

Summaries are 1–300 Unicode characters of plain text. Send without formatting, previews,
attachments or caller-supplied links. The sender provides wording prepared for Telegram or
generated from trusted typed fields. Raw external-agent input, card evidence, customer data,
transcripts, secrets and tokens are prohibited. Reject control characters and text flagged by
the existing [redaction rules](../src/platform/status-mcp-sanitize.ts). Redaction is a backstop.
Telegram bot chats are cloud chats.

Reserve an outbox row before returning 202 with its delivery ID and state `queued`. Retain
`(principal, idempotencyKey)` and the normalized payload digest for at least seven days. A
concurrent or restarted retry with identical fields returns the same delivery ID and current
state without a second send. Changed content under that key returns 409. A retry of a failed
or uncertain delivery returns 409 with the original ID and state. Cap admissions across both
senders at six owner actions/digests per rolling hour and three incidents per rolling 15
minutes. Cap outstanding deliveries at 20, reserving three slots for incidents, and drain
incidents first. Identical retries do not spend quota.

Use 400 for invalid payloads, 403 for missing authority, 409 for conflicts or ineligible card
state, 413 for size, 415 for media type, 429 for capacity, and 503 when disabled or unable to
enqueue. Return fixed errors and a non-zero CLI exit on every refusal. A queued receipt
confirms acceptance by Ostrom. Delivery status is recorded separately.

## 3. Owner input and Decision Card resolution

Use one outbound HTTPS long poll with `getUpdates`, a 25-second hold and a limit of 50 updates.
Set `allowed_updates` to `message` and `callback_query`. No new public port is needed. A future webhook would need public TLS,
verification of Telegram's `X-Telegram-Bot-Api-Secret-Token` before parsing, and equivalent
deduplication. Webhooks are outside v1.

Pin both the owner's private `chat_id` and `user_id`. Each message must have a matching
`chat.id` and `from.id`, with `chat.type` equal to `private`. A callback requires the same
user and an accessible message from the pinned private chat. Default-deny all others, including
groups, missing identifiers and inline-mode callbacks. Audit a fixed reason and update ID
when available. Store no foreign IDs or bodies and send no response to a foreign user or chat.

Process update batches in order. Deduplicate by `update_id` per bot binding and persist
the next offset (last handled ID plus one) with each receipt and its resulting reply, card
mutation or refusal in one transaction. Advance only after commit. Refuse a malformed update
with a usable ID and advance past it. A malformed response envelope leaves the cursor alone
and goes through poll backoff. After six days without a new update, unset the offset while
retaining seen IDs for seven days. Telegram retains pending updates for up to 24 hours and
may choose a new random sequence start after a week of inactivity.

**Free text.** Accept 1–1,000 Unicode characters, stored as inert text in a private hub inbox
addressed to `chief_pm`. Retain a reply-to message ID privately and link its outbound delivery
and card when known. Unknown references still route to Chief PM without a card link. Chief PM
reads unacknowledged replies with `GET /v1/telegram/replies` (up to 50, oldest first) and
acknowledges them with `POST /v1/telegram/replies/:id/ack`. Authenticate both routes and allow
only `chief_pm`. A read leaves the reply pending. A repeated acknowledgment has no additional
effect. Audit receipt and acknowledgment as metadata. Free text, including “approve,” changes
no card and triggers no tool or T3 write.

**Buttons.** Offer Approve, Reject and Defer only for an eligible owner card explicitly opted
in by Chief PM. Render the exact stored recommendation as the approval target, subject to the
same privacy check and 300-character bound. If the exact target cannot be shown safely or the
card needs a dedicated confirmation flow, send the summary without buttons. A tap records a
Decision Card answer only and cannot substitute for a dedicated executor's confirmation.

1. Generate a distinct random 128-bit nonce for each choice. Telegram `callback_data` contains
   only its unpadded base64url encoding (22 bytes). Bind its hash to the delivery, owner
   binding, card ID, latest decision event ID, exact choice, digest and expiry. Activate the
   claims when the outbound `message_id` is durably known. Expire them 30 minutes after send.
   Generate fresh claims for a confirmed non-delivery retry and invalidate the old ones.
2. Compute the action digest as SHA-256 of the UTF-8 compact JSON array
   `["ostrom-telegram-decision-v1", decisionId, decisionEventId, recommendation, action]`.
   Use the exact stored string values and the event ID as a decimal string. At callback
   time, verify the owner, stored message binding, unused nonce and expiry. Require a still
   pending owner card with the same event ID and recomputed digest. Answered, replaced,
   deferred or expired cards invalidate the old buttons.
3. In one write transaction, consume all claims for that delivery, write the card answer
   with actor `owner:telegram`, and append the success audit and update receipt. Map Approve
   to `approved` with the exact displayed recommendation, Reject to `rejected`, and Defer to
   `deferred`. Include source, choice and digest in the decision event. Record fixed reasons
   for denied taps. After commit, call `answerCallbackQuery` with a short result. A failed
   acknowledgment cannot undo or replay a resolution. Return a generic refusal for stale,
   expired or replayed taps from the pinned owner.

Reuse the `decision` and append-only `decision_event` tables and their existing immutability
rules. Follow the verified actor and transactional audit pattern in
[m4-control.ts](../src/platform/m4-control.ts) and [store.ts](../src/platform/store.ts).
M4 quick actions currently include approve, defer and reply. The store also has a reject
transition. Add a Telegram-specific verified actor entry point over those transitions, without
using M4 Access identities or the generic `/answer` attestation route. Apply the store's existing
generic-write guard at button issuance and resolution so External-Agent Inbox cards continue to
require their dedicated digest-bound confirmation. Extend the typed
`operator_audit_log` actions with bounded metadata for submission, delivery outcomes, inbound
receipt and resolution. Use verified actor, outcome, fixed reason and internal delivery, reply
or decision IDs as applicable. Add only the hub SQLite state needed for the delivery outbox,
reply inbox, callback claims and polling receipts/cursor. The GitHub outbox has a separate
delivery contract. [types.ts](../src/platform/types.ts) · [migrations.ts](../src/platform/migrations.ts)

## 4. Credentials and failure isolation

Keep the adapter disabled by default. After approval, store the bot token and owner pins
outside the repo in a regular file with mode `0600`, owned by the service in a private
directory. Verify the opened file and reject symlinks. Use the approved secret handoff for
the BotFather token, and verify both pins out of band. Keep credentials, authorization
headers, Bot API request URLs (which embed the token), callback nonces and raw provider
bodies out of logs and audit. Reply text stays in the private Chief PM inbox. Expose delivery
status and audit metadata through the hub's existing private operator boundary.

Use independent send and poll loops with finite request deadlines and no network call in a
SQLite transaction. Persist a send claim before dispatch. Track `queued`, `sending`, `sent`,
`retry_wait`, `failed` and `delivery_unknown` with attempt count, next attempt and fixed reason.
`sent` means Telegram accepted the message. For known non-delivery, such as a connection
failure before dispatch or a validated 429, allow at most three attempts total with 10s and
30s backoff. Honor a longer validated `retry_after` and pause sends for that interval. Expire
queued incidents after 15 minutes and owner actions/digests after one hour. Mark permanent
refusals, exhausted attempts and expired queue entries as `failed` with a fixed reason.

An unexpected 5xx, timeout after dispatch, malformed success result or restart during an
uncommitted send can hide a successful delivery. Record `delivery_unknown`, keep its buttons
inactive, and stop automatic retries for that row. Telegram `sendMessage` has no idempotency
key. Poll failures back off at 10s, 30s and then 60s, honoring a valid longer 429 delay.
Neither failure path blocks local T3/PWA requests or crashes the hub.

To revoke or rotate, disable the adapter first, revoke the old token in BotFather, and
invalidate outstanding buttons before replacing the file. Retain the cursor when the bot
and owner binding are unchanged. For a changed binding, start with a new cursor, invalidate
old deliveries and claims, and verify the new pins before enabling. Removing an outbound
sender's pinned digest blocks new requests and its queued deliveries.

## 5. Next PR: two loopback endpoints

In CI, run a mock Telegram Bot API and the Ostrom Telegram listener on separate ephemeral
`127.0.0.1` ports with a fresh SQLite store and synthetic identities. Drive the actual
sender contract and inject updates through polling. Inspect the hub's card and audit state.
Assert zero non-loopback network requests, public listeners and T3 writes.

Pin the request, response and error shapes in agreement fixtures. Cover `sendMessage`
(`chat_id`, `text`, previews disabled, optional inline keyboard, result with `message_id`),
`getUpdates` (`offset`, `timeout`, `allowed_updates`, result array of message or callback
updates), and `answerCallbackQuery` (`callback_query_id`, fixed result text, boolean result).
Validate the `ok` envelope and `parameters.retry_after`. Use a controlled clock and simulate
interruptions at network and commit boundaries. [Telegram Bot API reference](https://core.telegram.org/bots/api)

| Exercise | Required evidence |
| --- | --- |
| Chief PM sends a card. Owner replies and taps Approve. | One mock send. Chief PM reads and acknowledges one reply linked to the message and card. The reply leaves the card pending. The tap records one immutable answer, decision event and success audit, then sends a callback acknowledgment. |
| Owner taps Reject or Defer on fresh cards. PWA answers another card before its Telegram tap. | Reject and Defer use existing transitions. The PWA answer stays intact and the stale tap is denied. |
| Chief PM opts a card with a dedicated confirmation flow into buttons. | The delivery has no buttons. An External-Agent Inbox card still requires its own confirmation, and no external action executes. |
| Fleet Manager sends an incident. Chief PM sends a digest notice. | Each allowed send arrives once. Fleet Manager cannot send a card or digest or use the reply inbox. |
| Unauthorized Manager, Worker, cron job or external agent submits. A caller forges `sender: "chief_pm"`. | 403 and non-zero exit with no outbox row. An otherwise authorized request with the forged field fails schema validation. |
| Foreign chat, wrong user, group, missing sender or mismatched callback message. | Refused and audited. No reply or card change. No acknowledgment to a foreign user or chat. |
| Replay an update after restart, reuse or expire a nonce, race two buttons or submit duplicates concurrently. | No duplicate reply or answer. Identical delivery retries produce one send. A replaced payload for the same key returns 409. |
| Malformed or oversized payload, unsafe summary or exhausted quota. | Deterministic 400, 413 or 429 as applicable, non-zero exit and zero sends for refusals. Sensitive test content stays out of outgoing payloads and logs. |
| Mock 429 and 500, a timeout or a restart with an uncommitted send. | Honor retry deadlines and attempt caps. An ambiguous send remains inspectable without duplicate resend. Polling resumes at the durable cursor. Local T3 and PWA operations stay available. |

- [ ] CI passes the agreement fixtures and matrix. Review mock invocations, Decision Card
  transitions, audit, restart behavior, caller isolation, redaction and disable/revocation.
- [ ] Chief PM presents the loopback evidence, permitted sender and message scope, owner pin
  verification, secret handoff and rollback to the owner. Record separate explicit approval
  before any real BotFather token or owner pin is provisioned, any live Telegram API request,
  or any owner-phone delivery.
