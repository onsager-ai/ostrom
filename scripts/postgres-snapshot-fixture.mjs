import { createHash } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { latestPlatformSchemaVersion } from "../src/platform/migrations.ts";
import { importPostgresShadow } from "./import-postgres-shadow.mjs";

// Only the platform snapshot is consumed by this importer. Other backup components are synthetic.
export function importFixtureSnapshot(sql, path) {
  const digest = (data) => ({ bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  const manifest = path + ".manifest.json";
  chmodSync(path, 0o600);
  writeFileSync(manifest, JSON.stringify({
    format: 2, platformSchemaVersion: latestPlatformSchemaVersion,
    files: {
      "platform-db": digest(readFileSync(path)),
      "oauth-db": digest("fixture"),
      "tokens-file": digest("fixture"),
    },
  }), { mode: 0o600 });
  return importPostgresShadow(sql, path, { manifest });
}
