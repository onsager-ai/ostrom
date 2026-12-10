import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { apiError, dispatchPlatformRequest } from "./api.ts";
import {
  extractCheckpointSummaryEta, hasWbMsgFooterLine, readableCheckpointPrTitle, validateCheckpointEvidence, validateCheckpointRefId,
  validateCheckpointSenderIdentity, validateCheckpointWriteInput,
} from "./checkpoint-validation.ts";
import { PlatformForbiddenError, PlatformValidationError } from "./errors.ts";
import { PlatformStore } from "./store.ts";
import type { AddCheckpointInput } from "./types.ts";

const eta = "2026-12-09T10:00Z";
const syntheticRef = (ordinal: string) => ["a1b2c3d4", ordinal].join(":");
const ready = { kind: "status", summary: "Ready" } as const;
const invalidEtas = [
  "2026-12-09T10:00:00Z", "2026-12-09T10:00:00.000Z",
  "2026-12-09T10:00+08:00", "2026-02-30T10:00Z",
];

test("checkpoint summaries recognize one explicit minute-precision UTC ETA", () => {
  assert.deepEqual(extractCheckpointSummaryEta(`Ready. eta : ${eta}!`), { status: "valid", eta });
  for (const summary of ["ETA:", ...invalidEtas.map((value) => `ETA: ${value}`),
    `ETA: ${eta} and ETA: ${eta}`, `ETA: ${eta}!!`]) {
    assert.equal(extractCheckpointSummaryEta(summary).status, "invalid", summary);
  }
  assert.deepEqual(extractCheckpointSummaryEta(`Ready by ${eta}`), { status: "none" });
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
    { nested: { value: undefined } }, { log: exactly16KiB.log + "é" }, { eta: 123 },
    ...invalidEtas.map((value) => ({ eta: value })), { eta: ` ${eta}` },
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

test("new shipped checkpoints require one readable owner line", () => {
  const input = { kind: "shipped", summary: "Merged endpoint fix" } as const;
  assert.throws(() => validateCheckpointWriteInput("thread-1", input), /--owner-line.*15 words.*naming the product/);
  for (const ownerLine of [" ", "Release Kit saves reports.\nExports open faster.",
    "Release Kit saves reports.\u2028Exports open faster.", "Release Kit saves reports. Exports open faster.",
    "Release Kit saves reports. exports open faster.",
    "Release Kit landed abcdef123.", "Release Kit finished work with run:12.",
    "Release Kit fixed ITEM-45.", "Release Kit shipped https://example.test.",
    "Release Kit shipped BA1 M4.", "Release Kit implemented Coase 3406 option A.",
    "Release Kit now makes its reports available to every person who has an account and asks for access."]) {
    assert.throws(() => validateCheckpointWriteInput("thread-1", { ...input, ownerLine }), /plain sentence/, ownerLine);
  }
  assert.equal(validateCheckpointWriteInput("thread-1", {
    ...input, ownerLine: " Release Kit: reports open faster; large exports still take longer. ",
  }).ownerLine, "Release Kit: reports open faster; large exports still take longer.");
  assert.equal(validateCheckpointWriteInput("thread-1", ready).ownerLine, null);
});

test("legacy pull request titles suppress internal references and keep plain wording", () => {
  for (const title of ["Finish BA1 M4 (#5)", "Implement Coase 3406 option A (#6)"]) {
    assert.equal(readableCheckpointPrTitle(title), null, title);
  }
  assert.equal(readableCheckpointPrTitle("Support M4 Macs and improve exports (#7)"), "Support M4 Macs and improve exports");
});

function fixture(t: TestContext, owners: readonly (readonly [string, string])[]) {
  const directory = mkdtempSync(join(tmpdir(), "checkpoint-validation-"));
  const path = join(directory, "platform.sqlite");
  const store = PlatformStore.open(path);
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  for (const [slug, externalRef] of owners) {
    const owner = store.upsertAgent({
      id: `${slug}-owner`, externalRef, role: "manager", hostId: "test-host", connectorKind: "t3",
      label: "Fixture manager", status: "active",
    });
    store.createLane({ slug, name: slug, ownerAgentId: owner.id });
  }
  return { store, countRows: () => db.prepare("SELECT count(*) AS count FROM lane_checkpoints").get()?.["count"] };
}

test("checkpoint API binds the caller environment and rejects body identity", async (t) => {
  const { store, countRows } = fixture(t, [["first", "env-a/thread-1"]]);
  const write = (environment: string, input: AddCheckpointInput & { callerEnvironment?: string } = ready) =>
    dispatchPlatformRequest(store, "POST", "/v1/checkpoints/self", async () => input, undefined, undefined, {
      headers: { "x-ostrom-caller-thread": "thread-1", "x-ostrom-caller-environment": environment },
    });
  await assert.rejects(write("env-b"), (error: unknown) => apiError(error).status === 403);
  await assert.rejects(write("env-a", { ...ready, callerEnvironment: "env-a" }),
    { status: 403, code: "caller_identity_forbidden" });
  assert.equal(countRows(), 0);
  assert.equal((await write("env-a")).status, 201);
  assert.equal(countRows(), 1);
});

test("checkpoint store resolves shared thread IDs by environment", (t) => {
  const { store, countRows } = fixture(t, [["first", "env-a/shared-thread"], ["second", "env-b/shared-thread"]]);
  assert.throws(() => store.addCheckpointAsOwner("shared-thread", { ...ready, callerEnvironment: "env-c" }),
    PlatformForbiddenError);
  assert.throws(() => store.addCheckpointAsOwner("shared-thread", { ...ready, callerEnvironment: "env-a", laneSlug: "second" }),
    PlatformForbiddenError);
  assert.throws(() => store.addCheckpointAsOwner("env-b/shared-thread", { ...ready, callerEnvironment: "env-a" }),
    PlatformForbiddenError);
  assert.equal(countRows(), 0);
  assert.equal(store.addCheckpointAsOwner("shared-thread", { ...ready, callerEnvironment: "env-a" }).laneSlug, "first");
  assert.equal(countRows(), 1);
});

test("checkpoint store rejects writes before inserting and appends valid checkpoints", (t) => {
  const { store, countRows } = fixture(t, [
    ["first", "env-1/thread-1"], ["second", "env-1/thread-2"],
    ["worker", "env-1/thread:delegated-task:abc"], ["nested", "env-1/env-2/thread-3"],
  ]);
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
    { kind: "eta", summary: `Ready by ${eta}` },
    { ...ready, refId: "NONE" }, { ...ready, refId: syntheticRef("0") }, { ...ready, refId: "run:\u000112" },
    { ...ready, evidence: [] }, { ...ready, evidence: Infinity }, { ...ready, evidence: { sha256: "bad" } },
    { ...ready, evidence: { log: "é".repeat(8192) } },
  ];
  for (const input of invalidInputs) {
    assert.throws(() => store.addCheckpointAsOwner("thread-1", input), PlatformValidationError);
  }
  for (const kind of ["eta", "status"] as const) {
    assert.throws(() => store.addCheckpointAsOwner("thread-1", {
      kind, summary: `ETA: ${eta}`, evidence: { eta: "2026-12-09T11:00Z" },
    }), (error: unknown) => error instanceof PlatformValidationError && error.message === "summary ETA and evidence.eta must match");
  }
  assert.equal(countRows(), 0);

  const writes: AddCheckpointInput[] = [
    { kind: "status", summary: " Ready ", refId: ` ${syntheticRef("42")} ` },
    { kind: "shipped", summary: "Merged", ownerLine: "Release Kit improved exports.", refId: "https://example.com/repos/sample/pull/42" },
    { kind: "eta", summary: "Next update", evidence: { eta }, refId: "run:12" },
    { kind: "eta", summary: `ETA: ${eta}` },
    { kind: "eta", summary: `ETA: ${eta}`, evidence: { eta } },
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
