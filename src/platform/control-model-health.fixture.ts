import { semonSpendV2Fixture } from "./semon-api.fixture.ts";
import { parseSemonSpendV2 } from "./semon-api.ts";
import type { SharedSpendBundle } from "./semon-spend-client.ts";
import type { ControlModelHealthSnapshot } from "./types.ts";

export function controlModelSpendFixture(at: string): SharedSpendBundle {
  const week = semonSpendV2Fixture(at);
  Object.assign(week.totals["7d"], {
    metered_exact_usd: 12, metered_exact_plus_proxy_usd: 18, antigravity_list_usd: 20,
  });
  const today = semonSpendV2Fixture(at, { range: "today" });
  Object.assign(today.totals.today, {
    metered_exact_usd: 3, metered_exact_plus_proxy_usd: 5, antigravity_list_usd: 7,
  });
  return { today: parseSemonSpendV2(today), "7d": parseSemonSpendV2(week), "30d": null };
}

export const expectedHeldEstimates = {
  status: "missing",
  source: "Semon /api/analytics/spend (proxy & cache-unknown band)",
  observedAt: null,
  gap: "band held after 3 QA fails on legacy-producer rollups",
  proxyUsd7d: null,
  proxyUsdToday: null,
  perMergedPr7d: null,
  perGoalDone7d: null,
  cacheUnknownUsdRange7d: null,
  cacheUnknownTokens7d: null,
  cacheUnknownSteps7d: null,
  cacheUnknownUsdRangeToday: null,
  cacheUnknownTokensToday: null,
  cacheUnknownStepsToday: null,
} satisfies ControlModelHealthSnapshot["costPerDeliverable"]["proxyAndRangeEstimates"];
