import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { runConnectorCli } from "./connector-cli.ts";
import { computeKeyFingerprint, generateEd25519Keypair } from "./connector-protocol.ts";
import { readConnectorState, writeConnectorState } from "./connector-state.ts";
import type { ConnectorState } from "./connector-state.ts";
import { authorizeConnectorT3, revokeConnectorT3Token } from "./connector-t3-oauth.ts";
import { runOstromCli } from "./ostrom-cli.ts";

const hostId = "fixture-host";
const t3EnvironmentId = "fixture-environment";
const scope = "orchestration:read orchestration:operate";

async function collectRequestBody(request: AsyncIterable<Buffer>): Promise<Buffer[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks;
}

async function serve(t: TestContext, listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function fixture(t: TestContext, {
  runtimeMode = "approval-required", tokenScope = scope, claims = { rtc: "approval-required", scopes: scope.split(" ") },
  allowAnonymous = false, outbox = false, revokeStatus = 200,
}: { runtimeMode?: string; tokenScope?: string | null; claims?: object; allowAnonymous?: boolean; outbox?: boolean; revokeStatus?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "ostrom-connector-oauth-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tokenPath = join(root, "ostrom", "t3-local-token");
  const stateDir = join(root, "state");
  const code = randomBytes(32).toString("base64url");
  const token = `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${randomBytes(32).toString("base64url")}`;
  const exchanges: string[] = [];
  let revocations = 0;
  let approvalUrl: URL | undefined;
  let redirectUri: string;
  const oauthOrigin = await serve(t, (request, response) => {
    void (async () => {
      const body = await collectRequestBody(request as AsyncIterable<Buffer>);
      const text = Buffer.concat(body).toString();
      const reply = (status: number, payload: object) => response.writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(payload));
      assert.equal(request.method, "POST");
      exchanges.push(request.url ?? "");
      if (request.url === "/oauth/mcp/register") {
        assert.equal(request.headers["content-type"], "application/json");
        const registration = JSON.parse(text) as { redirect_uris: [string] };
        [redirectUri] = registration.redirect_uris;
        assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        assert.deepEqual(registration, {
          client_name: outbox ? "Ostrom decision outbox" : "Ostrom host connector",
          redirect_uris: [redirectUri], grant_types: ["authorization_code"],
          response_types: ["code"], token_endpoint_auth_method: "none",
        });
        return reply(201, { client_id: "fixture-client" });
      }
      assert.equal(request.headers["content-type"], "application/x-www-form-urlencoded");
      const form = new URLSearchParams(text);
      if (request.url === "/oauth/mcp/revoke") {
        assert(form.get("token") === token);
        assert.equal(form.get("token_type_hint"), "access_token");
        revocations++;
        return response.writeHead(revokeStatus).end();
      }
      assert.equal(request.url, "/oauth/mcp/token");
      assert.equal(form.get("grant_type"), "authorization_code");
      assert(form.get("code") === code);
      assert.equal(form.get("client_id"), "fixture-client");
      assert.equal(form.get("redirect_uri"), redirectUri);
      assert.equal(form.get("resource"), `${oauthOrigin}/mcp`);
      const verifier = form.get("code_verifier") ?? "";
      assert.match(verifier, /^[A-Za-z0-9_-]{64}$/);
      assert.equal(createHash("sha256").update(verifier).digest("base64url"), approvalUrl?.searchParams.get("code_challenge"));
      return reply(200, { access_token: token, token_type: "Bearer", ...(tokenScope === null ? {} : { scope: tokenScope }) });
    })().catch(() => response.writeHead(500).end());
  });
  const toolCalls: string[] = [];
  const t3Url = await serve(t, (request, response) => {
    void (async () => {
      assert.equal(request.url, "/mcp");
      const body = Buffer.concat(await collectRequestBody(request as AsyncIterable<Buffer>)).toString();
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: { name?: string } };
      if (request.headers.authorization !== `Bearer ${token}` && !allowAnonymous) {
        return response.writeHead(401).end('{"error":"invalid_mcp_credential"}');
      }
      if (!allowAnonymous) assert.equal(request.headers["t3-mode-limit"], undefined);
      const tool = params.name ?? method;
      toolCalls.push(tool);
      const result = tool === "server/discover" ? { supportedVersions: ["2026-07-28"] }
        : tool === "t3_environment_read" ? { structuredContent: { environmentId: t3EnvironmentId } }
        : { structuredContent: { runtimeMode } };
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    })().catch(() => response.writeHead(500).end());
  });
  const serverKeys = generateEd25519Keypair();
  const connectorToken = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const serverUrl = "https://control.example.test";
  const pairRequests: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const { origin, pathname } = new URL(String(input));
    assert.equal(origin, serverUrl);
    pairRequests.push(pathname);
    if (pathname.endsWith("/start")) {
      const { publicKeySpki } = JSON.parse(String(init?.body)) as { publicKeySpki: string };
      return Response.json({
        userCode: "ABCD-2345", keyFingerprint: computeKeyFingerprint(publicKeySpki), expiresAt,
        deviceCode: randomBytes(32).toString("base64url"), pollIntervalMs: 1,
      });
    }
    assert(pathname.endsWith("/poll"));
    return Response.json({ status: "approved", hostId, expiresAt, serverPublicKeySpki: serverKeys.publicKeySpki, connectorToken });
  };
  function run(args: string[] = [], configuredTokenPath?: string) {
    const stdin = new PassThrough();
    t.after(() => { stdin.destroy(); });
    let output = "";
    const approval = Promise.withResolvers<URL>();
    const status = (outbox ? runOstromCli : runConnectorCli)(args, {
      stdin, env: {
        XDG_CONFIG_HOME: root, OSTROM_CONNECTOR_STATE_DIR: stateDir, OSTROM_T3_URL: t3Url, OSTROM_T3_OAUTH_ORIGIN: oauthOrigin,
        OSTROM_CONNECTOR_SERVER: serverUrl, OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT: computeKeyFingerprint(serverKeys.publicKeySpki),
        ...(configuredTokenPath === undefined ? {} : { OSTROM_T3_TOKEN_PATH: configuredTokenPath }),
      },
      stdout: { write(chunk) {
        const message = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        output += message;
        const line = message.split("\n").find((line) => line.startsWith(`${oauthOrigin}/oauth/mcp/authorize?`));
        if (line) {
          approvalUrl = new URL(line);
          approval.resolve(approvalUrl);
        }
      } },
      stderr: { write(message) { output += message; } },
      fetcher,
    });
    return {
      status, stdin, output: () => output,
      async redirect() {
        const url = await Promise.race([approval.promise, status.then(() => assert.fail(output))]);
        assert.equal(url.searchParams.get("scope"), scope);
        assert.equal(url.searchParams.get("resource"), `${oauthOrigin}/mcp`);
        assert.equal(url.searchParams.get("response_type"), "code");
        assert.equal(url.searchParams.get("code_challenge_method"), "S256");
        assert.match(url.searchParams.get("state") ?? "", /^[A-Za-z0-9_-]{43}$/);
        const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
        redirect.searchParams.set("code", code);
        redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
        redirect.searchParams.set("iss", oauthOrigin);
        return redirect;
      },
    };
  }
  return {
    root, tokenPath, stateDir, token, code, t3Url, oauthOrigin, toolCalls, pairRequests, exchanges, run, revocations: () => revocations,
    recordApprovalUrl(url: URL) { approvalUrl = url; },
    async seedState() {
      const keys = generateEd25519Keypair();
      const state: ConnectorState = {
        ...keys, keyFingerprint: computeKeyFingerprint(keys.publicKeySpki), serverPublicKeySpki: serverKeys.publicKeySpki,
        hostId, hostLabel: "Fixture host", serverUrl, connectorKind: "t3", expiresAt, connectorToken,
        t3Url, t3EnvironmentId, runtimeCeiling: "approval-required", chiefPmSessionId: "fixture-chief-session",
      };
      await writeConnectorState(stateDir, state);
      return state;
    },
  };
}

test("decision outbox authorizes its own client and revokes the dedicated token without pairing", { timeout: 8_000 }, async (t) => {
  const f = await fixture(t, { outbox: true });
  const decoy = join(f.root, "connector-token");
  const flow = f.run(["decision", "outbox-auth", "--timeout-sec", "7"], decoy);
  flow.stdin.end((await flow.redirect()).href + "\n");
  assert.equal(await flow.status, 0, flow.output());
  assert.match(flow.output(), /choose approval-required access within the 7-second callback window/);
  assert(!flow.output().includes(f.code) && !flow.output().includes(f.token));
  assert.equal((await stat(f.tokenPath)).mode & 0o777, 0o600);
  assert((await readFile(f.tokenPath, "utf8")).trim() === f.token);
  assert.deepEqual(await readdir(f.root), ["ostrom"]);
  assert.deepEqual(await readdir(dirname(f.tokenPath)), ["t3-local-token"]);
  assert.deepEqual(f.pairRequests, []);

  const revoke = f.run(["decision", "outbox-revoke", "--t3-url", f.t3Url, "--t3-oauth-origin", f.oauthOrigin,
    "--t3-token-path", f.tokenPath]);
  assert.equal(await revoke.status, 0, revoke.output());
  assert(!revoke.output().includes(f.token));
  assert.equal(f.revocations(), 1);
  assert.deepEqual(f.exchanges, ["/oauth/mcp/register", "/oauth/mcp/token", "/oauth/mcp/revoke"]);
  await assert.rejects(stat(f.tokenPath), { code: "ENOENT" });
});

for (const [options, message] of [
  [{ runtimeMode: "full-access" }, /granted full-access/],
  [{ tokenScope: "orchestration:read" }, /granted read-only/],
  [{ tokenScope: scope + " settings:write" }, /scopes outside approval-required/],
] as const) {
  test(`decision outbox rejects a grant matching ${message.source}`, { timeout: 8_000 }, async (t) => {
    const f = await fixture(t, { ...options, outbox: true });
    const flow = f.run(["decision", "outbox-auth"]);
    flow.stdin.end((await flow.redirect()).href + "\n");
    assert.equal(await flow.status, 1, flow.output());
    assert.match(flow.output(), message);
    assert(!flow.output().includes(f.code) && !flow.output().includes(f.token));
    assert.equal(f.revocations(), 1);
    await assert.rejects(stat(f.tokenPath), { code: "ENOENT" });
    assert.deepEqual(f.pairRequests, []);
  });
}

test("revocation still removes the token when the T3 OAuth endpoint rejects the request", async (t) => {
  const f = await fixture(t, { revokeStatus: 500 });
  await mkdir(dirname(f.tokenPath), { mode: 0o700 });
  await writeFile(f.tokenPath, f.token + "\n", { mode: 0o600 });
  await assert.rejects(revokeConnectorT3Token({
    t3Url: f.t3Url, t3TokenPath: f.tokenPath, oauthOrigin: f.oauthOrigin, signal: AbortSignal.timeout(5_000),
  }), /Removed the local token, but T3 revocation failed/);
  assert.deepEqual(f.exchanges, ["/oauth/mcp/revoke"]);
  await assert.rejects(stat(f.tokenPath), { code: "ENOENT" });
});

for (const via of ["HTTP", "stdin"] as const) {
  test(`T3 OAuth pairs with PKCE and a mode-0600 token using the ${via} callback`, { timeout: 8_000 }, async (t) => {
    const f = await fixture(t, { tokenScope: via === "stdin" ? null : scope });
    const flow = f.run();
    const redirect = await flow.redirect();
    const invalid = new URL(redirect);
    invalid.searchParams.set("state", "x".repeat(43));
    if (via === "HTTP") {
      for (const [url, method, status] of [[new URL("/other", redirect), "GET", 404], [redirect, "POST", 404], [invalid, "GET", 400]] as const) {
        const ignored = await fetch(url, { method });
        assert.equal(ignored.status, status);
        await ignored.body?.cancel();
      }
      const accepted = await fetch(redirect);
      assert.equal(accepted.status, 200);
      assert.equal(accepted.headers.get("x-content-type-options"), "nosniff");
      assert.match(await accepted.text(), /Approved/);
    } else {
      redirect.searchParams.delete("iss");
      flow.stdin.end(`${invalid.href}\n${redirect.href}\n`);
    }
    assert.equal(await flow.status, 0, flow.output());
    assert.deepEqual(f.exchanges, ["/oauth/mcp/register", "/oauth/mcp/token"]);
    assert.deepEqual(f.toolCalls, ["server/discover", "t3_environment_read", "orchestrator_capabilities"]);
    assert(!flow.output().includes(f.code) && !flow.output().includes(f.token));
    assert.equal((await stat(f.tokenPath)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(f.tokenPath))).mode & 0o777, 0o700);
    assert.deepEqual(await readdir(dirname(f.tokenPath)), ["t3-local-token"]);
    assert((await readFile(f.tokenPath, "utf8")).trim() === f.token);
    assert.equal((await readConnectorState(f.stateDir, hostId)).t3TokenPath, f.tokenPath);
    assert.deepEqual(f.pairRequests, ["/v1/connector/pair/start", "/v1/connector/pair/poll"]);

    const reuse = f.run();
    assert.equal(await reuse.status, 0, reuse.output());
    assert.equal(f.exchanges.length, 2);
  });
}

test("a successful anonymous T3 probe does not start OAuth or save a missing default token path", async (t) => {
  const f = await fixture(t, { allowAnonymous: true });
  const flow = f.run();
  assert.equal(await flow.status, 0, flow.output());
  assert.deepEqual(f.exchanges, []);
  assert.equal((await readConnectorState(f.stateDir, hostId)).t3TokenPath, undefined);
});

test("pairing replaces an expired T3 token after the loopback probe returns 401", { timeout: 8_000 }, async (t) => {
  const f = await fixture(t);
  await mkdir(dirname(f.tokenPath), { mode: 0o700 });
  await writeFile(f.tokenPath, "expired-fixture-token\n", { mode: 0o600 });
  const flow = f.run();
  flow.stdin.end((await flow.redirect()).href + "\n");
  assert.equal(await flow.status, 0, flow.output());
  assert((await readFile(f.tokenPath, "utf8")).trim() === f.token);
  assert.deepEqual(f.exchanges, ["/oauth/mcp/register", "/oauth/mcp/token"]);
});

test("pairing revokes the minted T3 token when the token path cannot be written", { timeout: 8_000 }, async (t) => {
  const f = await fixture(t);
  await mkdir(dirname(f.tokenPath), { mode: 0o700 });
  await mkdir(f.tokenPath, { recursive: true, mode: 0o700 });
  let callbackRequest: Promise<Response> | undefined;
  await assert.rejects(authorizeConnectorT3({
    t3Url: f.t3Url,
    t3TokenPath: f.tokenPath,
    signal: AbortSignal.timeout(7_000),
    oauth: {
      oauthOrigin: f.oauthOrigin,
      callbackPort: 0,
      input: undefined,
      onApproval(url) {
        f.recordApprovalUrl(url);
        const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
        redirect.searchParams.set("code", f.code);
        redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
        redirect.searchParams.set("iss", f.oauthOrigin);
        callbackRequest = fetch(redirect);
      },
    },
  }), { code: "EISDIR" });
  assert(callbackRequest);
  const callbackResponse = await callbackRequest;
  assert.equal(callbackResponse.status, 200);
  await callbackResponse.body?.cancel();
  assert.equal(f.revocations(), 1);
  assert.deepEqual(f.exchanges, ["/oauth/mcp/register", "/oauth/mcp/token", "/oauth/mcp/revoke"]);
});

for (const [name, options, message] of [
  ["auto", { runtimeMode: "auto" }, /granted auto\./],
  ["full-access", { runtimeMode: "full-access" }, /granted full-access/],
  ["auto-accept-edits", { runtimeMode: "auto-accept-edits" }, /granted auto-accept-edits/],
  ["read-only", { runtimeMode: "read-only" }, /granted read-only/],
  ["read-only scopes with an approval-required runtime ceiling", {
    tokenScope: null, claims: { scopes: ["orchestration:read"] },
  }, /granted read-only/],
  ["no verifiable scopes", { tokenScope: null, claims: {} }, /could not verify that the T3 token grants orchestration:operate/i],
  ["unknown access", { runtimeMode: "unexpected" }, /unrecognized access level/],
  ["extra response scope", { tokenScope: scope + " settings:write" }, /scopes outside approval-required/],
  ["extra token scope", { claims: { scopes: [...scope.split(" "), "source-control:write"] } }, /scopes outside approval-required/],
  ["broader token claim", { claims: { access: "full-access" } }, /granted full-access/],
  ["broader signed runtime ceiling", { claims: { rtc: "auto" } }, /granted auto\./],
] as const) {
  test(`pairing revokes a T3 bearer granted ${name} without persisting it`, { timeout: 8_000 }, async (t) => {
    const f = await fixture(t, options);
    const flow = f.run();
    flow.stdin.end((await flow.redirect()).href + "\n");
    assert.equal(await flow.status, 1, flow.output());
    assert.match(flow.output(), message);
    assert(!flow.output().includes(f.code) && !flow.output().includes(f.token));
    assert.equal(f.revocations(), 1);
    await assert.rejects(stat(f.tokenPath), { code: "ENOENT" });
    assert.deepEqual(f.pairRequests, []);
  });
}

test("T3 token renewal overwrites a prior token and updates the path without pairing again", { timeout: 8_000 }, async (t) => {
  const f = await fixture(t);
  const state = await f.seedState();
  await mkdir(dirname(f.tokenPath), { mode: 0o700 });
  await writeFile(f.tokenPath, "expired-fixture-token\n", { mode: 0o600 });
  const prior = await stat(f.tokenPath);
  const flow = f.run(["--renew-t3-token"], f.tokenPath);
  flow.stdin.end((await flow.redirect()).href + "\n");
  assert.equal(await flow.status, 0, flow.output());
  assert.match(flow.output(), /Renewed local T3 MCP token at .*start ostrom-connector.service/is);
  assert(!flow.output().includes(f.code) && !flow.output().includes(f.token));
  const next = await stat(f.tokenPath);
  assert.equal(next.mode & 0o777, 0o600);
  assert.notEqual(next.ino, prior.ino);
  assert((await readFile(f.tokenPath, "utf8")).trim() === f.token);
  assert.deepEqual(await readConnectorState(f.stateDir, hostId), { ...state, t3TokenPath: f.tokenPath });
  assert.deepEqual(f.pairRequests, []);
});
