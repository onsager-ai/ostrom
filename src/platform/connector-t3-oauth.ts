import { unlink } from "node:fs/promises";
import type { Readable } from "node:stream";

import {
  buildAuthorizeUrl, generatePkcePair, registerOAuthClient, requestAuthorizationToken, revokeOAuthToken, waitForLoopbackCallback,
} from "../connectors/t3/oauth.ts";
import { writeConnectorT3Token } from "./connector-state.ts";
import { isLocalT3AuthError, loopbackT3Url, readLocalT3Token, requireApprovalRequiredAccess, T3LocalAdapter } from "./t3-local-adapter.ts";

const connectorScopes = ["orchestration:read", "orchestration:operate"];
export const defaultT3OAuthTimeoutMs = 120_000;

export interface ConnectorT3OAuthOptions {
  oauthOrigin: string | undefined;
  callbackPort: number;
  input: Readable | undefined;
  onApproval: (url: URL) => void;
}

function validateOAuthOrigin(value: string): string {
  const url = URL.parse(value);
  if (url && !url.username && !url.password && url.pathname === "/" && !/[?#\s\\]/.test(value) &&
      (url.protocol === "https:" || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/.test(value))) {
    return url.origin;
  }
  throw new Error("T3 OAuth origin must be an HTTPS origin or an HTTP loopback origin");
}

function verifyScopes(value: unknown): boolean {
  if (value === undefined) return false;
  const scopes: unknown[] = typeof value === "string" ? value.trim().split(/\s+/) : Array.isArray(value) ? value : [];
  if (scopes.some((scope) => typeof scope !== "string" || !connectorScopes.includes(scope))) {
    throw new Error("Local T3 granted scopes outside approval-required access. Run authorization again and select approval-required access.");
  }
  if (!connectorScopes.every((scope) => scopes.includes(scope))) {
    if (scopes.includes("orchestration:read")) requireApprovalRequiredAccess("read-only");
    throw new Error("Local T3 did not grant both orchestration scopes. Run authorization again and select approval-required access.");
  }
  return true;
}

function verifyTokenClaims(token: string): boolean {
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length > 0 || !/^[A-Za-z0-9_-]+$/.test(payload)) return false;
  let claims: { scope?: unknown; scopes?: unknown; access?: unknown; runtimeMode?: unknown; rtc?: unknown } | null;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as typeof claims;
  } catch {
    // Some T3 credentials are opaque. MCP still verifies the token's live access.
    return false;
  }
  const hasScope = verifyScopes(claims?.scope);
  const hasScopes = verifyScopes(claims?.scopes);
  if (claims?.access !== undefined) requireApprovalRequiredAccess(claims.access);
  if (claims?.runtimeMode !== undefined) requireApprovalRequiredAccess(claims.runtimeMode);
  if (claims?.rtc !== undefined) requireApprovalRequiredAccess(claims.rtc);
  return hasScope || hasScopes;
}

function requireScopeEvidence(scopesVerified: boolean): void {
  // T3 reports approval-required as the runtime ceiling even for read-only callers.
  if (!scopesVerified) {
    throw new Error("Could not verify that the T3 token grants orchestration:operate. Run authorization again and select approval-required access.");
  }
}

interface ConnectorT3Options {
  t3Url: string;
  t3TokenPath: string;
  oauth: ConnectorT3OAuthOptions;
  signal: AbortSignal;
}

export async function prepareConnectorT3(options: ConnectorT3Options): Promise<{ t3EnvironmentId: string; t3TokenPath?: string }> {
  const { t3Url, t3TokenPath, signal } = options;
  const adapter = new T3LocalAdapter({ t3Url });
  try {
    const token = await readLocalT3Token(t3TokenPath);
    if (token === undefined) return { t3EnvironmentId: await adapter.getEnvironmentId(signal) };
    const t3EnvironmentId = await adapter.verifyApprovalRequiredToken(token, signal);
    requireScopeEvidence(verifyTokenClaims(token));
    return { t3EnvironmentId, t3TokenPath };
  } catch (error) {
    if (!isLocalT3AuthError(error)) throw error;
  }
  return { t3EnvironmentId: await authorizeConnectorT3(options), t3TokenPath };
}

export async function authorizeConnectorT3(
  { t3Url, t3TokenPath, oauth, signal, clientName = "Ostrom host connector", timeoutMs = defaultT3OAuthTimeoutMs }:
    ConnectorT3Options & { clientName?: string; timeoutMs?: number },
  pairedEnvironmentId?: string,
): Promise<string> {
  signal.throwIfAborted();
  const origin = validateOAuthOrigin(oauth.oauthOrigin ?? loopbackT3Url(t3Url));
  const endpoint = (name: string) => new URL(`/oauth/mcp/${name}`, origin);
  const resource = new URL("/mcp", origin).href;
  const callback = await waitForLoopbackCallback({ port: oauth.callbackPort, timeoutMs });
  const close = () => callback.close();
  signal.addEventListener("abort", close, { once: true });
  const { redirectUri } = callback;
  try {
    signal.throwIfAborted();
    const { client_id: clientId } = await registerOAuthClient(endpoint("register"), {
      clientName, redirectUris: [redirectUri],
    });
    signal.throwIfAborted();
    if (typeof clientId !== "string" || !clientId) throw new Error("T3 OAuth registration returned no client ID");
    const { verifier, challenge, state } = generatePkcePair(48);
    const url = buildAuthorizeUrl(endpoint("authorize"), {
      clientId, redirectUri, challenge, state, resource, scope: connectorScopes.join(" "),
    });
    const pending = callback.waitForResult({
      state, issuer: origin, allowMissingIssuer: true, ...(oauth.input === undefined ? {} : { input: oauth.input }),
    });
    // Keep the callback rejection handled if the output stream fails.
    void pending.catch(() => {});
    oauth.onApproval(url);
    const { code } = await pending;
    signal.throwIfAborted();
    const response = await requestAuthorizationToken(endpoint("token"), { clientId, redirectUri, code, verifier, resource });
    const token = response?.access_token;
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) {
      throw new Error("T3 OAuth token exchange did not return a valid bearer token");
    }
    let t3EnvironmentId: string;
    try {
      if (response.token_type !== "Bearer") throw new Error("T3 OAuth token exchange did not return a bearer token");
      const responseScopesVerified = verifyScopes(response.scope);
      const claimScopesVerified = verifyTokenClaims(token);
      t3EnvironmentId = await new T3LocalAdapter({ t3Url }).verifyApprovalRequiredToken(token, signal);
      requireScopeEvidence(responseScopesVerified || claimScopesVerified);
      if (pairedEnvironmentId !== undefined && t3EnvironmentId !== pairedEnvironmentId) {
        throw new Error("Local T3 environment does not match the paired environment. Pair this host again.");
      }
      signal.throwIfAborted();
      await writeConnectorT3Token(t3TokenPath, token);
    } catch (error) {
      await revokeOAuthToken(endpoint("revoke"), token).catch(() => {});
      throw error;
    }
    return t3EnvironmentId;
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

export async function revokeConnectorT3Token({ t3Url, t3TokenPath, oauthOrigin, signal }: {
  t3Url: string;
  t3TokenPath: string;
  oauthOrigin?: string | undefined;
  signal: AbortSignal;
}): Promise<boolean> {
  signal.throwIfAborted();
  const token = await readLocalT3Token(t3TokenPath);
  if (token === undefined) return false;
  const endpoint = new URL("/oauth/mcp/revoke", validateOAuthOrigin(oauthOrigin ?? loopbackT3Url(t3Url)));
  signal.throwIfAborted();
  await unlink(t3TokenPath);
  try {
    await revokeOAuthToken(endpoint, token, signal);
  } catch {
    throw new Error("Removed the local token, but T3 revocation failed. Revoke the client in T3 Code.");
  }
  return true;
}
