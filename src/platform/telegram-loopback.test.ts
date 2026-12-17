import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { object, sha256, trialHost } from "./external-inbox-protocol.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { PlatformStore } from "./store.ts";
import { botError, botOk, fixtureBotToken, fixtureOwner, ownerCallback, ownerText, startMockTelegramBotApi } from "./telegram-bot.fixture.ts";
import { startTelegramLoopback, type TelegramLoopbackOptions } from "./telegram-loopback.ts";
import { telegramActionDigest, telegramDeliveryPath, telegramRepliesPath } from "./telegram-protocol.ts";
import type { TelegramReply } from "./telegram-store.ts";

const hour = 3_600_000;
const day = 24 * hour;

function directory(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "ostrom-telegram-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function callers(path: string) {
  const fixture = (label: string) => {
    const token = randomBytes(32).toString("base64url");
    const file = join(path, label);
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    return { token, file, pin: sha256(token) };
  };
  return { chief: fixture("chief"), fleetManager: fixture("fleet_manager"), outsider: fixture("outsider") };
}

function card(store: PlatformStore, overrides: Partial<Parameters<PlatformStore["createDecision"]>[0]> = {}) {
  return store.createDecision({
    title: "Fixture decision", authority: "owner", category: "direction", urgency: "blocking_today",
    recommendation: "  Approve the planned change  ", requestedBy: "fixture-manager",
    evidence: { status: "planned", shared: "change" }, ...overrides,
  });
}

function action(decisionId: string, offerActions = true) {
  return { idempotencyKey: randomUUID(), kind: "owner_action", summary: "A planned change needs a decision.", decisionId, offerActions };
}

const incident = () => ({ idempotencyKey: randomUUID(), kind: "incident", category: "outage", summary: "A service is unavailable." });
const digest = () => ({ idempotencyKey: randomUUID(), kind: "digest", window: "01:00Z", summary: "The digest is ready." });

interface HttpResult { status: number; body: Record<string, unknown>; headers: Record<string, unknown> }

function http(url: string, options: {
  path?: string; method?: string; token?: string; payload?: unknown; raw?: string | Buffer;
  headers?: string[]; chunks?: readonly Buffer[]; incomplete?: boolean;
} = {}): Promise<HttpResult> {
  const port = Number(new URL(url).port);
  const headers = [...(options.headers ?? [])];
  if (!headers.some((name, index) => index % 2 === 0 && name.toLowerCase() === "host")) headers.push("Host", `${trialHost}:${port}`);
  if (options.token !== undefined) headers.push("Authorization", `Bearer ${options.token}`);
  if (options.raw !== undefined || options.payload !== undefined || options.chunks !== undefined || options.incomplete === true) {
    if (!headers.some((name, index) => index % 2 === 0 && name.toLowerCase() === "content-type")) {
      headers.push("Content-Type", "application/json");
    }
  }
  const body = options.raw ?? (options.payload === undefined ? undefined : JSON.stringify(options.payload));
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: trialHost, port, path: options.path ?? telegramDeliveryPath, method: options.method ?? "POST",
      headers, agent: false, signal: AbortSignal.timeout(8_000),
    }, async (response) => {
      try {
        const raw = await text(response);
        const parsed: unknown = JSON.parse(raw);
        assert(object(parsed));
        resolve({ status: response.statusCode ?? 0, body: parsed, headers: response.headers });
      } catch (error) { reject(error); }
    });
    req.once("error", reject);
    for (const part of options.chunks ?? []) req.write(part);
    if (options.incomplete === true) req.write(body ?? "{");
    else req.end(body);
  });
}

async function cli(url: string, file: string, operands: string[], value?: unknown) {
  let stdout = "", stderr = "";
  const code = await runOstromCli(["telegram", ...operands, "--url", url, "--credential-file", file], {
    stdin: Readable.from(value === undefined ? [] : [JSON.stringify(value)]),
    stdout: { write(value) { stdout += value; } }, stderr: { write(value) { stderr += value; } },
  });
  return { code, stdout, stderr };
}

function buttons(message: Record<string, unknown> | undefined): string[] {
  const markup = message?.["reply_markup"];
  assert(object(markup));
  assert.deepEqual(Object.keys(markup), ["inline_keyboard"]);
  const rows = markup["inline_keyboard"];
  assert(Array.isArray(rows) && rows.length === 1 && Array.isArray(rows[0]));
  const row: unknown[] = rows[0];
  assert.deepEqual(row.map((button) => object(button) && button["text"]), ["Approve", "Reject", "Defer"]);
  return row.map((button) => {
    assert(object(button));
    const nonce = button["callback_data"];
    assert(typeof nonce === "string" && /^[A-Za-z0-9_-]{22}$/.test(nonce));
    assert.equal(Buffer.from(nonce, "base64url").length, 16);
    return nonce;
  });
}

async function eventually(condition: () => boolean) {
  const deadline = performance.now() + 5_000;
  while (!condition() && performance.now() < deadline) await delay(20);
  assert(condition(), "Telegram worker did not finish the expected step");
}

async function trial(t: TestContext) {
  const dir = directory(t);
  const credentials = callers(dir);
  const mock = await startMockTelegramBotApi();
  let time = Date.parse("2026-12-01T00:00:00Z");
  const now = () => time;
  const path = join(dir, "hub.sqlite");
  let store = PlatformStore.open(path, { now: () => new Date(time) });
  const options: TelegramLoopbackOptions = {
    host: trialHost, port: 0, botApiBaseUrl: mock.url, mockBotToken: fixtureBotToken, owner: fixtureOwner,
    callerPins: { chief_pm: credentials.chief.pin, fleet_manager: credentials.fleetManager.pin }, now, runLoops: false,
  };
  let hub: Awaited<ReturnType<typeof startTelegramLoopback>> | undefined;
  t.after(async () => {
    await hub?.close();
    store.close();
    await mock.close();
    assert.deepEqual(mock.failures, []);
  });
  async function restart(overrides: Partial<TelegramLoopbackOptions> = {}) {
    await hub?.close();
    hub = undefined;
    store.close();
    store = PlatformStore.open(path, { now: () => new Date(time) });
    hub = await startTelegramLoopback(store, { ...options, ...overrides });
    return hub;
  }
  hub = await startTelegramLoopback(store, options);
  return {
    credentials, mock, path, options, restart, now,
    advance: (ms: number) => { time += ms; },
    get hub() { assert(hub); return hub; },
    get store() { return store; },
    submit(payload: unknown, token = credentials.chief.token) {
      assert(hub);
      return http(hub.url, { token, payload });
    },
    inbox() {
      assert(hub);
      return http(hub.url, { method: "GET", path: telegramRepliesPath, token: credentials.chief.token });
    },
  };
}

test("hub loops deliver an owner card, preserve an inert reply, and commit one exact approval before answering Telegram", async (t) => {
  const dir = directory(t);
  const credentials = callers(dir);
  const mock = await startMockTelegramBotApi();
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  t.after(async () => { await mock.close(); assert.deepEqual(mock.failures, []); });
  const socketPath = join(dir, "hub.sock");
  const server = await startPlatformApiServer({ store, socketPath, env: {}, telegramLoopback: {
    host: trialHost, port: 0, botApiBaseUrl: mock.url, mockBotToken: fixtureBotToken, owner: fixtureOwner,
    callerPins: { chief_pm: credentials.chief.pin, fleet_manager: credentials.fleetManager.pin },
  } });
  t.after(() => server.close());
  const url = server.telegramUrl;
  assert(url);
  assert.notEqual(url, mock.url);
  const operator = new PlatformApiClient(socketPath);
  const decision = card(store);
  const requestBody = action(decision.id);
  const accepted = await cli(url, credentials.chief.file, ["submit"], requestBody);
  assert.equal(accepted.code, 0, accepted.stderr);
  const receipt = JSON.parse(accepted.stdout) as { id: string; state: string };
  assert.equal(receipt.state, "queued");
  await eventually(() => store.listTelegramDeliveryStatuses().some(({ id, state }) => id === receipt.id && state === "sent"));
  const sent = mock.requests.sendMessage[0];
  const [approve] = buttons(sent);
  assert(approve);
  assert.equal(new Set(buttons(sent)).size, 3);
  assert.deepEqual(sent, {
    chat_id: fixtureOwner.chatId, text: `${requestBody.summary}\n\nRecommendation: ${decision.recommendation}`,
    link_preview_options: { is_disabled: true }, reply_markup: sent?.["reply_markup"],
  });
  assert.deepEqual(mock.requests.getUpdates[0], { timeout: 25, limit: 50, allowed_updates: ["message", "callback_query"] });

  mock.inject(ownerText(1, "approve", 100));
  await eventually(() => store.listOperatorAudit({ action: "telegram_inbound" }).some(({ detail }) => detail.replyId !== undefined));
  const inbox = await cli(url, credentials.chief.file, ["replies"]);
  assert.equal(inbox.code, 0, inbox.stderr);
  const { replies } = JSON.parse(inbox.stdout) as { replies: TelegramReply[] };
  const [reply] = replies;
  assert(reply);
  assert.equal(replies.length, 1);
  assert.deepEqual(reply, { id: reply.id, text: "approve", decisionId: decision.id, deliveryId: receipt.id, receivedAt: reply.receivedAt });
  assert.equal(store.getDecision(decision.id)?.status, "pending");
  assert.equal((await cli(url, credentials.chief.file, ["replies"])).stdout, inbox.stdout);
  assert.equal((await cli(url, credentials.chief.file, ["ack", reply.id])).code, 0);
  assert.equal((await cli(url, credentials.chief.file, ["ack", reply.id])).code, 0);
  assert.equal(JSON.parse((await cli(url, credentials.chief.file, ["replies"])).stdout).replies.length, 0);
  assert.equal(store.listOperatorAudit({ action: "telegram_reply_ack" }).length, 1);

  const eventId = String(store.listDecisionEvents(decision.id)[0]?.id);
  mock.inject(ownerCallback(2, approve, 100));
  await eventually(() => mock.requests.answerCallbackQuery.length === 1);
  assert.deepEqual(mock.requests.answerCallbackQuery, [{ callback_query_id: "callback-2", text: "Recorded" }]);
  const resolved = store.getDecision(decision.id);
  assert.equal(resolved?.status, "approved");
  assert.equal(resolved?.decidedBy, "owner:telegram");
  assert.equal(resolved?.answer, decision.recommendation);
  assert.deepEqual(store.listDecisions({ ids: [decision.id], answeredBy: "owner" })[0]?.history,
    { answerAuthority: "owner", answerVerified: true, at: resolved?.decidedAt, statusReason: null });
  assert.equal(store.listDecisionEvents(decision.id).length, 2);
  assert.deepEqual(store.listDecisionEvents(decision.id).at(-1)?.detail, {
    source: "telegram", choice: "approve", digest: telegramActionDigest(decision.id, eventId, decision.recommendation, "approve"),
    status: "approved", resolution: decision.recommendation,
  });
  assert.equal(store.listOperatorAudit({ action: "telegram_resolve" })[0]?.outcome, "succeeded");
  assert.equal(mock.requests.sendMessage.length, 1);
  assert.deepEqual(await operator.request("GET", "/v1/health"), { ok: true });
  assert.deepEqual(await operator.request("GET", "/v1/operator/telegram/deliveries"), { deliveries: store.listTelegramDeliveryStatuses() });
  await assert.rejects(operator.request("GET", telegramRepliesPath), { status: 404 });
  assert.deepEqual(store.listRuns(), []);
  assert.deepEqual(store.listOpenT3Waits(), []);
});

test("reject and defer use Decision Card transitions and PWA changes or dedicated confirmations prevent resolution", async (t) => {
  const f = await trial(t);
  const reject = card(f.store), defer = card(f.store), pwa = card(f.store);
  const external = card(f.store, { evidence: { kind: "external_action" } });
  const unsafe = card(f.store, { recommendation: "Open https://private.invalid for details" });
  for (const item of [reject, defer, pwa, external, unsafe]) {
    assert.equal((await f.submit(action(item.id))).status, 202);
    assert(await f.hub.sendOnce());
  }
  const [sentReject, sentDefer, sentPwa, sentExternal, sentUnsafe] = f.mock.requests.sendMessage;
  const [, rejectNonce] = buttons(sentReject);
  const [, , deferNonce] = buttons(sentDefer);
  const [pwaNonce] = buttons(sentPwa);
  assert(rejectNonce && deferNonce && pwaNonce);
  assert.equal(sentExternal?.["reply_markup"], undefined);
  assert.equal(sentUnsafe?.["reply_markup"], undefined);
  assert.equal(sentUnsafe?.["text"], action(unsafe.id).summary);
  assert.throws(() => f.store.resolveDecision(external.id, { action: "approve" }), /digest-bound/);
  f.store.resolveDecision(pwa.id, { action: "approve" });
  f.mock.inject(ownerCallback(1, rejectNonce, 100), ownerCallback(2, deferNonce, 101), ownerCallback(3, pwaNonce, 102));
  await f.hub.pollOnce();
  assert.equal(f.store.getDecision(reject.id)?.status, "rejected");
  assert.equal(f.store.getDecision(defer.id)?.status, "deferred");
  assert.equal(f.store.getDecision(pwa.id)?.decidedBy, "owner");
  assert.equal(f.store.getDecision(external.id)?.status, "pending");
  assert.equal(f.store.listDecisionEvents(pwa.id).length, 2);
  assert.deepEqual(f.mock.requests.answerCallbackQuery.map((r) => r["text"]), ["Recorded", "Recorded", "Action unavailable"]);
});

test("only the two pinned senders can submit and Fleet Manager is restricted to incidents", async (t) => {
  const f = await trial(t);
  const { chief, fleetManager, outsider } = f.credentials;
  const payload = incident();
  const forged = { ...payload, sender: "chief_pm" };
  for (const candidate of [undefined, outsider.token, "broken"]) {
    const options = candidate === undefined ? {} : { token: candidate };
    assert.equal((await http(f.hub.url, { ...options, payload: forged })).status, 403);
  }
  assert.equal((await http(f.hub.url, { token: chief.token, payload, headers: ["Authorization", `Bearer ${chief.token}`] })).status, 403);
  assert.equal((await f.submit(forged)).status, 400);
  assert.equal((await f.submit({ ...payload, chat_id: fixtureOwner.chatId })).status, 400);
  assert.equal((await f.submit(action(card(f.store).id), fleetManager.token)).status, 403);
  assert.equal((await f.submit(digest(), fleetManager.token)).status, 403);
  assert.equal((await http(f.hub.url, { path: telegramRepliesPath, method: "GET", token: fleetManager.token })).status, 403);
  // Node uses chunked framing for a POST with raw headers unless the length is explicit.
  const ack = { path: `${telegramRepliesPath}/${randomUUID()}/ack`, headers: ["Content-Length", "0"] };
  assert.equal((await http(f.hub.url, { ...ack, token: fleetManager.token })).status, 403);
  assert.equal((await http(f.hub.url, { ...ack, token: chief.token })).status, 404);
  assert.deepEqual(f.store.listTelegramDeliveryStatuses(), []);
  const deniedCli = await cli(f.hub.url, outsider.file, ["submit"], forged);
  assert.equal(deniedCli.code, 1);
  assert.match(deniedCli.stderr, /HTTP 403/);
  assert.equal((await cli(f.hub.url, fleetManager.file, ["replies"])).code, 1);
  assert.equal((await cli(f.hub.url, chief.file, ["submit"], forged)).code, 1);
  const unknownReply = await cli(f.hub.url, chief.file, ["ack", randomUUID()]);
  assert.equal(unknownReply.code, 1);
  assert.match(unknownReply.stderr, /HTTP 404/);

  const notice = digest();
  assert.equal((await f.submit(notice)).status, 202);
  assert.equal((await f.submit(payload, fleetManager.token)).status, 202);
  assert(await f.hub.sendOnce());
  assert(await f.hub.sendOnce());
  assert.equal(await f.hub.sendOnce(), false);
  assert.deepEqual(f.mock.requests.sendMessage, [payload, notice].map(({ summary }) => ({
    chat_id: fixtureOwner.chatId, text: summary, link_preview_options: { is_disabled: true },
  })));

  const revoked = incident();
  const queued = await f.submit(revoked, fleetManager.token);
  assert.equal(queued.status, 202);
  await f.restart({ callerPins: { chief_pm: chief.pin } });
  assert.equal((await f.submit(revoked, fleetManager.token)).status, 403);
  assert.equal(await f.hub.sendOnce(), false);
  const delivery = f.store.listTelegramDeliveryStatuses().find(({ id }) => id === queued.body["id"]);
  assert.equal(delivery?.principal, "fleet_manager");
  assert.equal(delivery?.reason, "sender_revoked");
  assert.equal(f.mock.requests.sendMessage.length, 2);
});

test("HTTP transport fails closed on origins, host and encoding errors, invalid JSON, limits and deadlines", async (t) => {
  const f = await trial(t);
  const { chief } = f.credentials;
  const send = (options: NonNullable<Parameters<typeof http>[1]>) => http(f.hub.url, { token: chief.token, ...options });
  const payload = incident();
  for (const headers of [["Origin", "null"], ["Host", "localhost"], ["Host", new URL(f.hub.url).host, "Host", new URL(f.hub.url).host]]) {
    const refused = await send({ payload, headers });
    assert.equal(refused.status, 403);
    assert.equal(refused.headers["access-control-allow-origin"], undefined);
  }
  assert.equal((await send({ payload, headers: ["Content-Encoding", "identity"] })).status, 415);
  assert.equal((await send({ payload, headers: ["Content-Type", "text/plain"] })).status, 415);
  assert.equal((await send({ raw: `${JSON.stringify(payload).slice(0, -1)},"summ\\u0061ry":"Duplicate"}` })).status, 400);
  for (const raw of ["{", "[]", Buffer.from([0xff])]) assert.equal((await send({ raw })).status, 400);
  assert.equal((await send({ raw: "x".repeat(4097), headers: ["Content-Length", "4097"] })).status, 413);
  assert.equal((await send({ chunks: [Buffer.alloc(2048, 0x78), Buffer.alloc(2049, 0x78)] })).status, 413);
  assert.equal((await send({ incomplete: true })).status, 408);
  assert.deepEqual(f.mock.requests.sendMessage, []);
  assert.deepEqual(f.store.listTelegramDeliveryStatuses(), []);
  assert.equal((await cli(f.hub.url, chief.file, ["submit"], { data: "x".repeat(4097) })).code, 1);
});

test("both listeners and the caller reject alternate authorities and symlinked credentials", async (t) => {
  const f = await trial(t);
  await assert.rejects(startMockTelegramBotApi("localhost"), /127\.0\.0\.1/);
  await assert.rejects(startTelegramLoopback(f.store, { ...f.options, host: "localhost" }), /127\.0\.0\.1/);
  for (const botApiBaseUrl of [
    "http://localhost:1234", "http://127.1:1234", "http://127.0.0.1:1234/extra",
    "http://127.0.0.1:1234@localhost", "http://127.0.0.1:1234?extra", "https://127.0.0.1:1234",
  ]) {
    await assert.rejects(startTelegramLoopback(f.store, { ...f.options, botApiBaseUrl }), /127\.0\.0\.1/);
    assert.equal((await cli(botApiBaseUrl, f.credentials.chief.file, ["submit"], incident())).code, 1);
  }
  await assert.rejects(startTelegramLoopback(f.store, { ...f.options, mockBotToken: "invalid" }), /synthetic bot token/);
  await assert.rejects(startTelegramLoopback(f.store, { ...f.options, callerPins: {
    chief_pm: f.credentials.chief.pin, fleet_manager: f.credentials.chief.pin,
  } }), /caller pins/);
  const link = join(directory(t), "link");
  symlinkSync(f.credentials.chief.file, link);
  assert.equal((await cli(f.hub.url, link, ["submit"], incident())).code, 1);
  assert.deepEqual(f.mock.requests.sendMessage, []);
});

test("concurrent and restarted retries share a delivery, while changed payloads and exhausted quota are refused", async (t) => {
  const f = await trial(t);
  const decision = card(f.store);
  const { offerActions: _offer, ...request } = action(decision.id, false);
  const [a, b] = await Promise.all([f.submit(request), f.submit({ ...request, offerActions: false })]);
  assert.equal(a.status, 202);
  assert.deepEqual(a.body, b.body);
  assert.equal((await f.submit({ ...request, summary: "New summary." })).status, 409);
  await f.restart();
  assert(await f.hub.sendOnce());
  assert.deepEqual((await f.submit(request)).body, { id: a.body["id"], state: "sent" });
  assert.equal(f.mock.requests.sendMessage.length, 1);

  for (let i = 0; i < 5; i++) assert.equal((await f.submit(digest())).status, 202);
  const excess = digest();
  assert.equal((await f.submit(excess)).status, 429);
  assert.equal((await cli(f.hub.url, f.credentials.chief.file, ["submit"], excess)).code, 1);
  assert.equal((await f.submit(incident(), f.credentials.fleetManager.token)).status, 202);
  assert.equal((await f.submit(incident())).status, 202);
  assert.equal((await f.submit(incident())).status, 202);
  assert.equal((await f.submit(incident(), f.credentials.fleetManager.token)).status, 429);

  f.advance(hour);
  assert.equal(await f.hub.sendOnce(), false);
  assert.equal(f.store.listTelegramDeliveryStatuses().filter(({ reason }) => reason === "queue_expired").length, 8);
  assert.equal((await f.submit(excess)).status, 202);
  f.advance(7 * day);
  assert.equal((await f.submit(request)).status, 202);
  assert.notEqual((await f.submit(request)).body["id"], a.body["id"]);
});

test("privacy filters private identifiers and static patterns without treating card evidence as a word list", async (t) => {
  const f = await trial(t);
  f.store.upsertAgent({
    id: "private-fixture-agent", role: "manager", connectorKind: "t3", hostId: "fixture-host",
    externalRef: "fixture-ref", label: "Unlisted fixture identity", status: "active",
  });
  const payload = incident();
  for (const summary of ["   ", "a".repeat(301), "An outage\nnow", "An outage\u200enow", "An outage\ud800",
    "At https://private.invalid", "Read /private/path", `Track ${randomUUID()}`, "Bearer synthetic",
    "Contact Unlisted fixture identity", "Ask PRIVATE-FIXTURE-AGENT about the change"]) {
    assert.equal((await f.submit({ ...payload, summary })).status, 400);
  }
  assert.equal(f.store.listTelegramDeliveryStatuses().length, 0);
  assert.deepEqual(f.mock.requests.sendMessage, []);
  assert.deepEqual(new Set(f.store.listOperatorAudit().map(({ reason }) => reason)), new Set(["invalid_payload"]));
  const decision = card(f.store);
  const requestBody = action(decision.id);
  assert.equal((await f.submit(requestBody)).status, 202);
  assert(await f.hub.sendOnce());
  assert.equal(buttons(f.mock.requests.sendMessage[0]).length, 3);
  const ineligible = card(f.store, { urgency: "digest" });
  assert.equal((await f.submit(action(ineligible.id))).status, 409);
  const answeredBeforeSend = card(f.store);
  const receipt = await f.submit(action(answeredBeforeSend.id));
  assert.equal(receipt.status, 202);
  f.store.resolveDecision(answeredBeforeSend.id, { action: "defer" });
  assert.equal(await f.hub.sendOnce(), false);
  assert.equal(f.store.listTelegramDeliveryStatuses().find(({ id }) => id === receipt.body["id"])?.reason, "card_ineligible");
});

test("foreign updates and inaccessible or mismatched callback messages cannot write or receive foreign acknowledgments", async (t) => {
  const f = await trial(t);
  const decision = card(f.store);
  assert.equal((await f.submit(action(decision.id))).status, 202);
  assert(await f.hub.sendOnce());
  const [nonce] = buttons(f.mock.requests.sendMessage[0]);
  assert(nonce);
  const foreignChat = ownerText(1, "foreign-text");
  foreignChat.message.chat.id += 10;
  const foreignUser = ownerText(2, "foreign-text");
  foreignUser.message.from.id += 10;
  const group = ownerText(3, "foreign-text");
  group.message.chat.type = "group";
  const missing = ownerText(4, "foreign-text");
  const wrongCallback = ownerCallback(5, nonce, 100);
  wrongCallback.callback_query.from.id += 10;
  const inaccessible = ownerCallback(6, nonce, 100);
  inaccessible.callback_query.message.date = 0;
  const inline = ownerCallback(7, nonce, 100);
  const mismatch = ownerCallback(8, nonce, 999);
  f.mock.inject(foreignChat, foreignUser, group, { ...missing, message: { ...missing.message, from: undefined } },
    wrongCallback, inaccessible, { ...inline, callback_query: { ...inline.callback_query, inline_message_id: "fixture-inline" } },
    mismatch, { update_id: 9 }, ownerText(10, "A reply without a known parent", 999));
  await f.hub.pollOnce();
  assert.deepEqual(f.mock.requests.answerCallbackQuery, [{ callback_query_id: "callback-8", text: "Action unavailable" }]);
  const inbox = (await f.inbox()).body["replies"] as TelegramReply[];
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0]?.deliveryId, null);
  assert.equal(inbox[0]?.decisionId, null);
  assert.equal(f.store.getDecision(decision.id)?.status, "pending");
  const audit = f.store.listOperatorAudit();
  assert.equal(audit.filter(({ reason }) => reason === "foreign_owner").length, 7);
  assert.equal(audit.filter(({ reason }) => reason === "invalid_update").length, 1);
  assert.equal(audit.find(({ reason }) => reason === "message_mismatch")?.detail.updateId, 8);
  assert(!JSON.stringify(audit).includes("foreign-text"));
  await f.hub.pollOnce();
  assert.equal(f.mock.requests.getUpdates.at(-1)?.["offset"], 11);
});

test("receipts, expiry and single-use claims survive restart and make competing callbacks harmless", async (t) => {
  const f = await trial(t);
  const expired = card(f.store), race = card(f.store);
  for (const decision of [expired, race]) {
    assert.equal((await f.submit(action(decision.id))).status, 202);
    assert(await f.hub.sendOnce());
  }
  const [expireNonce] = buttons(f.mock.requests.sendMessage[0]);
  assert(expireNonce);
  f.mock.inject(ownerText(80, "One reply"));
  await f.hub.pollOnce();
  f.advance(30 * 60_000);
  await f.restart();
  f.mock.inject(ownerText(80, "Replayed reply"), ownerCallback(81, expireNonce, 100));
  await f.hub.pollOnce();
  assert.equal(f.mock.requests.getUpdates.at(-1)?.["offset"], 81);
  assert.equal(f.store.getDecision(expired.id)?.status, "pending");
  assert.equal(((await f.inbox()).body["replies"] as TelegramReply[]).length, 1);
  assert.equal(f.store.listOperatorAudit().filter(({ reason }) => reason === "replayed_update").length, 1);

  assert.equal((await f.submit(action(race.id))).status, 202);
  assert(await f.hub.sendOnce());
  const [approve, reject] = buttons(f.mock.requests.sendMessage[2]);
  assert(approve && reject);
  f.mock.script("answerCallbackQuery", botError(500));
  f.mock.inject(ownerCallback(82, approve, 102), ownerCallback(83, reject, 102), ownerCallback(84, approve, 102));
  await f.hub.pollOnce();
  assert.equal(f.store.getDecision(race.id)?.status, "approved");
  assert.equal(f.store.listDecisionEvents(race.id).length, 2);
  f.mock.inject(ownerCallback(82, approve, 102));
  await f.hub.pollOnce();
  assert.deepEqual(f.mock.requests.answerCallbackQuery.map(({ text }) => text),
    ["Action unavailable", "Recorded", "Action unavailable", "Action unavailable", "Action unavailable"]);
  assert.equal(f.store.listOperatorAudit({ action: "telegram_resolve" }).filter(({ outcome }) => outcome === "succeeded").length, 1);

  f.advance(6 * day);
  f.mock.inject(ownerText(80, "Still a duplicate"));
  await f.hub.pollOnce();
  assert.equal(f.mock.requests.getUpdates.at(-1)?.["offset"], undefined);
  assert.equal(((await f.inbox()).body["replies"] as TelegramReply[]).length, 1);
  f.advance(day);
  f.mock.inject(ownerText(80, "A new sequence"));
  await f.hub.pollOnce();
  assert.equal(((await f.inbox()).body["replies"] as TelegramReply[]).length, 1);
  assert.equal(((await f.inbox()).body["replies"] as TelegramReply[])[0]?.text, "A new sequence");
});

test("reply inbox is bounded, oldest first and private even for unlinked replies", async (t) => {
  const f = await trial(t);
  for (let batch = 0; batch < 4; batch++) {
    f.mock.inject(...Array.from({ length: 50 }, (_, index) => {
      const id = batch * 50 + index + 1;
      return ownerText(id, `Reply ${id}`);
    }));
    await f.hub.pollOnce();
  }
  f.mock.inject(ownerText(201, "Beyond capacity"), ownerText(202, "x".repeat(1001)));
  await f.hub.pollOnce();
  assert.equal(f.store.listOperatorAudit().some(({ reason }) => reason === "reply_capacity"), true);
  assert.equal(f.store.listOperatorAudit().some(({ reason }) => reason === "invalid_reply"), true);
  const { replies } = (await f.inbox()).body as { replies: TelegramReply[] };
  assert.equal(replies.length, 50);
  assert.deepEqual(replies.map(({ text }) => text), Array.from({ length: 50 }, (_, index) => `Reply ${index + 1}`));
  const oldest = replies[0];
  assert(oldest);
  assert.equal((await cli(f.hub.url, f.credentials.chief.file, ["ack", oldest.id])).code, 0);
  f.mock.inject(ownerText(203, "After acknowledgment"));
  await f.hub.pollOnce();
  f.advance(7 * day);
  assert.equal(((await f.inbox()).body["replies"] as TelegramReply[]).length, 0);
  assert.equal((await http(f.hub.url, {
    path: `${telegramRepliesPath}/${oldest.id}/ack`, token: f.credentials.chief.token, headers: ["Content-Length", "0"],
  })).status, 404);
});

test("429 retries honor global pause, use fresh claims and stop at the third attempt", async (t) => {
  const f = await trial(t);
  const decision = card(f.store);
  const submission = action(decision.id);
  const accepted = await f.submit(submission);
  const getStatus = () => f.store.listTelegramDeliveryStatuses().find(({ id }) => id === accepted.body["id"]);
  f.mock.script("sendMessage", botError(429, 21), botError(429, 1), botError(429, 1));
  assert(await f.hub.sendOnce());
  assert.equal(getStatus()?.state, "retry_wait");
  assert.equal(getStatus()?.nextAttemptAt, f.now() + 21_000);
  assert.equal((await f.submit(digest())).status, 202);
  await f.restart();
  f.advance(20_999);
  assert.equal(await f.hub.sendOnce(), false);
  f.advance(1);
  assert(await f.hub.sendOnce());
  assert.equal(getStatus()?.nextAttemptAt, f.now() + 30_000);
  f.advance(29_999);
  assert.equal(await f.hub.sendOnce(), false);
  f.advance(1);
  assert(await f.hub.sendOnce());
  assert.equal(getStatus()?.state, "failed");
  assert.equal(getStatus()?.attempts, 3);
  assert.equal(getStatus()?.reason, "rate_limited");
  assert.equal(await f.hub.sendOnce(), false);
  const sent = f.mock.requests.sendMessage;
  const deniedNonces = sent.slice(0, 3).flatMap(buttons);
  assert.equal(new Set(deniedNonces).size, 9);
  f.advance(30_000);
  assert(await f.hub.sendOnce());
  assert.equal(sent.length, 4);
  assert.deepEqual((await f.submit(submission)).body, { error: "delivery_unavailable", id: accepted.body["id"], state: "failed" });
  const refusedCli = await cli(f.hub.url, f.credentials.chief.file, ["submit"], submission);
  assert.equal(refusedCli.code, 1);
  assert.match(refusedCli.stderr, /HTTP 409/);

  const next = action(decision.id);
  assert.equal((await f.submit(next)).status, 202);
  f.mock.script("sendMessage", botError(429, 2));
  assert(await f.hub.sendOnce());
  const [inactive] = buttons(sent[4]);
  assert(inactive);
  f.advance(10_000);
  assert(await f.hub.sendOnce());
  const [active] = buttons(sent[5]);
  assert(active);
  assert.notEqual(inactive, active);
  f.mock.inject(ownerCallback(1, inactive, 105), ownerCallback(2, active, 105));
  await f.hub.pollOnce();
  assert.deepEqual(f.mock.requests.answerCallbackQuery.map(({ text }) => text), ["Action unavailable", "Recorded"]);
  assert.equal(f.store.getDecision(decision.id)?.status, "approved");
});

test("only validated permanent refusals fail and ambiguous responses never auto-resend", async (t) => {
  const f = await trial(t);
  await f.restart({ sendDeadlineMs: 1_000 });
  const requestBodies = Array.from({ length: 6 }, digest);
  f.mock.script("sendMessage", botError(500), botOk({ message_id: "invalid" }), botError(429, "invalid"),
    "hang", "disconnect", botError(403));
  for (const body of requestBodies) {
    assert.equal((await f.submit(body)).status, 202);
    assert(await f.hub.sendOnce());
  }
  assert.equal(f.mock.requests.sendMessage.length, 6);
  const statuses = f.store.listTelegramDeliveryStatuses();
  assert.equal(statuses.filter(({ state, reason }) => state === "delivery_unknown" && reason === "ambiguous_response").length, 5);
  assert.equal(statuses.filter(({ state, reason }) => state === "failed" && reason === "provider_refused").length, 1);
  for (const body of requestBodies) assert.equal((await f.submit(body)).status, 409);
  assert.equal(await f.hub.sendOnce(), false);
});

test("a failed connection before dispatch retries after 10 seconds and leaves the private hub available", async (t) => {
  const f = await trial(t);
  const unreachable = await startMockTelegramBotApi();
  await unreachable.close();
  await f.restart({ botApiBaseUrl: unreachable.url });
  const socketPath = join(directory(t), "hub.sock");
  const api = await startPlatformApiServer({ store: f.store, socketPath, env: {} });
  try {
    const operator = new PlatformApiClient(socketPath);
    assert.equal(api.telegramUrl, undefined);
    const payload = digest();
    const receipt = await f.submit(payload);
    assert.equal(receipt.status, 202);
    assert(await f.hub.sendOnce());
    const { deliveries } = await operator.request<{ deliveries: ReturnType<PlatformStore["listTelegramDeliveryStatuses"]> }>(
      "GET", "/v1/operator/telegram/deliveries");
    assert.equal(deliveries[0]?.state, "retry_wait");
    assert.equal(deliveries[0]?.reason, "connection_failed");
    assert.equal(deliveries[0]?.nextAttemptAt, f.now() + 10_000);
    assert.deepEqual(await operator.request("GET", "/v1/health"), { ok: true });
    const localDecision = await operator.request<{ id: string }>("POST", "/v1/decisions", {
      title: "Private operator test", authority: "owner", category: "owner_action", urgency: "digest",
      recommendation: "Record the local result", requestedBy: "fixture-manager",
    });
    assert.equal(f.store.getDecision(localDecision.id)?.status, "pending");
    f.advance(9_999);
    assert.equal(await f.hub.sendOnce(), false);
    f.advance(1);
  } finally { await api.close(); }
  // The mock endpoint can move while the synthetic bot and owner binding stay the same.
  await f.restart();
  assert(await f.hub.sendOnce());
  assert.equal(f.store.listTelegramDeliveryStatuses()[0]?.state, "sent");
});

test("a crash after the mock accepts a send leaves an inspectable unknown result and inactive buttons", async (t) => {
  const f = await trial(t);
  const decision = card(f.store);
  const submission = action(decision.id);
  const accepted = await f.submit(submission);
  assert.equal(accepted.status, 202);
  const db = new DatabaseSync(f.path);
  try {
    db.exec(`CREATE TRIGGER rollback_fixture_send BEFORE UPDATE OF state ON telegram_delivery WHEN NEW.state = 'sent'
      BEGIN SELECT RAISE(ABORT, 'fixture commit interrupted'); END;`);
    await assert.rejects(f.hub.sendOnce(), /fixture commit interrupted/);
    assert.equal(f.store.listTelegramDeliveryStatuses()[0]?.state, "sending");
    db.exec("DROP TRIGGER rollback_fixture_send");
  } finally { db.close(); }
  await f.restart();
  assert.equal(f.store.listTelegramDeliveryStatuses()[0]?.state, "delivery_unknown");
  assert.equal(f.store.listTelegramDeliveryStatuses()[0]?.reason, "interrupted_send");
  assert.deepEqual((await f.submit(submission)).body, { id: accepted.body["id"], state: "delivery_unknown", error: "delivery_unavailable" });
  assert.equal(await f.hub.sendOnce(), false);
  assert.equal(f.mock.requests.sendMessage.length, 1);
  const [nonce] = buttons(f.mock.requests.sendMessage[0]);
  assert(nonce);
  f.mock.inject(ownerCallback(1, nonce, 100));
  await f.hub.pollOnce();
  assert.equal(f.mock.requests.answerCallbackQuery[0]?.["text"], "Action unavailable");
  assert.equal(f.store.getDecision(decision.id)?.status, "pending");
});

test("poll failures preserve the durable offset, and changing the bot binding clears it and invalidates deliveries", async (t) => {
  const f = await trial(t);
  f.mock.inject(ownerText(7, "Initial reply"));
  await f.hub.pollOnce();
  const queued = await f.submit(digest());
  assert.equal(queued.status, 202);
  f.mock.script("getUpdates", { status: 200, body: { ok: true, result: "bad" } },
    botError(429, 45), botError(500), { status: 200, body: { ok: "true", result: [] } });
  assert.equal(await f.hub.pollOnce(), 10_000);
  assert.equal(await f.hub.pollOnce(), 45_000);
  assert.equal(await f.hub.pollOnce(), 60_000);
  assert.equal(await f.hub.pollOnce(), 60_000);
  assert.deepEqual(f.mock.requests.getUpdates.slice(1).map((r) => r["offset"]), [8, 8, 8, 8]);

  await f.restart();
  f.mock.inject({ update_id: 8, message: null }, ownerText(9, "New reply"));
  assert.equal(await f.hub.pollOnce(), 250);
  assert.equal(f.mock.requests.getUpdates.at(-1)?.["offset"], 8);
  await f.hub.pollOnce();
  assert.equal(f.mock.requests.getUpdates.at(-1)?.["offset"], 10);

  await f.restart({ owner: { chatId: fixtureOwner.chatId, userId: fixtureOwner.userId + 1 } });
  assert.equal(await f.hub.sendOnce(), false);
  assert.equal(f.store.listTelegramDeliveryStatuses()[0]?.reason, "binding_changed");
  assert.deepEqual((await f.inbox()).body, { replies: [] });
  await f.hub.pollOnce();
  assert.equal(f.mock.requests.getUpdates.at(-1)?.["offset"], undefined);
});

test("a callback audit failure rolls back the card, nonce and cursor together", async (t) => {
  const f = await trial(t);
  const decision = card(f.store);
  assert.equal((await f.submit(action(decision.id))).status, 202);
  assert(await f.hub.sendOnce());
  const [nonce] = buttons(f.mock.requests.sendMessage[0]);
  assert(nonce);
  const update = ownerCallback(11, nonce, 100);
  const db = new DatabaseSync(f.path);
  try {
    db.exec(`CREATE TRIGGER rollback_fixture_answer BEFORE INSERT ON operator_audit_log WHEN NEW.action = 'telegram_resolve'
      BEGIN SELECT RAISE(ABORT, 'fixture resolution interrupted'); END;`);
    f.mock.inject(update);
    assert.equal(await f.hub.pollOnce(), 10_000);
    assert.equal(f.store.getDecision(decision.id)?.status, "pending");
    assert.equal(f.store.listDecisionEvents(decision.id).length, 1);
    assert.deepEqual(f.mock.requests.answerCallbackQuery, []);
    db.exec("DROP TRIGGER rollback_fixture_answer");
  } finally { db.close(); }

  await f.restart();
  f.mock.inject(update);
  assert.equal(await f.hub.pollOnce(), 250);
  assert.equal(f.mock.requests.getUpdates.at(-1)?.["offset"], undefined);
  assert.equal(f.store.getDecision(decision.id)?.status, "approved");
  assert.deepEqual(f.mock.requests.answerCallbackQuery, [{ callback_query_id: "callback-11", text: "Recorded" }]);
  await f.hub.pollOnce();
  assert.equal(f.mock.requests.getUpdates.at(-1)?.["offset"], 12);
});
