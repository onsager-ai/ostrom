import { semonSpendV2Fixture } from "./semon-api.fixture.ts";
import { parseSemonSpendV2 } from "./semon-api.ts";
import type { SharedSpendBundle } from "./semon-spend-client.ts";

export function controlModelSpendFixture(at: string): SharedSpendBundle {
  const week = semonSpendV2Fixture(at);
  Object.assign(week.totals["7d"], {
    metered_exact_usd: 12, metered_exact_plus_proxy_usd: 18, antigravity_list_usd: 20,
    cache_unknown_usd_range: [2, 8], cache_unknown_tokens: 90, cache_unknown_steps: 3,
  });
  const today = semonSpendV2Fixture(at, { range: "today" });
  Object.assign(today.totals.today, {
    metered_exact_usd: 3, metered_exact_plus_proxy_usd: 5, antigravity_list_usd: 7,
    cache_unknown_usd_range: [1, 3], cache_unknown_tokens: 24, cache_unknown_steps: 2,
  });
  return { today: parseSemonSpendV2(today), "7d": parseSemonSpendV2(week), "30d": null };
}
