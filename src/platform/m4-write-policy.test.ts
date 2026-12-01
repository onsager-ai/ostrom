import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assertHostAccessForAction, assertWriteTargetAllowed, evaluateTokenExpiry, resolveSendDeliveryMode, validateConfirmation,
} from "./m4-write-policy.ts";
import { sendDeliveryModes } from "./orchestrator-adapter.ts";

const dayMs = 86_400_000;

test("30-day token warnings start at seven days and expire at the deadline", () => {
  const issued = Date.parse("2026-01-01T00:00:00Z");
  const deadline = issued + 30 * dayMs;
  const expires = new Date(deadline).toISOString();
  assert.deepEqual(evaluateTokenExpiry(expires, issued), { warning: "none", daysRemaining: 30 });
  assert.deepEqual(evaluateTokenExpiry(expires, deadline - 7 * dayMs - 1), { warning: "none", daysRemaining: 8 });
  assert.deepEqual(evaluateTokenExpiry(expires, deadline - 7 * dayMs), { warning: "expiring_soon", daysRemaining: 7 });
  assert.deepEqual(evaluateTokenExpiry(expires, deadline - 1), { warning: "expiring_soon", daysRemaining: 1 });
  for (const now of [deadline, deadline + dayMs]) {
    assert.deepEqual(evaluateTokenExpiry(expires, now), { warning: "expired", daysRemaining: 0 });
  }
  assert.deepEqual(evaluateTokenExpiry(null, issued), { warning: "none", daysRemaining: null });
  assert.deepEqual(evaluateTokenExpiry("invalid", issued), { warning: "expired", daysRemaining: null });
  assert.equal(evaluateTokenExpiry(expires, deadline - 2 * dayMs, 1).warning, "none");
});

test("write target guard matches protected thread IDs after trimming and case folding", () => {
  const config = { chiefPmThreadId: " Chief-Fixture ", protectedThreadIds: [" PROTECTED-FIXTURE "] };
  for (const threadId of ["Chief-Fixture", "  chief-fixture ", "protected-fixture"]) {
    assert.throws(() => assertWriteTargetAllowed("send", { threadId }, config), { code: "chief_pm_protected" });
  }
  assert.throws(() => assertWriteTargetAllowed("send", { threadId: "chief-fixture" }, { chiefPmThreadId: "chief-fixture" }),
    { code: "chief_pm_protected" });
  assert.doesNotThrow(() => assertWriteTargetAllowed("send", { threadId: "ordinary-fixture" }, config));
});

test("thread-scoped writes require a nonempty thread ID", () => {
  const config = { chiefPmThreadId: "chief-fixture" };
  for (const action of ["send", "interrupt", "stop", "settle", "unsettle", "archive", "unarchive"] as const) {
    for (const target of [{}, { threadId: null }, { threadId: "" }, { threadId: " \t " }]) {
      assert.throws(() => assertWriteTargetAllowed(action, target, config), { code: "thread_id_required" });
    }
  }
  assert.doesNotThrow(() => assertWriteTargetAllowed("start", {}, config));
});

test("an Antigravity session with a pending question queues any send mode", () => {
  for (const mode of sendDeliveryModes) {
    for (const driver of ["antigravity", " Antigravity "]) {
      assert.deepEqual(resolveSendDeliveryMode({ driver, hasPendingQuestion: true }, mode),
        { effectiveMode: "queue", forcedQueue: true, guardReason: "antigravity_pending_question" });
    }
    for (const session of [
      { driver: "antigravity", hasPendingQuestion: false },
      { driver: "other-driver", hasPendingQuestion: true },
    ]) {
      assert.deepEqual(resolveSendDeliveryMode(session, mode),
        { effectiveMode: mode, forcedQueue: false, guardReason: null });
    }
  }
});

test("confirmation requirements depend on the action", () => {
  for (const action of ["start", "send", "settle", "unsettle", "unarchive"] as const) {
    assert.throws(() => validateConfirmation(action, { secondConfirmed: true }), { code: "confirmation_required" });
    assert.doesNotThrow(() => validateConfirmation(action, { confirmed: true }));
  }
  for (const action of ["stop", "interrupt", "archive", "unlink"] as const) {
    for (const flags of [{ confirmed: true }, { secondConfirmed: true }]) {
      assert.throws(() => validateConfirmation(action, { ...flags, reason: "Maintenance" }), { code: "confirmation_required" });
    }
    const confirmed = { confirmed: true, secondConfirmed: true };
    for (const reason of [" ", "x".repeat(501)]) {
      assert.throws(() => validateConfirmation(action, { ...confirmed, reason }), { code: "reason_required" });
    }
    assert.throws(() => validateConfirmation(action, confirmed), { code: "reason_required" });
    assert.doesNotThrow(() => validateConfirmation(action, { ...confirmed, reason: " " + "x".repeat(500) + " " }));
  }
  for (const action of ["pair_approve", "full_access_enable"] as const) {
    for (const actor of ["", " ", " Agent ", "SYSTEM", "anonymous"]) {
      assert.throws(() => validateConfirmation(action, { actor, ownerConfirmed: true }), { code: "owner_confirmation_required" });
    }
    assert.throws(() => validateConfirmation(action, { ownerConfirmed: true }), { code: "owner_confirmation_required" });
    assert.throws(() => validateConfirmation(action, { actor: "fixture-owner", confirmed: true }),
      { code: "owner_confirmation_required" });
    assert.doesNotThrow(() => validateConfirmation(action, { actor: "fixture-owner", ownerConfirmed: true }));
  }
});

test("host writes respect pairing status, token expiry and the runtime ceiling", () => {
  const host = { status: "reachable", accessCeiling: "approval-required", tokenExpiresAt: null, fullAccessOptIn: false } as const;
  assert.throws(() => assertHostAccessForAction({ ...host, status: "expired" }, "approval-required", "start"), { code: "host_expired" });
  assert.throws(() => assertHostAccessForAction({ ...host, tokenExpiresAt: "2026-01-01T00:00:00Z" }, "approval-required", "start",
    Date.parse("2026-01-01T00:00:01Z")), { code: "host_expired" });
  assert.throws(() => assertHostAccessForAction({ ...host, status: "unlinked" }, "approval-required", "send"), { code: "host_unlinked" });
  assert.throws(() => assertHostAccessForAction({ ...host, accessCeiling: "read-only" }, "read-only", "send"), { code: "host_read_only" });
  assert.throws(() => assertHostAccessForAction(host, "full-access", "send"), { code: "full_access_opt_in_required" });
  assert.throws(() => assertHostAccessForAction({ ...host, accessCeiling: "full-access" }, "full-access", "send"),
    { code: "full_access_opt_in_required" });
  assert.doesNotThrow(() => assertHostAccessForAction(host, "approval-required", "start"));
  assert.doesNotThrow(() => assertHostAccessForAction({ ...host, accessCeiling: "full-access", fullAccessOptIn: true },
    "full-access", "send"));
});
