import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { createHttpToken } from "./http-tokens.ts";
import { PlatformStore } from "./store.ts";
import { appendWbMsgDecision, type WbMsgDecisionRecord } from "./wb-msg-decisions.ts";
import { readNativeWbMsgDecisionPage } from "./wb-msg-source.ts";

const source = { hostId: "fixture-host", environmentId: "fixture-env" };
const sender = "fixture-thread-12ab34cd";
const recipient = "fixture-recipient";
const firstAt = "2026-12-06T00:00:00.000Z";
const lastAt = "2026-12-07T00:00:00.000Z";
const wbMsgId = `${sender.slice(-8)}:9`;
const re = `${sender.slice(-8)}:8`;
const footer = `-- WB_MSG kind=decision id=${wbMsgId} re=${re} sent=2026-12-06T00:00Z from=${source.environmentId}/${sender} to=${source.environmentId}/${recipient}`;

test("the host-local backfill pages over retained deliveries and uses T3 sender context", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-wb-source-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "projection.sqlite");
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const lanes = [
    { id: "source-lane", slug: "fixture-source", role: "chief_pm", ownerHost: source.hostId,
      ownerEnvId: source.environmentId, ownerThreadId: sender },
    { id: "target-lane", slug: "fixture-target", role: "lane", ownerHost: source.hostId,
      ownerEnvId: source.environmentId, ownerThreadId: recipient },
  ] as const;
  assert.equal(readNativeWbMsgDecisionPage(path, source, lanes).coverage, null);
  db.exec(`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, role TEXT,
    streaming INTEGER, created_at TEXT, payload_json TEXT)`);
  const statement = db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, 'user', 0, ?, ?)");
  const insert = (id: string, at: string, text: string, payload = {}, target = recipient) => {
    statement.run(id, target, at, JSON.stringify({ createdBy: "agent", creationSource: "mcp", senderThreadId: sender, text, ...payload }));
  };
  insert("a", firstAt, "\nReview [plan](https://example.test/path)\u0007 token=value\n\nowner:7654abcd 04:35Z\n\n" + footer);
  insert("b", firstAt, "Body\n\n" + footer, { senderThreadId: "unregistered-thread" });
  insert("c", firstAt, "Body\n\n" + footer, { createdBy: "user" });
  const otherThread = "fixture-thread-8765abcd";
  insert("d", lastAt, "A changed title\n\n" + footer.replace(wbMsgId, `${otherThread.slice(-8)}:9`), {}, "unknown-target");
  insert("e", lastAt, "Quoted footer\n\n> " + footer);
  insert("f", lastAt, "Linked sender with the same bare thread ID\n\n" + footer, { linkedSender: {} });

  const first = readNativeWbMsgDecisionPage(path, source, lanes, undefined, 2);
  assert.deepEqual(first.coverage, { firstAt, lastAt });
  assert.equal(first.droppedSenders, 1);
  assert.deepEqual(first.records, [{
    sourceHostId: source.hostId, sourceMessageId: "a", createdAt: firstAt,
    senderLaneId: "source-lane", recipientLaneId: "target-lane", authority: "chief_pm",
    title: "Review plan [redacted]", wbMsgId, wbMsgIdMismatch: false,
    re, sent: "2026-12-06T00:00Z", from: `${source.environmentId}/${sender}`,
    to: `${source.environmentId}/${recipient}`, ownerCitation: "owner:7654abcd 04:35Z", citationVerified: false,
  }]);
  const next = readNativeWbMsgDecisionPage(path, source, lanes, first.cursor, 2);
  assert.equal(next.droppedSenders, 1);
  assert.deepEqual(next.records.map(({ sourceMessageId, wbMsgIdMismatch, wbMsgId, recipientLaneId }) =>
    [sourceMessageId, wbMsgIdMismatch, wbMsgId, recipientLaneId]), [["d", true, null, null]]);
  const last = readNativeWbMsgDecisionPage(path, source, lanes, next.cursor);
  assert.deepEqual(last.records, []);
  assert.equal(last.droppedSenders, 1);
  assert.deepEqual(last.cursor, { createdAt: lastAt, messageId: "f" });
  assert.equal(readNativeWbMsgDecisionPage(path, { ...source, environmentId: "other-env" }, lanes).droppedSenders, 5);

  const beforeBackfill = "2026-12-03T23:59:59.000Z";
  insert("old", beforeBackfill, "Outside backfill\n\n" + footer);
  const reread = readNativeWbMsgDecisionPage(path, source, lanes);
  assert.deepEqual(reread.coverage, { firstAt: beforeBackfill, lastAt });
  assert.deepEqual(reread.records.map(({ sourceMessageId }) => sourceMessageId), ["a", "d"]);
});

test("WB_MSG deliveries are immutable and only appear on the opted-in authenticated read", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-wb-store-"));
  const path = join(directory, "platform.sqlite");
  const store = PlatformStore.open(path);
  const db = new DatabaseSync(path);
  const lane = store.createLane({ slug: "fixture-source", name: "Source" });
  const target = store.createLane({ slug: "fixture-target", name: "Target" });
  const manual = store.createDecision({ authority: "owner", category: "release", urgency: "digest",
    title: "Manual decision", recommendation: "Review", requestedBy: "fixture" });
  const record: WbMsgDecisionRecord = {
    sourceHostId: source.hostId, sourceMessageId: manual.id, createdAt: firstAt,
    senderLaneId: lane.id, recipientLaneId: target.id, authority: "chief_pm", title: "Observed decision",
    wbMsgId, wbMsgIdMismatch: false, re: null, from: null, to: null, sent: null,
    ownerCitation: "audit_01234567-abcd-4321-abcd-0123456789ab", citationVerified: true,
  };
  assert.equal(appendWbMsgDecision(db, record), true);
  assert.equal(appendWbMsgDecision(db, { ...record, title: "Ignored duplicate" }), false);
  assert.equal(appendWbMsgDecision(db, { ...record, sourceHostId: "second-host", recipientLaneId: null }), true);
  assert(store.listWbMsgDecisions().every((copy) => !copy.conflict && !copy.citationVerified));
  assert.equal(appendWbMsgDecision(db, { ...record, sourceMessageId: "copy", title: "Conflicting copy" }), true);
  assert(store.listWbMsgDecisions().every((copy) => copy.conflict));
  assert.equal(db.prepare(`SELECT count(*) AS count FROM (
    SELECT sender_lane_id, wb_msg_id FROM wb_msg_decision GROUP BY sender_lane_id, wb_msg_id
  )`).get()?.["count"], 1);
  for (const sql of ["UPDATE wb_msg_decision SET title = 'Changed'", "DELETE FROM wb_msg_decision",
    "INSERT OR REPLACE INTO wb_msg_decision SELECT * FROM wb_msg_decision"]) {
    assert.throws(() => db.exec(sql), /append-only/);
  }

  const socketPath = join(directory, "platform.sock");
  const tokens = join(directory, "tokens.json");
  const tokenFile = join(directory, "read.token");
  writeFileSync(tokenFile, createHttpToken(tokens, "fixture-client", "read").token, { mode: 0o600 });
  const server = await startPlatformApiServer({ store, socketPath, httpListen: "127.0.0.1:0", httpTokensFile: tokens,
    env: { XDG_STATE_HOME: directory, XDG_RUNTIME_DIR: directory } });
  t.after(async () => {
    await server.close();
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  assert(server.httpUrl);
  const client = new PlatformApiClient(socketPath, { apiUrl: server.httpUrl, tokenFile });
  assert.equal((await fetch(`${server.httpUrl}/v1/decisions?source=wb_msg`)).status, 401);
  assert.deepEqual(await client.request("GET", "/v1/decisions"), [manual]);
  assert.deepEqual(await client.request("GET", "/v1/decisions?source=manual&authority=owner&status=pending"), [manual]);
  assert.deepEqual(await client.request("GET", `/v1/decisions/${manual.id}`), manual);
  assert.deepEqual(await client.request("GET", "/v1/decisions?source=wb_msg"), store.listWbMsgDecisions());
  assert.deepEqual(await client.request("GET", `/v1/decisions?source=wb_msg&laneId=${target.id}&limit=1`),
    store.listWbMsgDecisions({ laneId: target.id, limit: 1 }));
  assert.deepEqual(await client.request("GET", "/v1/decisions?source=wb_msg&authority=owner"), []);
  assert.deepEqual(await client.request("GET", "/v1/decisions?source=wb_msg&status=pending"), []);
  await assert.rejects(client.request("GET", "/v1/decisions?source=unknown"), { status: 400 });
});
