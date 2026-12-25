import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

export function readDsn(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || (file.mode & 0o077) !== 0) throw new Error("Expected a private PostgreSQL DSN file");
    const dsn = readFileSync(fd, "utf8").trim();
    if (!/^postgres(?:ql)?:\/\/[^\r\n]+$/.test(dsn) || !new URL(dsn).hostname) throw new Error("Expected a PostgreSQL URL");
    return dsn;
  } finally {
    closeSync(fd);
  }
}
