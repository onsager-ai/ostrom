import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { on, once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { callPilotTool, runPilotCli } from "./credential-pilot-client.ts";
import { createPilotWorkspace, CredentialPilot, type PilotSession } from "./credential-pilot.ts";
import { readCurrentStateAudit } from "./current-state.ts";
import { PlatformForbiddenError, PlatformValidationError } from "./errors.ts";
import { PlatformStore, t3AgentId } from "./store.ts";

const session = (threadId: string): PilotSession => ({ host: "fixture-host", environmentId: "fixture-env", threadId });
const a = session("fixture-a"), b = session("fixture-b");
const status = { kind: "status", summary: "Updated the synthetic fixture", idempotency_key: "op_42" };

function observe(pilot: CredentialPilot, slug: string, s: PilotSession, role: "manager" | "worker" = "manager") {
  const { host, environmentId, threadId } = s;
  const lane = pilot.roster.getLaneBySlug(slug)!;
  pilot.roster.upsertAgent({
    id: t3AgentId(host, environmentId, threadId), hostId: host, role, connectorKind: "t3", laneId: lane.id,
    externalRef: environmentId + "/" + threadId, label: lane.name, status: "idle", lastSeenAt: "2025-01-01T00:00:00.000Z",
  });
}

function fixture(t: TestContext) {
  const workspace = createPilotWorkspace();
  const pilot = new CredentialPilot(workspace.id);
  t.after(() => { pilot.close(); workspace.remove(); });
  seedManagers(pilot);
  return pilot;
}

function seedManagers(pilot: CredentialPilot) {
  for (const s of [a, b]) {
    pilot.roster.setLaneRoster(s.threadId, { name: s.threadId, ownerHost: s.host,
      ownerEnvId: s.environmentId, ownerThreadId: s.threadId });
    observe(pilot, s.threadId, s);
  }
}

test("pilot enrolls only observed managers and does not trust a supplied identity", (t) => {
  const pilot = fixture(t);
  const placeholder = session("unobserved");
  pilot.roster.setLaneRoster("placeholder", { name: "Placeholder", ownerHost: placeholder.host,
    ownerEnvId: placeholder.environmentId, ownerThreadId: placeholder.threadId });
  assert.throws(() => pilot.enroll("placeholder", placeholder), PlatformForbiddenError);
  assert.throws(() => pilot.enroll(a.threadId, b), PlatformForbiddenError);
  observe(pilot, b.threadId, b, "worker");
  assert.throws(() => pilot.enroll(b.threadId, b), PlatformForbiddenError);
  const { call, session: info } = pilot.enroll(a.threadId, a);
  const prior = process.env.T3CODE_THREAD_ID;
  try {
    process.env.T3CODE_THREAD_ID = b.threadId;
    const me = call("whoami", {});
    assert.equal(me.thread_id, a.threadId);
    assert.equal(me.lane, a.threadId);
    assert.equal(me.identity_assurance, "enrolled_key_only");
    assert.equal(me.source, "in-process-enrollment");
    assert.deepEqual(me.freshness, { last_seen_at: "2025-01-01T00:00:00.000Z" });
    assert.equal(me.credential_id, info.credential_id);
    assert.deepEqual(me.allowed_actions, ["checkpoint.status.add"]);
  } finally {
    if (prior === undefined) delete process.env.T3CODE_THREAD_ID;
    else process.env.T3CODE_THREAD_ID = prior;
  }
  assert.deepEqual(pilot.list(), [info]);
  for (const name of ["message_send", "decision_create", "goal_set", "session_enroll", "grant_create", "job_claim"]) {
    assert.equal(call(name, {}).denial_reason, "scope_insufficient");
  }
  assert.equal(call("checkpoint_add", { ...status, kind: "shipped" }).denial_reason, "scope_insufficient");
  const mismatch = call("checkpoint_add", { ...status, lane: b.threadId });
  assert.equal(mismatch.denial_reason, "lane_mismatch");
  assert.equal(mismatch.lane, a.threadId);
  assert.ok(!JSON.stringify(mismatch).includes(b.threadId));
  assert.equal(call("checkpoint_add", { ...status, callerThread: b.threadId }).denial_reason, "identity_override_denied");
  assert.equal(runPilotCli(["checkpoint", "add", "--kind", "status", "--summary", "Example",
    "--thread-id", b.threadId], call).exitCode, 3);
  assert.deepEqual(call("checkpoint_list", {}).checkpoints, []);
  observe(pilot, a.threadId, a, "worker");
  assert.equal(call("checkpoint_add", status).denial_reason, "enrollment_inactive");
  observe(pilot, a.threadId, a);
  assert.equal(call("whoami", {}).exitCode, 3);
});

test("pilot distinguishes mistakes from attempts to change caller or write scope", (t) => {
  const { call } = fixture(t).enroll(a.threadId, a);
  const typo = runPilotCli(["checkpoint", "add", "--kind", "status", "--sumary", "Example"], call);
  assert.equal(typo.exitCode, 2);
  assert.match(typo.output, /sumary/);
  const missing = callPilotTool("checkpoint_add", { summary: "Example", idempotency_key: "k" }, call);
  assert.equal(missing.structuredContent.exitCode, 2);
  assert.match(missing.content[0]!.text, /kind status/);
  assert.equal(call("checkpoint_list", { offset: 5 }).error_code, "validation_error");
  assert.equal(call("checkpoint_list", { offset: 5 }).write_state, undefined);
  for (const field of ["caller_thread", "credential_id", "role", "environmentId", "tenant"]) {
    assert.equal(call("checkpoint_add", { ...status, [field]: "other" }).denial_reason, "identity_override_denied");
  }
  const scoped = call("checkpoint_add", { ...status, kind: "shipped" });
  assert.equal(scoped.denial_reason, "scope_insufficient");
  assert.deepEqual(scoped.allowed_actions, ["checkpoint.status.add"]);
  assert.equal(scoped.write_state, "not_written");
  assert.deepEqual(call("checkpoint_list", {}).checkpoints, []);
});

test("paused owners can reconcile a lost reply until revoked, without writing again", (t) => {
  const pilot = fixture(t);
  const { call, session: info } = pilot.enroll(a.threadId, a);
  const lost = callPilotTool("checkpoint_add", status, (name, args) => {
    call(name, args);
    throw new Error("lost response");
  });
  assert.equal(lost.structuredContent.write_state, "unknown");
  pilot.roster.updateLane(a.threadId, { status: "paused" });
  const me = call("whoami", {});
  assert.equal(me.can_write, false);
  assert.deepEqual(me.allowed_actions, []);
  assert.deepEqual(me.allowed_reads, ["whoami", "lane_checkin", "checkpoint_list", "checkpoint_show"]);
  assert.equal(call("lane_checkin", {}).status, "paused");
  const action = lost.structuredContent.reconcile_action as { tool: string; args: Record<string, unknown> };
  const lookup = callPilotTool(action.tool, action.args, call).structuredContent;
  assert.equal(lookup.exitCode, 0);
  const rows = lookup.checkpoints as { checkpoint_id: string }[];
  assert.equal(rows.length, 1);
  const id = rows[0]!.checkpoint_id;
  assert.equal(typeof id, "string");
  assert.deepEqual(call("checkpoint_show", { id }).checkpoint, rows[0]);
  assert.equal(call("checkpoint_list", { lane: b.threadId }).denial_reason, "lane_mismatch");
  assert.equal(call("checkpoint_add", { ...status, idempotency_key: "other" }).denial_reason, "lane_paused");
  pilot.revoke(info.binding_id);
  assert.equal(call(action.tool, action.args).denial_reason, "enrollment_inactive");
  assert.deepEqual(call("whoami", {}), { exitCode: 3, error_code: "access_denied", denial_reason: "enrollment_inactive",
    can_write: false, binding_id: info.binding_id, credential_id: info.credential_id });
});

test("a copied capability can write only for its enrolled lane and cannot silence a nudge", (t) => {
  const pilot = fixture(t);
  const first = pilot.enroll(a.threadId, a), second = pilot.enroll(b.threadId, b);
  const options = { now: new Date("2026-01-01T00:00:00.000Z"), silentHours: 1 };
  const before = pilot.roster.readLaneNudgeCandidates(options);
  assert.ok(before.candidates.some(candidate => candidate.slug === b.threadId));
  const checkin = pilot.roster.readLaneCheckin(options);
  const current = readCurrentStateAudit(pilot.roster, options.now);
  const copy = second.call;
  const write = copy("checkpoint_add", status);
  assert.equal(write.exitCode, 0);
  assert.equal(write.lane, b.threadId);
  assert.equal((write.original_author as { credentialId: string }).credentialId, second.session.credential_id);
  const foreign = first.call("checkpoint_show", { id: write.checkpoint_id });
  assert.deepEqual(foreign, first.call("checkpoint_show", { id: "missing" }));
  assert.deepEqual(foreign, { exitCode: 3, error_code: "access_denied", denial_reason: "checkpoint_unavailable" });
  const denied = callPilotTool("checkpoint_show", { id: write.checkpoint_id }, first.call);
  assert.match(denied.content[0]!.text, /List checkpoints in your authorized lane/);
  assert.deepEqual(first.call("checkpoint_list", { idempotency_key: status.idempotency_key }).checkpoints, []);
  assert.equal(second.call("checkpoint_show", { id: write.checkpoint_id }).exitCode, 0);
  assert.equal(second.call("lane_checkin", {}).lane, b.threadId);
  assert.deepEqual(pilot.roster.listCheckpoints({}), []);
  assert.deepEqual(pilot.roster.listCurrentCheckpoints(), []);
  assert.deepEqual(pilot.roster.readLaneNudgeCandidates(options), before);
  assert.deepEqual(pilot.roster.readLaneCheckin(options), checkin);
  assert.deepEqual(readCurrentStateAudit(pilot.roster, options.now), current);
  assert.deepEqual(pilot.roster.listHomeShipments("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z", 10), []);
  pilot.revoke(second.session.binding_id);
  assert.equal(copy("checkpoint_add", status).denial_reason, "enrollment_inactive");
  assert.equal(copy("whoami", {}).binding_id, second.session.binding_id);
  assert.equal(first.call("whoami", {}).exitCode, 0);
});

test("pause, stale replacement and an intervening move away and back fence old calls", (t) => {
  const pilot = fixture(t);
  const initial = pilot.enroll(a.threadId, a);
  const other = pilot.enroll(b.threadId, b);
  pilot.roster.updateLane(a.threadId, { status: "paused" });
  assert.equal(initial.call("whoami", {}).can_write, false);
  assert.equal(initial.call("checkpoint_add", status).denial_reason, "lane_paused");
  pilot.roster.updateLane(a.threadId, { status: "active" });
  const previous = pilot.preview(a.threadId, a).displaced!;
  const next = pilot.enroll(a.threadId, a, previous.binding_id);
  assert.throws(() => pilot.enroll(a.threadId, a, previous.binding_id), PlatformValidationError);
  assert.equal(initial.call("checkpoint_add", status).exitCode, 3);
  assert.deepEqual(next.call("checkpoint_list", {}).checkpoints, []);
  const write = next.call("checkpoint_add", status);
  assert.equal(write.exitCode, 0);
  const successor = session("fixture-successor");
  const move = (from: PilotSession, to: PilotSession) => {
    pilot.roster.moveLane(a.threadId, { to: "t3:" + [to.host, to.environmentId, to.threadId].join("/") },
      () => ({ thread: from.threadId, environmentId: from.environmentId }));
    observe(pilot, a.threadId, to);
  };
  move(a, successor);
  move(successor, a);
  assert.equal(next.call("whoami", {}).denial_reason, "enrollment_inactive");
  move(a, successor);
  const replacement = pilot.enroll(a.threadId, successor);
  const replay = replacement.call("checkpoint_add", status);
  assert.equal(replay.replayed, true);
  assert.equal(replay.checkpoint_id, write.checkpoint_id);
  assert.deepEqual(replay.original_author, write.original_author);
  assert.equal(other.call("whoami", {}).exitCode, 0);
});

test("lost response reconciles through MCP after authority reset without reviving either previous key", (t) => {
  const pilot = fixture(t);
  const first = pilot.enroll(a.threadId, a), second = pilot.enroll(b.threadId, b);
  let committed: unknown;
  const lost = runPilotCli(["checkpoint", "add", "--kind", "status", "--summary", status.summary, "--json"],
    (name, args) => {
      const result = first.call(name, args);
      committed = result.checkpoint_id;
      throw new Error("response lost");
    });
  assert.equal(lost.exitCode, 5);
  assert.equal(typeof committed, "string");
  const { idempotency_key, reconcile_action } = JSON.parse(lost.output);
  pilot.revoke(second.session.binding_id);
  pilot.resetAuthority();
  assert.deepEqual(pilot.list(), []);
  for (const old of [first, second]) assert.equal(old.call("whoami", {}).exitCode, 3);
  const fresh = pilot.enroll(a.threadId, a);
  pilot.enroll(b.threadId, b);
  for (const old of [first, second]) assert.equal(old.call("checkpoint_add", status).exitCode, 3);
  const lookup = callPilotTool(reconcile_action.tool, reconcile_action.args, fresh.call);
  assert.equal(lookup.isError, false);
  const rows = lookup.structuredContent.checkpoints as { checkpoint_id: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.checkpoint_id, committed);
  const replay = callPilotTool("checkpoint_add", { ...status, idempotency_key }, fresh.call);
  assert.equal(replay.structuredContent.replayed, true);
  assert.equal(replay.structuredContent.checkpoint_id, committed);
  assert.equal(fresh.call("checkpoint_add", { ...status, idempotency_key, summary: "Changed" }).exitCode, 6);
});

test("a killed authority releases its lease and queued retries preserve the committed author", async () => {
  const workspace = createPilotWorkspace();
  const start = () => {
    const child = fork(new URL("./credential-pilot-process.fixture.ts", import.meta.url), [workspace.id], {
      env: { TMPDIR: tmpdir() }, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const exit = once(child, "exit");
    const messages = on(child, "message", { close: ["exit"] });
    const next = async () => {
      const message = await messages.next();
      assert.ok(!message.done, "pilot process exited before replying");
      return message.value[0];
    };
    return { child, exit, next };
  };
  const stop = async ({ child, exit }: ReturnType<typeof start>) => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  };
  try {
    assert.throws(() => new CredentialPilot("../synthetic.sqlite"), PlatformValidationError);
    const seed = new CredentialPilot(workspace.id);
    try { seedManagers(seed); } finally { seed.close(); }
    const first = start();
    let original;
    try {
      original = await first.next();
      assert.throws(() => new CredentialPilot(workspace.id), /database is locked/);
      first.child.send("commit");
      assert.deepEqual(await first.exit, [null, "SIGKILL"]);
    } finally {
      await stop(first);
    }

    const successor = session("fixture-successor");
    const restarted = start();
    try {
      const fresh = await restarted.next();
      assert.notEqual(fresh.binding, original.binding);
      assert.notEqual(fresh.credential, original.credential);
      // Submit both before reading either reply. The one writer serializes them.
      restarted.child.send("retry");
      restarted.child.send("retry");
      const one = await restarted.next();
      const two = await restarted.next();
      assert.deepEqual(two, one);
      assert.equal(one.replayed, true);
      assert.equal(one.author.bindingId, original.binding);
      assert.equal(one.author.credentialId, original.credential);
    } finally {
      await stop(restarted);
    }

    const recovered = new CredentialPilot(workspace.id);
    try {
      assert.deepEqual(recovered.list(), []);
      const old = recovered.enroll(b.threadId, b);
      // The clock runs inside the roster transaction. A synchronous write on
      // the authority connection must hit SQLITE_BUSY, regardless of scheduling.
      let pending: "pause" | "move" | undefined;
      const roster = PlatformStore.open(join(tmpdir(), workspace.id, "synthetic.sqlite"), {
        now: () => {
          if (pending) {
            const idempotency_key = pending;
            pending = undefined;
            const busy = callPilotTool("checkpoint_add", { ...status, idempotency_key }, old.call);
            assert.deepEqual(busy.structuredContent, {
              exitCode: 4, error_code: "storage_busy", write_state: "not_written", idempotency_key,
            });
            assert.match(busy.content[0]!.text, /same operation key/);
          }
          return new Date();
        },
      });
      try {
        pending = "pause";
        roster.updateLane(b.threadId, { status: "paused" });
        assert.equal(pending, undefined);
        assert.equal(old.call("checkpoint_add", { ...status, idempotency_key: "pause" }).denial_reason, "lane_paused");
        roster.updateLane(b.threadId, { status: "active" });
        pending = "move";
        roster.moveLane(b.threadId, { to: "t3:" + [successor.host, successor.environmentId, successor.threadId].join("/") },
          () => ({ thread: b.threadId, environmentId: b.environmentId }));
        assert.equal(pending, undefined);
        assert.equal(old.call("checkpoint_add", { ...status, idempotency_key: "move" }).denial_reason, "enrollment_inactive");
      } finally {
        roster.close();
      }
      observe(recovered, b.threadId, successor);
      const { call } = recovered.enroll(b.threadId, successor);
      assert.equal((call("checkpoint_list", {}).checkpoints as unknown[]).length, 1);
      const rows = callPilotTool("checkpoint_list", { idempotency_key: status.idempotency_key }, call)
        .structuredContent.checkpoints as { checkpoint_id: string; original_author: { credentialId: string } }[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.original_author.credentialId, original.credential);
      const replay = runPilotCli(["--json", "checkpoint", "add", "--kind", "status",
        "--summary", status.summary, "--idempotency-key", status.idempotency_key], call);
      assert.equal(replay.exitCode, 0);
      assert.equal(JSON.parse(replay.output).checkpoint_id, rows[0]!.checkpoint_id);
      assert.equal(call("checkpoint_add", { ...status, summary: "Different" }).exitCode, 6);
    } finally {
      recovered.close();
    }
  } finally {
    workspace.remove();
  }
});

test("a deliberate key copy crosses processes but cannot extend scope or outlive revocation or restart", async () => {
  const workspace = createPilotWorkspace();
  let authority = new CredentialPilot(workspace.id);
  const client = fork(new URL("./credential-pilot-client.fixture.ts", import.meta.url), {
    env: { TMPDIR: tmpdir() }, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = once(client, "exit");
  const requests = on(client, "message", { close: ["exit"] });
  async function request(target: "client" | "child", name: string, args: Record<string, unknown> = {}, key?: string) {
    client.send({ target, name, key, args });
    const message = await requests.next();
    assert.ok(!message.done, "client exited without sending");
    const input = message.value[0];
    assert.equal(input.name, name === "copy" ? "whoami" : name);
    return authority.present(input.key, input.name, input.args);
  }
  try {
    seedManagers(authority);
    const initial = authority.enroll(a.threadId, a);
    const other = authority.enroll(b.threadId, b);
    const key = initial.copyFixtureKey();
    assert.ok(!JSON.stringify([initial, authority.list()]).includes(key));
    assert.equal((await request("client", "whoami", {}, key)).credential_id, initial.session.credential_id);
    assert.equal((await request("child", "whoami")).denial_reason, "enrollment_inactive");
    assert.equal((await request("child", "copy")).credential_id, initial.session.credential_id);
    for (const target of ["client", "child"] as const) {
      assert.equal((await request(target, "job_claim")).denial_reason, "scope_insufficient");
      assert.equal((await request(target, "checkpoint_add", { ...status, lane: b.threadId })).denial_reason, "lane_mismatch");
    }
    const write = await request("child", "checkpoint_add", status);
    assert.equal(write.exitCode, 0);
    assert.equal(write.lane, a.threadId);
    assert.equal((await request("client", "checkpoint_add", status)).replayed, true);
    authority.revoke(initial.session.binding_id);
    for (const target of ["client", "child"] as const) {
      assert.equal((await request(target, "checkpoint_add", status)).denial_reason, "enrollment_inactive");
    }
    assert.equal(other.call("whoami", {}).exitCode, 0);
    assert.equal((await request("client", "whoami", {}, other.copyFixtureKey())).lane, b.threadId);
    authority.close();
    authority = new CredentialPilot(workspace.id);
    assert.deepEqual(authority.list(), []);
    assert.equal((await request("client", "whoami")).denial_reason, "enrollment_inactive");
    const replacement = authority.enroll(a.threadId, a);
    authority.enroll(b.threadId, b);
    for (const target of ["client", "child"] as const) {
      assert.equal((await request(target, "checkpoint_add", status)).denial_reason, "enrollment_inactive");
    }
    assert.equal(replacement.call("checkpoint_add", status).checkpoint_id, write.checkpoint_id);
  } finally {
    if (client.connected) client.disconnect();
    await exit;
    authority.close();
    workspace.remove();
  }
});
