import { timingSafeEqual } from "node:crypto";
import type { Sql } from "postgres";

import {
  approvalDigest, authorizationRedirect, bearerDigest, checkApprovalTtl, createOAuthProtocol, hash, invalid,
  isSigningKey, issuedToken, readExchange, scope, secret, secretPattern, tokenTtl,
} from "./oauth-protocol.ts";

export async function mintPostgresStatusApproval(sql: Sql, ttlSec = 600): Promise<string> {
  checkApprovalTtl(ttlSec);
  const code = secret();
  await sql`INSERT INTO ostrom_status_oauth.approval (id, hash, expires)
    VALUES (1, ${hash(code)}, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + ${ttlSec * 1000}::bigint)
    ON CONFLICT (id) DO UPDATE SET hash = excluded.hash, expires = excluded.expires`;
  return code;
}

/** Open imported OAuth state using a caller-owned client authenticated as the dedicated OAuth role. */
export async function createPostgresStatusOAuth(sql: Sql, origin: string, redirectAllowlist?: readonly string[]) {
  const [row] = await sql<{ key: string }[]>`SELECT key FROM ostrom_status_oauth.signing_key WHERE id = 1`;
  const key = row?.key;
  if (!isSigningKey(key)) throw new Error("Invalid or missing Status MCP signing key");
  const resource = `${origin}/mcp`;
  const { checkAuthorization, ...protocol } = createOAuthProtocol(origin, key, redirectAllowlist);
  return {
    ...protocol,
    async authorize(params: URLSearchParams) {
      const request = checkAuthorization(params);
      const supplied = approvalDigest(params);
      if (!request || !supplied) return undefined;
      return sql.begin(async (tx) => {
        const [expected] = await tx<{ hash: string }[]>`SELECT hash
          FROM ostrom_status_oauth.approval WHERE id = 1 FOR UPDATE`;
        if (!expected || !timingSafeEqual(Buffer.from(expected.hash), Buffer.from(supplied))) return undefined;
        const [used] = await tx`DELETE FROM ostrom_status_oauth.approval
          WHERE id = 1 AND expires > floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
          RETURNING id`;
        if (!used) return undefined;
        const code = secret();
        const redirect = authorizationRedirect(request, code, origin);
        await tx`DELETE FROM ostrom_status_oauth.authorization_code
          WHERE expires <= floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint`;
        await tx`INSERT INTO ostrom_status_oauth.authorization_code (hash, client_id, redirect_uri, challenge, resource, expires)
          VALUES (${hash(code)}, ${request.client_id}, ${request.redirect_uri}, ${request.code_challenge}, ${resource},
            floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + 60000)`;
        return redirect;
      });
    },
    async exchange(params: URLSearchParams) {
      const exchange = readExchange(params, resource);
      if ("status" in exchange) return exchange;
      const { code, clientId, redirectUri, challenge } = exchange;
      if (!secretPattern.test(code) || !clientId || !redirectUri || clientId.includes("\0") || redirectUri.includes("\0")) {
        return invalid("invalid_grant");
      }
      return sql.begin(async (tx) => {
        // Evaluate expiry after acquiring the row lock, even if a concurrent exchange rolled back.
        const [entry] = await tx<{ live: boolean }[]>`DELETE FROM ostrom_status_oauth.authorization_code
          WHERE hash = ${hash(code)} AND client_id = ${clientId} AND redirect_uri = ${redirectUri}
          AND challenge = ${challenge} AND resource = ${resource}
          RETURNING expires > floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS live`;
        if (!entry?.live) return invalid("invalid_grant");
        const token = secret();
        await tx`DELETE FROM ostrom_status_oauth.token
          WHERE expires <= floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint`;
        await tx`INSERT INTO ostrom_status_oauth.token (hash, resource, scope, expires)
          VALUES (${hash(token)}, ${resource}, ${scope},
            floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + ${tokenTtl * 1000}::bigint)`;
        return issuedToken(token);
      });
    },
    async authenticate(header: string | undefined) {
      const digest = bearerDigest(header);
      if (!digest) return undefined;
      const [row] = await sql`SELECT 1 FROM ostrom_status_oauth.token WHERE hash = ${digest}
        AND resource = ${resource} AND scope = ${scope} AND expires > floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint`;
      return row ? digest : undefined;
    },
    async revoke(params: URLSearchParams) {
      const token = params.get("token");
      if (token && secretPattern.test(token)) {
        await sql`DELETE FROM ostrom_status_oauth.token WHERE hash = ${hash(token)} AND resource = ${resource}`;
      }
    },
  };
}
