import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";

import { PlatformApiClient, PlatformApiError, startPlatformApiServer } from "./api.ts";
import { runPlatformCli } from "./cli.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { createHttpToken, parseHttpApiUrl } from "./http-tokens.ts";
import { PlatformStore } from "./store.ts";

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-http-"));
  const socketPath = join(directory, "platform.sock");
  const tokens = join(directory, "tokens.json");
  const clientFile = join(directory, "client.token");
  const store = PlatformStore.open(":memory:");
  const servers: Awaited<ReturnType<typeof startPlatformApiServer>>[] = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const start = async (httpListen?: string, httpTokensFile?: string) => {
    const server = await startPlatformApiServer({ store, socketPath, httpListen, httpTokensFile,
      env: { XDG_STATE_HOME: directory, XDG_RUNTIME_DIR: directory } });
    servers.push(server);
    return server;
  };
  return { directory, socketPath, tokens, clientFile, store, start };
}

function privateFile(path: string, content: string) {
  writeFileSync(path, content, { mode: 0o600 });
}

function expectsStatus(status: number) {
  return (error: unknown) => error instanceof PlatformApiError && error.status === status;
}

test("HTTP startup fails closed on non-loopback addresses and unsafe token registries", async (t) => {
  const { start, socketPath, tokens, directory } = fixture(t);
  const listen = "127.0.0.1:0";
  await assert.rejects(start(listen), /requires --http-tokens-file/);
  await assert.rejects(start(listen, tokens), /mode 0600/);
  for (const input of ["0.0.0.0:1234", "[::]:1234", "192.0.2.2:1234", "localhost:1234", "127.0.0.2:1234"]) {
    await assert.rejects(start(input, tokens), /--http-listen requires/);
  }

  const target = join(directory, "target.json");
  privateFile(target, '{"tokens":[]}');
  symlinkSync(target, tokens);
  await assert.rejects(start(listen, tokens), /mode 0600/);
  rmSync(tokens);
  for (const content of [
    "INVALID JSON",
    '{"tokens":[{"id":"reader","sha256":"' + "f".repeat(64) + '","scopes":["write"]}]}',
    JSON.stringify({ tokens: ["a", "b"].map((hex) => ({ id: "duplicate", sha256: hex.repeat(64), scopes: ["read"] })) }),
  ]) {
    privateFile(tokens, content);
    await assert.rejects(start(listen, tokens), /valid, unique token entries/);
  }
  privateFile(tokens, '{"tokens":[]}');
  for (const mode of [0o400, 0o700, 0o640]) {
    chmodSync(tokens, mode);
    await assert.rejects(start(listen, tokens), /mode 0600/);
  }
  assert.equal(existsSync(socketPath), false);

  let stderr = "";
  const cliCode = await runPlatformCli(["serve", "--db", ":memory:", "--socket", socketPath, "--http-listen", listen], {
    env: { XDG_STATE_HOME: directory },
    stderr: { write: (chunk) => { stderr += chunk; } },
  });
  assert.equal(cliCode, 1);
  assert.match(stderr, /--http-listen requires --http-tokens-file/);
});

test("token creation prints the credential once and stores only its hash", async (t) => {
  const { directory, tokens } = fixture(t);
  const run = async (id: string, json = false, file = tokens) => {
    let stdout = "";
    let stderr = "";
    const code = await runOstromCli(["token", "create", "--id", id, "--scopes", "read,lane-write", "--tokens-file", file,
      ...(json ? ["--json"] : [])], {
      env: {}, stdout: { write: (chunk) => { stdout += chunk; } }, stderr: { write: (chunk) => { stderr += chunk; } },
    });
    return { code, stdout, stderr };
  };
  const first = await run("reader", true);
  assert.equal(first.code, 0);
  const result = JSON.parse(first.stdout);
  const { token, ...entry } = result;
  assert.equal(entry.id, "reader");
  assert.deepEqual(entry.scopes, ["read", "lane-write"]);
  assert.equal(Buffer.from(token, "base64url").length, 32);
  assert.equal(entry.sha256, createHash("sha256").update(token).digest("hex"));
  assert.equal(statSync(tokens).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(tokens, "utf8")), { tokens: [entry] });
  const duplicate = await run("reader");
  assert.equal(duplicate.code, 1);
  assert.equal(duplicate.stdout, "");
  assert.match(duplicate.stderr, /Consumer ID already exists/);

  const second = await run("another");
  assert(/^[\w-]{43}\n$/.test(second.stdout));
  assert.equal(JSON.parse(readFileSync(tokens, "utf8")).tokens.length, 2);
  assert.equal(statSync(tokens).mode & 0o777, 0o600);

  const link = join(directory, "symlink.json");
  symlinkSync(tokens, link);
  assert.equal((await run("third", false, link)).code, 1);
  assert.equal(JSON.parse(readFileSync(tokens, "utf8")).tokens.length, 2);
});

test("HTTP token scopes require valid bindings and API URLs allow HTTPS", (t) => {
  const { tokens } = fixture(t);
  assert.deepEqual(parseHttpApiUrl("https://api.example.test"), { protocol: "https:", hostname: "api.example.test", port: 443 });
  assert.deepEqual(parseHttpApiUrl("http://[::1]:8123"), { protocol: "http:", hostname: "::1", port: 8123 });
  for (const url of ["http://example.test:8123", "https://user@example.test", "https://example.test/path", "https://example.test:0"]) assert.throws(() => parseHttpApiUrl(url));
  assert.throws(() => createHttpToken(tokens, "bad", "reminder-sync"), /reminder-sync requires/);
  assert.throws(() => createHttpToken(tokens, "bad", "lane-write", { lane: "a", ownerHost: "host-a" }), /mutually exclusive/);
  const bound = createHttpToken(tokens, "bound", "read,lane-write,reminder-sync", { lane: "example-lane", reminderSources: ["digest"] });
  assert.deepEqual(bound.reminderSources, ["digest"]);
});

function status(url: string, headers: Record<string, string | string[]> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const outgoing = request(new URL("/v1/health", url), { headers }, (response) => {
      resolve(response.statusCode!);
      response.resume();
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

test("HTTP enforces bearer scopes, keeps authority private, and audits writes by consumer ID", async (t) => {
  const { start, socketPath, tokens, clientFile, store } = fixture(t);
  const reader = createHttpToken(tokens, "reader", "read").token;
  const writer = createHttpToken(tokens, "writer", "read,lane-write").token;
  const { httpUrl } = await start("127.0.0.1:0", tokens);
  assert(httpUrl);
  assert.equal(await status(httpUrl), 401);
  assert.equal(await status(httpUrl, { cookie: `token=${reader}` }), 401);
  assert.equal(await status(httpUrl, { authorization: `Basic ${reader}` }), 401);
  assert.equal(await status(httpUrl, { authorization: `Bearer ${reader}, Bearer ${reader}` }), 401);
  assert.equal(await status(httpUrl, { authorization: [`Bearer ${reader}`, `Bearer ${reader}`] }), 401);
  assert.equal(await status(httpUrl, { authorization: "Bearer unknown" }), 401);

  privateFile(clientFile, reader + "\n");
  const read = new PlatformApiClient(socketPath, { apiUrl: httpUrl, tokenFile: clientFile });
  assert.deepEqual(await read.request("GET", "/v1/health"), { ok: true });
  await assert.rejects(read.request("POST", "/v1/decisions", {}), expectsStatus(403));

  privateFile(clientFile, writer);
  const write = new PlatformApiClient(socketPath, { apiUrl: httpUrl, tokenFile: clientFile });
  for (const [method, path] of [
    ["POST", "/v1/control-model/evaluate"], ["POST", "/v1/decisions/sample/self-resolve"],
    ["POST", "/v1/decisions/sample/answer"], ["POST", "/v1/decisions/sample/supersede"],
    ["POST", "/v1/lanes"], ["PUT", "/v1/lanes/example"], ["PUT", "/v1/lanes/example/roster"],
    ["POST", "/v1/lanes/example/move"],
    ["POST", "/v1/m4/hosts/pair/start"], ["GET", "/v1/m4/audit"],
    ["GET", "/v1/unknown"],
  ] as const) {
    await assert.rejects(write.request(method, path), expectsStatus(403), path);
  }
  for (const [method, path] of [
    ["GET", "/v1/owner-log/entries"],
    ["GET", "/v1/owner-log/entries/0000000000000000"],
    ["GET", "/v1/owner-log/gaps"],
    ["PUT", "/v1/owner-log/entries/0000000000000000/privacy"],
    ["POST", "/v1/owner-log/entries/0000000000000000/decisions/example"],
    ["DELETE", "/v1/owner-log/entries/0000000000000000/decisions/example"],
  ] as const) {
    await assert.rejects(write.request(method, path), {
      status: 403,
      message: "This token cannot access the route over loopback HTTP",
    }, `${method} ${path}`);
  }
  await assert.rejects(write.request("POST", "/v1/decisions", {}), expectsStatus(400));
  const created = await fetch(new URL("/v1/decisions", httpUrl), {
    method: "POST", headers: { authorization: `Bearer ${writer}`, "x-ostrom-caller-actor": "claimed-actor" },
    body: JSON.stringify({
      title: "Choose a release date", authority: "owner", category: "release", urgency: "digest",
      recommendation: "Select the next regular release window", requestedBy: "requester",
    }),
  });
  assert.equal(created.status, 201, await created.text());
  const audit = store.listCapabilityWriteAudit().filter((entry) => entry.capabilityId === "CAP-18");
  assert.deepEqual(audit.map((entry) => entry.actor), ["writer", "writer"]);
  assert(audit.some((entry) => entry.outcome === "succeeded"));
  assert(audit.some((entry) => entry.outcome === "failed"));
  assert(audit.every((entry) => entry.interface === "http"));

  const socket = new PlatformApiClient(socketPath);
  assert.deepEqual(await socket.request("GET", "/v1/health"), { ok: true });
});

test("a read bearer token can revalidate a roster snapshot without downloading it", async (t) => {
  const { start, tokens, store } = fixture(t);
  const token = createHttpToken(tokens, "snapshot-reader", "read").token;
  const { httpUrl } = await start("127.0.0.1:0", tokens);
  assert(httpUrl);
  const lane = store.createLane({ slug: "example", name: "Example" });
  const path = new URL("/v1/roster/snapshot", httpUrl);
  assert.equal((await fetch(path)).status, 401);
  const headers = { authorization: `Bearer ${token}` };
  const original = await fetch(path, { headers });
  assert.equal(original.status, 200);
  const etag = original.headers.get("etag");
  assert.equal(etag, '"ostrom-roster-v1-2"');
  assert(etag);
  assert.equal(original.headers.get("cache-control"), "private, no-cache");
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), store.readRosterSnapshot().body);
  for (const condition of [etag, `W/${etag}`, `"other", W/${etag}, "another"`, "*"]) {
    const response = await fetch(path, { headers: { ...headers, "if-none-match": condition } });
    assert.equal(response.status, 304);
    assert.equal(response.headers.get("etag"), etag);
    assert.equal(response.headers.get("cache-control"), "private, no-cache");
    assert.equal((await response.arrayBuffer()).byteLength, 0);
  }
  store.updateLane(lane.slug, { name: "Updated name" });
  const updated = await fetch(path, { headers: { ...headers, "if-none-match": etag } });
  assert.equal(updated.status, 200);
  assert.equal(updated.headers.get("etag"), '"ostrom-roster-v1-3"');
  const snapshot = await updated.json() as { lanes: { name: string }[] };
  assert.equal(snapshot.lanes[0]?.name, "Updated name");

  const socketOnly = new URL("/v1/lanes/coordinator/move", httpUrl);
  const refused = await fetch(socketOnly, { method: "POST", headers, body: JSON.stringify({ to: "t3:example/env/thread" }) });
  assert.equal(refused.status, 403);
});

test("SIGHUP replaces a valid token set and preserves it on invalid reload", async (t) => {
  const { start, tokens } = fixture(t);
  const first = createHttpToken(tokens, "reader", "read").token;
  const { httpUrl } = await start("127.0.0.1:0", tokens);
  assert(httpUrl);
  const error = t.mock.method(console, "error", () => {});
  privateFile(tokens, `invalid registry with ${first}`);
  process.emit("SIGHUP", "SIGHUP");
  assert.equal(await status(httpUrl, { authorization: `Bearer ${first}` }), 200);
  assert.equal(error.mock.callCount(), 1);
  assert(!JSON.stringify(error.mock.calls[0]?.arguments).includes(first));

  privateFile(tokens, '{"tokens":[]}');
  const second = createHttpToken(tokens, "replacement", "read").token;
  process.emit("SIGHUP", "SIGHUP");
  assert.equal(await status(httpUrl, { authorization: `Bearer ${first}` }), 401);
  assert.equal(await status(httpUrl, { authorization: `Bearer ${second}` }), 200);
});

test("IPv6 loopback uses the same authenticated transport", async (t) => {
  const { start, tokens, socketPath, clientFile } = fixture(t);
  privateFile(clientFile, createHttpToken(tokens, "ipv6-reader", "read").token);
  try {
    const { httpUrl } = await start("[::1]:0", tokens);
    assert(httpUrl?.startsWith("http://[::1]:"));
    const client = new PlatformApiClient(socketPath, { apiUrl: httpUrl, tokenFile: clientFile });
    assert.deepEqual(await client.request("GET", "/v1/health"), { ok: true });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "EAFNOSUPPORT" && code !== "EADDRNOTAVAIL") throw error;
    t.skip("IPv6 loopback is unavailable");
  }
});

test("CLI and stdio MCP use configured HTTP without a database, socket or SSH fallback", async (t) => {
  const { start, directory, socketPath, tokens, clientFile } = fixture(t);
  const token = createHttpToken(tokens, "stdio-reader", "read").token;
  const { httpUrl } = await start("127.0.0.1:0", tokens);
  assert(httpUrl);
  privateFile(clientFile, token);
  const run = async (argv: string[], env: NodeJS.ProcessEnv, input = "") => {
    let stdout = "";
    let stderr = "";
    const code = await runOstromCli(argv, {
      stdin: Readable.from([input]), env,
      ssh: () => { throw new Error("unexpected SSH fallback"); },
      stdout: { write: (chunk) => { stdout += chunk; } }, stderr: { write: (chunk) => { stderr += chunk; } },
    });
    return { code, stdout, stderr };
  };
  const env = { OSTROM_API_URL: httpUrl, OSTROM_API_TOKEN_FILE: clientFile, XDG_RUNTIME_DIR: directory };
  const list = await run(["lane", "list", "--json"], env);
  assert.equal(list.code, 0);
  assert.deepEqual(JSON.parse(list.stdout), []);
  assert.equal((await run(["lane", "list", "--api-url", httpUrl, "--token-file", clientFile], {})).code, 0);
  const mcp = await run(["mcp"], env, JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_lanes" },
  }) + "\n");
  assert.equal(mcp.code, 0, mcp.stderr);
  assert.deepEqual(JSON.parse(mcp.stdout).result.content, [{ type: "text", text: "[]" }]);

  for (const apiUrl of ["http://localhost:1234", "http://127.1:1234", "http://2130706433:1234",
    "http://127.0.0.1:1234/path", "http://user@127.0.0.1:1234", "https://127.0.0.1:1234"]) {
    assert.throws(() => new PlatformApiClient(socketPath, { apiUrl, tokenFile: clientFile }), /API URL must be/);
  }
  assert.throws(() => new PlatformApiClient(socketPath, { apiUrl: httpUrl }), /requires an API token file/);
  const symlink = join(directory, "linked.token");
  symlinkSync(clientFile, symlink);
  assert.throws(() => new PlatformApiClient(socketPath, { apiUrl: httpUrl, tokenFile: symlink }), /mode 0600/);
  chmodSync(clientFile, 0o400);
  assert.throws(() => new PlatformApiClient(socketPath, { apiUrl: httpUrl, tokenFile: clientFile }), /mode 0600/);
  chmodSync(clientFile, 0o600);

  privateFile(clientFile, "wrong-token");
  const failed = await run(["lane", "list", "--json"], env);
  assert.equal(failed.code, 1);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /authentication_required/);
  assert(!failed.stderr.includes("wrong-token"));
  await assert.rejects(new PlatformApiClient(socketPath, { apiUrl: httpUrl, tokenFile: clientFile })
    .request("GET", "/v1/health"), expectsStatus(401));
});
