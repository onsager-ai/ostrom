import assert from "node:assert/strict";
import { test } from "node:test";

import { subscriptionView } from "./subscription.ts";

test("quota burn uses only comparable readings within one reset window", () => {
  // Internal synthetic presentation input. It is not a Semon response.
  const previous = { unit: "credits", remaining: 5, windowStart: "2026-12-01T00:00:00Z",
    resetAt: "2026-12-02T00:00:00Z", observedAt: "2026-12-01T14:00:00Z" };
  const current = { ...previous, remaining: 2, observedAt: "2026-12-01T18:00:00Z" };
  const input = { provider: "example", safeLabel: "Example plan", window: "Daily", unit: current.unit,
    current, previous, freshness: { status: "fresh", reason: null } as const, lanes: ["alpha"] };
  assert.deepEqual(subscriptionView([input]).plans[0]?.burn,
    { amount: 3, from: previous.observedAt, to: current.observedAt });
  for (const reading of [
    { ...previous, unit: "tokens" },
    { ...previous, resetAt: "2026-12-01T14:00:00Z" },
    { ...previous, observedAt: "2026-11-30T23:00:00Z" },
    { ...previous, observedAt: current.observedAt },
    { ...previous, remaining: 1 },
    null,
  ]) {
    assert.equal(subscriptionView([{ ...input, previous: reading }]).plans[0]?.burn, null);
  }
});
