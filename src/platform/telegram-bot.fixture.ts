import assert from "node:assert/strict";
import { createServer } from "node:http";

import { header, listenTrial, readBody } from "./external-inbox-http.ts";
import { fields, object, strictJson, trialHost } from "./external-inbox-protocol.ts";

export const fixtureBotToken = "loopback-fixture";
export const fixtureOwner = { chatId: 42, userId: 43 };
const methods = ["sendMessage", "getUpdates", "answerCallbackQuery"] as const;
type Method = typeof methods[number];
interface Reply { status: number; body: unknown; headers?: Record<string, string> }
type ScriptedReply = Reply | "hang" | "disconnect";
export const botOk = (result: unknown): Reply => ({ status: 200, body: { ok: true, result } });
export const botError = (status: number, retryAfter?: unknown): Reply => ({
  status, body: { ok: false, error_code: status, description: "Fixture failure",
    ...(retryAfter === undefined ? {} : { parameters: { retry_after: retryAfter } }) },
});

export function ownerText(updateId: number, text: string, reference?: number) {
  return {
    update_id: updateId,
    message: {
      message_id: 5_000 + updateId, date: 1, from: { id: fixtureOwner.userId, is_bot: false },
      chat: { id: fixtureOwner.chatId, type: "private" }, text,
      ...(reference === undefined ? {} : { reply_to_message: { message_id: reference } }),
    },
  };
}

export function ownerCallback(updateId: number, nonce: string, messageId: number) {
  return {
    update_id: updateId,
    callback_query: {
      id: `callback-${updateId}`, from: { id: fixtureOwner.userId, is_bot: false }, data: nonce,
      message: { message_id: messageId, date: 1, chat: { id: fixtureOwner.chatId, type: "private" } },
    },
  };
}

export async function startMockTelegramBotApi(host = trialHost) {
  if (host !== trialHost) throw new Error("Telegram mock requires 127.0.0.1");
  const requests: Record<Method, Record<string, unknown>[]> = { sendMessage: [], getUpdates: [], answerCallbackQuery: [] };
  const scripted: Record<Method, ScriptedReply[]> = { sendMessage: [], getUpdates: [], answerCallbackQuery: [] };
  const failures: unknown[] = [];
  const pending: unknown[] = [];
  let messageId = 100;
  let authority = "";
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.socket.localAddress, trialHost);
      assert.equal(request.socket.remoteAddress, trialHost);
      assert.equal(header(request, "host"), authority);
      assert.equal(request.method, "POST");
      assert.equal(header(request, "content-type"), "application/json");
      assert.equal(header(request, "authorization"), null);
      const method = methods.find((candidate) => request.url === `/bot${fixtureBotToken}/${candidate}`);
      assert(method);
      const raw = await readBody(request, 5_000);
      assert(Buffer.isBuffer(raw));
      const payload = strictJson(raw);
      assert(object(payload));
      requests[method].push(payload);
      const next = scripted[method].shift();
      if (next === "hang") return;
      if (next === "disconnect") return request.socket.destroy();

      let result: unknown;
      if (method === "sendMessage") {
        assert(fields(payload, ["chat_id", "text", "link_preview_options"], ["reply_markup"]));
        assert.equal(typeof payload["chat_id"], "number");
        assert.equal(typeof payload["text"], "string");
        assert.deepEqual(payload["link_preview_options"], { is_disabled: true });
        result = { message_id: messageId++ };
      } else if (method === "getUpdates") {
        assert(fields(payload, ["timeout", "limit", "allowed_updates"], ["offset"]));
        assert.equal(payload["timeout"], 25);
        assert.equal(payload["limit"], 50);
        assert.deepEqual(payload["allowed_updates"], ["message", "callback_query"]);
        assert(payload["offset"] === undefined || Number.isSafeInteger(payload["offset"]));
        result = next === undefined ? pending.splice(0, 50) : [];
      } else {
        assert(fields(payload, ["callback_query_id", "text"]));
        assert.equal(typeof payload["callback_query_id"], "string");
        assert(["Recorded", "Action unavailable"].some((item) => item === payload["text"]));
        result = true;
      }
      const reply = next ?? botOk(result);
      response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
      response.end(JSON.stringify(reply.body));
    } catch (error) {
      failures.push(error);
      response.writeHead(500).end();
    }
  });
  const listener = await listenTrial(server, host, 0);
  authority = `${trialHost}:${listener.port}`;
  return {
    url: `http://${authority}`, requests, failures,
    inject: (...updates: unknown[]) => { pending.push(...updates); },
    script: (method: Method, ...replies: ScriptedReply[]) => { scripted[method].push(...replies); },
    close: listener.close,
  };
}
