# Ostrom client and server implementation plan

Design baseline at `d99b7a6f`. The execution data changes below precede
the client rollout. Neither plan changes live access or deployment.

## Execution data ownership

An agent performs work in a session. The harness assigns an execution ID
to each attempt. The attempt can finish while the task is still open. Neither
a count of attempts nor a completed execution proves that work was delivered.

| Question | Source |
| --- | --- |
| Who owns the work and what was decided? | Ostrom roster, goals, decisions and checkpoints |
| Is the session busy or waiting right now? | The client's current harness observation, with freshness |
| What needs recovery after a restart? | Ostrom's open execution references, waits, cursors, leases and receipts |
| Which executions happened, what model ran and what did they cost? | Semon history and attributed usage |

Semon records [T3 runs](https://github.com/onsager-ai/semon/blob/main/docs/reference/asi-schema.md#L416-L439)
by source machine and run ID. [Provider turns](https://github.com/onsager-ai/semon/blob/main/docs/reference/asi-schema.md#L101-L133)
may lack a T3 run link. Never equate a thread with a provider session or
join a run across machines by its ID alone. A source-local observation is
useful for control even when historical attribution is missing.

### Migration phases

1. **Separate current state from history.** Keep the active execution and wait
   fields in the v1 API. Stop counting stored runs as work items or events.
   Importing a settled result alone must leave the current revision unchanged
   in SQLite and PostgreSQL. Settling an open execution must change it.
2. **Reduce duplicate collection.** Keep the current execution, closure of
   previously open work, and the evidence needed to detect consecutive
   failures after downtime. Preserve entries within enabled budget windows,
   since unlinked attempts affect coverage. Avoid copying unrelated completed
   history from each T3 detail page. Never delete existing rows during this change.
3. **Separate cost lookup from execution history.** Resolve outstanding
   native identities and fetch each linked Semon session once. Keep spend
   coverage and budget alerts correct when Semon is unavailable. A stale or
   incomplete response cannot establish zero spend or idle status.
4. **Move history consumers before retiring storage.** Inventory consumers of
   `/v1/runs`, failure alerts, budget windows and operator session links.
   Verify an authorized Semon read covers each historical query by source,
   lane and time, including missing joins. Compare with retained records
   before switching callers. Keep the compatibility API and existing rows
   until recovery, alerting and attribution work without them. No new event
   history table, destructive migration or dependence on Semon for live reads.

### What still needs local records

| Consumer | Required evidence and retirement condition |
| --- | --- |
| Current state, lane detail, health and goal drift | Open executions and wait reasons. Retain the latest observation locally for recovery. |
| Lane silence | Use source timestamps for settled work. Import time and cost attribution are not activity. |
| Consecutive failure stop | Retain the most recent reset and failures after it. A restart during a failure streak must preserve the alert. |
| Spend and budget alerts | Preserve exact session links, earliest in-scope start and missing-link counts until Semon supplies scope and coverage for each budget period. |
| Run list and operator linking | Keep local lookup by ID for existing callers. Use [Semon for history](platform.md#live-execution-and-history). |

A direct swap of the historical endpoint is unsafe today. Semon's T3 fact
has an origin, thread and run ID but no Ostrom lane ID. The current roster
alone would assign older work to the wrong owner after a move. Before
retiring local rows, verify historical ownership intervals, paused lanes,
cross-machine ID collisions, and incomplete sources on the authorized feed.

## First client deliverable

Two managed sessions on the same machine can run `ostrom whoami` and
`ostrom checkpoint add`. Each sees its own enrolled identity, even if its
shell changes `T3CODE_THREAD_ID`. Replacing a session immediately invalidates
the old one. Run this test first with embedded SQLite and then against a
remote server backed by disposable PostgreSQL.

## One distribution, three entry points

| Proposed command | Starts | Owns |
| --- | --- | --- |
| `ostrom start` | Client and server in one process | Local agent socket, embedded application service and SQLite |
| `ostrom server start` | Server only | Private HTTPS, PostgreSQL, authorization, audit and job claims |
| `ostrom client start` | Client only | Local agent socket, harness sessions and outbound connection to the paired server |

The CLI and MCP use the same local client. The client calls the application
service in process or over HTTPS. Both paths use the same authorization
function. Standalone needs no network listener. Distributed clients keep no
writable replica. A disconnected client reports unavailable and never silently
switches to local SQLite or queues an uncertain write.

Keep the existing privileged operator socket separate. Agent processes must
have no access to that socket, the database files, the client's signing keys
or legacy manager tokens. Run the daemon and its configuration under a
separate service identity. Keep existing administrative commands available to
the operator only. Starting an entry point must not resume held jobs.

## Identity and storage

Today `t3AgentId()` includes host, environment and thread. Changing that key
in place would break existing run, roster and history references. Keep it as
the existing observation key. Use the lane and its current owner for the
first manager authorization check. A lane is an assignment, not a permanent
identity for a person or agent.

Start with the existing roster, agent, run and audit records. Keep live OS
process references in daemon memory. A run describes one execution. A
long-lived session may contain many runs. A restart requires a fresh trusted
binding before writes resume.

When the first session replacement needs continuity across different native
IDs, add one additive binding table to both stores. Proposed minimum columns
are `session_id`, `logical_agent_id`, `observed_agent_id`, `bound_at` and
`revoked_at`. The observed agent supplies host, connector and external
reference. A new binding receives a fresh session ID. Allow one current
binding per observed session and one current manager session per logical
agent initially. Do not infer identities from names or rewrite old runs.
Revoke the old binding and register its replacement atomically with any
owner change. Preserve lane history. Keep the agent identifier stable through
replacement only when the operator explicitly selects the same agent.

## Implementation order

### 1. Establish where caller identity comes from

Use two synthetic sessions. On Linux, start with one protected Unix socket per
isolated session. Only the intended sandbox can reach that endpoint. Test that
the other sandbox cannot open the socket or read daemon state. Keep inherited
process IDs for diagnostics. [Linux peer credentials](https://man7.org/linux/man-pages/man7/unix.7.html)
identify the connecting process, which may be a tool subprocess.

For T3, first verify whether the harness can supply an authenticated
per-thread tool channel that the shell cannot select or forge. Test two
threads sharing a provider process, a resumed thread, a child shell and a
delegated worker. A worker must never inherit the manager's authority.
[Upstream discussion](https://github.com/pingdotgg/t3code/discussions/6715)
describes the shared Codex process. If T3 cannot supply this channel, keep
shared T3 sessions observation-only on the new path. Ship the first trusted
write through an isolated native session instead. A launcher wrapper alone
does not solve this.

### 2. Complete the local loop

Extend `src/platform/ostrom-cli.ts` and `cli-transport.ts` with the combined
entry point and agent socket. Extract the current checkpoint operation from
`api.ts` into a small service accepting a verified caller and checkpoint
content. Implement `whoami` and checkpoint write/readback against
`PlatformStore`. Reject caller-supplied host, role, lane ownership and thread
overrides. Recheck active ownership in the write transaction. Preserve
existing validation, operator-only routes and audit records.

Acceptance requires correct attribution, denial after pause or reassignment,
no duplicate process on restart, and no fallback to legacy credentials after
a denial. Test that direct access to legacy transports is unavailable from
the pilot sandbox before treating it as isolated.

### 3. Add the remote path and prove PostgreSQL parity

Reuse the pairing and proof-of-possession code in `connector-daemon.ts`,
`connector-edge.ts` and `connector-protocol.ts`. Add an explicit narrow
permission for agent requests. Pairing for session control alone must never
grant write access. Bind the request to the paired client, session, method,
path and body with freshness and replay checks. Keep private keys in the
daemon. The server derives host from the verified client and resolves the
session against its current roster. A compromised client must not be able to
assert an agent on another host.

Add PostgreSQL coverage for the required pairing, revocation and session
records. Wire `postgres/checkpoints.ts` into the same operation as SQLite.
Do not expose a generic database proxy. Run the same success and denial
fixtures in both modes, including revoked client, mismatched tenant, duplicate
request, wrong host, expired session and ownership change during a write.
After a lost response, return an uncertain outcome unless a durable operation
receipt identifies the result. Do not automatically retry a checkpoint.

### 4. Expand harness and application coverage

Reuse `t3-orchestrator-adapter.ts` and the owner-verified M4 path for explicit
T3 control. Preserve the ban on autonomous foreground thread creation.
Use `src/session/runner.ts` for native Claude and Codex. Expose only verified
operations per harness, starting with discovery, attach, status and detach.
Add native launch and resume after isolation tests. Defer other harnesses
until they demonstrate equivalent session attribution.

Port remaining operations in order of use. Start with roster and current
state, then inbox and acknowledgments, runs and waits, goals and decisions,
and finally job claims and outbox delivery. Inventory every enabled route,
its authority and side effects against the deployed collector branch as well
as main. Compare behavior using GitHub-hosted CI and synthetic fixtures. A
missing required operation blocks cutover. Keep one authoritative writer.

### 5. Pilot and cut over

Use one nonprivileged lane and synthetic data first. Verify identity and
read parity before enabling an isolated write. Retire the shared credential
for that pilot only after confirming the new path and ruling out bypasses.
Keep an operator recovery path independent of agent access.

Follow [the Fly migration plan](fly-postgres-migration.md) for the private
reader, equal-revision comparison over 24 hours and at least 50 probes,
encrypted backup, OAuth restoration and rollback rehearsal. Drain and fence
the old writer before enabling PostgreSQL writes. Test one new job and its
receipt without replaying historical requests.

Before write cutover, route reads back to SQLite if parity fails. After
cutover, fence writes and recover the latest acknowledged PostgreSQL state
with a compatible release. Never resume from an outdated SQLite snapshot.
Fly access is needed for this phase only.
