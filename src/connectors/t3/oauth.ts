import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { T3Token } from "./tokens.ts";

export interface T3OAuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  registration_endpoint: string;
  token_endpoint: string;
  revocation_endpoint: string;
  response_types_supported: string[];
  grant_types_supported: string[];
  code_challenge_methods_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  scopes_supported: string[];
  authorization_response_iss_parameter_supported: boolean;
}

export interface T3OAuthResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: string[];
  resource_name: string;
}

export interface T3OAuthClientRegistration {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
  grant_types: "authorization_code"[];
  response_types: "code"[];
}

export interface T3PkcePair {
  verifier: string;
  challenge: string;
  state: string;
}

export interface T3AuthorizeOptions {
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string;
  resource?: string;
  scope?: string;
}

export interface T3OAuthAuthorization {
  response_type: "code";
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
  state: string;
  resource?: string;
  scope?: string;
}

export type T3OAuthAccess = "read-only" | "approval-required" | "full-access";

const accessScopes: Record<T3OAuthAccess, readonly string[]> = {
  "read-only": ["orchestration:read"],
  "approval-required": ["orchestration:read", "orchestration:operate"],
  "full-access": ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"],
};

interface T3CodeExchangeOptions {
  clientId: string;
  redirectUri: string;
  code: string;
  verifier: string;
  resource?: string;
  access?: T3OAuthAccess;
}

async function oauthRequest(url: string | URL, operation: string, body?: URLSearchParams | string, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(15_000);
  const transport = { redirect: "error", signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]) } as const;
  const response = await fetch(url, body === undefined ? transport : {
    ...transport,
    method: "POST",
    headers: { "content-type": typeof body === "string" ? "application/json" : "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`T3 OAuth ${operation} failed (HTTP ${response.status})`);
  }
  return response;
}

async function oauthJson<Result>(url: string | URL, operation: string, body?: URLSearchParams | string): Promise<Result> {
  const response = await oauthRequest(url, operation, body);
  try {
    return await response.json() as Result;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`T3 OAuth ${operation} returned invalid JSON`);
  }
}

export async function discoverOAuthMetadata(mcpUrl: string | URL) {
  const origin = new URL(mcpUrl).origin;
  const [authorizationServer, protectedResource] = await Promise.all([
    oauthJson<T3OAuthServerMetadata>(new URL("/.well-known/oauth-authorization-server", origin), "server discovery"),
    oauthJson<T3OAuthResourceMetadata>(new URL("/.well-known/oauth-protected-resource/mcp", origin), "resource discovery"),
  ]);
  if (authorizationServer.issuer !== origin ||
      !protectedResource.authorization_servers.includes(origin) ||
      protectedResource.resource !== new URL("/mcp", origin).href) {
    throw new Error("T3 OAuth discovery returned a different issuer or resource");
  }
  for (const endpoint of [
    authorizationServer.authorization_endpoint,
    authorizationServer.registration_endpoint,
    authorizationServer.token_endpoint,
    authorizationServer.revocation_endpoint,
  ]) {
    if (new URL(endpoint).origin !== origin) throw new Error("T3 OAuth endpoint is on a different origin");
  }
  return { authorizationServer, protectedResource };
}

export function registerOAuthClient(
  registrationEndpoint: string | URL,
  { clientName, redirectUris }: { clientName: string; redirectUris: string[] },
): Promise<T3OAuthClientRegistration> {
  return oauthJson(registrationEndpoint, "registration", JSON.stringify({
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  }));
}

export function generatePkcePair(verifierBytes = 32): T3PkcePair {
  const verifier = randomBytes(verifierBytes).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    state: randomBytes(32).toString("base64url"),
  };
}

export function buildAuthorizationRequest(options: T3AuthorizeOptions): T3OAuthAuthorization {
  return {
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    code_challenge: options.challenge,
    code_challenge_method: "S256",
    state: options.state,
    ...(options.resource === undefined ? {} : { resource: options.resource }),
    ...(options.scope === undefined ? {} : { scope: options.scope }),
  };
}

export function buildAuthorizeUrl(authorizationEndpoint: string | URL, options: T3AuthorizeOptions): URL {
  const url = new URL(authorizationEndpoint);
  for (const [key, value] of Object.entries(buildAuthorizationRequest(options))) {
    url.searchParams.set(key, value);
  }
  return url;
}

export function approveWithPairingCode(
  approvalUrlOrOrigin: string | URL,
  { authorization, code, access = "read-only" }: { authorization: T3OAuthAuthorization; code: string; access?: T3OAuthAccess },
): Promise<{ redirectTo: string }> {
  const endpoint = new URL("/oauth/mcp/decision", approvalUrlOrOrigin);
  return oauthJson(endpoint, "pairing-code approval", JSON.stringify({
    authorization,
    decision: { _tag: "pairing-code", access, code },
  }));
}

export function requestAuthorizationToken(
  tokenEndpoint: string | URL,
  options: Omit<T3CodeExchangeOptions, "access">,
): Promise<{ access_token: string; token_type: string; expires_in: number; scope?: string }> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: options.code,
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    code_verifier: options.verifier,
  });
  if (options.resource !== undefined) body.set("resource", options.resource);
  return oauthJson(tokenEndpoint, "token exchange", body);
}

export async function exchangeAuthorizationCode(tokenEndpoint: string | URL, options: T3CodeExchangeOptions): Promise<T3Token> {
  const now = Date.now();
  const token = await requestAuthorizationToken(tokenEndpoint, options);
  const access = options.access ?? "read-only";
  const scopes = typeof token.scope === "string" ? token.scope.split(/\s+/) : [];
  const expected = accessScopes[access];
  const matchingScopes = scopes.length === expected.length && expected.every((scope) => scopes.includes(scope));
  const validBearer = token.token_type === "Bearer" && typeof token.access_token === "string" && token.access_token.length > 0;
  if (!validBearer || !matchingScopes || !Number.isFinite(token.expires_in) || token.expires_in < 0
    || (access !== "read-only" && (token.expires_in === 0 || token.expires_in > 31 * 86_400))) {
    if (validBearer) {
      try {
        await revokeOAuthToken(new URL("/oauth/mcp/revoke", tokenEndpoint), token.access_token);
      } catch {
        // Preserve the token validation error if best-effort revocation fails.
      }
    }
    throw new Error(`T3 OAuth token exchange did not return a ${access} bearer token`);
  }
  return { accessToken: token.access_token, expiresAt: now + token.expires_in * 1000 };
}

export async function revokeOAuthToken(revocationEndpoint: string | URL, token: string, signal?: AbortSignal): Promise<void> {
  const response = await oauthRequest(
    revocationEndpoint, "revocation", new URLSearchParams({ token, token_type_hint: "access_token" }), signal,
  );
  await response.body?.cancel();
}

interface T3CallbackOptions {
  state: string;
  issuer: string;
  allowMissingIssuer?: boolean;
  input?: Readable;
}

type T3CallbackResult = { code: string } | { error: Error };

export async function waitForLoopbackCallback(
  { host = "127.0.0.1", port = 0, timeoutMs = 120_000 }: { host?: "127.0.0.1"; port?: number; timeoutMs?: number } = {},
) {
  if (host !== "127.0.0.1") throw new Error("T3 OAuth callbacks must use IPv4 loopback");
  const result = Promise.withResolvers<T3CallbackResult>();
  let expected: T3CallbackOptions | undefined;
  let reader: ReturnType<typeof createInterface> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let finished = false;

  function finish(value: T3CallbackResult, responding = false) {
    if (finished) return;
    finished = true;
    result.resolve(value);
    clearTimeout(timer);
    reader?.close();
    server.close();
    if (!responding) server.closeAllConnections();
  }

  function readCallback(target: URL): T3CallbackResult | undefined {
    if (finished || !expected) return;
    const [state, ...otherStates] = target.searchParams.getAll("state");
    const issuer = target.searchParams.get("iss");
    if (!state || otherStates.length > 0 || state.length !== expected.state.length ||
        Buffer.byteLength(state) !== expected.state.length || !timingSafeEqual(Buffer.from(state), Buffer.from(expected.state)) ||
        (issuer !== expected.issuer && !(issuer === null && expected.allowMissingIssuer))) return;
    const [code, ...otherCodes] = target.searchParams.getAll("code");
    if (target.searchParams.has("error") || !code || otherCodes.length > 0) {
      return { error: new Error("T3 OAuth authorization failed") };
    }
    return { code };
  }

  const server = createServer((request, response) => {
    response.setHeader("connection", "close");
    response.setHeader("cache-control", "no-store");
    response.setHeader("content-type", "text/plain; charset=utf-8");
    response.setHeader("x-content-type-options", "nosniff");
    // Resolve the callback using the bound address, ignoring the request's Host header.
    if (request.method !== "GET" || request.url?.split("?", 1)[0] !== "/callback") {
      response.writeHead(404).end("Callback path not found.");
      return;
    }
    const target = new URL(`http://${host}${request.url}`);
    const callback = readCallback(target);
    if (!callback) {
      response.writeHead(400).end("OAuth state or issuer did not match.");
      return;
    }
    if ("error" in callback) {
      response.writeHead(400).end("T3 authorization failed.");
    } else {
      response.end("Approved — you may close this tab.");
    }
    finish(callback, true);
  });

  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("T3 loopback callback failed to bind a TCP address");
  }
  const redirectUri = `http://${host}:${address.port}/callback`;
  timer = setTimeout(() => finish({ error: new Error("T3 OAuth callback timed out") }), timeoutMs);

  return {
    redirectUri,
    async waitForResult(options: T3CallbackOptions): Promise<{ code: string }> {
      if (expected) throw new Error("T3 OAuth callback already has a waiter");
      expected = { ...options };
      if (!finished && options.input) {
        reader = createInterface({
          input: options.input, crlfDelay: Infinity, historySize: 0,
          terminal: "isTTY" in options.input && options.input.isTTY === true,
        });
        reader.on("SIGINT", () => finish({ error: new Error("T3 OAuth callback cancelled") }));
        reader.on("error", () => reader?.close());
        const redirect = new URL(redirectUri);
        reader.on("line", (line: string) => {
          const target = URL.parse(line.trim());
          if (!target || target.origin !== redirect.origin || target.pathname !== redirect.pathname ||
              target.username || target.password) return;
          const callback = readCallback(target);
          if (callback) finish(callback);
        });
      }
      const callback = await result.promise;
      if ("error" in callback) throw callback.error;
      return callback;
    },
    close() {
      finish({ error: new Error("T3 OAuth callback closed") });
    },
  };
}
