# Two-way Telegram bot for the Ostrom hub

Status is superseded for M4a v1 by the [KR4 owner phone channel spec](telegram-owner-phone-channel.md).

## Scope and non-goals

Run the bot inside `ostrom-platform` on the hub host. The owner can receive urgent escalations
and scheduled digests and answer waiting T3 questions from a phone while away from T3.

- Keep the [Decision Inbox](platform.md#4-decision-inbox-contract-m1-top-priority) as the source
  of truth. Reuse `decision`, `decision_event`, and the `t3_pending_wait` projection. Add nullable
  `t3_host_id`, `t3_thread_id`, `t3_request_id`, `question_key`, and `deadline_at` on `decision`.
  Bind the four T3 fields together on a pending decision and preserve them with its immutable answer.
- Add `telegram_delivery` for queue and send state, Telegram message IDs, and callback claims.
  Store one token per `(decisionId, optionIndex)` and retain the send timestamp for the hourly cap.
- Chief PM is the only routine sender. Sentinel may send `outage` alerts only when Chief PM is
  down or unresponsive. The hub enforces the sender boundary on the trusted submission path.
  Managers escalate through AWB to Chief PM and have no Telegram send path.
- Send short, explicitly prepared summaries and option labels as plain text. Reuse the redaction
  rules in [`status-mcp-sanitize.ts`](../src/platform/status-mcp-sanitize.ts) on both. Keep raw
  `evidence`, secrets, credentials, customer data, and Crawlab support content out of Telegram.
  If redaction makes buttons ambiguous, leave the answer in T3.
- The bot accepts button taps for eligible owner questions. General chat, free-text answers,
  thread creation, and permission approvals are out of scope.

### Delivery policy

These are Telegram delivery classes. They leave the existing Decision Inbox urgency values intact.

| Class | Delivery |
| --- | --- |
| `now` | Send immediately. Hold during quiet hours, which default to `23:00–08:00 UTC+8`. |
| `digest` | Send the next scheduled summary at `09:00` or `21:00 UTC+8` (`01:00Z` or `13:00Z`). |
| `fyi` | Dashboard only. |
| `outage` | Send immediately, including during quiet hours and when the hourly cap is full. |

Default to six non-outage messages per hour across immediate sends and digests. Queue overflow
for the next hour or digest. Recheck pending state and deadline before sending queued buttons.

## Milestone slot

M4a follows the **2026-12-02 soak review** and the [M4 approval gate](platform.md#6-milestones-and-verification).
Ostrom remains strictly read-only on T3 through that review. After proposal approval and owner
setup, `--enable-telegram` explicitly enables the bot and its scoped T3 response path. Clearing
the flag stops Telegram delivery and callbacks. The existing T3 connector stays read-only.

## AWB escalation contract

The interface agreed with Harness PM is `awb escalate(kind, summary, options[], deadline)`.
AWB sends only to the `policy.chief_pm` thread. Sentinel's `outage` failover is a separate path.

| Field | Contract |
| --- | --- |
| `kind` | `"decision"`, `"blocker"`, or `"alert"`. |
| `summary` | Required sanitized plain text, at most 300 characters. |
| `options` | `string[]`, required for `decision`. Use 2–5 concise labels of at most 40 characters for inline buttons. Index `0` is the recommendation. |
| `deadline` | Optional ISO-8601 UTC timestamp in `YYYY-MM-DDTHH:MM:SSZ` form. |

Chief PM assigns the delivery class and supplies an exact T3 question binding before any buttons
are offered. Escalation alone grants no authority to write to T3.

## Bot token and transport security

- The hub uses outbound HTTPS long polling with `getUpdates` and
  `allowed_updates: ["callback_query"]` during normal operation. No public webhook, inbound
  port, Cloudflare Tunnel change, or Caddy change is needed.
- Read `~/.config/ostrom/telegram-bot.json` with mode `0600`. Check the opened file descriptor
  and reject the file unless `(mode & 0o077) === 0`. The paired file contains `botToken`,
  `ownerChatId`, and `ownerUserId`. Keep the token out of logs (including request URLs), SQLite,
  and agent contexts.
- Accept a callback only when its `from.id === ownerUserId` and
  `message.chat.id === ownerChatId`. Silently drop other users and chats, including callbacks
  without an accessible message. Check that the message ID matches the stored delivery.
- `ostrom-platform telegram pair` temporarily polls for messages before the service starts. It
  accepts only an unexpired, single-use code in a direct message, writes the sender and chat IDs
  to the token file, and ends polling. Normal polling then accepts callbacks only.

## How a tap answers T3

1. Chief PM creates or links an owner `decision` to an open `user_input` request using
   `t3HostId`, `t3ThreadId`, `t3RequestId`, and `questionKey`. Each button maps to a choice on
   that exact question. Offer buttons only when one choice can fully answer the request.
2. The hub mints an opaque, single-use `callback_token` for each `(decisionId, optionIndex)`
   in `telegram_delivery` and sends an inline keyboard. Each `callback_data` value contains
   only the token and fits Telegram's 64-byte limit.
3. On tap, verify owner identity and atomically claim the token and reserve the decision for
   that tap. The reservation prevents a concurrent tap on a different button from racing the
   same response. Check the deadline and confirm with T3 that the exact request and question
   are still pending, have `kind === "user_input"`, and still contain the selected choice.
4. Call `t3_pending_request` with `action: "respond"` for that request and choice only.
   Reject `approval` requests. This path has no `t3_thread_send` or approval write. Pin the
   response contract in CI before enabling M4a.
5. On confirmed T3 acceptance, stamp the Decision Inbox answer with
   `decided_by: "owner:telegram"` and append an immutable `decision_event` in the same SQLite
   transaction. Retire the remaining tokens, confirm via `answerCallbackQuery`, and edit the
   Telegram message to remove buttons and display the recorded answer.

### T3-first and failed responses

- When `T3HostSupervisor` observes `thread.input_resolved` from a T3-first answer, retire the
  tokens and edit the message to show `Answered in T3`. If a Telegram response is in flight,
  use its result to distinguish its own resolution event from a T3-first answer.
- If T3 reports the question was already answered elsewhere, use `Already answered in T3`.
  On expiry, rejection, or an unconfirmed response, use
  `Could not deliver to T3; please answer in T3`. Retire the keyboard and record an answer in
  Ostrom only when T3 confirms the selected response. Never replay an uncertain response or
  infer its author from a resolution event alone. Reconcile interrupted claims with T3 and
  keep unconfirmed decisions out of the approved state.

## Owner activation checklist

Allow about 2–3 minutes once M4a is approved and ready for setup.

1. In Telegram, message `@BotFather`, run `/newbot`, pick a name and username, and copy the
   bot token.
2. In `@BotFather`, run `/setjoingroups`, select the bot, and choose **Disable** so it cannot
   be added to groups.
3. Submit the token in one T3 secret card with one field and `delivery: "file"`. The hub
   setup writes it directly into `~/.config/ostrom/telegram-bot.json` with mode `0600`.
4. Send the one-time code printed by `ostrom-platform telegram pair` in a direct message to
   the new bot. Ostrom records `ownerUserId` and `ownerChatId` without a manual ID lookup.
5. Confirm the quiet hours (default `23:00–08:00 UTC+8`) and hourly cap (default six
   non-outage messages per hour) before enabling the service flag.
