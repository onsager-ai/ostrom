import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

import { defaultPlatformSocketPath, startPlatformApiServer } from "./api.ts";
import { createHttpToken } from "./http-tokens.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { PlatformStore } from "./store.ts";
import type { FrictionEntry } from "./types.ts";

async function ostrom(argv: string[], io: NonNullable<Parameters<typeof runOstromCli>[1]> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await runOstromCli(argv, { ...io,
    stdout: { write: (value) => { stdout += value; } },
    stderr: { write: (value) => { stderr += value; } },
  });
  return { code, stdout, stderr };
}

test("unified CLI moves an owned lane and reads raw snapshots over the socket and HTTP", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-roster-unified-"));
  const socketPath = join(directory, "api.sock");
  const registry = join(directory, "tokens.json");
  const tokenFile = join(directory, "token");
  const token = createHttpToken(registry, "fixture-reader", "read").token;
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const store = PlatformStore.open(":memory:");
  const env = { XDG_STATE_HOME: directory, T3CODE_THREAD_ID: "example-thread", T3CODE_ENVIRONMENT_ID: "example-env" };
  const server = await startPlatformApiServer({ store, socketPath, env, httpListen: "127.0.0.1:0", httpTokensFile: registry });
  t.after(async () => { await server.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.createLane({ slug: "example", name: "Example é", ownerHost: "example-host",
    ownerEnvId: "example-env", ownerThreadId: "example-thread", ownerHarness: "codex" });
  const move = await ostrom(["--socket", socketPath, "--json", "lane", "move", "example",
    "--to", "t3:other-host/other-env/other-thread", "--harness", "claude"], { env });
  assert.equal(move.code, 0, move.stderr);
  assert.equal(JSON.parse(move.stdout).ownerHarness, "claude");
  const ownerUpdate = await ostrom(["--socket", socketPath, "lane", "update", "example", "--owner-harness", "codex"], { env });
  assert.equal(ownerUpdate.code, 1);
  assert.match(ownerUpdate.stderr, /ostrom lane move/);
  const privileged = await ostrom(["--socket", socketPath, "--json", "lane", "create", "--slug", "relay", "--role", "coordinator", "--name", "Relay"], { env });
  assert.equal(privileged.code, 1);
  assert.equal(JSON.parse(privileged.stderr).code, "owner_identity_required");
  const expected = store.readRosterSnapshot();
  for (const flags of [["--socket", socketPath], ["--api-url", server.httpUrl!, "--token-file", tokenFile]]) {
    const args = [...flags, "roster", "snapshot"];
    assert.deepEqual(await ostrom(args, { env }), { code: 0, stdout: expected.body.toString(), stderr: "" });
    assert.deepEqual(await ostrom([...args, "--if-none-match", expected.etag], { env }), { code: 3, stdout: "", stderr: "" });
  }
});

test("lane set forwards group changes from the active Chief thread", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-lane-group-"));
  const socketPath = join(directory, "api.sock");
  const store = PlatformStore.open(":memory:");
  const env = { XDG_STATE_HOME: directory, T3_THREAD_ID: "chief-thread" };
  const server = await startPlatformApiServer({ store, socketPath, env });
  t.after(async () => { await server.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.createLane({ slug: "chief-of-staff", name: "Chief", role: "chief_pm", ownerHost: "host",
    ownerEnvId: "env", ownerThreadId: "chief-thread" });
  store.createLane({ slug: "pilot", name: "Pilot" });
  const background = await ostrom(["--socket", socketPath, "lane", "set", "pilot", "--group", "background"], { env });
  assert.equal(background.code, 0, background.stderr);
  assert.equal(store.getLaneBySlug("pilot")?.group, "background");
  const foreground = await ostrom(["--socket", socketPath, "lane", "set", "pilot", "--group", "none"], { env });
  assert.equal(foreground.code, 0, foreground.stderr);
  assert.equal(store.getLaneBySlug("pilot")?.group, null);
});

test("version is local and accepts either JSON flag position", async () => {
  const first = await ostrom(["--socket", "/no/such/socket", "version", "--json"], { env: {} });
  const second = await ostrom(["--json", "version"], { env: {} });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(JSON.parse(first.stdout), JSON.parse(second.stdout));
  assert.deepEqual(Object.keys(JSON.parse(first.stdout) as object).sort(), ["committedAt", "dirty", "sha", "shortSha"]);
});

test("version rejects unexpected flags and operands", async () => {
  for (const args of [["version", "--unknown"], ["version", "extra"]]) {
    assert.notEqual((await ostrom(args, { env: {} })).code, 0);
  }
});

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
  assert.deepEqual(await read("goal", "get", lane.slug), { ...goal, metricInputStatus: "unconfigured", measuredMetric: null });
  const versionOperand = await run("goal", "get", "version");
  assert.equal(versionOperand.code, 1);
  assert.doesNotMatch(versionOperand.stdout, /"shortSha"/);
  assert.deepEqual(await read("goal", "get"), [{ ...goal, metricInputStatus: "unconfigured", measuredMetric: null }]);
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
  assert.deepEqual(await read("goal", "get", lane.slug), { ...store.getLatestGoal(lane.id)!, metricInputStatus: "unconfigured", measuredMetric: null });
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
  const retro = await read("friction", "log", "--kind", "retro_action", "--summary", "Review CI",
    "--due-date", "2026-12-04", "--retro-date", "2026-11-27") as FrictionEntry;
  assert.equal(retro.dueDate, "2026-12-04");
  assert.equal(retro.retroDate, "2026-11-27");
  assert.deepEqual(await read("friction", "list", "--kind", "retro_action"), [retro]);
  assert.deepEqual(await read("friction", "update", retro.id, "--status", "kept"), { ...retro, status: "kept" });
  assert.equal((await run("friction", "update", retro.id, "--status", "selected")).code, 2);
  assert.equal((await run("friction", "update", retro.id)).code, 2);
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
    "T3CODE_THREAD_ID='fixture-thread' '/fixture path/ostrom' '--json' 'friction' 'log' '--kind' 'owner_intervention' '--summary' 'Ship $release; check `version`\nowner'\\''s plan'" });
  assert.deepEqual(calls[3], { input: "", command: "'/fixture path/ostrom' '--json' 'goal' 'get' 'platform'" });

  await run("lane", "set", "fixture-lane", "--repositories", "");
  await run("lane", "checkin", "--include-parked");
  await run("lane", "nudges", "--silent-hours", "36");
  await run("roster", "peers");
  assert.deepEqual(calls.slice(4), [
    { input: "", command: "T3CODE_THREAD_ID='fixture-thread' '/fixture path/ostrom' '--json' 'lane' 'set' 'fixture-lane' '--repositories' ''" },
    { input: "", command: "'/fixture path/ostrom' '--json' 'lane' 'checkin' '--include-parked'" },
    { input: "", command: "'/fixture path/ostrom' '--json' 'lane' 'nudges' '--silent-hours' '36'" },
    { input: "", command: "'/fixture path/ostrom' '--json' 'roster' 'peers'" },
  ]);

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

test("connector check verifies private configuration, endpoints and the systemd unit without exposing values", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ostrom-connector-check-"));
  const config = join(root, "config");
  mkdirSync(config, { mode: 0o700 });
  chmodSync(config, 0o700);
  const envFile = join(config, "connector.env");
  const unitFile = join(root, "unit.service");
  const templateFile = join(root, "template.service");
  const secret = "fixture-secret-do-not-print";
  const fingerprint = "a".repeat(64);
  const encoded = [
    "OSTROM_CONNECTOR_SERVER=https://hub.example.test",
    `OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT=${fingerprint}`,
    "OSTROM_T3_OAUTH_ORIGIN=https://auth.example.test",
    `OSTROM_M4_CHIEF_PM_SESSION_ID=${secret}`,
    "OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID=fixture-environment",
  ].join("\n");
  writeFileSync(envFile, encoded, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  writeFileSync(unitFile, "[Service]\nExecStart=ostrom connect --daemon\n");
  writeFileSync(templateFile, "[Service]\nExecStart=ostrom connect --daemon\n");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const common = ["connector", "check"];
  const checkHelp = await ostrom([...common, "--help"], { env: {} });
  assert.equal(checkHelp.code, 0);
  assert.match(checkHelp.stdout, /^usage: ostrom connector check /);
  const fixtureFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("oauth-protected-resource")) return Response.json({
      resource: "https://auth.example.test/mcp", authorization_servers: ["https://auth.example.test"],
    });
    return new Response(null, { status: 401 });
  };
  const args = ["--env-file", envFile, "--unit-file", unitFile, "--template-file", templateFile];
  const human = await ostrom([...common, ...args], { env: {}, fetcher: fixtureFetch });
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /Host is ready for the owner to run ostrom connect/);
  assert.doesNotMatch(human.stdout + human.stderr, new RegExp(secret));
  const json = await ostrom([...common, ...args, "--json"], { env: {}, fetcher: fixtureFetch });
  assert.equal(json.code, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).ok, true);
  assert.doesNotMatch(json.stdout + json.stderr, new RegExp(secret));

  const missing = await ostrom([...common, "--env-file", join(root, "missing"), "--unit-file", unitFile,
    "--template-file", templateFile], { env: {}, fetcher: fixtureFetch });
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /FAIL connector_env:/);
  assert.match(missing.stdout, /FAIL t3_oauth_metadata: skipped/);

  chmodSync(envFile, 0o644);
  const loose = await ostrom([...common, ...args], { env: {}, fetcher: fixtureFetch });
  assert.equal(loose.code, 1);
  assert.match(loose.stdout, /file must be a regular file with mode 0600/);
  chmodSync(envFile, 0o600);

  writeFileSync(envFile, encoded.replace(`OSTROM_M4_CHIEF_PM_SESSION_ID=${secret}\n`, ""), { mode: 0o600 });
  chmodSync(envFile, 0o600);
  const missingKey = await ostrom([...common, ...args], { env: {}, fetcher: fixtureFetch });
  assert.equal(missingKey.code, 1);
  assert.match(missingKey.stdout, /missing required key OSTROM_M4_CHIEF_PM_SESSION_ID/);
  const ambientMissing = await ostrom([...common, ...args], { env: { OSTROM_M4_CHIEF_PM_SESSION_ID: secret }, fetcher: fixtureFetch });
  assert.equal(ambientMissing.code, 1);
  assert.match(ambientMissing.stdout, /missing required key OSTROM_M4_CHIEF_PM_SESSION_ID/);
  assert.doesNotMatch(ambientMissing.stdout + ambientMissing.stderr, new RegExp(secret));
  writeFileSync(envFile, encoded.replace(fingerprint, "bad"), { mode: 0o600 });
  chmodSync(envFile, 0o600);
  const malformed = await ostrom([...common, ...args], { env: {}, fetcher: fixtureFetch });
  assert.equal(malformed.code, 1);
  assert.match(malformed.stdout, /64-character lowercase hex fingerprint/);
  for (const [origin, badUrl] of [
    ["https://hub.example.test", "https://hub.example.test/v1/connector"],
    ["https://hub.example.test", "https://hub.example.test?"],
    ["https://hub.example.test", '"https://hub.example.test#"'],
    ["https://auth.example.test", "https://auth.example.test/v1/connector"],
  ] as const) {
    writeFileSync(envFile, encoded.replace(origin, badUrl), { mode: 0o600 });
    chmodSync(envFile, 0o600);
    const invalidUrl = await ostrom([...common, ...args], { env: {}, fetcher: fixtureFetch });
    assert.equal(invalidUrl.code, 1);
    assert.match(invalidUrl.stdout, /OSTROM_(CONNECTOR_SERVER|T3_OAUTH_ORIGIN) must be an HTTPS or loopback HTTP URL/);
    assert.doesNotMatch(invalidUrl.stdout + invalidUrl.stderr, new RegExp(secret));
  }
  chmodSync(config, 0o755);
  writeFileSync(envFile, encoded, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  const looseParent = await ostrom([...common, ...args], { env: {}, fetcher: fixtureFetch });
  assert.equal(looseParent.code, 1);
  assert.match(looseParent.stdout, /parent directory must have mode 0700/);
  assert.doesNotMatch(looseParent.stdout + looseParent.stderr, new RegExp(secret));
});

test("connector check reports OAuth, hub and systemd failures", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ostrom-connector-failures-"));
  const config = join(root, "config");
  mkdirSync(config, { mode: 0o700 });
  chmodSync(config, 0o700);
  const envFile = join(config, "connector.env");
  writeFileSync(envFile, ["OSTROM_CONNECTOR_SERVER=https://hub.example.test", `OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT=${"b".repeat(64)}`,
    "OSTROM_T3_OAUTH_ORIGIN=https://auth.example.test", "OSTROM_M4_CHIEF_PM_SESSION_ID=fixture-session",
    "OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID=fixture-environment"].join("\n"), { mode: 0o600 });
  chmodSync(envFile, 0o600);
  const template = join(root, "template.service");
  const unit = join(root, "unit.service");
  writeFileSync(template, "expected unit");
  writeFileSync(unit, "drifted unit");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = ["connector", "check", "--env-file", envFile, "--unit-file", unit, "--template-file", template, "--json"];
  const scenarios: Array<{ fetcher: typeof fetch; includes: string }> = [
    { fetcher: async () => new Response("upstream", { status: 502 }), includes: "HTTP 502" },
    { fetcher: async (input) => String(input).includes("oauth-protected-resource") ? new Response("{", { status: 200 }) : new Response(null, { status: 200 }), includes: "invalid JSON response" },
    { fetcher: async (input) => String(input).includes("oauth-protected-resource") ? Response.json({ resource: "fixture" }) : new Response(null, { status: 200 }), includes: "authorization_servers" },
    { fetcher: async (input) => String(input).includes("oauth-protected-resource") ? Response.json({ resource: "fixture", authorization_servers: ["https://auth.example.test"] }) : new Response(null, { status: 503 }), includes: "unexpected HTTP 503" },
    { fetcher: async () => { throw new Error("fetch failed"); }, includes: "fetch failed" },
  ];
  for (const scenario of scenarios) {
    const result = await ostrom(args, { env: {}, fetcher: scenario.fetcher });
    assert.equal(result.code, 1);
    assert.match(result.stdout, new RegExp(scenario.includes));
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-session/);
  }
  for (const endpoint of ["oauth-protected-resource", "hub.example.test"]) {
    let cancelled = false;
    const redirect = await ostrom(args, { env: {}, fetcher: async (input, init) => {
      assert.equal(init?.redirect, "manual");
      if (String(input).includes(endpoint)) {
        const response = new Response("redirect body", { status: 302, headers: { location: "https://elsewhere.example.test/" } });
        const body = response.body!;
        const cancel = body.cancel.bind(body);
        body.cancel = async (reason) => { cancelled = true; await cancel(reason); };
        return response;
      }
      if (String(input).includes("oauth-protected-resource")) return Response.json({
        resource: "https://auth.example.test/mcp", authorization_servers: ["https://auth.example.test"],
      });
      return new Response(null, { status: 401 });
    } });
    assert.equal(redirect.code, 1);
    assert.match(redirect.stdout, /HTTP 302|unexpected HTTP 302/);
    assert.ok(cancelled);
    assert.doesNotMatch(redirect.stdout + redirect.stderr, /fixture-session/);
  }
  writeFileSync(unit, "expected unit");
  const missingUnit = await ostrom(["connector", "check", "--env-file", envFile, "--unit-file", join(root, "absent"),
    "--template-file", template, "--json"], {
    env: {}, fetcher: async (input) => String(input).includes("oauth-protected-resource") ? Response.json({ resource: "fixture", authorization_servers: ["https://auth.example.test"] }) : new Response(null, { status: 200 }),
  });
  assert.equal(missingUnit.code, 1);
  assert.match(missingUnit.stdout, /unit or template file is missing/);
});
