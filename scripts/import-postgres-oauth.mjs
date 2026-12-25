#!/usr/bin/env node

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  ImportError, checkSnapshotFile, readManifest, rejectSidecars, requireUnchangedFile, stageVerifiedSnapshot,
} from "./postgres-snapshot.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import postgres from "postgres";

import { isSigningKey } from "../src/platform/postgres/oauth-protocol.ts";
import { readDsn } from "../src/platform/postgres/dsn.ts";

const schema = "ostrom_status_oauth";
const ddl = new URL("../src/platform/postgres/oauth.sql", import.meta.url);
const columns = {
  signing_key: ["id", "key"],
  approval: ["id", "hash", "expires"],
  token: ["hash", "resource", "scope", "expires"],
};

function checkSnapshot(db) {
  if (db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok") {
    throw new ImportError("OAuth snapshot failed SQLite integrity_check");
  }
  const tables = db.prepare(`SELECT name, type FROM pragma_table_list
    WHERE schema = 'main' AND name != 'sqlite_schema' ORDER BY name`).all();
  if (tables.length !== Object.keys(columns).length ||
      tables.some(({ name, type }) => type !== "table" || !Object.hasOwn(columns, name))) {
    throw new ImportError("OAuth snapshot has unexpected SQLite tables");
  }
  for (const [table, expected] of Object.entries(columns)) {
    const actual = db.prepare("SELECT name FROM pragma_table_xinfo(?, 'main') ORDER BY cid").all(table);
    if (actual.length !== expected.length || actual.some(({ name }, i) => name !== expected[i])) {
      throw new ImportError("OAuth snapshot has unexpected SQLite columns");
    }
  }
}

function* snapshotRows(db, table, decoder) {
  const names = columns[table];
  const integer = (name) => name === "id" || name === "expires";
  const values = names.map((name) => integer(name) ? name : `CAST(${name} AS BLOB)`);
  const types = names.map((name) => `typeof(${name})`);
  const stmt = db.prepare(`SELECT ${[...values, ...types].join(", ")} FROM main.${table}`);
  stmt.setReadBigInts(true);
  stmt.setReturnArrays(true);
  for (const row of stmt.iterate()) {
    if (names.some((name, i) => row[names.length + i] !== (integer(name) ? "integer" : "text"))) {
      throw new ImportError("OAuth snapshot has an invalid SQLite value type");
    }
    const decoded = names.map((name, i) => integer(name) ? row[i] : decoder.decode(row[i]));
    if (decoded.some((value) => typeof value === "string" && value.includes("\0"))) {
      throw new ImportError("OAuth snapshot contains invalid SQLite text");
    }
    yield decoded;
  }
}

async function copyState(db, tx) {
  const decoder = new TextDecoder(db.prepare("PRAGMA encoding").get().encoding, { fatal: true, ignoreBOM: true });
  const keys = [...snapshotRows(db, "signing_key", decoder)];
  const approvals = [...snapshotRows(db, "approval", decoder)];
  if (keys.length !== 1 || keys[0][0] !== 1n || !isSigningKey(keys[0][1])) {
    throw new ImportError("OAuth snapshot requires one valid signing key");
  }
  if (approvals.length > 1 || approvals.some(([id, digest]) => id !== 1n || !isSigningKey(digest))) {
    throw new ImportError("OAuth snapshot has an invalid approval row");
  }

  await tx`INSERT INTO ostrom_status_oauth.signing_key (id, key) VALUES (1, ${keys[0][1]})`;
  for (const [, digest, expires] of approvals) {
    await tx`INSERT INTO ostrom_status_oauth.approval (id, hash, expires) VALUES (1, ${digest}, ${String(expires)})`;
  }
  let tokens = 0;
  let batch = [];
  const insert = async () => {
    await tx`INSERT INTO ostrom_status_oauth.token ${tx(batch, "hash", "resource", "scope", "expires")}`;
    tokens += batch.length;
    batch = [];
  };
  for (const [digest, resource, scope, expires] of snapshotRows(db, "token", decoder)) {
    if (!isSigningKey(digest)) throw new ImportError("OAuth snapshot has an invalid token hash");
    batch.push({ hash: digest, resource, scope, expires: String(expires) });
    if (batch.length === 128) await insert();
  }
  if (batch.length) await insert();
  return { schema, approvals: approvals.length, tokens };
}

async function grantRuntime(tx, runtimeRole) {
  const [role] = await tx`SELECT 1 FROM pg_catalog.pg_roles r
    WHERE rolname = ${runtimeRole} AND rolname <> current_user AND rolcanlogin
      AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = r.oid)`;
  if (!role) throw new ImportError("OAuth runtime role must be a separate, unprivileged login without role memberships");

  // Custom default privileges must not give existing service roles access to OAuth state.
  const [grant] = await tx`SELECT 1 FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
    WHERE n.nspname = ${schema} AND a.grantee <> n.nspowner
    UNION ALL
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE n.nspname = ${schema} AND a.grantee <> c.relowner
    LIMIT 1`;
  if (grant) throw new ImportError("Database default privileges grant access to another role in the OAuth schema");

  await tx`GRANT USAGE ON SCHEMA ostrom_status_oauth TO ${tx(runtimeRole)}`;
  await tx`GRANT SELECT ON ostrom_status_oauth.signing_key TO ${tx(runtimeRole)}`;
  await tx`GRANT SELECT, INSERT, UPDATE, DELETE ON ostrom_status_oauth.approval TO ${tx(runtimeRole)}`;
  await tx`GRANT SELECT, INSERT, DELETE ON ostrom_status_oauth.token, ostrom_status_oauth.authorization_code TO ${tx(runtimeRole)}`;
}

/** Seed an unused schema from the oauth-db entry of a trusted format-2 manifest. */
export async function importPostgresOAuth(sql, snapshot, { manifest, runtimeRole }) {
  let phase = "verifying the offline OAuth snapshot";
  let directory;
  try {
    const expected = readManifest(manifest)["oauth-db"];
    rejectSidecars(snapshot);
    directory = mkdtempSync(join(tmpdir(), "ostrom-oauth-"));
    const staged = join(directory, "oauth.sqlite");
    const original = stageVerifiedSnapshot(snapshot, staged, expected);
    checkSnapshotFile(staged);
    const uri = pathToFileURL(staged);
    uri.searchParams.set("immutable", "1");
    const db = new DatabaseSync(uri.href, { readOnly: true });
    try {
      db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
      checkSnapshot(db);
      phase = "importing into a fresh PostgreSQL OAuth schema";
      return await sql.begin(async (tx) => {
        await tx`SET LOCAL search_path = pg_catalog`;
        await tx.unsafe(readFileSync(ddl, "utf8"));
        await grantRuntime(tx, runtimeRole);
        const result = await copyState(db, tx);
        requireUnchangedFile(snapshot, "OAuth snapshot", original);
        rejectSidecars(snapshot);
        return result;
      });
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof ImportError) throw error;
    if (error?.code === "42P06") throw new ImportError("PostgreSQL OAuth schema already exists");
    throw new ImportError(`Failed while ${phase}`);
  } finally {
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      snapshot: { type: "string" },
      manifest: { type: "string" },
      "dsn-file": { type: "string" },
      "runtime-role": { type: "string" },
    } }));
  } catch {
    // The usage message below avoids echoing potentially private arguments.
  }
  if (!values?.snapshot || !values.manifest || !values["dsn-file"] || !values["runtime-role"]) {
    console.error("Usage: node scripts/import-postgres-oauth.mjs --snapshot PATH --manifest PATH --dsn-file PATH --runtime-role NAME");
    return 2;
  }
  try {
    const dsn = readDsn(values["dsn-file"]);
    if (new URL(dsn).pathname.length <= 1) throw new ImportError("Expected an explicit PostgreSQL database");
    const sql = postgres(dsn, { max: 1, connect_timeout: 5, debug: false, onnotice: () => {} });
    try {
      const result = await importPostgresOAuth(sql, values.snapshot, {
        manifest: values.manifest, runtimeRole: values["runtime-role"],
      });
      console.log(JSON.stringify(result));
    } finally {
      await sql.end({ timeout: 5 });
    }
    return 0;
  } catch (error) {
    console.error(error instanceof ImportError ? error.message : "Could not complete PostgreSQL OAuth import");
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main();
