# Ostrom client and server implementation plan

**Owner direction, 24 December 2026.** Minimize impersonation risk while
allowing threads to share a Unix account. Limit what a stolen credential
can do. Treat proving which thread used it as a separate question. This
proposal changes no existing access, credentials, storage or deployment.

The first useful result is a manager asking “Who am I, what lane do I own,
and can I write?” from two different threads using the same provider.
Replacing one thread must leave the other working. A successful test with
two separate Linux users cannot answer that question.

## 1. Limit the impact of a mistaken or stolen identity

For the disposable local pilot, issue one fresh, revocable key per
enrollment. Keep the client key and server verification state in memory
only in the combined process. Start with no enrollments on every restart.
Never reload pilot keys from configuration or fall back to a legacy token.
Revocation removes the verifier. Re-enrollment always issues a new key.
Keep checkpoint data, receipts and audit history durable across restarts.

Bind the credential server-side to the tenant, lane and specific enrolled
owner (host, environment and thread).
Reject stale bindings on every request, including after reassignment.
Revoke the old key on replacement even if the same owner later returns.
Changing a shell variable or request field must never select another owner.

Prefer a trusted client holding the keys outside agent-readable storage.
It must select the binding from the authorized session, never from a shell
argument. If it cannot separate sessions, assume a same-account process may
use any reachable key. A bearer proves possession. In that case report
“enrolled key” in `whoami` and audit records, with the claimed thread kept
separate from the verified credential ID. Never log the key itself.

### Proposed first allowlist

| Agent request | Server behavior |
| --- | --- |
| Identity and routine reads | Return the credential's scope and permitted lane check-in, wait and checkpoint views. Preserve existing approved coordination reads. |
| Routine progress | Allow an append-only status checkpoint for the bound lane. Treat it as self-reported. It cannot approve, release, wake or trigger another action. Verify downstream consumers before enabling it. |
| Every other operation | Deny by default for routine keys. The first pilot grants no authority over decisions, enrollment, credentials, ownership, sends, acknowledgments, jobs, retries, deployment or release. |

Enforce the allowlist on the server for every transport, including direct
HTTP. Hiding a CLI or MCP tool only reduces accidental use. Check for other
reachable credentials, operator sockets and database access before claiming
that this bounds the host's authority. If a shared process can reach a
privileged path, keep that process read-only until the path is separated.

The [current dispatcher](../src/platform/api.ts) can resolve an owner-host
credential using caller headers, or resolve a lane credential to the lane's
current owner. Neither behavior pins a specific enrollment. The existing
[`lane-write` scope](../src/platform/http-routes.ts) also covers messaging
and decisions. Do not reuse that whole permission for a status-only key.

**First test with synthetic keys.** Exercise the same request with key A
and conflicting thread B metadata, then with B's actual fixture key.
The first cannot act for B. The second can exercise at most B's routine
permissions and carries B's key ID in its audit record. Verify prohibited
actions fail under both keys, including direct API calls. Revoke B and
verify A still works. This test measures the damage a copied key can do.
It cannot prove which process used B's key.

### Role permissions and delegation after the routine pilot

Keep role defaults in code. Managers operate in their lanes, workers on
assigned work, coordinators on routine decisions, fleet operators on
infrastructure and the chief of staff on organization-wide coordination.
The owner retains administration. These responsibilities alone never
confer an unspecified operation. Before enabling role permissions, enumerate
each role's allowed actions and resource scopes in code. Deny unlisted
pairs. Keep the pilot's `allowed_actions` string list and show each
resource scope and authorizing role or grant in `effective_permissions`.
Resolve the current role, tenant and target from server records. A caller
cannot select a role or a scope.

For each action on a specific resource, apply the same rule in combined
mode, HTTP and MCP. Require an active enrollment and a key scoped for
that action and resource. Within that ceiling, allow the action if the
current role permits it **or** an active grant covers it. Existing route
restrictions, owner reservations and holds always win. Check again in the
write transaction. A promotion or grant cannot widen a routine key.

**Shared account limit.** Keep delegated approvals on the independent
operator path by default. Use an eligible key only when a trusted client
prevents other processes from reading or invoking it, or the owner explicitly
accepts the exposure for that action and resource. In the latter case allow
at most one eligible enrollment on that shared account and show that any
process with its key could exercise the grant. The limit reduces the number
of exposed identities. It cannot establish who used a copied key.

**Example.** The owner authorizes the chief of staff to approve deployments
for one service for seven days. Preview the named enrollment, exact service,
action, UTC expiry, remaining duration and all blockers before confirming.
If no eligible key exists, stop with `no_eligible_key_enrolled`. Only the
operator can enroll an eligible key under the shared account limit above.
After the pilot, the operator specifies the action and resource at enrollment.
Changing that ceiling requires replacement before creating a grant.
Recheck the preview at creation. Reject targets held at creation and
execution-triggering targets. A later hold suspends use of an existing
grant. Never pass the owner's key to the recipient. Deny approvals
for other services, execution, retries and further delegation. If approval
automatically starts a deployment, exclude that path from this grant.
Classify decision kinds by their downstream effects before enabling them.
The server denies delegated approval for unknown kinds and kinds that
trigger execution. Job claimers must reject a grant-backed approval as
authority to start a job, including when processing it later.

The first version uses the owner's independent operator path to issue
and revoke grants. Reject self-grants, nondelegable actions, ambiguous
targets and missing or past expiry. Show who granted what to whom, when
it ends, and whether the action is currently available. On revocation,
explain any access that remains through a role or another grant. Expiry
uses server time and takes effect at the stated instant, even on open
connections. Record the actor, key ID, action, resource, outcome and
authorizing role or grant ID in the audit trail. Never log bearer values.

**Recipient view.** For each visible grant, `whoami` reports its ID,
`usable_by_current_key` and `blocked_reasons`. A grant is active only
while unrevoked and `server_time < expires_at`. Explain a denied action
using the same reason in text, JSON and MCP. Disclose only records the
caller may view. Check tenant scope before reporting any target details.

| Denial reason | Guidance |
| --- | --- |
| `key_scope_insufficient` | Identify the current credential ID and grant ID. Ask the operator to check eligibility. A routine key cannot use the grant. |
| `blocked_by_hold` | Identify the visible hold. Wait for release. A second grant cannot override it. |
| `action_not_delegated` or `target_out_of_scope` | Show the caller's permitted actions and resources. Correct the request. |
| `tenant_mismatch` | Show only the caller's tenant. Reveal nothing about the target or its existence. |
| `grant_expired` or `grant_revoked` | Show expiry and server time in UTC or the recorded revocation cause. Report remaining access separately. |

**Lost replies.** Use the write outcomes in section 2 for grant creation,
revocation and delegated approval. Keep the operation key before sending.
Scope receipts to tenant, authenticated actor, operation and idempotency key. Commit
the receipt with the change and audit. An authorized replay of an identical
request returns the original result without a second mutation. Reject changed
content. On an uncertain result, look up the receipt first. The proposed
`operation_receipt` lookup takes `operation` (`grant_create`, `grant_revoke`
or `delegated_approval`) and `idempotency_key`. Derive the actor and tenant
from the authenticated session. Grant administration and its receipts
stay on the operator interface. The original
actor with current receipt-read access can confirm a prior approval after
grant expiry. Without that access, refer the key to the operator. A new
write still needs current authority, including when a prior attempt never
committed. Never retry automatically.

Revoking an inactive grant returns `already_revoked` with the recorded
invalidation cause or `already_expired` with the expiry time.
Recompute access even on replay. List any other grant or role still
permitting the **same action on the same resource** and how the owner
can revoke each remaining grant. Show unrelated routine rights separately.

**Proposed storage.** The current roster describes responsibility. It
cannot establish who temporarily authorized a specific action or when
that authority ended. Check existing durable records before adding one
`permission_grants` table with `id`, `grantor_id`, `grantee_id`,
`permission`, `scope`, `created_at`, `expires_at` and `revoked_at`.
Use a stable operator identity for the grantor, the recipient's immutable
enrollment for the grantee and a tenant-qualified resource ID for scope.
Verify that the database enforces the same tenant for both principals
and the resource. Keep the owner approval reference, revoking actor and
reason (owner revocation, role change, reassignment or replacement)
in the audit record linked by grant ID. Use that record for grant history
and denial explanations. Derive expiry from server
time. Add fields only for information the existing records cannot enforce
or reconstruct. A lane-created decision alone cannot confer a grant.
Grant creation and revocation must commit with their audit records.
Invalidate grants on role loss, reassignment or enrollment replacement
in the same transaction. A successor or a later return to the role must
not inherit them. Keep expired and revoked records for attribution.

**Acceptance cases.** Exercise the same synthetic approval before, during
and after a grant. Check the exact expiry boundary, a concurrent revocation,
a held target, another tenant, role loss and replacement. Verify the
recorded authority and that no job starts, including after delayed claim
processing. Repeat with a routine key and a copied eligible key. A copy
can use the same active grants. Revoke one of two overlapping grants and
check the displayed remaining access against the next action's audit.
Drop replies to grant creation and approval, then reconcile after expiry.
Verify one grant, one approval and no duplicate audit or side effect.
Repeat with an uncommitted approval and expect `grant_expired` on retry
when that grant was the only authority.

### What the code establishes about thread identity

| Evidence inspected | Conclusion |
| --- | --- |
| [Ostrom caller headers](../src/platform/api.ts) and [operator MCP](../src/platform/mcp.ts) at `4d3a0d8f` | `platformCallerHeaders` reads the environment, and the MCP handler captures those headers at creation. They describe a caller. A shell can change them. Existing transport permissions still apply. |
| [T3 v0.1.17 gateway](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/mcp/McpGateway.ts#L221-L253) | T3 selects a route by thread, checks the provider session against the current credential, and tracks revocation. The gateway has useful internal context. |
| [T3 upstream HTTP request](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/mcp/McpGatewayHttp.ts#L148-L204) and [header selection](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/mcp/McpGatewayHttp.ts#L30-L40) | The gateway checks upstream session ownership and forwards the body with configured headers, selected protocol headers and an upstream bearer. This path does not give an external Ostrom server a verified thread assertion. |
| [T3 sender metadata](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/mcp/McpInvocationContext.ts#L76-L81) | The sender header names a thread for a linked peer. Accepting that string from an ordinary MCP caller would allow impersonation. |

This is a source review of one version and route. No live threads, tokens or
tool traffic were used. It leaves open whether another supported integration
can supply the missing evidence.

### Optional T3 identity experiment

**Case 0. Establish isolation before sending traffic.** Review the service
and shell account boundaries, file permissions and listener access rules
using configuration and metadata only. Do not read secret values. Require
evidence that the agent cannot read or change the gateway's protected state,
obtain its credentials, invoke its signer directly or bypass it to reach
the private Ostrom listener. Shared account ownership alone does not
demonstrate isolation. If any boundary fails or is unknown, stop here.

**Candidate to evaluate.** Use a harness-owned tool invocation with a
synthetic roster and no write capability. Check whether T3 can supply
a signed assertion derived from its verified invocation context. Bind the
environment, thread, live provider session and request digest to this
invocation and the intended Ostrom service. The signing authority must be
outside the agent's control. Reject stale, replayed or mismatched assertions.
Do not turn T3's provider credential into an agent API key.

The trusted side must supply the environment, thread and current session
binding on each invocation. Resolve the host from the authenticated client
and the lane and role from the current roster. Treat the PID, caller headers,
socket path and Semon history as diagnostics only. A provider session can
change while the thread survives. A replacement thread requires explicit
enrollment and revocation of the old binding.

| Synthetic case | Required observation |
| --- | --- |
| Two threads share a provider process | Each sees its own agent, lane, host and thread. Swapping environment variables or supplying the other identity as an argument never changes the result. |
| Resume a thread under a new provider session | The old channel fails. The new one needs fresh authentication and resolves the same thread only if the roster still agrees. |
| Replace thread A while thread B stays active | A's old channel stops working. B remains connected with its original identity. A verified read-only session reports the experiment restriction separately from missing proof. |
| Delegate work or start a child shell | Neither can act as the manager via inherited handles, credentials, direct HTTP, the operator socket or database files. A worker must be separately identified or denied. |
| Remove the trusted channel or present conflicting evidence | Report unverified identity. Do not guess from the latest run, choose a default lane or fall back to SSH, a token or local storage. |

Claim verified T3 identity only after case 0 and every case above pass
on the tested T3 version. The inspected gateway route does not currently
demonstrate the candidate mechanism. If T3 lacks the interface, record
the gap and stop this experiment. The limited credential workflow below
can still be evaluated without asserting proof of the calling thread. Keep
owner-initiated foreground control on the existing verified M4 path. Never
launch or manipulate foreground T3 sessions from a background loop.

## 2. Prove one local manager workflow on disposable SQLite

**Implementation so far.** The [in-process pilot](../src/platform/credential-pilot.ts)
uses a disposable SQLite workspace with the platform roster. Only the test
operator creates and removes workspaces. A replacement process reopens the
same workspace by its generated ID, never by a caller-supplied database
path. The ID is a locator and grants no security isolation. The test operator supplies synthetic
observations, previews an enrollment and hands each simulated client only
its bound call function. Possession of a copy gives the same limited access.
The CLI and MCP adapters exercise that interface without registering tools
or starting a listener. The [integration cases](../src/platform/credential-pilot.test.ts)
use the regular hosted test suite. An implemented case still needs a passing run.

The pilot stores a single row per successful operation as the status,
receipt and pilot audit. Production must commit the success audit with
the receipt. Keeping pilot rows outside `lane_checkpoints` prevents
self-reports from changing the inactivity calculation. The `resetAuthority()`
case clears the in-memory keys and reopens the receipt connection.

The [process fixture](../src/platform/credential-pilot-process.fixture.ts)
runs a separate synthetic authority. It revokes one enrollment and kills
itself with `SIGKILL` after the other enrollment commits, before replying.
An exclusive SQLite transaction on a separate lock file blocks a second
authority without holding the roster writer lock. The replacement starts
empty. Two requests submitted before either reply must recover one receipt
with the first credential's authorship. A second SQLite connection must
report `SQLITE_BUSY` when submitting synchronously inside the roster's
pause and move transactions. After commit, explicit resubmission must
respect the new permissions. The successor still sees just one receipt.

The crash fixture exchanges test commands and nonsecret IDs only. A
[separate client fixture](../src/platform/credential-pilot-client.fixture.ts)
passes a disposable bearer through private test IPC. A child without a
key is denied. An explicit copy allows the same limited calls. Both processes
must lose access after revocation, and the unreleased key for a second
lane must stop working when the authority reopens. The test does not
export any credential into arguments, logs, files or environment variables.

The synthetic processes share a Unix account. A process with direct access
to SQLite can bypass this handler. The pilot cannot claim protection from
that process, automatic descriptor isolation or verified T3 identity.
A remote authority needs separate custody of the database and operator
state. No live listener or remote transport is enabled by this test.

The following behaviors are the target. These are not installed commands. The operator
uses a separate privileged interface. The agent sees a narrow surface.
Use readable text by default and structured output with `--json`. Keep
`ostrom version` available even when session configuration is missing or invalid.

1. **Enroll.** The operator selects an observed session and an existing
   manager. Show the resolved host, harness, thread, lane, current owner and
   any binding that would be displaced. Reject an ambiguous match, a worker,
   a privileged lane and a mismatch with the roster. Do not require hand
   editing identifiers, groups, directory modes or a sessions file. Provide
   operator-only `session enroll`, `session list` and `session revoke`.
   In operator startup, enrollment, list and revocation output, correlate
   each binding ID with its nonsecret `credential_id`, `key_scope`, lane,
   agent, native reference and endpoint. An empty startup lists no keys.
   Before replacement or revocation, preview the affected binding and
   list any grants that will end without transferring. Replacement requires `--replace BINDING_ID`. Reject a stale ID if the binding changed
   after preview. Name invalid fields and expected values without secrets.
2. **Verify.** `ostrom whoami` shows the credential ID, binding ID, lane,
   key scope, source and freshness. Report `can_write` with its reason and
   enumerate effective `allowed_actions` by resource. The pilot's only
   possible write is `checkpoint.status.add`. Set `identity_assurance` to
   `enrolled_key_only` for a valid pilot key. Reserve `verified_t3_thread`
   for the separately proven invocation path.
   Report the in-process enrollment source and the observed agent's
   `freshness.last_seen_at`. A pause makes an enrolled owner read-only.
   Return `enrollment_inactive` and `can_write: false` for invalidated
   handles. Include their original binding and credential IDs without
   revealing a successor or the current roster. A valid limited key can
   authorize a status update without proving which thread presented it.
3. **Read.** Show current lane state and waits. Scope read-only `lane checkin`,
   `checkpoint list --limit N` and `checkpoint show ID` to the verified lane.
   Permit the current owner to follow a predecessor's lane handoff without
   impersonating that predecessor. Keep the original author visible. In
   this synthetic experiment, deny other lanes' reads even by known ID.
   Missing and foreign checkpoint IDs both return `checkpoint_unavailable`
   with exit 3. While paused, the bound owner can still check in, list
   and show its own receipts. All status writes remain blocked.
   Reject a conflicting `--lane` or MCP lane argument explicitly. Show the
   caller's own authorized lane without revealing the requested lane's data.
   Preserve existing cross-lane coordination in production. A change to
   those read permissions needs a Coordinator or owner decision before pilot.
4. **Write.** `checkpoint add --kind status` accepts content and an optional
   `--idempotency-key`. The CLI generates a key before sending if omitted.
   The MCP caller supplies `idempotency_key` to `checkpoint_add` so it
   retains the key even if the entire tool response is lost. Reject
   identity overrides. Revalidate the binding and active owner in
   the write transaction. Preserve checkpoint validation and audit. Return
   the committed `checkpoint_id` and resolved lane. List and show return
   the same identifier under `checkpoint_id`.
5. **Reconcile.** A missing response after sending can mean the write
   committed. Return the operation key and the appropriate readback action,
   either the CLI command or MCP action below. An empty result may mean a write is in flight. An authorized
   caller may manually resubmit the exact payload with the **same** key.
   Never automatically resend or generate a new key for recovery. If revoked,
   hand the operation key to the successor or operator, never the API key.

Existing checkpoint IDs are generated during insertion. A caller that loses
the response cannot know the ID, and two legitimate summaries can match.
The existing [checkpoint schema](../src/platform/migrations.ts) permits
repeated references, so `ref_id` cannot establish uniqueness.
Serialize submissions by (lane ID, operation key). Recheck the current
owner's authority before returning a receipt. For identical content, return
the original checkpoint ID, `original_author` and `replayed: true`, including
after a restart or handoff. The original author is the recorded principal,
not a claim about who physically used the key. Reject conflicting content.
Check whether existing durable receipts support that scope, request content
and result before proposing schema changes. Commit the receipt,
checkpoint and success audit together. A failed transaction leaves none.

### Proposed outcomes for the limited checkpoint operation

Only write results carry `write_state`. CLI JSON and MCP share the same
structured `reconcile_action` for unconfirmed writes and conflicts.
On exits 5 and 6 default CLI text must print the
actual key and the complete readback command with that key substituted,
for example `ostrom checkpoint list --idempotency-key op_42 --limit 1`. MCP returns a structured
`reconcile_action` using the same key, for example
`{"tool":"checkpoint_list","args":{"idempotency_key":"op_42","limit":1}}`.
These are proposed extensions to [the existing tools](../src/platform/capabilities.ts).

| CLI exit | Write state | Error code | Caller guidance |
| --- | --- | --- | --- |
| 0 | `committed` | None | Return lane, checkpoint ID, original author and replay indicator |
| 2 | `not_written` | `validation_error` | Identify the field to fix |
| 3 | `not_written` | `access_denied` | Give the specific `denial_reason` and next action below |
| 4 | `not_written` | `unavailable_not_sent` | Connection or handshake failed before sending began |
| 4 | `not_written` | `storage_busy` | SQLite refused to begin the transaction. Retry manually with the same key. |
| 5 | `unknown` | `unconfirmed` | Look up the operation key before taking further action |
| 6 | `not_written` | `idempotency_conflict` | New content rejected. Look up the original by key |

Once request bytes may have entered the transport, a timeout or reset
without a definitive response means `unknown`. Report `unavailable_not_sent`
only when the caller knows no request bytes were sent.

For `scope_insufficient`, show permitted actions. For `lane_mismatch`,
show only the caller's lane. For `identity_override_denied`, remove the
override. For `lane_paused`, wait for release. None requires re-enrollment.
For `enrollment_inactive`, confirm the daemon is reachable, offer
`whoami` on the current channel and tell the agent to give the operator
its nonsecret session or last known binding reference and any outstanding
operation key. Only the operator runs `session enroll`.

### Replacement and recovery

Both `session revoke` and `session enroll --replace BINDING_ID` atomically
invalidate the old binding, credential and any attached grants.
Check the binding on every request, including requests on an open connection.
Reject new requests and close that session's connections before reporting
revocation complete. A write ordered before revocation may have committed
and must remain discoverable.
A write ordered after it must fail. Test both orders, including a pause and
a move. Keep an unrelated session connected during replacement.

For managed native sessions, the operator stops the old process tree before
reusing its isolation boundary. Verify denial while the old child is still
running, so process termination cannot mask a missing authorization check.
Restart the daemon after abrupt termination. Prove there is at most one
daemon, that stale endpoints cannot be mistaken for live ones, and that
writes stay disabled until fresh verification. A persistent lock file or an
old config file alone proves neither liveness nor authorization. Do not
delete another listener's socket to recover.

Keep existing observation IDs and historical actor references intact. Use
the existing roster and in-memory session bindings for the read experiment.
Introduce durable bindings only if the demonstrated replacement or recovery
case requires them. Preserve past lane ownership when moving a manager.

### Why the native experiment is separate

The draft Linux experiment used `ostrom start --db PATH --sessions FILE`,
two isolated native Codex managers, per-session groups and directories, and
`OSTROM_AGENT_DIR` to locate a socket. It is parked. The daemon and both
managers had to be provisioned separately. Membership in the socket group
allowed any member to act for that manager. [Child processes inherit group
membership](https://man7.org/linux/man-pages/man7/credentials.7.html).
Changing directory permissions alone cannot revoke open connections.

If native isolation becomes a separate requirement, first evaluate one
protected socket with [kernel peer credentials](https://man7.org/linux/man-pages/man7/unix.7.html)
and an operator-controlled account mapping. Two threads sharing a Unix
account remain indistinguishable. Exclude worker launches until a launcher
separates worker credentials, open handles and process access. Test a real
child and revocation of a running process, not just an unrelated account.
Defer additional harnesses until one end-to-end workflow passes.

### Evidence required before remote transport

Run the following cases with synthetic sessions on embedded SQLite. Record
the tested revision, harness version, expected and observed outcomes and
the CI run or private test record for each case. Keep credentials and
checkpoint contents out of logs. An unrun case remains open.

1. Change the thread environment to B while using A's key. Expect A's
   lane and permissions. An explicit conflicting lane or identity override
   returns exit 3 with `lane_mismatch` or `identity_override_denied`,
   respectively. A nonexistent socket fails before sending with exit 4.
   Separately record the copied-key test in section 1.
2. Race a checkpoint with a pause and a reassignment. Verify the committed
   rows and audit against the order of the transactions.
3. Hold a connection open across revocation. Attempt a request on it and
   from a running child immediately after acknowledgment. Neither may write.
4. Exercise the worker boundary. A worker is denied manager access or
   worker launches are disabled and the attempted launch is refused.
5. Attempt to access synthetic daemon state, database, operator socket,
   signing key and legacy tokens as each agent. Verify access is denied even
   when the target exists.
6. Revoke A and leave B active. Kill the daemon with `SIGKILL`. A fresh
   write while it is down reports `unavailable_not_sent`. Restart without
   manual cleanup. Verify a second instance cannot take over. Reject both
   old keys before and after re-enrollment, including on direct HTTP where
   enabled. After restart verify exit 3 with `enrollment_inactive` and
   operator handoff guidance for the agent, distinct from exit 4.
7. Exercise recovery without legacy credentials. Check text, JSON, CLI exit
   codes and MCP results for each outcome, including conflicting content.
   - **7a. Restart.** Drop the reply after commit, kill the daemon, restart,
     re-enroll and reconcile by key. Race two identical resubmissions.
   - **7b. Handoff.** Replace A without restarting the daemon. B stays
     connected. Reject A's old key. The successor reads the predecessor's
     checkpoint and repeats the request with the same operation key.
   - In both cases verify `replayed: true`, one checkpoint, one success
     audit and unchanged authorship.
8. With a status-only key, verify that messages, decisions, goals and
   other checkpoint kinds are denied across all exposed transports.
   Exercise the permitted status write on a quiet synthetic lane.
   Check the dashboard and current-state views, shipment list, lane
   check-in and nudge candidates. The existing [store](../src/platform/store.ts)
   uses the latest checkpoint time in `readLaneCheckin` and derives
   `readLaneNudgeCandidates` from it. A copied key could suppress a nudge.
   Keep pilot writes off live lanes until self-reports can be displayed
   without changing automated follow-up. Verify no shipment, decision,
   wake or job results from the status content.

Repeat the same cases remotely only after the local results pass. Record
the harness used. A native-only result leaves the T3 cases open.

## 3. Change transport while keeping the same database

**Boundary for the synthetic HTTPS step.** Use a disposable loopback
listener in hosted tests only. The agent account must have no alternate
path to the authority's database, administrative socket, server key,
machine shell or volume before any real deployment. Verify this through
the hosting operator using account and access metadata. A local client
configuration file is insufficient evidence either way. Keep real service
access disabled while custody remains unverified.

Send the bearer only in the Authorization header over validated TLS.
Reject query parameters. Never log headers, keys, payloads or raw errors.
Keep the signing credential and the enrolled bearer distinct. Reuse
the connector's request proof with a dedicated pilot route and key.
Start without enrollments. An old proof is unusable after restart since
it names a discarded enrollment. Keep nonce rejection for the lifetime
of a valid proof. Distinguish a pre-connection failure (exit 4) from an
ambiguous write after sending (exit 5). Never resend automatically.
Repeat the copy, scope denial, revocation, lost reply, restart and receipt
cases against this listener. This cannot prove isolation on a shared host.

Keep one distribution and one authorization function. In combined mode
(`ostrom start`), the client calls the service in process with SQLite and
needs no network listener. In distributed mode (`ostrom client start` and
`ostrom server start`), use private HTTPS against the same SQLite service
first. Keep the operator socket, signing keys and database outside the agent
sandbox. None of these entry points may start held jobs.

Evaluate the existing [connector protocol](../src/platform/connector-protocol.ts),
[daemon](../src/platform/connector-daemon.ts) and [edge](../src/platform/connector-edge.ts).
Pairing for session control alone grants no agent writes. Bind each request
to the verified client, current session, method, path and body. Verify
freshness and reject replay across restarts. A transport replay check and a
durable checkpoint receipt solve different problems.

A compromised client can misrepresent sessions within the authority granted
to that client. Limit the server's accepted sessions to explicitly enrolled
principals on the paired tenant and host. Deny another tenant, host,
unregistered session, expired binding or revoked client. Repeat the same
local success, denial, revocation, interruption and receipt tests remotely.
The client has no writable replica and cannot queue uncertain writes.

## 4. Change storage separately, then consider deployment

The [disposable PostgreSQL test](../scripts/postgres-checkpoints.test.mjs)
uses the same HTTPS handler, request policy and receipt format as SQLite.
The operator chooses a lane and session. The authority reads the lane ID
and ownership generation from PostgreSQL at enrollment. It holds the lane
and agent locks through each transaction and checks the in-memory key and
pair after waiting. Recheck both after the insert, immediately before
returning from the transaction callback. A revocation before that check
rolls the write back. A later revocation can leave a committed receipt,
which the next enrollment can recover by operation key.

Use read committed isolation. Allow one second to acquire a connection,
one second per lock wait and two seconds per statement. Refuse a late
transaction before it does any work. Check the four-second write deadline
before requesting commit to leave time for the five-second HTTPS client.
If the callback fails before returning, no commit was requested. If the
commit reply or HTTPS response goes missing, report an unknown outcome
and reconcile.

If the authority observes an ineligible manager, even temporarily offline,
it discards the enrollment. Restoring the manager to idle cannot revive
the old key. The operator must verify the session and enroll it again.
A paused lane keeps read access. Use a single authority process. Restart
discards all keys, and independent processes cannot share revocations.

Only the guarded test creates the receipt table. The deployed schema,
writer and activity history stay unchanged. An operator deployment would
still require a reviewed migration and rollback for these receipts, a
trusted way to register and revoke host keys, and independent custody.

Run the same fixtures against disposable PostgreSQL. The existing
[checkpoint writer](../src/platform/postgres/checkpoints.ts) already locks
the lane and its owner in `lockOwnedLane`. Retain those locks, check active
status and include any new binding in the same transaction. Use a consistent
lock order shared with reassignment and revocation. For delegated actions
lock lane, owner and enrollment first, then the authorizing grant row.
Hold a shared row lock on that grant through the action transaction.
Revocation takes a conflicting update lock in the same order. Check expiry
against current server time after lock acquisition at the authorization
point. Test both orderings of approval and revocation, including a wait
that crosses expiry. A revocation ordered first must block use of that grant.
Demonstrate with concurrent transactions that a stale owner cannot commit after the
move, and that two submissions of one operation produce one receipt.

Before cutover, inventory enabled operations and side effects against the
deployed collector and main. Prove parity for required reads, inbox, waits,
goals, decisions, job claims and outbox delivery. Keep the existing writer
until the replacement can serve them. Use one nonprivileged pilot lane and
verify the independent operator recovery path before retiring any credential.

Hosting is a separate decision. Follow the [Fly migration plan](fly-postgres-migration.md)
for the private shadow reader, equal-revision comparison over 24 hours and
at least 50 probes, encrypted backups, OAuth restoration and rollback.
Drain and fence the old writer before switching all writes. Before that
switch, route reads back if parity fails. After it, fence writes and recover
the latest acknowledged state. Never resume an outdated SQLite snapshot.

[Execution history and Semon ownership](execution-data-ownership.md) proceed
independently. Historical attribution gaps do not require a new client
protocol or a second store of run events.
