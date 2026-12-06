import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  assertReachedRoute, canonicalRoutesFromHtml, dashboardSource, routeCases, scheduledInventoryRoutes,
} from "./shared-ui-routes.mjs";

const { assertRouteCoverage } = await import(pathToFileURL(process.env.PWA_SHARED_UI_CHECKER).href);
const dashboard = await readFile(dashboardSource, "utf8");
const fixture = JSON.parse(await readFile(process.env.PWA_GATE_FIXTURE, "utf8"));
const scheduled = routeCases.map(({ hash }) => hash);

function checkSchedule(html, cases = scheduled) {
  const inventory = canonicalRoutesFromHtml(html, fixture);
  assertRouteCoverage(inventory, scheduledInventoryRoutes(inventory, cases));
}

test("a new page or Analytics child in the router needs an explicit browser case", () => {
  assert.doesNotThrow(() => checkSchedule(dashboard));
  const newPage = dashboard.replace("const routes = {", 'const routes = { synthetic: "Synthetic",');
  assert.throws(() => checkSchedule(newPage), /missing route coverage: #synthetic/);

  const newChild = dashboard.replace(
    '["cost", "quality", "adoption"].includes(kind)',
    '["cost", "quality", "adoption", "synthetic"].includes(kind)',
  );
  assert.throws(() => checkSchedule(newChild), /missing route coverage: #analytics\/synthetic/);
});

test("dropping an independently inventoried fixture detail leaves a coverage gap", () => {
  const detail = "#adoption/product/release-kit";
  assert.throws(() => checkSchedule(dashboard, scheduled.filter((hash) => hash !== detail)),
    /missing route coverage: #adoption\/product\/release-kit/);
});

test("an Analytics hash with the wrong rendered tab does not count as reached", async () => {
  const { DUHEM_SIDECAR_DIR, PWA_GATE_ORIGIN } = process.env;
  const { chromium } = await import(pathToFileURL(join(DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs")).href);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 }, timezoneId: fixture.timeZone, locale: "en-US",
    });
    await page.clock.setFixedTime(Date.parse(fixture.capturedAt));
    const route = routeCases.find(({ hash }) => hash === "#analytics/cost");
    await page.goto(new URL(route.hash, PWA_GATE_ORIGIN).href);
    await assertReachedRoute(page, route);

    // The dashboard honors an explicit tab query over the path tab.
    // This keeps the same hash path and generic Analytics ready marker.
    await page.goto(new URL(`${route.hash}?tab=delivery`, PWA_GATE_ORIGIN).href);
    await page.locator('#view [role="tabpanel"][data-drill-target="delivery"]:visible').waitFor();
    await assert.rejects(assertReachedRoute(page, route), /Expected #analytics\/cost to render/);
  } finally {
    await browser.close();
  }
});
