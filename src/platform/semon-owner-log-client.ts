import { isAbsolute } from "node:path";

import { isOwnerLogEntryId } from "./owner-log-custody.ts";
import { readSemonReadToken, semonOrigin } from "./semon-api.ts";

const schema = "semon-owner-log/v1";
const root = "/api/owner-log";

type JsonObject = Record<string, unknown>;
export type OwnerLogEntry = JsonObject & { entryId: string; private: boolean };

export interface SemonOwnerLogOptions {
  ownerLogBaseUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

export class SemonOwnerLogError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function ownerLogObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEntry(value: unknown): value is OwnerLogEntry {
  return ownerLogObject(value) && isOwnerLogEntryId(value.entryId) && typeof value.private === "boolean";
}

function unavailable() {
  return new SemonOwnerLogError(503, "owner-log-unavailable");
}

export function createSemonOwnerLogClient({
  env = process.env, ownerLogBaseUrl = env["OSTROM_SEMON_OWNER_LOG_URL"], fetcher = fetch, timeoutMs = 3_000,
}: SemonOwnerLogOptions = {}) {
  const tokenFile = env["OSTROM_SEMON_OWNER_LOG_TOKEN_FILE"];

  async function call(path: string, params?: URLSearchParams, privacy?: boolean) {
    if (!ownerLogBaseUrl || !tokenFile) throw new SemonOwnerLogError(503, "owner-log-unconfigured");
    try {
      const url = new URL(root + path, semonOrigin(ownerLogBaseUrl, fetcher !== fetch));
      if (params !== undefined) url.search = params.toString();
      if (!isAbsolute(tokenFile)) throw unavailable();
      const token = await readSemonReadToken(tokenFile, true);
      const response = await fetcher(url, {
        method: privacy === undefined ? "GET" : "PUT", cache: "no-store",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}`,
          ...(privacy === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(privacy === undefined ? {} : { body: JSON.stringify({ private: privacy }) }),
        redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 400) throw new SemonOwnerLogError(400, "invalid-owner-log-request");
        if (response.status === 404 && path.startsWith("/entries/")) {
          throw new SemonOwnerLogError(404, "owner-log-entry-not-found");
        }
        throw unavailable();
      }
      const result: unknown = await response.json();
      if (!ownerLogObject(result) || result.schema !== schema) throw unavailable();
      return result;
    } catch (error) {
      if (error instanceof SemonOwnerLogError) throw error;
      throw unavailable();
    }
  }

  return {
    async list(params: URLSearchParams, includePrivate: boolean) {
      const query = new URLSearchParams(params);
      query.set("includePrivate", String(includePrivate));
      const { schema, generatedAt, latestCapturedAt, nextCursor, gapCount, entries } = await call("/entries", query);
      if (!Array.isArray(entries) || !entries.every(isEntry) || (!includePrivate && entries.some((entry) => entry.private))) {
        throw unavailable();
      }
      return { schema, generatedAt, latestCapturedAt, nextCursor, gapCount, entries };
    },
    async show(id: string, includePrivate: boolean) {
      if (!isOwnerLogEntryId(id)) throw new SemonOwnerLogError(400, "invalid-owner-log-entry-id");
      const { schema, generatedAt, entry } = await call(`/entries/${id}`);
      if (!isEntry(entry) || entry.entryId !== id) throw unavailable();
      if (!includePrivate && entry.private) throw new SemonOwnerLogError(404, "owner-log-entry-not-found");
      return { schema, generatedAt, entry };
    },
    async gaps(params: URLSearchParams) {
      const { schema, generatedAt, gaps } = await call("/gaps", params);
      if (!Array.isArray(gaps)) throw unavailable();
      return { schema, generatedAt, gaps };
    },
    async markPrivacy(id: string, privacy: boolean) {
      if (!isOwnerLogEntryId(id)) throw new SemonOwnerLogError(400, "invalid-owner-log-entry-id");
      const { schema, entryId, private: markedPrivate, updatedAt } = await call(`/entries/${id}/privacy`, undefined, privacy);
      if (entryId !== id || markedPrivate !== privacy) throw unavailable();
      return { schema, entryId, private: markedPrivate, updatedAt };
    },
  };
}
