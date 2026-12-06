import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { validateSanitizedFixture } from "./sanitize-fixture.mjs";
import { canonicalPages, isPage, routeCases, ui25Inputs } from "./shared-ui-routes.mjs";
import { navigationDrills } from "./navigation-cases.mjs";

const [, , origin, output, headSha] = process.argv;
const { DUHEM_SIDECAR_DIR, PWA_GATE_FIXTURE, PWA_SHARED_UI_CHECKER } = process.env;
const { chromium, devices, webkit } = await import(pathToFileURL(join(DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs")).href);
const {
  assertBottomBarClearance, assertIcons, assertMobileTabs, assertRouteCoverage,
  assertSharedShell, assertTopbar, assertTopbarAlignment, assertTopbarContents,
} = await import(pathToFileURL(PWA_SHARED_UI_CHECKER).href);

const fixture = validateSanitizedFixture(JSON.parse(await readFile(PWA_GATE_FIXTURE, "utf8")));
const canonicalRoutes = await canonicalPages();
const viewports = [[360, 800], [390, 844], [430, 932], [728, 900], [1280, 900]];
const colorSchemes = ["light", "dark"];
const iconSet = "ostrom";
const bottomBarDesign = {
  controlSelector: ":scope > :is(a, button)",
  normalPadding: 4,
  controlPadding: 4,
};
const simulatedIPhoneInset = 34;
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

async function bottomBarGeometry(page) {
  return page.evaluate(() => {
    const read = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return {
        bottom: box.bottom,
        height: box.height,
        paddingBottom: style.paddingBottom,
        scrollPaddingBottom: style.scrollPaddingBottom,
      };
    };
    return {
      layoutViewportBottom: document.documentElement.clientHeight,
      visualViewportBottom: visualViewport ? visualViewport.offsetTop + visualViewport.height : null,
      html: read("html"),
      body: read("body"),
      shell: read("#app"),
      routeOutlet: read("#view"),
      bar: read("#mobile-nav"),
    };
  });
}

async function checkBottomBar(page, result) {
  const bar = page.locator("#mobile-nav");
  const measure = async (scope, options) => ({
    measurements: await check(result, scope, () => assertBottomBarClearance(bar, options)),
    geometry: page.viewportSize().width === 390 ? await bottomBarGeometry(page) : undefined,
  });
  result.bottomBar = { browserEnv: await measure("bottom bar clearance (browser inset)", bottomBarDesign) };
  if (page.viewportSize().width !== 390) return;

  const insetStyle = await page.addStyleTag({
    content: `:root { --tabbar-inset: ${simulatedIPhoneInset}px !important; }`,
  });
  try {
    result.bottomBar.simulated = await measure("bottom bar clearance (simulated 34 px inset)", {
      ...bottomBarDesign, simulatedInset: simulatedIPhoneInset,
    });
  } finally {
    await insetStyle.evaluate((element) => element.remove());
  }
}

async function visit(browser, route, viewport, colorScheme, earlierBars, deviceOptions = {}) {
  const { hash, view } = route;
  const result = { hash, view, reached: false, failures: [] };
  const page = await browser.newPage({
    ...deviceOptions, viewport, colorScheme, timezoneId: fixture.timeZone, locale: "en-US",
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
    await check(result, "page topbar contents", () => assertTopbarContents(page, {
      bar: page.locator("[data-ui-topbar], header.topbar:not(:has([data-ui-topbar]))"),
      shellNavigation: ["#back-btn", "#rail-toggle", "#breadcrumbs"],
    }));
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
      await checkBottomBar(page, result);
      const mobileNav = page.locator("#mobile-nav");
      const tabs = mobileNav.locator(bottomBarDesign.controlSelector);
      const more = mobileNav.getByRole("button", { name: "More", exact: true });
      const menu = page.locator("#more-popover");
      await check(result, "mobile tab icons and labels", () =>
        assertMobileTabs(tabs, { set: iconSet, overflow: { trigger: more, panel: menu, name: "More" } }));
      await check(result, "mobile menu icons", async () => {
        if (!await menu.isVisible()) await more.click();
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

const report = {
  headSha, checkerSha: process.env.PWA_SHARED_UI_CHECKER_SHA, canonicalRoutes, matrix: [],
  iPhoneWebKitReplay: [],
  insetSimulation: { selector: ":root", property: "--tabbar-inset", cssPixels: simulatedIPhoneInset },
  installedIPhoneEvidence: "pending owner look",
};
await writeFile(join(output, "shared-ui-25-inputs.json"), `${JSON.stringify(ui25Inputs(origin), null, 2)}\n`);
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
      console.log(`UI-12/UI-25/UI-26 Chromium ${width}px ${colorScheme}: ${group.routes.length - failures.length}/${group.routes.length} routes passed`);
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
// Desktop WebKit with the Playwright iPhone profile still has no installed
// Home Screen viewport or hardware inset. The CSS input above is synthetic.
const iPhone = devices["iPhone 13"];
const iPhoneOptions = {
  deviceScaleFactor: iPhone.deviceScaleFactor,
  hasTouch: iPhone.hasTouch,
  isMobile: iPhone.isMobile,
  userAgent: iPhone.userAgent,
};
const iPhoneBrowser = await webkit.launch();
try {
  for (const colorScheme of colorSchemes) {
    const result = await visit(iPhoneBrowser, routeCases.find(({ hash }) => hash === "#home"),
      iPhone.viewport, colorScheme, new Map(), iPhoneOptions);
    report.iPhoneWebKitReplay.push({ colorScheme, ...result });
    console.log(`UI-12/UI-26 WebKit iPhone replay ${colorScheme}: ${result.failures.length ? "fail" : "pass"}`);
    for (const { scope, message } of result.failures) console.error(`  ${scope}: ${message}`);
  }
} finally {
  await iPhoneBrowser.close();
}

report.passed = report.matrix.every(({ failures, routes }) =>
  failures.length === 0 && routes.every((route) => route.failures.length === 0)) &&
  report.iPhoneWebKitReplay.every(({ failures }) => failures.length === 0);
await writeFile(join(output, "shared-ui-audit.json"), `${JSON.stringify(report, null, 2)}\n`);
if (!report.passed) process.exitCode = 1;
