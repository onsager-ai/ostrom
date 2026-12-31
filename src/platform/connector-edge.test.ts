import assert from "node:assert/strict";
import { randomUUID, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { dispatchPlatformRequest } from "./api.ts";
import { ConnectorHub, parseConnectorListen, startConnectorEdgeServer } from "./connector-edge.ts";
import {
  CONNECTOR_DAY_MS, CONNECTOR_INSTRUCTION_TTL_MS, CONNECTOR_MAX_BODY_BYTES, CONNECTOR_PAIRING_TTL_MS,
  computeKeyFingerprint, generateEd25519Keypair, loadOrCreateServerSigningKey, NonceReplayCache,
  sha256Hex, signInstructionEnvelope, signPopRequest, verifyInstructionEnvelope, verifyPopRequest,
} from "./connector-protocol.ts";
import type { ConnectorKeypair, InstructionEnvelope, SignedInstructionEnvelope } from "./connector-protocol.ts";
import { M4Control } from "./m4-control.ts";
import { createServerWritePolicyConfig } from "./m4-write-policy.ts";
import { PlatformStore } from "./store.ts";
import { T3OrchestratorAdapter } from "./t3-orchestrator-adapter.ts";

const edge = "/v1/connector";
const m4 = "/v1/m4";
const email = "owner@example.test";
const epoch = Date.parse("2026-12-01T00:00:00.000Z");

interface Pairing {
  requestId: string;
  deviceCode: string;
  userCode: string;
  keyFingerprint: string;
  expiresAt: string;
  pollIntervalMs: number;
}

interface Credential {
  status: "approved";
  hostId: string;
  connectorToken: string;
  expiresAt: string;
  serverPublicKeySpki: string;
}

async function json<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status);
  return await response.json() as T;
}

test("Ed25519 keys persist privately and signatures bind exact request and instruction bytes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ostrom-connector-key-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "connector");
  const keys = loadOrCreateServerSigningKey(stateDir);
  assert.deepEqual(loadOrCreateServerSigningKey(stateDir), keys);
  assert.equal(statSync(stateDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(stateDir, "connector-ed25519.pem")).mode & 0o777, 0o600);
  const other = generateEd25519Keypair();
  assert.match(computeKeyFingerprint(keys.publicKeySpki), /^[a-f0-9]{64}$/);
  assert.equal(computeKeyFingerprint(keys.publicKeySpki.replaceAll("\n", "\r\n")), computeKeyFingerprint(keys.publicKeySpki));
  assert.notEqual(computeKeyFingerprint(other.publicKeySpki), computeKeyFingerprint(keys.publicKeySpki));
  assert.throws(() => computeKeyFingerprint(keys.privateKeyPem));

  const pop = { method: "POST", path: edge + "/heartbeat", timestamp: String(epoch), body: "{}", nonce: randomUUID() };
  const verified = { ...pop, signatureB64: signPopRequest({ ...pop, privateKeyPem: keys.privateKeyPem }),
    publicKeySpki: keys.publicKeySpki, nowMs: epoch };
  assert(verifyPopRequest(verified));
  for (const change of [{ method: "GET" }, { path: edge + "/results" }, { body: "{ }" }, { nonce: randomUUID() },
    { nowMs: epoch + 30_001 }, { nowMs: epoch - 30_001 }, { publicKeySpki: other.publicKeySpki }]) {
    assert.equal(verifyPopRequest({ ...verified, ...change }), false);
  }

  const envelope: InstructionEnvelope = {
    instructionId: "fixture-instruction", hostId: "host-alpha", action: "start_session",
    payload: { projectId: "project-alpha", title: "Café\nProject" },
    issuedAt: new Date(epoch).toISOString(), expiresAt: new Date(epoch + CONNECTOR_INSTRUCTION_TTL_MS).toISOString(),
  };
  const signed = signInstructionEnvelope(envelope, keys.privateKeyPem);
  assert.deepEqual(JSON.parse(signed.payload), envelope);
  assert(verify(null, Buffer.from(signed.payload, "utf8"), keys.publicKeySpki, Buffer.from(signed.signatureB64, "base64")));
  assert(verifyInstructionEnvelope(signed, keys.publicKeySpki));
  const withWhitespace = { ...signed, payload: signed.payload + "\n" };
  assert.deepEqual(JSON.parse(withWhitespace.payload), envelope);
  assert.equal(verifyInstructionEnvelope(withWhitespace, keys.publicKeySpki), false);
  assert.equal(verifyInstructionEnvelope(signed, other.publicKeySpki), false);
  const replay = new NonceReplayCache({ maxPerScope: 256, maxEntries: 16_384 });
  assert(replay.accept("host-alpha", pop.nonce, epoch));
  assert.equal(replay.accept("host-alpha", pop.nonce, epoch + 60_000), false);
  assert(replay.accept("host-beta", pop.nonce, epoch));
  assert(replay.accept("host-alpha", pop.nonce, epoch + 60_001));
});

test("the nonce cache bounds each scope and restores capacity after expiry", () => {
  const replay = new NonceReplayCache({ maxPerScope: 256, maxEntries: 16_384 });
  for (let i = 0; i < 256; i++) assert(replay.accept("pairing-alpha", String(i), epoch));
  assert.equal(replay.accept("pairing-alpha", "next", epoch), false);
  assert(replay.accept("pairing-beta", "next", epoch));
  assert.equal(replay.accept("pairing-alpha", "0", epoch + 60_000), false);
  assert(replay.accept("pairing-alpha", "next", epoch + 60_001));
});

const jsonHeaders = { "Content-Type": "application/json" };

async function fixture(t: TestContext, allowedHosts: readonly string[] = [], env = process.env) {
  let clock = epoch;
  const keys = generateEd25519Keypair();
  const store = PlatformStore.open(":memory:", { now: () => new Date(clock) });
  const hub = new ConnectorHub(store, keys, () => clock);
  const server = await startConnectorEdgeServer({ host: "127.0.0.1", port: 0, store, hub, allowedHosts, heartbeatMs: 20, env });
  t.after(async () => {
    await server.close();
    store.close();
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const inbound = new T3OrchestratorAdapter({ secretDirectory: "", redirectUri: undefined, binding: () => null });
  const control = new M4Control(store, inbound, createServerWritePolicyConfig({
    chiefPmSessionId: "protected-session", ownerEmails: [email],
  }), hub);

  function api(method: string, path: string, payload?: unknown, identity = email) {
    return dispatchPlatformRequest(store, method, m4 + path, async () => payload, {
      control, authenticate: async () => identity,
    });
  }

  async function confirmed(path: string, action: string, payload: object, target: object = {}) {
    const { body } = await api("POST", "/confirmations", { action, ...target });
    const { confirmationToken } = body as { confirmationToken: string };
    assert.equal(typeof confirmationToken, "string");
    return api("POST", path, { ...payload, confirmationToken });
  }

  function signedRequest(path: string, key: ConnectorKeypair, payload?: unknown, credential?: Credential,
    { nonce = randomUUID(), timestamp = String(clock) }: { nonce?: string; timestamp?: string } = {}) {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const method = payload === undefined ? "GET" : "POST";
    const address = edge + path;
    const signatureB64 = signPopRequest({ method, path: address, body, timestamp, nonce, privateKeyPem: key.privateKeyPem });
    return fetch(origin + address, {
      method, ...(method === "POST" ? { body } : {}),
      headers: {
        ...(method === "POST" ? jsonHeaders : {}),
        "X-Ostrom-Timestamp": timestamp, "X-Ostrom-Nonce": nonce, "X-Ostrom-Signature": signatureB64,
        ...(credential === undefined ? {} : {
          Authorization: `Bearer ${credential.connectorToken}`, "X-Ostrom-Host": credential.hostId,
        }),
      },
    });
  }

  async function start(key: ConnectorKeypair, connectorKind = "t3") {
    return json<Pairing>(await fetch(origin + edge + "/pair/start", { method: "POST", headers: jsonHeaders, body: JSON.stringify({
      hostLabel: "host-alpha", connectorKind, detectedTools: [connectorKind], publicKeySpki: key.publicKeySpki,
    }) }), 201);
  }

  function poll(pairing: Pairing, key: ConnectorKeypair) {
    return signedRequest("/pair/poll", key, { deviceCode: pairing.deviceCode });
  }

  async function approve(pairing: Pairing, key: ConnectorKeypair, hostId?: string) {
    const target = { userCode: pairing.userCode, ...(hostId === undefined ? {} : { hostId }) };
    const approval = await confirmed("/connector-pairings/approve", "connector_pair_approve", target, target);
    const credential = await json<Credential>(await poll(pairing, key), 200);
    assert.equal(credential.status, "approved");
    assert.deepEqual(approval.body, { hostId: credential.hostId, expiresAt: credential.expiresAt });
    return credential;
  }

  return { api, approve, confirmed, start, poll, signedRequest, keys, store, hub, origin, advance: (ms: number) => { clock += ms; } };
}

async function eventStream(response: Response, serverPublicKeySpki: string) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-accel-buffering"), "no");
  assert(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function next() {
    while (!buffer.includes("\n\n")) {
      const { done, value } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return frame;
  }
  return {
    next, close: () => reader.cancel(),
    async instruction() {
      let frame = await next();
      while (frame === ": ping") frame = await next();
      assert(frame !== null && frame.startsWith("event: instruction\ndata: "));
      const signed = JSON.parse(frame.slice("event: instruction\ndata: ".length)) as SignedInstructionEnvelope;
      assert.deepEqual(Object.keys(signed).sort(), ["payload", "signatureB64"]);
      assert(verifyInstructionEnvelope(signed, serverPublicKeySpki));
      return JSON.parse(signed.payload) as InstructionEnvelope;
    },
  };
}

test("the connector edge has dedicated bounded routes and loopback-only configuration", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(parseConnectorListen("127.0.0.1:4823"), { host: "127.0.0.1", port: 4823 });
  assert.deepEqual(parseConnectorListen("[::1]:4823"), { host: "::1", port: 4823 });
  for (const address of ["example.test:4823", "0.0.0.0:4823", "127.0.0.1:0", "127.0.0.1:65536", ""]) {
    assert.throws(() => parseConnectorListen(address), /loopback/);
  }
  for (const path of ["/", m4 + "/hosts", edge + "/events?extra=1"]) {
    await json(await fetch(f.origin + path), 404);
  }
  const pairStart = (body: string) => fetch(f.origin + edge + "/pair/start", { method: "POST", headers: jsonHeaders, body });
  await json(await pairStart("x".repeat(CONNECTOR_MAX_BODY_BYTES + 1)), 413);
  const invalidKey = JSON.stringify({ hostLabel: "host-alpha", connectorKind: "t3", detectedTools: [], publicKeySpki: f.keys.privateKeyPem });
  for (let i = 1; i < 20; i++) await json(await pairStart(invalidKey), 400);
  assert.equal((await json<{ code: string }>(await pairStart(invalidKey), 429)).code, "rate_limited");
  f.advance(60_000);
  await json(await pairStart(invalidKey), 400);
});

test("pairing starts have independent client IP quotas and a shared sliding cap", async (t) => {
  const f = await fixture(t);
  const start = (ip: string) => fetch(f.origin + edge + "/pair/start", {
    method: "POST", headers: { ...jsonHeaders, "CF-Connecting-IP": ip }, body: "{}",
  });
  for (let i = 0; i < 20; i++) await json(await start("192.0.2.1"), 400);
  assert.equal((await json<{ code: string }>(await start("192.0.2.1"), 429)).code, "rate_limited");
  f.advance(30_000);
  for (const ip of ["192.0.2.2", "192.0.2.3"]) {
    for (let i = 0; i < 20; i++) await json(await start(ip), 400);
  }
  f.advance(29_999);
  assert.equal((await json<{ code: string }>(await start("192.0.2.4"), 429)).code, "rate_limited");
  f.advance(1);
  for (let i = 0; i < 20; i++) await json(await start("192.0.2.4"), 400);
  assert.equal((await json<{ code: string }>(await start("192.0.2.5"), 429)).code, "rate_limited");
});

test("the edge requires an allowed Host, forbids Origin and accepts only JSON POSTs", async (t) => {
  const { origin } = await fixture(t, ["connect.example.test"]);
  const { host, port } = new URL(origin);
  function events(headers: Record<string, string>) {
    return new Promise<{ status: number | undefined; code: string }>((resolve, reject) => {
      const request = httpRequest(origin + edge + "/events", { headers, setHost: false }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { body += chunk; });
        response.on("error", reject);
        response.on("end", () => {
          try {
            resolve({ status: response.statusCode, code: (JSON.parse(body) as { code: string }).code });
          } catch (error) {
            reject(error);
          }
        });
      });
      request.on("error", reject);
      request.end();
    });
  }

  assert.deepEqual(await events({}), { status: 403, code: "invalid_host" });
  for (const Host of ["foreign.example.test", "connect.example.test:8080"]) {
    assert.deepEqual(await events({ Host }), { status: 403, code: "invalid_host" });
  }
  for (const Origin of [origin, "null", ""]) {
    assert.deepEqual(await events({ Host: host, Origin }), { status: 403, code: "cross_origin_forbidden" });
  }
  for (const Host of [host, `localhost:${port}`, `[::1]:${port}`, "CONNECT.EXAMPLE.TEST", "connect.example.test:443", "connect.example.test:80"]) {
    assert.deepEqual(await events({ Host }), { status: 401, code: "invalid_credential" });
  }

  const post = (contentType: string) => fetch(origin + edge + "/pair/start", {
    method: "POST", headers: { "Content-Type": contentType }, body: "{}",
  });
  for (const contentType of ["text/plain", "application/jsonp"]) {
    assert.equal((await json<{ code: string }>(await post(contentType), 415)).code, "unsupported_media_type");
  }
  await json(await post("application/json; charset=utf-8"), 400);
});

test("pairing confirmation tokens bind the normalized user code for approval and denial", async (t) => {
  const f = await fixture(t);
  const first = await f.start(f.keys);
  const second = await f.start(f.keys);
  const normalizedTarget = { userCode: ` ${first.userCode.toLowerCase()} ` };
  for (const operation of ["approve", "deny"]) {
    const route = "/connector-pairings/" + operation;
    const { body } = await f.api("POST", "/confirmations", {
      action: "connector_pair_" + operation, ...normalizedTarget,
    });
    const { confirmationToken } = body as { confirmationToken: string };
    await assert.rejects(f.api("POST", route, { userCode: second.userCode, confirmationToken }), { code: "confirmation_required" });
  }
  await f.confirmed("/connector-pairings/deny", "connector_pair_deny", { userCode: first.userCode }, normalizedTarget);
  assert.deepEqual(await json(await f.poll(first, f.keys), 200), { status: "denied" });
  assert.deepEqual(await json(await f.poll(second, f.keys), 200), { status: "pending" });
});

test("pairing requires owner approval and PoP, consumes a token once, and expires abandoned handoffs", async (t) => {
  const f = await fixture(t);
  const key = generateEd25519Keypair();
  const pair = await f.start(key, "paseo");
  assert.match(pair.userCode, /^[2-9A-HJKM-NP-Z]{4}-[2-9A-HJKM-NP-Z]{4}$/);
  assert.equal(pair.pollIntervalMs, 3000);
  assert.equal(pair.keyFingerprint, computeKeyFingerprint(key.publicKeySpki));
  assert.equal(Date.parse(pair.expiresAt) - epoch, CONNECTOR_PAIRING_TTL_MS);
  await assert.rejects(f.api("GET", "/connector-pairings", undefined, "other@example.test"), { code: "owner_identity_required" });
  const listed = await f.api("GET", "/connector-pairings");
  assert.match(JSON.stringify(listed.body), /host-alpha/);
  assert(!JSON.stringify(listed.body).includes(pair.deviceCode));
  await json(await f.poll(pair, f.keys), 401);
  assert.deepEqual(await json(await f.poll(pair, key), 200), { status: "pending" });
  await assert.rejects(f.api("POST", "/connector-pairings/approve", { userCode: pair.userCode }), { code: "confirmation_required" });
  const credential = await f.approve(pair, key);
  assert.equal(credential.serverPublicKeySpki, f.keys.publicKeySpki);
  assert.equal(Date.parse(credential.expiresAt) - epoch, 30 * CONNECTOR_DAY_MS);
  assert.equal(f.store.getConnectorCredential(credential.hostId)?.tokenHash, sha256Hex(credential.connectorToken));
  assert.equal(f.store.getOrchestratorHost(credential.hostId)?.status, "pending");
  assert.deepEqual(await json(await f.poll(pair, key), 200), { status: "expired" });
  const hosts = JSON.stringify((await f.api("GET", "/hosts")).body);
  assert(!hosts.includes(credential.connectorToken));
  assert(!hosts.includes(sha256Hex(credential.connectorToken)));
  assert.match(hosts, /"transport":"outbound_connector"/);
  assert.match(hosts, /"connectorConnected":false/);

  const denied = await f.start(key);
  const denyTarget = { userCode: denied.userCode };
  await f.confirmed("/connector-pairings/deny", "connector_pair_deny", denyTarget, denyTarget);
  assert.deepEqual(await json(await f.poll(denied, key), 200), { status: "denied" });
  const abandoned = await f.start(key);
  const abandonTarget = { userCode: abandoned.userCode };
  await f.confirmed("/connector-pairings/approve", "connector_pair_approve", abandonTarget, abandonTarget);
  f.advance(120_000);
  assert.deepEqual(await json(await f.poll(abandoned, key), 200), { status: "expired" });
  const pending = await f.start(key);
  f.advance(CONNECTOR_PAIRING_TTL_MS);
  assert.deepEqual(await json(await f.poll(pending, key), 200), { status: "expired" });
  assert.deepEqual((await f.api("GET", "/connector-pairings")).body, { pairings: [] });
  assert.deepEqual(f.store.listOperatorAudit({ action: "connector_pair_deny" }).map(({ outcome }) => outcome), ["succeeded", "intent"]);
});

test("starting a pairing prunes expired approvals and expires undelivered credentials", async (t) => {
  const f = await fixture(t);
  const abandoned = await f.start(f.keys);
  const target = { userCode: abandoned.userCode };
  const approval = await f.confirmed("/connector-pairings/approve", "connector_pair_approve", target, target);
  const { hostId } = approval.body as { hostId: string };
  assert.equal(f.store.getConnectorCredential(hostId)?.status, "pending");
  f.advance(CONNECTOR_PAIRING_TTL_MS);
  const replacement = await f.start(f.keys);
  assert.equal(f.store.getConnectorPairingByDeviceHash(sha256Hex(abandoned.deviceCode)), null);
  assert.equal(f.store.getConnectorCredential(hostId)?.status, "expired");
  assert.equal(f.store.getConnectorCredential(hostId)?.expiresAt, abandoned.expiresAt);
  assert.equal((await f.approve(replacement, f.keys, hostId)).hostId, hostId);
});

test("an authenticated host can use 320 distinct nonces in the same second", async (t) => {
  const f = await fixture(t);
  const credential = await f.approve(await f.start(f.keys), f.keys);
  // The fixture clock stays fixed, so all requests share the same replay window.
  for (let i = 0; i < 320; i++) {
    await json(await f.signedRequest("/heartbeat", f.keys, {}, credential, { nonce: `burst-nonce-${String(i).padStart(4, "0")}` }), 200);
  }
});

test("SSE routes signed instructions without owner credentials and rejects replay, late results and revoked hosts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ostrom-connector-maintenance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "ostrom");
  mkdirSync(directory, { mode: 0o700 });
  const marker = join(directory, "maintenance");
  const f = await fixture(t, [], { XDG_STATE_HOME: root });
  const key = generateEd25519Keypair();
  const credential = await f.approve(await f.start(key), key);
  const { hostId } = credential;
  const action = { action: "list_projects", payload: {} } as const;
  await assert.rejects(f.hub.dispatch(hostId, action), { status: 503, code: "host_offline" });
  await assert.rejects(f.confirmed("/sessions/start", "start", { hostId, projectId: "project-alpha", driver: "codex" }, { hostId }),
    { status: 503, code: "host_offline" });
  const nonce = randomUUID();
  const heartbeat = () => f.signedRequest("/heartbeat", key, {}, credential, { nonce });
  assert.deepEqual(await json(await heartbeat(), 200), { ok: true, expiresAt: credential.expiresAt });
  assert.equal(f.store.getOrchestratorHost(hostId)?.status, "pending");
  assert.equal((await json<{ code: string }>(await heartbeat(), 401)).code, "replayed_nonce");
  const skewed = await f.signedRequest("/events", key, undefined, credential, { timestamp: String(epoch - 30_001) });
  assert.equal((await json<{ code: string }>(skewed, 401)).code, "invalid_pop");
  await json(await f.signedRequest("/heartbeat", key, {}, { ...credential, connectorToken: "a".repeat(43) }), 401);

  const superseded = await eventStream(await f.signedRequest("/events", key, undefined, credential), credential.serverPublicKeySpki);
  assert.equal(await superseded.next(), ": ping");
  const stream = await eventStream(await f.signedRequest("/events", key, undefined, credential), credential.serverPublicKeySpki);
  let last = await superseded.next();
  while (last === ": ping") last = await superseded.next();
  assert.equal(last, null);
  const hosts = JSON.stringify((await f.api("GET", "/hosts")).body);
  assert.match(hosts, /"connectorConnected":true/);
  assert.match(hosts, /"status":"reachable"/);
  assert.equal(f.store.getOrchestratorHost(hostId)?.connectorLastSeenAt, new Date(epoch).toISOString());

  const read = f.api("GET", `/hosts/${hostId}/projects`);
  const reading = await stream.instruction();
  assert.equal(reading.action, "list_projects");
  assert.equal(Date.parse(reading.expiresAt) - Date.parse(reading.issuedAt), CONNECTOR_INSTRUCTION_TTL_MS);
  const projects = [{ id: "project-alpha", title: "Project alpha" }];
  const readResult = { instructionId: reading.instructionId, ok: true, result: projects };
  writeFileSync(marker, "", { mode: 0o600 });
  const refusal = await f.signedRequest("/results", key, readResult, credential);
  assert.equal(refusal.status, 503);
  assert.equal(refusal.headers.get("cache-control"), "no-store");
  await refusal.text();
  assert.deepEqual(f.hub.drainCounts(), { streams: 1, pendingInstructions: 1, handoffs: 0 });
  assert.equal(await stream.next(), ": ping");
  unlinkSync(marker);
  await json(await f.signedRequest("/results", key, readResult, credential), 200);
  assert.deepEqual((await read).body, { projects });
  await json(await f.signedRequest("/results", key, readResult, credential), 404);

  const write = f.confirmed("/sessions/start", "start", { hostId, projectId: "project-alpha", driver: "codex" }, { hostId });
  const writing = await stream.instruction();
  assert.deepEqual(writing, {
    action: "start_session", hostId, instructionId: writing.instructionId,
    payload: { projectId: "project-alpha", driver: "codex", runtimeCeiling: "approval-required" },
    issuedAt: new Date(epoch).toISOString(), expiresAt: new Date(epoch + CONNECTOR_INSTRUCTION_TTL_MS).toISOString(),
  });
  const session = { hostId, sessionId: "session-alpha", title: "Session alpha", driver: "codex", hasPendingQuestion: false,
    runtimeCeiling: "approval-required", capabilities: [] };
  await json(await f.signedRequest("/results", key, { instructionId: writing.instructionId, ok: true, result: session }, credential), 200);
  assert.deepEqual((await write).body, { session });

  const timeout = assert.rejects(f.hub.dispatch(hostId, action, { timeoutMs: 30 }), { status: 504, code: "instruction_timeout" });
  const late = await stream.instruction();
  await timeout;
  await json(await f.signedRequest("/results", key, { instructionId: late.instructionId, ok: true }, credential), 404);

  const pending = assert.rejects(f.hub.dispatch(hostId, action), { status: 401, code: "host_revoked" });
  await stream.instruction();
  await f.confirmed(`/hosts/${hostId}/unlink`, "unlink", { reason: "Fixture revocation" }, { hostId, secondStep: true });
  await pending;
  let frame = await stream.next();
  while (frame === ": ping") frame = await stream.next();
  assert.equal(frame, 'event: revoked\ndata: {"reason":"host_revoked"}');
  assert.equal(await stream.next(), null);
  assert.equal(f.store.getConnectorCredential(hostId)?.tokenHash, null);
  assert.equal((await json<{ code: string }>(await f.signedRequest("/events", key, undefined, credential), 401)).code, "host_revoked");

  const replacementKey = generateEd25519Keypair();
  const replacement = await f.approve(await f.start(replacementKey), replacementKey, hostId);
  assert.equal(replacement.hostId, hostId);
  assert.notEqual(replacement.connectorToken, credential.connectorToken);
  assert.equal(f.store.getOrchestratorHost(hostId)?.keyFingerprint, computeKeyFingerprint(replacementKey.publicKeySpki));
  await f.confirmed(`/hosts/${hostId}/unlink`, "unlink", { reason: "Fixture offline revocation" }, { hostId, secondStep: true });
  assert.equal((await json<{ code: string }>(await f.signedRequest("/heartbeat", replacementKey, {}, replacement), 401)).code, "host_revoked");
});

test("outbound project and model reads reject malformed connector results", async (t) => {
  const f = await fixture(t);
  const key = generateEd25519Keypair();
  const credential = await f.approve(await f.start(key), key);
  const stream = await eventStream(await f.signedRequest("/events", key, undefined, credential), credential.serverPublicKeySpki);
  const provider = { providerInstanceId: "provider-alpha", driverKind: "codex", displayName: null, models: [{ id: "model-alpha" }] };
  for (const { resource, action, result } of [
    { resource: "projects", action: "list_projects", result: { projects: [] } },
    { resource: "projects", action: "list_projects", result: [{ id: "project-alpha", title: 42 }] },
    { resource: "models", action: "list_models", result: [{ ...provider, models: {} }] },
    { resource: "models", action: "list_models", result: [{ ...provider, models: [{ id: "model-alpha", label: null }] }] },
  ]) {
    const rejected = assert.rejects(f.api("GET", `/hosts/${credential.hostId}/${resource}`), { status: 502, code: "invalid_connector_result" });
    const envelope = await stream.instruction();
    assert.equal(envelope.action, action);
    await json(await f.signedRequest("/results", key, { instructionId: envelope.instructionId, ok: true, result }, credential), 200);
    await rejected;
  }
  const read = f.api("GET", `/hosts/${credential.hostId}/models`);
  const envelope = await stream.instruction();
  await json(await f.signedRequest("/results", key, { instructionId: envelope.instructionId, ok: true, result: [provider] }, credential), 200);
  assert.deepEqual((await read).body, { providers: [provider] });
  await stream.close();
});

test("only an owner can change the finite credential cap, lowering expires issued credentials and raising leaves them expired", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.api("GET", "/settings", undefined, "other@example.test"), { code: "owner_identity_required" });
  await assert.rejects(f.api("POST", "/settings", { credentialTtlDays: 30 }, "other@example.test"), { code: "owner_identity_required" });
  await assert.rejects(f.api("POST", "/settings", { credentialTtlDays: 30 }), { code: "confirmation_required" });
  const original = (await f.api("GET", "/settings")).body as Record<string, unknown>;
  assert.equal(original.credentialTtlDays, 30);
  assert.equal(original.minDays, 1);
  assert.equal(original.maxDays, 365);
  for (const credentialTtlDays of [0, -1, 366, null, "never", "30", 1.5]) {
    await assert.rejects(f.confirmed("/settings", "credential_ttl_update", { credentialTtlDays }), /credentialTtlDays/);
  }
  assert.deepEqual((await f.api("GET", "/settings")).body, original);
  const key = generateEd25519Keypair();
  const prior = await f.approve(await f.start(key), key);
  const stream = await eventStream(await f.signedRequest("/events", key, undefined, prior), prior.serverPublicKeySpki);
  await f.confirmed("/settings", "credential_ttl_update", { credentialTtlDays: 365 });
  assert.equal(f.store.getConnectorCredential(prior.hostId)?.expiresAt, prior.expiresAt);
  f.advance(2 * CONNECTOR_DAY_MS);
  const changed = await f.confirmed("/settings", "credential_ttl_update", { credentialTtlDays: 1 });
  assert.deepEqual(changed.body, { credentialTtlDays: 1, minDays: 1, maxDays: 365,
    updatedBy: email, updatedAt: new Date(epoch + 2 * CONNECTOR_DAY_MS).toISOString() });
  const clamped = new Date(epoch + CONNECTOR_DAY_MS).toISOString();
  assert.equal(f.store.getConnectorCredential(prior.hostId)?.expiresAt, clamped);
  assert.equal(f.hub.isConnected(prior.hostId), false);
  await stream.close();
  assert.equal((await json<{ code: string }>(await f.signedRequest("/heartbeat", key, {}, prior), 401)).code, "token_expired");
  await f.confirmed("/settings", "credential_ttl_update", { credentialTtlDays: 90 });
  assert.equal(f.store.getConnectorCredential(prior.hostId)?.expiresAt, clamped);
  assert.equal((await json<{ code: string }>(await f.signedRequest("/events", key, undefined, prior), 401)).code, "token_expired");
  const replacement = await f.approve(await f.start(key), key, prior.hostId);
  assert.equal(Date.parse(replacement.expiresAt), epoch + 92 * CONNECTOR_DAY_MS);
  assert.deepEqual(f.store.listOperatorAudit({ action: "credential_ttl_update", limit: 2 }).map(({ outcome }) => outcome),
    ["succeeded", "intent"]);
});
