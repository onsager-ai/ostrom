import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

import { defaultPlatformSocketPath, startPlatformApiServer } from "./api.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { PlatformStore } from "./store.ts";

async function ostrom(argv: string[], io: NonNullable<Parameters<typeof runOstromCli>[1]> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await runOstromCli(argv, { ...io,
    stdout: { write: (value) => { stdout += value; } },
    stderr: { write: (value) => { stderr += value; } },
  });
  return { code, stdout, stderr };
}

test("unified CLI reads goals and checks the calling Manager on the local socket", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-unified-"));
  const dbPath = join(dir, "platform.sqlite");
  const store = PlatformStore.open(dbPath);
  const env = { XDG_RUNTIME_DIR: dir, OSTROM_REMOTE: "fixture-target", T3CODE_THREAD_ID: " fixture-thread " };
  const socket = defaultPlatformSocketPath(env);
  const server = await startPlatformApiServer({ store, socketPath: socket });
  t.after(async () => { await server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const ssh = () => assert.fail("the local platform socket takes precedence over SSH");
  const owner = store.upsertAgent({ id: "manager", role: "manager", connectorKind: "t3", hostId: "fixture-host",
    externalRef: "fixture-env/fixture-thread", label: "Manager", status: "active" });
  const lane = store.createLane({ slug: "platform", name: "Platform", ownerAgentId: owner.id });
  const archived = store.createLane({ slug: "archived", name: "Archived" });
  store.updateLane(archived.slug, { status: "archived" });
  const earlier = store.setGoal({ laneId: lane.id, statement: "Earlier goal", metricName: "Releases",
    metricTarget: 1, weekStart: "2026-11-16" });
  store.completeGoal(lane.id, { weekStart: earlier.weekStart });
  store.setGoal({ laneId: archived.id, statement: "Archived goal", metricName: "Releases", metricTarget: 1 });

  const run = (...argv: string[]) => ostrom(["--json", ...argv], { env, ssh });
  const read = async (...argv: string[]) => {
    const result = await run(...argv);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout) as unknown;
  };
  const set = ["goal", "set", lane.slug, "--statement", "Ship", "--metric", "Releases", "--target", "1", "--week", "2026-11-23"];
  assert.deepEqual(await read(...set), { goal: store.getLatestGoal(lane.id), audit: store.listGoalAuditEvents()[0] });
  const goal = store.getLatestGoal(lane.id);
  assert.equal(goal?.statement, "Ship");
  assert.deepEqual(await read("goal", "get", lane.slug), goal);
  assert.deepEqual(await read("goal", "get"), [goal]);
  assert.equal((await run("goal", "get", "missing")).code, 1);

  const wrong = { ...env, T3CODE_THREAD_ID: "other-thread" };
  assert.equal((await ostrom(set, { env: wrong, ssh })).code, 1);
  assert.equal((await ostrom(["goal", "complete", lane.slug], { env: wrong, ssh })).code, 1);
  const spoof = await ostrom(["goal-self", "--stdin-json"], { env: wrong, ssh,
    stdin: Readable.from([JSON.stringify({ action: "complete", slug: lane.slug, callerThread: "fixture-thread" })]),
  });
  assert.equal(spoof.code, 2);
  assert.match(spoof.stderr, /callerThread must match T3CODE_THREAD_ID/);
  await read("goal", "complete", lane.slug, "--current", "1");
  assert.deepEqual(await read("goal", "get"), []);
  assert.deepEqual(await read("goal", "get", lane.slug), store.getLatestGoal(lane.id));
  assert.deepEqual(store.listGoalAuditEvents().map(({ callerThread, action }) => [callerThread, action]),
    [["fixture-thread", "complete"], ["fixture-thread", "set"]]);

  for (const transport of [["--db", dbPath], ["--socket", socket]]) {
    const admin = await ostrom([...set, ...transport, "--json"], { env: wrong, ssh });
    assert.equal(admin.code, 0, admin.stderr);
    assert.equal(JSON.parse(admin.stdout).statement, "Ship");
  }
  assert.equal(store.listGoalAuditEvents().length, 2);

  for (const verb of ["log", "add"]) {
    const result = await read("friction", verb, "--kind", "owner_intervention", "--summary", verb, "--lane", lane.slug);
    assert.ok(store.listFriction({ status: "open" }).some((entry) => entry.summary === verb));
    assert.equal((result as { laneId: string }).laneId, lane.id);
  }
});

test("unified CLI sends remote goal writes over stdin and quotes remote argv literally", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-ssh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "remote.json");
  writeFileSync(config, JSON.stringify({ sshTarget: "unused-target", remoteCli: "/fixture path/ostrom" }));
  const env = { XDG_RUNTIME_DIR: dir, OSTROM_GOAL_CONFIG: config, OSTROM_REMOTE: "fixture-target",
    T3CODE_THREAD_ID: "fixture-thread" };
  const statement = "Ship $release; check `version`\nowner's plan";
  const calls: Array<{ command: string; input: string }> = [];
  const ssh = (args: string[], input: string, childEnv: NodeJS.ProcessEnv) => {
    assert.deepEqual(args.slice(0, -1), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
      "-o", "StrictHostKeyChecking=accept-new", "--", "fixture-target"]);
    assert.deepEqual(childEnv, env);
    calls.push({ command: args.at(-1)!, input });
    return { pid: 0, signal: null, output: [], status: 0, stdout: '{"ok":true}\n', stderr: "" };
  };

  const run = async (...argv: string[]) => {
    const result = await ostrom(["--json", ...argv], { env, ssh });
    assert.deepEqual(result, { code: 0, stdout: '{"ok":true}\n', stderr: "" });
  };
  await run("goal", "set", "platform", "--statement", statement, "--metric", "Releases", "--target", "2");
  await run("goal", "complete", "platform", "--current", "2");
  await run("friction", "log", "--kind", "owner_intervention", "--summary", statement);
  await run("goal", "get", "platform");
  for (const call of calls.slice(0, 2)) {
    assert.equal(call.command, "'/fixture path/ostrom' '--json' 'goal-self' '--stdin-json'");
    assert.ok(!call.command.includes(env.T3CODE_THREAD_ID));
  }
  assert.deepEqual(JSON.parse(calls[0]!.input), {
    action: "set", slug: "platform", callerThread: env.T3CODE_THREAD_ID, statement,
    metricName: "Releases", metricTarget: 2,
  });
  assert.deepEqual(JSON.parse(calls[1]!.input), {
    action: "complete", slug: "platform", callerThread: env.T3CODE_THREAD_ID, metricCurrent: 2,
  });
  assert.deepEqual(calls[2], { input: "", command:
    "'/fixture path/ostrom' '--json' 'friction' 'log' '--kind' 'owner_intervention' '--summary' 'Ship $release; check `version`\nowner'\\''s plan'" });
  assert.deepEqual(calls[3], { input: "", command: "'/fixture path/ostrom' '--json' 'goal' 'get' 'platform'" });

  const denied = await ostrom(["goal", "complete", "platform"], {
    env: { ...env, T3CODE_THREAD_ID: "" }, ssh: () => assert.fail("remote goal writes require a session thread"),
  });
  assert.match(denied.stderr, /T3CODE_THREAD_ID is required/);
  assert.equal(denied.code, 2);

  const explicit = await ostrom(["--socket", join(dir, "missing.sock"), "status"], {
    env, ssh: () => assert.fail("an explicit socket path never uses SSH"),
  });
  assert.equal(explicit.code, 1);
  assert.match(explicit.stderr, /ENOENT/);
});

test("unified CLI rejects thread controls and host pairing before transport", async () => {
  const env = { OSTROM_REMOTE: "fixture-target" };
  const ssh = () => assert.fail("rejected commands must never reach SSH");
  for (const prefix of ["m4", "thread", "control", "host", ""]) {
    for (const verb of ["start", "send", "stop", "interrupt", "settle", "unsettle", "archive", "unarchive",
      "pair", "unlink", "full-access"]) {
      const result = await ostrom([...(prefix ? [prefix] : []), verb, "fixture"], { env, ssh });
      assert.equal(result.code, 2, `${prefix} ${verb}`);
      assert.match(result.stderr, /invalid command/);
    }
  }
  assert.equal((await ostrom(["auth", "t3", "fixture", "--pairing-code", "fixture-code"], { env, ssh })).code, 2);
  const help = await ostrom(["--help"], { env, ssh });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^usage: ostrom /);
  assert.doesNotMatch(help.stdout, /auth t3|pairing-code/);
});

test("the connector CLI is local and documents operator and systemd use", async () => {
  const ssh = () => assert.fail("connector commands must never reach SSH");
  const env = { OSTROM_REMOTE: "fixture-target" };
  const result = await ostrom(["connect", "--help"], { env, ssh });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /For operator and systemd use only/);
  assert.match(result.stdout, /OSTROM_T3_TOKEN_PATH/);
  assert.match((await ostrom(["--help"], { env, ssh })).stdout, /connect --help/);
  assert.equal((await ostrom(["connect"], { env, ssh })).code, 2);
  assert.equal((await ostrom(["connect", "--daemon", "--server", "https://connect.example.test"], { env, ssh })).code, 2);
});
