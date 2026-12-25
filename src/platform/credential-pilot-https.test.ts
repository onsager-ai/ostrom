import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { ServerResponse } from "node:http";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { generateEd25519Keypair, signPopRequest } from "./connector-protocol.ts";
import { createPilotWorkspace, CredentialPilot, type PilotSession } from "./credential-pilot.ts";
import { callPilotHttps as call, pilotHttpsHandler, type PilotClient, type PilotPair } from "./credential-pilot-https.ts";
import { a, b, seedManagers, status } from "./credential-pilot-roster.fixture.ts";

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "pilot-tls-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = join(directory, "key.pem"), cert = join(directory, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert],
    { stdio: "ignore" });
  const ca = readFileSync(cert, "utf8");
  const workspace = createPilotWorkspace();
  const tenant = "fixture";
  const pairs = new Map<string, PilotPair>();
  let pilot = new CredentialPilot(workspace.id);
  seedManagers(pilot);
  let handler = pilotHttpsHandler(pilot, tenant, pairs);
  type Fault = "drop" | "wrong-receipt" | "wrong-lane" | "wrong-key";
  let fault: Fault | undefined;
  let calls = 0;
  const server = createServer({ cert: ca, key: readFileSync(key) }, async (req, res) => {
    calls++;
    const mode = fault;
    fault = undefined;
    if (!mode) return handler(req, res);
    // Run the actual authority to completion but withhold its reply.
    await handler(req, new ServerResponse(req));
    if (mode === "drop") return req.socket.destroy();
    res.writeHead(200, { "Content-Type": "application/json" });
    if (mode === "wrong-lane" || mode === "wrong-key") {
      const laneId = pilot.roster.getLaneBySlug(mode === "wrong-lane" ? b.threadId : a.threadId)!.id;
      res.end(JSON.stringify({ exitCode: 0, checkpoints: [{ laneId, checkpoint_id: "other",
        original_author: { laneId }, idempotency_key: mode === "wrong-key" ? "other" : status.idempotency_key }] }));
      return;
    }
    res.end(JSON.stringify({ exitCode: 0, write_state: "committed", idempotency_key: "other",
      checkpoint_id: "other", replayed: false, original_author: { credentialId: "other" } }));
  });
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    pilot.close();
    workspace.remove();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  function enroll(session: PilotSession) {
    const enrollment = pilot.enroll(session.threadId, session);
    const { credential_id: credentialId, binding_id: bindingId, host } = enrollment.session;
    const { privateKeyPem, publicKeySpki } = generateEd25519Keypair();
    const pair = { tenant, host, credentialId, publicKeySpki, expiresAt: Date.now() + 120_000 };
    pairs.set(credentialId, pair);
    const laneId = pilot.roster.getLaneBySlug(session.threadId)!.id;
    const client: PilotClient = { tenant, host, laneId, credentialId, ca, port, privateKeyPem, bearer: enrollment.copyFixtureKey() };
    return { client, bindingId, pair };
  }
  return {
    enroll, pairs, calls: () => calls, revoke: (id: string) => pilot.revoke(id),
    fault: (mode: Fault) => { fault = mode; },
    restart() {
      pilot.close();
      pilot = new CredentialPilot(workspace.id);
      // Deliberately retain the pair map to prove it cannot restore an enrollment.
      handler = pilotHttpsHandler(pilot, tenant, pairs);
    },
  };
}

test("HTTPS requires both the enrolled key and fresh proof from its paired host", async t => {
  const f = await fixture(t);
  const { client, bindingId } = f.enroll(a);
  const other = f.enroll(b);
  const proof = { timestamp: String(Date.now()), nonce: randomUUID() };
  const me = await call(client, "whoami", {}, proof);
  assert.equal(me.endpoint, "https");
  assert.equal(me.lane, a.threadId);
  assert.equal(me.identity_assurance, "enrolled_key_only");
  assert.ok(!JSON.stringify(me).includes(client.bearer));
  assert.equal((await call(client, "whoami", {}, proof)).exitCode, 3);
  assert.equal((await call(client, "whoami", {}, { timestamp: "1", nonce: randomUUID() })).exitCode, 3);
  for (const change of [{ tenant: "elsewhere" }, { host: "other" }, { credentialId: other.client.credentialId },
    { privateKeyPem: other.client.privateKeyPem }, { bearer: other.client.bearer }]) {
    assert.equal((await call({ ...client, ...change }, "checkpoint_add", status)).exitCode, 3);
  }
  const copy = { ...client };
  assert.equal((await call(copy, "decision_create", {})).denial_reason, "scope_insufficient");
  assert.equal((await call(copy, "checkpoint_add", { ...status, lane: b.threadId })).denial_reason, "lane_mismatch");
  assert.equal((await call(copy, "checkpoint_add", { ...status, threadId: b.threadId })).denial_reason, "identity_override_denied");
  assert.equal((await call(copy, "checkpoint_add", { ...status, kind: "shipped" })).denial_reason, "scope_insufficient");
  assert.deepEqual((await call(client, "checkpoint_list", {})).checkpoints, []);
  const saved = await call(copy, "checkpoint_add", status);
  assert.equal(saved.exitCode, 0);
  assert.equal((saved.original_author as { credentialId: string }).credentialId, client.credentialId);
  assert.deepEqual((await call(other.client, "checkpoint_list", {})).checkpoints, []);
  f.revoke(bindingId);
  assert.equal((await call(copy, "checkpoint_add", status)).denial_reason, "enrollment_inactive");
  assert.equal((await call(other.client, "whoami", {})).exitCode, 0);
  f.pairs.set(other.client.credentialId, { ...other.pair, expiresAt: Date.now() });
  assert.equal((await call(other.client, "whoami", {})).exitCode, 3);
  f.pairs.delete(other.client.credentialId);
  assert.equal((await call(other.client, "whoami", {})).exitCode, 3);
});

test("direct requests cannot change the signed body, add a query string or duplicate the bearer", async t => {
  const f = await fixture(t);
  const { client } = f.enroll(a);
  const { tenant, host, credentialId, privateKeyPem, port, ca } = client;
  const path = "/v1/pilot/call";
  const body = JSON.stringify({ tenant, host, credentialId, name: "checkpoint_add", args: status });
  const bearer = "Bearer " + client.bearer;
  for (const mode of ["body", "query", "duplicate"]) {
    const timestamp = String(Date.now()), nonce = randomUUID();
    const signature = signPopRequest({ method: "POST", path, body, timestamp, nonce, privateKeyPem });
    const code = await new Promise<number | undefined>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, ca, method: "POST", agent: false,
        path: mode === "query" ? path + "?lane=other" : path,
        headers: { Authorization: mode === "duplicate" ? [bearer, bearer] : bearer,
          "Content-Type": "application/json", "X-Ostrom-Timestamp": timestamp,
          "X-Ostrom-Nonce": nonce, "X-Ostrom-Signature": signature },
      }, res => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end(mode === "body" ? body.replace(status.summary, "Changed") : body);
    });
    assert.equal(code, 403, mode);
  }
  assert.deepEqual((await call(client, "checkpoint_list", {})).checkpoints, []);
});

test("HTTPS distinguishes failed TLS from lost replies and reconciles across restart without resending", async t => {
  const f = await fixture(t);
  const { client } = f.enroll(a);
  const refused = await call({ ...client, ca: "" }, "checkpoint_add", status);
  assert.equal(refused.exitCode, 4);
  assert.equal(refused.write_state, "not_written");
  assert.equal(f.calls(), 0);
  const proof = { timestamp: String(Date.now()), nonce: randomUUID() };
  f.fault("drop");
  const lost = await call(client, "checkpoint_add", status, proof);
  assert.equal(lost.exitCode, 5);
  assert.equal(lost.write_state, "unknown");
  const lookup = { idempotency_key: status.idempotency_key, limit: 1 };
  assert.deepEqual(lost.reconcile_action, { tool: "checkpoint_list", args: lookup });
  assert.equal(f.calls(), 1);
  f.restart();
  assert.equal((await call(client, "checkpoint_add", status, proof)).denial_reason, "enrollment_inactive");
  const next = f.enroll(a).client;
  assert.equal((await call(client, "checkpoint_list", lookup)).denial_reason, "enrollment_inactive");
  for (const fault of ["wrong-key", "wrong-lane"] as const) {
    f.fault(fault);
    assert.equal((await call(next, "checkpoint_list", lookup)).error_code, "unconfirmed");
  }
  const recovered = await call(next, "checkpoint_list", lookup);
  const rows = recovered.checkpoints as Array<{ original_author: { credentialId: string }; checkpoint_id: string }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.original_author.credentialId, client.credentialId);
  const replay = await call(next, "checkpoint_add", status);
  assert.equal(replay.checkpoint_id, rows[0]!.checkpoint_id);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.original_author, rows[0]!.original_author);
  const conflict = await call(next, "checkpoint_add", { ...status, summary: "Changed" });
  assert.equal(conflict.exitCode, 6);
  assert.deepEqual(conflict.reconcile_action, lost.reconcile_action);
  f.fault("wrong-receipt");
  assert.equal((await call(next, "checkpoint_add", status)).write_state, "unknown");
  assert.deepEqual((await call(next, "checkpoint_list", {})).checkpoints, rows);
});
