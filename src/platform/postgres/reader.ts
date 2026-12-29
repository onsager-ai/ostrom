import { lookup } from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIPv6 } from "node:net";
import type { Sql } from "postgres";

import { apiError, laneActivityResponse, optionalLaneDisplayMetadata, PlatformApiError, reply, requestBody, requireLoopbackHttpToken, rosterPeersResponse, querySwitch, viewerZone } from "../api.ts";
import { availabilityReader } from "../availability.ts";
import { readPlatformBuild } from "../build.ts";
import { createSemonSpendClient } from "../semon-spend-client.ts";
import { hostMetricsReader } from "../host-metrics.ts";
import { loadPlatformDisplayConfig, platformDeployment } from "../config.ts";
import { PlatformValidationError } from "../errors.ts";
import { loopbackAccess } from "../http-routes.ts";
import { loadHttpTokens, parseHttpListen } from "../http-tokens.ts";
import { decodeRouteParam, formatPlatformMetrics, isoTimestamp } from "../store.ts";
import { rosterPeersPath } from "../types.ts";
import { addBoundCheckpoint } from "./checkpoints.ts";
import { createBoundDecision } from "./decisions.ts";
import { isDecisionReadRoute, readDecisionRoute } from "./decision-reads.ts";
import { dispatchPostgresInbox } from "./inbox-http.ts";
import { writeBoundGoal } from "./goals.ts";
import { isRegistryRead, readLaneActivity, readLaneGoal, readOperationalRoute, readRosterPeers, readRosterSnapshot } from "./operational-reads.ts";
import { readCurrentState } from "./current-state.ts";
import { readCompactStatus, readReadiness } from "./readiness.ts";

// The packaged service has no .git directory. CI embeds the same commit used for the OCI label.
function serviceBuild() {
  const path = new URL("../../../build-revision", import.meta.url);
  if (!existsSync(path)) return readPlatformBuild();
  const sha = readFileSync(path, "utf8").trim();
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid service build revision");
  return { sha, shortSha: sha.slice(0, 7), committedAt: null };
}

const readRoutes = new Set(["/v1/health", "/v1/ready", "/v1/metrics", "/v1/current-state"]);

export async function resolvePostgresReaderListen(
  input: string,
  lookupHost: (hostname: string, options: { family: 6 }) => Promise<{ address: string; family: number }> = lookup,
): Promise<{ host: string; port: number }> {
  if (input !== "fly-local-6pn:8080") return parseHttpListen(input);

  const { address, family } = await lookupHost("fly-local-6pn", { family: 6 });
  if (family !== 6 || !/^fdaa:/i.test(address) || !isIPv6(address) || address.includes("%")) {
    throw new Error("fly-local-6pn must resolve to a Fly private IPv6 address");
  }
  return { host: address, port: 8080 };
}

export function formatPostgresReaderHttpUrl(host: string, port: number): string {
  return `http://${isIPv6(host) ? `[${host}]` : host}:${port}`;
}

type ServiceOptions = {
  sql: Sql;
  httpListen: string;
  httpTokensFile: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
};

export function startPostgresReader(options: ServiceOptions) {
  return listen(options, "reader");
}

type ShadowRead = (sql: Sql, now: Date) => Promise<{ state: unknown; position: unknown }>;

export function startPostgresShadowReader(options: ServiceOptions, read: ShadowRead) {
  return listen(options, read);
}

// Only the separate service entry point enables writes. Never infer this from a DSN or token.
export function startPostgresService(options: ServiceOptions) {
  return listen(options, "service");
}

async function listen(
  { sql, httpListen, httpTokensFile, env = process.env, now = Date.now }: ServiceOptions,
  profile: "reader" | "service" | ShadowRead,
): Promise<{ httpUrl: string; close(): Promise<void> }> {
  const { mode, tenantId } = platformDeployment(env);
  if (mode !== "fly" || tenantId === undefined) {
    throw new Error("The PostgreSQL reader requires OSTROM_DEPLOYMENT_MODE=fly and OSTROM_TENANT_ID");
  }
  const tokens = loadHttpTokens(httpTokensFile);
  const httpAddress = await resolvePostgresReaderListen(httpListen);

  const service = profile === "service" ? {
    metadata: await optionalLaneDisplayMetadata(env),
    build: serviceBuild(), availability: availabilityReader(env), spend: createSemonSpendClient({ env, now }),
    defaultHours: loadPlatformDisplayConfig(env).silentLaneHours, metrics: hostMetricsReader(env),
  } : undefined;
  const handlers = new Set<Promise<void>>();
  let closing = false;
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    try {
      const token = requireLoopbackHttpToken(tokens, request, response, tenantId);
      const path = request.url ?? "/";
      const route = path.split("?", 1)[0]!;
      const method = request.method;
      const access = loopbackAccess(method, path);
      const denied = new PlatformApiError(403, "This token cannot access the route over loopback HTTP");
      if (access === "socket-only" || !token.scopes.includes(access)) throw denied;
      const query = new URLSearchParams(path.slice(route.length + 1));
      if (service) {
        if (method === "GET" && access === "read" && route === "/v1/health/summary") {
          const zone = viewerZone(query);
          if (!querySwitch(query, "compact")) throw denied;
          const at = new Date(now());
          const [status, availability, spend] = await Promise.all([
            readCompactStatus(sql), service.availability(at),
            service.spend.configured ? service.spend.readBundle(undefined, zone.timeZone, ["30d"]) : undefined,
          ]);
          return reply(response, 200, {
            generatedAt: at.toISOString(), build: service.build, ...status,
            availability24h: availability.window24h, spendAvailable: spend?.["30d"]?.totals["30d"].exact_usd != null,
          }, { "cache-control": "private, no-store" });
        }
        if (method === "GET" && access === "read" && route === rosterPeersPath) {
          const result = await rosterPeersResponse(query, service.metadata, limit => readRosterPeers(sql, new Date(now()), limit));
          return reply(response, result.status, result.body, result.headers);
        }
        if (method === "GET" && access === "read" && route === "/v1/roster/snapshot") {
          const result = await readRosterSnapshot(sql, request.headers["if-none-match"]);
          return reply(response, result.status, result.body, result.headers);
        }
        const goalPath = /^\/v1\/lanes\/([^/]+)\/goal$/.exec(route);
        if (method === "GET" && access === "read" && goalPath) {
          const slug = decodeRouteParam(goalPath[1]!);
          const goal = await readLaneGoal(sql, slug, () => service.availability(new Date(now())));
          return reply(response, 200, goal, { "cache-control": "private, no-store" });
        }
        if (method === "GET" && access === "read" &&
            (route === "/v1/lanes/checkin" || route === "/v1/lanes/nudges")) {
          const result = await laneActivityResponse(route, query, service.defaultHours, service.metrics,
            new Date(now()), input => readLaneActivity(sql, input));
          return reply(response, 200, result, { "cache-control": "private, no-store" });
        }
        if (method === "GET" && access === "read" && (route === "/v1/hosts" || route === "/v1/agents" || isRegistryRead(route))) {
          return reply(response, 200, await readOperationalRoute(sql, route, query), { "cache-control": "private, no-store" });
        }
        if (method === "GET" && access === "read" && (route === "/v1/lanes" || route === "/v1/checkpoints")) {
          return reply(response, 200, await readOperationalRoute(sql, route, query));
        }
        if (method === "GET" && access === "read" && isDecisionReadRoute(route)) {
          return reply(response, 200, await readDecisionRoute(sql, route, query));
        }
        const write = method === "POST" && access === "lane-write";
        if (write && route === "/v1/checkpoints/self") {
          const result = await addBoundCheckpoint(sql, token, () => requestBody(request), new Date(now()).toISOString());
          return reply(response, 201, result);
        }
        if (write && route === "/v1/decisions/self/create") {
          const result = await createBoundDecision(sql, token, () => requestBody(request), new Date(now()).toISOString());
          return reply(response, 200, result);
        }
        const goalSelf = /^\/v1\/lanes\/([^/]+)\/goal\/self$/.exec(route);
        if (write && goalSelf) {
          const slug = decodeRouteParam(goalSelf[1]!);
          const result = await writeBoundGoal(sql, token, slug, () => requestBody(request), new Date(now()).toISOString());
          return reply(response, 200, result);
        }
        if ((method === "GET" && access === "read" && route === "/v1/messages") ||
            (write && (route === "/v1/messages/send" || /^\/v1\/messages\/[^/]+\/ack$/.test(route)))) {
          const result = await dispatchPostgresInbox(sql, method, route, query, token,
            () => requestBody(request, route.endsWith("/ack")), now);
          return reply(response, result.status, result.body);
        }
      }
      if (method !== "GET" || access !== "read" || !readRoutes.has(route)) throw denied;
      if (route === "/v1/health") return reply(response, 200, { ok: true });

      // The tracked copy only advances current-state inputs. Never serve frozen metrics from it.
      if (typeof profile === "function" && route !== "/v1/current-state") throw denied;
      let asOf: string | null = null;
      if (route === "/v1/current-state") {
        const value = query.get("asOf");
        if (value !== null) {
          try {
            asOf = isoTimestamp(value, "asOf");
          } catch (error) {
            if (error instanceof PlatformValidationError) throw new PlatformApiError(400, error.message);
            throw error;
          }
        }
      }

      try {
        if (typeof profile === "function") {
          const { state, position } = await profile(sql, new Date(asOf ?? now()));
          return reply(response, 200, state, {
            "cache-control": "private, no-store", "x-ostrom-shadow-position": JSON.stringify(position),
          });
        }
        if (route === "/v1/current-state") {
          const state = await readCurrentState(sql, new Date(asOf ?? now()));
          return reply(response, 200, state);
        }
        const readiness = await readReadiness(sql, profile);
        if (route === "/v1/metrics") {
          return reply(response, 200, Buffer.from(formatPlatformMetrics(readiness), "utf8"), {
            "content-type": "text/plain; version=0.0.4; charset=utf-8",
          });
        }
        return reply(response, 200, { ok: true, ...readiness });
      } catch {
        throw new PlatformApiError(503, "Platform storage is unavailable or its schema is not current", "platform_unavailable");
      }
    } catch (error) {
      response.setHeader("Connection", "close");
      const mapped = apiError(error);
      // Never return connection details, SQL errors or fragments of invalid request bodies.
      const failure = error instanceof SyntaxError ? new PlatformApiError(400, "Invalid JSON body")
        : mapped.status >= 500 ? new PlatformApiError(503, "Platform storage is unavailable or its schema is not current")
        : mapped;
      reply(response, failure.status, failure.payload());
    }
  };
  const server = createServer((request, response) => {
    if (closing) {
      response.destroy();
      return;
    }
    const completion = handle(request, response);
    handlers.add(completion);
    const done = () => handlers.delete(completion);
    void completion.then(done, done);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(httpAddress, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a bound HTTP address");
  return {
    httpUrl: formatPostgresReaderHttpUrl(httpAddress.host, address.port),
    close: async () => {
      // Stop accepting requests, then drain accepted handlers even when their clients disconnect.
      closing = true;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      await Promise.allSettled(handlers);
    },
  };
}
