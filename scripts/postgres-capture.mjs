#!/usr/bin/env node
// Source-side operator command. Never open the service, run migrations, or start jobs.
import { lstatSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import postgres from "postgres";
import { readDsn } from "../src/platform/postgres/dsn.ts";
import { readManifest, withPrivateFile } from "./postgres-snapshot.mjs";
import {
  CaptureError, inspectCaptureSource, installShadowCapture, pruneShadowChanges,
  retireShadowCapture, verifiedSourcePosition,
} from "./postgres-shadow-changes.mjs";

const commands = new Map([
  ["inspect", []],
  ["install", ["inspection"]],
  ["status", []],
  ["prune", ["epoch", "manifest", "dsn-file"]],
  ["retire", ["epoch"]],
]);

function status(db) {
  db.exec("BEGIN");
  try {
    const position = db.prepare("SELECT * FROM shadow_position WHERE singleton = 1").get();
    if (!position) throw new CaptureError("missing_position", "Capture position missing");
    const { epoch, seq, token, cookie } = verifiedSourcePosition(db, position);
    return { epoch, seq, token, cookie };
  } finally {
    db.exec("ROLLBACK");
  }
}

async function operate(command, values) {
  const file = lstatSync(values.source, { bigint: true });
  if (!file.isFile() || (file.mode & 0o077n) !== 0n || file.uid !== BigInt(process.getuid())) {
    throw new CaptureError("invalid_source", "Expected a private source owned by the operator");
  }
  const source = String(file.dev) + ":" + String(file.ino);
  const readOnly = command === "inspect" || command === "status";
  const url = pathToFileURL(values.source);
  url.searchParams.set("mode", readOnly ? "ro" : "rw");
  const db = new DatabaseSync(url.href, { readOnly });
  try {
    const opened = lstatSync(values.source, { bigint: true });
    if (opened.dev !== file.dev || opened.ino !== file.ino) {
      throw new CaptureError("source_changed", "Source replaced during open");
    }
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 1000");
    if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "wal") {
      throw new CaptureError("invalid_source", "Expected an existing WAL database");
    }
    if (readOnly) db.exec("PRAGMA query_only = ON");
    if (command === "status") return status(db);
    if (command === "inspect") {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('shadow_position','shadow_changes')").get()) {
        throw new CaptureError("already_installed", "Inspect requires a source without capture");
      }
      return { source, ...inspectCaptureSource(db) };
    }
    if (command === "install") {
      const expected = withPrivateFile(values.inspection, "inspection", (fd, stat) => {
        if (stat.size > 4096n) throw new Error();
        return JSON.parse(readFileSync(fd, "utf8"));
      });
      if (expected.source !== source || expected.asOf !== new Date(expected.asOf).toISOString()) {
        throw new CaptureError("source_changed", "Unexpected inspection");
      }
      return installShadowCapture(db, expected);
    }
    if (command === "retire") {
      retireShadowCapture(db, values.epoch);
      return { retired: true };
    }
    const snapshotSha256 = readManifest(values.manifest)["platform-db"].sha256;
    const sql = postgres(readDsn(values["dsn-file"]), {
      max: 1, connect_timeout: 5, debug: false, onnotice: () => {},
      connection: { statement_timeout: 10000, default_transaction_read_only: "on" },
    });
    try {
      const pruned = await pruneShadowChanges(db, sql, { epoch: values.epoch, snapshotSha256 });
      return { pruned };
    } finally {
      await sql.end({ timeout: 5 });
    }
  } finally {
    db.close();
  }
}

async function main([command, ...args]) {
  let values;
  try {
    if (!commands.has(command)) throw new Error();
    const required = ["source", ...commands.get(command)];
    const options = Object.fromEntries(required.map(name => [name, { type: "string" }]));
    const parsed = parseArgs({ args, options, tokens: true });
    values = parsed.values;
    if (parsed.tokens.length !== required.length || required.some(name => !values[name])) throw new Error();
  } catch {
    console.error("Expected inspect, install, status, prune or retire with the documented source options");
    return 2;
  }
  try {
    const result = await operate(command, values);
    console.log(JSON.stringify({ ok: true, ...result }));
    return 0;
  } catch (error) {
    const reason = error instanceof CaptureError ? error.reason : "unavailable";
    console.error(JSON.stringify({ ok: false, reason }));
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
