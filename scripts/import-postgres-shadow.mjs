#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import postgres from "postgres";

import { latestPlatformSchemaVersion } from "../src/platform/migrations.ts";

const schema = "ostrom_shadow";
const batchRows = 128;
const batchBytes = 4 * 1024 * 1024;
const digestMask = (1n << 256n) - 1n;
const postgresTypes = new Map([
  ["INTEGER", "bigint"],
  ["REAL", "double precision"],
  ["TEXT", "text"],
  ["BLOB", "bytea"],
]);

class ImportError extends Error {}

function withPrivateFile(path, description, read) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || (stat.mode & 0o077n) !== 0n) {
      throw new ImportError(`${description} must be a readable private regular file`);
    }
    const result = read(fd, stat);
    requireUnchangedFile(path, description, stat);
    return result;
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError(`${description} must be a readable private regular file`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function requireUnchangedFile(path, description, before) {
  const after = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!after || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
    throw new ImportError(`${description} changed during import`);
  }
}

function readManifest(path) {
  return withPrivateFile(path, "Ostrom state manifest", (fd, stat) => {
    let manifest;
    try {
      if (stat.size > 0n && stat.size <= 16n * 1024n) {
        const buffer = Buffer.alloc(Number(stat.size));
        if (readSync(fd, buffer, 0, buffer.length, 0) === buffer.length) {
          manifest = JSON.parse(buffer.toString("utf8"));
        }
      }
    } catch {
      throw new ImportError("Invalid Ostrom state manifest");
    }
    const validChecksums = ["platform-db", "oauth-db", "tokens-file"].every((role) => {
      const file = manifest?.files?.[role];
      return Number.isSafeInteger(file?.bytes) && file.bytes > 0 &&
        typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256);
    });
    if (manifest?.format !== 2 || !validChecksums ||
        !Number.isSafeInteger(manifest.platformSchemaVersion) || manifest.platformSchemaVersion <= 0) {
      throw new ImportError("Invalid Ostrom state manifest");
    }
    if (manifest.platformSchemaVersion !== latestPlatformSchemaVersion) {
      throw new ImportError("Ostrom state manifest platform schema version mismatch");
    }
    return manifest.files["platform-db"];
  });
}

function stageVerifiedSnapshot(path, destination, expected) {
  return withPrivateFile(path, "SQLite snapshot", (fd, stat) => {
    if (stat.size !== BigInt(expected.bytes)) throw new ImportError("SQLite snapshot size does not match manifest");
    // Give SQLite a private copy of the exact bytes being hashed. SQLite opens by path.
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let copy;
    try {
      copy = openSync(destination, "wx", 0o600);
      for (let offset = 0; offset < expected.bytes;) {
        const count = readSync(fd, buffer, 0, Math.min(buffer.length, expected.bytes - offset), offset);
        if (count === 0) throw new ImportError("SQLite snapshot changed during import");
        const bytes = buffer.subarray(0, count);
        hash.update(bytes);
        writeFileSync(copy, bytes);
        offset += count;
      }
    } catch (error) {
      if (error instanceof ImportError) throw error;
      throw new ImportError("Could not stage the SQLite snapshot in a private temporary directory");
    } finally {
      if (copy !== undefined) closeSync(copy);
    }
    if (hash.digest("hex") !== expected.sha256) throw new ImportError("SQLite snapshot SHA-256 does not match manifest");
    return stat;
  });
}

function rejectSidecars(path) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) {
      throw new ImportError("SQLite snapshot has a WAL, SHM or rollback journal sidecar");
    }
  }
}

function checkSnapshotFile(path) {
  rejectSidecars(path);
  // Reading a WAL-mode database can create sidecars even on a read-only connection.
  withPrivateFile(path, "SQLite snapshot", (file) => {
    const header = Buffer.alloc(20);
    if (readSync(file, header, 0, header.length, 0) !== header.length ||
        header.subarray(0, 16).toString("ascii") !== "SQLite format 3\0") {
      throw new ImportError("SQLite snapshot has an invalid database header");
    }
    if (header[18] === 2 || header[19] === 2) {
      throw new ImportError("SQLite snapshot requires rollback journal mode");
    }
  });
}

function identifier(name) {
  // PostgreSQL truncates identifiers beyond 63 bytes.
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
    throw new ImportError("SQLite snapshot contains an unsupported identifier");
  }
  return `"${name}"`;
}

function inspectSnapshot(db) {
  const check = db.prepare("PRAGMA integrity_check(1)").get();
  if (check?.integrity_check !== "ok") {
    throw new ImportError("SQLite snapshot failed integrity_check");
  }
  if (db.prepare("PRAGMA foreign_key_check").get() !== undefined) {
    throw new ImportError("SQLite snapshot failed foreign_key_check");
  }
  const version = db.prepare(
    "SELECT min(version) AS first, max(version) AS latest, count(*) AS count FROM platform_schema_version",
  ).get();
  if (version.first !== 1 || version.latest !== latestPlatformSchemaVersion ||
      version.count !== latestPlatformSchemaVersion) {
    throw new ImportError(`SQLite snapshot requires platform schema version ${latestPlatformSchemaVersion}`);
  }
  return db.prepare(
    "SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND type = 'table' ORDER BY name",
  ).all().filter(({ name }) => !name.startsWith("sqlite_"));
}

function formatReal(value) {
  return Object.is(value, -0) ? "-0" : String(value);
}

function canonicalRow(row) {
  return row.map((value) => {
    if (Buffer.isBuffer(value)) return value.toString("hex");
    if (typeof value === "number") return formatReal(value);
    return value;
  });
}

function summarizeRows() {
  let count = 0;
  let digest = 0n;
  return {
    add(row) {
      const hex = createHash("sha256").update(JSON.stringify(canonicalRow(row))).digest("hex");
      // Sum row hashes so scan order is irrelevant and repeated rows contribute separately.
      digest = (digest + BigInt(`0x${hex}`)) & digestMask;
      count += 1;
    },
    result: () => ({ count, digest }),
  };
}

async function insertRows(tx, table, columns, rows) {
  const parameters = [];
  const tuples = rows.map((row) => {
    const placeholders = row.map((value) => {
      if (Buffer.isBuffer(value)) value = tx.typed(value, 17);
      else if (typeof value === "number") value = formatReal(value);
      parameters.push(value);
      return `$${parameters.length}`;
    });
    return `(${placeholders.join(", ")})`;
  });
  await tx.unsafe(
    `INSERT INTO ${table} (${columns.map(({ name }) => name).join(", ")}) VALUES ${tuples.join(", ")}`,
    parameters,
  );
}

async function copyTable(db, tx, table, decoder) {
  const name = identifier(table.name);
  const destination = `${schema}.${name}`;
  const columns = db.prepare(
    "SELECT name, type, \"notnull\" AS required, pk FROM pragma_table_xinfo(?, 'main') ORDER BY cid",
  ).all(table.name).map((column) => {
    const pgType = postgresTypes.get(column.type);
    if (!pgType) throw new ImportError("SQLite snapshot contains an unsupported column type");
    return { name: identifier(column.name), type: column.type, pgType, required: column.required || column.pk };
  });
  if (table.name === "lane_inbox" || table.name === "decision_outbox") {
    columns.push({ name: '"__sqlite_rowid"', source: "rowid", type: "INTEGER", pgType: "bigint", required: true });
  }
  // Migrations 49 and 50 created ordinary SQLite tables. Check storage classes
  // before casting TEXT to bytes so an incompatible value cannot be coerced.
  if (!table.strict) {
    const mismatches = columns.map(({ name, source = name, type }) =>
      `(${source} IS NOT NULL AND typeof(${source}) <> '${type.toLowerCase()}')`);
    if (db.prepare(`SELECT 1 FROM main.${name} WHERE ${mismatches.join(" OR ")} LIMIT 1`).get()) {
      throw new ImportError("SQLite value does not match its declared column type");
    }
  }
  const definitions = columns.map(
    ({ name, pgType, required }) => `${name} ${pgType}${required ? " NOT NULL" : ""}`,
  );
  await tx.unsafe(`CREATE TABLE ${destination} (${definitions.join(", ")})`);

  // Read TEXT as bytes so invalid text and embedded NULs cannot be silently truncated.
  const sourceColumns = columns.map(({ name, source = name, type }) =>
    type === "TEXT" ? `CAST(${source} AS BLOB)` : source);
  const source = db.prepare(`SELECT ${sourceColumns.join(", ")} FROM main.${name}`);
  source.setReturnArrays(true);
  source.setReadBigInts(true);

  const expected = summarizeRows();
  const rowLimit = Math.min(batchRows, Math.floor(32000 / columns.length));
  let batch = [];
  let bytes = 0;
  for (const values of source.iterate()) {
    const row = values.map((value, index) => {
      if (value === null) return null;
      if (columns[index].type === "TEXT") {
        const decoded = decoder.decode(value);
        if (decoded.includes("\0")) throw new ImportError("SQLite TEXT contains a NUL byte");
        return decoded;
      }
      if (columns[index].type === "BLOB") return Buffer.from(value);
      return typeof value === "bigint" ? String(value) : value;
    });
    expected.add(row);
    const size = row.reduce((total, value) => total + (Buffer.isBuffer(value) ? value.length * 2 :
      typeof value === "string" ? Buffer.byteLength(value) : 32), 0);
    if (batch.length && (batch.length === rowLimit || bytes + size > batchBytes)) {
      await insertRows(tx, destination, columns, batch);
      batch = [];
      bytes = 0;
    }
    batch.push(row);
    bytes += size;
  }
  if (batch.length) await insertRows(tx, destination, columns, batch);

  // Fetch bigint as exact decimal text, independently of the client's int8 parser.
  const pgColumns = columns.map(({ name, type }) => type === "INTEGER" ? `${name}::text` : name);
  const actual = summarizeRows();
  await tx.unsafe(`SELECT ${pgColumns.join(", ")} FROM ${destination}`).values().cursor(rowLimit, (rows) => {
    for (const row of rows) actual.add(row);
  });
  const from = expected.result();
  const to = actual.result();
  if (from.count !== to.count || from.digest !== to.digest) {
    throw new ImportError("PostgreSQL shadow row count or content digest mismatch");
  }
  return from.count;
}

/**
 * Import a private, offline platform snapshot using a dedicated postgres.js client.
 * The caller owns the client and configures logging and access to the disposable database.
 */
export async function importPostgresShadow(sql, path, { manifest: manifestPath } = {}) {
  let phase = "validating the SQLite snapshot";
  let temporaryDirectory;
  try {
    const expected = manifestPath === undefined ? undefined : readManifest(manifestPath);
    let snapshotPath = path;
    let original;
    if (expected) {
      rejectSidecars(path);
      temporaryDirectory = mkdtempSync(join(tmpdir(), "ostrom-shadow-"));
      snapshotPath = join(temporaryDirectory, "platform.sqlite");
      original = stageVerifiedSnapshot(path, snapshotPath, expected);
    }
    checkSnapshotFile(snapshotPath);
    const db = new DatabaseSync(expected ? `${pathToFileURL(snapshotPath).href}?immutable=1` : path, { readOnly: true });
    try {
      db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN");
      const tables = inspectSnapshot(db);
      if (tables.some(({ name }) => name === "import_source")) {
        throw new ImportError("SQLite snapshot contains the reserved import_source table");
      }
      rejectSidecars(path);
      const encoding = db.prepare("PRAGMA encoding").get().encoding;
      const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
      phase = "creating the PostgreSQL shadow";
      return await sql.begin(async (tx) => {
        await tx`SET LOCAL client_min_messages = 'error'`;
        await tx`SET LOCAL search_path = pg_catalog`;
        await tx`SET LOCAL bytea_output = 'hex'`;
        await tx`SET LOCAL extra_float_digits = 3`;
        try {
          await tx`CREATE SCHEMA ostrom_shadow`;
        } catch (error) {
          if (error?.code === "42P06") throw new ImportError("PostgreSQL schema ostrom_shadow already exists");
          throw error;
        }
        phase = "copying or verifying PostgreSQL shadow rows";
        let rows = 0;
        for (const table of tables) rows += await copyTable(db, tx, table, decoder);
        if (expected) {
          await tx`
            CREATE TABLE ostrom_shadow.import_source (
              snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$')
            )
          `;
          await tx`CREATE UNIQUE INDEX import_source_singleton ON ostrom_shadow.import_source ((true))`;
          await tx`INSERT INTO ostrom_shadow.import_source (snapshot_sha256) VALUES (${expected.sha256})`;
          requireUnchangedFile(path, "SQLite snapshot", original);
        }
        rejectSidecars(path);
        phase = "committing the PostgreSQL shadow";
        return { schema, schemaVersion: latestPlatformSchemaVersion, tables: tables.length, rows };
      });
    } finally {
      // Closing the read-only connection ends the pinned snapshot transaction.
      db.close();
    }
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError(`Import failed while ${phase}`);
  } finally {
    if (temporaryDirectory !== undefined) rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function main() {
  let options;
  try {
    options = parseArgs({ options: {
      snapshot: { type: "string" }, "dsn-file": { type: "string" }, manifest: { type: "string" },
    } }).values;
  } catch {
    // An invalid argument can contain a credential. Print only the fixed usage text below.
  }
  if (!options?.snapshot || !options["dsn-file"] || options.manifest === "") {
    console.error("Usage: node scripts/import-postgres-shadow.mjs --snapshot PATH --dsn-file PATH [--manifest PATH]");
    return 2;
  }

  try {
    const dsn = withPrivateFile(options["dsn-file"], "PostgreSQL DSN file", (fd) => readFileSync(fd, "utf8").trim());
    if (!/^postgres(?:ql)?:\/\/[^\r\n]+$/.test(dsn)) {
      throw new ImportError("PostgreSQL DSN file requires one PostgreSQL URL");
    }
    const sql = postgres(dsn, { max: 1, debug: false, onnotice: () => {} });
    let result;
    try {
      result = await importPostgresShadow(sql, options.snapshot, { manifest: options.manifest });
    } finally {
      await sql.end({ timeout: 5 });
    }
    console.log(JSON.stringify(result));
    return 0;
  } catch (error) {
    console.error(error instanceof ImportError ? error.message : "Could not open the PostgreSQL DSN file or client");
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main();
