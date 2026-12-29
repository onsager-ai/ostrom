import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { defaultPlatformSocketPath, PlatformApiClient, rosterSnapshotMaxBytes, startPlatformApiServer } from "./api.ts";
import { runPlatformCli } from "./cli.ts";
import { capabilities } from "./capabilities.ts";
import { defaultTrackedReposPath, loadTrackedRepos } from "./config.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { ProductCardStore } from "./product-card-store.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner } from "./m4-write-policy.ts";
import { semonFixtureToken, semonFixtureUrl, semonSpendFixture } from "./semon-api.fixture.ts";
import { semonDigestCost } from "./spend-digest-cost.fixture.ts";
import { semonPricingPilot } from "./spend.fixture.ts";
import { PlatformStore, t3AgentId, type T3PrInput } from "./store.ts";
import type { Announcement, Decision, DecisionVerification, FrictionEntry, GitHubPrCheck, Goal, GoalAuditEvent, Lane, LaneCheckpoint, PolicyRule, Run, SpendRollup, T3ThreadPr } from "./types.ts";

async function cli(argv: string[], input?: string, run = runPlatformCli,
  io: Omit<Parameters<typeof runPlatformCli>[1], "stdout" | "stderr" | "stdin"> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    ...io,
    ...(input === undefined ? {} : { stdin: Readable.from([input]) }),
    stdout: { write: (text) => { stdout += text; } },
    stderr: { write: (text) => { stderr += text; } },
  });
  return { code, stdout, stderr };
}

test("manager pause and resume use the daemon socket and report errors", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-manager-cli-"));
  const socketPath = join(directory, "api.sock");
  const dbPath = join(directory, "direct.db");
  const store = PlatformStore.open(":memory:");
  const env = { XDG_STATE_HOME: directory, XDG_CONFIG_HOME: directory, OSTROM_INBOX_ROUTER_ENABLED: "1" };
  const server = await startPlatformApiServer({ store, socketPath, env });
  t.after(async () => {
    await server.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.createLane({ slug: "alpha", name: "Alpha" });
  const run = (...args: string[]) => cli(["--socket", socketPath, "manager", ...args], undefined, runOstromCli, { env });
  for (const action of ["pause", "resume"]) {
    const paused = action === "pause";
    const expected = paused
      ? { slug: "alpha", paused: true, settled: true, pausedSlugs: ["alpha"] }
      : { slug: "alpha", paused: false, pausedSlugs: [] };
    const json = await run(action, "alpha", "--json");
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), expected);
    const plain = await run(action, "alpha");
    assert.deepEqual(plain, { code: 0, stderr: "", stdout: paused
      ? "Paused inbox routing for alpha. In-flight sends settled.\n" : "Resumed inbox routing for alpha.\n" });
    const missing = await run(action, "missing");
    assert.equal(missing.code, 1);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /lane missing not found/);
    const direct = await cli(["--db", dbPath, "manager", action, "alpha"], undefined, runOstromCli, { env });
    assert.equal(direct.code, 2);
    assert.equal(direct.stdout, "");
    assert.match(direct.stderr, /requires the platform daemon's Unix socket/);
  }
  assert.equal(existsSync(dbPath), false);
});

test("lane checkin and roster peers return the full roster unless limited", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-checkin-cli-"));
  const socketPath = join(directory, "api.sock");
  const store = PlatformStore.open(":memory:");
  const server = await startPlatformApiServer({ store, socketPath });
  t.after(async () => {
    await server.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  for (let index = 0; index < 24; index++) {
    store.createLane({ slug: `lane-${index}`, name: `Lane ${index} ${"x".repeat(1_024)}`, priorityRank: index });
  }

  const run = (...args: string[]) => cli(["--socket", socketPath, ...args]);
  const all = await run("--json", "lane", "checkin");
  assert.equal(all.code, 0, all.stderr);
  assert.equal(all.stderr, "");
  assert(Buffer.byteLength(all.stdout) > 20 * 1024);
  assert.deepEqual(JSON.parse(all.stdout).lanes.map(({ lane }: { lane: Lane }) => lane.slug),
    Array.from({ length: 24 }, (_, index) => `lane-${index}`));

  const limited = await run("--json", "lane", "checkin", "--limit", "2");
  assert.equal(limited.code, 0, limited.stderr);
  assert.deepEqual(JSON.parse(limited.stdout).lanes.map(({ lane }: { lane: Lane }) => lane.slug), ["lane-0", "lane-1"]);

  for (const args of [["roster", "peers"], ["--json", "roster", "peers"]]) {
    const peers = await run(...args);
    assert.equal(peers.code, 0, peers.stderr);
    assert.equal(peers.stderr, "");
    assert(Buffer.byteLength(peers.stdout) > 20 * 1024);
    assert.match(peers.stdout, /Lane 23 /);
  }

  const longSlug = (index: number) => `lane-${"a".repeat(52)}-${index}`;
  for (let index = 24; index < 224; index++) {
    store.createLane({ slug: longSlug(index), name: `Lane ${index}`, priorityRank: index });
  }
  const textCheckin = await run("lane", "checkin");
  assert.equal(textCheckin.code, 0, textCheckin.stderr);
  assert.equal(textCheckin.stderr, "");
  assert(Buffer.byteLength(textCheckin.stdout) > 20 * 1024);
  assert.match(textCheckin.stdout, /^lane-23\t/m);
  assert(textCheckin.stdout.includes(`\n${longSlug(223)}\t`));
});

test("roster snapshot CLI buffers exact bytes and bounds responses and time", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-roster-cli-"));
  const socket = join(directory, "api.sock");
  const exactBytes = Buffer.alloc(rosterSnapshotMaxBytes, 0xff);
  let mode: "success" | "unchanged" | "oversized" | "error" | "timeout" = "success";
  const server = createHttpServer((incoming, response) => {
    assert.equal(incoming.method, "GET");
    assert.equal(incoming.url, "/v1/roster/snapshot");
    if (mode === "unchanged") {
      assert.equal(incoming.headers["if-none-match"], 'W/"ostrom-roster-v1-7"');
      response.writeHead(304).end();
    } else if (mode === "error") {
      response.writeHead(500).end('{"error":"unavailable"}');
    } else if (mode === "oversized") {
      response.writeHead(200).write(exactBytes);
      response.end(Buffer.from([0]));
    } else if (mode === "timeout") {
      response.writeHead(200).write("partial response");
    } else {
      response.writeHead(200).end(exactBytes);
    }
  });
  server.listen(socket);
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  async function snapshot(...args: string[]) {
    const stdout: Buffer[] = [];
    let stderr = "";
    const code = await runPlatformCli(["--socket", socket, "roster", "snapshot", ...args], {
      env: {}, stdout: { write: (chunk) => {
        assert(Buffer.isBuffer(chunk));
        stdout.push(chunk);
      } }, stderr: { write: (line) => { stderr += line; } },
    });
    return { code, body: Buffer.concat(stdout), stderr };
  }
  assert.deepEqual(await snapshot(), { code: 0, body: exactBytes, stderr: "" });
  mode = "unchanged";
  assert.deepEqual(await snapshot("--if-none-match", 'W/"ostrom-roster-v1-7"'), { code: 3, body: Buffer.alloc(0), stderr: "" });
  for (const args of [["--invalid", "value"], ["--if-none-match"], ["--if-none-match="], ["extra"]]) {
    const result = await snapshot(...args);
    assert.equal(result.code, 2);
    assert.equal(result.body.length, 0);
    assert.match(result.stderr, /^[^\r\n]+\n$/);
  }
  for (const [failure, message] of [
    ["oversized", /exceeds 40960 bytes/], ["error", /HTTP 500/], ["timeout", /timed out|aborted/],
  ] as const) {
    mode = failure;
    const result = await snapshot();
    assert.equal(result.code, 1);
    assert.equal(result.body.length, 0);
    assert.match(result.stderr, message);
    assert.match(result.stderr, /^[^\r\n]+\n$/);
  }
});

test("adoption collect polls configured publications in posts-only and full socket collection", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-adoption-feeds-cli-"));
  const feedPath = join(directory, "feeds.json");
  const productPath = join(directory, "products.json");
  const url = "https://example.test/rss.xml";
  writeFileSync(feedPath, JSON.stringify({ rss: [{ slug: "blog", label: "Blog", url, lang: "en" }] }));
  writeFileSync(productPath, JSON.stringify({ products: [{ slug: "example", name: "Example", repository: "example-org/sdk" }] }));
  const env = { XDG_CONFIG_HOME: directory, XDG_RUNTIME_DIR: directory, XDG_STATE_HOME: directory };
  const store = PlatformStore.open(":memory:");
  let pulls = 0;
  const server = await startPlatformApiServer({
    store, env, socketPath: defaultPlatformSocketPath(env),
    adoptionFeedFetch: async (input) => {
      assert.equal(String(input), url);
      pulls++;
      return new Response(`<rss><channel><item><title>Release ${pulls}</title>
        <link>https://example.test/release</link></item></channel></rss>`);
    },
  });
  t.after(async () => {
    await server.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const command = ["--json", "adoption", "collect", "--now", "2026-11-30T04:10:00Z"];
  const posts = await cli([...command, "--posts-only", "--feeds-config", feedPath], undefined, runPlatformCli, {
    env: { ...env, OSTROM_ADOPTION_FEEDS_PATH: join(directory, "unused.json") },
  });
  assert.equal(posts.code, 0);
  assert.deepEqual(JSON.parse(posts.stdout).feedPublications, { publications: 1, failed: [] });
  assert.equal(store.readAdoptionSummary().publications[0]?.title, "Release 1");
  const full = await cli([...command, "--products-config", productPath], undefined, runPlatformCli, {
    env: { ...env, OSTROM_ADOPTION_FEEDS_PATH: feedPath, OSTROM_ADOPTION_TOKENS_JSON: "{}" },
  });
  assert.equal(full.code, 1, "GitHub collection has no configured token");
  assert.deepEqual(JSON.parse(full.stdout).feedPublications, { publications: 1, failed: [] });
  assert.equal(store.readAdoptionSummary().publications[0]?.title, "Release 2");
  await cli([...command, "--pages-only", "--feeds-config", feedPath], undefined, runPlatformCli, { env });
  assert.equal(pulls, 2);
});

test("Semon sync validates dry-run locally and defaults to the platform socket", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-cli-"));
  const { tokenFile } = semonFixtureToken(directory);
  const db = join(directory, "platform.sqlite");
  const env = { XDG_RUNTIME_DIR: directory, XDG_STATE_HOME: directory, OSTROM_REMOTE: "fixture-target" };
  const store = PlatformStore.open(":memory:");
  const endpoint = "/api/analytics/spend";
  let requests = 0;
  let status = 200;
  const server = await startPlatformApiServer({ store, env, socketPath: defaultPlatformSocketPath(env), semonFetch: async (input) => {
    assert.equal(new URL(String(input)).pathname, endpoint);
    requests++;
    return status === 200 ? Response.json(semonSpendFixture()) : new Response(null, { status });
  } });
  t.after(async () => {
    try {
      await server.close();
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const run = (...args: string[]) => cli(["--json", ...args], undefined, runOstromCli, {
    env, fetcher: async () => assert.fail("CLI must use the socket"), ssh: () => assert.fail("CLI must stay local"),
  });
  const sync = ["semon", "sync", "--base-url", semonFixtureUrl, "--token-file", relative(process.cwd(), tokenFile), "--endpoints", "spend"];
  const dry = await run("--db", db, ...sync, "--dry-run");
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(JSON.parse(dry.stdout), { dryRun: true, endpoints: ["spend"] });
  assert.equal(existsSync(db), false);
  assert.equal(requests, 0);
  chmodSync(tokenFile, 0o644);
  const looseMode = await run(...sync, "--dry-run");
  assert.notEqual(looseMode.code, 0);
  assert.match(looseMode.stderr, /mode 0600/);
  chmodSync(tokenFile, 0o600);
  const synced = await run(...sync);
  assert.equal(synced.code, 0, synced.stderr);
  assert.equal(JSON.parse(synced.stdout).paritySamples, 1);
  assert.equal(requests, 1);
  const parity = await run("semon", "parity", "--kind", "spend", "--limit", "1");
  assert.equal(parity.code, 0, parity.stderr);
  assert.deepEqual(JSON.parse(parity.stdout)[0].nativeValue, { today: null, "24h": null });
  status = 503;
  const upstreamFailure = await run(...sync);
  assert.notEqual(upstreamFailure.code, 0);
  assert.equal(upstreamFailure.stdout, "");
  assert.match(upstreamFailure.stderr, /\/api\/analytics\/spend: upstream HTTP 503/);
  assert.equal(store.listSemonParitySamples().length, 1);
  assert.notEqual((await run(...sync, "--token", "unused")).code, 0);
});

test("Semon parity is available over the existing remote read transport", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-parity-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, "remote.json");
  writeFileSync(config, JSON.stringify({ remoteCli: "/fixture/ostrom-platform" }));
  const result = await cli(["--json", "semon", "parity", "--kind", "owner_interactions", "--limit", "2"], undefined, runOstromCli, {
    env: { XDG_RUNTIME_DIR: directory, OSTROM_GOAL_CONFIG: config, OSTROM_REMOTE: "fixture-target" },
    ssh: (args: string[]) => {
      assert.equal(args.at(-1), "'/fixture/ostrom-platform' '--json' 'semon' 'parity' '--kind' 'owner_interactions' '--limit' '2'");
      return { pid: 0, signal: null, output: [], status: 0, stdout: "[]\n", stderr: "" };
    },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
});

test("decision outbox commands validate their own options without connecting to the platform", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-outbox-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run: typeof runOstromCli = (args, io) => runOstromCli(args, {
    ...io, env: { XDG_CONFIG_HOME: directory }, ssh: () => assert.fail("outbox commands must run locally"),
  });
  for (const [option, value] of [["--callback-port", "65536"], ["--timeout-sec", "0"], ["--t3-token-path", ""]] as const) {
    const result = await cli(["decision", "outbox-auth", option, value], undefined, run);
    assert.equal(result.code, 2);
    assert.match(result.stderr, new RegExp(option));
    assert.equal(result.stdout, "");
  }
  const result = await cli(["decision", "outbox-revoke", "--json"], undefined, run);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), { revoked: false });
  assert.equal(existsSync(join(directory, "ostrom")), false);
});

test("remote decision writes use caller attribution while decision answer stays local", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-remote-decision-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, "remote.json");
  writeFileSync(config, JSON.stringify({ remoteCli: "/fixture/ostrom-platform" }));
  const env = { XDG_RUNTIME_DIR: directory, OSTROM_GOAL_CONFIG: config, OSTROM_REMOTE: "fixture-target",
    T3CODE_THREAD_ID: "thread-1" };
  const calls: string[][] = [];
  const inputs: string[] = [];
  const ssh = (args: string[], input: string) => {
    calls.push(args);
    inputs.push(input);
    return { pid: 0, signal: null, output: [], status: 0, stdout: "{}\n", stderr: "" };
  };
  const run = (args: string[]) => cli(args, undefined, runOstromCli, { env, ssh });
  const create = await run(["--json", "decision", "create", "--title", "Fixture", "--authority", "owner",
    "--urgency", "digest", "--category", "release", "--recommendation", "Proceed"]);
  assert.equal(create.code, 0, create.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.at(-1), "'/fixture/ostrom-platform' '--json' 'decision-self' '--stdin-json'");
  assert.deepEqual(JSON.parse(inputs[0]!), { action: "create", callerThread: "thread-1", title: "Fixture", authority: "owner",
    category: "release", urgency: "digest", recommendation: "Proceed" });

  const resolve = await run(["--json", "decision", "resolve", "fixture-id", "--note", "No longer needed"]);
  assert.equal(resolve.code, 0, resolve.stderr);
  assert.equal(calls[1]?.at(-1), "'/fixture/ostrom-platform' '--json' 'decision-self' '--stdin-json'");
  assert.deepEqual(JSON.parse(inputs[1]!), { action: "resolve", id: "fixture-id", callerThread: "thread-1",
    status: "resolved", note: "No longer needed" });

  for (const args of [
    ["decision", "answer", "fixture-id", "--status", "approved", "--by", "owner", "--answer", "Proceed"],
    ["decision", "supersede", "fixture-id", "--by-decision", "next-id", "--by", "owner"],
  ]) {
    const result = await run(args);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /ENOENT/);
    assert.equal(calls.length, 2);
  }
  const noThread = await cli(["decision", "create", "--title", "Fixture", "--authority", "owner", "--urgency", "digest",
    "--category", "release", "--recommendation", "Proceed"], undefined, runOstromCli,
  { env: { ...env, T3CODE_THREAD_ID: "" }, ssh });
  assert.equal(noThread.code, 2);
  assert.match(noThread.stderr, /T3CODE_THREAD_ID/);
  assert.equal(calls.length, 2);
});

test("decision-self stdin JSON preserves SSH caller attribution and rejects a mismatched session", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-decision-self-stdin-"));
  const db = join(directory, "platform.sqlite");
  const store = PlatformStore.open(db);
  const owner = store.upsertAgent({ id: "ssh-owner", role: "manager", connectorKind: "t3", hostId: "east",
    externalRef: "thread-ssh", label: "Manager", status: "active" });
  store.createLane({ slug: "ssh-lane", name: "SSH lane", ownerAgentId: owner.id });
  store.close();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const request = JSON.stringify({ action: "create", callerThread: "thread-ssh", title: "SSH decision", authority: "owner",
    category: "release", urgency: "digest", recommendation: "Proceed" });
  const received = await cli(["--db", db, "--json", "decision-self", "--stdin-json"], request, runPlatformCli, { env: {} });
  assert.equal(received.code, 0, received.stderr);
  assert.equal(JSON.parse(received.stdout).requestedBy, "thread-ssh");
  const mismatch = await cli(["--db", db, "--json", "decision-self", "--stdin-json"], request,
    runPlatformCli, { env: { T3CODE_THREAD_ID: "different-thread" } });
  assert.equal(mismatch.code, 2);
  assert.match(mismatch.stderr, /must match T3CODE_THREAD_ID/);
});

for (const transport of ["socket", "http"] as const) {
  test(`checkpoint list --ref rejects responses from an older daemon over ${transport}`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "ostrom-checkpoint-cli-"));
    const socket = join(directory, "api.sock");
    const tokenFile = join(directory, "api.token");
    const checkpoint: LaneCheckpoint = {
      id: "fixture-checkpoint", laneId: "fixture-lane", laneSlug: "fixture", laneName: "Fixture",
      kind: "status", summary: "Requested checkpoint", ownerLine: null, evidence: null,
      refId: "run:12", actorThread: "fixture-thread", createdAt: "2026-11-27T04:00:00Z",
    };
    const unrelated = { ...checkpoint, id: "unrelated", refId: "run:120", summary: "Unrelated checkpoint" };
    const { refId: _refId, ...missingRef } = unrelated;
    let body: unknown = [unrelated, checkpoint];
    const requests: Array<string | undefined> = [];
    const server = createHttpServer((incoming, response) => {
      requests.push(incoming.url);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    t.after(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      rmSync(directory, { recursive: true, force: true });
    });
    if (transport === "socket") server.listen(socket);
    else server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address);
    writeFileSync(tokenFile, "fixture-token\n", { mode: 0o600 });
    const prefix = typeof address === "string" ? ["--socket", address]
      : ["--api-url", `http://127.0.0.1:${address.port}`, "--token-file", tokenFile];
    const run = (...args: string[]) => cli([...prefix, "checkpoint", "list", "--limit", "2", ...args],
      undefined, runOstromCli, { env: {} });

    const unfiltered = await run("--json");
    assert.equal(unfiltered.code, 0, unfiltered.stderr);
    assert.deepEqual(JSON.parse(unfiltered.stdout), body);
    assert.deepEqual(requests.splice(0), ["/v1/checkpoints?limit=2"]);

    for (const invalid of [
      [unrelated, checkpoint], [missingRef], [{ refId: checkpoint.refId }], [null], { checkpoints: [checkpoint] },
    ]) {
      body = invalid;
      const result = await run("--ref", "run:12");
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /Upgrade the Ostrom platform daemon.*checkpoint list --ref/);
      assert.doesNotMatch(result.stderr, /Unrelated checkpoint|run:120/);
      assert.deepEqual(requests.splice(0), ["/v1/checkpoints?ref=run%3A12&limit=2"]);
    }

    const extended = { ...checkpoint, id: "extended", evidence: [true, { ready: null }], extra: true };
    for (const valid of [[checkpoint, extended], []]) {
      body = valid;
      const result = await run("--ref", "run:12", "--json");
      assert.deepEqual(result, { code: 0, stdout: `${JSON.stringify(valid)}\n`, stderr: "" });
      assert.deepEqual(requests.splice(0), ["/v1/checkpoints?ref=run%3A12&limit=2"]);
    }
  });
}

for (const transport of ["db", "socket", "ssh"]) {
  test(`checkpoint and announcement commands roundtrip over ${transport}`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "ostrom-lane-feeds-"));
    const db = join(directory, "platform.sqlite");
    const socketPath = join(directory, "api.sock");
    const config = join(directory, "remote.json");
    const store = PlatformStore.open(db);
    for (const slug of ["author", "reader"]) {
      const owner = store.upsertAgent({ id: `${slug}-owner`, role: "manager", connectorKind: "t3", hostId: "east",
        externalRef: `env-a/thread-${slug}`, label: "Manager", status: "active" });
      store.createLane({ slug, name: slug, ownerAgentId: owner.id });
    }
    const multiOwner = store.upsertAgent({ id: "multi-owner", role: "manager", connectorKind: "t3", hostId: "east",
      externalRef: "thread-multi", label: "Multi lane manager", status: "active" });
    store.createLane({ slug: "lane-a", name: "Lane A", ownerAgentId: multiOwner.id });
    store.createLane({ slug: "lane-b", name: "Lane B", ownerAgentId: multiOwner.id });
    const server = transport === "socket" ? await startPlatformApiServer({ store, socketPath }) : undefined;
    t.after(async () => {
      try {
        await server?.close();
      } finally {
        store.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });
    writeFileSync(config, JSON.stringify({ remoteCli: "ostrom-platform" }));
    const env = { XDG_RUNTIME_DIR: directory, OSTROM_GOAL_CONFIG: config, OSTROM_REMOTE: "fixture-target" };
    const prefix = transport === "db" ? ["--db", db] : transport === "socket" ? ["--socket", socketPath] : [];
    const sent: string[] = [];
    const ssh = (args: string[], input: string) => {
      assert.equal(transport, "ssh");
      assert.equal(args.at(-2), "fixture-target");
      let invocation = args.at(-1)!;
      const remoteEnv: NodeJS.ProcessEnv = {};
      if (sent.length === 0) {
        const identityPrefix = "T3CODE_THREAD_ID='thread-author' T3CODE_ENVIRONMENT_ID='env-a' ";
        assert(invocation.startsWith(identityPrefix));
        invocation = invocation.slice(identityPrefix.length);
        remoteEnv.T3CODE_THREAD_ID = "thread-author";
        remoteEnv.T3CODE_ENVIRONMENT_ID = "env-a";
      }
      const words = [...invocation.matchAll(/'([^']*)'/g)].map(([, word]) => word!);
      assert.equal(words.shift(), "ostrom-platform");
      sent.push(words.join(" "));
      return spawnSync(process.execPath, [
        fileURLToPath(new URL("./cli.ts", import.meta.url)), "--db", db, ...words,
      ], { input, encoding: "utf8", env: remoteEnv });
    };
    const invoke = (callerThread: string, ...args: string[]) => cli([...prefix, "--json", ...args], undefined, runOstromCli,
      { env: { ...env, T3CODE_THREAD_ID: callerThread,
        T3CODE_ENVIRONMENT_ID: callerThread === "thread-author" ? "env-a" : undefined }, ssh });
    const run = async <T>(callerThread: string, ...args: string[]): Promise<T> => {
      const result = await invoke(callerThread, ...args);
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout) as T;
    };
    const checkpoint = await run<LaneCheckpoint>("thread-author", "checkpoint", "add", "--kind", "status",
      "--summary", "It's ready", "--evidence", '{"ready":true}', "--ref", "run:12");
    assert.equal(checkpoint.actorThread, "thread-author");
    assert.equal(checkpoint.summary, "It's ready");
    assert.deepEqual(checkpoint.evidence, { ready: true });
    assert.equal(checkpoint.refId, "run:12");
    assert.deepEqual(await run("thread-reader", "checkpoint", "list", "--ref", "run:12"), [checkpoint]);
    assert.deepEqual(await run("", "checkpoint", "list", "--ref=run:1"), []);
    for (const flags of [["--ref"], ["--ref="], ["--ref", " "]]) {
      const invalid = await invoke("thread-reader", "checkpoint", "list", ...flags);
      assert.equal(invalid.code, 2);
      assert.match(invalid.stderr, /--ref requires/);
    }
    assert.notEqual((await invoke("thread-multi", "checkpoint", "add", "--kind", "status", "--summary", "Ready")).code, 0);
    const selectedCheckpoint = await run<LaneCheckpoint>("thread-multi", "checkpoint", "add", "--lane", "lane-a",
      "--kind", "status", "--summary", "Selected lane");
    assert.equal(selectedCheckpoint.laneSlug, "lane-a");
    assert.equal(selectedCheckpoint.actorThread, "thread-multi");
    const shipment = ["checkpoint", "add", "--lane", "lane-a", "--kind", "shipped", "--summary", "Merged the report changes"];
    const missingLine = await invoke("thread-multi", ...shipment);
    assert.notEqual(missingLine.code, 0);
    assert.match(missingLine.stdout + missingLine.stderr, /--owner-line.*15 words/);
    const ownerLine = "Tolmap: smoother zoom on phones, speed not yet verified.";
    const shipped = await run<LaneCheckpoint>("thread-multi", ...shipment, "--owner-line", ownerLine);
    assert.equal(shipped.ownerLine, ownerLine);
    assert.equal(store.getCheckpoint(shipped.id)?.ownerLine, ownerLine);
    assert.deepEqual(await run("thread-reader", "checkpoint", "list", "--lane", "author", "--kind", "status",
      "--since", checkpoint.createdAt, "--limit", "1"), [checkpoint]);
    assert.deepEqual(await run("thread-reader", "checkpoint", "show", checkpoint.id),
      { ...checkpoint, pullRequestUrl: null });
    const missing = await invoke("thread-reader", "checkpoint", "show", "chk_missing");
    assert.equal(missing.code, 1);
    assert.equal(missing.stdout, "");
    const error = JSON.parse(missing.stderr);
    assert.equal(error.code, "not_found");
    assert.equal(error.error, "Checkpoint not found");
    for (const operands of [[], [checkpoint.id, "extra"], ["--id", checkpoint.id]]) {
      const malformed = await invoke("thread-reader", "checkpoint", "show", ...operands);
      assert.equal(malformed.code, 2);
      assert.equal(JSON.parse(malformed.stderr).code, "invalid_usage");
    }
    const announcement = await run<Announcement>("thread-author", "announcement", "create", "--title", "Plan", "--body",
      "The plan is ready", "--lanes", "author,reader", "--priority", "action", "--evidence", '{"revision":2}',
      "--expires-at", "2099-11-27T04:00:00Z");
    assert.equal(announcement.authorThread, "thread-author");
    assert.equal(announcement.readByCaller, true);
    assert.equal(announcement.priority, "action");
    assert.equal(announcement.expiresAt, "2099-11-27T04:00:00.000Z");
    assert.deepEqual(announcement.evidence, { revision: 2 });
    assert.deepEqual(await run("thread-author", "announcement", "list", "--unread"), []);
    assert.deepEqual(await run("thread-reader", "announcement", "list", "--unread", "--limit", "1"),
      [{ ...announcement, readByCaller: false }]);
    const read = await run<Announcement>("thread-reader", "announcement", "read", announcement.id);
    assert.equal(read.readByCaller, true);
    assert.deepEqual(read.readByLaneSlugs, ["author", "reader"]);
    assert.deepEqual(await run("", "announcement", "list", "--lane", "reader", "--unread", "--include-expired"), []);
    assert.equal((await invoke("", "announcement", "list", "--unread")).code, 2);
    assert.equal((await invoke("", "checkpoint", "add", "--kind", "status", "--summary", "Ready")).code, 2);
    if (transport === "ssh") {
      assert.deepEqual(sent, [
        "--json checkpoint-self --stdin-json",
        "--json checkpoint list --ref run:12",
        "--json checkpoint list --ref=run:1",
        "--json checkpoint-self --stdin-json",
        "--json checkpoint-self --stdin-json",
        "--json checkpoint-self --stdin-json",
        "--json checkpoint-self --stdin-json",
        `--json checkpoint list --lane author --kind status --since ${checkpoint.createdAt} --limit 1`,
        `--json checkpoint show ${checkpoint.id}`,
        "--json checkpoint show chk_missing",
        "--json announcement-self --stdin-json",
        "--json announcement-self --stdin-json",
        "--json announcement-self --stdin-json",
        "--json announcement-self --stdin-json",
        "--json announcement list --lane reader --unread --include-expired",
      ]);
    }
  });
}

test("checkpoint list filters by lane before limiting, newest first", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-checkpoint-list-"));
  const socketPath = join(directory, "api.sock");
  let now = "2026-11-27T04:00:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => now });
  const server = await startPlatformApiServer({ store, socketPath });
  t.after(async () => {
    try {
      await server.close();
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  for (const slug of ["author", "other"]) {
    const owner = store.upsertAgent({ id: `${slug}-owner`, role: "manager", connectorKind: "t3", hostId: "east",
      externalRef: `thread-${slug}`, label: "Manager", status: "active" });
    store.createLane({ slug, name: slug, ownerAgentId: owner.id });
  }
  const checkpoints = Array.from({ length: 21 }, (_, index) => {
    now = new Date(Date.UTC(2026, 10, 27, 4, index)).toISOString();
    return store.addCheckpointAsOwner("thread-author", { kind: "status", summary: `Update ${index}` });
  }).reverse();
  now = "2026-11-27T05:00:00.000Z";
  const other = store.addCheckpointAsOwner("thread-other", { kind: "status", summary: "Newer update" });
  const list = async (...args: string[]) => {
    const result = await cli(["--socket", socketPath, "--json", "checkpoint", "list", ...args], undefined, runOstromCli, { env: {} });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(await list("--limit", "1"), [other]);
  assert.deepEqual(await list("--lane", "author", "--limit", "2"), checkpoints.slice(0, 2));
  assert.deepEqual(await list("--lane", "author"), checkpoints.slice(0, 20));
  assert.deepEqual(await list("--lane=author", "--limit=30"), checkpoints);
});

test("lane-feed stdin commands reject a caller that differs from the session", async () => {
  for (const command of ["checkpoint-self", "announcement-self"]) {
    const result = await cli(["--json", command, "--stdin-json"], JSON.stringify({ callerThread: "different-thread" }),
      runPlatformCli, { env: { T3CODE_THREAD_ID: "thread-owner" } });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /must match T3CODE_THREAD_ID/);
  }
});

for (const transport of ["db", "socket"]) {
  test(`CLI uses --${transport} for the complete decision and registry flow`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "ostrom-cli-"));
    const dbPath = join(directory, "platform.sqlite");
    const socketPath = join(directory, "api.sock");
    const store = PlatformStore.open(dbPath);
    const server = transport === "socket" ? await startPlatformApiServer({ store, socketPath }) : null;
    t.after(async () => {
      try {
        await server?.close();
      } finally {
        store.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });
    const global = [`--${transport}`, transport === "db" ? dbPath : socketPath];
    const run = (...args: string[]) => cli([...global, ...args, "--json"], undefined, runPlatformCli,
      { env: { T3CODE_ENVIRONMENT_ID: "fixture", T3CODE_THREAD_ID: "platform-owner" } });
    const call = async <T>(...args: string[]): Promise<T> => {
      const result = await run(...args);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr, "");
      return JSON.parse(result.stdout) as T;
    };
    const verify = async (id: string, status: DecisionVerification["status"], code: number) => {
      const result = await run("decision", "verify", id);
      assert.equal(result.code, code, result.stderr);
      assert.equal(result.stderr, "");
      const output = JSON.parse(result.stdout) as DecisionVerification;
      assert.equal(output.valid, code === 0);
      assert.equal(output.status, status);
    };

    const ownerId = t3AgentId("fixture", "fixture", "platform-owner");
    const owner = store.upsertAgent({ id: ownerId, role: "manager", connectorKind: "t3", hostId: "fixture",
      externalRef: "fixture/platform-owner", label: "Platform manager", status: "active" });
    const lane = await call<Lane>("lane", "create", "--slug", "platform", "--name", "Platform", "--priority", "2",
      "--owner-agent", owner.id);
    assert.equal(lane.priorityRank, 2);
    assert.deepEqual(await call<Lane[]>("lane", "list"), [lane]);
    const create = (title: string, category: Decision["category"] = "weekly_plan",
      authority: Decision["authority"] = "owner") => call<Decision>("decision", "create",
      "--title", title, "--authority", authority, "--urgency", "blocking_today", "--category", category,
      "--recommendation", "Proceed", "--requested-by", "manager", "--lane", "platform",
      "--evidence", '{"count":2}', "--options", '["Proceed", "Wait"]');
    const pending = await create("Approve the plan", "weekly_plan", "chief_pm");
    assert.equal(pending.laneId, lane.id);
    assert.deepEqual(pending.evidence, { count: 2 });
    assert.deepEqual(pending.options, ["Proceed", "Wait"]);
    assert.deepEqual(await call<Decision>("decision", "show", pending.id), pending);
    assert.deepEqual(await call<Decision[]>("decision", "list", "--status", "pending", "--authority", "chief_pm",
      "--urgency", "blocking_today", "--lane", "platform"), [pending]);
    await verify(pending.id, "pending", 1);
    await verify("missing", "not_found", 1);

    const setGoal = ["goal", "set", "platform", "--statement", "Ship two releases.", "--metric", "Releases",
      "--target", "2", "--current", "0", "--unit", "releases", "--week", "2026-11-23", "--plan", '["Test","Ship"]',
      "--approved-decision", pending.id, "--metric-source", "github:merged_prs:onsager-ai/ostrom"];
    const denied = await run(...setGoal);
    assert.equal(denied.code, 1);
    assert.match(denied.stderr, /must be approved/);

    const approved = await call<Decision>("decision", "answer", pending.id, "--status", "approved", "--by", "owner",
      "--answer", '{"allowed":true}', "--rationale", "Reviewed");
    assert.deepEqual(approved.answer, { allowed: true });
    await verify(pending.id, "approved", 0);
    const goal = await call<Goal>(...setGoal);
    assert.equal(goal.metricTarget, 2);
    assert.equal(goal.metricSource, "github:merged_prs:onsager-ai/ostrom");
    assert.equal(goal.metricCurrent, 0);
    assert.equal(goal.metricUnit, "releases");
    assert.equal(goal.approvedDecisionId, pending.id);
    assert.deepEqual(goal.weeklyPlan, ["Test", "Ship"]);
    assert.deepEqual(await call("lane", "show", "platform"), { ...lane, goal });

    const replacement = await create("Replace the plan");
    const superseded = await call<Decision>("decision", "supersede", pending.id, "--by-decision", replacement.id,
      "--by", "manager", "--rationale", "Changed scope");
    assert.deepEqual(superseded, { ...approved, status: "superseded", supersededById: replacement.id, followUpGoalId: goal.id, followUpGoalStatus: "active" });
    await verify(pending.id, "superseded", 1);
    const rejected = await call<Decision>("decision", "answer", replacement.id, "--status", "rejected", "--by", "owner",
      "--answer", "Please revise");
    assert.equal(rejected.answer, "Please revise");
    await verify(replacement.id, "rejected", 1);
    const expired = await create("Expired approval");
    store.expireDecision(expired.id, { actor: "manager" });
    await verify(expired.id, "expired", 1);
    assert.equal((await run("decision", "answer", replacement.id, "--status", "approved", "--by", "owner", "--answer", "OK")).code, 1);

    const ownerAction = await create("Approve a new campaign", "owner_action");
    assert.equal(ownerAction.category, "owner_action");
    await verify(ownerAction.id, "pending", 1);
    const refused = await run("decision", "answer", ownerAction.id, "--status", "approved", "--by", "owner", "--answer", "Proceed");
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /Owner approval requires verified M4 confirmation/);
    await verify(ownerAction.id, "pending", 1);
    const ownerActor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
    const decisionOwner = verifyDecisionOwner(ownerActor,
      createServerWritePolicyConfig({ ownerSub: ownerActor.sub, ownerEmails: [ownerActor.email] }));
    const retractedDecision = store.createDecision({ title: "Retracted decision", authority: "owner", category: "release",
      urgency: "digest", recommendation: "Proceed", requestedBy: "fixture-team" });
    const approveToken = store.issueOwnerDecisionChallenge(retractedDecision.id, "approve", decisionOwner).confirmationToken;
    store.recordOwnerDecision(retractedDecision.id, "approve", decisionOwner, approveToken, null, "https://dashboard.example.test");
    const retractToken = store.issueOwnerDecisionChallenge(retractedDecision.id, "retract", decisionOwner).confirmationToken;
    store.recordOwnerDecision(retractedDecision.id, "retract", decisionOwner, retractToken, null, "https://dashboard.example.test");
    await verify(retractedDecision.id, "retracted", 1);

    assert.equal((await call<PolicyRule[]>("policy", "list")).length, 12);
    const budget = await call("budget", "set", "--scope", "lane", "--scope-id", lane.id,
      "--period", "weekly", "--cap-usd", "10", "--warn-pct", "85");
    assert.deepEqual(await call("budget", "list"), [budget]);
    const agentId = JSON.stringify(["t3", "east", "env-1", "thread-1"]);
    store.upsertAgent({ id: agentId, role: "worker", connectorKind: "t3", hostId: "east", externalRef: "thread-1",
      label: "Worker", status: "active" });
    const forbiddenOwnerUpdate = await run("lane", "update", "platform", "--owner-agent", agentId);
    assert.equal(forbiddenOwnerUpdate.code, 1);
    assert.match(forbiddenOwnerUpdate.stderr, /ostrom lane move/);
    const updated = await call<Lane>("lane", "update", "platform", "--status", "paused");
    assert.deepEqual(updated, { ...lane, status: "paused", updatedAt: updated.updatedAt });
    assert.deepEqual(await call("lane", "show", "platform"), { ...updated, goal });
    const reprioritized = await call<Lane>("lane", "update", "platform", "--priority", "0", "--name", "Platform Work");
    assert.deepEqual(reprioritized, { ...updated, name: "Platform Work", priorityRank: 0, updatedAt: reprioritized.updatedAt });
    assert.match((await run("lane", "update", "missing", "--status", "archived")).stderr, /lane missing not found/);
    const runId = JSON.stringify([agentId, "run-1"]);
    store.upsertRun({ id: runId, agentId, connectorKind: "t3", hostId: "east", externalRunRef: "run-1", status: "completed" });
    assert.equal((await call<{ semonSessionUid: string }>("run", "link-semon", runId, "--session-uid", "uid-1")).semonSessionUid, "uid-1");
    assert.notEqual((await run("run", "link-semon", runId, "--session-uid", "bad uid")).code, 0);
    assert.notEqual((await run("run", "link-semon", "missing", "--session-uid", "uid-1")).code, 0);
    await call("budget", "set", "--scope", "agent", "--scope-id", agentId,
      "--period", "weekly", "--cap-usd", "10", "--warn-pct", "85");
    const spend = await call<{ status: string; billedUsd: number | null }>("spend", "summary",
      "--scope", "lane", "--scope-id", lane.id);
    assert.equal(spend.status, "unavailable");
    assert.equal(spend.billedUsd, null);
    const rollup: SpendRollup = {
      scopeKind: "team", scopeId: null, period: "daily", source: "semon", since: "2026-11-27T00:00:00.000Z",
      until: "2026-11-27T13:00:00.000Z", observedAt: "2026-11-27T13:00:00.000Z", snapshotId: "generation", asOf: null,
      usdEst: 9, preferredUsd: 9, sourceReportedUsd: null, billedUsd: null, coverage: "partial",
      sessionCount: 1, unpricedCount: 2, incompleteCount: 2,
    };
    assert.deepEqual(await call("spend", "record-rollup", "--rollup", JSON.stringify(rollup)), rollup);
    const batch = [{ ...rollup, usdEst: 10, preferredUsd: 10 }, { ...rollup, period: "monthly", since: "2026-11-01T00:00:00.000Z" }];
    assert.deepEqual(await call("spend", "record-rollup", "--rollup", JSON.stringify(batch)), batch);
    assert.deepEqual(store.getSpendRollup(rollup, rollup.since), batch[0]);
    assert.equal((await run("spend", "record-rollup", "--rollup", "{bad")).code, 2);
    assert.equal(await call("spend", "pricing-pilot"), null);
    assert.equal((await run("spend", "record-pricing-pilot")).code, 2);
    const recordedPilot = await cli([...global, "spend", "record-pricing-pilot", "--stdin-json", "--json"],
      JSON.stringify(semonPricingPilot));
    assert.equal(recordedPilot.code, 0, recordedPilot.stderr);
    assert.deepEqual(JSON.parse(recordedPilot.stdout), semonPricingPilot);
    assert.deepEqual(await call("spend", "pricing-pilot"), semonPricingPilot);
    assert.notEqual((await run("spend", "summary", "--scope-id", "../unsafe")).code, 0);
    assert.notEqual((await run("spend", "summary", "--period", "yearly")).code, 0);
    assert.notEqual((await run("budget", "set", "--scope", "team", "--period", "weekly",
      "--cap-usd", "10", "--warn-pct", "101")).code, 0);
    const friction = await call<FrictionEntry>("friction", "add", "--kind", "owner_intervention", "--summary", "Clarified scope",
      "--lane", "platform", "--rule", "authority_routing");
    assert.equal(friction.laneId, lane.id);
    assert.deepEqual(await call("friction", "list", "--status", "open"), [friction]);
    const retro = await call<FrictionEntry>("friction", "add", "--kind", "retro_action", "--summary", "Simplify CI",
      "--due-date", "2026-12-11", "--retro-date", "2026-12-04");
    assert.equal(retro.dueDate, "2026-12-11");
    assert.equal(retro.retroDate, "2026-12-04");
    assert.deepEqual(await call("friction", "list", "--kind", "retro_action"), [retro]);
    for (const status of ["kept", "reverted", "open"]) {
      assert.deepEqual(await call("friction", "update", retro.id, "--status", status), { ...retro, status });
    }
    assert.deepEqual(await call("friction", "update", friction.id, "--kind", "retro_action", "--summary", "Write down scope",
      "--due-date", "2026-12-12", "--retro-date", "2026-12-04"),
    { ...friction, kind: "retro_action", summary: "Write down scope", dueDate: "2026-12-12", retroDate: "2026-12-04" });
    assert.equal((await run("friction", "update", retro.id, "--status", "selected")).code, 2);
    assert.equal((await run("friction", "update", retro.id)).code, 2);
    assert.equal((await run("friction", "update", "--status", "kept")).code, 2);
    assert.equal((await run("lane", "list", "--status", "open")).code, 2);
    assert.equal((await run("goal", "set", "platform", "--statement", "Goal", "--metric", "Count", "--target", "NaN")).code, 2);
    assert.equal((await run("goal", "complete", "platform", "--current", "NaN")).code, 2);
    const completed = await call<Goal>("goal", "complete", "platform", "--week", goal.weekStart, "--current", "2");
    assert.ok(completed.completedAt);
    assert.deepEqual(completed, { ...goal, completedAt: completed.completedAt, updatedAt: completed.completedAt, metricCurrent: 2 });
    assert.deepEqual(await call("lane", "show", "platform"), { ...reprioritized, goal: completed });
    assert.notEqual((await run("goal", "complete", "platform")).code, 0);

    const goalSelf = ["goal-self", "set", "platform", "--statement", "Ship the next release", "--metric", "Releases", "--target", "1"];
    assert.equal((await run(...goalSelf)).code, 2);
    assert.equal((await run(...goalSelf, "--thread", "another-thread")).code, 1);
    assert.equal((await run("goal-self", "complete", "missing", "--thread", "platform-owner")).code, 1);
    assert.deepEqual(await call<GoalAuditEvent[]>("goal", "audit"), []);
    type OwnerResult = { goal: Goal; audit: GoalAuditEvent };
    const set = await call<OwnerResult>(...goalSelf, "--thread", "platform-owner", "--week", goal.weekStart);
    assert.equal(set.audit.action, "set");
    const selfCompleted = await call<OwnerResult>("goal-self", "complete", "platform", "--thread", "platform-owner", "--current", "1");
    assert.equal(selfCompleted.goal.id, set.goal.id);
    assert.equal(selfCompleted.audit.callerThread, "platform-owner");
    const stdin = (input: string) => cli([...global, "--json", "goal-self", "--stdin-json"], input);
    assert.equal((await stdin("{broken")).code, 2);
    assert.equal((await stdin(JSON.stringify({ action: "delete", slug: "platform", callerThread: "platform-owner" }))).code, 2);
    const stdinResult = await stdin(JSON.stringify({ action: "set", slug: "platform", callerThread: "platform-owner",
      statement: "Test the next release", metricName: "Releases", metricTarget: 3, weekStart: goal.weekStart }));
    assert.equal(stdinResult.code, 0, stdinResult.stderr);
    const stdinSet = JSON.parse(stdinResult.stdout) as OwnerResult;
    assert.equal(stdinSet.goal.statement, "Test the next release");
    assert.deepEqual(await call<GoalAuditEvent[]>("goal", "audit", "--lane", "platform"),
      [stdinSet.audit, selfCompleted.audit, set.audit]);

    const reminderStdin = (input: string) => cli([...global, "reminder", "sync", "--stdin-json", "--json"], input);
    assert.equal((await run("reminder", "sync")).code, 2);
    assert.equal((await reminderStdin("{broken")).code, 2);
    const reminderResult = await reminderStdin(JSON.stringify({
      source: "check-in", reminders: [{ key: "review", summary: "Review the notes", laneSlug: "platform" }],
    }));
    assert.equal(reminderResult.code, 0, reminderResult.stderr);
    const synced = JSON.parse(reminderResult.stdout) as ReturnType<PlatformStore["syncDigestReminders"]>;
    assert.equal(synced.source, "check-in");
    assert.equal(synced.resolvedCount, 0);
    assert.equal(synced.reminders[0]?.laneId, lane.id);
    assert.equal(synced.reminders[0]?.summary, "Review the notes");
    assert.deepEqual(await call("reminder", "list"), synced.reminders);
    assert.deepEqual(await call("reminder", "list", "--source", "check-in"), synced.reminders);
    assert.deepEqual(await call("reminder", "list", "--source", "other"), []);

    const perception = await call<Lane>("lane", "set", "fixture-perception", "--name", "Fixture perception",
      "--role", "perception", "--owner-host", "fixture-host", "--owner-env-id", "fixture-env", "--owner-thread-id", "fixture-perception-thread");
    assert.equal(perception.role, "perception");
    assert.deepEqual(await call("lane", "show", perception.slug), { ...perception, goal: null });
    assert.ok(perception.ownerAgentId);
    assert.equal(store.getAgent(perception.ownerAgentId)?.role, "manager");

    const memory = await call<Lane>("lane", "create", "--slug", "fixture-memory", "--name", "Fixture memory", "--role", "memory");
    assert.equal(memory.role, "memory");
    assert.deepEqual(await call("lane", "show", memory.slug), { ...memory, goal: null });
    const manual = await call<Goal>("goal", "set", memory.slug, "--statement", "Evaluate task episodes",
      "--metric", "episodes_evaluated", "--target", "100", "--current", "0", "--unit", "episodes",
      "--week", "2026-12-21", "--metric-source", "Phase 1 benchmark");
    assert.equal(manual.metricSource, "Phase 1 benchmark");
    assert.equal(manual.metricCurrent, 0);
    assert.deepEqual(await call("goal", "get", memory.slug), {
      ...manual, metricInputStatus: "unconfigured", measuredMetric: null,
    });
    const invalidRole = await run("lane", "create", "--slug", "fixture-worker", "--name", "Fixture worker", "--role", "worker");
    assert.equal(invalidRole.code, 1);
    assert.match(invalidRole.stderr, /role must be one of/);
    assert.equal(store.getLaneBySlug("fixture-worker"), null);
  });
}

for (const transport of ["db", "socket"]) {
  test(`goal audit-drift dry run works over --${transport}`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "ostrom-goal-drift-cli-"));
    const dbPath = join(directory, "platform.sqlite");
    const socketPath = join(directory, "api.sock");
    const store = PlatformStore.open(dbPath);
    const server = transport === "socket" ? await startPlatformApiServer({ store, socketPath }) : null;
    t.after(async () => {
      try { await server?.close(); } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
    });
    const lane = store.createLane({ slug: "sample", name: "Sample" });
    store.setGoal({ laneId: lane.id, statement: "Ship work", metricName: "PRs", metricTarget: 1 });
    const args = [`--${transport}`, transport === "db" ? dbPath : socketPath, "goal", "audit-drift", "--dry-run", "--json"];
    const result = await cli(args);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(JSON.parse(result.stdout).dryRun, true);
  });
}

test("spend query-semon emits all 90 daily and 48 hourly buckets above the human-facing cap", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-"));
  t.after(() => { rmSync(directory, { recursive: true, force: true }); });
  const path = join(directory, "mock semon");
  const relation = (name: string, columns: string[]) => ({ name, columns: columns.map((name) => ({ name })) });
  const tokens = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens"];
  const schema = {
    tables: [relation("dim_session", ["session_uid", "harness_key"])],
    views: [
      relation("v_step_cost", ["session_uid", "ts", "usage_owner", "price_basis", "exact_usd", "price_version", ...tokens]),
      relation("fact_session", ["session_uid", ...tokens, "usd_est", "reported_usd", "usage_complete",
        "source_status", "computation_status"]),
    ],
  };
  const start = Date.parse("2026-09-08T00:00:00Z");
  const daily = Array.from({ length: 90 }, (_, i) =>
    [new Date(start + i * 86_400_000).toISOString().slice(0, 10), 2500 + i, 20, 12.75] as const);
  const hourly = Array.from({ length: 48 }, (_, i) =>
    [new Date(start + 88 * 86_400_000 + i * 3_600_000).toISOString().slice(0, 13), 100 + i, 2, 0.75] as const);
  const bucketResult = (rows: typeof daily | typeof hourly) => JSON.stringify({ truncated: false, rows });
  writeFileSync(path, `#!/bin/sh
[ "$1" = "query" ] || exit 1
case "$2" in
  schema) printf '%s\\n' '${JSON.stringify(schema)}' ;;
  sql) if [ "$4" = "--limit" ]; then
         case "$5" in
           100) printf '%s\\n' '${bucketResult(daily)}' ;;
           60) printf '%s\\n' '${bucketResult(hourly)}' ;;
           *) exit 1 ;;
         esac
       else
         [ "$4" = "--params" ] || exit 1
         printf '%s\\n' '{"truncated":false,"snapshot":"generation","rows":[[2,4,1,3,2,1.75]]}'
       fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  for (const flags of [[], ["--json"]]) {
    const result = await cli(["spend", "query-semon", "--semon-bin", path, ...flags]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert(Buffer.byteLength(result.stdout, "utf8") > 20_480);
    const rollups = JSON.parse(result.stdout) as SpendRollup[];
    assert.deepEqual(rollups.map(({ period }) => period), ["daily", "weekly", "monthly"]);
    assert(rollups.every(({ scopeKind, scopeId, source, coverage, preferredUsd }) =>
      scopeKind === "team" && scopeId === null && source === "semon" && coverage === "partial" && preferredUsd === 1.75));
    const dailyRollup = rollups[0]!;
    assert.equal(dailyRollup.dashboardEstimate, undefined);
    assert.deepEqual(dailyRollup.buckets, [
      ...daily.map(([bucket, pricedSteps, unpricedSteps, pricedUsd]) => ({
        granularity: "day", bucket, source: "semon", pricedSteps, unpricedSteps, pricedUsd, observedAt: dailyRollup.observedAt,
      })),
      ...hourly.map(([bucket, pricedSteps, unpricedSteps, pricedUsd]) => ({
        granularity: "hour", bucket, source: "semon", pricedSteps, unpricedSteps, pricedUsd, observedAt: dailyRollup.observedAt,
      })),
    ]);
  }
  const failure = await cli(["spend", "query-semon", "--semon-bin", join(directory, "missing")]);
  assert.equal(failure.code, 1);
  assert.equal(failure.stdout, "");
});

test("the daemon serves requests during initial owner interaction collection and shuts down on SIGTERM", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-serve-"));
  const dbPath = join(directory, "platform.sqlite");
  const socketPath = join(directory, "api.sock");
  const nativePath = join(directory, "statev2.sqlite");
  const trackedPath = join(directory, "tracked-repos.json");
  writeFileSync(trackedPath, "[]");
  const native = new DatabaseSync(nativePath);
  native.exec(`CREATE TABLE orchestration_v2_projection_messages (role TEXT, created_at TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_messages VALUES ('user', '2026-11-27T12:00:00.000Z',
      '{"createdBy":"user","creationSource":"web"}')`);
  native.exec("BEGIN EXCLUSIVE");
  t.after(() => native.close());
  const store = PlatformStore.open(dbPath);
  store.upsertT3HostState({ hostId: "east", label: "East", mcpUrl: "https://t3.example/mcp",
    originNamespace: null, connectionState: "connected" });
  store.recordT3PrWake({ hostId: "east", threadId: "thread", prHost: "github.com", repository: "org/repo", number: 1,
    outcome: "watch", summary: "Watching", watchEnded: false, occurredAt: "2026-11-27T13:00:00Z" });
  store.close();
  const script = fileURLToPath(new URL("./ostrom-cli.ts", import.meta.url));
  const child = spawn(process.execPath, [script, "daemon", "serve", "--db", dbPath, "--socket", socketPath, "--json",
    "--tracked-repos-file", trackedPath, "--t3-state-db", nativePath, "--local-host-id", "local"],
    { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  child.stdout.setEncoding("utf8");
  const ready: unknown = await Promise.race([
    once(child.stdout, "data").then(([chunk]) => chunk),
    exited.then(() => { throw new Error(`serve exited before listening: ${stderr}`); }),
  ]);
  assert.deepEqual(JSON.parse(String(ready)), { socketPath });
  const client = new PlatformApiClient(socketPath);
  const lane = await client.request<Lane>("POST", "/v1/lanes", { slug: "platform", name: "Platform" });
  assert.deepEqual(await client.request("GET", "/v1/github/prs"), []);
  const readSummary = () => client.request<ReturnType<PlatformStore["readOwnerInteractionSummary"]>>("GET", "/v1/owner-interactions");
  let summary = await readSummary();
  assert.deepEqual(summary.sources, []);
  native.exec("COMMIT");
  const deadline = Date.now() + 5_000;
  while (summary.sources.length === 0 && Date.now() < deadline) {
    await delay(20);
    summary = await readSummary();
  }
  assert.equal(summary.sources[0]?.hostId, "local");
  assert.equal(summary.days[0]?.typedMessages, 1);
  assert.equal((await client.request<{ status: string }>("GET", "/v1/spend/summary")).status, "unavailable");
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.equal(existsSync(socketPath), false);
  const persisted = await cli(["--db", dbPath, "lane", "list", "--json"]);
  assert.equal(persisted.code, 0, persisted.stderr);
  assert.deepEqual(JSON.parse(persisted.stdout), [lane]);
});

for (const collect of [false, true]) test("the daemon keeps automation held " +
  (collect ? "with one selected collector missing authorization" : "without collection"), async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-serve-hold-"));
  const dbPath = join(directory, "platform.sqlite");
  const socketPath = join(directory, "api.sock");
  const hostsPath = join(directory, "hosts.json");
  writeFileSync(hostsPath, JSON.stringify({ hosts: [
    { id: "fixture-host", label: "Fixture", mcpUrl: "http://127.0.0.1:1/mcp" },
    { id: "other-host", label: "Other", mcpUrl: "http://127.0.0.1:2/mcp" },
  ] }));
  const store = PlatformStore.open(dbPath);
  try {
    store.createDecision({ title: "Misrouted approval", authority: "chief_pm", category: "release",
      urgency: "blocking_today", recommendation: "Review", requestedBy: "fixture" });
  } finally {
    store.close();
  }
  const script = fileURLToPath(new URL("./ostrom-cli.ts", import.meta.url));
  const child = spawn(process.execPath, [script, "daemon", "serve", "--db", dbPath, "--socket", socketPath,
    "--hosts-config", hostsPath, "--tokens-dir", directory, "--json"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { XDG_CONFIG_HOME: directory, XDG_STATE_HOME: directory, OSTROM_AUTOMATION_HOLD: "1",
      ...(collect ? { OSTROM_HELD_T3_HOST: "fixture-host", OSTROM_HELD_T3_ENVIRONMENT: "fixture-env" } : {}) },
  });
  const exited = once(child, "exit");
  t.after(async () => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const ready = await Promise.race([
    once(child.stdout, "data").then(([chunk]) => String(chunk)),
    exited.then(() => { throw new Error(`serve exited before listening: ${stderr}`); }),
  ]);
  assert.deepEqual(JSON.parse(ready), { socketPath });
  const client = new PlatformApiClient(socketPath);
  assert.deepEqual(await client.request("GET", "/v1/health"), { ok: true });
  const lane = await client.request<Lane>("POST", "/v1/lanes", { slug: "fixture", name: "Fixture" });
  assert.equal(lane.slug, "fixture");
  const readHosts = () => client.request<{ hostId: string; connectionState: string }[]>("GET", "/v1/hosts");
  let states = await readHosts();
  const deadline = Date.now() + 3_000;
  while (collect && states[0]?.connectionState === "connecting" && Date.now() < deadline) {
    await delay(10);
    states = await readHosts();
  }
  assert.deepEqual(states.map(({ hostId, connectionState }) => [hostId, connectionState]),
    collect ? [["fixture-host", "auth_expired"]] : []);
  assert.deepEqual(await client.request("GET", "/v1/policy/events?rule=authority_routing"), []);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.match(stderr, /Platform automation is held/);
  assert.equal(existsSync(socketPath), false);
});

test("ostrom spend record-digest-cost accepts UTF-8 JSON from stdin and fails on input or API errors", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-spend-digest-"));
  const socket = join(dir, "platform.sock");
  const store = PlatformStore.open(":memory:");
  const server = await startPlatformApiServer({ store, socketPath: socket });
  t.after(async () => { await server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const command = ["--socket", socket, "--json", "spend", "record-digest-cost"];
  const base = semonDigestCost();
  const report = { ...base, freshness: { ...base.freshness, snapshot: "fixture-用途" } };
  assert.equal((await cli(command, JSON.stringify(report), runOstromCli)).code, 2);
  const args = [...command, "--stdin-json"];
  for (const input of ["", "{bad"]) assert.equal((await cli(args, input, runOstromCli)).code, 2);
  const invalid = await cli(args, JSON.stringify({ ...report, freshness: null }), runOstromCli);
  assert.notEqual(invalid.code, 0);
  assert.match(invalid.stderr, /invalid Semon digest cost freshness/);
  const recorded = await cli(args, JSON.stringify(report), runOstromCli);
  assert.equal(recorded.code, 0, recorded.stderr);
  assert.deepEqual(JSON.parse(recorded.stdout), report);
});

test("owner-interactions collects from a local T3 database and records aggregate JSON through the socket", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-27T13:30:00Z") });
  const dir = mkdtempSync(join(tmpdir(), "ostrom-owner-interactions-"));
  const path = join(dir, "statev2.sqlite");
  const socket = join(dir, "platform.sock");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE orchestration_v2_projection_runtime_requests (kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('user_input', 'resolved', '2026-11-27T12:00:00.000Z', '2026-11-27T12:00:00.000Z', '{"answers":{}}')`);
  db.close();
  const store = PlatformStore.open(":memory:");
  const server = await startPlatformApiServer({ store, socketPath: socket });
  t.after(async () => { await server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const collect = await cli(["owner-interactions", "collect", "--host", "local", "--t3-db", path]);
  assert.equal(collect.code, 0, collect.stderr);
  assert.deepEqual(await cli(["rollup", "interactions", "collect", "--host", "local", "--t3-db", path], undefined, runOstromCli),
    collect);
  const pilot = await cli(["owner-interactions", "collect", "--pilot-attempts", "--host", "local", "--t3-db", path]);
  assert.equal(pilot.code, 0, pilot.stderr);
  assert.deepEqual(JSON.parse(pilot.stdout), { hostId: "local", available: false, confirmed: [], provisional: [], unjoined: [] });
  assert.deepEqual(JSON.parse(collect.stdout), { hostId: "local", coverageStartAt: "2026-11-27T12:00:00.000Z",
    latestInteractionAt: "2026-11-27T12:00:00.000Z", days: [
      { day: "2026-11-27", typedMessages: 0, cardAnswers: 1, cardPrompts: 1, secretPrompts: 0, secretSaved: 0 },
    ], hours: [
      { hourUtc: "2026-11-27T12", typedMessages: 0, cardAnswers: 1, cardPrompts: 1, secretPrompts: 0, secretSaved: 0 },
      { hourUtc: "2026-11-27T13", typedMessages: 0, cardAnswers: 0, cardPrompts: 0, secretPrompts: 0, secretSaved: 0 },
    ] });
  const record = await cli(["--socket", socket, "owner-interactions", "record-rollup", "--stdin-json", "--json"], collect.stdout);
  assert.equal(record.code, 0, record.stderr);
  assert.deepEqual(JSON.parse(record.stdout), JSON.parse(collect.stdout));
  assert.deepEqual(await cli(["--socket", socket, "rollup", "interactions", "record", "--stdin-json", "--json"],
    collect.stdout, runOstromCli), record);
  const recordedPilot = await cli(["--socket", socket, "rollup", "pilot-attempts", "record", "--stdin-json", "--json"],
    pilot.stdout, runOstromCli);
  assert.equal(recordedPilot.code, 0, recordedPilot.stderr);
  assert.deepEqual(JSON.parse(recordedPilot.stdout), { hostId: "local", upsertedAttempts: 0, upsertedUnjoined: 0 });
  assert.equal(store.readOwnerInteractionSummary().days[0]?.cardAnswers, 1);
});

test("tracked repo config resolves defaults and factory sync-merges writes to both transports", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-factory-merges-"));
  const dbPath = join(dir, "platform.sqlite");
  const socketPath = join(dir, "platform.sock");
  const path = join(dir, "tracked-repos.json");
  const store = PlatformStore.open(dbPath);
  const server = await startPlatformApiServer({ store, socketPath });
  t.after(async () => { await server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(defaultTrackedReposPath({ XDG_CONFIG_HOME: dir }), join(dir, "ostrom", "tracked-repos.json"));
  assert.deepEqual(loadTrackedRepos(undefined, { XDG_CONFIG_HOME: dir }), []);
  assert.throws(() => loadTrackedRepos(path), /cannot read/);
  writeFileSync(path, '{"repos":["example-org/example-app","Example-Org/Example-App"]}');
  assert.equal(defaultTrackedReposPath({ OSTROM_TRACKED_REPOS_FILE: path }), path);
  assert.deepEqual(loadTrackedRepos(path), ["example-org/example-app"]);
  const now = new Date().toISOString();
  const response = [{ number: 2, merged_at: now, updated_at: now }];
  const preload = join(dir, "github-fetch.mjs");
  writeFileSync(preload, `
import assert from "node:assert/strict";
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://api.github.com/repos/example-org/example-app/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1");
  assert.equal(new Headers(init.headers).get("Authorization"), "Bearer fixture-token");
  return Response.json(${JSON.stringify(response)});
};
`);
  const script = fileURLToPath(new URL("./cli.ts", import.meta.url));
  for (const [flag, target] of [["--db", dbPath], ["--socket", socketPath]] as const) {
    const { stdout } = await promisify(execFile)(process.execPath,
      ["--import", preload, script, flag, target, "factory", "sync-merges", "--days", "14", "--json"],
      { env: { ...process.env, GH_TOKEN: "fixture-token", OSTROM_TRACKED_REPOS_FILE: path } });
    assert.deepEqual(JSON.parse(stdout), { reposScanned: 1, mergedUpserted: 1, errors: [] });
    assert.equal(store.readFactoryMetrics().ownerInteractionsPerUnit.mergedPrs7d, 1);
  }
  writeFileSync(path, '["example-org/example-app?invalid"]');
  assert.throws(() => loadTrackedRepos(path), /owner\/repo/);
});

test("dashboard CLI requires the public and Access options in pairs", async () => {
  const url = ["--public-url", "https://dashboard.example"];
  const token = ["--token-file", "dashboard.token"];
  const team = ["--cf-access-team-domain", "https://team.cloudflareaccess.com"];
  const aud = ["--cf-access-aud", "dashboard-audience"];
  const hayekAud = ["--hayek-cf-access-aud", "hayek-audience"];
  for (const [flags, error] of [
    [url, /--public-url requires --token-file or Cloudflare Access/],
    [token, /--token-file requires --public-url/],
    [[...url, ...token, ...team], /--cf-access-team-domain and --cf-access-aud must be given together/],
    [[...url, ...token, ...aud], /--cf-access-team-domain and --cf-access-aud must be given together/],
    [[...team, ...aud], /--cf-access-team-domain and --cf-access-aud require --public-url/],
    [[...url, ...token, ...hayekAud], /Hayek Cloudflare Access requires a team domain and --public-url/],
    [[...team, ...hayekAud], /Hayek Cloudflare Access requires a team domain and --public-url/],
    [["--read-only", ...hayekAud], /--read-only cannot be combined with --hayek-cf-access-aud/],
    [["--host", "localhost"], /--host must be an IP address/],
    [["--host", "100.123.219.49"], /non-loopback --host requires --public-url/],
  ] as const) {
    const result = await cli(["dashboard", ...flags]);
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, error);
  }
  const help = await cli(["--help"]);
  assert.match(help.stdout, /daemon dashboard \[--socket <path>\] \[--port <port>\].*default 0: pick an available port/);
  assert.match(help.stdout, /dashboard[^\n]*\n\s+\[--host <ip>\] \[--read-only\]\n\s+\[--public-url .*\[--token-file .*\]\n\s+\[--cf-access-team-domain .* --cf-access-aud /);
  assert.match(help.stdout, /\[--hayek-cf-access-aud <audience>\]/);
});

test("dashboard CLI starts with Cloudflare Access and no token file", async (t) => {
  const script = fileURLToPath(new URL("./ostrom-cli.ts", import.meta.url));
  const child = spawn(process.execPath, [script, "daemon", "dashboard", "--public-url", "https://dashboard.example",
    "--cf-access-team-domain", "https://team.cloudflareaccess.com", "--cf-access-aud", "dashboard-audience", "--json"],
  { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  child.stdout.setEncoding("utf8");
  const ready: unknown = await Promise.race([
    once(child.stdout, "data").then(([chunk]) => chunk),
    exited.then(() => { throw new Error(`dashboard exited before listening: ${stderr}`); }),
  ]);
  const result = JSON.parse(String(ready)) as { url: string };
  assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
});

test("dashboard CLI uses a requested port", async (t) => {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address() as AddressInfo;
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    probe.close((error) => error ? reject(error) : resolve());
  });
  assert.ok(port > 0);

  const script = fileURLToPath(new URL("./ostrom-cli.ts", import.meta.url));
  const child = spawn(process.execPath, [script, "daemon", "dashboard", "--port", String(port), "--json"],
    { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  child.stdout.setEncoding("utf8");
  const ready: unknown = await Promise.race([
    once(child.stdout, "data").then(([chunk]) => chunk),
    exited.then(() => { throw new Error(`dashboard exited before listening: ${stderr}`); }),
  ]);
  const result = JSON.parse(String(ready)) as { url: string };
  assert.equal(new URL(result.url).port, String(port));
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
});

test("daemon status MCP commands accept the unified and bare forms", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-status-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const prefix of [["daemon"], []]) {
    const invalid = await cli([...prefix, "status-mcp", "--public-url", "https://status.example/path"], undefined, runOstromCli);
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /--public-url must be an HTTPS origin or an HTTP loopback origin/);
    const approved = await cli([...prefix, "status-mcp-approve", "--state-dir", join(dir, "state"), "--json"], undefined, runOstromCli);
    assert.equal(approved.code, 0, approved.stderr);
    assert.match(JSON.parse(approved.stdout).code, /^[A-Za-z0-9_-]{43}$/);
  }
});

test("bounded database reads fit in 20 KiB in text and JSON on a populated platform", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-cli-bounds-"));
  const dbPath = join(directory, "platform.db");
  const socketPath = join(directory, "platform.sock");
  const env = { XDG_RUNTIME_DIR: directory, XDG_STATE_HOME: directory };
  const now = Date.now();
  const at = (offset: number) => new Date(now - 86_400_000 + offset * 1000).toISOString();
  let clock = at(0);
  const store = PlatformStore.open(dbPath, { now: () => clock });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });

  const host = { hostId: "east", label: "East", mcpUrl: "https://t3.example/mcp",
    originNamespace: null, connectionState: "connected" as const };
  const repository = "example/platform";
  const agents = Array.from({ length: 30 }, (_, index) => store.upsertAgent({
    id: t3AgentId(host.hostId, "env", `thread-${index}`), connectorKind: "t3", hostId: host.hostId,
    role: "manager", externalRef: `env/thread-${index}`, label: `Lane ${index}`, status: "idle",
  }));
  const lanes = agents.map((agent, index) => store.createLane({
    slug: index === 0 ? "platform" : `lane-${index}`, name: agent.label,
    ownerAgentId: agent.id, priorityRank: index, repositories: index === 0 ? [repository] : [],
  }));
  const lane = lanes[0]!;
  const other = lanes[1]!;
  const productId = "bounded-fixture";
  const db = new DatabaseSync(dbPath);
  new ProductCardStore(db, () => clock).set({
    id: productId, summary: "Synthetic bounded-read product",
    interfaces: [{ kind: "web", where: "fixture", url: "https://example.test", login: "none", visibility: "public" }],
    ownerLaneId: lane.id, users: ["owner"], links: { repo: "example/product", docs: [] }, updatedBy: "fixture",
  });
  db.prepare("UPDATE product SET reviewed_at_ref = ? WHERE id = ?").run("a".repeat(40), productId);
  db.close();
  const makePr = (index: number, threadId: string): T3PrInput => ({
    hostId: host.hostId, threadId, prHost: "github.com", repository: threadId === "thread-0" ? "example/linked" : "example/other",
    number: index, url: `https://github.com/example/repo/pull/${index}`, source: "manual",
    state: index > 210 ? "open" : index % 2 === 0 ? "merged" : "closed",
    watching: index > 210, title: `Change ${index}`, headBranch: null, baseBranch: null, isDraft: false,
  });
  const prs = Array.from({ length: 220 }, (_, index) => makePr(index + 1, index % 2 === 0 ? "thread-0" : "thread-1"));
  store.reconcileT3Host(host, lanes.map((entry, index) => {
    const threadId = `thread-${index}`;
    return {
      threadId, runs: [],
      agent: { ...agents[index]!, laneId: entry.id },
      prs: prs.filter((pr) => pr.threadId === threadId),
    };
  }), { observedAt: clock });
  const longText = "等待审批🙂".repeat(2500);
  for (const pr of prs) {
    clock = at(pr.number);
    store.recordGitHubPrCheck(pr.repository, pr.number, {
      headSha: "a".repeat(40), isDraft: false, totalChecks: 2, failedChecks: 0,
      rollupState: pr.state === "closed" ? "closed" : "success", mergedChecked: pr.state === "merged",
    });
    store.recordT3PrWake({ ...pr, outcome: "completed", summary: "Checks updated", occurredAt: clock, watchEnded: pr.state !== "open" });
    store.upsertRun({
      id: `run-${pr.number}`, agentId: agents[pr.number % 2 === 0 ? 1 : 0]!.id,
      laneId: pr.number % 2 === 0 ? other.id : lane.id, connectorKind: "t3", hostId: host.hostId,
      externalRunRef: `t3-run-${pr.number}`, status: pr.number > 215 ? "running" : "completed",
      startedAt: clock, completedAt: pr.number > 215 ? null : clock,
    });
  }
  store.recordGitHubPrCheck(repository, 1000, {
    headSha: "b".repeat(40), isDraft: false, totalChecks: 1, failedChecks: 0, rollupState: "pending",
  });
  for (let index = 0; index < 80; index++) {
    clock = at(300 + index);
    store.addCheckpointAsOwner("thread-0", { kind: "status", summary: `Checkpoint ${index}` });
    store.createAnnouncementAsOwner("thread-0", { title: `Announcement ${index}`, body: "Read the latest checkpoint.", scopeLanes: ["all"] });
    store.recordPolicyEvent({ ruleCode: "two_failure_stop", laneId: lane.id, summary: `Alert ${index}` });
    store.recordFriction({ kind: "correction", summary: `Correction ${index}`, laneId: lane.id });
    store.recordT3Wait({
      hostId: host.hostId, threadId: "thread-0", requestId: `request-${index}`,
      kind: "user_input", occurredAt: clock, questions: [{ prompt: index === 0 ? longText : "Continue?" }],
    });
  }
  store.syncDigestReminders({ source: "fixture", reminders: Array.from({ length: 80 }, (_, index) =>
    ({ key: `reminder-${index}`, summary: `Reminder ${index}` })) });

  const decisions = Array.from({ length: 65 }, (_, index) => {
    clock = at(400 + index);
    const decision = store.createDecision({
      requestedBy: "manager", authority: "owner", category: "routine", urgency: "digest",
      title: `Decision ${index}`, recommendation: "Approve", laneId: lane.id,
    });
    return index < 60 ? store.answerDecision(decision.id, { status: "approved", decidedBy: "owner", answer: "Approved" }) : decision;
  });
  const approved = decisions[0]!;
  store.setGoal({ laneId: lane.id, statement: "Ship bounded reads", metricName: "Done", metricTarget: 1 });
  const planWeek = "2026-12-07";
  const plan = store.createWeeklyPlanDraft({
    lane: lane.slug, weekStart: planWeek, expectedRevisionId: null, author: "fixture-writer",
    requestId: "bounded-reads", changeReason: "Create the weekly plan", objective: "Ship bounded reads",
    keyResults: [{ id: "verify", title: "Verify bounded reads", metricName: "Commands checked", metricUnit: "commands",
      target: 1, comparison: ">=", evidence: "CLI output size" }],
  });
  store.recordPageViewSnapshots([{
    platform: "vercel", projectSlug: "platform", projectName: "Platform", requestPath: "/",
    snapshotDate: "2026-12-06", capturedAt: "2026-12-06T04:00:00Z",
    windowDay: "2026-12-05", window7dStart: "2026-11-29", window7dEnd: "2026-12-05",
    pageviewsDay: 10, visitorsDay: 8, pageviews7d: 100, visitors7d: 80,
  }]);

  const server = await startPlatformApiServer({ store, env, socketPath, readProductGitHub: async (path) => {
    if (path.endsWith("/releases/latest")) return {
      tag_name: "v1", published_at: "2026-12-09T00:00:00Z", draft: false, prerelease: false,
    };
    if (path.endsWith("/git/ref/tags/v1")) return { ref: "refs/tags/v1", object: { type: "commit", sha: "a".repeat(40) } };
    throw new Error(`Unexpected synthetic GitHub route ${path}`);
  } });
  try {
    const run = (...argv: string[]) => cli(["--socket", socketPath, ...argv], undefined, runOstromCli, { env });
    const client = new PlatformApiClient(socketPath);
    const requiredArgs: Record<string, string[]> = {
      "lane show": [lane.slug], "lane detail": [lane.slug],
      "decision show": [approved.id], "decision verify": [approved.id],
      "product show": [productId],
      "plan list": ["--week", planWeek], "plan show": [plan.content.planId],
      "adoption detail": ["--kind", "page", "--key", "platform:/"],
    };
    const reads = new Set(capabilities.flatMap(({ mode, cli, http }) =>
      mode === "read" && "command" in cli && "path" in http ? [cli.command] : []));
    for (const command of reads) {
      for (const json of [false, true]) {
        const args = [...command.split(" "), ...(requiredArgs[command] ?? []), ...(json ? ["--json"] : [])];
        const result = await run(...args);
        assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
        if (command !== "lane checkin" && command !== "roster peers") {
          assert(Buffer.byteLength(result.stdout, "utf8") <= 20_480, `${args.join(" ")} exceeded 20 KiB`);
        }
        if (json) JSON.parse(result.stdout);
      }
    }
    async function json<T>(...args: string[]): Promise<T> {
      const result = await run(...args, "--json");
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout) as T;
    }
    const waits = await run("wait", "list", "--json");
    assert.match(waits.stderr, /shortened to 20 KiB/);
    const firstWait = JSON.parse(waits.stdout)[0];
    assert.equal(firstWait.requestId, "request-0");
    assert(firstWait.questions[0].prompt.startsWith("等待审批🙂"));
    assert(firstWait.questions[0].prompt.endsWith("…"));
    const openPrs = await json<T3ThreadPr[]>("pr", "list");
    assert.equal(openPrs.length, 10);
    assert(openPrs.every(({ state }) => state === "open"));
    for (const command of ["pr", "github-pr"]) {
      const filtered = await json<T3ThreadPr[]>(command, "list", "--state", "all", "--lane", lane.slug, "--limit", "5");
      assert.equal(filtered.length, 5);
      assert(filtered.every((pr) => pr.repository === "example/linked" || (command === "github-pr" && pr.repository === repository)));
    }
    const checks = await json<(GitHubPrCheck & { state: string })[]>("github-pr", "list");
    assert.equal(checks.length, 11);
    assert(checks.every(({ state }) => state === "open"));
    for (const state of ["closed", "merged"]) {
      const filtered = await json<(GitHubPrCheck & { state: string })[]>("github-pr", "list", "--state", state, "--limit", "5");
      assert.equal(filtered.length, 5);
      assert(filtered.every((pr) => pr.state === state));
    }
    const active = await json<Run[]>("run", "list", "--active");
    assert.equal(active.length, 5);
    assert(active.every(({ status }) => status === "running"));
    const history = await json<Run[]>("run", "list", "--all", "--lane", lane.slug, "--limit", "5");
    assert.deepEqual(history.map(({ id }) => id), ["run-219", "run-217", "run-215", "run-213", "run-211"]);
    assert.equal((await client.request<Run[]>("GET", "/v1/runs?active=false&limit=5"))[0]?.status, "completed");
    const detail = await json<{ checkpoints: LaneCheckpoint[]; prs: T3ThreadPr[]; policyEvents: unknown[] }>(
      "lane", "detail", lane.slug, "--limit", "5");
    assert.deepEqual(detail.checkpoints.map(({ summary }) => summary),
      ["Checkpoint 79", "Checkpoint 78", "Checkpoint 77", "Checkpoint 76", "Checkpoint 75"]);
    assert.equal(detail.prs.length, 5);
    assert.equal(detail.policyEvents.length, 5);
    const compact = await json<{ activeRuns: number; pendingDecisions: number; agents?: unknown[] }>("status");
    assert.equal(compact.activeRuns, 5);
    assert.equal(compact.pendingDecisions, 5);
    assert.equal(compact.agents, undefined);
    const full = await json<{ agents: unknown[] }>("status", "--full");
    assert.equal(full.agents.length, 30);
    assert.deepEqual(await client.request("GET", "/v1/prs"), store.listT3ThreadPrs(undefined, undefined, { limit: 200 }));
    assert.deepEqual(await client.request("GET", "/v1/github/prs"), store.listGitHubPrChecks());
    assert.deepEqual(await client.request("GET", "/v1/runs"), store.listRuns());
    assert.deepEqual(await client.request("GET", "/v1/agents"), store.listAgents());
    assert.equal((await client.request<{ checkpoints?: unknown[] }>("GET", `/v1/lanes/${lane.slug}/detail`)).checkpoints, undefined);
    assert.match((await run("pr", "list")).stdout, /^Repo\t#\tState\tThread\tTitle\n/);
    assert.match((await run("run", "list")).stdout, /^Run\tLane\tStatus\tStarted\tModel\n/);
    for (const argv of [
      ["pr", "list", "--limit", "201"], ["github-pr", "list", "--state", "draft"],
      ["lane", "detail", lane.slug, "--limit", "101"], ["run", "list", "--active", "--all"],
    ]) assert.notEqual((await run(...argv)).code, 0, argv.join(" "));
  } finally {
    await server.close();
  }
});
