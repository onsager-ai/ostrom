import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { latestPlatformSchemaVersion } from "../src/platform/migrations.ts";

export class ImportError extends Error {}

export function withPrivateFile(path, description, read) {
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

export function requireUnchangedFile(path, description, before) {
  const after = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!after || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
    throw new ImportError(`${description} changed during import`);
  }
}

export function readManifest(path) {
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
    return manifest.files;
  });
}

export function stageVerifiedSnapshot(path, destination, expected) {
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

export function rejectSidecars(path) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) {
      throw new ImportError("SQLite snapshot has a WAL, SHM or rollback journal sidecar");
    }
  }
}

export function checkSnapshotFile(path) {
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
