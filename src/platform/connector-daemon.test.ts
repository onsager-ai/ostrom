import assert from "node:assert/strict";
import { randomBytes, sign } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { dispatchPlatformRequest } from "./api.ts";
import { runConnectorCli } from "./connector-cli.ts";
import { ConnectorEnvironmentError, runConnectorDaemon, runConnectorPair } from "./connector-daemon.ts";
import { ConnectorHub, startConnectorEdgeServer } from "./connector-edge.ts";
import {
  CONNECTOR_DAY_MS, CONNECTOR_INSTRUCTION_TTL_MS, computeKeyFingerprint, generateEd25519Keypair,
  signInstructionEnvelope, verifyPopRequest,
} from "./connector-protocol.ts";
import type { ConnectorResult, InstructionEnvelope, SignedInstructionEnvelope } from "./connector-protocol.ts";
import { clearConnectorToken, defaultLocalT3Url, readConnectorState, writeConnectorState } from "./connector-state.ts";
import type { ConnectorState } from "./connector-state.ts";
import { M4Control } from "./m4-control.ts";
import { createServerWritePolicyConfig } from "./m4-write-policy.ts";
import type { OrchestratorSession } from "./orchestrator-adapter.ts";
import { PlatformStore } from "./store.ts";
import { loopbackT3Url, parseLocalInstruction, T3LocalAdapter } from "./t3-local-adapter.ts";
import type { LocalConnectorAdapter, LocalInstruction } from "./t3-local-adapter.ts";
import { T3OrchestratorAdapter } from "./t3-orchestrator-adapter.ts";

const hostId = "host-alpha";
const stateLabel = "Host alpha";
const chief = "chief-session";
const project = { id: "project-alpha", title: "Project alpha" };

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "ostrom-connector-daemon-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakeAdapter() {
  const calls: LocalInstruction[] = [];
  const reads: string[] = [];
  const session: OrchestratorSession = {
    hostId, sessionId: "session-alpha", title: "Session alpha", driver: "antigravity", hasPendingQuestion: true,
    runtimeCeiling: "approval-required", capabilities: [],
  };
  const adapter: LocalConnectorAdapter = {
    async getEnvironmentId() { return "environment-alpha"; },
    async readSession(targetHost, targetSession) {
      reads.push(targetSession);
      return { ...session, hostId: targetHost, sessionId: targetSession };
    },
    async execute(instruction) {
      calls.push(instruction);
      if (instruction.action === "list_projects") return [project];
      if (instruction.action === "start_session") return { ...session, hostId: instruction.request.hostId };
    },
  };
  return { adapter, calls, reads, session };
}

async function edgeFixture(t: TestContext) {
  const stateDir = await tempDir(t);
  let clock = Date.now();
  const now = () => clock;
  const store = PlatformStore.open(":memory:", { now: () => new Date(clock) });
  const keys = generateEd25519Keypair();
  const serverKeyFingerprint = computeKeyFingerprint(keys.publicKeySpki);
  const hub = new ConnectorHub(store, keys, now);
  const edge = await startConnectorEdgeServer({ host: "127.0.0.1", port: 0, store, hub, heartbeatMs: 20 });
  t.after(async () => { await edge.close(); store.close(); });
  const serverUrl = `http://127.0.0.1:${edge.port}`;
  const local = fakeAdapter();
  const owner = "owner@example.test";
  const inbound = new T3OrchestratorAdapter({ secretDirectory: "", redirectUri: undefined, binding: () => null });
  const control = new M4Control(store, inbound, createServerWritePolicyConfig({
    chiefPmSessionId: chief, ownerEmails: [owner],
  }), hub);

  const api = (method: string, path: string, payload?: unknown) => dispatchPlatformRequest(
    store, method, "/v1/m4" + path, async () => payload, { control, authenticate: async () => owner },
  );

  async function confirmed(path: string, action: string, payload: object, target: object) {
    const { body } = await api("POST", "/confirmations", { action, ...target });
    const { confirmationToken } = body as { confirmationToken: string };
    assert.equal(typeof confirmationToken, "string");
    return api("POST", path, { ...payload, confirmationToken });
  }

  const unlink = (targetHost: string) => confirmed(`/hosts/${targetHost}/unlink`, "unlink",
    { reason: "Fixture revocation" }, { hostId: targetHost, secondStep: true });

  async function pair(approve = true, pin = serverKeyFingerprint) {
    return runConnectorPair({
      hostLabel: stateLabel, serverUrl, serverKeyFingerprint: pin, stateDir, localAdapter: local.adapter, now, chiefPmSessionId: chief,
      onCode: async ({ userCode, keyFingerprint, expiresAt }) => {
        assert.match(userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
        assert.equal(Date.parse(expiresAt) > clock, true);
        assert.equal(store.listPendingConnectorPairings()[0]?.keyFingerprint, keyFingerprint);
        assert.deepEqual(store.listPendingConnectorPairings()[0]?.detectedTools, ["t3"]);
        const action = approve ? "connector_pair_approve" : "connector_pair_deny";
        const route = approve ? "/connector-pairings/approve" : "/connector-pairings/deny";
        await confirmed(route, action, { userCode }, { userCode });
      },
    });
  }

  return { stateDir, now, api, confirmed, unlink, pair, hub, serverKeyFingerprint, serverPublicKeySpki: keys.publicKeySpki, ...local,
    advance(ms: number) { clock += ms; },
  };
}

test("pairing, signed reads and writes, heartbeat, and live revocation round-trip through the edge", async (t) => {
  const f = await edgeFixture(t);
  const paired = await f.pair();
  const state = await readConnectorState(f.stateDir, paired.hostId);
  assert.equal(state.runtimeCeiling, "approval-required");
  assert.equal(state.t3Url, defaultLocalT3Url);
  assert.equal(state.t3EnvironmentId, "environment-alpha");
  assert.equal(state.serverPublicKeySpki, f.serverPublicKeySpki);
  assert.equal((await stat(dirname(paired.statePath))).mode & 0o777, 0o700);
  assert.equal((await stat(paired.statePath)).mode & 0o777, 0o600);

  const controller = new AbortController();
  const connected = Promise.withResolvers<void>();
  const heartbeat = Promise.withResolvers<void>();
  let connections = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/events")) {
      connections++;
      assert(response.ok);
      connected.resolve();
    } else if (path.endsWith("/heartbeat") && response.ok) heartbeat.resolve();
    return response;
  };
  const run = runConnectorDaemon({
    stateDir: f.stateDir, hostId: paired.hostId, localAdapter: f.adapter, now: f.now,
    signal: controller.signal, heartbeatMs: 25, fetcher, env: {},
  });
  t.after(async () => { controller.abort(); await run.catch(() => {}); });
  const stopped = assert.rejects(run, { code: "host_revoked" });
  // Attach before exercising the stream so unexpected daemon exits fail the test promptly.
  void stopped.catch(() => {});
  await Promise.race([connected.promise, run]);
  assert.deepEqual((await f.api("GET", `/hosts/${paired.hostId}/projects`)).body, { projects: [project] });

  const payload = { hostId: paired.hostId, projectId: project.id, driver: "antigravity", prompt: "Inspect the fixture" };
  const write = await f.confirmed("/sessions/start", "start", payload, { hostId: paired.hostId });
  assert.deepEqual(write.body, { session: { ...f.session, hostId: paired.hostId } });
  assert.deepEqual(f.calls, [
    { action: "list_projects", request: { hostId: paired.hostId } },
    { action: "start_session", request: { ...payload, runtimeCeiling: "approval-required" } },
  ]);
  await Promise.race([heartbeat.promise, run]);

  await f.unlink(paired.hostId);
  await stopped;
  assert.equal((await readConnectorState(f.stateDir, paired.hostId)).connectorToken, undefined);
  assert.equal((await stat(paired.statePath)).mode & 0o777, 0o600);
  assert.equal(connections, 1);
});

test("a missing or malformed server key pin prevents pairing before any network request", async (t) => {
  const stateDir = await tempDir(t);
  for (const serverKeyFingerprint of [undefined, "A".repeat(64), "0".repeat(63)]) {
    await assert.rejects(runConnectorPair({
      hostLabel: stateLabel, serverUrl: "https://connect.example.test", serverKeyFingerprint, stateDir,
      localAdapter: { getEnvironmentId: () => assert.fail("probed T3 without a valid pin") },
      fetcher: () => assert.fail("started pairing without a valid pin"),
      onCode: () => assert.fail("issued a pairing code without a valid pin"),
    }), /requires a 64-character lowercase hex server key fingerprint/);
  }
  await assert.rejects(stat(join(stateDir, "connector")), { code: "ENOENT" });
});

test("pairing rejects an approved server signing key that differs from the pin", async (t) => {
  const f = await edgeFixture(t);
  const otherPin = computeKeyFingerprint(generateEd25519Keypair().publicKeySpki);
  await assert.rejects(f.pair(true, otherPin), /server key fingerprint does not match/);
  await assert.rejects(stat(join(f.stateDir, "connector")), { code: "ENOENT" });
});

test("clearing an old connector token preserves a replacement token", async (t) => {
  const f = await edgeFixture(t);
  const paired = await f.pair();
  const state = await readConnectorState(f.stateDir, paired.hostId);
  const replacement = randomBytes(32).toString("base64url");
  await writeConnectorState(f.stateDir, { ...state, connectorToken: replacement });
  await clearConnectorToken(f.stateDir, paired.hostId, state.connectorToken!);
  assert.equal((await readConnectorState(f.stateDir, paired.hostId)).connectorToken, replacement);
});

test("connector user unit uses reconnect backoff and filesystem hardening", () => {
  const unit = readFileSync(new URL("../../contrib/systemd/ostrom-connector.service", import.meta.url), "utf8");
  assert.doesNotMatch(unit, /network-online\.target/);
  assert.match(unit, /reconnect backoff covers a missing or late network/);
  for (const directive of ["StartLimitIntervalSec=300", "StartLimitBurst=5", "Nice=15", "IOSchedulingClass=idle",
    "MemoryMax=128M", "CPUQuota=15%", "UMask=0077", "NoNewPrivileges=yes", "PrivateTmp=yes", "PrivateUsers=yes",
    "ProtectSystem=strict", "ProtectHome=read-only", "ProtectKernelTunables=yes", "ReadWritePaths=%h/.local/state/ostrom",
    "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX", "LockPersonality=yes", "RestrictNamespaces=yes"])
    assert.ok(unit.includes(directive), `missing ${directive}`);
  for (const directive of ["CapabilityBoundingSet=", "PrivateDevices=yes", "ProtectKernelModules=yes", "ProtectKernelLogs=yes"])
    assert.ok(!unit.includes(directive), `unexpected incompatible directive ${directive}`);
});

test("denied and expired pairings leave no credential on disk", async (t) => {
  const f = await edgeFixture(t);
  await assert.rejects(f.pair(false), /pairing was denied/);
  await assert.rejects(stat(join(f.stateDir, "connector")), { code: "ENOENT" });
  let started = false;
  const fetcher: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { publicKeySpki: string };
    started = true;
    return Response.json({
      userCode: "ABCD-2345", keyFingerprint: computeKeyFingerprint(body.publicKeySpki), expiresAt: new Date(f.now() + 1).toISOString(),
      deviceCode: randomBytes(32).toString("base64url"), pollIntervalMs: 3_000,
    });
  };
  await assert.rejects(runConnectorPair({
    hostLabel: stateLabel, serverUrl: "https://connect.example.test", stateDir: f.stateDir,
    serverKeyFingerprint: f.serverKeyFingerprint, localAdapter: f.adapter, now: f.now, fetcher,
    onCode() { f.advance(1); },
  }), /pairing expired/);
  assert(started);
  await assert.rejects(stat(join(f.stateDir, "connector")), { code: "ENOENT" });
});

for (const code of ["host_revoked", "token_expired"] as const) {
  test(`offline ${code} response removes the credential and prevents reconnects`, async (t) => {
    const f = await edgeFixture(t);
    const paired = await f.pair();
    if (code === "host_revoked") {
      await f.unlink(paired.hostId);
    } else {
      await f.confirmed("/settings", "credential_ttl_update", { credentialTtlDays: 1 }, {});
      f.advance(CONNECTOR_DAY_MS);
    }
    assert(Date.parse(paired.expiresAt) > f.now());
    let connections = 0;
    const fetcher: typeof fetch = async (input, init) => {
      connections++;
      const response = await fetch(input, init);
      assert.equal(response.status, 401);
      assert.equal((await response.clone().json() as { code: string }).code, code);
      return response;
    };
    await assert.rejects(runConnectorDaemon({
      stateDir: f.stateDir, hostId: paired.hostId, localAdapter: f.adapter, now: f.now, fetcher, env: {},
    }), { code });
    assert.equal((await readConnectorState(f.stateDir, paired.hostId)).connectorToken, undefined);
    await assert.rejects(runConnectorDaemon({
      stateDir: f.stateDir, hostId: paired.hostId, localAdapter: f.adapter, now: f.now, fetcher, env: {},
    }), { code: "missing_credential" });
    assert.deepEqual(f.calls, []);
    assert.equal(connections, 1);
  });
}

async function savedFixture(t: TestContext, overrides: Partial<ConnectorState> = {}) {
  const stateDir = await tempDir(t);
  const keys = generateEd25519Keypair();
  const serverKeys = generateEd25519Keypair();
  const now = Date.now();
  const state: ConnectorState = {
    ...keys, hostId, hostLabel: stateLabel, serverUrl: "https://connect.example.test", connectorKind: "t3",
    keyFingerprint: computeKeyFingerprint(keys.publicKeySpki), serverPublicKeySpki: serverKeys.publicKeySpki,
    connectorToken: randomBytes(32).toString("base64url"), expiresAt: new Date(now + CONNECTOR_DAY_MS).toISOString(),
    runtimeCeiling: "approval-required", t3Url: defaultLocalT3Url, t3EnvironmentId: "environment-alpha",
    ...overrides,
  };
  const path = await writeConnectorState(stateDir, state);
  return { stateDir, state, serverKeys, path, now: () => now };
}

async function streamFixture(t: TestContext, env: NodeJS.ProcessEnv, overrides?: Partial<ConnectorState>) {
  const f = await savedFixture(t, overrides);
  const local = fakeAdapter();
  const transport = new EventEmitter();
  const connected = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const shutdown = new AbortController();
  const results: ConnectorResult[] = [];

  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${f.state.connectorToken}`);
    assert.equal(headers.get("x-ostrom-host"), hostId);
    const body = typeof init?.body === "string" ? init.body : "";
    assert(verifyPopRequest({
      method: init?.method ?? "", path, body, timestamp: headers.get("x-ostrom-timestamp") ?? "",
      nonce: headers.get("x-ostrom-nonce") ?? "", publicKeySpki: f.state.publicKeySpki,
      signatureB64: headers.get("x-ostrom-signature") ?? "", nowMs: f.now(),
    }));
    if (path.endsWith("/events")) {
      return new Response(new ReadableStream<Uint8Array>({ start: (controller) => connected.resolve(controller) }),
        { headers: { "content-type": "text/event-stream" } });
    }
    assert(path.endsWith("/results"));
    const result = JSON.parse(body) as ConnectorResult;
    results.push(result);
    transport.emit("result", result);
    return Response.json({ ok: true });
  };
  const run = runConnectorDaemon({
    stateDir: f.stateDir, hostId, localAdapter: local.adapter, now: f.now, fetcher, signal: shutdown.signal, env,
  });
  const stream = await Promise.race([connected.promise, run.then(() => assert.fail("daemon stopped before opening SSE"))]);
  t.after(async () => { shutdown.abort(); stream.close(); await run.catch(() => undefined); });

  function instruction(fields: Partial<InstructionEnvelope> & Pick<InstructionEnvelope, "instructionId">): InstructionEnvelope {
    return {
      hostId, action: "list_projects", payload: {},
      issuedAt: new Date(f.now()).toISOString(), expiresAt: new Date(f.now() + CONNECTOR_INSTRUCTION_TTL_MS).toISOString(),
      ...fields,
    };
  }
  const signed = (envelope: InstructionEnvelope) => signInstructionEnvelope(envelope, f.serverKeys.privateKeyPem);

  function emit(frame: SignedInstructionEnvelope) {
    const bytes = Buffer.from(`: ping\r\n\r\nevent: instruction\r\ndata: ${JSON.stringify(frame)}\r\n\r\n`, "utf8");
    const wide = bytes.indexOf(Buffer.from("é"));
    const points = wide < 0 ? [7, 14] : [7, 14, wide + 1];
    let start = 0;
    for (const end of [...points, bytes.length]) {
      stream.enqueue(bytes.subarray(start, end));
      start = end;
    }
  }

  async function send(frame: SignedInstructionEnvelope): Promise<ConnectorResult> {
    const result = once(transport, "result", { signal: AbortSignal.timeout(5_000) });
    emit(frame);
    return (await result)[0] as ConnectorResult;
  }

  return { ...f, ...local, results, instruction, signed, emit, send, run };
}

test("raw signed bytes, TTL, host identity and replay are checked before T3 access", async (t) => {
  const f = await streamFixture(t, {});
  const original = f.instruction({ instructionId: "wire-bytes", payload: { title: "Café" } });
  const payload = JSON.stringify(original, null, 2);
  const signatureB64 = sign(null, Buffer.from(payload, "utf8"), f.serverKeys.privateKeyPem).toString("base64");
  f.emit({ payload: JSON.stringify(original), signatureB64 });
  const valid = { payload, signatureB64 };
  assert.deepEqual(await f.send(valid), { instructionId: original.instructionId, ok: true, result: [project] });
  assert.equal((await f.send(valid)).errorCode, "duplicate_instruction");

  for (const [label, fields, code] of [
    ["elapsed", { issuedAt: new Date(f.now() - 1_000).toISOString(), expiresAt: new Date(f.now() - 1).toISOString() }, "instruction_expired"],
    ["long-window", { expiresAt: new Date(f.now() + CONNECTOR_INSTRUCTION_TTL_MS + 1).toISOString() }, "invalid_instruction"],
    ["other-host", { hostId: "host-beta" }, "wrong_host"],
  ] as const) {
    const rejection = await f.send(f.signed(f.instruction({ instructionId: label, ...fields })));
    assert.equal(rejection.ok, false);
    assert.equal(rejection.errorCode, code);
  }
  assert.equal(f.results.length, 5);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.reads, []);
});

test("instruction execution rechecks local T3 identity and refuses a changed environment", async (t) => {
  const f = await streamFixture(t, {});
  const before = f.calls.length;
  f.adapter.getEnvironmentId = async () => "environment-beta";
  const result = await f.send(f.signed(f.instruction({ instructionId: "changed-environment" })));
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "t3_environment_mismatch");
  assert.deepEqual(f.results[0], result);
  assert.equal(f.calls.length, before);
  await assert.rejects(f.run, ConnectorEnvironmentError);
  assert.deepEqual(await readConnectorState(f.stateDir, hostId), f.state);
});

test("a signed instruction older than daemon startup minus clock skew cannot run before it expires", async (t) => {
  const f = await streamFixture(t, {});
  const instruction = (instructionId: string, ageMs: number) => f.signed(f.instruction({
    instructionId, issuedAt: new Date(f.now() - ageMs).toISOString(), expiresAt: new Date(f.now() + 1_000).toISOString(),
  }));
  const rejected = await f.send(instruction("before-startup-window", 5_001));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.errorCode, "stale_instruction");
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.reads, []);
  assert.equal((await f.send(instruction("on-startup-window", 5_000))).ok, true);
  assert.equal(f.calls.length, 1);
});

test("Chief PM and full-access guards reject writes before T3 and queue an ordinary pending Antigravity thread", async (t) => {
  const f = await streamFixture(t, {
    OSTROM_M4_CHIEF_PM_SESSION_ID: " chief-env-session ", OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: "chief-environment",
  }, { chiefPmSessionId: chief });
  const send = (id: string, sessionId: string, extra: object = {}) => f.send(f.signed(f.instruction({
    instructionId: id, sessionId, action: "send_message", payload: { message: "Check the fixture", mode: "steer", ...extra },
  })));
  assert.equal((await send("protected-config", "CHIEF-SESSION")).errorCode, "chief_pm_protected");
  assert.equal((await send("protected-env", "chief-env-session")).errorCode, "chief_pm_protected");
  assert.equal((await send("protected-environment", "session-alpha", { environmentId: "chief-environment" })).errorCode, "chief_pm_protected");
  const launch = f.instruction({
    instructionId: "full-access-launch", action: "start_session",
    payload: { projectId: project.id, driver: "codex", runtimeCeiling: "full-access" },
  });
  assert.equal((await f.send(f.signed(launch))).errorCode, "runtime_ceiling");
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.reads, []);

  f.session.runtimeCeiling = "full-access";
  assert.equal((await send("full-access-existing", "session-alpha")).errorCode, "runtime_ceiling");
  assert.deepEqual(f.calls, []);
  f.session.runtimeCeiling = "approval-required";
  assert.equal((await send("ordinary-session", "session-alpha")).ok, true);
  assert.deepEqual(f.reads, ["session-alpha", "session-alpha"]);
  assert.deepEqual(f.calls, [{
    action: "send_message", request: { hostId, sessionId: "session-alpha", message: "Check the fixture", mode: "queue" },
  }]);
});

test("the paired Chief PM environment cannot receive writes", async (t) => {
  const f = await streamFixture(t, { OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: "ENVIRONMENT-ALPHA" });
  const request = f.instruction({
    instructionId: "environment-denied", action: "interrupt_session", sessionId: "session-alpha",
  });
  assert.equal((await f.send(f.signed(request))).errorCode, "chief_pm_protected");
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.reads, []);
});

test("explicit full access in local state permits a full-access launch", async (t) => {
  const f = await streamFixture(t, {}, { runtimeCeiling: "full-access", chiefPmSessionId: chief });
  const request = f.instruction({
    instructionId: "explicit-full-access", action: "start_session",
    payload: { projectId: project.id, driver: "codex", runtimeCeiling: "full-access" },
  });
  assert.equal((await f.send(f.signed(request))).ok, true);
  assert.deepEqual(f.calls, [{ action: "start_session", request: { hostId, ...request.payload as object } }]);
});

test("an empty heartbeat 401 wipes the credential even while the event stream is open", async (t) => {
  const f = await savedFixture(t);
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path.endsWith("/events")) {
      return new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } });
    }
    assert(path.endsWith("/heartbeat"));
    return new Response(null, { status: 401 });
  };
  await assert.rejects(runConnectorDaemon({
    stateDir: f.stateDir, hostId, fetcher, heartbeatMs: 1, localAdapter: fakeAdapter().adapter, now: f.now,
  }), { code: "credential_rejected" });
  assert.equal((await readConnectorState(f.stateDir, hostId)).connectorToken, undefined);
  assert.deepEqual(calls, ["/v1/connector/events", "/v1/connector/heartbeat"]);
});

test("a 401 for a replaced credential preserves the newer pairing", async (t) => {
  const f = await savedFixture(t);
  const replacement = { ...f.state, connectorToken: randomBytes(32).toString("base64url") };
  const fetcher: typeof fetch = async () => {
    await writeConnectorState(f.stateDir, replacement);
    return new Response(null, { status: 401 });
  };
  await assert.rejects(runConnectorDaemon({
    stateDir: f.stateDir, hostId, localAdapter: fakeAdapter().adapter, now: f.now, fetcher,
  }), { code: "credential_rejected" });
  assert.deepEqual(await readConnectorState(f.stateDir, hostId), replacement);
});

test("already expired credentials are wiped before dialing", async (t) => {
  const f = await savedFixture(t, { expiresAt: new Date(0).toISOString() });
  await assert.rejects(runConnectorDaemon({
    stateDir: f.stateDir, hostId, now: f.now,
    fetcher: () => Promise.reject(new Error("Expired state attempted a network request")),
  }), { code: "token_expired" });
  assert.equal((await readConnectorState(f.stateDir, hostId)).connectorToken, undefined);
});

test("a confirmed different T3 environment prevents SSE and preserves paired state", async (t) => {
  const f = await savedFixture(t);
  const adapter = fakeAdapter().adapter;
  await assert.rejects(runConnectorDaemon({
    stateDir: f.stateDir, hostId, now: f.now,
    localAdapter: { ...adapter, getEnvironmentId: async () => "ENVIRONMENT-ALPHA" },
    fetcher: () => assert.fail("opened SSE without verifying the local T3 environment"),
  }), /does not match the paired environment/);
  assert.deepEqual(await readConnectorState(f.stateDir, hostId), f.state);
});

test("a T3 probe outage during connect retries with backoff", async (t) => {
  const f = await savedFixture(t);
  const shutdown = new AbortController();
  const adapter = fakeAdapter().adapter;
  const original = adapter.getEnvironmentId;
  let probes = 0;
  const startedAt = performance.now();
  adapter.getEnvironmentId = async (signal) => {
    if (++probes === 1) throw new Error("T3 restarting");
    shutdown.abort();
    return original(signal);
  };
  const run = runConnectorDaemon({
    stateDir: f.stateDir, hostId, localAdapter: adapter, now: f.now, signal: shutdown.signal,
    fetcher: () => assert.fail("connected after shutdown"),
  });
  await run;
  assert.equal(probes, 2);
  assert(performance.now() - startedAt >= 990);
});

test("missing paired environment fails closed before connecting", async (t) => {
  const f = await savedFixture(t, { t3EnvironmentId: "" });
  await assert.rejects(runConnectorDaemon({
    stateDir: f.stateDir, hostId, now: f.now, localAdapter: fakeAdapter().adapter,
    fetcher: () => assert.fail("connected without a paired T3 environment"),
  }), /no paired T3 environment/);
});

test("the connector backs off on a transient edge failure and honors Retry-After", async (t) => {
  const f = await savedFixture(t);
  const attempts: number[] = [];
  const shutdown = new AbortController();
  const reconnected = Promise.withResolvers<void>();
  const adapter = fakeAdapter().adapter;
  const getEnvironmentId = adapter.getEnvironmentId;
  let environmentChecks = 0;
  adapter.getEnvironmentId = (signal) => {
    environmentChecks++;
    return getEnvironmentId(signal);
  };
  const fetcher: typeof fetch = async () => {
    attempts.push(performance.now());
    assert.equal(environmentChecks, attempts.length);
    if (attempts.length === 1) return new Response(null, { status: 503, headers: { "retry-after": "2" } });
    reconnected.resolve();
    return new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } });
  };
  const run = runConnectorDaemon({ stateDir: f.stateDir, hostId, localAdapter: adapter, fetcher, signal: shutdown.signal, now: f.now });
  t.after(async () => { shutdown.abort(); await run; });
  await Promise.race([reconnected.promise, run]);
  assert.equal(attempts.length, 2);
  assert(attempts[1]! - attempts[0]! >= 1_990);
});

test("only exact loopback T3 origins and private connector files are accepted", async (t) => {
  for (const url of [
    "https://connect.example.test:3773", "http://connect.example.test:3773", "http://localhost.connect.example.test:3773",
    "http://localhost", "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1:3773/mcp",
    "http://127.0.0.1:3773?fixture", "http://127.0.0.1@connect.example.test:3773", "http://127.0.0.1:3773\n",
  ]) assert.throws(() => new T3LocalAdapter({ t3Url: url }), /HTTP loopback origin/);
  assert.equal(loopbackT3Url(defaultLocalT3Url), defaultLocalT3Url);
  assert.equal(loopbackT3Url("http://localhost:3773"), defaultLocalT3Url);
  assert.equal(loopbackT3Url("http://[::1]:3773"), "http://[::1]:3773");

  const f = await savedFixture(t);
  await chmod(f.path, 0o640);
  await assert.rejects(readConnectorState(f.stateDir, hostId), /mode 0600/);
  await chmod(f.path, 0o600);
  await chmod(dirname(f.path), 0o750);
  await assert.rejects(readConnectorState(f.stateDir, hostId), /mode 0700/);
});

async function localT3Fixture(t: TestContext, rejectAt?: "connect" | "instruction", rejectStatus = 401) {
  const dir = await tempDir(t);
  const claims = Buffer.from(JSON.stringify({ rtc: "approval-required", scopes: ["orchestration:read", "orchestration:operate"] }));
  const token = `${claims.toString("base64url")}.${randomBytes(32).toString("base64url")}`;
  const tokenPath = join(dir, "local-t3.token");
  await writeFile(tokenPath, token, { mode: 0o600 });
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let discoveries = 0;
  const thread = {
    threadId: "session-alpha", title: "Thread alpha", providerInstanceId: "provider-alpha",
    runtimeMode: "approval-required", pendingRequestCount: 1,
  };
  const provider = {
    providerInstanceId: "provider-alpha", displayName: "Provider alpha", driverKind: "antigravity", models: [{ id: "model-alpha" }],
  };
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id: number;
        method: string;
        params: { name: string; arguments: Record<string, unknown> };
      };
      assert.equal(request.url, "/mcp");
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      const modeLimit = request.headers["t3-mode-limit"];
      assert(modeLimit === undefined || modeLimit === "approval-required/default");
      if ((method === "server/discover" && ++discoveries === 1 && rejectAt === "connect") ||
          (params.name === "t3_project_list" && rejectAt === "instruction")) {
        return response.writeHead(rejectStatus, { "Content-Type": "application/json" }).end('{"error":"invalid_mcp_credential"}');
      }
      const json = (result: object) => response.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "server/discover") return json({ supportedVersions: ["2026-07-28"], capabilities: {} });

      assert.equal(method, "tools/call");
      assert.equal(params.arguments.environmentId, undefined);
      calls.push({ name: params.name, args: params.arguments });
      const reply = (structuredContent: object) => json({ structuredContent });
      switch (params.name) {
        case "t3_environment_read": return reply({ environmentId: "environment-alpha" });
        case "t3_project_list": return reply({ projects: [project], nextCursor: null });
        case "orchestrator_capabilities": return reply({ providers: [provider], runtimeMode: "approval-required" });
        case "t3_thread_list": return reply({ threads: [thread], nextCursor: null });
        case "t3_thread_read": return reply({ thread });
        case "t3_thread_launch": return reply({ threadId: "session-launched" });
        case "t3_thread_send": return reply({ delivery: "queued" });
        case "t3_thread_interrupt": return reply({ threadId: thread.threadId });
        case "t3_thread_organize": return reply({ sequence: 1 });
        default: assert.fail("unexpected T3 MCP tool");
      }
    } catch (error) {
      t.diagnostic(error instanceof Error ? error.message.replaceAll(token, "[redacted]") : "T3 fixture failed");
      response.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  return { t3Url: `http://${addr.address}:${addr.port}`, tokenPath, calls, thread, provider, discoveries: () => discoveries };
}

test("the loopback adapter probes MCP and maps the nine connector actions with a separate local bearer", async (t) => {
  const { t3Url, tokenPath, calls, thread, provider } = await localT3Fixture(t);
  const adapter = new T3LocalAdapter({ t3Url, t3TokenPath: tokenPath });
  assert.equal(await adapter.getEnvironmentId(), "environment-alpha");
  const signal = new AbortController().signal;
  function execute(action: InstructionEnvelope["action"], payload = {}, reason?: string) {
    return adapter.execute(parseLocalInstruction({
      action, hostId, instructionId: "fixture", sessionId: thread.threadId, payload, issuedAt: "", expiresAt: "",
      ...(reason === undefined ? {} : { reason }),
    }), signal);
  }

  assert.deepEqual(await execute("list_projects"), [project]);
  assert.deepEqual(await execute("list_models"), [provider]);
  const sessions = await execute("list_sessions") as OrchestratorSession[];
  assert.equal(sessions[0]?.sessionId, thread.threadId);
  assert.equal((await execute("read_session") as OrchestratorSession).hasPendingQuestion, true);
  thread.pendingRequestCount = 0;
  Object.assign(thread, { hasPendingQuestion: true });
  assert.equal((await adapter.readSession(hostId, thread.threadId, signal)).hasPendingQuestion, true);
  const launched = await execute("start_session", { projectId: project.id, driver: "antigravity", prompt: "Fixture" });
  assert.equal((launched as OrchestratorSession).sessionId, "session-launched");
  await execute("send_message", { message: "Check the fixture", mode: "queue" });
  await execute("interrupt_session", {}, "Fixture interrupt");
  await execute("stop_session", {}, "Fixture stop");
  await execute("set_session_lifecycle", { action: "settle" });
  assert.deepEqual(calls.slice(-5), [
    { name: "t3_thread_launch", args: { projectId: project.id, title: "Ostrom session", message: "Fixture", runtimeMode: "approval-required" } },
    { name: "t3_thread_send", args: { threadId: thread.threadId, message: "Check the fixture", mode: "queue" } },
    { name: "t3_thread_interrupt", args: { threadId: thread.threadId, reason: "Fixture interrupt", stop: false } },
    { name: "t3_thread_interrupt", args: { threadId: thread.threadId, reason: "Fixture stop", stop: true } },
    { name: "t3_thread_organize", args: { threadId: thread.threadId, action: "settle" } },
  ]);
  await chmod(tokenPath, 0o644);
  await assert.rejects(adapter.getEnvironmentId(), /mode 0600/);
});

test("the CLI reads the server key pin from the flag, environment, or connector.env in that order", async (t) => {
  const { t3Url, tokenPath } = await localT3Fixture(t);
  const root = await tempDir(t);
  const configDir = join(root, "ostrom");
  await mkdir(configDir);
  const configFile = join(configDir, "connector.env");
  const { publicKeySpki: serverPublicKeySpki } = generateEd25519Keypair();
  const pin = computeKeyFingerprint(serverPublicKeySpki);
  const otherPin = computeKeyFingerprint(generateEd25519Keypair().publicKeySpki);
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://connect.example.test");
    const path = url.pathname;
    if (path.endsWith("/pair/start")) {
      const { publicKeySpki } = JSON.parse(String(init?.body)) as { publicKeySpki: string };
      return Response.json({
        userCode: "ABCD-2345", keyFingerprint: computeKeyFingerprint(publicKeySpki), expiresAt,
        deviceCode: randomBytes(32).toString("base64url"), pollIntervalMs: 1,
      });
    }
    assert(path.endsWith("/pair/poll"));
    return Response.json({
      status: "approved", hostId, expiresAt, serverPublicKeySpki, connectorToken: randomBytes(32).toString("base64url"),
    });
  };
  for (const source of ["file", "environment", "flag"]) {
    const stateDir = join(root, source);
    const config = {
      OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT: pin, OSTROM_T3_URL: t3Url, OSTROM_T3_TOKEN_PATH: tokenPath,
      OSTROM_CONNECTOR_SERVER: "https://connect.example.test", OSTROM_CONNECTOR_STATE_DIR: stateDir,
    };
    const overridden = {
      OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT: otherPin, OSTROM_T3_URL: "https://wrong.example.test",
      OSTROM_T3_TOKEN_PATH: join(root, "missing"), OSTROM_CONNECTOR_SERVER: "https://wrong.example.test",
      OSTROM_CONNECTOR_STATE_DIR: join(root, "wrong-state"),
    };
    const fileSettings = { ...(source === "file" ? config : overridden), OSTROM_M4_CHIEF_PM_SESSION_ID: "chief-session" };
    await writeFile(configFile, Object.entries(fileSettings).map(([key, value]) => `${key}="${value}"\n`).join(""));
    const env = { XDG_CONFIG_HOME: root, ...(source === "file" ? {} : source === "environment" ? config : overridden) };
    const args = source === "flag" ? [
      "--server-key-fingerprint", pin, "--server", config.OSTROM_CONNECTOR_SERVER,
      "--t3-url", t3Url, "--t3-token-path", tokenPath, "--state-dir", stateDir,
    ] : [];
    const errors: string[] = [];
    assert.equal(await runConnectorCli(args, {
      env, fetcher, stdout: { write: () => {} }, stderr: { write: (message) => errors.push(message) },
    }), 0, errors.join(""));
    const saved = await readConnectorState(stateDir, hostId);
    assert.equal(saved.serverPublicKeySpki, serverPublicKeySpki);
    assert.equal(saved.t3EnvironmentId, "environment-alpha");
    assert.equal(saved.t3TokenPath, tokenPath);
    assert.equal(saved.chiefPmSessionId, "chief-session");
  }
  await chmod(configFile, 0o666);
  const errors: string[] = [];
  assert.notEqual(await runConnectorCli([], {
    env: { XDG_CONFIG_HOME: root }, fetcher: () => assert.fail("used an insecure configuration"),
    stderr: { write: (message) => errors.push(message) },
  }), 0);
  assert.match(errors.join(""), /configuration .* writable only by its owner/);
});

for (const phase of ["connect", "instruction"] as const) {
  test(`local T3 401 during ${phase} preserves Ostrom state and exits with status 3`, { timeout: 5_000 }, async (t) => {
    const local = await localT3Fixture(t, phase);
    const f = await savedFixture(t);
    const config = join(await tempDir(t), "ostrom");
    await mkdir(config);
    await writeFile(join(config, "connector.env"), [
      `OSTROM_CONNECTOR_STATE_DIR=${f.stateDir}`, `OSTROM_CONNECTOR_HOST_ID=${hostId}`,
      `OSTROM_T3_URL=${local.t3Url}`, `OSTROM_T3_TOKEN_PATH=${local.tokenPath}`, "",
    ].join("\n"), { mode: 0o600 });
    const paths: string[] = [];
    const results: ConnectorResult[] = [];
    const instruction = signInstructionEnvelope({
      instructionId: "t3-auth-fixture", hostId, action: "list_projects", payload: {},
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10_000).toISOString(),
    }, f.serverKeys.privateKeyPem);
    const fetcher: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path.endsWith("/events")) {
        const body = new ReadableStream({
          start(controller) { controller.enqueue(Buffer.from(`event: instruction\ndata: ${JSON.stringify(instruction)}\n\n`)); },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      results.push(JSON.parse(String(init?.body)) as ConnectorResult);
      return new Response(null, { status: 204 });
    };
    const errors: string[] = [];
    assert.equal(await runConnectorCli(["--daemon"], {
      env: { XDG_CONFIG_HOME: dirname(config) }, fetcher, stderr: { write: (message) => errors.push(message) },
    }), 3);
    assert.match(errors.join(""), /Local T3 MCP token is missing, invalid, or expired.*--renew-t3-token/);
    assert.deepEqual(await readConnectorState(f.stateDir, hostId), f.state);
    assert.equal(local.discoveries(), phase === "connect" ? 1 : 2);
    assert.deepEqual(paths, phase === "connect" ? [] : ["/v1/connector/events", "/v1/connector/results"]);
    assert.deepEqual(results.map((result) => result.errorCode), phase === "connect" ? [] : ["t3_auth_expired"]);
  });
}

test("local T3 403 during connect preserves Ostrom state and exits with status 3 without retrying", { timeout: 5_000 }, async (t) => {
  const local = await localT3Fixture(t, "connect", 403);
  const f = await savedFixture(t);
  const config = join(await tempDir(t), "ostrom");
  await mkdir(config);
  await writeFile(join(config, "connector.env"), [
    `OSTROM_CONNECTOR_STATE_DIR=${f.stateDir}`, `OSTROM_CONNECTOR_HOST_ID=${hostId}`,
    `OSTROM_T3_URL=${local.t3Url}`, `OSTROM_T3_TOKEN_PATH=${local.tokenPath}`, "",
  ].join("\n"), { mode: 0o600 });
  const errors: string[] = [];
  assert.equal(await runConnectorCli(["--daemon"], {
    env: { XDG_CONFIG_HOME: dirname(config) }, fetcher: () => assert.fail("403 auth failure retried or reached the connector"),
    stderr: { write: (message) => errors.push(message) },
  }), 3);
  assert.match(errors.join(""), /Local T3 MCP token is missing, invalid, or expired/);
  assert.deepEqual(await readConnectorState(f.stateDir, hostId), f.state);
  assert.equal(local.discoveries(), 1);
});

for (const endpoint of ["events", "results"] as const) {
  test(`an unknown ${endpoint} 401 clears the credential and makes the CLI exit with status 3`, async (t) => {
    const { t3Url, tokenPath } = await localT3Fixture(t);
    const f = await savedFixture(t, { t3Url, t3TokenPath: tokenPath });
    const instruction = signInstructionEnvelope({
      instructionId: "results-unauthorized", hostId, action: "list_projects", payload: {},
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10_000).toISOString(),
    }, f.serverKeys.privateKeyPem);
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const paths: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (endpoint === "results" && path.endsWith("/events")) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            controller.enqueue(Buffer.from(`event: instruction\ndata: ${JSON.stringify(instruction)}\n\n`));
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      stream?.close();
      return Response.json({ error: "unauthorized" }, { status: 401 });
    };
    const errors: string[] = [];
    assert.equal(await runConnectorCli(["--daemon", "--state-dir", f.stateDir, "--host-id", hostId], {
      env: {}, fetcher, stderr: { write: (message) => errors.push(message) },
    }), 3, errors.join(""));
    assert.match(errors.join(""), /Server rejected the connector credential/);
    const { connectorToken, ...stateWithoutToken } = f.state;
    assert.deepEqual(await readConnectorState(f.stateDir, hostId), stateWithoutToken);
    assert.equal((await stat(f.path)).mode & 0o777, 0o600);
    assert.deepEqual(paths, endpoint === "events" ? ["/v1/connector/events"] : ["/v1/connector/events", "/v1/connector/results"]);
  });
}
