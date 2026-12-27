import { createHash } from "node:crypto";
import { chmodSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { latestPlatformSchemaVersion } from "../src/platform/migrations.ts";
import { importPostgresShadow } from "./import-postgres-shadow.mjs";

// Most fixtures consume only the platform snapshot. Combined recovery also imports OAuth.
export function writeFixtureManifest(path, oauthPath) {
  const digest = (data) => ({ bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  const manifest = path + ".manifest.json";
  chmodSync(path, 0o600);
  writeFileSync(manifest, JSON.stringify({
    format: 2, platformSchemaVersion: latestPlatformSchemaVersion,
    files: {
      "platform-db": digest(readFileSync(path)),
      "oauth-db": digest(oauthPath ? readFileSync(oauthPath) : "fixture"),
      "tokens-file": digest("fixture"),
    },
  }), { mode: 0o600, flag: "wx" });
  return manifest;
}

export async function importFixtureSnapshot(sql, path) {
  const manifest = writeFixtureManifest(path);
  try {
    return await importPostgresShadow(sql, path, { manifest });
  } finally {
    unlinkSync(manifest);
  }
}
