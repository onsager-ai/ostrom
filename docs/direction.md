# Ostrom direction

Status: draft, 2026-11-09, re-derived from [`experience.md`](experience.md). The experience comes
first: when the two disagree, `experience.md` wins and this document is changed. The pre-restart
Ostrom lives in Git history (see the restart PR for the archive tag).

## What Ostrom is

Ostrom is a super agent for one operator. Events come in from GitHub (later from chat, CI and
schedules). Ostrom decides whether each event asks for work, hands accepted work to an isolated
Worker session, routes later discussion to the Worker that already holds that thread, replies where
the event came from, and notices when a Worker stalls.

Every Ostrom session runs in the background. People reach Ostrom through GitHub, and the operator
reaches it through the `ostrom` CLI (and, later, a dashboard). Ostrom never creates T3 Code threads
or any other foreground session.

The design follows DeepSeek Harness's super-agent essay and its MIT prototype
(`deepseek-ai/dsh-superagent-prototype`, `docs/001-domain.md` and `docs/007-architecture.md`):

- A long-lived **Router** dispatches work and never executes it.
- **Workers** run one per task, in isolation, and never talk to people directly.
- **Triggers** pass deterministic filters first and a model second.
- **Thread subscription** sends follow-ups straight to the Worker that holds the thread.
- Sessions are full-duplex: they can be started, stopped and steered asynchronously.
- Compute, state and execution are kept separate.
- An external **Watchdog** handles retries and detects loops and drift.
- **Inline & Spill / Chain of Recall**: messages carry summaries plus ID pointers, and the reader
  fetches more on demand.

## Lessons so far

The first Ostrom built governance (signed policy, gates, actor manifests, its own runtime) before
any loop ran end to end. In W39 the loop was not installed and made zero unattended merges, and
about 3,000 lines were never used. **The rule for this restart: the loop runs end to end before any
governance, policy or gating feature is added.** Each such feature waits until a running loop shows
a failure that it would prevent.

The first milestone-1 build (#650–#657) ran the Router and Workers as T3 Code threads. That put
every background session in the operator's foreground workbench. The operator ruled on 2026-11-09
that T3 is for foreground sessions only. The T3-specific parts are replaced; the store, intake,
outbox, Router contract and Watchdog logic carry over.

## Ownership

| | Owns | Ostrom does not |
|---|---|---|
| **Ostrom** | Event intake and filtering, the Router, thread subscription and fan-out, the outbox (status cards, batching, reactions), commands, budgets, the Watchdog, driving Worker sessions through the vendor SDKs, Worker worktrees, the `ostrom` CLI, and one SQLite store | Store or display transcripts, provide a session viewer, or run an agent loop of its own |
| **Claude Agent SDK, Codex SDK** | The agent loop, tools, permissions and native session files of each Worker | — |
| **Semon** | Reading sessions: listing, transcripts, live state (`sessions --watch`, `--serve`), stalls, and one view across machines (`push`/`receive`) | — |
| **T3 Code** | The operator's foreground sessions. Ostrom does not cross it. | — |
| **GitHub** | Source of events and channel for replies | — |

Ostrom keeps no copy of transcripts. It stores each Worker's native session ID, harness, model and
machine. The operator reads a session with Semon, using the ID that `ostrom show` prints. Because
every Worker is a native Claude Code or Codex session, the operator can also open one directly
(`claude --resume`, `codex resume`) after `ostrom pause`, so that one session never has two drivers.

## How the pieces connect

```
GitHub ──poll──▶ ostromd ──filter──▶ store (SQLite) ──batch──▶ Router (one-shot SDK call,
  ▲                │  ▲                                          strict JSON: accept / ignore /
  │                │  └──────────────── decisions, reply text ◀── stop, reply wording)
  │                │
  │                ├─ accept ──▶ git worktree + SDK session (Claude or Codex) ──▶ opens PR
  │                ├─ follow-up on a subscribed thread ──▶ resume that session by ID, next turn
  │                ├─ commands (pause / resume / stop / extend) ──▶ session + store
  │                ├─ budgets: time, idle time, turns, tokens ──▶ pause at a limit
  │                └─ watchdog ◀── semon query stalls + session state ──▶ stuck ladder
  │
  └── outbox: status card edits, reactions, batched comments, one reply per review

ostrom (CLI) ──local API──▶ ostromd          Semon ──reads──▶ native session files
```

`ostromd` is the daemon and has no user-facing commands. `ostrom` is the operator's CLI and talks to
`ostromd` over a local API; the milestone-3 dashboard uses the same API.

The Router is a one-shot model call per batch, not a long-lived session. Every batch already carries
the whole contract, the undecided triggers with short excerpts and URLs, and the outcomes owed a
reply. So a new call needs no history, and there is no Router session to recover. The answer is one
strict JSON object; an answer that does not check out records nothing, and its candidates stay
candidates. The model makes the judgement calls and writes the words; the daemon does every
deterministic step.

A Worker runs in its own git worktree on a branch `ostrom/ticket-<ticket>-<assignment>`, so Semon
can attribute its session to the repository and branch. A follow-up on a subscribed thread goes from
the daemon straight to the Worker, as the next turn of the same session resumed by its ID, and never
reaches the Router, except that intake first asks the Router whether a non-trivial APPROVED review
with no inline comments asks the Worker for anything. Commentary judged `ignore` gets an excluded
intake receipt and does not wake the Worker or restart the merge quiet window; Router errors keep
normal delivery. Empty and short approval bodies use the deterministic fast path. After an
`ostromd` restart, running Workers are resumed by their stored IDs.

## Data model

Borrowed from the prototype's domain and narrowed to what milestone 1 needs:

| Entity | Meaning | Notes |
|---|---|---|
| `source` | GitHub, for one repository | Holds the read cursor, so a restart does not replay events |
| `trigger` | One immutable event (comment, review, PR state change) | Idempotent on the source event id; the actor is metadata |
| `thread` | An issue or a PR: Triggers in time order | Holds its subscriptions, its decision history and its status card's comment id |
| `decision` | The Router's judgement on a batch of Triggers: `accept`, `ignore` or `stop`, with a reason | Only an accept creates a Ticket |
| `ticket` | One unit of accepted work | `open → paused → open → ended`; carries its budget and what it has used |
| `assignment` | A Ticket bound to one Worker session | Harness, model, native session ID, worktree, branch and machine; `pending → running → ended`; a Ticket may have several |
| `subscription` | Ticket ↔ thread (many-to-many) | Fan-out without a new Decision; an accept subscribes its own thread, and the Worker's PR thread is subscribed automatically |
| `outbox` | Writes owed to GitHub: comments, card edits, reactions, labels | Batched per thread (10-minute window, at most one new ordinary comment per 30 minutes; blocking questions, control-command replies, and Worker turn results skip the wait); each sent once, retried with backoff |

## Milestone 1

Scope: [`experience.md`, "Milestone 1 scope"](experience.md#milestone-1-scope). One machine, the
private sandbox repository `onsager-ai/ostrom-sandbox`, and the GitHub experience complete.

Planned PRs, in order. Each is reviewed and merged on green CI before the next one starts, unless
noted.

1. **Session runner.** `src/session/`: one small interface over the Claude Agent SDK and the Codex
   SDK (start, send a turn, resume by ID, cancel, and per-turn usage), plus worktree creation. The
   SDK versions are pinned and covered by agreement tests.
2. **Workers on the runner.** Dispatch, follow-ups as resumed turns, outcomes from turn results and
   PR state, and resume after an `ostromd` restart. A migration adds the session fields and
   `machine` to `assignment`.
3. **Router on the runner.** One-shot calls on a cheap tier with the existing strict JSON contract;
   T3 Code, its vendor copy, and its Router state are removed.
4. **Status card and outbox.** One card per issue, edited in place; reactions as acknowledgements;
   batching; one reply per review. Snapshot tests of everything posted, and `ostrom preview`.
5. **Commands.** One command table in code for redirect, `@ostrom pause`/`resume`/`stop`, and
   closing the issue or PR, with permissions and reactions.
6. **Budgets and the stuck ladder.** Time, idle time, turns and tokens, with pause at a limit and
   `ostrom extend`. The Watchdog feeds the ladder (detect, recover, then the public stuck reply from
   the fixed template).
7. **The `ostrom` CLI.** `status`, `tickets`, `show`, `pause`/`resume`/`stop`, `extend` and
   `preview` over `ostromd`'s local API, all with `--json`. `ostromd` keeps only `run`; a systemd
   user unit runs it, with logs in journald.
8. **End to end on the sandbox.** Run the pass criterion below and record the evidence.

**Pass criterion:** on `ostrom-sandbox`, an issue becomes a merged PR, review follow-up included,
with no human relaying anything between GitHub, the Router and the Worker. Along the way the status
card stays a single comment; a `@ostrom pause` and `resume` keep the same session; an `ostromd`
restart mid-ticket resumes the Worker's session by its ID; and a scripted stall ends in the stuck
reply. The evidence is the store's records, joined to the native session IDs (read through Semon)
and the GitHub URLs.

Stack: TypeScript on Node, chosen by the user on 2026-11-09. No orchestration framework: the
operator ruled on 2026-11-09 that Mastra is not needed, and ACP is deprioritised. CI runs the tests;
nothing is built or tested locally on the operator's laptop. Milestone-1 budget defaults are
`OSTROM_BUDGET_TIME_MIN=480` (8 hours of Worker turn time), `OSTROM_BUDGET_IDLE_MIN=30`,
`OSTROM_BUDGET_TURNS=80`, `OSTROM_BUDGET_TOKENS=1000000` (fresh input plus output; cached input is
recorded but not limited), and `OSTROM_BUDGET_ESCALATIONS=0`. A new ticket stores these values, so
later environment changes do not alter existing work; `ostrom
extend` raises an individual ticket's limits. The Router chooses a model per ticket and an effort per turn within the operator’s allowed selections;
without selections the configured Worker model remains in use. See [model-selection.md](model-selection.md).

## Milestone 2

Done, 2026-11-16. [The merging design](merging.md) is implemented with unattended, human and
approval policies, durable merge inhibition and reconciliation. The first sandbox run in Git history
covered pause across restart, stop to draft and a human merge reconciled as external, but host
overheating stopped it before an unattended merge. The follow-up sandbox run in Git history completed the
rest as the GitHub App: an App-authored PR merged by the App after an operator approval, and a
second merged unattended after a same-session review follow-up, each ending with a Done reply.
Resume-to-merge after a pause, runtime protection gates and lost merge responses have unit tests
but no live run yet.

## Milestone 3

Done, 2026-11-16. [The operator dashboard](dashboard.md) is a read-only local page on the CLI's
daemon API: attention items, ticket progress, merge waits, failures, budgets and Watchdog health.
The follow-up sandbox run in Git history passed every live acceptance step. It also found three defects,
fixed before it finished: a Codex reconnect notice ended a ticket and its reason was lost, a turn
budget cancelled the last allowed turn, and several page gaps. Worker placement is deferred.

## First real-repository pilot

Passed 2026-11-17. Six issues on duhem and tolmap became PRs that the App authored
and merged, under the approvals policy and tolmap's required check. The run found the defects to fix
before wider use: #725 and #729 to #733.

## Model selection

Accepted 2026-11-17. [The design](model-selection.md) lets Ostrom choose each ticket's model and
each turn's effort within limits the operator sets, learn from past outcomes, and escalate within
one harness when a ticket struggles. The operator chose the lowest cost that still merges as the
default objective, and allowed models selected from those the harnesses report. Rule 3 now lets
the Router make model and effort judgements. Discovery, stored selections, Router choices, durable
overrides and reasons on the status card/dashboard are implemented. Outcome history and escalation
remain planned. Models requiring approval fall back to a model without approval until explicitly
overridden; with no such model, dispatch waits.

## Non-goals (for now)

- Signed policy, gates, actor manifests, check catalogues, or verdict records.
- A session store, a transcript viewer or a log viewer. Semon reads sessions.
- Creating T3 Code threads, or "promote to foreground". Deferred by the operator on 2026-11-09:
  Workers are native sessions the operator can already open after `ostrom pause`.
- More than one repository or machine, chat sources, CI-as-source, or webhooks for the
  autonomous ticket runtime. The platform's optional [PR webhook](running.md#optional-github-pr-webhook)
  observes linked PRs through a separate loopback listener.
- A publicly reachable listener or a hosted service.

## Open questions

1. **Logins: answered 2026-11-09 (PR 1), by elimination.** Tiny SDK calls succeeded with every
   API-key and gateway credential removed. For Claude, `ANTHROPIC_API_KEY` was unset and the
   gateway's `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_BASE_URL` were dropped, and the result reported
   `apiKeySource: none`; the only credential left was the Claude Code login. For Codex, the
   provider was `openai`, `OPENAI_API_KEY` was unset, and `~/.codex/auth.json` holds no API key; the
   only credential left was the ChatGPT login. So both SDKs can run on the operator's own logins.
   The choice is configuration: `OSTROM_CLAUDE_AUTH=login` and `OSTROM_CODEX_PROVIDER=openai`. By
   default the operator's environment passes through unchanged, which on this machine means the
   gateway and the Magpie provider.
2. **Model checks: answered 2026-11-17 (model-selection PR 1).** Claude's SDK init message reports
   the model. Codex's SDK does not, so the existing bounded rollout reader reads the latest
   `turn_context` model and effort from the native session ID's date-partitioned JSONL. Semon's query
   summary formats model names and does not expose per-turn effort, so it is unsuitable for this
   exact check. Each Worker turn stores requested and observed values. Codex retains its existing
   check: an unverified or mismatched model ends the assignment with its reason and records the
   turn as failed. Claude's observed model is recorded without equality enforcement because aliases
   and gateway IDs may resolve differently; its observed effort stays null because the SDK does
   not report it.
3. **Bot identity: answered 2026-11-11 by the operator.** Option B: a GitHub App, identified
   by App ID, never its changeable name or slug. The daemon, CLI GitHub reads and Worker GitHub
   commands use installation tokens when configured; see [running.md](running.md#github-app-identity).
   Hidden reply markers remain for deduplication. With neither App variable set, ambient `gh`
   authentication remains available.
4. **Who merges: answered 2026-11-10.** The operator: "i don't think enforcing human merging is a
   good idea". Ostrom does not require a human merge. Then: "let's keep merging unattended by
   default, and with options of policy-based merging strategy". So Ostrom merges on its own by
   default, and a repository can choose a different merge strategy by policy. The milestone-1 run
   used human merges, as recorded in the milestone-1 sandbox run in Git history, which the pass criterion allows. The default's
   conditions and policy options are proposed in [`merging.md`](merging.md), for milestone 2;
   Journey 1 now points to that design. Rule 1 holds gates back until the loop runs and a real
   failure calls for them; the loop now runs, and this policy is the operator's call.
5. **Mid-turn crashes.** A restart records an interrupted native turn and resumes the session with
   a note that the daemon stopped it, work may already be partly pushed, and the Worker must check
   the current PR head and CI before acting. Recovery carries the interrupted delivery prompt,
   followed in queue order by feedback already queued for the assignment when recovery starts.
   Those deliveries are acknowledged and finished with the single recovery turn. Pause and stop
   controls keep separate turns. With no delivery prompt or queued feedback, only the recovery
   note is sent.
6. **Semon readiness.** Today Semon exposes `list_sessions`, `get_session`, `read_transcript` and
   `stalls`. The Watchdog uses `stalls` through `semon query` (CLI, not MCP), matched to Workers by
   branch; see `docs/watchdog.md`. If the operator needs a ticket view in Semon, it is added there.
