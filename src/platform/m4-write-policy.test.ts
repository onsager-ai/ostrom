import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assertHostAccessForAction, assertWriteTargetAllowed, createServerWritePolicyConfig, evaluateTokenExpiry,
  resolveSendDeliveryMode, validateConfirmation, validatePairingTokenExpiry, verifyOwnerActor,
} from "./m4-write-policy.ts";
import type { SendMessageRequest } from "./orchestrator-adapter.ts";
import { sendDeliveryModes } from "./orchestrator-adapter.ts";

const dayMs = 86_400_000;

test("token warnings start at 7 days and expire at the deadline", () => {
  const issued = Date.parse("2026-01-01T00:00:00Z");
  const deadline = issued + 30 * dayMs;
  const expires = new Date(deadline).toISOString();
  assert.deepEqual(evaluateTokenExpiry(expires, issued - 1), { warning: "none", daysRemaining: 31 });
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

test("pairing approval accepts exactly 31 days and rejects one millisecond more", () => {
  const nowMs = Date.parse("2026-01-01T00:00:00Z");
  const deadline = nowMs + 31 * dayMs;
  const expires = new Date(deadline).toISOString();
  assert.equal(validatePairingTokenExpiry(expires, nowMs), expires);
  assert.throws(() => validatePairingTokenExpiry(new Date(deadline + 1).toISOString(), nowMs), { code: "invalid_token_expiry" });
});

test("write target guard matches protected session IDs after trimming and case folding", () => {
  const config = createServerWritePolicyConfig({
    chiefPmSessionId: " Thread-MixedCase-123 ", protectedSessionIds: [" PROTECTED-FIXTURE "], ownerEmails: [],
  });
  for (const sessionId of ["Thread-MixedCase-123", "  thread-mixedcase-123 ", "THREAD-MIXEDCASE-123", "protected-fixture"]) {
    assert.throws(() => assertWriteTargetAllowed("send", { sessionId }, config), { code: "chief_pm_protected" });
  }
  assert.doesNotThrow(() => assertWriteTargetAllowed("send", { sessionId: "ordinary-fixture" }, config));
});

test("session-scoped writes require a nonempty session ID", () => {
  const config = createServerWritePolicyConfig({ chiefPmSessionId: "chief-fixture", ownerEmails: [] });
  for (const action of ["send", "interrupt", "stop", "settle", "unsettle", "archive", "unarchive"] as const) {
    for (const target of [{}, { sessionId: null }, { sessionId: "" }, { sessionId: " \t " }]) {
      assert.throws(() => assertWriteTargetAllowed(action, target, config), { code: "session_id_required" });
    }
  }
  assert.doesNotThrow(() => assertWriteTargetAllowed("start", {}, config));
});

test("writes fail closed when the Chief PM session is missing or blank", () => {
  for (const chiefPmSessionId of [null, undefined, "", " \t "]) {
    const config = createServerWritePolicyConfig({ chiefPmSessionId, ownerEmails: [] });
    assert.throws(() => assertWriteTargetAllowed("send", { sessionId: "ordinary-fixture" }, config),
      { code: "policy_unconfigured" });
    assert.throws(() => assertWriteTargetAllowed("start", {}, config), { code: "policy_unconfigured" });
  }
});

test("owner verification requires an allowlisted authenticated email", () => {
  const { ownerEmails } = createServerWritePolicyConfig({
    ownerEmails: [" OWNER@EXAMPLE.COM ", "agent", "system", "anonymous", "claude", "bot"],
  });
  assert.equal(verifyOwnerActor(" Owner@Example.com ", ownerEmails).email, "owner@example.com");
  for (const email of [null, undefined, "", " ", "claude", "bot", "agent", "system", "anonymous", "other@example.com"]) {
    assert.throws(() => verifyOwnerActor(email, ownerEmails), { code: "owner_identity_required" });
  }
});

test("an Antigravity session with a pending question queues any send mode", () => {
  for (const mode of sendDeliveryModes) {
    for (const driver of ["antigravity", " Antigravity "]) {
      const resolved = resolveSendDeliveryMode({ driver, hasPendingQuestion: true }, mode);
      const request: SendMessageRequest = { hostId: "host", sessionId: "session", message: "fixture", mode: resolved.effectiveMode };
      // @ts-expect-error the adapter cannot accept an unresolved delivery mode
      const unresolved: SendMessageRequest["mode"] = mode;
      assert.deepEqual(resolved, { effectiveMode: "queue", forcedQueue: true, guardReason: "antigravity_pending_question" });
      assert.equal(request.mode, "queue");
      assert.equal(unresolved, mode);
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
    assert.throws(() => validateConfirmation(action, { confirmed: true }), { code: "owner_confirmation_required" });
    assert.doesNotThrow(() => validateConfirmation(action, { ownerConfirmed: true }));
  }
});

test("host writes respect pairing status, token expiry and the runtime ceiling", () => {
  const host = { status: "reachable", accessCeiling: "approval-required", tokenExpiresAt: null, fullAccessOptIn: false } as const;
  for (const status of ["pending", "unreachable"] as const) {
    assert.throws(() => assertHostAccessForAction({ ...host, status }, "approval-required", "send"),
      { code: "host_not_reachable" });
  }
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
