import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, rmdirSync, writeFileSync,
} from "node:fs";

type Scope = "read" | "lane-write";
type TokenEntry = { id: string; sha256: string; scopes: readonly Scope[] };
type HttpToken = { id: string; digest: Buffer; scopes: readonly Scope[] };

const bearerPattern = /^[A-Za-z0-9._~+\/-]+=*$/;
const tokenRegistryError = "HTTP tokens file must be a regular JSON file with mode 0600 and valid, unique token entries";

function readPrivateFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error("expected mode 0600");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.trim() === id && !/[\x00-\x1f\x7f]/.test(id);
}

function validScopes(scopes: unknown): scopes is readonly Scope[] {
  return Array.isArray(scopes) && scopes[0] === "read"
    && (scopes.length === 1 || (scopes.length === 2 && scopes[1] === "lane-write"));
}

function readRegistry(path: string): TokenEntry[] {
  const registry = object(JSON.parse(readPrivateFile(path)));
  if (Object.keys(registry).length !== 1 || !Array.isArray(registry.tokens)) throw new Error();
  const ids = new Set<string>();
  const digests = new Set<string>();
  return registry.tokens.map((value: unknown) => {
    const entry = object(value);
    const { id, sha256, scopes } = entry;
    if (Object.keys(entry).length !== 3 || !validId(id) || typeof sha256 !== "string"
      || sha256.length !== 64 || !/^[0-9a-f]+$/.test(sha256) || !validScopes(scopes)
      || ids.has(id) || digests.has(sha256)) throw new Error();
    ids.add(id);
    digests.add(sha256);
    return { id, sha256, scopes };
  });
}

export function loadHttpTokens(path: string): HttpToken[] {
  try {
    return readRegistry(path).map(({ id, sha256, scopes }) => ({ id, digest: Buffer.from(sha256, "hex"), scopes }));
  } catch {
    throw new Error(tokenRegistryError);
  }
}

export function authenticateHttpToken(tokens: readonly HttpToken[], authorization?: readonly string[]): HttpToken | undefined {
  if (authorization?.length !== 1) return undefined;
  const token = /^Bearer ([^ ]+)$/i.exec(authorization[0]!)?.[1];
  if (token === undefined || !bearerPattern.test(token)) return undefined;
  const digest = createHash("sha256").update(token).digest();
  let authenticated: HttpToken | undefined;
  for (const entry of tokens) {
    if (timingSafeEqual(digest, entry.digest)) authenticated = entry;
  }
  return authenticated;
}

export function readHttpClientToken(path: string): string {
  try {
    const token = readPrivateFile(path).trim();
    if (!bearerPattern.test(token)) throw new Error();
    return token;
  } catch {
    throw new Error("API token file must be a regular file with mode 0600 containing a bearer token");
  }
}

export function createHttpToken(path: string, id: string, scopeList: string) {
  if (!validId(id)) throw new Error("Invalid consumer ID");
  const scopes = scopeList.split(",");
  if (!validScopes(scopes)) throw new Error("--scopes must be read or read,lane-write");

  // Serialize read-modify-replace across token creation commands.
  const lock = `${path}.lock`;
  const temporary = `${lock}/tokens.json`;
  mkdirSync(lock, { mode: 0o700 });
  try {
    let entries: TokenEntry[];
    let exists = true;
    try {
      entries = readRegistry(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(tokenRegistryError);
      exists = false;
      entries = [];
    }
    if (entries.some((entry) => entry.id === id)) throw new Error("Consumer ID already exists");

    const token = randomBytes(32).toString("base64url");
    const sha256 = createHash("sha256").update(token).digest("hex");
    const fd = openSync(temporary, "wx", 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, `${JSON.stringify({ tokens: [...entries, { id, sha256, scopes }] }, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    if (exists) renameSync(temporary, path);
    else linkSync(temporary, path);
    return { id, scopes, token, sha256 };
  } finally {
    rmSync(temporary, { force: true });
    rmdirSync(lock);
  }
}

export function parseHttpListen(input: string): { host: string; port: number } {
  const match = /^(127\.0\.0\.1|\[::1\]|::1):([0-9]{1,5})$/.exec(input);
  if (!match || match[0] !== input || Number(match[2]) > 65535) {
    throw new Error("--http-listen requires 127.0.0.1:<port> or [::1]:<port>");
  }
  return { host: match[1] === "127.0.0.1" ? match[1] : "::1", port: Number(match[2]) };
}

export function parseHttpApiUrl(input: string): { hostname: string; port: number } {
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):([0-9]{1,5})\/?$/.exec(input);
  const port = Number(match?.[2]);
  if (!match || match[0] !== input || port === 0 || port > 65535) {
    throw new Error("Ostrom API URL must be http://127.0.0.1:<port> or http://[::1]:<port>");
  }
  return { hostname: match[1] === "127.0.0.1" ? match[1] : "::1", port };
}
