import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const scope = "status:read";
export const tokenTtl = 7 * 86_400;
export const secret = () => randomBytes(32).toString("base64url");
export const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
export const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const redirects = [
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://platform.openai.com/apps-manage/oauth",
];

interface Authorization {
  client_id: string;
  redirect_uri: string;
  response_type: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
  resource: string;
  scope: string;
}

export const invalid = (error: string) => ({ status: 400, body: { error } });

function htmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function isSigningKey(value: unknown): value is string {
  return typeof value === "string" && secretPattern.test(value) &&
    Buffer.from(value, "base64url").toString("base64url") === value;
}

export function checkApprovalTtl(ttlSec: number) {
  if (!Number.isInteger(ttlSec) || ttlSec < 1 || ttlSec > 600) {
    throw new Error("--ttl-sec must be an integer from 1 to 600");
  }
}

export function approvalDigest(params: URLSearchParams) {
  const approval = params.get("approval_code");
  if (approval && secretPattern.test(approval) && params.getAll("approval_code").length === 1) return hash(approval);
}

export function authorizationRedirect(request: Authorization, code: string, origin: string) {
  const redirect = new URL(request.redirect_uri);
  redirect.searchParams.set("code", code);
  redirect.searchParams.set("state", request.state);
  redirect.searchParams.set("iss", origin);
  return redirect.href;
}

export function readExchange(params: URLSearchParams, resource: string): ReturnType<typeof invalid> | {
  code: string; clientId: string | null; redirectUri: string | null; challenge: string;
} {
  if (params.get("grant_type") !== "authorization_code") return invalid("unsupported_grant_type");
  if ([...params.keys()].some((key) => params.getAll(key).length !== 1)) return invalid("invalid_request");
  if (params.get("resource") !== resource) return invalid("invalid_target");
  const verifier = params.get("code_verifier") ?? "";
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return invalid("invalid_grant");
  return {
    code: params.get("code") ?? "",
    clientId: params.get("client_id"),
    redirectUri: params.get("redirect_uri"),
    challenge: hash(verifier),
  };
}

export function issuedToken(token: string) {
  return { status: 200, body: { access_token: token, token_type: "Bearer", expires_in: tokenTtl, scope } };
}

export function bearerDigest(header: string | undefined) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header ?? "")?.[1];
  if (token) return hash(token);
}

export function createOAuthProtocol(origin: string, key: string, redirectAllowlist: readonly string[] = redirects) {
  const resource = `${origin}/mcp`;
  const signature = (payload: string) => createHmac("sha256", key).update(payload).digest("base64url");
  const allowedRedirect = (raw: string) => {
    const url = URL.parse(raw);
    return url?.protocol === "https:" && !url.username && !url.password && !raw.includes("#") &&
      redirectAllowlist.includes(raw);
  };
  function registered(clientId: string, uri: string): boolean {
    const [payload, mac, extra] = clientId.split(".");
    if (!payload || !mac || extra !== undefined || !secretPattern.test(mac) ||
        !timingSafeEqual(Buffer.from(mac), Buffer.from(signature(payload))) || !allowedRedirect(uri)) return false;
    const { uris } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { uris: string[] };
    return Array.isArray(uris) && uris.includes(uri);
  }
  function checkAuthorization(params: URLSearchParams): Authorization | undefined {
    const request = {
      client_id: params.get("client_id") ?? "",
      redirect_uri: params.get("redirect_uri") ?? "",
      response_type: params.get("response_type") ?? "",
      code_challenge: params.get("code_challenge") ?? "",
      code_challenge_method: params.get("code_challenge_method") ?? "",
      state: params.get("state") ?? "",
      resource: params.get("resource") ?? "",
      scope: params.get("scope") ?? scope,
    };
    if (Object.keys(request).some((name) => params.getAll(name).length > 1) ||
        request.response_type !== "code" || request.code_challenge_method !== "S256" ||
        !/^[A-Za-z0-9_-]{43,128}$/.test(request.code_challenge) ||
        !request.state || request.state.length > 1024 || /[\x00-\x1f\x7f]/.test(request.state) ||
        request.resource !== resource || request.scope !== scope ||
        !registered(request.client_id, request.redirect_uri)) return undefined;
    return request;
  }
  return {
    checkAuthorization,
    resourceMetadata: {
      resource, authorization_servers: [origin], scopes_supported: [scope], bearer_methods_supported: ["header"],
    },
    serverMetadata: {
      issuer: origin, authorization_endpoint: `${origin}/oauth/authorize`, token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`, revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"], scopes_supported: [scope],
      authorization_response_iss_parameter_supported: true,
    },
    register(body: Record<string, unknown>) {
      const uris = body["redirect_uris"];
      if (!Array.isArray(uris) || uris.length === 0 || uris.length > redirectAllowlist.length ||
          !uris.every((uri): uri is string => typeof uri === "string" && allowedRedirect(uri))) {
        return invalid("invalid_redirect_uri");
      }
      if ((body["token_endpoint_auth_method"] !== undefined && body["token_endpoint_auth_method"] !== "none") ||
          (body["grant_types"] !== undefined && JSON.stringify(body["grant_types"]) !== '["authorization_code"]') ||
          (body["response_types"] !== undefined && JSON.stringify(body["response_types"]) !== '["code"]') ||
          (body["scope"] !== undefined && body["scope"] !== scope)) return invalid("invalid_client_metadata");
      const payload = Buffer.from(JSON.stringify({ nonce: randomBytes(12).toString("base64url"), uris })).toString("base64url");
      return { status: 201, body: {
        client_id: `${payload}.${signature(payload)}`, redirect_uris: uris, token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"], response_types: ["code"], scope,
      } };
    },
    approvalPage(params: URLSearchParams) {
      const request = checkAuthorization(params);
      if (!request) return undefined;
      const fields = Object.entries(request).map(([name, value]) =>
        `<input type="hidden" name="${name}" value="${htmlAttribute(value)}">`).join("");
      return { redirect: request.redirect_uri, html: '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
        '<title>Approve Ostrom Status access</title><h1>Approve Ostrom Status access</h1>' +
        '<p>This grants read-only access to platform status, lanes, decisions and digests.</p>' +
        `<form method="post" action="/oauth/authorize">${fields}<label>Operator approval code ` +
        '<input name="approval_code" type="password" required autocomplete="off"></label> <button>Approve</button></form></html>' };
    },
  };
}
