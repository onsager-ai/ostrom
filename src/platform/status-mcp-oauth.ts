import { timingSafeEqual } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { defaultPlatformDbPath } from "./api.ts";
import {
  approvalDigest, authorizationRedirect, bearerDigest, checkApprovalTtl, createOAuthProtocol, hash, invalid,
  isSigningKey, issuedToken, readExchange, scope, secret, secretPattern, tokenTtl,
} from "./postgres/oauth-protocol.ts";

export function defaultStatusStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(defaultPlatformDbPath(env)), "status-mcp");
}

export function statusPublicOrigin(raw: string): string {
  const url = URL.parse(raw);
  if (!url || url.href !== `${url.origin}/` || url.username || url.password ||
      !(url.protocol === "https:" || (url.protocol === "http:" && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/?$/.test(raw))) ||
      /[?#@]/.test(raw) || !/^https?:\/\/[^/]+\/?$/.test(raw)) {
    throw new Error("--public-url must be an HTTPS origin or an HTTP loopback origin");
  }
  return url.origin;
}

export function openStatusOAuthState(stateDir: string): DatabaseSync {
  mkdirSync(stateDir, { mode: 0o700, recursive: true });
  const directory = lstatSync(stateDir);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o777) !== 0o700) {
    throw new Error("Status MCP state directory must be owned by the current user with mode 0700");
  }
  const path = join(stateDir, "oauth.sqlite");
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    const { O_CREAT, O_EXCL, O_NOFOLLOW, O_RDWR } = constants;
    try {
      closeSync(openSync(path, O_CREAT | O_EXCL | O_NOFOLLOW | O_RDWR, 0o600));
    } catch (error) {
      // The CLI and server can initialize the same directory concurrently.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== directory.uid || (file.mode & 0o777) !== 0o600) {
    throw new Error("Status MCP state file must be owned by the current user with mode 0600");
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS signing_key (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approval (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS token (hash TEXT PRIMARY KEY, resource TEXT NOT NULL, scope TEXT NOT NULL, expires INTEGER NOT NULL);
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function mintStatusApproval(stateDir: string, ttlSec = 600): string {
  checkApprovalTtl(ttlSec);
  const code = secret();
  const db = openStatusOAuthState(stateDir);
  try {
    db.prepare("INSERT OR REPLACE INTO approval VALUES (1, ?, ?)").run(hash(code), Date.now() + ttlSec * 1000);
  } finally {
    db.close();
  }
  return code;
}

export function createStatusOAuth(origin: string, stateDir: string, redirectAllowlist?: readonly string[]) {
  const db = openStatusOAuthState(stateDir);
  db.prepare("INSERT OR IGNORE INTO signing_key VALUES (1, ?)").run(secret());
  const key = db.prepare("SELECT key FROM signing_key WHERE id = 1").get()?.["key"];
  if (!isSigningKey(key)) {
    db.close();
    throw new Error("Invalid Status MCP signing key");
  }
  const resource = `${origin}/mcp`;
  const { checkAuthorization, ...protocol } = createOAuthProtocol(origin, key, redirectAllowlist);
  const codes = new Map<string, { request: NonNullable<ReturnType<typeof checkAuthorization>>; expires: number }>();
  return {
    ...protocol,
    authorize(params: URLSearchParams) {
      const request = checkAuthorization(params);
      const supplied = approvalDigest(params);
      if (!request || !supplied) return undefined;
      const now = Date.now();
      const expected = db.prepare("SELECT hash FROM approval WHERE id = 1 AND expires > ?").get(now)?.["hash"];
      if (typeof expected !== "string" || !timingSafeEqual(Buffer.from(expected), Buffer.from(supplied)) ||
          db.prepare("DELETE FROM approval WHERE id = 1 AND hash = ? AND expires > ?").run(supplied, now).changes !== 1) {
        return undefined;
      }
      for (const [code, entry] of codes) if (entry.expires <= now) codes.delete(code);
      const code = secret();
      codes.set(code, { request, expires: now + 60_000 });
      return authorizationRedirect(request, code, origin);
    },
    exchange(params: URLSearchParams) {
      const exchange = readExchange(params, resource);
      if ("status" in exchange) return exchange;
      const entry = codes.get(exchange.code);
      const now = Date.now();
      if (!entry || entry.expires <= now || entry.request.client_id !== exchange.clientId ||
          entry.request.redirect_uri !== exchange.redirectUri || entry.request.code_challenge !== exchange.challenge) {
        return invalid("invalid_grant");
      }
      const token = secret();
      db.prepare("DELETE FROM token WHERE expires <= ?").run(now);
      db.prepare("INSERT INTO token VALUES (?, ?, ?, ?)").run(hash(token), resource, scope, now + tokenTtl * 1000);
      codes.delete(exchange.code);
      return issuedToken(token);
    },
    authenticate(header: string | undefined): string | undefined {
      const digest = bearerDigest(header);
      if (!digest) return undefined;
      return db.prepare("SELECT 1 FROM token WHERE hash = ? AND resource = ? AND scope = ? AND expires > ?")
        .get(digest, resource, scope, Date.now()) ? digest : undefined;
    },
    revoke(params: URLSearchParams) {
      const token = params.get("token");
      if (token && secretPattern.test(token)) {
        db.prepare("DELETE FROM token WHERE hash = ? AND resource = ?").run(hash(token), resource);
      }
    },
    close: () => db.close(),
  };
}
