import { request } from "node:http";

import { object, strictJson, trialHost } from "./external-inbox-protocol.ts";
import { positiveId } from "./telegram-protocol.ts";
import type { SendOutcome, TelegramSendMessage } from "./telegram-store.ts";

export function telegramLoopbackPort(value: string): number {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(value);
  const port = Number(match?.[1]);
  if (!positiveId(port) || port > 65_535 || [4821, 4822, 4823].includes(port)) {
    throw new Error("Telegram trial requires a 127.0.0.1 HTTP endpoint on a trial port");
  }
  return port;
}

type Response = { status: number; body: unknown };
interface RequestOptions {
  port: number; path: string; method: "GET" | "POST"; body?: string | Buffer | undefined;
  authorization?: string; deadlineMs: number; signal?: AbortSignal;
}

class LoopbackRequestError extends Error {
  readonly connected: boolean;
  constructor(connected: boolean) {
    super("Telegram loopback request failed");
    this.connected = connected;
  }
}

export function telegramLoopbackRequest(options: RequestOptions): Promise<Response> {
  const { port, path, method, body, authorization, deadlineMs, signal } = options;
  return new Promise((resolve, reject) => {
    let connected = false;
    const fail = () => reject(new LoopbackRequestError(connected));
    const deadline = AbortSignal.timeout(deadlineMs);
    const req = request({
      hostname: trialHost, port, path, method, agent: false,
      signal: signal === undefined ? deadline : AbortSignal.any([deadline, signal]),
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }),
        ...(authorization === undefined ? {} : { authorization }),
      },
    }, (response) => {
      connected = true;
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          fail();
          response.destroy();
        } else chunks.push(chunk);
      });
      response.once("error", fail);
      response.once("aborted", fail);
      response.once("end", () => {
        let value: unknown;
        try { value = strictJson(Buffer.concat(chunks)); } catch { /* invalid response */ }
        resolve({ status: response.statusCode ?? 0, body: value });
      });
    });
    req.on("socket", (socket) => {
      if (socket.connecting) socket.once("connect", () => { connected = true; });
      else if (socket.remoteAddress !== undefined) connected = true;
    });
    req.once("error", fail);
    req.end(body);
  });
}

type BotResult = { kind: "ok"; result: unknown } | { kind: "rate_limited"; delay: number } |
  { kind: "refused" } | { kind: "ambiguous" };

function botResult({ status, body }: Response): BotResult {
  if (status === 200 && object(body) && body["ok"] === true && Object.hasOwn(body, "result") && !Object.hasOwn(body, "error_code")) {
    return { kind: "ok", result: body["result"] };
  }
  if (status < 400 || status >= 500 || !object(body) || body["ok"] !== false
    || body["error_code"] !== status || typeof body["description"] !== "string" || Object.hasOwn(body, "result")) {
    return { kind: "ambiguous" };
  }
  if (status !== 429) return { kind: "refused" };
  const parameters = body["parameters"];
  const seconds = object(parameters) ? parameters["retry_after"] : null;
  return positiveId(seconds) && seconds <= 2_147_483_647
    ? { kind: "rate_limited", delay: seconds * 1_000 } : { kind: "ambiguous" };
}

export class TelegramBotApi {
  private readonly port: number;
  private readonly token: string;
  private readonly sendDeadlineMs: number;

  constructor(baseUrl: string, token: string, sendDeadlineMs = 5_000) {
    this.port = telegramLoopbackPort(baseUrl);
    if (!/^loopback-[A-Za-z0-9_-]{1,64}$/.test(token)) throw new Error("Telegram trial requires a synthetic bot token");
    this.token = token;
    this.sendDeadlineMs = sendDeadlineMs;
  }

  private async call(method: "sendMessage" | "getUpdates" | "answerCallbackQuery", body: object,
    deadlineMs: number, signal: AbortSignal): Promise<BotResult> {
    return botResult(await telegramLoopbackRequest({
      port: this.port, path: `/bot${this.token}/${method}`, method: "POST",
      body: JSON.stringify(body), deadlineMs, signal,
    }));
  }

  async send(body: TelegramSendMessage, signal: AbortSignal): Promise<SendOutcome> {
    try {
      const value = await this.call("sendMessage", body, this.sendDeadlineMs, signal);
      if (value.kind === "ok" && object(value.result) && positiveId(value.result["message_id"])) {
        return { kind: "sent", messageId: value.result["message_id"] };
      }
      if (value.kind === "rate_limited") return { kind: "retry", reason: "rate_limited", delay: value.delay };
      if (value.kind === "refused") return { kind: "failed", reason: "provider_refused" };
    } catch (error) {
      if (error instanceof LoopbackRequestError && !error.connected) return { kind: "retry", reason: "connection_failed" };
    }
    return { kind: "delivery_unknown", reason: "ambiguous_response" };
  }

  async updates(offset: number | null, signal: AbortSignal): Promise<{ updates: unknown[] } | { delay: number }> {
    const result = await this.call("getUpdates", {
      ...(offset === null ? {} : { offset }), timeout: 25, limit: 50, allowed_updates: ["message", "callback_query"],
    }, 30_000, signal);
    if (result.kind === "ok" && Array.isArray(result.result) && result.result.length <= 50) {
      return { updates: result.result };
    }
    return { delay: result.kind === "rate_limited" ? result.delay : 0 };
  }

  async answer(id: string, text: "Recorded" | "Action unavailable", signal: AbortSignal): Promise<boolean> {
    const result = await this.call("answerCallbackQuery", { callback_query_id: id, text }, 5_000, signal);
    return result.kind === "ok" && result.result === true;
  }
}
