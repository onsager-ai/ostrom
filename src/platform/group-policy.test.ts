import assert from "node:assert/strict";
import test from "node:test";
import { assertGroupMessageAllowed, CHIEF_ALLOWED_MESSAGE_KINDS, checkRosterFreshness, evaluateGroupMessagePolicy, evaluateStoreGroupMessagePolicy, GroupMessagePolicyError, isConfiguredGroup, isDelegatedWorkerThread, parseRosterSnapshot, resolveActiveLaneByIdentity, resolveEffectiveGroup, resolveLaneBySlug } from "./group-policy.ts";
import type { GroupMessagePolicyRequest, RosterLaneRecord } from "./group-policy.ts";
import { PlatformForbiddenError } from "./store.ts";

const lanes: RosterLaneRecord[] = [
  { id: "chief", state: "active", role: "chief_pm", env: "env-1", thread: "thread-chief" },
  { id: "alpha", state: "active", role: "manager", env: "env-1", thread: "thread-alpha" },
  { id: "beta", state: "active", role: "manager", env: "env-1", thread: "thread-beta", group: "background" },
  { id: "gamma", state: "active", role: "manager", env: "env-1", thread: "thread-gamma", group: "background" },
  { id: "parked", state: "parked", role: "manager", env: "env-1", thread: "thread-parked" },
  { id: "staging", state: "active", role: "manager", env: "env-1", thread: "thread-staging", group: "staging" },
] as const;
const roster = (generation = 7, useLanes: readonly RosterLaneRecord[] = lanes) => ({ schema: "ostrom-roster/v1", generation, as_of: "old", lanes: useLanes });
const now = 1_000_000;
function req(channel: "direct_t3_send" | "ostrom_message_send" | "router_queue_send", sender: Record<string, string | null | undefined> = { laneSlug: "alpha" }, target: Record<string, string | null | undefined> = { laneSlug: "beta" }, extra: Record<string, unknown> = {}) {
  return { channel, snapshot: roster(), fetchedAtMs: now, nowMs: now, sender, target, ...extra } as Parameters<typeof evaluateGroupMessagePolicy>[0];
}
const reason = (value: ReturnType<typeof evaluateGroupMessagePolicy>, wanted: string) => assert.equal(value.reason, wanted);

test("group defaults, parsing, identity resolution, and delegated worker recognition", () => {
  assert.equal(resolveEffectiveGroup(undefined), "foreground");
  assert.equal(resolveEffectiveGroup(null), "foreground");
  assert.equal(resolveEffectiveGroup("  "), "foreground");
  assert.equal(resolveEffectiveGroup(" background "), "background");
  assert.equal(isConfiguredGroup("foreground"), true);
  assert.equal(isConfiguredGroup("staging"), false);
  assert.deepEqual(parseRosterSnapshot(Buffer.from(JSON.stringify(roster()))), roster());
  assert.equal(parseRosterSnapshot("{"), null);
  assert.equal(parseRosterSnapshot({ ...roster(), schema: "wrong" }), null);
  assert.equal(resolveLaneBySlug(lanes, " alpha ")?.id, "alpha");
  assert.equal(resolveActiveLaneByIdentity(lanes, { thread: "thread-alpha" })?.id, "alpha");
  assert.equal(resolveActiveLaneByIdentity(lanes, { thread: "thread-alpha", env: "wrong" }), null);
  assert.equal(resolveActiveLaneByIdentity([...lanes, { ...lanes[1]!, id: "ambiguous", env: "env-2" }], { thread: "thread-alpha" }), null);
  assert.equal(isDelegatedWorkerThread("thread:delegated-task:123"), true);
  assert.equal(isDelegatedWorkerThread("thread-alpha"), false);
});

test("freshness uses fetched time and validates all failure classes", () => {
  assert.equal(checkRosterFreshness(null, { fetchedAtMs: now, nowMs: now }).reason, "roster_unavailable");
  assert.equal(checkRosterFreshness("{", { fetchedAtMs: now, nowMs: now }).reason, "roster_invalid");
  assert.equal(checkRosterFreshness(roster(), { nowMs: now }).reason, "roster_stale");
  assert.equal(checkRosterFreshness(roster(), { fetchedAtMs: now - 300_001, nowMs: now }).reason, "roster_stale");
  assert.equal(checkRosterFreshness(roster(), { fetchedAtMs: now + 60_001, nowMs: now }).reason, "roster_stale");
  assert.equal(checkRosterFreshness(roster(), { fetchedAtMs: now - 1_000, nowMs: now }).fresh, true);
});

test("direct channels preserve Chief authority and constrain Managers and Workers", () => {
  const staleRoster = roster();
  for (const unavailable of [null, "{", staleRoster]) {
    const extra = unavailable === staleRoster ? { fetchedAtMs: now - 400_000 } : { fetchedAtMs: now };
    reason(evaluateGroupMessagePolicy({ ...req("direct_t3_send"), snapshot: unavailable, ...extra, verifiedChiefDirectAuthority: true }), "chief_direct_allowed");
  }
  reason(evaluateGroupMessagePolicy(req("direct_t3_send", { laneSlug: "chief" }, { laneSlug: "alpha" })), "chief_direct_allowed");
  reason(evaluateGroupMessagePolicy(req("direct_t3_send")), "cross_group_direct_send_denied");
  reason(evaluateGroupMessagePolicy(req("direct_t3_send", { laneSlug: "beta" }, { laneSlug: "alpha" })), "background_direct_send_denied");
  reason(evaluateGroupMessagePolicy(req("direct_t3_send", { laneSlug: "alpha" }, { laneSlug: "alpha" })), "foreground_direct_allowed");
  reason(evaluateGroupMessagePolicy(req("direct_t3_send", { laneSlug: "alpha" }, { laneSlug: "staging" })), "unknown_group_denied");
  reason(evaluateGroupMessagePolicy(req("direct_t3_send", { laneSlug: "missing" })), "unenrolled_sender_denied");
  reason(evaluateGroupMessagePolicy(req("direct_t3_send", { laneSlug: "alpha" }, { laneSlug: "parked" })), "target_inactive_denied");
  reason(evaluateGroupMessagePolicy(req("direct_t3_send", { laneSlug: "alpha" }, { laneSlug: "chief" }, { kind: "status" })), "chief_intake_kind_denied");
  reason(evaluateGroupMessagePolicy(req("direct_t3_send", {}, { laneSlug: "beta" }, { callerKind: "worker" })), "worker_background_send_denied");
  reason(evaluateGroupMessagePolicy(req("direct_t3_send", {}, { laneSlug: "alpha" }, { callerKind: "worker" })), "legacy_worker_direct_preserved");
  reason(evaluateGroupMessagePolicy(req("direct_t3_send", { thread: "thread:delegated-task:1" }, { laneSlug: "alpha" })), "legacy_worker_direct_preserved");
});

test("inbox channels apply role, group, kind, and enrollment policy", () => {
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "beta" }, { laneSlug: "gamma" })), "background_peer_allowed");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "alpha" }, { laneSlug: "beta" })), "foreground_to_background_inbox_allowed");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "beta" }, { laneSlug: "alpha" })), "cross_group_denied");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "beta" }, { laneSlug: "chief" }, { kind: "decision" })), "chief_inbox_allowed");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "beta" }, { laneSlug: "chief" }, { kind: "plan" })), "chief_intake_kind_denied");
  for (const kind of CHIEF_ALLOWED_MESSAGE_KINDS) assert.equal(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "beta" }, { laneSlug: "chief" }, { kind })).allow, true);
  for (const kind of ["plan", "status", "heartbeat", "progress", "result", "eta", "ack", undefined]) reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "beta" }, { laneSlug: "chief" }, { kind })), "chief_intake_kind_denied");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "chief" }, { laneSlug: "beta" })), "chief_inbox_allowed");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "chief" }, { laneSlug: "alpha" })), "target_not_inbox_eligible");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "beta" }, { laneSlug: "beta" })), "self_send_denied");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "alpha" }, { laneSlug: "missing" })), "unenrolled_target_denied");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "alpha" }, { laneSlug: "parked" })), "target_inactive_denied");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "alpha" }, { laneSlug: "staging" })), "unknown_group_denied");
  reason(evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "alpha" }, { laneSlug: "beta" }, { callerKind: "worker" })), "worker_denied");
});

test("router rechecks generation, endpoint, enrollment, group and eligibility", () => {
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "alpha" }, { laneSlug: "beta" }, { expectedRosterGeneration: 7 })), "router_queue_allowed");
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "alpha" }, { laneSlug: "beta" }, { expectedRosterGeneration: 8 })), "roster_generation_changed");
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "alpha" }, { laneSlug: "alpha" })), "target_not_inbox_eligible");
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "alpha" }, { laneSlug: "chief" }, { kind: "plan" })), "chief_intake_kind_denied");
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "beta" }, { laneSlug: "alpha" })), "target_not_inbox_eligible");
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "alpha" }, { laneSlug: "missing" })), "unenrolled_target_denied");
  const missingEndpoint = roster(7, [{ ...lanes[2]!, env: null, thread: null }]);
  reason(evaluateGroupMessagePolicy({ ...req("router_queue_send", { laneSlug: "alpha" }, { laneSlug: "beta" }), snapshot: missingEndpoint }), "target_endpoint_missing");
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "alpha" }, { laneSlug: "parked" })), "target_inactive_denied");
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "alpha" }, { laneSlug: "staging" })), "unknown_group_denied");
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "missing" }, { laneSlug: "beta" })), "unenrolled_sender_denied");
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "beta" }, { laneSlug: "gamma" })), "self_send_denied");
  const restored = { ...roster(), lanes: lanes.map((lane) => lane.id === "beta" ? { ...lane, group: "foreground" } : lane) };
  reason(evaluateGroupMessagePolicy({ ...req("router_queue_send", { laneSlug: "alpha" }, { laneSlug: "beta" }), snapshot: restored }), "target_not_inbox_eligible");
});

test("unavailable and malformed rosters fail closed outside verified Chief direct sends", () => {
  for (const snapshot of [null, "{", { ...roster(), schema: "bad" }]) {
    for (const channel of ["direct_t3_send", "ostrom_message_send", "router_queue_send"] as const) {
      const value = evaluateGroupMessagePolicy({ ...req(channel), snapshot, fetchedAtMs: now });
      assert.equal(value.allow, false);
      assert.ok(["roster_unavailable", "roster_invalid", "roster_stale"].includes(value.reason));
    }
  }
  assert.equal(checkRosterFreshness(roster(), { fetchedAtMs: now, nowMs: now }).fresh, true);
});

test("store helper and assertion preserve forbidden error identity", () => {
  const reader = { readRosterSnapshot: () => ({ etag: "tag", body: Buffer.from(JSON.stringify(roster())) }) };
  const allowed = evaluateStoreGroupMessagePolicy(reader, { channel: "ostrom_message_send", nowMs: now, sender: { laneSlug: "alpha" }, target: { laneSlug: "beta" } } satisfies Omit<GroupMessagePolicyRequest, "snapshot" | "fetchedAtMs">);
  assert.equal(allowed.allow, true);
  assert.doesNotThrow(() => assertGroupMessageAllowed(allowed));
  const denied = evaluateGroupMessagePolicy(req("ostrom_message_send", { laneSlug: "beta" }, { laneSlug: "alpha" }));
  assert.throws(() => assertGroupMessageAllowed(denied), (error: unknown) => error instanceof GroupMessagePolicyError && error instanceof PlatformForbiddenError && error.reason === "cross_group_denied");
});
