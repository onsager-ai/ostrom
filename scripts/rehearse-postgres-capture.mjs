#!/usr/bin/env node
// Time the existing capture transactions only on a disposable, verified copy.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { PlatformStore } from "../src/platform/store.ts";
import { inspectCaptureSource, installShadowCapture, retireShadowCapture } from "./postgres-shadow-changes.mjs";
import { checkSnapshotFile, readManifest, requireUnchangedFile, stageVerifiedSnapshot } from "./postgres-snapshot.mjs";

function rehearse(snapshot, manifest) {
  const expected = readManifest(manifest)["platform-db"];
  checkSnapshotFile(snapshot);
  const directory = mkdtempSync(join(tmpdir(), "ostrom-capture-"));
  try {
    const copy = join(directory, "platform.sqlite");
    const original = stageVerifiedSnapshot(snapshot, copy, expected);
    checkSnapshotFile(copy);
    const db = new DatabaseSync(copy);
    try {
      db.exec("PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON");
      if (db.prepare("PRAGMA journal_mode = WAL").get().journal_mode !== "wal") throw new Error();
      const baseline = inspectCaptureSource(db);
      const start = performance.now();
      const { epoch } = installShadowCapture(db, baseline);
      const installMs = Math.ceil(performance.now() - start);
      const retirement = performance.now();
      retireShadowCapture(db, epoch);
      const retireMs = Math.ceil(performance.now() - retirement);
      db.exec("PRAGMA query_only = ON; BEGIN");
      const after = PlatformStore.readCurrentStateInTransaction(db, new Date(baseline.asOf));
      db.exec("ROLLBACK");
      if (after.revision !== baseline.revision || db.prepare("PRAGMA quick_check(1)").get().quick_check !== "ok") {
        throw new Error();
      }
      requireUnchangedFile(snapshot, "SQLite snapshot", original);
      checkSnapshotFile(snapshot);
      return { ok: true, snapshotSha256: expected.sha256, ...baseline, installMs, retireMs };
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function main(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { snapshot: { type: "string" }, manifest: { type: "string" } } }));
    if (!values.snapshot || !values.manifest) throw new Error();
  } catch {
    console.error("Usage: node scripts/rehearse-postgres-capture.mjs --snapshot PATH --manifest PATH");
    return 2;
  }
  try {
    console.log(JSON.stringify(rehearse(values.snapshot, values.manifest)));
    return 0;
  } catch {
    console.error("Offline capture rehearsal failed");
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
