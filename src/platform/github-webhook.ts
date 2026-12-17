import { createHmac, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { loadAppConfig } from "../github/app.ts";
import type { AppConfig } from "../github/app.ts";
import { isTrackedRepository } from "./config.ts";
import type { PlatformStore } from "./store.ts";
import type { GitHubPrWebhookSignal, GitHubRepositoryIdentity } from "./types.ts";

export const githubWebhookPath = "/webhooks/github/pr";
const maxBodyBytes = 1024 * 1024;
const maxReadMs = 5_000;
type ReadIdentity = (repository: string, signal: AbortSignal) => Promise<GitHubRepositoryIdentity | undefined>;

export async function loadGitHubWebhookConfig(env: NodeJS.ProcessEnv, repositories: readonly string[],
): Promise<{ port: number; secret: Buffer; app: AppConfig } | undefined> {
  const listen = env["OSTROM_GITHUB_WEBHOOK_PORT"];
  if (listen === undefined) return undefined;
  const port = Number(listen);
  if (!/^\d+$/.test(listen) || port < 1 || port > 65_535) throw new Error("Invalid OSTROM_GITHUB_WEBHOOK_PORT");
  if (repositories.length === 0 || repositories.some((repo) => repo.split("/").some((part) => part === "." || part === ".."))) {
    throw new Error("Configure valid tracked repositories before enabling the GitHub webhook");
  }
  const app = loadAppConfig(env);
  if (app === undefined) throw new Error("The GitHub webhook requires GitHub App credentials");
  const path = env["OSTROM_GITHUB_WEBHOOK_SECRET_FILE"];
  if (!path) throw new Error("The GitHub webhook requires OSTROM_GITHUB_WEBHOOK_SECRET_FILE");
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096) throw new Error();
      const secret = (await file.readFile("utf8")).trim();
      if (Buffer.byteLength(secret) < 32 || Buffer.byteLength(secret) > 4096) throw new Error();
      return { port, secret: Buffer.from(secret), app };
    } finally {
      await file.close();
    }
  } catch {
    throw new Error("GitHub webhook secret file must be private and contain a secret of 32 to 4096 bytes");
  }
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const lifecycle = new Set(["opened", "reopened", "closed", "synchronize", "ready_for_review", "converted_to_draft"]);
const reviews = new Set(["submitted", "edited", "dismissed"]);
const comments = new Set(["created", "edited", "deleted"]);
const checks = new Set(["created", "requested", "rerequested", "completed"]);

function eventSignal(event: string, payload: unknown, repositories: ReadonlySet<string>):
  (GitHubPrWebhookSignal & GitHubRepositoryIdentity) | null {
  const data = fields(payload);
  const repo = fields(data["repository"]);
  const name = repo["full_name"];
  const repositoryId = repo["id"];
  const installationId = fields(data["installation"])["id"];
  if (!isTrackedRepository(name) || !positiveInteger(repositoryId) || !positiveInteger(installationId)) return null;
  const repository = name.toLowerCase();
  if (!repositories.has(repository)) return null;
  const origin = { repository, repositoryId, installationId };
  const action = data["action"];
  const pr = fields(data["pull_request"]);
  if (event === "status" || event === "check_run" || event === "check_suite") {
    if (event !== "status" && (typeof action !== "string" || !checks.has(action))) return null;
    const check = fields(data[event]);
    const sha = event === "status" ? data["sha"] : check["head_sha"];
    const headSha = typeof sha === "string" && /^[a-f\d]{40}$/i.test(sha) ? sha.toLowerCase() : null;
    if (headSha === null) return null;
    const associated = check["pull_requests"];
    const numbers = Array.isArray(associated)
      ? associated.slice(0, 100).map(fields)
        .filter((pull) => fields(fields(pull["base"])["repo"])["id"] === repositoryId)
        .map((pull) => pull["number"]).filter(positiveInteger) : [];
    return { ...origin, numbers, headSha, kind: "checks" };
  }
  if (typeof action !== "string") return null;
  const issue = fields(data["issue"]);
  const hasComment = positiveInteger(fields(data["comment"])["id"]);
  if (event === "issue_comment" && comments.has(action) && positiveInteger(issue["number"])
    && hasComment && typeof fields(issue["pull_request"])["url"] === "string") {
    return { ...origin, numbers: [issue["number"]], headSha: null, kind: "comment" };
  }
  const base = fields(fields(pr["base"])["repo"]);
  const baseName = base["full_name"];
  if (!positiveInteger(pr["number"]) || (data["number"] !== undefined && data["number"] !== pr["number"])
    || base["id"] !== repositoryId
    || typeof baseName !== "string" || baseName.toLowerCase() !== repository) return null;
  const kind = event === "pull_request" && lifecycle.has(action) ? "lifecycle"
    : event === "pull_request_review" && reviews.has(action) && positiveInteger(fields(data["review"])["id"]) ? "review"
    : event === "pull_request_review_comment" && comments.has(action) && hasComment ? "comment" : null;
  return kind === null ? null : { ...origin, numbers: [pr["number"]], headSha: null, kind };
}

function singleHeader(request: IncomingMessage, key: string): string | undefined {
  const values = request.headersDistinct[key];
  return values?.length === 1 ? values[0] : undefined;
}

async function acceptWebhook(request: IncomingMessage, store: PlatformStore, secret: Buffer,
  repositories: ReadonlySet<string>, readIdentity: ReadIdentity, now: () => number, deadline: number, connection: AbortSignal): Promise<number> {
  if (request.url !== githubWebhookPath) return 404;
  if (request.method !== "POST") return 405;
  const signature = singleHeader(request, "x-hub-signature-256");
  if (signature === undefined || !/^sha256=[a-f0-9]{64}$/.test(signature)) return 401;
  const event = singleHeader(request, "x-github-event");
  const delivery = singleHeader(request, "x-github-delivery");
  if (!event || !/^[a-z_]{1,40}$/.test(event)
    || !delivery || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(delivery)) return 400;
  const mime = singleHeader(request, "content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime !== "application/json" || request.headers["content-encoding"] !== undefined) return 415;
  if (Number(request.headers["content-length"]) > maxBodyBytes) return 413;

  const hmac = createHmac("sha256", secret);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) return 413;
    hmac.update(chunk);
    chunks.push(chunk);
  }
  if (!timingSafeEqual(hmac.digest(), Buffer.from(signature.slice(7), "hex"))) return 401;
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch {
    return 400;
  }
  const signal = eventSignal(event, payload, repositories);
  if (signal === null) return 204;
  const deliveryId = delivery.toLowerCase();
  if (store.hasGitHubPrWebhookDelivery(deliveryId)) return 204;
  if (connection.aborted || performance.now() >= deadline) return 408;
  const identity = await readIdentity(signal.repository, connection);
  if (connection.aborted || performance.now() >= deadline) return 408;
  if (identity === undefined || identity.installationId !== signal.installationId || identity.repositoryId !== signal.repositoryId) return 204;
  const result = store.recordGitHubPrWebhook(deliveryId, signal, now());
  return result === "accepted" ? 202 : result === "full" ? 503 : 204;
}

export async function startGitHubPrWebhook(store: PlatformStore, { port, secret, repositories, readIdentity, now = Date.now }:
  { port: number; secret: Buffer; repositories: readonly string[]; readIdentity: ReadIdentity; now?: () => number }) {
  const allowed = new Set(repositories.map((repo) => repo.toLowerCase()));
  const server = createServer({ headersTimeout: maxReadMs, requestTimeout: maxReadMs, connectionsCheckingInterval: 1000,
    maxHeaderSize: 8192 }, async (request, response) => {
    const finish = (status: number) => {
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(status, { Connection: "close", "Cache-Control": "no-store" }).end();
    };
    // Closing the connection aborts a body that stalls before the byte limit.
    const deadline = performance.now() + maxReadMs;
    const connection = new AbortController();
    response.once("close", () => connection.abort());
    const timer = setTimeout(() => {
      connection.abort();
      finish(408);
    }, maxReadMs);
    try {
      finish(await acceptWebhook(request, store, secret, allowed, readIdentity, now, deadline, connection.signal));
    } catch {
      finish(503);
    } finally {
      clearTimeout(timer);
    }
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  // Do not invite the sender to upload a body before the webhook headers have been checked.
  server.on("checkContinue", (_request, response) => response.writeHead(417, { Connection: "close" }).end());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a GitHub webhook loopback address");
  return {
    url: `http://127.0.0.1:${address.port}${githubWebhookPath}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
