import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { createGzip, gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";

import type { Sql } from "postgres";
import { verifyDecisionOwner, type ServerWritePolicyConfig, type VerifiedDecisionOwner } from "./m4-write-policy.ts";
import { cloudflareAccessVerifier } from "./cloudflare-access.ts";
import type { CloudflareAccessOptions } from "./cloudflare-access.ts";
import { loadDashboardV2 } from "./dashboard-v2-source.ts";
import {
  hayekAssertionHeader, hayekDecisionActionAllowed, hayekDeepRequestPath, hayekDeepRequestsPath, hayekPrefix,
  hayekRequestIdHeader, hayekRouteMethod, hayekServiceAssertionHeader, hayekServiceIdentity, hayekWriteBodyLimit,
} from "./hayek-routes.ts";
import { dashboardOriginHeader, decisionRequestOrigin, isM4DecisionWritePath, isM4WriteRoute, isOwnerDecisionWrite } from "./m4-control.ts";
import { createOwnerLogHandler, isOwnerLogPath, ownerLogError } from "./owner-log-api.ts";
import { dutyHandler } from "./managed-duties-http.ts";
import { permitsDutyUse, type DutyGrant, type DutyPrincipal, type managedDuties } from "./managed-duties.ts";
import type { SemonOwnerLogOptions } from "./semon-owner-log-client.ts";
import { recentPath, recentSeenPath } from "./recent.ts";
import { weeklyPlansPath } from "./weekly-plans.ts";
import { productsPath } from "./product-read-routes.ts";
import { PlatformStore } from "./store.ts";
import { telegramDeliveryStatusPath } from "./telegram-protocol.ts";
import { rosterDisplayQuery, rosterPeersPath } from "./types.ts";

const pwaFiles = [
  ["/manifest.webmanifest", "manifest.webmanifest", "application/manifest+json; charset=utf-8"],
  ["/icons/icon-192.png", "icon-192.png", "image/png"],
  ["/icons/icon-512.png", "icon-512.png", "image/png"],
  ["/icons/icon-512-maskable.png", "icon-512-maskable.png", "image/png"],
  ["/icons/apple-touch-icon.png", "apple-touch-icon.png", "image/png"],
] as const;

export function renderServiceWorker(swTemplate: Buffer | string, shellInputs: readonly (Buffer | string)[]): { body: Buffer; version: string } {
  const hash = createHash("sha256");
  for (const input of shellInputs) hash.update(input);
  hash.update(swTemplate);
  const version = `ostrom-shell-${hash.digest("hex").slice(0, 12)}`;
  const source = swTemplate.toString();
  const declaration = /^const shellCache = "ostrom-shell-[^"\r\n]+";$/m;
  if (!declaration.test(source)) throw new Error("Service worker template is missing its shell cache declaration");
  return { body: Buffer.from(source.replace(declaration, `const shellCache = "${version}";`)), version };
}

export async function startPlatformDashboard({
  socketPath, port = 0, listenHost = "127.0.0.1", readOnly = false, publicUrl, tokenFile, cfAccess, hayekAccess,
  hayekServiceTokenCommonName, allowedDecisionOrigins = [], ownerLogDbPath, ownerLogPostgres, ownerLogOptions = {},
  reviewDir = join(dirname(resolve(socketPath)), "review"), duties,
}: {
  socketPath: string;
  port?: number;
  listenHost?: string;
  readOnly?: boolean;
  publicUrl?: string;
  tokenFile?: string;
  cfAccess?: CloudflareAccessOptions;
  hayekAccess?: CloudflareAccessOptions;
  hayekServiceTokenCommonName?: string;
  allowedDecisionOrigins?: readonly string[];
  reviewDir?: string;
  ownerLogDbPath?: string;
  ownerLogPostgres?: { postgres: Sql; policy: ServerWritePolicyConfig };
  ownerLogOptions?: SemonOwnerLogOptions;
  duties?: {
    service: ReturnType<typeof managedDuties>;
    currentGrant: (actor: string) => DutyGrant | null;
    scope: string;
    reviewers: readonly { sub: string; email: string; role: "reader" | "editor" | "approver" }[];
    target: { access: CloudflareAccessOptions; commonName: string; id: string };
  };
}) {
  if (duties && (readOnly || !cfAccess || tokenFile !== undefined || !duties.scope.trim() ||
      typeof duties.currentGrant !== "function" ||
      !duties.target.commonName.trim() || !duties.target.id.trim() ||
      [cfAccess.aud, hayekAccess?.aud].includes(duties.target.access.aud) ||
      new Set(duties.reviewers.map(r => r.sub)).size !== duties.reviewers.length ||
      duties.reviewers.some(r => !r.sub.trim() || !r.email.trim() || !["reader", "editor", "approver"].includes(r.role)))) {
    throw new Error("Managed duties require scoped Access reviewers and a separate target audience");
  }
  const verifyTarget = duties && cloudflareAccessVerifier(duties.target.access);
  if (ownerLogPostgres && (ownerLogDbPath !== undefined || !cfAccess || !ownerLogPostgres.policy.ownerSub ||
      ownerLogPostgres.policy.ownerEmails.length !== 1)) {
    throw new Error("PostgreSQL owner log requires Access, a pinned owner and no SQLite database");
  }
  if (isIP(listenHost) === 0) throw new Error("Dashboard listen host must be an IP address");
  if (readOnly && hayekAccess !== undefined) throw new Error("Dashboard read-only mode does not support Hayek Access");
  if (tokenFile !== undefined && publicUrl === undefined) {
    throw new Error("Dashboard token file requires a public URL");
  }
  const publicOrigin = publicUrl === undefined ? undefined : httpsOrigin(publicUrl, "Dashboard public URL");
  if (listenHost !== "127.0.0.1" && listenHost !== "::1" && publicOrigin === undefined) {
    throw new Error("Dashboard non-loopback listen host requires a public URL");
  }
  if (cfAccess !== undefined && publicOrigin === undefined) {
    throw new Error("Dashboard Cloudflare Access requires a public URL");
  }
  if (hayekAccess !== undefined && publicOrigin === undefined) {
    throw new Error("Hayek Cloudflare Access requires a public URL");
  }
  if (hayekAccess !== undefined && hayekAccess.aud === cfAccess?.aud) {
    throw new Error("Hayek and dashboard Cloudflare Access require separate audiences");
  }
  if (allowedDecisionOrigins.length > 0 && publicOrigin === undefined) {
    throw new Error("Dashboard allowed decision origins require a public URL");
  }
  const allowedOrigins = new Set(allowedDecisionOrigins.map((raw) => {
    const setting = "Dashboard allowed decision origin";
    const url = httpsOrigin(raw, setting);
    if (raw.endsWith("/") || raw.endsWith(":") || url.hostname.includes("*")) {
      throw new Error(`${setting} must be an HTTPS origin`);
    }
    return url.origin;
  }));
  if (publicOrigin !== undefined && tokenFile === undefined && cfAccess === undefined) {
    throw new Error("Dashboard public URL requires a token file or Cloudflare Access");
  }
  const verifyAccess = cfAccess === undefined ? undefined : cloudflareAccessVerifier(cfAccess);
  const verifyHayekAccess = hayekAccess === undefined ? undefined
    : cloudflareAccessVerifier({ ...hayekAccess, clockSkewSeconds: 0 });
  const expectedHayekServiceName = hayekServiceTokenCommonName?.trim();
  const token = tokenFile === undefined && publicOrigin === undefined ? randomBytes(32).toString("hex")
    : tokenFile === undefined ? undefined : readTokenFile(tokenFile);
  const expectedToken = token === undefined ? undefined : Buffer.from(token);
  const authorized = (authorization: string | undefined) => {
    const supplied = /^Bearer ([0-9a-f]{64})$/.exec(authorization ?? "")?.[1];
    return supplied !== undefined && expectedToken !== undefined && timingSafeEqual(Buffer.from(supplied), expectedToken);
  };
  async function readPage(file: string): Promise<Buffer> {
    const page = file === "./dashboard-v2.html"
      ? Buffer.from(await loadDashboardV2())
      : await readFile(new URL(file, import.meta.url));
    if (publicOrigin === undefined && !readOnly) return page;
    const html = page.toString("utf8");
    const root = '<html lang="en">';
    if (!html.includes(root)) throw new Error("Dashboard HTML is missing its expected root element");
    const auth = publicOrigin === undefined ? "" : ' data-auth="proxy"';
    const preview = readOnly ? ' data-preview-readonly="1"' : "";
    return Buffer.from(html.replace(root, `<html lang="en"${auth}${preview}>`));
  }
  const [classic, dashboard, swTemplate, assets] = await Promise.all([
    readPage("./dashboard.html"),
    readPage("./dashboard-v2.html"),
    readFile(new URL("./pwa/sw.js", import.meta.url)),
    Promise.all(pwaFiles.map(async ([path, file, contentType]) => {
      const body = await readFile(new URL(`./pwa/${file}`, import.meta.url));
      return [path, { body, contentType }] as const;
    })),
  ]);
  const classicGzip = gzipSync(classic);
  const dashboardGzip = gzipSync(dashboard);
  const serviceWorker = renderServiceWorker(swTemplate, [dashboard, ...assets.map(([, { body }]) => body)]);
  const pwaAssets = new Map<string, { body: Buffer; contentType: string }>(assets);
  const csp = "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";
  const dashboardCsp = `${csp}; manifest-src 'self'; img-src 'self' data:; worker-src 'self'`;
  let authority = "";
  const trusted = (host: string | undefined, origin: string | undefined) =>
    host === (publicOrigin?.host ?? authority) && (origin === undefined || origin === (publicOrigin?.origin ?? `http://${authority}`));
  function proxy(outgoing: ServerResponse, path: string, gzip: boolean, options: {
    body?: string;
    assertion?: string | undefined;
    decisionOrigin?: string | undefined;
    ifNoneMatch?: string | undefined;
    hayek?: { assertion: string; requestId: string | undefined };
  } = {}) {
    const { body, assertion, decisionOrigin, hayek, ifNoneMatch } = options;
    const started = performance.now();
    const method = body === undefined ? "GET" : "POST";
    const pathname = proxyLogPath(path.split("?", 1)[0]!);
    let clientAborted = false;
    let failureLogged = false;
    const logError = (reason: string) => {
      if (clientAborted || failureLogged) return;
      failureLogged = true;
      console.error("Platform API proxy failure", { method, pathname, elapsedMs: Math.round(performance.now() - started), reason });
    };
    const upstream = request({ socketPath, method, path,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }),
        ...(assertion === undefined ? {} : { "cf-access-jwt-assertion": assertion }),
        ...(ifNoneMatch === undefined ? {} : { "if-none-match": ifNoneMatch }),
        ...(hayek === undefined ? {} : {
          [hayekAssertionHeader]: hayek.assertion,
          ...(hayek.requestId === undefined ? {} : { [hayekRequestIdHeader]: hayek.requestId }),
        }),
        ...(decisionOrigin === undefined ? {} : {
          host: new URL(decisionOrigin).host, origin: decisionOrigin, "sec-fetch-site": "same-origin", "x-ostrom-decision": "1",
          // This header is set only by the dashboard and travels over its private Unix socket.
          [dashboardOriginHeader]: decisionOrigin,
        }),
      },
    }, (response) => {
      const cors = outgoing.hasHeader("Access-Control-Allow-Origin");
      // The private API returns 401 when an owner decision lacks a verified Access identity.
      const status = cors && decisionOrigin !== undefined && response.statusCode === 401 ? 403 : response.statusCode ?? 502;
      if (status === 502) logError("Upstream HTTP 502");
      outgoing.setHeader("Vary", cors ? "Origin, Accept-Encoding" : "Accept-Encoding");
      if (path === "/v1/roster/snapshot") {
        if (response.headers.etag !== undefined) outgoing.setHeader("ETag", response.headers.etag);
        if (response.headers["cache-control"] !== undefined) outgoing.setHeader("Cache-Control", response.headers["cache-control"]);
      }
      const compress = gzip && status !== 204 && status !== 304 && path !== "/v1/roster/snapshot";
      if (compress) outgoing.setHeader("Content-Encoding", "gzip");
      outgoing.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.once("error", (error: NodeJS.ErrnoException) => {
        logError(error.code ?? "Upstream response failed");
        outgoing.destroy();
      });
      if (compress) {
        const encoder = createGzip();
        encoder.once("error", () => {
          logError("Response compression failed");
          outgoing.destroy();
        });
        outgoing.once("close", () => encoder.destroy());
        response.pipe(encoder).pipe(outgoing);
      } else {
        response.pipe(outgoing);
      }
    });
    upstream.setTimeout(path.startsWith("/v1/m4/") ? 65_000 : 5_000, () =>
      upstream.destroy(Object.assign(new Error("Platform API timed out"), { code: "ETIMEDOUT" })));
    upstream.once("error", (error: NodeJS.ErrnoException) => {
      logError(error.code ?? "Upstream request failed");
      if (clientAborted) return;
      if (outgoing.headersSent) outgoing.destroy();
      else send(outgoing, 502, "Platform API unavailable");
    });
    outgoing.once("close", () => {
      if (!outgoing.writableEnded) {
        clientAborted = true;
        upstream.destroy();
      }
    });
    upstream.end(body);
  }
  let ownerLogStore: PlatformStore | undefined;
  // Keep verified browser requests off the operator socket so it cannot accept private calls.
  const ownerLog = createOwnerLogHandler(ownerLogOptions, ownerLogPostgres ?? (() => {
    if (ownerLogStore !== undefined) return ownerLogStore;
    if (ownerLogDbPath === undefined || !lstatSync(ownerLogDbPath).isFile()) throw new Error("Owner-log database unavailable");
    ownerLogStore = PlatformStore.open(ownerLogDbPath);
    return ownerLogStore;
  }));
  const server = createServer(async (incoming, outgoing) => {
    outgoing.setHeader("Cache-Control", "no-store");
    outgoing.setHeader("Referrer-Policy", "no-referrer");
    outgoing.setHeader("X-Content-Type-Options", "nosniff");
    outgoing.setHeader("Content-Security-Policy", csp);
    const { host, origin, authorization } = incoming.headers;
    let path = incoming.url ?? "/";
    let pathname = path.split("?", 1)[0]!;
    if (readOnly) {
      outgoing.setHeader("X-Robots-Tag", "noindex, nofollow");
      if (pathname.startsWith("/preview/") && pathname !== "/preview/") {
        path = path.slice("/preview".length);
        pathname = pathname.slice("/preview".length);
      }
      if (!isOwnerLogPath(pathname) && incoming.method !== "GET" && incoming.method !== "HEAD") {
        return send(outgoing, 403, "Read-only preview");
      }
      if (pathname === "/sw.js" || pathname.startsWith(hayekPrefix)) return send(outgoing, 404, "Not found");
    }
    if (pathname === productsPath || pathname.startsWith(`${productsPath}/`)) return send(outgoing, 404, "Not found");
    if (pathname === rosterPeersPath) {
      const queryAt = path.indexOf("?");
      if (queryAt !== -1) {
        const query = new URLSearchParams(path.slice(queryAt + 1));
        query.delete(rosterDisplayQuery);
        const encoded = query.toString();
        path = encoded ? `${pathname}?${encoded}` : pathname;
      }
    }
    if (pathname === "/duties" || pathname.startsWith("/duties/") || pathname.startsWith("/v1/duties/")) {
      if (!duties || !verifyTarget || !verifyAccess || !publicOrigin) return send(outgoing, 404, "Not found");
      if (incoming.headersDistinct.host?.length !== 1 || (incoming.headersDistinct.origin?.length ?? 0) > 1 ||
          !trusted(host, origin) || URL.parse(publicOrigin.origin + path)?.pathname !== pathname) {
        return send(outgoing, 403, "Forbidden");
      }
      const assertion = incoming.headersDistinct["cf-access-jwt-assertion"];
      const target = ["/v1/duties/pull", "/v1/duties/context", "/v1/duties/receipt"].includes(pathname);
      const claims = await (target ? verifyTarget : verifyAccess)(assertion);
      if (!claims || !claims.exp) return send(outgoing, 403, "Forbidden");
      const expiresAt = claims.exp * 1000;
      const clock = (target ? duties.target.access : cfAccess)?.now ?? Date.now;
      let actor: DutyPrincipal;
      if (target) {
        if (claims.email || claims.common_name !== duties.target.commonName || origin !== undefined) {
          return send(outgoing, 403, "Forbidden");
        }
        actor = { scope: duties.scope, actor: claims.common_name, role: "target", target: duties.target.id };
      } else {
        if (claims.common_name || !claims.email || !claims.sub ||
            (incoming.method === "POST" && origin !== publicOrigin.origin)) return send(outgoing, 403, "Forbidden");
        const reviewer = duties.reviewers.find(r => r.sub === claims.sub && r.email === claims.email);
        if (!reviewer) return send(outgoing, 403, "Forbidden");
        actor = { scope: duties.scope, actor: reviewer.sub, role: reviewer.role };
      }
      if (incoming.method !== "GET" && incoming.method !== "POST") return send(outgoing, 405, "Method not allowed");
      try {
        const headers = new Headers();
        if (origin) headers.set("origin", origin);
        const init: RequestInit = { method: incoming.method, headers };
        if (incoming.method === "POST") {
          const body = await readWriteBody(incoming);
          if (body === null) {
            outgoing.setHeader("Connection", "close");
            incoming.resume();
            return send(outgoing, 413, "Duty request exceeds 16 KiB");
          }
          headers.set("content-type", incoming.headers["content-type"] ?? "");
          init.body = body;
        }
        const handler = dutyHandler((principal, action, input) =>
          duties.service(principal, action, input, binding => {
            const grant = duties.currentGrant(principal.actor);
            const now = clock();
            return now < expiresAt && permitsDutyUse(grant, principal, claims.email, binding, now);
          }), () => actor);
        const response = await handler(new Request(publicOrigin.origin + path, init));
        outgoing.statusCode = response.status;
        response.headers.forEach((value, name) => outgoing.setHeader(name, value));
        outgoing.end(await response.text());
        return;
      } catch {
        return send(outgoing, 400, "Invalid duty request");
      }
    }
    if (isOwnerLogPath(pathname)) {
      const access = await verifyAccess?.(incoming.headersDistinct["cf-access-jwt-assertion"]);
      if (!access || !access.email?.trim() || access.common_name || incoming.headersDistinct.host?.length !== 1 ||
          (incoming.headersDistinct.origin?.length ?? 0) > 1 || !trusted(host, origin)) {
        return ownerLogError(outgoing, 403, "forbidden");
      }
      let verifiedOwner: VerifiedDecisionOwner | undefined;
      if (ownerLogPostgres) {
        if (!access.sub) return ownerLogError(outgoing, 403, "forbidden");
        try {
          verifiedOwner = verifyDecisionOwner({ email: access.email, sub: access.sub }, ownerLogPostgres.policy);
        } catch {
          return ownerLogError(outgoing, 403, "forbidden");
        }
      }
      return ownerLog(incoming, outgoing, path, {
        ...(verifiedOwner ? { verifiedOwner } : {}),
        surface: "dashboard", sameOrigin: origin !== undefined && origin === publicOrigin?.origin, readOnly,
        readBody: async () => {
          const raw = await readWriteBody(incoming);
          if (raw === null) {
            outgoing.setHeader("Connection", "close");
            incoming.resume();
            throw new Error("Owner-log request exceeds body limit");
          }
          return JSON.parse(raw) as unknown;
        },
      });
    }
    const gzip = acceptsGzip(incoming.headers["accept-encoding"]);
    if (pathname.startsWith(hayekPrefix)) {
      const method = hayekRouteMethod(pathname);
      if (method === undefined) return send(outgoing, 404, "Not found");
      if (incoming.method !== method) {
        outgoing.setHeader("Allow", method);
        return send(outgoing, 405, "Method not allowed");
      }
      if (incoming.headersDistinct.host?.length !== 1 || (incoming.headersDistinct.origin?.length ?? 0) > 1 ||
          !trusted(host, origin)) return send(outgoing, 403, "Forbidden");
      const deepRequest = pathname === hayekDeepRequestsPath || hayekDeepRequestPath.test(pathname);
      const assertions = incoming.headersDistinct[deepRequest ? hayekServiceAssertionHeader : hayekAssertionHeader];
      const assertion = assertions?.[0];
      if (assertion === undefined) return send(outgoing, 403, "Forbidden");
      const claims = await verifyHayekAccess?.(assertions);
      if (deepRequest ? !hayekServiceIdentity(claims, expectedHayekServiceName)
        : !claims || claims.common_name || !claims.email?.trim() || !claims.sub) return send(outgoing, 403, "Forbidden");
      const requestIds = deepRequest ? undefined : incoming.headersDistinct[hayekRequestIdHeader];
      if ((requestIds?.length ?? 0) > 1) return send(outgoing, 400, "Expected a single Hayek request ID");
      const credentials = deepRequest ? { assertion } : { hayek: { assertion, requestId: requestIds?.[0] } };
      if (method === "GET") return proxy(outgoing, path, gzip, credentials);
      if (!/^application\/json\s*(?:;|$)/i.test(incoming.headers["content-type"] ?? "")) {
        return send(outgoing, 415, "Expected application/json");
      }
      try {
        const json = await readWriteBody(incoming, hayekWriteBodyLimit);
        if (json === null) {
          outgoing.setHeader("Connection", "close");
          incoming.resume();
          return send(outgoing, 413, "Hayek request exceeds 16 KiB");
        }
        const body: unknown = JSON.parse(json);
        if (!isRecord(body)) return send(outgoing, 400, "Expected a JSON object");
        if (!deepRequest && !hayekDecisionActionAllowed(pathname, body.action)) return send(outgoing, 403, "Forbidden");
        return proxy(outgoing, path, gzip, { body: JSON.stringify(body), ...credentials });
      } catch {
        return send(outgoing, 400, "Invalid Hayek request");
      }
    }
    const writeM4 = incoming.method === "POST" && isM4WriteRoute(pathname);
    const writeRecent = incoming.method === "POST" && pathname === recentSeenPath;
    const decisionReadPath = /^\/v1\/decisions(?:\/[^/]+)?$/.test(pathname);
    const decisionWritePath = isM4DecisionWritePath(pathname);
    const corsOrigin = origin !== undefined && allowedOrigins.has(origin) && trusted(host, undefined) &&
      incoming.headersDistinct.host?.length === 1 ? origin : undefined;
    if (incoming.method === "OPTIONS" && corsOrigin !== undefined && (decisionReadPath || decisionWritePath)) {
      setDecisionCors(outgoing, corsOrigin);
      outgoing.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Ostrom-Decision",
        "Access-Control-Max-Age": "600",
      }).end();
      return;
    }
    if (incoming.method === "POST" && /^\/v1\/decisions\/[^/]+\/resolve$/.test(pathname)) {
      return send(outgoing, 404, "Not found");
    }
    if (incoming.method !== "GET" && !(readOnly && incoming.method === "HEAD") && !writeM4 && !writeRecent) {
      outgoing.setHeader("Allow", "GET");
      return send(outgoing, 405, "Method not allowed");
    }
    const readCorsOrigin = incoming.method === "GET" && decisionReadPath ? corsOrigin : undefined;
    const writeCorsOrigin = writeM4 && decisionWritePath ? corsOrigin : undefined;
    const trustedOrigin = trusted(host, origin);
    if (!trustedOrigin && readCorsOrigin === undefined && writeCorsOrigin === undefined) return send(outgoing, 403, "Forbidden");
    if (readCorsOrigin !== undefined) setDecisionCors(outgoing, readCorsOrigin);
    const missingPublicToken = publicOrigin !== undefined && tokenFile !== undefined && !authorized(authorization);
    if (missingPublicToken && writeCorsOrigin === undefined) return send(outgoing, 401, "Unauthorized");
    const assertions = incoming.headersDistinct["cf-access-jwt-assertion"];
    const access = await verifyAccess?.(assertions);
    if (access === false && !writeM4) return send(outgoing, 403, "Forbidden");
    if (access && access.sub !== undefined) {
      const scope = createHash("sha256").update(`ostrom-cache-scope-v1:${access.sub}`).digest("hex").slice(0, 24);
      outgoing.setHeader("X-Ostrom-Cache-Scope", scope);
    }
    if (writeRecent) {
      const sameOrigin = decisionRequestOrigin(incoming.headersDistinct, publicOrigin?.origin);
      if (!access || !access.sub || !access.email?.trim() || access.common_name || sameOrigin === null || readOnly) {
        return send(outgoing, 403, "Forbidden");
      }
      try {
        const body = await readWriteBody(incoming);
        if (body !== null) return proxy(outgoing, recentSeenPath, gzip, { body, assertion: assertions?.[0], decisionOrigin: sameOrigin });
        outgoing.setHeader("Connection", "close");
        incoming.resume();
        return send(outgoing, 413, "Recent receipt exceeds 16 KiB");
      } catch {
        return send(outgoing, 400, "Invalid Recent receipt");
      }
    }
    if (pathname.startsWith("/review/")) {
      outgoing.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; font-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      outgoing.setHeader("X-Robots-Tag", "noindex, nofollow");
      const parts = pathname.slice("/review/".length).split("/");
      const slug = parts[0] ?? "";
      const assetName = parts[1];
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) || parts.length > 2 || (parts.length === 2 && assetName !== undefined && assetName !== "" && (!/^[a-z0-9][a-z0-9._-]{0,127}\.(html|png|svg|css|js|webp|jpg|jpeg)$/i.test(assetName) || assetName.includes("..")))) return send(outgoing, 404, "Not found");
      const directory = resolve(reviewDir);
      const slugDir = join(directory, slug);
      try {
        if (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory() || lstatSync(slugDir).isSymbolicLink() || !lstatSync(slugDir).isDirectory()) return send(outgoing, 404, "Not found");
        const index = parts.length === 1 || parts[1] === "";
        const filename = index ? "index.html" : parts[1]!;
        const file = join(slugDir, filename);
        let stats;
        try { stats = lstatSync(file); } catch { return send(outgoing, 404, "Not found"); }
        if (stats.isSymbolicLink() || !stats.isFile()) return send(outgoing, 404, "Not found");
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const opened = fstatSync(fd);
          if (!opened.isFile() || opened.size > 10 * 1024 * 1024) return send(outgoing, 404, "Not found");
          if (parts.length === 1) {
            outgoing.writeHead(302, { Location: `/review/${slug}/` }).end();
            return;
          }
          const body = readFileSync(fd);
          const ext = filename.split(".").pop()!.toLowerCase();
          const types: Record<string, string> = { html: "text/html; charset=utf-8", png: "image/png", svg: "image/svg+xml", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg" };
          if (ext === "html") return sendHtml(outgoing, gzip, body, gzipSync(body));
          outgoing.writeHead(200, { "Content-Type": types[ext]! }).end(body);
          return;
        } finally { closeSync(fd); }
      } catch { return send(outgoing, 404, "Not found"); }
    }
    if (writeM4) {
      const missingWriteToken = access === undefined && !authorized(authorization);
      if (writeCorsOrigin === undefined && missingWriteToken) return send(outgoing, 401, "Unauthorized");
      const fetchSite = incoming.headers["sec-fetch-site"];
      const mediaType = incoming.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
      const validM4Headers = (fetchSite === undefined || fetchSite === "same-origin") && mediaType === "application/json";
      if (writeCorsOrigin === undefined && !validM4Headers) {
        return send(outgoing, 403, "Forbidden");
      }
      // Malformed confirmations have no action to identify them as decision writes.
      let decisionWrite = isOwnerDecisionWrite(pathname, undefined);
      const invalidWrite = (status: number, message: string) => {
        if (decisionWrite && writeCorsOrigin !== undefined) setDecisionCors(outgoing, writeCorsOrigin);
        return send(outgoing, status, message);
      };
      try {
        const json = await readWriteBody(incoming);
        if (json === null) {
          outgoing.setHeader("Connection", "close");
          incoming.resume();
          return invalidWrite(403, "M4 request exceeds 16 KiB");
        }
        const body: unknown = JSON.parse(json);
        if (!isRecord(body)) return invalidWrite(400, "Expected a JSON object");
        decisionWrite = isOwnerDecisionWrite(pathname, body.action);
        if (decisionWrite && writeCorsOrigin !== undefined) setDecisionCors(outgoing, writeCorsOrigin);
        if (!decisionWrite && (!trustedOrigin || !validM4Headers || access === false || (pathname.startsWith("/v1/m4/decisions/") && origin === undefined))) {
          return send(outgoing, 403, "Forbidden");
        }
        if (missingPublicToken || missingWriteToken) return send(outgoing, 401, "Unauthorized");
        const decisionOrigin = decisionWrite
          ? decisionRequestOrigin(incoming.headersDistinct, publicOrigin?.origin ?? `http://${authority}`, allowedOrigins)
          : null;
        if (decisionWrite && decisionOrigin === null) return send(outgoing, 403, "Forbidden");
        const assertion = access !== false && assertions?.length === 1 ? assertions[0] : undefined;
        return proxy(outgoing, pathname, gzip, { body: JSON.stringify(body), assertion, decisionOrigin: decisionOrigin ?? undefined });
      } catch {
        return invalidWrite(400, "Invalid M4 request");
      }
    }
    if (path === "/dashboard.html" || path === "/legacy" || path === "/legacy/") {
      sendHtml(outgoing, gzip, classic, classicGzip);
      return;
    }
    if (path === "/" || pathname === "/preview" || pathname === "/preview/") {
      outgoing.setHeader("Content-Security-Policy", dashboardCsp);
      sendHtml(outgoing, gzip, dashboard, dashboardGzip);
      return;
    }
    if (pathname === "/sw.js") {
      outgoing.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Service-Worker-Allowed": "/",
      }).end(serviceWorker.body);
      return;
    }
    const asset = pwaAssets.get(pathname === "/apple-touch-icon.png" ? "/icons/apple-touch-icon.png" : pathname);
    if (asset !== undefined) {
      outgoing.writeHead(200, { "Content-Type": asset.contentType }).end(asset.body);
      return;
    }
    if (!path.startsWith("/v1/") || pathname === "/v1/goals/audit" || pathname === telegramDeliveryStatusPath ||
        pathname.startsWith("/v1/decisions/audit/") || pathname === weeklyPlansPath || pathname.startsWith(`${weeklyPlansPath}/`)) {
      return send(outgoing, 404, "Not found");
    }
    if (publicOrigin === undefined && !authorized(authorization)) {
      return send(outgoing, 401, "Unauthorized");
    }
    const snapshot = pathname === "/v1/roster/snapshot";
    const forwardAccess = snapshot || pathname === "/v1/dashboard" || pathname === recentPath
      || pathname === "/v1/health/summary" || pathname.startsWith("/v1/m4/");
    proxy(outgoing, snapshot ? pathname : path, gzip, {
      assertion: forwardAccess && assertions?.length === 1 ? assertions[0] : undefined,
      ifNoneMatch: snapshot ? incoming.headersDistinct["if-none-match"]?.join(",") : undefined,
    });
  });
  // Node delivers CONNECT outside the ordinary request handler.
  server.on("connect", (_incoming, socket) => {
    if (readOnly) {
      socket.end("HTTP/1.1 403 Forbidden\r\nX-Robots-Tag: noindex, nofollow\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 17\r\n\r\nRead-only preview");
      return;
    }
    socket.end("HTTP/1.1 405 Method Not Allowed\r\nAllow: GET\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.once("close", () => ownerLogStore?.close());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, listenHost, () => {
      server.off("error", reject);
      const address = server.address();
      if (typeof address !== "object" || address === null) return reject(new Error("Dashboard listener did not bind TCP"));
      authority = listenHost.includes(":") ? `[${listenHost}]:${address.port}` : `${listenHost}:${address.port}`;
      resolve();
    });
  });
  return {
    url: publicOrigin === undefined ? `http://${authority}/#token=${token}` : `http://${authority}/`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function setDecisionCors(response: ServerResponse, origin: string): void {
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Allow-Credentials", "true");
  response.setHeader("Vary", "Origin");
}

function acceptsGzip(header: string | undefined): boolean {
  return header?.split(",").some((coding) => {
    const [name, ...parameters] = coding.toLowerCase().split(";").map((part) => part.trim());
    return name === "gzip" && !parameters.some((parameter) => /^q\s*=\s*0(?:\.0*)?$/.test(parameter));
  }) ?? false;
}

function sendHtml(response: ServerResponse, gzip: boolean, plain: Buffer, compressed: Buffer): void {
  response.setHeader("Vary", "Accept-Encoding");
  if (gzip) response.setHeader("Content-Encoding", "gzip");
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(gzip ? compressed : plain);
}

function proxyLogPath(pathname: string): string {
  if (pathname === recentPath || pathname === recentSeenPath) return pathname;
  // Log known route names only. Path parameters and URLs supplied by clients may contain credentials or identities.
  if (pathname.startsWith(hayekPrefix)) return "/v1/hayek/[redacted]";
  if (pathname === "/v1/lanes/checkin" || pathname === "/v1/lanes/nudges"
    || pathname === "/v1/roster/peers" || pathname === "/v1/roster/snapshot") return pathname;
  if (/^\/v1\/(?:health(?:\/summary)?|dashboard|hosts|waits|prs|github\/prs|owner-interactions|pilot-attempts|factory|adoption(?:\/detail)?|spend\/(?:summary|pricing-pilot)|digest|decisions|lanes|goals|policy\/(?:rules|events)|reminders|friction|budgets|agents|runs|m4\/(?:audit|settings|connector-pairings|hosts))$/.test(pathname)) {
    return pathname;
  }
  const collection = /^\/v1\/(lanes|decisions|runs|m4)\//.exec(pathname)?.[1];
  return collection === undefined ? "/v1/[redacted]" : `/v1/${collection}/[redacted]`;
}

async function readWriteBody(incoming: IncomingMessage, limit = 16 * 1024): Promise<string | null> {
  if (Number(incoming.headers["content-length"]) > limit) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function httpsOrigin(raw: string, setting: string): URL {
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.href !== `${url.origin}/` ||
      !/^https:\/\/[^/?#@\\\s\p{Cc}]+\/?$/u.test(raw)) {
    throw new Error(`${setting} must be an HTTPS origin`);
  }
  return url;
}

function readTokenFile(path: string): string {
  const check = (stat: Stats) => {
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) {
      throw new Error("Dashboard token file must be a regular file owned by the current user with mode 0600");
    }
  };
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) throw new Error("Dashboard token file does not exist");
  check(stat);
  // Recheck the opened file so a replacement between lstat and open cannot bypass validation.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    check(fstatSync(fd));
    const token = readFileSync(fd, "utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("Dashboard token file must contain 64 lowercase hexadecimal characters");
    return token;
  } finally {
    closeSync(fd);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function send(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(text);
}
