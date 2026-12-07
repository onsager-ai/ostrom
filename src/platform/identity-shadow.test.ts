import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import type { OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { startPlatformApiServer } from "./api.ts";
import { createHttpToken } from "./http-tokens.ts";
import { createIdentityShadowVerifier } from "./identity-shadow.ts";
import { PlatformStore } from "./store.ts";
import type { AgentIdentityKey, IdentityShadowStatus } from "./types.ts";

const now = Date.parse("2026-01-08T12:00:00Z");
const audience = "example-instance";
const timestamp = String(now / 1000);
const path = "/v1/eta/start?note=%2f+%20&note=two";
const payload = '{ "lane": "alpha", "taskId": "example-task", "estMin": 12 }\n';

function keyPair(kind: "ed25519" | "x25519" = "ed25519") {
  const pair = kind === "ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("x25519");
  const der = pair.publicKey.export({ format: "der", type: "spki" });
  const keyId = "ed25519-" + createHash("sha256").update(der).digest("hex");
  return { keyId, publicKeySpkiB64: der.toString("base64"), privateKey: pair.privateKey };
}

function signer(pair: ReturnType<typeof keyPair>) {
  let sequence = 0;
  return (overrides: Partial<{ audience: string; method: string; path: string; raw: string; timestamp: string; keyId: string }> = {}) => {
    const nonce = (++sequence).toString(16).padStart(32, "0");
    const signing = {
      audience, method: "POST", path, raw: payload, timestamp, keyId: pair.keyId, ...overrides,
    };
    const lines = ["ostrom-write-intent/v1", signing.audience, signing.method, signing.path,
      createHash("sha256").update(signing.raw).digest("hex"), signing.timestamp, nonce, signing.keyId];
    return {
      "x-ostrom-key-id": signing.keyId,
      "x-ostrom-timestamp": signing.timestamp,
      "x-ostrom-nonce": nonce,
      "x-ostrom-signature": sign(null, Buffer.from(lines.join("\n"), "utf8"), pair.privateKey).toString("base64"),
    };
  };
}

test("shadow verification binds the raw request and canonical signing fields", () => {
  const pair = keyPair();
  const other = keyPair();
  const headers = signer(pair);
  const otherHeaders = signer(other);
  let clock = now;
  const key: AgentIdentityKey = {
    keyId: pair.keyId, publicKeySpkiB64: pair.publicKeySpkiB64, laneId: "alpha", agentId: null,
    status: "active", createdAt: "2026-01-08T11:00:00Z", revokedAt: null,
  };
  const verify = createIdentityShadowVerifier(audience, (id) => {
    if (id === pair.keyId) return key;
    return id === other.keyId ? { ...key, keyId: id, publicKeySpkiB64: other.publicKeySpkiB64 } : null;
  }, () => clock);
  const check = (values: Record<string, string | string[]>, raw = payload, target = path, method = "POST") =>
    verify(Object.fromEntries(Object.entries(values).map(([name, value]) => [name, [value].flat()])),
      method, target, Buffer.from(raw));
  const valid = headers();
  assert.deepEqual(check(valid), { identityStatus: "verified", identityKeyId: key.keyId, identityLaneId: "alpha" });
  assert.equal(check(valid).identityStatus, "replayed_nonce");
  assert.equal(check(otherHeaders()).identityStatus, "verified");
  assert.equal(check({}, payload).identityStatus, "unsigned");
  assert.equal(check(headers({ audience: "another-instance" })).identityStatus, "invalid_signature");
  assert.equal(check(headers(), payload.trim()).identityStatus, "invalid_signature");
  assert.equal(check(headers(), payload, path.replace("%2f", "%2F")).identityStatus, "invalid_signature");
  assert.equal(check(headers(), payload, path, "PUT").identityStatus, "invalid_signature");
  assert.equal(check(headers({ raw: "" }), "").identityStatus, "verified");
  assert.equal(check(headers({ keyId: "ed25519-" + "a".repeat(64) })).identityStatus, "unknown_key");

  for (const skew of [-301, 301]) {
    assert.equal(check(headers({ timestamp: String(now / 1000 + skew) })).identityStatus, "expired_timestamp");
  }
  const boundary = headers({ timestamp: String(now / 1000 + 300) });
  assert.equal(check(boundary).identityStatus, "verified");
  clock += 600_000;
  assert.equal(check(boundary).identityStatus, "replayed_nonce");
  clock += 1000;
  assert.equal(check(boundary).identityStatus, "expired_timestamp");
  clock = now;

  assert.equal(check(headers({ timestamp: "0" + timestamp })).identityStatus, "invalid_signature");
  assert.equal(check({ "x-ostrom-key-id": key.keyId }).identityStatus, "invalid_signature");
  const single = headers();
  assert.equal(check({ ...single, "x-ostrom-nonce": [single["x-ostrom-nonce"], single["x-ostrom-nonce"]] })
    .identityStatus, "invalid_signature");
  assert.equal(check({ ...single, "x-ostrom-nonce": single["x-ostrom-nonce"] + "\r\n" }).identityStatus, "invalid_signature");
  assert.equal(check({ ...single, "x-ostrom-signature": "*".repeat(88) }).identityStatus, "invalid_signature");
  assert.equal(check({ ...single, "x-ostrom-key-id": key.keyId.toUpperCase() }).identityKeyId, null);
  assert.equal(check(single).identityStatus, "verified");

  key.status = "revoked";
  assert.equal(check(headers()).identityStatus, "revoked_key");
});

function send(
  transport: { socketPath: string } | { hostname: string; port: string },
  method: string, target: string, raw = "", headers: OutgoingHttpHeaders = {},
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({
      ...transport, method, path: target,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(raw), ...headers },
    }, async (res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown });
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
    req.end(raw);
  });
}

test("socket and loopback writes preserve status codes and record only shadow attribution", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-identity-"));
  const dbPath = join(directory, "platform.sqlite");
  const socketPath = join(directory, "platform.sock");
  const tokensFile = join(directory, "tokens.json");
  const { token } = createHttpToken(tokensFile, "example-client", "read,lane-write");
  let clock = now;
  const store = PlatformStore.open(dbPath, { now: () => new Date(clock) });
  const alpha = store.createLane({ slug: "alpha", name: "Alpha" });
  const beta = store.createLane({ slug: "beta", name: "Beta" });
  const server = await startPlatformApiServer({
    store, socketPath, instanceId: audience, env: { OSTROM_INSTANCE_ID: "env-instance" },
    now: () => clock, httpListen: "127.0.0.1:0", httpTokensFile: tokensFile,
  });
  t.after(async () => {
    await server.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const unix = (method: string, target: string, raw?: string, headers?: OutgoingHttpHeaders) =>
    send({ socketPath }, method, target, raw, headers);
  const url = new URL(server.httpUrl!);
  const http = (method: string, target: string, raw?: string, headers?: OutgoingHttpHeaders) =>
    send({ hostname: url.hostname, port: url.port }, method, target, raw, { ...headers, authorization: `Bearer ${token}` });

  const pair = keyPair();
  const parseKeyInput = (fixture: ReturnType<typeof keyPair>) =>
    ({ lane: "alpha", keyId: fixture.keyId, publicKeySpkiB64: fixture.publicKeySpkiB64, agentId: "example-agent" });
  const keyInput = JSON.stringify(parseKeyInput(pair));
  const register = "/v1/identity/keys";
  const revoke = `/v1/identity/keys/${pair.keyId}/revoke`;

  assert.equal((await http("POST", register, keyInput)).status, 403);
  assert.equal((await unix("POST", register, JSON.stringify(parseKeyInput(keyPair("x25519"))))).status, 400);
  assert.equal((await unix("POST", register, JSON.stringify({ ...parseKeyInput(pair), keyId: keyPair().keyId }))).status, 400);
  const registered = await unix("POST", register, keyInput);
  assert.equal(registered.status, 201);
  assert.deepEqual(registered.body, {
    keyId: pair.keyId, laneId: alpha.id, agentId: "example-agent", publicKeySpkiB64: pair.publicKeySpkiB64,
    status: "active", createdAt: "2026-01-08T12:00:00Z", revokedAt: null,
  });
  assert.equal((await unix("POST", register, keyInput)).status, 409);
  assert.equal((await http("POST", revoke)).status, 403);
  assert.deepEqual(await http("GET", register + "?lane=alpha&status=active"), { status: 200, body: [registered.body] });
  assert.deepEqual(await http("GET", register + "?lane=beta"), { status: 200, body: [] });
  assert.equal((await http("GET", register + "?status=unknown")).status, 400);

  const headers = signer(pair);
  const valid = headers();
  const lastEtaAudit = () => store.listCapabilityWriteAudit({ capabilityId: "CAP-97", limit: 1 })[0]!;
  const checkWrite = async (expected: IdentityShadowStatus, raw = payload, wireHeaders?: OutgoingHttpHeaders) => {
    const response = await http("POST", path, raw, wireHeaders);
    assert.equal(response.status, 200);
    assert.equal(lastEtaAudit().identityStatus, expected);
    assert.equal(lastEtaAudit().outcome, "succeeded");
  };
  await checkWrite("verified", payload, valid);
  assert.deepEqual([lastEtaAudit().identityKeyId, lastEtaAudit().identityLaneId], [pair.keyId, alpha.id]);
  await checkWrite("replayed_nonce", payload, valid);
  await checkWrite("unsigned");
  assert.equal(lastEtaAudit().identityKeyId, null);
  await checkWrite("unknown_key", payload, signer(keyPair())());
  await checkWrite("invalid_signature", payload, headers({ audience: "env-instance" }));

  const betaPayload = payload.replace("alpha", "beta");
  await checkWrite("lane_mismatch", betaPayload, headers({ raw: betaPayload }));
  assert.equal(lastEtaAudit().identityLaneId, alpha.id);
  assert.equal(store.readEtaReport("beta").lanes[0]?.lane, beta.slug);

  const broken = t.mock.method(store, "getIdentityKey", () => { throw new Error("fixture verifier error"); });
  await checkWrite("verifier_error", payload, headers());
  assert.equal(lastEtaAudit().identityKeyId, pair.keyId);
  broken.mock.restore();

  const malformed = "not json";
  assert.equal((await unix("POST", path, malformed, headers({ raw: malformed }))).status, 400);
  assert.deepEqual([lastEtaAudit().identityStatus, lastEtaAudit().outcome], ["verified", "failed"]);
  assert.equal((await unix("POST", `/v1/identity/keys/${keyPair().keyId}/revoke`)).status, 404);
  const revoked = await unix("POST", revoke);
  assert.equal(revoked.status, 200);
  assert.deepEqual(await http("GET", register + "?status=revoked"), { status: 200, body: [revoked.body] });
  assert.equal((await unix("POST", revoke)).status, 409);
  await checkWrite("revoked_key", payload, headers());

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT * FROM capability_write_audit ORDER BY id").all();
    assert.deepEqual(Object.keys(rows[0]!), ["id", "occurred_at", "capability_id", "capability_name",
      "interface", "actor", "target_id", "outcome", "error_code", "identity_status", "identity_key_id", "identity_lane_id"]);
    const auditJson = JSON.stringify(rows);
    for (const secret of [valid["x-ostrom-signature"], valid["x-ostrom-nonce"], "ostrom-write-intent/v1"]) {
      assert(!auditJson.includes(secret));
    }
  } finally {
    db.close();
  }

  const olderWrites = store.listCapabilityWriteAudit().length;
  clock += 25 * 3_600_000;
  await checkWrite("unsigned");
  const summary = await http("GET", "/v1/identity/shadow");
  assert.equal(summary.status, 200);
  assert.deepEqual(summary.body, {
    schema: "ostrom.identity-shadow/v1", audience, asOf: "2026-01-09T13:00:00Z",
    custodyNote: "In shared-user shadow mode, verified means signed by a key registered to the lane held on that host, not proof of isolated per-lane custody.",
    windows: {
      "24h": { windowHours: 24, eligibleWrites: 1, verifiedCount: 0, unsignedCount: 1, byStatus: {
        unsigned: 1, unknown_key: 0, revoked_key: 0, expired_timestamp: 0, replayed_nonce: 0,
        invalid_signature: 0, lane_mismatch: 0, verified: 0, verifier_error: 0,
      } },
      "7d": { windowHours: 168, eligibleWrites: olderWrites + 1, verifiedCount: 2, unsignedCount: olderWrites - 7, byStatus: {
        unsigned: olderWrites - 7, unknown_key: 1, revoked_key: 1, expired_timestamp: 0, replayed_nonce: 1,
        invalid_signature: 1, lane_mismatch: 1, verified: 2, verifier_error: 1,
      } },
    },
  });
});
