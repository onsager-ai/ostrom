import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { header, listenTrial, readBody } from "./external-inbox-http.ts";
import { object, sha256, strictJson, trialHost, uuidPattern } from "./external-inbox-protocol.ts";
import type { PlatformStore } from "./store.ts";
import { TelegramBotApi } from "./telegram-bot-api.ts";
import {
  positiveId, telegramBodyLimit, telegramCredentialLookup, telegramDeliveryPath, telegramPayload, telegramRepliesPath, telegramUpdateId,
  type TelegramPrincipal,
} from "./telegram-protocol.ts";
import type { TelegramOwner, TelegramStore } from "./telegram-store.ts";

const requestDeadlineMs = 5_000;
const ackRoute = /^\/v1\/telegram\/replies\/([a-f0-9-]{36})\/ack$/;
const jsonMedia = /^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i;

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "connection": "close" });
  response.end(JSON.stringify(body));
}

async function handle(store: TelegramStore, authenticate: ReturnType<typeof telegramCredentialLookup>,
  request: IncomingMessage, response: ServerResponse, authority: string): Promise<void> {
  const fail = (status: number, error: string) => reply(response, status, { error });
  if (header(request, "host") !== authority || request.headersDistinct["origin"] !== undefined) {
    return fail(403, "request_refused");
  }
  const caller = authenticate(header(request, "authorization"));
  if (caller === null) return fail(403, "request_refused");
  const path = request.url ?? "";
  const ack = ackRoute.exec(path)?.[1];
  const replies = path === telegramRepliesPath || ack !== undefined;
  if (replies && caller !== "chief_pm") return fail(403, "request_refused");
  if (path !== telegramDeliveryPath && !replies) return fail(404, "not_found");
  if (request.method !== (path === telegramRepliesPath ? "GET" : "POST")) return fail(405, "method_not_allowed");

  const length = Number(header(request, "content-length"));
  const encoding = request.headersDistinct["transfer-encoding"];
  if (request.headersDistinct["content-encoding"] !== undefined
    || (encoding !== undefined && header(request, "transfer-encoding") !== "chunked")) {
    return fail(415, "invalid_media_type");
  }
  if (length > telegramBodyLimit) return fail(413, "payload_too_large");
  if (replies) {
    if (length > 0 || encoding !== undefined) return fail(400, "invalid_payload");
    if (path === telegramRepliesPath) return reply(response, 200, { replies: store.replies() });
    if (ack === undefined || !uuidPattern.test(ack) || !store.acknowledge(ack)) return fail(404, "not_found");
    return reply(response, 200, { id: ack });
  }
  if (!jsonMedia.test(header(request, "content-type") ?? "")) return fail(415, "invalid_media_type");

  request.on("error", () => { /* a disconnected socket cannot receive an error response */ });
  const raw = await readBody(request, requestDeadlineMs, telegramBodyLimit);
  if (raw === "size") return fail(413, "payload_too_large");
  if (raw === "deadline") return fail(408, "request_timeout");
  let data: unknown;
  if (typeof raw !== "string") {
    try { data = strictJson(raw); } catch { /* invalid JSON and non-UTF-8 use the fixed refusal */ }
  }
  // A recognized but forbidden kind is an authority failure, independent of its other fields.
  if (caller === "fleet_manager" && object(data) && (data["kind"] === "owner_action" || data["kind"] === "digest")) {
    store.denySubmission(caller, "sender_not_allowed");
    return fail(403, "request_refused");
  }
  const submission = telegramPayload(data);
  if (submission === null) {
    store.denySubmission(caller, "invalid_payload");
    return fail(400, "invalid_payload");
  }
  const result = store.submit(caller, submission.key, submission.payload);
  reply(response, result.status, result.body);
}

export interface TelegramLoopbackOptions {
  host: string;
  port: number;
  botApiBaseUrl: string;
  mockBotToken: string;
  owner: TelegramOwner;
  callerPins: Readonly<Partial<Record<TelegramPrincipal, string>>>;
  now?: () => number;
  // Agreement tests can advance the same send/poll steps with a controlled clock.
  runLoops?: boolean;
  sendDeadlineMs?: number;
}

export async function startTelegramLoopback(store: PlatformStore, options: TelegramLoopbackOptions) {
  if (options.host !== trialHost || [4821, 4822, 4823].includes(options.port)) {
    throw new Error("Telegram trial listeners require 127.0.0.1 and a trial port");
  }
  const owner = { ...options.owner };
  if (!positiveId(owner.chatId) || !positiveId(owner.userId)) throw new Error("Invalid Telegram trial owner pins");
  const callerPins = { ...options.callerPins };
  const authenticate = telegramCredentialLookup(callerPins);
  const bot = new TelegramBotApi(options.botApiBaseUrl, options.mockBotToken, options.sendDeadlineMs);
  const fingerprint = sha256(JSON.stringify([options.mockBotToken, owner.chatId, owner.userId]));
  const abort = new AbortController();
  const { signal } = abort;
  let authority = "";
  let telegram: TelegramStore | undefined;
  let pollFailures = 0;

  const server = createServer({
    maxHeaderSize: 8 * 1024, headersTimeout: requestDeadlineMs, requestTimeout: 0, connectionsCheckingInterval: 250,
  });
  const onRequest = (request: IncomingMessage, response: ServerResponse) => {
    if (telegram === undefined) return reply(response, 503, { error: "telegram_unavailable" });
    void handle(telegram, authenticate, request, response, authority).catch(() => {
      if (!response.headersSent) reply(response, 503, { error: "telegram_unavailable" });
    });
  };
  server.on("request", onRequest);
  // Apply the same auth, bounds and deadline without sending an interim 100.
  server.on("checkContinue", onRequest);
  server.on("checkExpectation", onRequest);
  const listener = await listenTrial(server, options.host, options.port);
  authority = `${trialHost}:${listener.port}`;
  let channel: TelegramStore;
  try {
    channel = store.openTelegramLoopback({ owner, fingerprint, pins: callerPins, now: options.now ?? Date.now });
    telegram = channel;
  } catch (error) {
    await listener.close();
    throw error;
  }

  async function sendOnce(): Promise<boolean> {
    const claim = channel.claimSend();
    if (claim === null) return false;
    channel.completeSend(claim, await bot.send(claim.body, signal));
    return true;
  }

  const pollBackoff = [10_000, 30_000, 60_000] as const;
  function failedPoll(wait = 0) {
    const backoff = pollBackoff[Math.min(pollFailures, pollBackoff.length - 1)]!;
    pollFailures = Math.min(pollFailures + 1, pollBackoff.length);
    return Math.max(backoff, wait);
  }

  async function pollOnce(): Promise<number> {
    try {
      const result = await bot.updates(channel.pollOffset(), signal);
      if ("delay" in result) return failedPoll(result.delay);
      // Commit by increasing update ID, so interruption cannot advance past an uncommitted update.
      const ordered = result.updates.toSorted((left, right) => (telegramUpdateId(left) ?? 0) - (telegramUpdateId(right) ?? 0));
      const answers = ordered.flatMap((update) => {
        const answer = channel.receive(update);
        return answer === null ? [] : [answer];
      });
      pollFailures = 0;
      for (const { callbackId, text } of answers) {
        // Acknowledgments are best effort after commit. Failures leave the answer durable.
        await bot.answer(callbackId, text, signal).catch(() => false);
      }
      return 250;
    } catch {
      return failedPoll();
    }
  }

  async function loop(step: () => Promise<number>) {
    while (!signal.aborted) {
      const wait = await step().catch(() => 1_000);
      // Node timers accept a signed 32-bit delay. A provider can ask for longer.
      let remaining = wait;
      while (!signal.aborted && remaining > 0) {
        const interval = Math.min(remaining, 2_147_483_647);
        await delay(interval, undefined, { signal }).catch(() => {});
        remaining -= interval;
      }
    }
  }

  const loops = options.runLoops === false ? [] : [
    loop(async () => await sendOnce() ? 0 : 500),
    loop(pollOnce),
  ];
  return {
    url: `http://${authority}`, sendOnce, pollOnce,
    async close() {
      abort.abort();
      await Promise.all([listener.close(), ...loops]);
    },
  };
}
