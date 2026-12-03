# Flexible Analytics trend charts

Open [the interactive mockup](analytics-flexible-trends.html) in a browser. The page runs offline with synthetic data. It previews the Throughput section of Analytics. The other sections and the floating tab bar show where the chart sits in the app.

[Before](analytics-flexible-trends/before-390-dark.png) shows the current Analytics Throughput section rendered from the [dashboard source](../../src/platform/dashboard-v2.html) at `700db283e8058918348edcbae1a9211fbe4631c0` with synthetic API responses. The before and after views use the same seven days of deliverables and owner activity.

| Default | Explore |
| --- | --- |
| [Dark](analytics-flexible-trends/after-default-390-dark.png) · [Light](analytics-flexible-trends/after-default-390-light.png) | [Series picker](analytics-flexible-trends/after-picker-open-390-dark.png) · [Normalized](analytics-flexible-trends/after-normalized-390-dark.png) |

## Data sources

All eight series have source data. Ostrom provides the counts, Semon provides spend and pricing coverage, and cost per unit comes from both.

| Series | Source at `700db283` | Work needed |
| --- | --- | --- |
| Shipped | Ostrom `/v1/factory` → `series[].shippedUnits` | Use the existing sum of merged PRs and completed goals. |
| PRs | Ostrom `/v1/factory` → `series[].mergedPrs` | Plot the existing merged PR count. |
| Goals | Ostrom `/v1/factory` → `series[].completedGoals` | Plot the existing completed goal count. |
| Owner messages | Ostrom daily `owner_interaction_rollup` → `/v1/factory` → `series[].typedMessages` | The pinned endpoint already exposes this count in daily and observed hourly buckets. Use it directly in the chart. |
| Decision prompts | Ostrom `/v1/factory` → `series[].decisionPrompts` | Use the existing measure for comparison. Native T3 counts card answers and secret requests, so an unanswered decision card is absent from that measure. Counting every question or approval when it is sent requires changing the rollup to count those request events. |
| Total interactions | Ostrom `/v1/factory` → `series[].ownerInteractions` | Use the existing sum of typed messages and decision prompts. Any change to the prompt definition also changes this total. |
| Spend | Semon `fact_step` → Ostrom spend rollup | The existing rollup reads priced USD and counts priced and unpriced exclusive steps for a window. Add a UTC-day group-by to the `ostrom-spend-rollup` query and return those fields by day. Use hourly groups for the 24h view if hourly spend is included. |
| Cost / unit | Priced spend and shipped units from the same bucket | Divide the bucket's priced USD by its shipped units. Show a gap if spend is unavailable or shipped units are zero. For the summary, divide the range's total priced USD by its total shipped units. |

Source references for the existing fields and counts live in [the factory API](../../src/platform/api.ts#L175), [the factory rollup](../../src/platform/store.ts#L2656), [the owner interaction reader](../../src/platform/owner-interactions.ts#L13), and [the Semon spend query](../../src/platform/spend.ts#L166).

## Coverage and ranges

- Join Ostrom and Semon by UTC bucket. Preserve unavailable counts as missing points and keep the current bucket visibly partial. The mockup has an hourly 24h view, daily 7d, 14d, and 30d views, and a custom daily range of up to 90 days.
- Calculate the unpriced share as unpriced exclusive steps divided by priced plus unpriced exclusive steps. Calculate the range share from the summed step counts. The mockup's 7d range shows 18%. This is step coverage. The existing Spend section also has a token-based pricing-method breakdown.
- Keep the unpriced share visible when the Spend line is toggled off. An all-unpriced bucket has an unavailable USD amount. A partial backfill gets a separate badge, illustrated in the 14d and 30d ranges.
- Use counts on the left and USD on the right. Normalized mode divides each series by its own maximum in the selected range, and point inspection still shows the original amounts. The only persisted values are the selected series, normalization, and theme preferences.
