import type { IncomingMessage, ServerResponse } from "node:http";
import type { Sql } from "postgres";

import { assertVerifiedDecisionOwner, M4WritePolicyError } from "./m4-write-policy.ts";
import type { VerifiedDecisionOwner } from "./m4-write-policy.ts";
import { isOwnerLogEntryId, ownerLogCustody } from "./owner-log-custody.ts";
import { postgresOwnerLogStore } from "./postgres/owner-log.ts";
import { createSemonOwnerLogClient, ownerLogObject, SemonOwnerLogError } from "./semon-owner-log-client.ts";
import type { SemonOwnerLogOptions } from "./semon-owner-log-client.ts";
import { PlatformNotFoundError, PlatformValidationError } from "./store.ts";
import type { PlatformStore } from "./store.ts";

const root = "/v1/owner-log";
const listFields = ["since", "until", "q", "kind", "ids", "cursor", "limit", "includePrivate"];
const gapFields = ["since", "until", "limit"];

export function isOwnerLogPath(pathname: string): boolean {
  return pathname === root || pathname.startsWith(root + "/");
}

export function ownerLogError(response: ServerResponse, status: number, code: string): void {
  response.statusCode = status;
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify({ code, error: code }));
}

type OwnerLogContext =
  | { surface: "socket"; socketIsPrivate: () => boolean }
  | { surface: "dashboard"; sameOrigin: boolean; readOnly: boolean; readBody: () => Promise<unknown>;
    verifiedOwner?: VerifiedDecisionOwner };

function validQuery(query: URLSearchParams, fields: readonly string[]) {
  const seen = new Set<string>();
  for (const key of query.keys()) {
    if (!fields.includes(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

export function createOwnerLogHandler(options: SemonOwnerLogOptions, storage: (() => PlatformStore) | { postgres: Sql }) {
  const env = options.env ?? process.env;
  const client = createSemonOwnerLogClient(options);
  const usePostgres = typeof storage !== "function";
  if (usePostgres && typeof storage.postgres !== "function") throw new Error("Owner-log PostgreSQL client is required");
  return async (request: IncomingMessage, response: ServerResponse, path: string, context: OwnerLogContext) => {
    response.setHeader("Cache-Control", "no-store");
    const error = (status: number, code: string) => ownerLogError(response, status, code);
    const send = (body: unknown) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(body));
    };
    const separator = path.indexOf("?");
    const pathname = separator < 0 ? path : path.slice(0, separator);
    const query = new URLSearchParams(separator < 0 ? "" : path.slice(separator + 1));
    const method = request.method;
    const list = pathname === root + "/entries";
    const gaps = pathname === root + "/gaps";
    const detail = /^\/v1\/owner-log\/entries\/([^/]+)(?:\/(privacy)|\/decisions\/([^/]+))?$/.exec(pathname);
    const [, entryId, privacy, decisionId] = detail ?? [];
    if (!list && !gaps && !detail) return error(404, "not-found");
    const read = list || gaps || (detail !== null && privacy === undefined && decisionId === undefined);
    const allow = read ? "GET" : privacy ? "PUT" : "POST, DELETE";
    if (!allow.split(", ").some((allowed) => allowed === method)) {
      response.setHeader("Allow", allow);
      return error(405, "method-not-allowed");
    }

    const privateParam = query.get("includePrivate");
    const explicitPrivate = query.getAll("includePrivate").includes("true");
    if (context.surface === "socket" && (usePostgres || !read || explicitPrivate)) return error(403, "forbidden");
    const actor = context.surface === "dashboard" ? context.verifiedOwner : undefined;
    if (usePostgres) {
      try { assertVerifiedDecisionOwner(actor); } catch { return error(403, "forbidden"); }
    }
    const { ready } = ownerLogCustody(env, usePostgres);
    if (!ready && (usePostgres || !read || explicitPrivate || context.surface === "socket")) {
      return error(503, "custody-not-ready");
    }
    if (context.surface === "socket" && !context.socketIsPrivate()) return error(403, "forbidden");
    if (!read && (context.surface !== "dashboard" || !context.sameOrigin || context.readOnly)) return error(403, "forbidden");
    if (!validQuery(query, list ? listFields : gaps ? gapFields : read ? ["includePrivate"] : []) ||
        (privateParam !== null && privateParam !== "true" && privateParam !== "false")) {
      return error(400, "invalid-owner-log-query");
    }
    if (entryId !== undefined && !isOwnerLogEntryId(entryId)) {
      return error(400, "invalid-owner-log-entry-id");
    }

    try {
      const postgresStore = usePostgres ? postgresOwnerLogStore(storage.postgres, actor) : null;
      const getStore = typeof storage === "function" ? storage : () => postgresStore!;
      if (gaps) return send(await client.gaps(query));
      if (list) {
        const result = await client.list(query, explicitPrivate);
        const decisionsByEntry = new Map<string, string[]>();
        for (const link of await getStore().listOwnerLogLinksForEntries(result.entries.map((entry) => entry.entryId))) {
          const ids = decisionsByEntry.get(link.entryId) ?? [];
          ids.push(link.decisionId);
          decisionsByEntry.set(link.entryId, ids);
        }
        return send({ ...result, entries: result.entries.map((entry) => ({
          ...entry, linkedDecisionIds: decisionsByEntry.get(entry.entryId) ?? [],
        })) });
      }

      if (read) {
        const includePrivate = context.surface === "dashboard" && ready && privateParam !== "false";
        const result = await client.show(entryId!, includePrivate);
        const linkedDecisionIds = (await getStore().listOwnerLogLinksForEntries([entryId!])).map((link) => link.decisionId);
        return send({ ...result, entry: { ...result.entry, linkedDecisionIds } });
      }
      if (privacy && context.surface === "dashboard") {
        let body: unknown;
        try { body = await context.readBody(); } catch { return error(400, "invalid-owner-log-privacy"); }
        if (!ownerLogObject(body) || Object.keys(body).length !== 1 || typeof body.private !== "boolean") {
          return error(400, "invalid-owner-log-privacy");
        }
        const privateEntry = body.private;
        const markPrivacy = () => client.markPrivacy(entryId!, privateEntry);
        return send(await (postgresStore ? postgresStore.auditPrivacyChange(entryId!, privateEntry, markPrivacy) : markPrivacy()));
      }
      if (method === "POST") {
        await client.show(entryId!, true);
        await getStore().linkOwnerLogDecision(entryId!, decisionId!);
      } else {
        // A missing entry may still have a local pointer to remove.
        try { await client.show(entryId!, true); } catch (cause) {
          if (!(cause instanceof SemonOwnerLogError && cause.status === 404)) throw cause;
        }
        await getStore().unlinkOwnerLogDecision(entryId!, decisionId!);
      }
      return send({ linkedDecisionIds: (await getStore().listOwnerLogLinksForEntries([entryId!])).map((link) => link.decisionId) });
    } catch (cause) {
      if (cause instanceof SemonOwnerLogError) return error(cause.status, cause.code);
      if (cause instanceof PlatformNotFoundError) return error(404, "decision-not-found");
      if (cause instanceof PlatformValidationError) return error(400, "invalid-owner-log-request");
      if (cause instanceof M4WritePolicyError) return error(403, "forbidden");
      return error(503, "owner-log-unavailable");
    }
  };
}
