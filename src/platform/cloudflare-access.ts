import { createPublicKey, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";

export interface CloudflareAccessOptions {
  teamDomain: string;
  aud: string;
  fetchJwks?: (url: string) => Promise<unknown>;
  now?: () => number;
  clockSkewSeconds?: number;
}

export type AccessClaims = false | {
  email?: string; sub?: string; jti?: string; exp?: number; common_name?: string; type?: string; serviceToken?: true;
};

async function fetchAccessJwks(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000), cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error("Could not fetch Cloudflare Access keys");
  return response.json();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBase64url(segment: string): Buffer {
  const decoded = Buffer.from(segment, "base64url");
  if (decoded.toString("base64url") !== segment) throw new Error("Invalid JWT encoding");
  return decoded;
}

export function cloudflareAccessVerifier({
  teamDomain, aud, fetchJwks = fetchAccessJwks, now = Date.now, clockSkewSeconds = 60,
}: CloudflareAccessOptions) {
  const origin = /^(https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com)\/?$/.exec(teamDomain)?.[1];
  if (origin === undefined) {
    throw new Error("Cloudflare Access team domain must be an HTTPS origin for a team on cloudflareaccess.com");
  }
  if (typeof aud !== "string" || !aud || aud !== aud.trim()) {
    throw new Error("Cloudflare Access audience must be a non-empty trimmed string");
  }

  let keys = new Map<string, KeyObject>();
  let expiresAt = -Infinity;
  let nextRefreshAt = -Infinity;
  let refreshing: Promise<void> | undefined;
  async function refreshKeys(): Promise<void> {
    const jwks = await fetchJwks(`${origin}/cdn-cgi/access/certs`);
    if (!isRecord(jwks) || !Array.isArray(jwks.keys)) throw new Error("Invalid Cloudflare Access key set");
    const updated = new Map<string, KeyObject>();
    for (const jwk of jwks.keys as unknown[]) {
      if (!isRecord(jwk) || jwk.kty !== "RSA" || typeof jwk.kid !== "string" || !jwk.kid ||
          typeof jwk.n !== "string" || !jwk.n || typeof jwk.e !== "string" || !jwk.e) continue;
      try {
        decodeBase64url(jwk.n);
        decodeBase64url(jwk.e);
        updated.set(jwk.kid, createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" }));
      } catch {
        // A malformed entry does not invalidate other keys in the set.
      }
    }
    keys = updated;
    expiresAt = now() + 600_000;
  }
  async function findKey(kid: string): Promise<KeyObject | undefined> {
    const time = now();
    const cached = time < expiresAt ? keys.get(kid) : undefined;
    if (cached !== undefined) return cached;
    if (refreshing === undefined && time >= nextRefreshAt) {
      // Count attempts, including cold starts and failures, toward the refresh limit.
      nextRefreshAt = time + 60_000;
      refreshing = refreshKeys().finally(() => { refreshing = undefined; });
    }
    await refreshing;
    return now() < expiresAt ? keys.get(kid) : undefined;
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  return async (assertions: string[] | undefined): Promise<AccessClaims> => {
    if (assertions?.length !== 1 || typeof assertions[0] !== "string") return false;
    const [encodedHeader, encodedPayload, encodedSignature, extra] = assertions[0].split(".");
    if (!encodedHeader || !encodedPayload || !encodedSignature || extra !== undefined) return false;
    try {
      const header: unknown = JSON.parse(decoder.decode(decodeBase64url(encodedHeader)));
      if (!isRecord(header) || header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) return false;
      const payload: unknown = JSON.parse(decoder.decode(decodeBase64url(encodedPayload)));
      if (!isRecord(payload) || payload.iss !== origin) return false;
      const { aud: audience, exp, nbf } = payload;
      if (audience !== aud && !(Array.isArray(audience) && audience.every((entry) => typeof entry === "string") &&
          audience.includes(aud))) return false;
      const nowSec = now() / 1000;
      if (typeof exp !== "number" || !Number.isFinite(exp) || !(nowSec < exp)) return false;
      if (nbf !== undefined && (typeof nbf !== "number" || !Number.isFinite(nbf) || !(nowSec + clockSkewSeconds >= nbf))) return false;
      const signature = decodeBase64url(encodedSignature);
      const key = await findKey(header.kid);
      if (key === undefined || now() / 1000 >= exp) return false;
      if (!verify("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedPayload}`), key, signature)) return false;
      const { email, sub, common_name, type } = payload;
      if ([email, sub, common_name, type].some((claim) => claim !== undefined && typeof claim !== "string")) return false;
      return {
        ...(typeof email === "string" ? { email } : {}),
        ...(typeof sub === "string" && (sub === "" || sub.trim()) ? { sub } : {}),
        ...(typeof common_name === "string" ? { common_name } : {}),
        ...(typeof type === "string" ? { type } : {}),
        ...(payload.service_token_id !== undefined || payload.service_token_status === true ? { serviceToken: true } : {}),
        ...(typeof payload.jti === "string" ? { jti: payload.jti } : {}),
        exp,
      };
    } catch {
      return false;
    }
  };
}
