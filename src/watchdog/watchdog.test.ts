import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";

import type { ProcessRunner } from "../process.ts";
import { Store } from "../store/store.ts";
import { parseSemonStalls, semonStallsArgs, watchdog, type WatchdogOptions } from "./watchdog.ts";

const REPO = "onsager-ai/ostrom";
const NOW = new Date("2026-11-09T12:00:00.000Z");
const MINUTES = 20;
const semonFixture = () => readFileSync(new URL("./fixtures/semon-stalls.json", import.meta.url), "utf8");
const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
const stores: Store[] = [];

afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
});

const semonStall = (branch: string | null, reason = "waiting-question", question: string | null = "Which colour?") => ({
  id: `session-${branch}`,
  harness: "claude",
  branch,
  state: reason,
  stall_reason: reason,
  idle_ms: 1_800_000,
  open_question: question === null ? null : { text: question, asked_at: 1, handoff: null },
});

function setup() {
  let clock = NOW;
  const store = Store.open(":memory:", { now: () => clock });
  stores.push(store);
  const source = store.ensureSource("github", REPO);
  const issue = store.ensureThread({ sourceId: source.id, kind: "issue", number: 7, url: `https://github.com/${REPO}/issues/7` });
  const startWorker = (n: number) => {
    const trigger = store.insertTrigger({
      sourceId: source.id, sourceEventId: `IC_${n}`, threadId: issue, kind: "issue_comment", actor: "alice",
      url: `https://github.com/${REPO}/issues/7#issuecomment-${n}`, occurredAt: NOW,
    }).id;
    const { ticketId } = store.recordDecision({ threadId: issue, triggerIds: [trigger], verdict: "accept", reason: "fix it" });
    const assignmentId = store.createAssignment(ticketId!);
    store.configureNativeAssignment(assignmentId, {
      harness: "codex", model: "gpt-6-luna", worktree: `/wt/${assignmentId}`,
      branch: `ostrom/ticket-${ticketId}-${assignmentId}`, machine: "host",
    });
    store.startNativeAssignment(assignmentId, `session-${n}`);
    return { ticketId: ticketId!, assignmentId, branch: `ostrom/ticket-${ticketId}-${assignmentId}` };
  };
  let semonStalls: unknown[] = [];
  let semon: ProcessRunner = async ({ args }) => {
    assert.deepEqual(args, semonStallsArgs(MINUTES));
    return ok({ now: 1, idle_minutes: MINUTES, rule: "…", stalls: semonStalls, window_start: 0 });
  };
  const options = (): WatchdogOptions => ({ store, semon, idleMinutes: MINUTES, now: () => clock });
  return { store, startWorker, options, setSemon: (stalls: unknown[]) => (semonStalls = stalls), breakSemon: (runner: ProcessRunner) => (semon = runner), advance: (ms: number) => (clock = new Date(clock.getTime() + ms) ) };
}

test("Semon's captured stalls output parses to the fields the Watchdog reads", () => {
  const stalls = parseSemonStalls(semonFixture(), 2);
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0]!.branch, "ostrom/ticket-1-1");
  assert.equal(stalls[0]!.stallReason, "waiting-question");
});

test("Semon's output is read strictly", () => {
  const value = JSON.parse(semonFixture());
  assert.throws(() => parseSemonStalls(semonFixture(), 20), /idle_minutes: expected 20/);
  assert.throws(() => parseSemonStalls("semon: oops", 2), /not JSON/);
  delete value.stalls[0].stall_reason;
  assert.throws(() => parseSemonStalls(JSON.stringify(value), 2), /stall_reason: expected a string/);
});

test("an idle Watchdog pass does not call Semon", async () => {
  const s = setup();
  let calls = 0;
  s.breakSemon(async () => { calls += 1; throw new Error("semon unavailable"); });
  assert.deepEqual(await watchdog(s.options()), { checked: [], failed: [] });
  assert.equal(calls, 0);
});

test("disabling Semon keeps error and budget checks without clearing an open Semon episode", async () => {
  const s = setup();
  const open = s.startWorker(1);
  const errored = s.startWorker(2);
  const budgeted = s.startWorker(3);
  s.setSemon([semonStall(open.branch), semonStall(budgeted.branch)]);
  await watchdog(s.options());

  s.store.recordTurnError(errored.assignmentId, "boom");
  s.store.recordTurnError(errored.assignmentId, "boom");
  s.store.setTicketBudget(budgeted.ticketId, { timeMinutes: 1, idleMinutes: 1_000, turns: 100, tokens: 1_000_000, escalations: 0 });
  s.store.beginTurn(budgeted.assignmentId);
  s.store.startWorkerTurn(budgeted.assignmentId, "dispatch");
  s.advance(60 * 60_000);
  s.store.finishWorkerTurn(budgeted.assignmentId, "completed", null);
  s.store.endTurn(budgeted.assignmentId, null);

  let calls = 0;
  s.breakSemon(async () => { calls += 1; throw new Error("must not run"); });
  const paused: number[] = [];
  const pass = await watchdog({ ...s.options(), disableSemonStalls: true, onBudgetPause: (id) => paused.push(id) });
  assert.equal(calls, 0);
  assert.deepEqual(pass.failed, []);
  assert.equal(pass.checked.find((item) => item.assignmentId === errored.assignmentId)?.stallId, 3);
  assert.equal(s.store.getStall(3).cause, "same turn error twice");
  assert.deepEqual(paused, [budgeted.assignmentId]);
  assert.equal(s.store.getTicket(budgeted.ticketId).state, "paused");
  assert.equal(s.store.getStall(1).clearedAt, null);
  assert.notEqual(s.store.getStall(2).clearedAt, null);
});

test("a Semon stall on a native Worker's branch is recorded once per episode", async () => {
  const s = setup();
  const a = s.startWorker(1);
  s.setSemon([semonStall("someone/else"), semonStall(a.branch)]);
  const first = await watchdog(s.options());
  assert.deepEqual(first, { checked: [{ assignmentId: a.assignmentId, semonReason: "waiting-question", stallId: 1, newEpisode: true, clearedStallId: null }], failed: [] });
  assert.equal(s.store.getStall(1).detail, "Which colour?");
  assert.equal((await watchdog(s.options())).checked[0]!.newEpisode, false);
  s.setSemon([]);
  assert.equal((await watchdog(s.options())).checked[0]!.clearedStallId, 1, "the fixture clock keeps the idle budget below its limit");
  s.setSemon([semonStall(a.branch, "no-output", null)]);
  s.store.beginTurn(a.assignmentId);
  const later = new Date(NOW.getTime() + MINUTES * 60_000);
  assert.equal((await watchdog({ ...s.options(), now: () => later })).checked[0]!.stallId, 2);
});

test("Semon's idle verdicts need a turn that has itself been idle; a question counts between turns", async () => {
  const s = setup();
  const a = s.startWorker(1);
  // Between turns: the Worker finished and waits for review. No output is expected, not a stall.
  for (const reason of ["no-output", "process-gone"]) {
    s.setSemon([semonStall(a.branch, reason, null)]);
    assert.equal((await watchdog(s.options())).checked[0]!.stallId, null, reason);
  }
  // A turn that has just started: Semon's clock still counts from the session's last write.
  s.store.beginTurn(a.assignmentId);
  s.setSemon([semonStall(a.branch, "no-output", null)]);
  assert.equal((await watchdog(s.options())).checked[0]!.stallId, null);
  // An unanswered question between turns is the scripted stall, and counts.
  s.store.endTurn(a.assignmentId, null);
  s.setSemon([semonStall(a.branch)]);
  assert.equal((await watchdog(s.options())).checked[0]!.semonReason, "waiting-question");
});

test("the idle budget flags a turn that has run past it, never a Worker waiting between turns", async () => {
  const s = setup();
  const a = s.startWorker(1);
  s.setSemon([]);
  const later = { ...s.options(), now: () => new Date(NOW.getTime() + 45 * 60_000) };
  assert.equal((await watchdog(later)).checked[0]!.stallId, null, "45 minutes waiting for review is not idle");
  s.store.beginTurn(a.assignmentId);
  const hung = await watchdog(later);
  assert.equal(hung.checked[0]!.stallId, null);
  assert.equal(s.store.getTicket(a.ticketId).pauseCause, "budget reached: idle");
  assert.deepEqual(s.store.unansweredStalls(), []);
});

test("time budget excludes wall-clock time between turns", async () => {
  const s = setup();
  const a = s.startWorker(1);
  s.store.setTicketBudget(a.ticketId, { timeMinutes: 60, idleMinutes: 30, turns: 20, tokens: 1_000_000, escalations: 0 });
  s.advance(61 * 60_000);
  const paused: number[] = [];
  const pass = await watchdog({ ...s.options(), onBudgetPause: (id) => { paused.push(id); } });
  assert.equal(pass.checked[0]!.stallId, null);
  assert.equal(s.store.getTicket(a.ticketId).state, "open");
  assert.equal(s.store.getTicket(a.ticketId).pauseCause, null);
  assert.deepEqual(paused, []);
  assert.deepEqual(s.store.unansweredStalls(), []);
  assert.equal(s.store.statusCardBody(s.store.ticketContext(a.ticketId).thread.id), null);
});

test("time budget accumulates a completed turn and pauses after a review", async () => {
  const s = setup();
  const a = s.startWorker(1);
  s.store.setTicketBudget(a.ticketId, { timeMinutes: 60, idleMinutes: 30, turns: 20, tokens: 1_000_000, escalations: 0 });
  s.store.beginTurn(a.assignmentId);
  s.store.startWorkerTurn(a.assignmentId, "dispatch");
  s.advance(60 * 60_000);
  s.store.finishWorkerTurn(a.assignmentId, "completed", null);
  s.store.endTurn(a.assignmentId, null);
  const reached = await watchdog(s.options());
  assert.equal(reached.checked[0]!.stallId, null);
  assert.equal(s.store.getTicket(a.ticketId).state, "paused");
  assert.equal(s.store.getTicket(a.ticketId).pauseCause, "budget reached: time");
});

test("the turn budget never flags the last allowed turn while it runs", async () => {
  const s = setup();
  const a = s.startWorker(1);
  s.setSemon([]);
  s.store.setTicketBudget(a.ticketId, { timeMinutes: 480, idleMinutes: 30, turns: 1, tokens: 1_000_000, escalations: 0 });
  s.store.beginTurn(a.assignmentId);
  assert.equal(s.store.getAssignment(a.assignmentId).turns, 1);
  assert.equal((await watchdog(s.options())).checked[0]!.stallId, null, "turn 1 of 1 is allowed to finish");
});

test("Ostrom's own signal records a stall without a Semon reason", async () => {
  const s = setup();
  const a = s.startWorker(1);
  s.store.recordTurnError(a.assignmentId, "boom");
  s.store.recordTurnError(a.assignmentId, "boom");
  s.setSemon([]);
  const pass = await watchdog(s.options());
  assert.deepEqual(pass.failed, []);
  const stallId = pass.checked[0]!.stallId!;
  assert.equal(s.store.getStall(stallId).semonReason, null);
  assert.equal(s.store.getStall(stallId).cause, "same turn error twice");
});

test("an unreadable Semon read fails without clearing open episodes", async () => {
  const s = setup();
  const a = s.startWorker(1);
  s.setSemon([semonStall(a.branch)]);
  await watchdog(s.options());
  s.breakSemon(async () => ({ code: 1, stdout: "", stderr: "no logs" }));
  const pass = await watchdog(s.options());
  assert.deepEqual(pass.failed, [{ what: "semon stalls", error: "semon query stalls exited 1: no logs" }]);
  assert.equal(s.store.getStall(1).clearedAt, null);
});

test("a stall answered wait stays answered for its episode; stop ends the work", () => {
  const s = setup();
  const a = s.startWorker(1);
  const b = s.startWorker(2);
  const first = s.store.recordStall({ assignmentId: a.assignmentId, semonReason: "waiting-question", detail: "?" });
  assert.deepEqual(s.store.answerStall(first.id, "wait", null), { replyId: null, ticketId: a.ticketId, ticketEnded: false });
  const second = s.store.recordStall({ assignmentId: b.assignmentId, semonReason: "no-output", detail: null });
  assert.deepEqual(s.store.answerStall(second.id, "stop", "The Worker stopped."), { replyId: `stall-${second.id}`, ticketId: b.ticketId, ticketEnded: true });
});
