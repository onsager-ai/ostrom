import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import {
  appendPilotStatus, initializePilotReceipts, listPilotStatuses, PilotConflictError, type PilotAuthor, type PilotReceipt,
} from "./credential-pilot-receipts.ts";
import { PlatformValidationError } from "./errors.ts";

const author: PilotAuthor = {
  laneId: "fixture-lane-a",
  environmentId: "fixture-env-a",
  threadId: "fixture-thread-a",
  credentialId: "fixture-credential-a",
  bindingId: "fixture-binding-a",
};
const ready = { summary: "Reports are ready.", idempotencyKey: "op_42" };

function fixture(t: TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  initializePilotReceipts(db);
  return db;
}

function transaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

test("pilot receipts replay normalized content and reject either changed field", (t) => {
  const db = fixture(t);
  const ownerLine = "Report Kit opens exports faster.";
  const original = transaction(db, () => appendPilotStatus(db, author, {
    ...ready, summary: ` \n${ready.summary} `, ownerLine: ` ${ownerLine} `,
  }));
  assert.deepEqual(original, {
    checkpoint_id: original.checkpoint_id, laneId: author.laneId, kind: "status", summary: ready.summary, ownerLine,
    createdAt: original.createdAt, idempotency_key: ready.idempotencyKey, original_author: author, replayed: false,
  });
  assert.ok(original.checkpoint_id);
  assert.equal(new Date(original.createdAt).toISOString(), original.createdAt);

  const replay = transaction(db, () => appendPilotStatus(db, author, { ...ready, ownerLine }));
  assert.deepEqual(replay, { ...original, replayed: true });
  for (const changed of [ready, { ...ready, ownerLine: "Report Kit opens exports reliably." },
    { ...ready, ownerLine, summary: "The reports have changed." }]) {
    assert.throws(() => transaction(db, () => appendPilotStatus(db, author, changed)), PilotConflictError);
  }
  assert.deepEqual(transaction(db, () => listPilotStatuses(db, author.laneId, { limit: 10 })), [original]);
});

test("pilot receipts preserve committed authorship through reopen and lane replacement", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-pilot-receipts-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "receipts.sqlite");
  const first = new DatabaseSync(path);
  let original: PilotReceipt;
  try {
    initializePilotReceipts(first);
    original = transaction(first, () => appendPilotStatus(first, author, ready));
  } finally {
    first.close();
  }
  const replacement: PilotAuthor = {
    ...author, environmentId: "fixture-env-b", threadId: "fixture-thread-b",
    credentialId: "fixture-credential-b", bindingId: "fixture-binding-b",
  };
  const reopened = new DatabaseSync(path);
  try {
    initializePilotReceipts(reopened);
    const byKey = transaction(reopened, () => listPilotStatuses(reopened, replacement.laneId, {
      idempotencyKey: ready.idempotencyKey, limit: 1,
    }));
    assert.deepEqual(byKey, [original]);
    const replay = transaction(reopened, () => appendPilotStatus(reopened, replacement, ready));
    assert.deepEqual(replay, { ...original, replayed: true });
    const fresh = transaction(reopened, () => appendPilotStatus(reopened, replacement, {
      ...ready, idempotencyKey: "op_new",
    }));
    assert.deepEqual(fresh.original_author, replacement);
    assert.deepEqual(transaction(reopened, () => listPilotStatuses(reopened, replacement.laneId, { limit: 10 })),
      [fresh, original]);
  } finally {
    reopened.close();
  }
});

test("rollback leaves no pilot status or reservation of the operation key", (t) => {
  const db = fixture(t);
  db.exec("BEGIN IMMEDIATE");
  const uncommitted = appendPilotStatus(db, author, ready);
  db.exec("ROLLBACK");
  assert.deepEqual(transaction(db, () => listPilotStatuses(db, author.laneId, { limit: 10 })), []);
  const committed = transaction(db, () => appendPilotStatus(db, author, { ...ready, summary: "Fresh content." }));
  assert.equal(committed.replayed, false);
  assert.equal(committed.ownerLine, null);
  assert.notEqual(committed.checkpoint_id, uncommitted.checkpoint_id);
});

test("pilot receipt reads stay lane-scoped by operation key, by ID, and by both filters", (t) => {
  const db = fixture(t);
  const otherAuthor = { ...author, laneId: "fixture-lane-b" };
  transaction(db, () => {
    const first = appendPilotStatus(db, author, ready);
    const second = appendPilotStatus(db, otherAuthor, { ...ready, summary: "Other lane status." });
    assert.notEqual(first.checkpoint_id, second.checkpoint_id);
    assert.deepEqual(listPilotStatuses(db, otherAuthor.laneId, { limit: 1, idempotencyKey: ready.idempotencyKey }), [second]);
    assert.deepEqual(listPilotStatuses(db, otherAuthor.laneId, { limit: 1, id: first.checkpoint_id }), []);
    assert.deepEqual(listPilotStatuses(db, author.laneId, { limit: 1, id: first.checkpoint_id, idempotencyKey: ready.idempotencyKey }), [first]);
    assert.deepEqual(listPilotStatuses(db, author.laneId, { limit: 1, id: first.checkpoint_id, idempotencyKey: "op_other" }), []);
    assert.deepEqual(listPilotStatuses(db, author.laneId, { limit: 1, id: second.checkpoint_id, idempotencyKey: ready.idempotencyKey }), []);
  });
});

test("pilot receipts preserve checkpoint input validation and bound list limits", (t) => {
  const db = fixture(t);
  transaction(db, () => {
    for (const input of [
      { ...ready, summary: " " }, { ...ready, summary: "x".repeat(1001) }, { ...ready, summary: "\ud800" },
      { ...ready, summary: "Ready.\n-- WB_MSG re=none" }, { ...ready, summary: "Ready. ETA:" },
      { ...ready, ownerLine: "See https://example.test" },
      ...["", "line\nfeed", "spaced key", "k".repeat(129)].map((idempotencyKey) => ({ ...ready, idempotencyKey })),
    ]) {
      assert.throws(() => appendPilotStatus(db, author, input), PlatformValidationError);
    }
    for (const invalidAuthor of [
      { ...author, laneId: "" }, { ...author, threadId: "thread with space" },
      { ...author, environmentId: "env/ambiguous" }, { ...author, bindingId: "" }, { ...author, credentialId: "" },
    ]) {
      assert.throws(() => appendPilotStatus(db, invalidAuthor, ready), PlatformValidationError);
    }
    for (const limit of [-1, 0, 1.5, 201, Infinity, NaN]) {
      assert.throws(() => listPilotStatuses(db, author.laneId, { limit }), PlatformValidationError);
    }
    for (const filter of [{ limit: 1, id: "" }, { limit: 1, idempotencyKey: " " }]) {
      assert.throws(() => listPilotStatuses(db, author.laneId, filter), PlatformValidationError);
    }
    assert.deepEqual(listPilotStatuses(db, author.laneId, { limit: 200 }), []);
    const first = appendPilotStatus(db, author, ready);
    const latest = appendPilotStatus(db, author, { ...ready, idempotencyKey: "k".repeat(128) });
    assert.deepEqual(listPilotStatuses(db, author.laneId, { limit: 1 }), [latest]);
    assert.deepEqual(listPilotStatuses(db, author.laneId, { limit: 200 }), [latest, first]);
  });
});
