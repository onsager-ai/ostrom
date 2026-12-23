import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { isIPv6 } from "node:net";
import type { Sql } from "postgres";

import { PlatformApiError, reply, requireLoopbackHttpToken } from "../api.ts";
import { platformDeployment } from "../config.ts";
import { PlatformValidationError } from "../errors.ts";
import { loopbackAccess } from "../http-routes.ts";
import { loadHttpTokens, parseHttpListen } from "../http-tokens.ts";
import { formatPlatformMetrics, isoTimestamp } from "../store.ts";
import { readCurrentState } from "./current-state.ts";
import { readReadiness } from "./readiness.ts";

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

/** Serve the hosted rehearsal reads using the caller's PostgreSQL connection. */
export async function startPostgresReader({
  sql, httpListen, httpTokensFile, env = process.env, now = Date.now,
}: {
  sql: Sql;
  httpListen: string;
  httpTokensFile: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}): Promise<{ httpUrl: string; close(): Promise<void> }> {
  const { mode, tenantId } = platformDeployment(env);
  if (mode !== "fly" || tenantId === undefined) {
    throw new Error("The PostgreSQL reader requires OSTROM_DEPLOYMENT_MODE=fly and OSTROM_TENANT_ID");
  }
  const tokens = loadHttpTokens(httpTokensFile);
  const httpAddress = await resolvePostgresReaderListen(httpListen);

  const server = createServer(async (request, response) => {
    try {
      const token = requireLoopbackHttpToken(tokens, request, response, tenantId);
      const path = request.url ?? "/";
      const route = path.split("?", 1)[0]!;
      if (request.method !== "GET" || !readRoutes.has(route) || loopbackAccess(request.method, path) !== "read"
        || !token.scopes.includes("read")) {
        throw new PlatformApiError(403, "This token cannot access the route over loopback HTTP");
      }
      if (route === "/v1/health") return reply(response, 200, { ok: true });

      let asOf: string | null = null;
      if (route === "/v1/current-state") {
        const value = new URLSearchParams(path.slice(route.length + 1)).get("asOf");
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
        if (route === "/v1/current-state") {
          const state = await readCurrentState(sql, new Date(asOf ?? now()));
          return reply(response, 200, state);
        }
        const readiness = await readReadiness(sql);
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
      const failure = error instanceof PlatformApiError ? error : new PlatformApiError(500, "internal platform error");
      reply(response, failure.status, failure.payload());
    }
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
    close: () => new Promise<void>((resolve, reject) => {
      // Stop accepting requests and let active reads drain within the CLI shutdown deadline.
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
