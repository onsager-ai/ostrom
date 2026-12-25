#!/usr/bin/env node

// Inspect offline snapshots before backup or after restore. Upload is a separate operation.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const roles = ["platform-db", "oauth-db", "tokens-file"];
const format = 2;

class ManifestError extends Error {}

function usage() {
  const inputs = "--platform-db PATH --oauth-db PATH --tokens-file PATH";
  console.error(`usage: ostrom-state-manifest.mjs create ${inputs} --output PATH`);
  console.error(`       ostrom-state-manifest.mjs verify ${inputs} --manifest PATH`);
  console.error("       ostrom-state-manifest.mjs verify-registry --approved-tokens-file PATH --tokens-file PATH --tenant TENANT");
  process.exitCode = 2;
}

function args([command, ...options]) {
  if (!["create", "verify", "verify-registry"].includes(command)) return undefined;
  const required = command === "verify-registry"
    ? ["approved-tokens-file", "tokens-file", "tenant"]
    : [...roles, command === "create" ? "output" : "manifest"];
  const values = new Map();
  for (let i = 0; i < options.length; i += 2) {
    const flag = options[i];
    const value = options[i + 1];
    const key = flag.slice(2);
    if (!flag.startsWith("--") || !required.includes(key) || values.has(key) ||
        !value || value.startsWith("--")) return undefined;
    values.set(key, value);
  }
  return values.size === required.length ? { command, values } : undefined;
}

function withPrivateFile(path, label, inspect) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size === 0) {
      throw new ManifestError(`${label} must be a nonempty private regular file`);
    }
    const result = inspect(fd, stat.size);
    const after = lstatSync(path);
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw new ManifestError(`${label} changed during inspection`);
    }
    return result;
  } catch (error) {
    if (error instanceof ManifestError) throw error;
    throw new ManifestError(`cannot inspect ${label}; use a readable private regular file`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function digest(fd, bytes, role) {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(64 * 1024);
  for (let offset = 0; offset < bytes;) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, bytes - offset), offset);
    if (count === 0) throw new ManifestError(`${role} changed during inspection`);
    hash.update(buffer.subarray(0, count));
    offset += count;
  }
  return { bytes, sha256: hash.digest("hex") };
}

function checkSidecars(path, role) {
  for (const suffix of ["-wal", "-journal", "-shm"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) {
      throw new ManifestError(`${role} has SQLite sidecars; use a standalone snapshot`);
    }
  }
}

function validVersion(version) {
  return Number.isSafeInteger(version) && version > 0;
}

function checkSqlite(path, role) {
  const url = pathToFileURL(path);
  // Disallow recovery or sidecar creation when inspecting a standalone snapshot.
  url.searchParams.set("immutable", "1");
  let db;
  let failure = `${role} failed SQLite quick_check`;
  try {
    db = new DatabaseSync(url.href, { readOnly: true });
    if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
      throw new ManifestError(failure);
    }
    if (role !== "platform-db") return undefined;
    failure = "invalid platform schema version";
    const version = db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.version;
    if (!validVersion(version)) throw new ManifestError(failure);
    return version;
  } catch {
    throw new ManifestError(failure);
  } finally {
    db?.close();
  }
}

function inspectFile(path, role, expected) {
  return withPrivateFile(path, role, (fd, size) => {
    const isSqlite = role !== "tokens-file";
    if (isSqlite) checkSidecars(path, role);
    const checksum = digest(fd, size, role);
    if (expected && (checksum.bytes !== expected.bytes || checksum.sha256 !== expected.sha256)) {
      throw new ManifestError(`state checksum mismatch for ${role}`);
    }
    const version = isSqlite ? checkSqlite(path, role) : undefined;
    if (isSqlite) checkSidecars(path, role);
    return { checksum, version };
  });
}

function readManifest(path) {
  return withPrivateFile(path, "manifest", (fd, size) => {
    if (size > 16 * 1024) throw new ManifestError("invalid Ostrom state manifest");
    const buffer = Buffer.alloc(size);
    let manifest;
    try {
      if (readSync(fd, buffer, 0, size, 0) === size) manifest = JSON.parse(buffer.toString("utf8"));
    } catch {
      throw new ManifestError("invalid Ostrom state manifest");
    }
    const hasChecksums = roles.every((role) => {
      const file = manifest?.files?.[role];
      return Number.isSafeInteger(file?.bytes) && file.bytes > 0 &&
        typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256);
    });
    if (manifest?.format !== format || !validVersion(manifest.platformSchemaVersion) || !hasChecksums) {
      throw new ManifestError("invalid Ostrom state manifest");
    }
    return manifest;
  });
}

// A matching archive digest alone cannot prove the service can load or use
// the restored credentials. Compare to an independently approved hosted set.
async function verifyRegistry(values) {
  const { loadHttpTokens } = await import("../src/platform/http-tokens.ts");
  const { platformDeployment } = await import("../src/platform/config.ts");
  let tenant;
  try {
    tenant = platformDeployment({
      OSTROM_DEPLOYMENT_MODE: "fly", OSTROM_TENANT_ID: values.get("tenant"),
    }).tenantId;
  } catch {
    throw new ManifestError("invalid Fly tenant ID");
  }
  function registry(path) {
    let tokens;
    try {
      tokens = loadHttpTokens(path);
    } catch {
      throw new ManifestError("invalid private HTTP token registry");
    }
    if (!tokens.length || tokens.some(token => token.tenant !== tenant)) {
      throw new ManifestError("expected a nonempty single-tenant registry");
    }
    if (tokens.some(token => token.scopes.some(scope => scope !== "read" && scope !== "lane-write") ||
        (token.scopes.includes("lane-write") && !token.lane))) {
      throw new ManifestError("unsupported PostgreSQL service scope or missing lane binding");
    }
    return new Map(tokens.map(token => [token.id, { ...token, scopes: [...token.scopes].sort() }]));
  }
  const approvedPath = values.get("approved-tokens-file");
  const restoredPath = values.get("tokens-file");
  const before = lstatSync(approvedPath);
  const after = lstatSync(restoredPath);
  if (before.dev === after.dev && before.ino === after.ino) {
    throw new ManifestError("expected independent registry files");
  }
  const approved = registry(approvedPath);
  const restored = registry(restoredPath);
  if (!isDeepStrictEqual(approved, restored)) throw new ManifestError("restored registry differs from approved registry");
  return { ok: true, entries: restored.size };
}

try {
  const parsed = args(process.argv.slice(2));
  if (!parsed) {
    usage();
  } else if (parsed.command === "verify-registry") {
    console.log(JSON.stringify(await verifyRegistry(parsed.values)));
  } else {
    const { command, values } = parsed;
    const expected = command === "verify" ? readManifest(values.get("manifest")) : undefined;
    const files = {};
    let platformSchemaVersion;
    for (const role of roles) {
      const { checksum, version } = inspectFile(values.get(role), role, expected?.files[role]);
      files[role] = checksum;
      if (role === "platform-db") platformSchemaVersion = version;
    }
    if (expected) {
      if (platformSchemaVersion !== expected.platformSchemaVersion) {
        throw new ManifestError("platform schema version mismatch");
      }
    } else {
      const manifest = { format, createdAt: new Date().toISOString(), platformSchemaVersion, files };
      try {
        writeFileSync(values.get("output"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (error?.code === "EEXIST") throw new ManifestError("manifest output already exists");
        throw new ManifestError("cannot create manifest output");
      }
    }
    process.stdout.write(`${JSON.stringify({ ok: true, platformSchemaVersion, files: roles.length })}\n`);
  }
} catch (error) {
  console.error(error instanceof ManifestError ? error.message : "state manifest operation failed");
  process.exitCode = 1;
}
