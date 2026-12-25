#!/usr/bin/env node
import { linkSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import postgres from "postgres";

import { readDsn } from "../src/platform/postgres/dsn.ts";
import { isSigningKey } from "../src/platform/postgres/oauth-protocol.ts";
import { openStatusOAuthState } from "../src/platform/status-mcp-oauth.ts";

// The operator must first fence all OAuth writers, including approval issuance.
// Never overlay the old SQLite rows. Absence from PostgreSQL includes revocations.
export async function exportPostgresOAuth(sql, stateDir) {
  const dir = lstatSync(stateDir);
  if (!dir.isDirectory() || dir.uid !== process.geteuid?.() || (dir.mode & 0o777) !== 0o700) {
    throw new Error("Recovery requires an owned private directory");
  }
  const target = join(stateDir, "oauth.sqlite");
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error("Recovery destination already exists");
  if (readdirSync(stateDir).length) throw new Error("Recovery directory must be empty");
  const staging = mkdtempSync(join(stateDir, ".recovery-"));
  try {
    const db = openStatusOAuthState(staging);
    let tokens = 0;
    try {
      db.exec("BEGIN IMMEDIATE");
      await sql.begin("isolation level repeatable read read only", async (tx) => {
        const liveCodes = await tx`SELECT 1 FROM ostrom_status_oauth.authorization_code
          WHERE expires > floor(extract(epoch FROM transaction_timestamp()) * 1000)::bigint LIMIT 1`;
        if (liveCodes.length) throw new Error("Drain active OAuth authorization codes before recovery");
        const [signing] = await tx`SELECT key FROM ostrom_status_oauth.signing_key WHERE id = 1`;
        if (!isSigningKey(signing?.key)) throw new Error("Invalid OAuth signing state");
        db.prepare("INSERT INTO signing_key VALUES (1, ?)").run(signing.key);
        const [approval] = await tx`SELECT hash, expires::text FROM ostrom_status_oauth.approval WHERE id = 1`;
        if (approval) db.prepare("INSERT INTO approval VALUES (1, ?, ?)").run(approval.hash, BigInt(approval.expires));
        const insert = db.prepare("INSERT INTO token (hash, resource, scope, expires) VALUES (?, ?, ?, ?)");
        for await (const batch of tx`SELECT hash, resource, scope, expires::text FROM ostrom_status_oauth.token`.cursor(128)) {
          for (const row of batch) {
            insert.run(row.hash, row.resource, row.scope, BigInt(row.expires));
            tokens++;
          }
        }
      });
      db.exec("COMMIT");
      if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") {
        throw new Error("Recovered OAuth database failed integrity check");
      }
    } finally {
      db.close();
    }
    // Publish only a complete file, without replacing a concurrently created database.
    linkSync(join(staging, "oauth.sqlite"), target);
    return { tokens };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  let sql;
  try {
    const { values } = parseArgs({ options: { "dsn-file": { type: "string" }, "state-dir": { type: "string" } } });
    if (!values["dsn-file"] || !values["state-dir"]) throw new Error("Expected a private DSN and recovery directory");
    const dsn = readDsn(values["dsn-file"]);
    if (new URL(dsn).pathname.length <= 1) throw new Error("Missing database");
    sql = postgres(dsn, { max: 1, connect_timeout: 5, debug: false, onnotice: () => {} });
    console.log(JSON.stringify(await exportPostgresOAuth(sql, values["state-dir"])));
  } catch {
    console.error("OAuth recovery failed. Check writer drain, active authorization codes, database and private destination.");
    process.exitCode = 1;
  } finally {
    await sql?.end({ timeout: 5 });
  }
}
