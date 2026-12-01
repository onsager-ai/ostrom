import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { readNativeT3OwnerInteractions } from "./owner-interactions.ts";

test("native T3 owner interaction collection returns daily history and the latest 35 days of hourly counts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-native-t3-"));
  const path = join(dir, "statev2.sqlite");
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE orchestration_v2_projection_messages (role TEXT, created_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runtime_requests (kind TEXT, status TEXT, resolved_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (type TEXT, payload_json TEXT)`);
  const old = "2026-10-20T00:00:00.000Z";
  const early = "2026-11-26T00:00:00.000Z";
  const first = "2026-11-27T12:00:00.000Z";
  const second = "2026-11-28T08:00:00.000Z";
  const last = "2026-11-29T00:00:00.000Z";
  const message = db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?)");
  const typed = { createdBy: "user", creationSource: "web", body: "message fixture" };
  message.run("user", old, JSON.stringify(typed));
  message.run("user", first, JSON.stringify(typed));
  for (const source of ["mobile", "desktop"]) message.run("user", second, JSON.stringify({ ...typed, creationSource: source }));
  message.run("user", "2026-11-28T15:00:00.000Z", JSON.stringify(typed));
  for (const [role, payload] of [
    ["assistant", typed], ["user", { ...typed, createdBy: "agent" }], ["user", { ...typed, creationSource: "api" }],
    ["user", { ...typed, notification: {} }], ["user", { ...typed, notification: null }],
  ] as const) message.run(role, early, JSON.stringify(payload));
  message.run("user", null, JSON.stringify(typed));

  const request = db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, ?)");
  request.run("user_input", "resolved", second, '{"answers":{"choice":"fixture"}}');
  request.run("approval", "resolved", early, '{"answers":{}}');
  request.run("user_input", "pending", early, '{"answers":{}}');
  request.run("user_input", "resolved", early, '{"answers":[]}');
  request.run("user_input", "resolved", early, '{}');
  request.run("user_input", "resolved", null, '{"answers":{}}');

  const item = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?)");
  item.run("secret_request", JSON.stringify({ startedAt: first, completedAt: last, secretStatus: "saved", value: "placeholder" }));
  item.run("secret_request", JSON.stringify({ startedAt: second, completedAt: second, secretStatus: "cancelled" }));
  item.run("secret_request", JSON.stringify({ startedAt: second }));
  item.run("other", JSON.stringify({ startedAt: early, completedAt: early, secretStatus: "saved" }));
  const { hours, ...rollup } = readNativeT3OwnerInteractions(path, "local", new Date("2026-11-29T01:10:00Z"));
  assert.deepEqual(rollup, {
    hostId: "local", coverageStartAt: old, latestInteractionAt: last, days: [
      { day: "2026-10-20", typedMessages: 1, cardAnswers: 0, secretPrompts: 0, secretSaved: 0 },
      { day: "2026-11-27", typedMessages: 1, cardAnswers: 0, secretPrompts: 1, secretSaved: 0 },
      { day: "2026-11-28", typedMessages: 3, cardAnswers: 1, secretPrompts: 2, secretSaved: 0 },
      { day: "2026-11-29", typedMessages: 0, cardAnswers: 0, secretPrompts: 0, secretSaved: 1 },
    ],
  });
  assert(hours);
  assert.equal(hours.length, 35 * 24);
  assert.equal(hours[0]?.hourUtc, "2026-10-25T02");
  assert.deepEqual(hours.at(-1), { hourUtc: "2026-11-29T01", typedMessages: 0, cardAnswers: 0, secretPrompts: 0, secretSaved: 0 });
  assert.deepEqual(hours.filter(({ typedMessages, cardAnswers, secretPrompts, secretSaved }) => typedMessages + cardAnswers + secretPrompts + secretSaved), [
    { hourUtc: "2026-11-27T12", typedMessages: 1, cardAnswers: 0, secretPrompts: 1, secretSaved: 0 },
    { hourUtc: "2026-11-28T08", typedMessages: 2, cardAnswers: 1, secretPrompts: 2, secretSaved: 0 },
    { hourUtc: "2026-11-28T15", typedMessages: 1, cardAnswers: 0, secretPrompts: 0, secretSaved: 0 },
    { hourUtc: "2026-11-29T00", typedMessages: 0, cardAnswers: 0, secretPrompts: 0, secretSaved: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify({ rollup, hours }), /message fixture|choice|placeholder/);
});
