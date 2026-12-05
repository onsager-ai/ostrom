import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { validateSanitizedFixture } from "./sanitize-fixture.mjs";
import { canonicalPages, isPage, routeCases } from "./shared-ui-routes.mjs";
import { navigationDrills } from "./navigation-cases.mjs";

const [, , origin, output, headSha] = process.argv;
const { DUHEM_SIDECAR_DIR, PWA_GATE_FIXTURE, PWA_SHARED_UI_CHECKER } = process.env;
const { chromium } = await import(pathToFileURL(join(DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs")).href);
const {
  assertIcons, assertRouteCoverage, assertSharedShell, assertTopbar, assertTopbarAlignment,
} = await import(pathToFileURL(PWA_SHARED_UI_CHECKER).href);

const fixture = validateSanitizedFixture(JSON.parse(await readFile(PWA_GATE_FIXTURE, "utf8")));
const canonicalRoutes = await canonicalPages();
const viewports = [[360, 800], [390, 844], [430, 932], [728, 900], [1280, 900]];
const colorSchemes = ["light", "dark"];
const iconSet = "ostrom";
const chromeSelectors = [
  "#app", ".topbar", "#page-title", "#breadcrumbs", "#sidebar",
  "#rail-nav", "#rail-secondary", "#mobile-nav", "#more-popover",
];

const backRoutes = new Set([
  ...navigationDrills.map(([hash]) => hash),
  "#lanes/topology",
]);

async function check(result, scope, assertion) {
  try {
    return await assertion();
  } catch (error) {
    result.failures.push({ scope, message: error.message });
  }
}

// Include rendered facts from current chrome for diagnosis while the shared
// contracts are being adopted. Only the shared assertions determine pass/fail.
async function chromeEvidence(page) {
  return page.evaluate(() => {
    const position = (element) => {
      if (!element?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
      const rect = element.getBoundingClientRect();
      return rect.width && rect.height ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
    };
    const title = [...document.querySelectorAll(".topbar #page-title, .topbar #crumb-current, #analytics-topbar-view button")]
      .find((element) => position(element)?.width > 1);
    const tabBar = document.querySelector("#mobile-nav");
    return {
      layoutContainsMain: Boolean(document.querySelector("#app > div > main#view")),
      layoutContainsVisibleNavigation: Boolean(position(document.querySelector("#app #sidebar, #app #mobile-nav"))),
      topbar: position(document.querySelector(".topbar")),
      brand: position(document.querySelector(".topbar .brand-mark")),
      title: title ? { text: title.textContent.trim(), box: position(title) } : null,
      mobileTabs: position(tabBar) ? [...tabBar.querySelectorAll(":scope > a, :scope > button")].map((item) => ({
        name: item.getAttribute("aria-label"),
        text: [...item.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE ||
          node.matches?.(":not(svg, [aria-hidden=true])") && position(node))
          .map((node) => node.textContent).join("").trim(),
      })) : [],
    };
  });
}

async function visit(browser, route, viewport, colorScheme, earlierBars) {
  const { hash, view } = route;
  const result = { hash, view, reached: false, failures: [] };
  const page = await browser.newPage({
    viewport, colorScheme, timezoneId: fixture.timeZone, locale: "en-US",
  });
  page.setDefaultTimeout(8_000);
  try {
    await check(result, "route", async () => {
      await page.clock.setFixedTime(Date.parse(fixture.capturedAt));
      const response = await page.goto(new URL(hash, origin).href);
      if (!response?.ok()) throw new Error(`Preview navigation returned ${response?.status()}`);
      await page.waitForURL((url) => url.hash.split("?")[0] === hash);
      await page.locator(`#view[data-view-ready="${view}"]`).waitFor();
      await page.evaluate(async () => { await document.fonts.ready; });
      result.reached = true;
    });
    if (!result.reached) return result;

    result.chrome = await chromeEvidence(page);
    await check(result, "shared shell", () => assertSharedShell(page, { chromeSelectors }));
    const bar = await check(result, "topbar slots", () => assertTopbar(page, {
      brand: "ostrom", back: viewport.width <= 720 && backRoutes.has(hash),
    }));
    if (bar) {
      await check(result, "topbar alignment", () => {
        for (const [otherHash, otherBar] of earlierBars) {
          try {
            assertTopbarAlignment(otherBar, bar);
          } catch (error) {
            throw new Error(`${error.message} (compared with ${otherHash})`);
          }
        }
      });
      earlierBars.set(hash, bar);
    }

    const title = page.locator('[data-ui-topbar-slot="title"]');
    const headings = page.getByRole("main").getByRole("heading", { level: 2 });
    await check(result, "page title icon", () => assertIcons(title, { set: iconSet }));
    if (await headings.count()) {
      await check(result, "section heading icons", () => assertIcons(headings, { set: iconSet }));
    }
    if (viewport.width < 1024) {
      const tabs = page.locator("#mobile-nav > :is(a, button)");
      await check(result, "mobile tab icons and labels", () => assertIcons(tabs, { set: iconSet, tabs: true }));
      await check(result, "mobile menu icons", async () => {
        await page.locator("#mobile-nav").getByRole("button", { name: "More", exact: true }).click();
        const menu = page.locator("#more-popover");
        await assertIcons(menu.getByRole("menuitem"), { set: iconSet });
      });
    } else {
      const links = page.locator("#rail-nav, #rail-secondary").getByRole("link");
      await check(result, "desktop navigation icons", () => assertIcons(links, { set: iconSet }));
    }
    return result;
  } finally {
    await page.close();
  }
}

const report = { headSha, checkerSha: process.env.PWA_SHARED_UI_CHECKER_SHA, canonicalRoutes, matrix: [] };
const browser = await chromium.launch();
try {
  for (const [width, height] of viewports) {
    for (const colorScheme of colorSchemes) {
      const group = { width, height, colorScheme, failures: [], routes: [] };
      const earlierBars = new Map();
      // Check the schedule even if all current UI assertions fail.
      await check(group, "scheduled page coverage", () =>
        assertRouteCoverage(canonicalRoutes, routeCases.map(({ hash }) => hash).filter(isPage)));
      for (const route of routeCases) {
        group.routes.push(await visit(browser, route, { width, height }, colorScheme, earlierBars));
      }
      await check(group, "rendered page coverage", () =>
        assertRouteCoverage(canonicalRoutes, group.routes.filter(({ hash, reached }) => reached && isPage(hash)).map(({ hash }) => hash)));
      report.matrix.push(group);

      const failures = group.routes.filter((route) => route.failures.length);
      console.log(`UI-25/UI-26 ${width}px ${colorScheme}: ${group.routes.length - failures.length}/${group.routes.length} routes passed`);
      for (const { scope, message } of group.failures) console.error(`  ${scope}: ${message}`);
      const findings = new Map();
      for (const route of failures) {
        for (const { scope, message } of route.failures) {
          const detail = `${scope}: ${message}`;
          const routes = findings.get(detail) ?? [];
          routes.push(route.hash);
          findings.set(detail, routes);
        }
      }
      for (const [detail, routes] of findings) {
        console.error(`  ${routes.length} route(s), e.g. ${routes[0]}: ${detail}`);
      }
    }
  }
} finally {
  await browser.close();
}
report.passed = report.matrix.every(({ failures, routes }) =>
  failures.length === 0 && routes.every((route) => route.failures.length === 0));
await writeFile(join(output, "shared-ui-audit.json"), `${JSON.stringify(report, null, 2)}\n`);
if (!report.passed) process.exitCode = 1;
