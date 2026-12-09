import assert from "node:assert/strict";
import { test } from "node:test";
import {
  alertFindings, amberPaint, decisionEmptyFindings, duplicateMetricFindings, freshnessFindings,
  ownerContentFindings, refreshFindings, spacingFindings, spendContextFindings,
  freshnessTextFindings,
  visibleIconNameFindings,
} from "./owner-experience.mjs";

test("visible icon-name audit catches ligature text but ignores ordinary labels", () => {
  assert.deepEqual(visibleIconNameFindings([
    { className: "material-symbols-outlined", text: "cost" },
    { className: "tab-label", text: "Cost" },
    { className: "material-symbols-outlined", text: "Cost" },
  ]), ["visible icon name: cost"]);
});

test("owner copy accepts human wording and rejects implementation details", () => {
  assert.deepEqual(ownerContentFindings([{ area: "goal", text: "Release readiness is on track" }]), []);
  assert.deepEqual(ownerContentFindings([
    { area: "home", text: "Exact-priced coverage from source-reported metered digest tokens" },
    { area: "goal", text: "key_results_completed 0.55 / 1 a1b2c3d" },
    { area: "next step", text: "Review pull request #123" },
  ]), ["home: internal pricing wording", "goal: raw identifier, timestamp, or ratio", "next step: raw identifier, timestamp, or ratio"]);
});

test("owner copy distinguishes raw decimal ratios, metric keys, and SHAs from human text", () => {
  for (const text of ["3/3 hosts", "2/3 hit", "Due 12/09", "12345678", "defaced", "acceded"]) {
    assert.deepEqual(ownerContentFindings([{ area: "owner", text }]), [], text);
  }
  for (const text of ["0.55 / 1", "1 / 2.5", "0.55/1.5", "key_results_completed", "p95_latency", "a1b2c3d"]) {
    assert.deepEqual(ownerContentFindings([{ area: "owner", text }]),
      ["owner: raw identifier, timestamp, or ratio"], text);
  }
});

test("amber paint accepts RGB and visible RGBA, including colors from a child dot", () => {
  assert.equal(amberPaint(["rgb(132, 80, 18)"]), true);
  assert.equal(amberPaint(["rgb(243, 189, 115)"]), true);
  assert.equal(amberPaint(["rgb(190, 130, 35)"]), true);
  assert.equal(amberPaint(["rgba(190, 130, 35, 0.7)"]), true);
  assert.equal(amberPaint(["rgba(190, 130, 35, 0)", "rgb(100, 100, 100)"]), false);
});

test("freshness accepts an unlabelled fresh source and accessible stale controls, rejects regressions", () => {
  const stale = { source: "semon:rollup", state: "stale", tag: "BUTTON", type: "button",
    ariaLabel: "Spend data stale", title: "Updated 12 minutes ago",
    detail: "Updated 12 minutes ago", amber: true };
  assert.deepEqual(freshnessFindings({ header: [{ source: "semon:rollup", state: "fresh" }],
    cards: [{ source: "semon:rollup", state: "fresh" }] }), []);
  assert.deepEqual(freshnessFindings({ header: [stale], cards: [{ ...stale }] }), []);
  assert.deepEqual(freshnessFindings({}), []);
  assert.deepEqual(freshnessFindings({
    header: [stale, { source: "shared", state: "fresh" }],
    cards: [{ source: "shared", state: "fresh" }, { source: "card-only", state: "fresh" }],
  }), []);
  assert.deepEqual(freshnessFindings({ cards: [{ source: "ui", state: "fresh", marker: true }] }),
    ["ui: fresh item has freshness chrome"]);
  const forbiddenLabels = ["Updated 09:10", "as of 09:10", "synced 09:10", "· stale"];
  assert.deepEqual(freshnessFindings({
    header: forbiddenLabels.map((label, index) => ({ source: `source-${index}`, state: "fresh", label })),
    cards: forbiddenLabels.map((_, index) => ({ source: `source-${index}`, state: "fresh" })),
  }), forbiddenLabels.map((_, index) => `source-${index}: fresh item has freshness chrome`));
  assert.deepEqual(freshnessFindings({
    header: [{ source: "semon:rollup", state: "fresh", label: "Updated just now" }],
    cards: [{ source: "semon:rollup", state: "stale", tag: "SPAN", label: "· stale" }],
  }), ["semon:rollup: fresh item has freshness chrome", "semon:rollup: header/cards freshness disagrees",
    "semon:rollup: stale marker is not an accessible amber detail button"]);
});

test("freshness text accepts source prose and rejects visible freshness labels", () => {
  assert.deepEqual(freshnessTextFindings([
    { area: "alert prose", text: "Feed has not synced yet" },
    { area: "stale marker detail", text: "Updated 12 minutes ago", state: "stale" },
    { area: "stale marker tooltip", text: "as of 09:10", state: "stale" },
  ]), []);
  assert.deepEqual(freshnessTextFindings([
    { area: "header", text: "Updated just now" }, { area: "card", text: "Today · as of 09:10" },
    { area: "summary", text: "Spend · synced 09:10" }, { area: "tile", text: "Spend · stale" },
  ]), ["header: freshness label is visible", "card: freshness label is visible",
    "summary: freshness label is visible", "tile: freshness label is visible"]);
});

test("metric bindings reject duplicate Today totals and allow distinct KPIs with the same value", () => {
  const spend = { metric: "today-spend", name: "Today's spend", value: "$61.68" };
  assert.deepEqual(duplicateMetricFindings([spend, { ...spend, name: "Metered Spend" }]),
    ["duplicate metric today-spend: Today's spend, Metered Spend"]);
  assert.deepEqual(duplicateMetricFindings([
    spend, { metric: "cost-per-goal", name: "Cost per goal done", value: "$61.68" },
  ]), []);
  for (const value of ["0", "1", "—"]) {
    assert.deepEqual(duplicateMetricFindings([{ ...spend, value }, { metric: "goals", name: "Goals done", value }]), []);
  }
});

test("spend context accepts one header period and timezone and rejects repeated card context", () => {
  const clean = [{ route: "Analytics Cost Today", header: { period: ["Today"], timeZone: ["Asia/Shanghai"] },
    cards: { period: [], timeZone: [] } }];
  assert.deepEqual(spendContextFindings(clean), []);
  assert.deepEqual(spendContextFindings([{ ...clean[0], header: { period: ["Today", "Today"], timeZone: [] },
    cards: { period: ["Today"], timeZone: ["Asia/Shanghai", "Asia/Shanghai"] },
    headerFreshnessLabels: ["Updated just now"], cardFreshnessLabels: ["as of 09:10"] }]), [
    "Analytics Cost Today: header has 2 period labels", "Analytics Cost Today: header has 0 timeZone labels",
    "Analytics Cost Today: period appears in the body", "Analytics Cost Today: timezone repeated in the body",
    "Analytics Cost Today: freshness labels appear in the header", "Analytics Cost Today: freshness labels appear in cards",
  ]);
});

test("decision empty-state check handles recent history and no-history fixtures", () => {
  const recent = { pendingCount: 0, recentCount: 2, waitingBar: true, waitingLines: 1,
    recentHeading: true, recentItems: 2, ownerItems: 1, coaseItems: 1, statusPills: true, compactControl: true,
    oversizedTitle: false, blankBelowViewportRatio: 0.25 };
  assert.deepEqual(decisionEmptyFindings(recent), []);
  assert.deepEqual(decisionEmptyFindings({ ...recent, waitingBar: false, waitingLines: 0,
    recentHeading: false, recentItems: 0, ownerItems: 0, coaseItems: 0, statusPills: false, compactControl: false,
    oversizedTitle: true, blankBelowViewportRatio: 0.75 }), [
    "Decisions leaves more than half the viewport blank despite available history", "missing one-line Nothing waiting for you bar",
    "missing Recently decided items", "Recently decided must include owner and Coase items",
    "recent decisions need outcome/status pills", "missing compact Pending · Recent · All control",
    "oversized Pending title duplicates the folder control",
  ]);
  assert.deepEqual(decisionEmptyFindings({ ...recent, recentCount: 0, recentHeading: false, recentItems: 0, blankBelowViewportRatio: 0.75 }), []);
  assert.deepEqual(decisionEmptyFindings({ ...recent, recentCount: 0 }), ["empty history must not show Recently decided"]);
});

test("alert titles and severity allow clean alerts, reject clipped or raw metadata", () => {
  const now = Date.parse("2026-12-09T00:00:00Z");
  assert.deepEqual(alertFindings([{ title: "Review backup health", severity: "Critical", dueAt: "2026-12-12T00:00:00Z" }], now), []);
  assert.deepEqual(alertFindings([
    { title: "System & Health · Al…", severity: "Critical", dueAt: "2026-12-20T00:00:00Z" },
    { title: "4f1e5c11-4510-4acf-86c8-365fbc0e5231 2026-12-20T09:30:00Z", severity: "Warning" },
    { title: "A full alert title clipped by CSS", clipped: true },
  ], now), ["alert title is truncated", "future alert due more than 7 days away is Critical",
    "alert title exposes a raw identifier or timestamp", "alert title is truncated"]);
});

test("owner card spacing accepts aligned views and reports outliers", () => {
  assert.deepEqual(spacingFindings([{ page: "Home", top: 24 }, { page: "Analytics", top: 29 }]), []);
  assert.deepEqual(spacingFindings([{ page: "Home", top: 24 }, { page: "Alerts", top: 40 }]),
    ["Alerts: card top spacing differs by more than 8px"]);
});

test("refresh presentation accepts the measured top bar and rejects flashes, clipping, and missing fade", () => {
  const line = { viewport: 390, left: 0, right: 390, top: 66, bottom: 68, height: 2, barBottom: 68 };
  const good = { frames: [line], safeAreaTop: 24, fastVisibleFrames: 0, firstVisibleMs: 300, fadeSteps: 5 };
  assert.deepEqual(refreshFindings(good), []);
  assert.deepEqual(refreshFindings({ ...good, frames: [line, { ...line, clipped: true }],
    fastVisibleFrames: 1, firstVisibleMs: null, fadeSteps: 2 }), [
    "line lacked thin, unclipped edge-to-edge geometry below the safe area",
    "fast refresh flashed a progress line", "slow refresh did not first paint around 300ms",
    "line did not fade out after completion",
  ]);
});
