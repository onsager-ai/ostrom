import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  extractCheckpointSummaryEta, hasWbMsgFooterLine, validateCheckpointEvidence, validateCheckpointRefId,
  validateCheckpointSenderIdentity,
} from "./checkpoint-validation.ts";
import { PlatformForbiddenError, PlatformValidationError } from "./errors.ts";
import { PlatformStore } from "./store.ts";
import type { AddCheckpointInput } from "./types.ts";

const eta = "2026-12-09T10:00Z";
const syntheticRef = (ordinal: string) => ["a1b2c3d4", ordinal].join(":");

test("checkpoint summaries recognize explicit and standalone UTC ETAs", () => {
  for (const summary of [`Ready. eta : ${eta}!`, `Expected by ${eta}.`]) {
    assert.deepEqual(extractCheckpointSummaryEta(summary), { status: "valid", eta });
  }
  const precise = "2026-12-09T10:00:02.123Z";
  assert.deepEqual(extractCheckpointSummaryEta(`ETA: ${precise}`), { status: "valid", eta: precise });
  for (const summary of ["ETA:", "ETA: 2026-12-09T10:00+08:00", "ETA: 2026-02-30T10:00Z",
    "Expected by 2026-02-30T10:00Z", `ETA: ${eta} and ETA: ${eta}`]) {
    assert.equal(extractCheckpointSummaryEta(summary).status, "invalid", summary);
  }
  assert.deepEqual(extractCheckpointSummaryEta(`From ${eta} to ${precise}`), { status: "none" });
  assert.deepEqual(extractCheckpointSummaryEta("Ready tomorrow"), { status: "none" });
  assert.equal(hasWbMsgFooterLine("Ready\r\n\t-- WB_MSG re=none"), true);
  assert.equal(hasWbMsgFooterLine("Ready -- WB_MSG is in the middle of a line"), false);
});

test("checkpoint references accept surrounding spaces and validate WB_MSG ordinals", () => {
  assert.equal(validateCheckpointRefId(undefined), null);
  assert.equal(validateCheckpointRefId(" \t "), null);
  assert.equal(validateCheckpointRefId(` ${syntheticRef("42")} `), syntheticRef("42"));
  for (const ref of [null, "none", "NONE", syntheticRef("0"), syntheticRef("abc"), syntheticRef("01"),
    "run: 12", "run:12\n", "run:\u000012", "-- WB_MSG re=none", "x".repeat(121)]) {
    assert.throws(() => validateCheckpointRefId(ref), PlatformValidationError);
  }
});

test("checkpoint evidence validates JSON, structured fields, and byte limits", () => {
  assert.deepEqual(validateCheckpointEvidence(undefined), { encoded: null, eta: null });
  const evidence = { eta, re: syntheticRef("42"), wbMsgId: "run:12", sha256: "aB".repeat(32) };
  assert.deepEqual(validateCheckpointEvidence(evidence), { encoded: JSON.stringify(evidence), eta });
  const exactly16KiB = { log: "é".repeat(8187) };
  assert.equal(Buffer.byteLength(validateCheckpointEvidence(exactly16KiB).encoded!), 16_384);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  for (const invalid of [null, [], "log", 1, Infinity, new Date(), circular, { nested: [NaN] },
    { nested: { value: undefined } }, { log: exactly16KiB.log + "é" }, { eta: 123 }, { eta: "2026-02-30T10:00Z" },
    { re: "" }, { re: "NONE" }, { re: " run:12" }, { wbMsgId: syntheticRef("0") }, { wbMsgId: "run:\u000012" },
    { sha256: "z".repeat(64) }]) {
    assert.throws(() => validateCheckpointEvidence(invalid), PlatformValidationError);
  }
});

test("checkpoint sender identity rejects malformed, delegated, and mismatched callers", () => {
  validateCheckpointSenderIdentity("thread-1", "env-1");
  validateCheckpointSenderIdentity("env-1/thread-1", "env-1");
  for (const caller of [null, "", " thread-1", "thread-1 ", "thread 1", "thread\u007f1", "/thread-1", "env-1/"]) {
    assert.throws(() => validateCheckpointSenderIdentity(caller), PlatformValidationError);
  }
  for (const caller of ["thread:delegated-task:abc", "env-1/thread:delegated-task:abc"]) {
    assert.throws(() => validateCheckpointSenderIdentity(caller), (error: unknown) =>
      error instanceof PlatformForbiddenError && error.message === "delegated worker threads cannot write lane checkpoints");
  }
  assert.throws(() => validateCheckpointSenderIdentity("env-2/thread-1", "env-1"), PlatformForbiddenError);
});

test("checkpoint store rejects writes before inserting and appends valid checkpoints", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "checkpoint-validation-"));
  const path = join(directory, "platform.sqlite");
  const store = PlatformStore.open(path);
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  for (const [slug, externalRef] of [
    ["first", "env-1/thread-1"], ["second", "env-1/thread-2"],
    ["worker", "env-1/thread:delegated-task:abc"], ["nested", "env-1/env-2/thread-3"],
  ] as const) {
    const owner = store.upsertAgent({
      id: `${slug}-owner`, externalRef, role: "manager", hostId: "test-host", connectorKind: "t3",
      label: "Fixture manager", status: "active",
    });
    store.createLane({ slug, name: slug, ownerAgentId: owner.id });
  }

  const ready = { kind: "status", summary: "Ready" } as const;
  for (const caller of ["unknown", "env-2/thread-1", "env-2/thread-3",
    "thread:delegated-task:abc", "env-1/thread:delegated-task:abc"]) {
    assert.throws(() => store.addCheckpointAsOwner(caller, ready), PlatformForbiddenError, caller);
  }
  assert.throws(() => store.addCheckpointAsOwner("thread-1", { ...ready, laneSlug: "second" }), PlatformForbiddenError);
  for (const caller of [" thread-1", "thread 1"]) {
    assert.throws(() => store.addCheckpointAsOwner(caller, ready), PlatformValidationError);
  }
  const invalidInputs: AddCheckpointInput[] = [
    { ...ready, summary: "Ready\n  -- WB_MSG re=none" }, { ...ready, summary: "Ready\u000b" },
    { ...ready, summary: "x".repeat(1001) }, { ...ready, summary: "ETA: 2026-02-30T10:00Z" },
    { ...ready, summary: "ETA: 2026-12-09T10:00+08:00" }, { ...ready, summary: `ETA: ${eta} ETA: ${eta}` },
    { kind: "eta", summary: "Tomorrow" }, { kind: "eta", summary: "ETA: tomorrow", evidence: { eta } },
    { ...ready, refId: "NONE" }, { ...ready, refId: syntheticRef("0") }, { ...ready, refId: "run:\u000112" },
    { ...ready, evidence: [] }, { ...ready, evidence: Infinity }, { ...ready, evidence: { sha256: "bad" } },
    { ...ready, evidence: { log: "é".repeat(8192) } },
  ];
  for (const input of invalidInputs) {
    assert.throws(() => store.addCheckpointAsOwner("thread-1", input), PlatformValidationError);
  }
  const countRows = () => db.prepare("SELECT count(*) AS count FROM lane_checkpoints").get()?.["count"];
  assert.equal(countRows(), 0);

  const writes: AddCheckpointInput[] = [
    { kind: "status", summary: " Ready ", refId: ` ${syntheticRef("42")} ` },
    { kind: "shipped", summary: "Merged", refId: "https://example.com/repos/sample/pull/42" },
    { kind: "eta", summary: "Next update", evidence: { eta }, refId: "run:12" },
    { kind: "eta", summary: `ETA: ${eta}` },
    { kind: "blocked", summary: "Waiting for review" },
    { kind: "ack", summary: "Seen", refId: " " },
  ];
  for (const input of writes) {
    const checkpoint = store.addCheckpointAsOwner("env-1/thread-1", { ...input, laneSlug: "first" });
    assert.equal(checkpoint.actorThread, "env-1/thread-1");
    assert.equal(checkpoint.laneSlug, "first");
    assert.equal(checkpoint.kind, input.kind);
    assert.equal(checkpoint.summary, input.summary.trim());
    assert.equal(checkpoint.refId, input.refId?.trim() || null);
    assert.deepEqual(checkpoint.evidence, input.evidence ?? null);
  }
  assert.equal(countRows(), writes.length);
});
