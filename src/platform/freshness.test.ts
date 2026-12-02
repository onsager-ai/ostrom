import assert from "node:assert/strict";
import test from "node:test";
import { STALE_THRESHOLD_MS } from "./freshness.ts";
import { isOlderThan2h } from "./spend-digest-cost.ts";

test("the stale threshold is strict at two hours and missing timestamps are stale", () => {
  const now = "2026-12-02T12:00:00.000Z";
  assert.equal(STALE_THRESHOLD_MS, 7_200_000);
  assert.equal(isOlderThan2h("2026-12-02T10:00:00.000Z", now), false);
  assert.equal(isOlderThan2h("2026-12-02T09:59:59.000Z", now), true);
  assert.equal(isOlderThan2h(null, now), true);
});
