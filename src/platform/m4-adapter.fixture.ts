import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "node:test";

export const fixtureProject = { id: "fixture-project", title: "Fixture project" };
export const fixtureProvider = {
  providerInstanceId: "fixture-provider", driverKind: "antigravity", displayName: "Fixture provider", models: [{ id: "fixture-model" }],
};
export const fixtureThread = {
  threadId: "fixture-session", title: "Fixture session", providerInstanceId: fixtureProvider.providerInstanceId,
  runtimeMode: "approval-required",
};
export const fixturePairCode = "23456789ABCD";
export const fixtureEnvironment = "fixture-environment";

export function fixtureAccess() {
  const teamDomain = "https://fixture-team.cloudflareaccess.com";
  const aud = "fixture-audience";
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "fixture-access" };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    env: { OSTROM_CF_ACCESS_TEAM_DOMAIN: teamDomain, OSTROM_CF_ACCESS_AUD: aud },
    options: { teamDomain, aud, async fetchJwks() { return { keys: [jwk] }; } },
    assertion(email: string, overrides: Record<string, unknown> = {}) {
      const claims = { iss: teamDomain, aud, email, exp: Date.now() / 1000 + 3600, ...overrides };
      const input = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode(claims)}`;
      return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
    },
  };
}

export async function mockT3(t: TestContext) {
  const loopback = "127.0.0.1";
  const redirectUri = "https://dashboard.example/preview";
  const authCode = randomBytes(16).toString("hex");
  const calls: { name: string; args: Record<string, unknown>; ceiling: string | undefined }[] = [];
  const tokens = new Set<string>();
  const revoked: string[] = [];
  const decisions: string[] = [];
  let authorized: { challenge: string; access: string } | undefined;
  let endpoint = "";
  let failTool: string | undefined;
  const server = createServer(async (request, response) => {
    const json = (status: number, data: unknown) => {
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    };
    try {
      assert.equal(request.headers.origin, undefined);
      const chunks: Buffer[] = [];
      for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      if (request.url?.startsWith("/oauth/mcp/authorize?")) {
        assert.equal(request.method, "GET");
        const url = new URL(request.url, endpoint);
        assert.equal(url.searchParams.get("response_type"), "code");
        assert.equal(url.searchParams.get("code_challenge_method"), "S256");
        response.writeHead(302, { location: "/connect-agent" }).end();
        return;
      }
      if (request.url === "/oauth/mcp/register") {
        assert.equal(request.method, "POST");
        const input = JSON.parse(body);
        assert.deepEqual(input.redirect_uris, [redirectUri]);
        assert.match(input.client_name, /^Ostrom \((approval-required|full-access)\)$/);
        return json(201, { client_id: "fixture-client" });
      }
      if (request.url === "/oauth/mcp/decision") {
        const { authorization, decision } = JSON.parse(body);
        assert.deepEqual(decision, { _tag: "pairing-code", access: decision.access, code: fixturePairCode });
        assert.equal(authorization.resource, endpoint + "/mcp");
        assert.equal(authorization.redirect_uri, redirectUri);
        assert.equal(authorization.response_type, "code");
        assert.equal(authorization.code_challenge_method, "S256");
        decisions.push(decision.access);
        const target = new URL(redirectUri);
        target.search = new URLSearchParams({ code: authCode, state: authorization.state, iss: endpoint }).toString();
        authorized = { challenge: authorization.code_challenge, access: decision.access };
        return json(200, { redirectTo: target.href });
      }
      if (request.url === "/oauth/mcp/token") {
        assert.equal(request.headers["content-type"], "application/x-www-form-urlencoded");
        const form = new URLSearchParams(body);
        assert(authorized);
        assert.equal(form.get("grant_type"), "authorization_code");
        assert.equal(form.get("client_id"), "fixture-client");
        assert.equal(form.get("redirect_uri"), redirectUri);
        assert.equal(form.get("resource"), endpoint + "/mcp");
        assert.equal(form.get("code"), authCode);
        const verifier = form.get("code_verifier");
        assert(verifier);
        assert.equal(createHash("sha256").update(verifier).digest("base64url"), authorized.challenge);
        const scope = "orchestration:read orchestration:operate" +
          (authorized.access === "full-access" ? " settings:write source-control:write" : "");
        const accessToken = `fixture.${randomBytes(16).toString("hex")}`;
        authorized = undefined;
        tokens.add(accessToken);
        return json(200, { access_token: accessToken, token_type: "Bearer", expires_in: 2_592_000, scope });
      }
      if (request.url === "/oauth/mcp/revoke") {
        const token = new URLSearchParams(body).get("token");
        assert(token && tokens.delete(token));
        revoked.push(token);
        response.writeHead(200).end();
        return;
      }
      assert.equal(request.url, "/mcp");
      assert.equal(request.method, "POST");
      assert.equal(request.headers["mcp-protocol-version"], "2026-07-28");
      const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
      assert(token && tokens.has(token));
      const { id, method, params } = JSON.parse(body);
      assert.equal(method, "tools/call");
      assert.equal(request.headers["mcp-method"], "tools/call");
      assert.equal(request.headers["mcp-name"], params.name);
      calls.push({ name: params.name, args: params.arguments, ceiling: request.headers["t3-mode-limit"] as string | undefined });
      const rpc = (structuredContent: object) => json(200, { jsonrpc: "2.0", id, result: { structuredContent } });
      if (params.name === failTool) {
        return json(200, { jsonrpc: "2.0", id, result: { isError: true, structuredContent: { message: token } } });
      }
      switch (params.name) {
        case "t3_project_list": return rpc({ projects: [fixtureProject], nextCursor: null });
        case "orchestrator_capabilities": return rpc({ providers: [fixtureProvider] });
        case "t3_environment_links": return rpc({ environmentId: "fixture-host", links: [] });
        case "t3_thread_list": return rpc({ threads: [fixtureThread], nextCursor: null, total: 1 });
        case "t3_thread_read": return rpc({ thread: fixtureThread });
        case "t3_pending_request": return rpc({ requestIds: ["fixture-question"] });
        case "t3_thread_launch": return rpc({ threadId: "fixture-launched" });
        case "t3_thread_send":
          response.writeHead(200, { "content-type": "text/event-stream" }).end(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: {} } })}\n\n`);
          return;
        case "t3_thread_interrupt": return rpc({ threadId: fixtureThread.threadId, status: "interrupt_requested" });
        case "t3_thread_organize": return rpc({ sequence: 1 });
        // endedThere means T3 terminated the MCP session on the linked peer.
        case "t3_environment_unlink": return rpc({ environmentId: params.arguments.environmentId, removed: true, endedThere: true });
        default: assert.fail("unexpected mock T3 method");
      }
    } catch (error) {
      t.diagnostic(error instanceof Error ? error.message : "mock failed");
      json(500, {});
    }
  });
  server.listen(0, loopback);
  await once(server, "listening");
  const address = server.address();
  assert(address !== null && typeof address === "object");
  endpoint = `http://${loopback}:${address.port}`;
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return {
    endpoint, redirectUri, calls, tokens, revoked, decisions,
    fail(name: string) { failTool = name; },
    async browserApproval(rawUrl: string, access = "approval-required") {
      const url = new URL(rawUrl);
      assert.equal(url.origin, endpoint);
      assert.equal(url.pathname, "/oauth/mcp/authorize");
      assert.equal(url.searchParams.get("client_id"), "fixture-client");
      assert.equal(url.searchParams.get("redirect_uri"), redirectUri);
      assert.equal(url.searchParams.get("response_type"), "code");
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.equal(url.searchParams.get("resource"), endpoint + "/mcp");
      const state = url.searchParams.get("state");
      const challenge = url.searchParams.get("code_challenge");
      assert(state && challenge);
      const response = await fetch(url, { redirect: "manual" });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), "/connect-agent");
      await response.body?.cancel();
      authorized = { challenge, access };
      return { state, code: authCode, issuer: endpoint };
    },
  };
}
