import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, rmdirSync, writeFileSync,
} from "node:fs";

export type Scope = "read" | "lane-write" | "reminder-sync" | "owner-interactions-write";
export type TokenBindings = { tenant?: string; lane?: string; ownerHost?: string; reminderSources?: readonly string[]; ownerInteractionHosts?: readonly string[] };
type TokenEntry = { id: string; sha256: string; scopes: readonly Scope[] } & TokenBindings;
export type HttpToken = { id: string; digest: Buffer; scopes: readonly Scope[] } & TokenBindings;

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
  return Array.isArray(scopes) && scopes.length > 0 && new Set(scopes).size === scopes.length
    && scopes.every((scope) => ["read", "lane-write", "reminder-sync", "owner-interactions-write"].includes(scope as string));
}

function validBinding(value: unknown): value is string { return typeof value === "string" && value.trim() !== "" && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value); }
function validList(value: unknown): value is readonly string[] { return Array.isArray(value) && value.length > 0 && value.every(validBinding) && new Set(value).size === value.length; }

function readRegistry(path: string): TokenEntry[] {
  const registry = object(JSON.parse(readPrivateFile(path)));
  if (Object.keys(registry).length !== 1 || !Array.isArray(registry.tokens)) throw new Error();
  const ids = new Set<string>();
  const digests = new Set<string>();
  return registry.tokens.map((value: unknown) => {
    const entry = object(value);
    const { id, sha256, scopes, ...bindings } = entry;
    if (Object.keys(entry).some((key) => !["id", "sha256", "scopes", "tenant", "lane", "ownerHost", "reminderSources", "ownerInteractionHosts"].includes(key)) || !validId(id) || typeof sha256 !== "string"
      || sha256.length !== 64 || !/^[0-9a-f]+$/.test(sha256) || !validScopes(scopes)
      || ("tenant" in entry && !validBinding(entry.tenant))
      || (("lane" in entry || "ownerHost" in entry) && (!scopes.includes("lane-write") || ("lane" in entry && "ownerHost" in entry)))
      || ("lane" in entry && !validBinding(entry.lane)) || ("ownerHost" in entry && !validBinding(entry.ownerHost))
      || (scopes.includes("reminder-sync") !== ("reminderSources" in entry)) || ("reminderSources" in entry && !validList(entry.reminderSources))
      || (scopes.includes("owner-interactions-write") !== ("ownerInteractionHosts" in entry)) || ("ownerInteractionHosts" in entry && !validList(entry.ownerInteractionHosts))
      || ids.has(id) || digests.has(sha256)) throw new Error();
    ids.add(id);
    digests.add(sha256);
    return { id, sha256, scopes, ...bindings as TokenBindings };
  });
}

export function loadHttpTokens(path: string): HttpToken[] {
  try {
    return readRegistry(path).map(({ id, sha256, scopes, tenant, lane, ownerHost, reminderSources, ownerInteractionHosts }) => ({ id, digest: Buffer.from(sha256, "hex"), scopes, ...(tenant === undefined ? {} : { tenant }), ...(lane === undefined ? {} : { lane }), ...(ownerHost === undefined ? {} : { ownerHost }), ...(reminderSources === undefined ? {} : { reminderSources }), ...(ownerInteractionHosts === undefined ? {} : { ownerInteractionHosts }) }));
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

export function createHttpToken(path: string, id: string, scopeList: string, options: TokenBindings = {}) {
  if (!validId(id)) throw new Error("Invalid consumer ID");
  const scopes = scopeList.split(",");
  if (!validScopes(scopes)) throw new Error("--scopes must be a unique subset of read,lane-write,reminder-sync,owner-interactions-write");
  const bindings = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as TokenBindings;
  if (bindings.tenant !== undefined && !validBinding(bindings.tenant)) throw new Error("tenant must be a non-empty trimmed value");
  if ((bindings.lane !== undefined || bindings.ownerHost !== undefined) && (!scopes.includes("lane-write") || (bindings.lane !== undefined && bindings.ownerHost !== undefined))) throw new Error("--lane and --owner-host require lane-write and are mutually exclusive");
  if (bindings.lane !== undefined && !validBinding(bindings.lane) || bindings.ownerHost !== undefined && !validBinding(bindings.ownerHost)) throw new Error("lane and owner host must be non-empty trimmed values");
  if (scopes.includes("reminder-sync") !== (bindings.reminderSources !== undefined) || bindings.reminderSources !== undefined && !validList(bindings.reminderSources)) throw new Error("reminder-sync requires unique --reminder-sources values");
  if (scopes.includes("owner-interactions-write") !== (bindings.ownerInteractionHosts !== undefined) || bindings.ownerInteractionHosts !== undefined && !validList(bindings.ownerInteractionHosts)) throw new Error("owner-interactions-write requires unique --owner-interaction-hosts values");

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
      writeFileSync(fd, `${JSON.stringify({ tokens: [...entries, { id, sha256, scopes, ...bindings }] }, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    if (exists) renameSync(temporary, path);
    else linkSync(temporary, path);
    return { id, scopes, ...bindings, token, sha256 };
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

export function parseHttpApiUrl(input: string): { protocol: "http:" | "https:"; hostname: string; port: number } {
  const message = "Ostrom API URL must be loopback HTTP or HTTPS";
  if (/[\s\x00-\x1f\x7f]/.test(input)) throw new Error(message);
  const loopback = /^http:\/\/(127\.0\.0\.1|\[::1\]):([0-9]{1,5})\/?$/.exec(input);
  if (loopback) {
    const port = Number(loopback[2]);
    if (port < 1 || port > 65535) throw new Error(message);
    return { protocol: "http:", hostname: loopback[1] === "127.0.0.1" ? "127.0.0.1" : "::1", port };
  }
  if (!/^https:\/\/[^/?#\\]+\/?$/i.test(input)) throw new Error(message);
  let url: URL;
  try { url = new URL(input); } catch { throw new Error(message); }
  const port = url.port ? Number(url.port) : 443;
  if (url.username || url.password || port < 1) throw new Error(message);
  return { protocol: "https:", hostname: url.hostname.replace(/^\[|\]$/g, ""), port };
}
