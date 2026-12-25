import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { createPostgresStatusOAuth, mintPostgresStatusApproval } from "../src/platform/postgres/oauth.ts";
import { latestPlatformSchemaVersion } from "../src/platform/migrations.ts";
import { startStatusMcp } from "../src/platform/status-mcp.ts";
import { createStatusOAuth, mintStatusApproval } from "../src/platform/status-mcp-oauth.ts";
import { exportPostgresOAuth } from "./export-postgres-oauth.mjs";
import { importPostgresOAuth } from "./import-postgres-oauth.mjs";

const dsn = process.env.TEST_DATABASE_URL;
const origin = "https://status.example.test";
const uri = "https://reader.example.test/callback";
const resource = `${origin}/mcp`;
const verifier = "v".repeat(43);
const digest = (value) => createHash("sha256").update(value).digest("base64url");
const status = (result) => result.status;
const role = "ostrom_oauth_test_runtime";
const unrelatedRole = "ostrom_oauth_test_unrelated";

function authorization(clientId, approval) {
  const params = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: uri, code_challenge: digest(verifier),
    code_challenge_method: "S256", state: "fixture", resource,
  });
  if (approval !== undefined) params.set("approval_code", approval);
  return params;
}

function exchange(clientId, redirect, fields = {}) {
  return new URLSearchParams({
    grant_type: "authorization_code", client_id: clientId, redirect_uri: uri, resource,
    code: new URL(redirect).searchParams.get("code"), code_verifier: verifier, ...fields,
  });
}

function fixture(directory) {
  const path = join(directory, "oauth.sqlite");
  const legacy = createStatusOAuth(origin, directory, [uri]);
  const clientId = legacy.register({ redirect_uris: [uri] }).body.client_id;
  const sourceApproval = mintStatusApproval(directory);
  const redirect = legacy.authorize(authorization(clientId, sourceApproval));
  const token = legacy.exchange(exchange(clientId, redirect)).body.access_token;
  const approval = mintStatusApproval(directory);
  const expiredToken = Buffer.alloc(32, 5).toString("base64url");
  legacy.close();
  const sqlite = new DatabaseSync(path);
  sqlite.prepare("INSERT INTO token VALUES (?, ?, ?, ?)").run(digest(expiredToken), resource, "status:read", 1);
  const key = sqlite.prepare("SELECT key FROM signing_key").get().key;
  sqlite.close();

  const manifest = join(directory, "manifest.json");
  function bind(snapshot = path) {
    const file = readFileSync(snapshot);
    // The importer only reads the oauth-db file. The other manifest entries are synthetic.
    const placeholder = { bytes: 1, sha256: "0".repeat(64) };
    writeFileSync(manifest, JSON.stringify({
      format: 2,
      platformSchemaVersion: latestPlatformSchemaVersion,
      files: {
        "platform-db": placeholder,
        "oauth-db": { bytes: file.length, sha256: createHash("sha256").update(file).digest("hex") },
        "tokens-file": placeholder,
      },
    }), { mode: 0o600 });
  }
  bind();
  return { path, manifest, bind, clientId, token, approval, expiredToken, key };
}

test("private offline import and PostgreSQL Status MCP OAuth parity", { skip: !dsn }, async (t) => {
  const url = URL.canParse(dsn) ? new URL(dsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");
  const directory = mkdtempSync(join(tmpdir(), "ostrom-oauth-test-"));
  const owner = postgres(dsn, { max: 1, onnotice: () => {} });
  const runtime = postgres(dsn, { max: 1, idle_timeout: 0 });
  const otherRuntime = postgres(dsn, { max: 1, idle_timeout: 0 });
  const outsider = postgres(dsn, { max: 1, idle_timeout: 0 });
  const createdRoles = [];
  let imported = false;
  t.after(async () => {
    await Promise.all([runtime.end(), otherRuntime.end(), outsider.end()]);
    try {
      if (imported) await owner`DROP SCHEMA ostrom_status_oauth CASCADE`;
      for (const name of createdRoles) await owner`DROP ROLE ${owner(name)}`;
    } finally {
      await owner.end();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const [target] = await owner`SELECT current_database() AS name, to_regnamespace('ostrom_status_oauth') IS NULL AS clean`;
  assert.deepEqual(target, { name: "ostrom_test", clean: true });
  await owner`CREATE ROLE ${owner(role)} LOGIN`;
  createdRoles.push(role);
  await owner`CREATE ROLE ${owner(unrelatedRole)} NOLOGIN`;
  createdRoles.push(unrelatedRole);
  await runtime`SET ROLE ${runtime(role)}`;
  await otherRuntime`SET ROLE ${otherRuntime(role)}`;
  await outsider`SET ROLE ${outsider(unrelatedRole)}`;
  const f = fixture(directory);
  const options = { manifest: f.manifest, runtimeRole: role };

  await t.test("requires private files, a matching format-2 entry, and a standalone snapshot", async () => {
    const manifest = JSON.parse(readFileSync(f.manifest, "utf8"));
    writeFileSync(f.manifest, JSON.stringify({ ...manifest, format: 1 }));
    await assert.rejects(importPostgresOAuth(owner, f.path, options), /Invalid Ostrom state manifest/);
    writeFileSync(f.manifest, JSON.stringify({
      ...manifest,
      files: { ...manifest.files, "oauth-db": { ...manifest.files["oauth-db"], sha256: "1".repeat(64) } },
    }));
    await assert.rejects(importPostgresOAuth(owner, f.path, options), /SHA-256 does not match/);
    f.bind();
    chmodSync(f.manifest, 0o644);
    await assert.rejects(importPostgresOAuth(owner, f.path, options), /private regular file/);
    chmodSync(f.manifest, 0o600);
    chmodSync(f.path, 0o644);
    await assert.rejects(importPostgresOAuth(owner, f.path, options), /private regular file/);
    chmodSync(f.path, 0o600);
    writeFileSync(f.path + "-wal", "", { mode: 0o600 });
    await assert.rejects(importPostgresOAuth(owner, f.path, options), /sidecar/);
    rmSync(f.path + "-wal");
    await owner`GRANT ${owner(role)} TO ${owner(unrelatedRole)}`;
    try {
      await assert.rejects(importPostgresOAuth(owner, f.path, options), /without role memberships/);
    } finally {
      await owner`REVOKE ${owner(role)} FROM ${owner(unrelatedRole)}`;
    }
    await assert.rejects(importPostgresOAuth(owner, f.path, { ...options, runtimeRole: unrelatedRole }),
      /separate, unprivileged login/);
    assert.equal((await owner`SELECT to_regnamespace('ostrom_status_oauth') AS schema`)[0].schema, null);
  });

  await t.test("rolls back the schema if a bound snapshot contains incompatible OAuth rows", async () => {
    const path = join(directory, "invalid.sqlite");
    writeFileSync(path, readFileSync(f.path), { mode: 0o600 });
    const sqlite = new DatabaseSync(path);
    sqlite.prepare("INSERT INTO token VALUES (?, ?, ?, ?)").run("invalid", resource, "status:read", 1);
    sqlite.close();
    f.bind(path);
    await assert.rejects(importPostgresOAuth(owner, path, options), /invalid token hash/);
    assert.equal((await owner`SELECT to_regnamespace('ostrom_status_oauth') AS schema`)[0].schema, null);
    f.bind();
  });

  const result = await importPostgresOAuth(owner, f.path, options);
  imported = true;
  assert.deepEqual(result, { schema: "ostrom_status_oauth", approvals: 1, tokens: 2 });
  await assert.rejects(importPostgresOAuth(owner, f.path, options), /schema already exists/);
  assert.equal((await owner`SELECT key FROM ostrom_status_oauth.signing_key`)[0].key, f.key);
  assert.deepEqual((await owner`SELECT hash FROM ostrom_status_oauth.token`).map(({ hash }) => hash).sort(),
    [digest(f.token), digest(f.expiredToken)].sort());
  await assert.rejects(outsider`SELECT key FROM ostrom_status_oauth.signing_key`, { code: "42501" });
  await assert.rejects(runtime`UPDATE ostrom_status_oauth.signing_key SET key = key`, { code: "42501" });

  const oauth = await createPostgresStatusOAuth(runtime, origin, [uri]);
  const peer = await createPostgresStatusOAuth(otherRuntime, origin, [uri]);

  await t.test("preserves registered clients, bearer sessions, and the grant contract", async () => {
    const legacy = createStatusOAuth(origin, directory, [uri]);
    try {
      assert.deepEqual(oauth.serverMetadata, legacy.serverMetadata);
      assert.deepEqual(oauth.resourceMetadata, legacy.resourceMetadata);
      assert.deepEqual(oauth.approvalPage(authorization(f.clientId)), legacy.approvalPage(authorization(f.clientId)));
      const refresh = new URLSearchParams({ grant_type: "refresh_token" });
      assert.deepEqual(await oauth.exchange(refresh), legacy.exchange(refresh));
      assert.deepEqual(await oauth.exchange(refresh), { status: 400, body: { error: "unsupported_grant_type" } });
      const client = oauth.register({ redirect_uris: [uri] }).body.client_id;
      assert.ok(legacy.approvalPage(authorization(client)));
    } finally {
      legacy.close();
    }
    assert.equal(await oauth.authenticate(`Bearer ${f.token}`), digest(f.token));
    assert.equal(await oauth.authenticate(`Bearer ${f.expiredToken}`), undefined);
    const differentOrigin = await createPostgresStatusOAuth(otherRuntime, "https://different.example.test", [uri]);
    assert.equal(await differentOrigin.authenticate(`Bearer ${f.token}`), undefined);
    await differentOrigin.revoke(new URLSearchParams({ token: f.token }));
    assert.equal(await oauth.authenticate(`Bearer ${f.token}`), digest(f.token));
  });

  await t.test("consumes approval and authorization code once across independent clients", async () => {
    const params = authorization(f.clientId, f.approval);
    const redirects = (await Promise.all([oauth.authorize(params), peer.authorize(params)])).filter(Boolean);
    assert.equal(redirects.length, 1);
    const redirect = redirects[0];
    assert.equal(new URL(redirect).searchParams.get("iss"), origin);
    assert.equal(new URL(redirect).searchParams.get("state"), "fixture");
    assert.equal((await owner`SELECT hash FROM ostrom_status_oauth.authorization_code`)[0].hash,
      digest(new URL(redirect).searchParams.get("code")));
    const invalid = await peer.exchange(exchange(f.clientId, redirect, { code_verifier: "w".repeat(43) }));
    assert.deepEqual(invalid, { status: 400, body: { error: "invalid_grant" } });
    const good = exchange(f.clientId, redirect);
    const results = await Promise.all([oauth.exchange(good), peer.exchange(good)]);
    assert.deepEqual(results.map(status).sort(), [200, 400]);
    const { access_token: token, token_type, expires_in, scope } = results.find((result) => result.status === 200).body;
    assert.deepEqual({ token_type, expires_in, scope }, { token_type: "Bearer", expires_in: 604800, scope: "status:read" });
    assert.equal(await peer.authenticate(`Bearer ${token}`), digest(token));
    assert.equal(await peer.authenticate(`Bearer ${digest(token)}`), undefined);
    await peer.revoke(new URLSearchParams({ token }));
    assert.equal(await oauth.authenticate(`Bearer ${token}`), undefined);
  });

  await t.test("rolls back code consumption when issuing a token fails", async () => {
    const approval = await mintPostgresStatusApproval(runtime);
    const redirect = await oauth.authorize(authorization(f.clientId, approval));
    const params = exchange(f.clientId, redirect);
    await owner`ALTER TABLE ostrom_status_oauth.token ADD CONSTRAINT test_reject_insert CHECK (false) NOT VALID`;
    try {
      await assert.rejects(peer.exchange(params), { code: "23514" });
    } finally {
      await owner`ALTER TABLE ostrom_status_oauth.token DROP CONSTRAINT test_reject_insert`;
    }
    assert.equal((await peer.exchange(params)).status, 200);
  });

  await t.test("rejects expired approvals and codes and retains only the latest approval", async () => {
    await assert.rejects(mintPostgresStatusApproval(runtime, 0), /--ttl-sec/);
    const expired = await mintPostgresStatusApproval(runtime);
    await owner`UPDATE ostrom_status_oauth.approval SET expires = 1`;
    assert.equal(await oauth.authorize(authorization(f.clientId, expired)), undefined);
    const replaced = await mintPostgresStatusApproval(runtime);
    const active = await mintPostgresStatusApproval(otherRuntime);
    assert.equal(await oauth.authorize(authorization(f.clientId, replaced)), undefined);
    const redirect = await oauth.authorize(authorization(f.clientId, active));
    await owner`UPDATE ostrom_status_oauth.authorization_code SET expires = 1`;
    assert.deepEqual(await peer.exchange(exchange(f.clientId, redirect)), {
      status: 400, body: { error: "invalid_grant" },
    });
  });
  await t.test("the status HTTP listener retains and revokes the imported session across restarts", async () => {
    const options = { publicUrl: origin, postgres: runtime, socketPath: join(directory, "unused.sock") };
    await assert.rejects(startStatusMcp({ ...options, stateDir: directory }), /exactly one OAuth store/);
    const ping = async (url) => {
      const response = await fetch(url, {
        method: "POST", headers: { authorization: "Bearer " + f.token, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      await response.text();
      return response.status;
    };
    const first = await startStatusMcp(options);
    try {
      assert.equal(await ping(first.url), 200);
    } finally {
      await first.close();
    }
    const second = await startStatusMcp(options);
    try {
      assert.equal(await ping(second.url), 200);
      const revoked = await fetch(new URL("/oauth/revoke", second.url), {
        method: "POST", body: new URLSearchParams({ token: f.token }),
      });
      assert.equal(revoked.status, 200);
      await revoked.text();
      assert.equal(await ping(second.url), 401);
    } finally {
      await second.close();
    }
  });

  await t.test("a fenced rollback keeps new sessions and never revives a revoked SQLite token", async () => {
    const recovery = mkdtempSync(join(directory, "rollback-"));
    const approval = await mintPostgresStatusApproval(runtime);
    const redirect = await oauth.authorize(authorization(f.clientId, approval));
    assert(redirect);
    await assert.rejects(exportPostgresOAuth(runtime, recovery), /Drain active/);
    const issued = await oauth.exchange(exchange(f.clientId, redirect));
    assert.equal(issued.status, 200);
    const token = issued.body.access_token;
    const latest = await mintPostgresStatusApproval(runtime);
    // Simulate the operator's fence in the disposable database. An already
    // connected second client must not change the exported session set.
    await owner`REVOKE INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ostrom_status_oauth FROM ${owner(role)}`;
    await assert.rejects(peer.revoke(new URLSearchParams({ token })), { code: "42501" });
    await assert.rejects(mintPostgresStatusApproval(otherRuntime), { code: "42501" });
    const result = await exportPostgresOAuth(runtime, recovery);
    const file = lstatSync(join(recovery, "oauth.sqlite"));
    assert(file.isFile());
    assert.equal(file.mode & 0o777, 0o600);
    assert.equal(file.uid, process.getuid());
    assert.equal(result.tokens, (await runtime`SELECT count(*)::int AS n FROM ostrom_status_oauth.token`)[0].n);
    await assert.rejects(exportPostgresOAuth(runtime, recovery), /already exists/);
    const restored = createStatusOAuth(origin, recovery, [uri]);
    try {
      assert.equal(restored.authenticate("Bearer " + f.token), undefined);
      assert.equal(restored.authenticate("Bearer " + token), digest(token));
      assert.equal(restored.authorize(authorization(f.clientId, approval)), undefined);
      assert(restored.authorize(authorization(f.clientId, latest)));
    } finally {
      restored.close();
    }
  });
});
