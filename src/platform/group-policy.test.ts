import assert from "node:assert/strict";
import test from "node:test";
import { assertGroupMessageAllowed, CHIEF_ALLOWED_MESSAGE_KINDS, checkRosterFreshness, chiefCorrelationPrefixes, evaluateGroupMessagePolicy, evaluateStoreGroupMessagePolicy, GroupMessagePolicyError, isConfiguredGroup, isDelegatedWorkerThread, isValidUtcIsoMinuteTimestamp, isValidUtcIsoTimestamp, mapInboxKindToNativeKind, parseRosterSnapshot, resolveActiveLaneByIdentity, resolveEffectiveGroup, resolveLaneBySlug } from "./group-policy.ts";
import type { GroupMessagePolicyRequest, RosterLaneRecord } from "./group-policy.ts";
import { PlatformForbiddenError } from "./store.ts";

const lanes: RosterLaneRecord[] = [
  { id: "chief", state: "active", role: "chief_pm", env: "env-1", thread: "thread-chief-1111zzzz", previous_threads: [{ thread: "thread-chief-0000yyyy", moved_at: "2026-11-28T00:00:00Z" }] },
  { id: "alpha", state: "active", role: "manager", env: "env-1", thread: "thread-alpha-2222wwww" },
  { id: "beta", state: "active", role: "manager", env: "env-1", thread: "thread-beta-3333vvvv", group: "background" },
  { id: "gamma", state: "active", role: "manager", env: "env-1", thread: "thread-gamma-4444uuuu", group: "background" },
  { id: "parked", state: "parked", role: "manager", env: "env-1", thread: "thread-parked-5555tttt" },
  { id: "staging", state: "active", role: "manager", env: "env-1", thread: "thread-staging", group: "staging" },
] as const;
const roster = (generation = 7, useLanes: readonly RosterLaneRecord[] = lanes) => ({ schema: "ostrom-roster/v1", generation, as_of: "old", lanes: useLanes });
const now = Date.parse("2026-12-08T00:00:00Z");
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
  assert.equal(resolveActiveLaneByIdentity(lanes, { thread: "thread-alpha-2222wwww" })?.id, "alpha");
  assert.equal(resolveActiveLaneByIdentity(lanes, { thread: "thread-alpha-2222wwww", env: "wrong" }), null);
  assert.equal(resolveActiveLaneByIdentity([...lanes, { ...lanes[1]!, id: "ambiguous", env: "env-2" }], { thread: "thread-alpha-2222wwww" }), null);
  assert.equal(isDelegatedWorkerThread("thread:delegated-task:123"), true);
  assert.equal(isDelegatedWorkerThread("thread-alpha-2222wwww"), false);
});

test("malformed group values fail closed while absent and blank groups default", () => {
  for (const group of [undefined, null, "  "]) assert.equal(resolveEffectiveGroup(group), "foreground");
  for (const group of [123, {}, true, ["background"]]) {
    assert.equal(resolveEffectiveGroup(group), null);
    const invalid = { ...roster(), lanes: [{ ...lanes[0]!, group }] };
    assert.equal(parseRosterSnapshot(invalid), null);
    reason(evaluateGroupMessagePolicy({ ...req("ostrom_message_send", { laneSlug: "chief" }, { laneSlug: "chief" }), snapshot: invalid }), "roster_invalid");
  }
  assert.equal(parseRosterSnapshot({ ...roster(), lanes: [{ ...lanes[0]!, previous_threads: {} }] }), null);
  assert.equal(parseRosterSnapshot({ ...roster(), lanes: [{ ...lanes[0]!, previous_threads: [null] }] }), null);
});

test("Chief intake uses native kinds directly and maps inbox kinds at transport boundaries", () => {
  const direct = (kind: unknown, extra: Record<string, unknown> = {}) => evaluateGroupMessagePolicy(req("direct_t3_send", { laneSlug: "alpha" }, { laneSlug: "chief" }, { kind, ...extra }));
  reason(direct(undefined), "chief_intake_kind_denied");
  assert.equal(direct("decision-request").allow, true);
  reason(direct("decision"), "chief_intake_kind_denied");
  assert.equal(direct("result", { reId: "1111zzzz:42" }).allow, true);
  assert.equal(direct("result", { reId: "0000yyyy:7" }).allow, true);
  const expired = { ...lanes[0]!, previous_threads: [{ thread: "thread-chief-9999zzzz", moved_at: "2026-11-07T00:00:00Z" }] };
  reason(evaluateGroupMessagePolicy({ ...req("direct_t3_send", { laneSlug: "alpha" }, { laneSlug: "chief" }, { kind: "result", reId: "9999zzzz:1" }), snapshot: roster(7, [expired, ...lanes.slice(1)]) }), "chief_intake_kind_denied");
  for (const reId of ["2222wwww:1", "1111zzzz:0", "1111zzzz:-1", "1111zzzz:abc", "short:1", "none", undefined]) reason(direct("result", { reId }), "chief_intake_kind_denied");
  reason(direct("status", { reId: "1111zzzz:42", eta: "2026-12-09T14:00Z" }), "chief_intake_kind_denied");
  assert.equal(direct("status", { reId: "1111zzzz:42", eta: "2026-12-09T14:00Z", allowCorrelatedChiefStatusEta: true }).allow, true);
  for (const eta of [undefined, "", "2026-12-09T14:00:00Z", "2026-12-09T14:00+08:00", "2026-02-30T14:00Z", "tomorrow"]) reason(direct("status", { reId: "1111zzzz:42", eta, allowCorrelatedChiefStatusEta: true }), "chief_intake_kind_denied");
  reason(direct("eta", { reId: "1111zzzz:42", eta: "2026-12-09T14:00Z", allowCorrelatedChiefStatusEta: true }), "chief_intake_kind_denied");
  reason(direct("plan", { reId: "1111zzzz:42" }), "chief_intake_kind_denied");
  assert.equal(isValidUtcIsoTimestamp("2026-12-09T14:00Z"), true);
  assert.equal(isValidUtcIsoTimestamp("2026-02-30T14:00Z"), false);
  assert.equal(isValidUtcIsoMinuteTimestamp("2026-12-08T12:00Z"), true);
  assert.equal(isValidUtcIsoMinuteTimestamp("2026-12-08T12:00:00Z"), false);
  assert.equal(mapInboxKindToNativeKind(" decision "), "decision-request");
  for (const channel of ["ostrom_message_send", "router_queue_send"] as const) {
    const send = (kind: unknown, extra: Record<string, unknown> = {}) => evaluateGroupMessagePolicy(req(channel, { laneSlug: "alpha" }, { laneSlug: "chief" }, { kind, ...extra }));
    for (const kind of ["decision", "work_request", "review_request", "merge_request", "blocked", "alert", "escalation"]) assert.equal(send(kind).allow, true, `${channel}:${String(kind)}`);
    assert.equal(send("result", { reId: "1111zzzz:42" }).allow, true);
    assert.equal(send("result", { reId: "2222wwww:1" }).allow, false);
    assert.equal(send("result", { reId: "0000yyyy:7" }).allow, true);
    assert.equal(send("status", { reId: "1111zzzz:42", eta: "2026-12-09T14:00Z", allowCorrelatedChiefStatusEta: true }).allow, true);
    assert.equal(send("status", { reId: "1111zzzz:42", eta: "2026-12-09T14:00Z" }).allow, false);
    assert.equal(send("eta", { reId: "1111zzzz:42", eta: "2026-12-09T14:00Z", allowCorrelatedChiefStatusEta: true }).allow, false);
    assert.equal(send("plan", { reId: "1111zzzz:42" }).allow, false);
  }
  for (const kind of ["review-request", "merge-request", "escalation", "work-request"]) {
    assert.equal(direct(kind).allow, false);
    for (const channel of ["ostrom_message_send", "router_queue_send"] as const) {
      assert.equal(evaluateGroupMessagePolicy(req(channel, { laneSlug: "alpha" }, { laneSlug: "chief" }, { kind })).allow, true);
    }
  }
  assert.deepEqual(chiefCorrelationPrefixes({ thread: "abcdefgh-current", previous_threads: [{ thread: "ijklmnop-old", moved_at: "2026-12-09T00:00:01.000Z" }] }, Date.parse("2026-12-09T00:00:00.000Z")), ["-current"]);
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
  reason(evaluateGroupMessagePolicy(req("router_queue_send", { laneSlug: "beta" }, { laneSlug: "beta" })), "self_send_denied");
  const restored = { ...roster(), lanes: lanes.map((lane) => lane.id === "beta" ? { ...lane, group: "foreground" } : lane) };
  reason(evaluateGroupMessagePolicy({ ...req("router_queue_send", { laneSlug: "alpha" }, { laneSlug: "beta" }), snapshot: restored }), "target_not_inbox_eligible");
});

test("owner decision outbox bypass is limited to router decision notices", () => {
  const system = (channel: "router_queue_send" | "direct_t3_send" | "ostrom_message_send", target: string, kind = "decision") =>
    evaluateGroupMessagePolicy(req(channel, {}, { laneSlug: target }, { systemOrigin: "owner_decision_outbox", kind }));
  assert.equal(system("router_queue_send", "chief").allow, true);
  assert.equal(system("router_queue_send", "beta").allow, true);
  reason(system("router_queue_send", "chief", "status"), "chief_intake_kind_denied");
  reason(system("router_queue_send", "alpha"), "target_not_inbox_eligible");
  reason(system("direct_t3_send", "chief"), "unenrolled_sender_denied");
  reason(system("ostrom_message_send", "chief"), "unenrolled_sender_denied");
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
