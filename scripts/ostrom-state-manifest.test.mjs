import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./ostrom-state-manifest.mjs", import.meta.url));

function run(...args) {
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script, ...args], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  return result;
}

function sqlite(path, sql) {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
  chmodSync(path, 0o600);
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const source = join(dir, "original");
  mkdirSync(source, { mode: 0o700 });
  const platform = join(source, "platform.sqlite");
  const oauth = join(source, "oauth.sqlite");
  const tokens = join(source, "tokens.json");
  sqlite(platform, "CREATE TABLE platform_schema_version (version INTEGER PRIMARY KEY) STRICT; INSERT INTO platform_schema_version VALUES (1), (7)");
  sqlite(oauth, "CREATE TABLE token (hash TEXT PRIMARY KEY); INSERT INTO token VALUES ('fixture-hash')");
  // Cross more than one digest chunk using entirely synthetic data.
  writeFileSync(tokens, JSON.stringify({ fixture: "x".repeat(150_000) }), { mode: 0o600 });
  const manifest = join(dir, "manifest.json");
  const inputs = ["--platform-db", platform, "--oauth-db", oauth, "--tokens-file", tokens];
  return {
    dir, source, platform, oauth, tokens, manifest, inputs,
    create: () => run("create", ...inputs, "--output", manifest),
    verify: (paths = inputs) => run("verify", ...paths, "--manifest", manifest),
  };
}

function assertSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, platformSchemaVersion: 7, files: 3 });
}

function assertFailure(result, message, dir, status = 1) {
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, message);
  assert.ok(!result.stderr.includes(dir), "diagnostics must omit private paths");
}

test("verifies a relocated snapshot and keeps paths and digests out of command output", (t) => {
  const f = fixture(t);
  assertSuccess(f.create());
  assert.equal(statSync(f.manifest).mode & 0o777, 0o600);
  const saved = readFileSync(f.manifest, "utf8");
  assert.ok(!saved.includes(f.source));
  const manifest = JSON.parse(saved);
  assert.deepEqual(Object.keys(manifest.files), ["platform-db", "oauth-db", "tokens-file"]);
  assert.equal(manifest.files["tokens-file"].sha256, createHash("sha256").update(readFileSync(f.tokens)).digest("hex"));

  const restored = join(f.dir, "relocated ? #");
  renameSync(f.source, restored);
  const [platform, oauth, tokens] = ["p.sqlite", "o.sqlite", "t.json"].map((name) => join(restored, name));
  renameSync(join(restored, "platform.sqlite"), platform);
  renameSync(join(restored, "oauth.sqlite"), oauth);
  renameSync(join(restored, "tokens.json"), tokens);
  assertSuccess(f.verify(["--platform-db", platform, "--oauth-db", oauth, "--tokens-file", tokens]));
  assert.equal(existsSync(f.source), false);
});

test("detects damage in the supplied restore even while the original is available", (t) => {
  const f = fixture(t);
  assertSuccess(f.create());
  const restored = join(f.dir, "restored-tokens.json");
  const tampered = readFileSync(f.tokens);
  tampered[tampered.length - 4] ^= 1;
  writeFileSync(restored, tampered, { mode: 0o600 });

  const manifest = JSON.parse(readFileSync(f.manifest, "utf8"));
  manifest.files["tokens-file"].path = f.tokens;
  writeFileSync(f.manifest, JSON.stringify(manifest));

  const paths = ["--platform-db", f.platform, "--oauth-db", f.oauth, "--tokens-file", restored];
  assertFailure(f.verify(paths), /checksum mismatch for tokens-file/, f.dir);
});

test("rechecks the platform schema version and SQLite integrity after restore", (t) => {
  const f = fixture(t);
  assertSuccess(f.create());
  const manifest = JSON.parse(readFileSync(f.manifest, "utf8"));

  manifest.platformSchemaVersion = 8;
  writeFileSync(f.manifest, JSON.stringify(manifest));
  assertFailure(f.verify(), /platform schema version mismatch/, f.dir);

  const damaged = Buffer.from("synthetic malformed SQLite snapshot");
  writeFileSync(f.oauth, damaged);
  manifest.platformSchemaVersion = 7;
  manifest.files["oauth-db"] = { bytes: damaged.length, sha256: createHash("sha256").update(damaged).digest("hex") };
  writeFileSync(f.manifest, JSON.stringify(manifest));
  assertFailure(f.verify(), /oauth-db failed SQLite quick_check/, f.dir);
});

test("requires all three inputs and rejects missing, public, and symlinked state", (t) => {
  const f = fixture(t);
  assertFailure(run("create", ...f.inputs.slice(0, -2), "--output", f.manifest), /usage:/, f.dir, 2);
  assertSuccess(f.create());
  assertFailure(run("verify", "--manifest", f.manifest), /usage:/, f.dir, 2);
  chmodSync(f.tokens, 0o644);
  assertFailure(f.verify(), /tokens-file must be a nonempty private regular file/, f.dir);
  const target = join(f.dir, "target.json");
  renameSync(f.tokens, target);
  chmodSync(target, 0o600);
  assertFailure(f.verify(), /cannot inspect tokens-file/, f.dir);
  symlinkSync(target, f.tokens);
  assertFailure(f.verify(), /cannot inspect tokens-file/, f.dir);
});

test("rejects live WAL and rollback journal sidecars", (t) => {
  const f = fixture(t);
  const db = new DatabaseSync(f.platform);
  try {
    db.exec("PRAGMA journal_mode = WAL; INSERT INTO platform_schema_version VALUES (8)");
    assert.equal(existsSync(f.platform + "-wal"), true);
    assertFailure(f.create(), /platform-db has SQLite sidecars/, f.dir);
  } finally {
    db.close();
  }
  // A closed WAL-mode snapshot can be inspected without creating sidecars.
  sqlite(f.platform, "DELETE FROM platform_schema_version WHERE version = 8");
  assertSuccess(f.create());
  assert.equal(existsSync(f.platform + "-wal"), false);

  writeFileSync(f.oauth + "-journal", "synthetic rollback journal", { mode: 0o600 });
  assertFailure(f.verify(), /oauth-db has SQLite sidecars/, f.dir);
});

test("rejects invalid platform schema and keeps an existing manifest intact", (t) => {
  const f = fixture(t);
  assertSuccess(f.create());
  const original = readFileSync(f.manifest, "utf8");
  assertFailure(f.create(), /manifest output already exists/, f.dir);
  assert.equal(readFileSync(f.manifest, "utf8"), original);

  sqlite(f.platform, "DROP TABLE platform_schema_version");
  rmSync(f.manifest);
  assertFailure(f.create(), /invalid platform schema version/, f.dir);
  assert.equal(existsSync(f.manifest), false);
});

test("rejects the old path-based format and malformed manifest content", (t) => {
  const f = fixture(t);
  writeFileSync(f.manifest, JSON.stringify({ format: 1, files: [{ path: f.platform }] }), { mode: 0o600 });
  assertFailure(f.verify(), /invalid Ostrom state manifest/, f.dir);

  writeFileSync(f.manifest, f.dir);
  assertFailure(f.verify(), /invalid Ostrom state manifest/, f.dir);
});

test("restored service registry must match the approved tenant, identities, scopes and lanes", t => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-registry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const approved = join(dir, "approved.json");
  const restored = join(dir, "restored.json");
  const tenant = "synthetic-tenant";
  const reader = { id: "fixture-reader", sha256: "a".repeat(64), scopes: ["read"], tenant };
  const writer = { id: "fixture-writer", sha256: "b".repeat(64), scopes: ["lane-write", "read"], lane: "fixture-lane", tenant };
  const save = (path, tokens) => writeFileSync(path, JSON.stringify({ tokens }), { mode: 0o600 });
  const verify = (id = tenant) => run("verify-registry", "--approved-tokens-file", approved, "--tokens-file", restored, "--tenant", id);
  const invalidTenant = "synthetic/bad";
  for (const path of [approved, restored]) save(path, [{ ...reader, tenant: invalidTenant }]);
  const invalid = verify(invalidTenant);
  assertFailure(invalid, /invalid Fly tenant ID/, dir);
  assert.equal(invalid.stderr, "invalid Fly tenant ID\n");

  save(approved, [reader, writer]);
  save(restored, [{ ...writer, scopes: ["read", "lane-write"] }, reader]);
  const match = verify();
  assert.equal(match.status, 0, match.stderr);
  assert.deepEqual(JSON.parse(match.stdout), { ok: true, entries: 2 });
  assert.equal(match.stderr, "");
  assertFailure(run("verify-registry", "--approved-tokens-file", restored, "--tokens-file", restored,
    "--tenant", tenant), /independent registry files/, dir);

  for (const [tokens, reason] of [
    [[], /single-tenant/],
    [[reader, { ...writer, tenant: undefined }], /single-tenant/],
    [[reader, { ...writer, tenant: "elsewhere" }], /single-tenant/],
    [[reader, { ...writer, lane: undefined, ownerHost: "fixture-host" }], /lane binding/],
    [[reader, { ...writer, lane: undefined }], /lane binding/],
    [[{ ...reader, scopes: ["reminder-sync"], reminderSources: ["fixture"] }, writer], /unsupported/],
    [[reader, { ...writer, lane: "other-lane" }], /differs/],
    [[reader, { ...writer, sha256: "c".repeat(64) }], /differs/],
    [[reader, { ...writer, scopes: ["lane-write"] }], /differs/],
    [[reader], /differs/],
    [[reader, writer, { ...reader, id: "extra", sha256: "c".repeat(64) }], /differs/],
    [[reader, writer, writer], /invalid private/],
  ]) {
    save(restored, tokens);
    const result = verify();
    assertFailure(result, reason, dir);
    for (const secret of [tenant, writer.id, writer.lane, reader.sha256, writer.sha256]) {
      assert.equal(result.stderr.includes(secret), false);
    }
  }
  save(restored, [reader, writer]);
  chmodSync(restored, 0o644);
  assertFailure(verify(), /invalid private/, dir);
});
