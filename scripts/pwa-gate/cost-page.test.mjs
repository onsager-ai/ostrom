import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { ownerContentFindings, spendContextFindings } from "./owner-experience.mjs";

const { chromium } = await import(pathToFileURL(join(process.env.DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs")).href);
const html = (await readFile(new URL("../../src/platform/dashboard-v2.html", import.meta.url), "utf8"))
  .replace('<html lang="en">', '<html lang="en" data-auth="proxy">');

const timeZone = "America/Chicago";
const now = "2026-12-08T18:00:00Z";
const todayPricedUsd = 21;
const estimateSources = [{
  harness: "Studio", model: "Example Model", route: null, fallbackLevel: "model",
  windowDays: 7, windowStart: "2026-12-01", windowEnd: "2026-12-07", sampleSize: 12,
  backtestErrorPct: 21.3, backtestWindowStart: "2026-12-02", backtestWindowEnd: "2026-12-05", backtestSampleSize: 8,
}];

function windowSpend(totalUsd, overrides = {}) {
  return {
    exactUsd: totalUsd, estimatedUsd: 0, totalUsd, priorExactUsd: 0, priorEstimatedUsd: 0, priorTotalUsd: 0,
    usdEstimated: false, antigravityListUsd: 0, totalTokens: 0, unpricedTokens: 0, cacheUnknownTokens: 0,
    cacheRangeOnlyTokens: 0, totalUnpricedTokens: 0, cacheUnknownRange: null, ...overrides,
  };
}
const estimated = windowSpend(6, { exactUsd: 4, estimatedUsd: 2, usdEstimated: true, estimateSources, priorTotalUsd: 5 });
const mostlyUnpriced = windowSpend(4, { totalTokens: 1200, unpricedTokens: 900, totalUnpricedTokens: 900, priorTotalUsd: 3 });
const rangeOnly = windowSpend(0, { totalTokens: 3000, cacheUnknownTokens: 3000, cacheRangeOnlyTokens: 3000,
  totalUnpricedTokens: 3000, cacheUnknownRange: [1, 3] });
const lane = (name, cost) => ({ name, lane: `team-${name.toLowerCase().replaceAll(" ", "-")}`, status: "active", ...cost });
const emptyLanes = Array.from({ length: 10 }, (_, index) => lane(`Group ${index + 1}`, windowSpend(0)));
const byLane = [
  lane("Release Engineering", windowSpend(8, { priorTotalUsd: 7 })),
  lane("Platform", estimated), lane("Ops", mostlyUnpriced), lane("Alpha", rangeOnly), ...emptyLanes,
];
const unmapped = lane("Other / unmapped", windowSpend(2));
const model = (name, spend) => ({ model: name, harness: "Studio", ...spend });
const longModel = "Example Model With A Long Name That Wraps On A Phone";
const byModel = [
  model(longModel, estimated), model(longModel, estimated), model("Alpha Model", rangeOnly),
  model("Subscription Model", windowSpend(0, { antigravityListUsd: 12 })),
  model("<synthetic>", estimated), model(" ", estimated), model("Empty Model", windowSpend(0)),
];
const byRoute = [
  { label: "Direct API", access: "team_subscription", calls: 2, usdEst: 18, usdEstimated: true },
  { label: "unmatched:example", access: "other", calls: 1, usdEst: null, usdRange: [1, 3] },
  { label: "Local", access: "", calls: 3, usdEst: null, usdRange: null },
];
// The weekly lane rows add up to $19 while Semon's window total is $20.
const weeklyBreakdown = {
  byLane: [
    lane("Weekly Release", windowSpend(9, { priorTotalUsd: 7 })), lane("Weekly Operations", windowSpend(8, { priorTotalUsd: 6 })),
    lane("Weekly Research", windowSpend(0)), lane("Weekly Support", windowSpend(0)), ...emptyLanes,
  ],
  unmapped: lane("Other / unmapped", windowSpend(2, { priorTotalUsd: 3 })),
  byModel: [model("Weekly Model", windowSpend(20, { priorTotalUsd: 16 }))],
  byRoute: [{ label: "Weekly API", access: "", calls: 7, usdEst: 20 }],
};
const monthlyBreakdown = {
  byLane: [lane("Monthly Research", windowSpend(12))],
  unmapped: lane("Other / unmapped", windowSpend(0)),
  byModel: [model("Monthly Model", windowSpend(12))],
  byRoute: [{ label: "Monthly API", access: "", calls: 1, usdEst: 12 }],
};
const rangeOnlyBreakdown = {
  byLane: [lane("Range-only Research", rangeOnly)],
  unmapped: lane("Other / unmapped", windowSpend(0)),
  byModel: [model("Alpha Model", rangeOnly)],
  byRoute: [],
};
const series = [
  { bucket: "2026-12-06", partial: false, pricedUsd: 9, completedGoals: 0, costPerGoalDone: null },
  { bucket: "2026-12-07", partial: false, pricedUsd: 11, completedGoals: 1, costPerGoalDone: 11 },
];
const todayPriorSeries = [
  { bucket: "2026-12-04", partial: false, pricedUsd: 4, completedGoals: 1, costPerGoalDone: 4 },
  { bucket: "2026-12-05", partial: false, pricedUsd: 12, completedGoals: 3, costPerGoalDone: 4 },
];
const weeklySeries = [
  { bucket: "2026-12-02", partial: false, pricedUsd: 6, completedGoals: 3, costPerGoalDone: 2 },
  { bucket: "2026-12-03", partial: false, pricedUsd: 3, completedGoals: 3, costPerGoalDone: 1 },
  { bucket: "2026-12-04", partial: false, pricedUsd: 3, completedGoals: 3, costPerGoalDone: 1 },
  { bucket: "2026-12-05", partial: false, pricedUsd: 3, costPerGoalDone: 1 },
  { bucket: "2026-12-06", partial: false, pricedUsd: 8, completedGoals: 3, costPerGoalDone: 8 / 3 },
  { bucket: "2026-12-07", partial: false, pricedUsd: 3, completedGoals: 3, costPerGoalDone: 1 },
  { bucket: "2026-12-08", partial: true, pricedUsd: 3, completedGoals: 3, costPerGoalDone: 1 },
];
const weeklyPriorSeries = [
  { bucket: "2026-11-25", partial: false, pricedUsd: 3, completedGoals: 3, costPerGoalDone: 1 },
  { bucket: "2026-11-26", partial: false, pricedUsd: 10, completedGoals: 1, costPerGoalDone: 10 },
  { bucket: "2026-11-27", partial: false, pricedUsd: 30, costPerGoalDone: 10 },
  { bucket: "2026-11-28", partial: false, pricedUsd: 30, completedGoals: 3, costPerGoalDone: 10 },
  { bucket: "2026-11-29", partial: false, pricedUsd: 6, completedGoals: 3, costPerGoalDone: 2 },
  { bucket: "2026-11-30", partial: false, pricedUsd: 4.5, completedGoals: 3, costPerGoalDone: 1.5 },
  { bucket: "2026-12-01", partial: false, pricedUsd: 30, completedGoals: 3, costPerGoalDone: 10 },
];
const dashboard = { generatedAt: now, githubPrs: [], sourceFreshness: [], spend: { observedAt: now } };

function costResponses(range, fromDate) {
  const today = range === "today";
  const rolling = range === "24h";
  const noGoals = range === "30d";
  const missingBounds = range === "custom" && fromDate === "2026-12-04";
  const empty = range === "custom" && fromDate === "2026-12-05";
  const rangeOnly = range === "custom" && !empty && !missingBounds;
  const comparisonBasis = today ? "same_time_yesterday" : "semon_window";
  const from = range === "7d" ? "2026-12-02T06:00:00Z" : "2026-12-06T06:00:00Z";
  const completedGoals = noGoals ? 0 : today ? 1 : 12;
  const priorCompletedGoals = today || noGoals ? 4 : 12;
  const mergedPrs = 4;
  // Factory differs from the selected Semon total, including a numeric zero for range-only usage.
  const pricedUsd = today ? todayPricedUsd : noGoals ? 12 : rangeOnly ? 0 : 28;
  const selectedPricedUsd = rangeOnly ? null : empty ? 0 : range === "7d" ? 20 : pricedUsd;
  const spend = {
    observedAt: now, todayObservedAt: now, pricedUsd, costPerGoalDone: completedGoals ? pricedUsd / completedGoals : null,
    costPerMergedPr: pricedUsd / 9, ...(today || rangeOnly ? { completedGoals: 7 } : {}), mergedPrs: 9,
  };
  const unpriced = empty ? null : {
    unpricedTokens: rangeOnly ? 0 : 900, cacheUnknownTokens: 3000, cacheRangeOnlyTokens: today ? 0 : 3000,
    estimatedUsd: today ? 2 : 0, estimatedTokens: today ? 3000 : 0, cacheUnknownRange: [1, 3],
    estimateSources: today ? estimateSources : [],
    byHarness: [{ harness: "Studio", unpricedTokens: rangeOnly ? 0 : 900, cacheUnknownRange: rangeOnly ? [1, 3] : null }],
  };
  const completeDelta = {
    comparisonBasis, completeDays: 2, pricedUsd: selectedPricedUsd, priorPricedUsd: 16,
    completedGoals: missingBounds ? null : completedGoals, priorCompletedGoals: missingBounds ? null : priorCompletedGoals,
    mergedPrs: missingBounds ? null : mergedPrs, priorMergedPrs: missingBounds ? null : today ? 2 : 4,
    costPerGoalDone: selectedPricedUsd === null || !completedGoals || missingBounds ? null : selectedPricedUsd / completedGoals,
    costPerMergedPr: selectedPricedUsd === null || missingBounds ? null : selectedPricedUsd / mergedPrs,
    priorCostPerGoalDone: missingBounds ? null : 16 / priorCompletedGoals, priorCostPerMergedPr: missingBounds ? null : today ? 8 : 4,
  };
  return {
    "/v1/factory": {
      range, from, to: now, granularity: "day", timeZone, spendTimeZone: timeZone, todayTimeZone: timeZone,
      todayPricedUsd, series: noGoals ? series.slice(0, 1) : range === "7d" ? weeklySeries : series, spend,
    },
    "/v1/analytics/summary": {
      from, to: now, spend,
      delivery: { priorRange: { to: from, series: range === "7d" ? weeklyPriorSeries : todayPriorSeries } },
      cost: {
        completeDelta,
        unpriced: today ? null : unpriced,
        todayUnpriced: today ? unpriced : null,
        todayCompare: { mode: "same_time_yesterday", currentUsd: todayPricedUsd, priorUsd: 16, estimatedUsd: 2 },
        digest: { byLane: [{ lane: "Old digest lane", todayUsd: 99 }] },
        windowBreakdown: rolling ? null : {
          comparisonBasis, timeZone, pricedUsd: completeDelta.pricedUsd,
          ...(today ? { byLane, unmapped, byModel, byRoute }
            : noGoals ? monthlyBreakdown : rangeOnly ? rangeOnlyBreakdown
            : empty ? { byLane: [], unmapped: windowSpend(0), byModel: [], byRoute: [] } : weeklyBreakdown),
        },
      },
      quality: {}, adoption: {},
    },
  };
}

async function assertLayout(page, panel) {
  const overflow = await panel.evaluate((node) => {
    const root = document.documentElement;
    return [root, node, ...node.querySelectorAll(".cost-row, .cost-row > span, .cost-row-values")]
      .filter((item) => item.getClientRects().length && item.scrollWidth > item.clientWidth)
      .map((item) => item.className || item.tagName);
  });
  assert.deepEqual(overflow, []);
  if (page.viewportSize().width === 390) {
    const undersized = await panel.locator("button:visible").evaluateAll((buttons) => buttons.flatMap((button) => {
      const { width, height } = button.getBoundingClientRect();
      return width >= 44 && height >= 44 ? [] : [button.textContent];
    }));
    assert.deepEqual(undersized, []);
  }
}

test("Chromium renders selected-window Cost figures, breakdowns, and comparisons", { timeout: 60_000 }, async () => {
  const requests = [];
  const server = createServer((incoming, outgoing) => {
    const { pathname, searchParams } = new URL(incoming.url, "http://127.0.0.1");
    if (pathname === "/") return outgoing.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    if (!pathname.startsWith("/v1/")) return outgoing.writeHead(204).end();
    const range = searchParams.get("range") ?? (searchParams.has("from") ? "custom" : "7d");
    requests.push({ pathname, range, zone: searchParams.get("tz") });
    const response = costResponses(range, searchParams.get("from"))[pathname] ?? {
      "/v1/dashboard": dashboard, "/v1/semon/analytics": {}, "/v1/hosts": [], "/v1/lanes": [], "/v1/decisions": [],
      "/v1/adoption": { products: [], pageViews: [], publications: [] },
    }[pathname] ?? {};
    return outgoing.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(response));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch();
    for (const [width, height, colorScheme] of [[390, 844, "light"], [390, 844, "dark"], [1280, 800, "light"]]) {
      const page = await browser.newPage({ viewport: { width, height }, colorScheme, hasTouch: width === 390, timezoneId: timeZone, serviceWorkers: "block" });
      page.setDefaultTimeout(5000);
      await page.clock.setFixedTime(new Date(now));
      const panel = page.locator("#analytics-cost");
      const body = panel.locator(".panel-body");
      const spend = panel.locator('[data-drill-target="spend"]');
      const goal = panel.locator('[data-drill-target="cost-per-goal"]');
      const pr = panel.locator(".kpi-cell").filter({ hasText: "Cost per merged PR" });
      const card = (heading) => panel.locator(".band").filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
      const lanes = card("Spend by Lane");
      const models = card("Top Models");
      const routes = card("By Route & Access");
      const assertBreakdownComparison = async (caption) => {
        for (const breakdown of [lanes, models]) {
          const label = breakdown.getByText(caption, { exact: true });
          await label.waitFor();
          assert.equal(await label.count(), 1);
        }
        assert.doesNotMatch(await routes.innerText(), /Compared with|\bvs\b|previous|prior/i);
      };
      const breakdownValue = (section, name) => section.locator(".cost-row")
        .filter({ has: page.getByText(name, { exact: true }) }).locator(".cost-row-values > :first-child");
      const load = async (range, expected, section = panel, fromDate = "2026-12-06") => {
        const dates = range === "custom" ? `&from=${fromDate}&to=2026-12-07` : "";
        await page.goto(`${origin}/#analytics/cost?range=${range}${dates}&compare=on`, { waitUntil: "domcontentloaded" });
        await section.getByText(expected, { exact: true }).first().waitFor();
      };
      await load("today", "Compared with same time yesterday", lanes);
      await assertBreakdownComparison("Compared with same time yesterday");
      assert.equal(await spend.locator(".kpi-val").innerText(), "$21.00");
      assert.equal(await spend.locator(".kpi-val").count(), 1);
      assert.match(await spend.innerText(), /Partial total · 900 tokens unpriced \(Studio\)/);
      assert.doesNotMatch(await spend.innerText(), /range/);
      const estimate = spend.getByRole("button", { name: "Includes $2.00 estimated" });
      const explanation = "Estimated from the last 7 days' cache mix · backtest error +21% (Dec 2–5)";
      assert.equal(await estimate.getAttribute("title"), explanation);
      assert.equal(await estimate.getAttribute("aria-expanded"), "false");
      if (width === 390) await estimate.tap();
      else await estimate.click();
      await spend.getByText(explanation, { exact: true }).waitFor();
      assert.equal(await estimate.getAttribute("aria-expanded"), "true");
      assert.match(await goal.innerText(), /1 goal · change hidden below 3/);
      assert.match(await pr.innerText(), /4 merged PRs · prior period below 3/);
      assert.doesNotMatch((await goal.innerText()) + (await pr.innerText()), /%/);
      assert.equal(await lanes.locator(".cost-row:visible").count(), 12);
      await lanes.getByRole("button", { name: "Show all 14 lanes" }).click();
      const visible = lanes.locator(".cost-row:visible");
      assert.equal(await visible.count(), 16);
      for (const entry of byLane) await lanes.getByText(entry.name, { exact: true }).waitFor();
      assert.match(await lanes.innerText(), /Other \/ unmapped/);
      assert.match(await visible.filter({ hasText: "Alpha" }).innerText(), /Unpriced · 3K tokens · \$1\.00–\$3\.00 est\./);
      assert.match(await visible.filter({ hasText: "Ops" }).innerText(), /Partial/);
      assert.doesNotMatch(await visible.filter({ hasText: "Ops" }).innerText(), /%/);
      assert.match(await visible.filter({ hasText: "Group 10" }).innerText(), /\$0\.00/);
      assert.equal(await breakdownValue(lanes, "Release Engineering").innerText(), "$8.00");
      assert.equal(await breakdownValue(lanes, "Total").innerText(), "$21.00");
      assert.doesNotMatch(await lanes.innerText(), /team-|Old digest lane/);
      await lanes.getByRole("button", { name: "Show top 10" }).click();
      assert.equal(await visible.count(), 12);
      await lanes.getByText("Other / unmapped", { exact: true }).waitFor();
      assert.equal(await models.locator(".cost-row").count(), 3);
      await models.getByText(`${longModel} · Studio`, { exact: true }).waitFor();
      await models.getByRole("heading", { name: "Excluded from priced total" }).waitFor();
      const modelEstimate = models.getByRole("button", { name: "$6.00 est." });
      await modelEstimate.click();
      await models.getByText(explanation, { exact: true }).waitFor();
      assert.match(await models.innerText(), /Alpha Model · Studio\s+3K tokens\s+\$1\.00–\$3\.00 range/);
      const listOnly = models.locator("h3 ~ .cost-row").filter({ hasText: "Subscription Model · Studio" });
      assert.match(await listOnly.innerText(), /\$12\.00 list price/);
      assert.doesNotMatch(await models.innerText(), /Unavailable|<synthetic>|Empty Model|\$0\.00/);
      assert.match(await routes.innerText(), /Direct API · team subscription\s+\$18\.00 est\.\s+2 calls/);
      assert.match(await routes.innerText(), /Other\s+\$1\.00–\$3\.00 range\s+1 call/);
      assert.match(await routes.innerText(), /Local\s+Unpriced\s+3 calls/);
      assert.doesNotMatch(await routes.innerText(), /unmatched:|Other · other/i);
      const costCopy = await body.innerText();
      assert.doesNotMatch(costCopy, /previous daily averages|America\/Chicago/);
      const presets = panel.getByRole("group", { name: "Analytics time range", exact: true });
      const activePreset = presets.getByRole("button", { pressed: true });
      const mobileRange = page.locator(".topbar .analytics-range-btn");
      const period = width === 390 ? mobileRange.locator("> span:first-child") : activePreset;
      const headerLabel = await period.innerText();
      assert.equal(headerLabel.split(" · ")[0], "Today");
      const headerZone = width === 390 ? headerLabel.split(" · ")[1] : await panel.locator(".cost-zone").innerText();
      assert.equal(headerZone, timeZone);
      assert.deepEqual(spendContextFindings([{ route: "Cost", header: { period: [headerLabel.split(" · ")[0]], timeZone: [headerZone] },
        cards: { period: costCopy.split("\n").map((text) => text.trim()).filter((text) => text === "Today"),
          timeZone: costCopy.includes(timeZone) ? [timeZone] : [] } }]), []);
      const copy = [{ area: "Cost", text: costCopy }];
      if (width === 390) {
        const info = page.getByRole("button", { name: "About this tab" });
        await info.click();
        copy.push({ area: "Cost info", text: await page.locator("#analytics-mobile-info").innerText() });
        await info.click();
      }
      assert.deepEqual(ownerContentFindings(copy), []);
      await assertLayout(page, panel);
      const chart = panel.locator('[data-metric="costPerGoalDone"]');
      const inspectGoalCost = async (index) => {
        await chart.locator(".analytics-hit").nth(index).dispatchEvent("click");
        return chart.locator(".analytics-readout").innerText();
      };
      const zero = await inspectGoalCost(0);
      assert.match(zero, /No goal finished/);
      assert.doesNotMatch(zero, /Unavailable|\bvs\b|%/);
      const one = await inspectGoalCost(1);
      assert.match(one, /\$11\.00/);
      assert.doesNotMatch(one, /\bvs\b|%/);
      const spendReadout = panel.locator('[data-metric="pricedUsd"] .analytics-readout');
      assert.match(await spendReadout.innerText(), /\$11\.00.*vs \$12\.00/s);

      await lanes.getByRole("button", { name: "Show all 14 lanes" }).click();
      if (width === 390) {
        await mobileRange.click();
        const menu = page.getByRole("menu", { name: "Analytics time range", exact: true });
        const compare = menu.getByRole("menuitemcheckbox", { name: "Compare prior period", exact: true });
        assert.equal(await compare.getAttribute("aria-checked"), "true");
        await menu.getByRole("menuitem", { name: "7d", exact: true }).click();
      } else {
        const compare = panel.getByRole("button", { name: "Compare prior", exact: true });
        assert.equal(await compare.getAttribute("aria-pressed"), "true");
        await presets.getByRole("button", { name: "7d", exact: true }).click();
        assert.equal(await activePreset.innerText(), "7d");
        assert.equal(await compare.getAttribute("aria-pressed"), "true");
      }
      await assertBreakdownComparison("Compared with prior window");
      await lanes.getByRole("button", { name: "Show top 10" }).waitFor();
      assert.equal(await visible.count(), 16);
      assert.equal(await breakdownValue(lanes, "Weekly Release").innerText(), "$9.00");
      assert.equal(await breakdownValue(lanes, "Weekly Operations").innerText(), "$8.00");
      assert.equal(await breakdownValue(lanes, "Other / unmapped").innerText(), "$2.00");
      assert.equal(await breakdownValue(lanes, "Total").innerText(), "$20.00");
      assert.equal(await spend.locator(".kpi-val").innerText(), "$20.00");
      assert.equal(await goal.locator(".kpi-val").innerText(), "$1.67");
      assert.equal(await pr.locator(".kpi-val").innerText(), "$5.00");
      assert.match(await spend.locator(".comparison-badge").innerText(), /\+25% vs prior window/);
      assert.equal(await breakdownValue(models, "Weekly Model · Studio").innerText(), "$20.00");
      assert.equal(await breakdownValue(routes, "Weekly API").innerText(), "$20.00");
      assert.equal(await lanes.getByText("Release Engineering", { exact: true }).count(), 0);
      assert.equal(await models.getByText(`${longModel} · Studio`, { exact: true }).count(), 0);
      assert.equal(await routes.getByText("Direct API · team subscription", { exact: true }).count(), 0);
      await lanes.getByRole("button", { name: "Show top 10" }).click();
      assert.match(await spend.innerText(), /Partial total · 3\.9K tokens unpriced \(Studio\) · \$1\.00–\$3\.00 range/);
      assert.equal(await spend.getByRole("button", { name: /estimated/ }).count(), 0);
      assert.match(await goal.innerText(), /12 goals/);
      assert.match(await goal.locator(".pill").innerText(), /\+25%/);
      assert.match(await pr.locator(".pill").innerText(), /\+25%/);
      assert.match(await inspectGoalCost(0), /\$2\.00.*vs \$1\.00.*\+100%/s);
      for (const [offset, sample] of ["one prior goal", "missing prior count", "missing current count"].entries()) {
        const lowSample = await inspectGoalCost(offset + 1);
        assert.match(lowSample, /\$1\.00/, sample);
        assert.doesNotMatch(lowSample, /\bvs\b|%/, sample);
      }
      assert.match(await inspectGoalCost(4), /\$2\.67.*vs \$2\.00.*\+33\.3%/s);
      assert.match(await inspectGoalCost(5), /\$1\.00.*vs \$1\.50.*-33\.3%/s);
      const partial = await inspectGoalCost(6);
      assert.match(partial, /\$1\.00.*partial/s);
      assert.doesNotMatch(partial, /\bvs\b|%/);

      const priorStroke = '[stroke="var(--series-baseline)"]';
      const priorTrace = chart.locator(`path${priorStroke}:visible`);
      const priorPoints = chart.locator(`circle${priorStroke}:visible`);
      const x = (index) => (index + 0.5) * (360 / weeklySeries.length);
      assert.deepEqual(await chart.locator(".analytics-y span").allTextContents(), ["$4.00", "$2.00", "$0.00"]);
      assert.equal(await priorTrace.count(), 1);
      assert.equal(await priorTrace.getAttribute("stroke-dasharray"), "3 2");
      assert.equal(await priorTrace.getAttribute("d"), `M${x(4)} 62L${x(5)} 75.5`);
      assert.equal(await priorPoints.count(), 1);
      assert.equal(await priorPoints.getAttribute("cx"), String(x(0)));
      assert.equal(await priorPoints.getAttribute("cy"), "89");
      await assertLayout(page, panel);
      await load("30d", "Cost per goal done unavailable — no goals completed in this period");
      assert.equal(await goal.count(), 0);
      assert.equal(await breakdownValue(lanes, "Monthly Research").innerText(), "$12.00");
      assert.equal(await breakdownValue(lanes, "Total").innerText(), "$12.00");
      assert.equal(await spend.locator(".kpi-val").innerText(), "$12.00");
      assert.equal(await breakdownValue(models, "Monthly Model · Studio").innerText(), "$12.00");
      assert.equal(await breakdownValue(routes, "Monthly API").innerText(), "$12.00");
      await load("custom", "Range-only Research", lanes);
      assert.equal(await breakdownValue(lanes, "Total").innerText(), "Unavailable");
      assert.equal(await spend.locator(".kpi-val").innerText(), "Unavailable");
      assert.match(await spend.innerText(), /No priced spend · 3K tokens unpriced \(Studio\) · \$1\.00–\$3\.00 range/);
      assert.equal(await goal.count(), 0);
      assert.equal(await pr.count(), 0);
      assert.equal(await panel.locator(".cost-unit-note").innerText(),
        "Cost per goal done and Cost per merged PR unavailable — no priced spend");
      await load("custom", "$0.00", spend, "2026-12-05");
      assert.equal(await breakdownValue(lanes, "Total").innerText(), "$0.00");
      assert.equal(await goal.locator(".kpi-val").innerText(), "$0.00");
      assert.equal(await pr.locator(".kpi-val").innerText(), "$0.00");
      await load("custom", "Cost per goal done and Cost per merged PR unavailable — spend report has no matching count window", panel, "2026-12-04");
      assert.equal(await spend.locator(".kpi-val").innerText(), "$28.00");
      assert.equal(await goal.count(), 0);
      assert.equal(await pr.count(), 0);
      await load("24h", "Breakdowns are shown for calendar ranges.");
      assert.equal(await body.getByText("Breakdowns are shown for calendar ranges.", { exact: true }).count(), 3);
      assert.doesNotMatch(await body.innerText(), /Old digest lane/);
      await page.close();
    }
    assert(requests.some(({ pathname, range, zone }) => pathname === "/v1/analytics/summary" && range === "today" && zone === timeZone));
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
