import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSemonSubscriptions, type SemonSubscriptions } from "./semon-api.ts";
import { semonSubscriptionsFixture } from "./semon-api.fixture.ts";
import { readSubscriptions, subscriptionsText } from "./subscription.ts";

const read = (report: SemonSubscriptions) => readSubscriptions({
  readSubscriptions: async () => ({ status: "ok", report }),
});

test("pinned subscription fixture keeps stale readings and gateway observations apart from current quota", async () => {
  const view = await read(parseSemonSubscriptions(semonSubscriptionsFixture()));
  assert.ok(view.status === "observed");
  assert.equal(view.spend_snapshot.stale, true);
  const plan = view.plans[0]!;
  assert.equal(plan.plan_id, "google_ai_ultra");
  assert.deepEqual(plan.lane_slugs, []);
  assert.equal(plan.lane_unknown_reason, "no_verified_subscription_lane_mapping");
  const quota = plan.quotas[0]!;
  assert.equal(quota.bucket_id, "gemini-5h");
  assert.equal(quota.window, "5h");
  assert.equal(quota.current_unknown_reason, "provider_reading_stale");
  assert.equal(quota.remaining, null);
  assert.equal(quota.observation.remaining, 75);
  assert.equal(quota.observed_burn_per_hour, null);
  const gateway = view.gateway_overlay.unassigned_quotas[0]!;
  assert.equal(gateway.observation.source, "magpie_quota_cache");
  assert.equal(gateway.observation.used, 5);
  assert.equal(gateway.used, null);
  assert.equal(gateway.remaining, null);
  const output = subscriptionsText(view);
  assert.match(output, /remaining unknown \(provider_reading_stale\)/);
  assert.match(output, /lane usage unassigned \(no_verified_subscription_lane_mapping\)/);
  assert.match(output, /remaining unknown \(provider_observation_time_unavailable\)/);
  assert.doesNotMatch(output, /75% remaining/);
});

test("only fresh canonical provider quota with a future reset supplies current headroom", async () => {
  const report = parseSemonSubscriptions(semonSubscriptionsFixture());
  const plan = report.subscriptions[0]!;
  const quota = plan.quotas[0]!;
  const fresh = { ...quota, used: 25, remaining: 75, current_unknown_reason: null,
    observation: { ...quota.observation, stale: false, observed_at: "2026-12-03T02:00:00Z" } };
  const cases = [
    [fresh, null],
    [{ ...fresh, reset_at: null, used: null, remaining: null, current_unknown_reason: "quota_reset_missing" }, "quota_reset_missing"],
    [{ ...fresh, reset_at: null, used: null, remaining: null, current_unknown_reason: "quota_reset_invalid" }, "quota_reset_invalid"],
    [{ ...fresh, reset_at: report.evaluated_at, used: null, remaining: null, current_unknown_reason: "quota_reset_elapsed" }, "quota_reset_elapsed"],
    [{ ...fresh, reset_at: report.evaluated_at }, "quota_reset_elapsed"],
    [{ ...fresh, observation: { ...fresh.observation, stale: true } }, "provider_reading_stale"],
  ] as const;
  for (const [candidate, reason] of cases) {
    const view = await read(parseSemonSubscriptions({ ...report, subscriptions: [{ ...plan, quotas: [candidate] }] }));
    const projected = view.plans[0]!.quotas[0]!;
    assert.equal(projected.current_unknown_reason, reason);
    assert.equal(projected.remaining, reason === null ? 75 : null);
    assert.equal(projected.used, reason === null ? 25 : null);
    assert.equal(projected.observation.remaining, 75);
  }
});

test("subscription parser requires stable plan identity, matching bucket windows and the provider source", () => {
  const report = parseSemonSubscriptions(semonSubscriptionsFixture());
  const plan = report.subscriptions[0]!;
  const quota = plan.quotas[0]!;
  for (const [candidate, error] of [
    [{ ...plan, plan_id: "ultra" }, /plan_id/],
    [{ ...plan, quotas: [{ ...quota, window: "weekly" }] }, /quotas/],
    [{ ...plan, quotas: [{ ...quota, observation: { ...quota.observation, source: "magpie_quota_cache" } }] }, /source/],
  ] as const) {
    assert.throws(() => parseSemonSubscriptions({ ...report, subscriptions: [candidate] }), error);
  }
});
