import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { validateSanitizedFixture } from "./sanitize-fixture.mjs";

// Chart IDs from dashboard-v2.html's costSeries and deliverySeries. Dimensions
// come from populated digest groups and mergedPrsByRepo in the recording.
const charts = {
  cost: {
    costPerGoalDone: [],
    pricedUsd: ["lane", "model", "route-access"],
  },
  delivery: {
    interactionsPerMergedPr: [],
    completedGoals: [],
    mergedPrs: ["repository"],
    ownerInteractions: [],
    typedMessages: [],
    decisionPrompts: [],
  },
};

const range = "30d";
const readyChart = ".analytics-multiple";
const info = "#analytics-mobile-info";
const readout = ".analytics-readout > strong";
const badges = ".analytics-readout > .pill";
const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const bucketText = (row) => day.format(new Date(row.bucket));
const valueFor = (row, key) => key === "interactionsPerMergedPr" ? row.ownerInteractions / row.mergedPrs : row[key];

export async function ui29Journeys(helperPath) {
  const { assertAnalyticsBreakdowns } = await import(pathToFileURL(helperPath).href);
  const fixture = validateSanitizedFixture(JSON.parse(await readFile(process.env.PWA_GATE_FIXTURE, "utf8")));
  const factory = fixture.responses[`/v1/factory?range=${range}`];
  const summary = fixture.responses[`/v1/analytics/summary?range=${range}`];
  const index = factory.series.findLastIndex((row) => !row.partial && Number.isFinite(row.costPerGoalDone));
  const lastComplete = factory.series.findLastIndex((row) => !row.partial);
  const current = factory.series[index];
  const prior = summary.delivery.priorRange.series[index];
  const driverData = summary.cost.digest;
  const segments = {
    lane: driverData.byLane,
    model: driverData.byModel,
    "route-access": driverData.byRoute,
    repository: summary.delivery.mergedPrsByRepo,
  };
  if (!current || !prior || current.partial || prior.partial ||
      Object.values(segments).some((rows) => !rows.length)) {
    throw new Error("UI-29 fixture is missing the comparison buckets or populated breakdown groups");
  }

  return Object.entries(charts).map(([surface, metrics]) => {
    const hash = `#analytics${surface === "cost" ? "/cost" : ""}?range=${range}`;
    const ready = `#analytics-${surface}:has(${readyChart})`;
    const chartSelector = `${ready} ${readyChart}`;
    const inventory = {};
    const bindings = {};
    for (const [metric, dimensions] of Object.entries(metrics)) {
      const value = valueFor(current, metric);
      const previous = valueFor(prior, metric);
      if (!Number.isFinite(value) || !Number.isFinite(previous) || previous <= 0) {
        throw new Error(`UI-29 fixture lacks a comparable pair for ${surface}/${metric}`);
      }
      const change = (value / previous - 1) * 100;
      const formatted = surface === "cost" ? money.format(value)
        : value !== 0 && Math.abs(value) < 1 ? value.toLocaleString("en-US", { maximumFractionDigits: 2 }) : decimal.format(value);
      inventory[metric] = { dimensions, comparisons: ["prior"] };
      bindings[metric] = {
        selector: `[data-metric="${metric}"]`,
        populated: readout,
        expectedValue: `${bucketText(current)} · ${formatted}`,
        badges,
        // No add action or segment-detail target exists in these product charts.
        // Keep the dimension inventory intact so the helper can report the gap.
        dimensions: {},
        comparisons: {
          prior: {
            selector: badges,
            delta: `${change >= 0 ? "+" : ""}${decimal.format(change)}%`,
            openInfo: (page) => page.getByRole("button", { name: "About this tab", exact: true }).click(),
            info,
            periodSelector: ".analytics-compare-note",
            period: bucketText(prior),
          },
        },
      };
    }

    const prepare = async (page) => {
      const previous = page.getByRole("button", { name: "Previous bucket", exact: true });
      for (let step = index; step < lastComplete; step++) await previous.click();
    };

    return [`ui29-${surface}`, hash, async (page, _context, state) => {
      await prepare(page);
      const panel = page.locator(ready);
      const chartObservations = await panel.locator(readyChart).evaluateAll((nodes) => nodes.map((node) => ({
        metric: node.dataset.metric,
        readout: node.querySelector(".analytics-readout")?.innerText,
        controls: [...node.querySelectorAll("button, [role=button], a, select")].map((control) =>
          control.getAttribute("aria-label") || control.textContent.trim()),
      })));
      const rowGroups = await panel.locator(".band:has(.analytics-row):visible").evaluateAll((groups) => groups.map((group) => ({
        title: group.querySelector("h2")?.textContent,
        rows: [...group.querySelectorAll(".analytics-row")].map((row) => ({
          text: row.innerText,
          tag: row.tagName,
          role: row.getAttribute("role"),
          tabIndex: row.getAttribute("tabindex"),
          interactiveChildren: row.querySelectorAll("button, a, [role=button], [tabindex]").length,
        })),
      })));
      const infoButton = page.getByRole("button", { name: "About this tab", exact: true });
      await infoButton.click();
      const infoText = await page.locator(info).innerText();
      await infoButton.click();
      state.ui29 = {
        range, currentBucket: current.bucket, priorBucket: prior.bucket, inventory,
        fixtureSegments: Object.fromEntries(Object.values(metrics).flat().map((dimension) => [dimension, segments[dimension]])),
        charts: chartObservations, rowGroups, infoText,
        comparisonNotes: await panel.locator(".analytics-compare-note:visible").allInnerTexts(),
        kpis: await panel.locator(".kpi .pill:visible").allInnerTexts(),
      };
      state.ui29.helper = "started";
      try {
        state.ui29.observations = await assertAnalyticsBreakdowns(page, {
          inventory: { [surface]: inventory },
          routes: { [surface]: { url: new URL(hash, page.url()).href, ready, charts: chartSelector, bindings, prepare } },
        });
        state.ui29.helper = "passed";
      } catch (error) {
        const missing = error.name === "TimeoutError" && error.message.includes("analytics-compare-note");
        state.ui29.helper = missing ? "comparison-period-target-missing"
          : error.name === "AssertionError" ? "assertion-failed" : "adapter-or-browser-error";
        throw error;
      }
    }, { serviceWorkers: "block" }];
  });
}
