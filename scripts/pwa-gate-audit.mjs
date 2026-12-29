import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { captureJourneys, measureRecentMeta } from "./pwa-gate/journeys.mjs";
import { recordedResponse, validateSanitizedFixture } from "./pwa-gate/sanitize-fixture.mjs";

const [, , candidateUrl, output, candidateSha, baseSha, baseUrl] = process.argv;
const fixtureBytes = process.env.PWA_GATE_FIXTURE ? await readFile(process.env.PWA_GATE_FIXTURE) : null;
const fixture = fixtureBytes ? validateSanitizedFixture(JSON.parse(fixtureBytes)) : undefined;
const now = Date.parse(process.env.PWA_GATE_NOW ?? fixture?.capturedAt ?? new Date().toISOString());
if (!Number.isFinite(now) || (fixture && now !== Date.parse(fixture.capturedAt))) {
  throw new Error("The audit clock must match the fixture capture time");
}
const timeZone = fixture?.timeZone ?? "Asia/Shanghai";
const decisionRoute = fixture ? "#decisions/decision/decision-1" : "#decisions/decision/mobile-release";
const homeHeadline = fixture ? "2 things need you" : "1 thing needs you";
const recentShipment = "Release Kit now keeps the sign-in screen readable on narrow phones.";
const releaseRoute = "#lane/release-engineering";
const releaseCard = `a.fleet-card[href="${releaseRoute}"]`;
async function pickResponsive(page, label, id, option) {
  const trigger = page.getByRole("button", { name: label, exact: true });
  if (await trigger.isVisible()) {
    await trigger.click();
    await page.locator(`#${id}`).getByRole("menuitem", { name: option, exact: true }).click();
  } else await page.getByRole("button", { name: option, exact: true }).click();
}

async function parentBack(page, label) {
  if (page.viewportSize().width <= 720) await page.getByRole("button", { name: `Back to ${label}`, exact: true }).click();
  else await page.locator("#breadcrumbs").getByRole("link", { name: label, exact: true }).click();
}

const flows = [
  ["home-owner-updates", "#home", async (page, label) => {
    await page.locator('#view[data-view-ready="home"] .pulse-decision-title').first().waitFor();
    const alerts = page.locator('.pulse-problems-btn[aria-expanded="false"]');
    if (await alerts.isVisible()) await alerts.click();
    if (label === "candidate") {
      const recent = page.locator(".pulse-recent");
      await recent.getByText(recentShipment, { exact: true }).waitFor();
      await recent.getByRole("button", { name: "7d", exact: true }).click();
      await recent.getByText("A host is nearly out of disk space", { exact: true }).waitFor();
    }
  }],
  ["home", "#home", async (page, label) => {
    await page.locator('#view[data-view-ready="home"]').waitFor();
    if (label === "base") return;
    const hero = page.locator(".pulse-hero");
    const title = hero.getByRole("heading", { name: homeHeadline, exact: true });
    await title.waitFor();
    const pending = await hero.locator(".pulse-decision").count();
    const expected = pending === 1 ? "1 thing needs you" : `${pending} things need you`;
    if (await title.innerText() !== expected) throw new Error("Home owner count disagrees with its list");
    await hero.getByRole("link", { name: "Approve the mobile release", exact: true })
      .and(hero.locator(`.pulse-decision-title[href="${decisionRoute}"]`)).waitFor();
    await hero.getByRole("link", { name: "All decisions ›", exact: true }).waitFor();
    if (fixture) {
      await page.locator(".pulse-recent").getByText(recentShipment, { exact: true }).waitFor();
      await page.locator(".pulse-tile").filter({ hasText: "Goals done today" }).locator('strong:text-is("1")').waitFor();
      await page.locator(".pulse-tile").filter({ hasText: "PRs merged today" }).locator('strong:text-is("3")').waitFor();
      const signIn = hero.getByRole("link", { name: "Sign in · Sign in to review the demo" });
      await signIn.waitFor();
      if (await signIn.getAttribute("href") !== "https://example.test/sign-in" ||
          await signIn.getAttribute("target") !== "_blank") throw new Error("Missing external sign-in action");
      await page.locator('#snapshot-age[data-state="fresh"]').waitFor({ state: "attached" });
      if (await page.locator("#snapshot-age").textContent()) throw new Error("The topbar must stay quiet when most sources are fresh");
      const githubFreshness = page.locator('.pulse-tiles [data-freshness-source="github:prs"][data-freshness-state="stale"]');
      await githubFreshness.getByRole("button", { name: /GitHub PRs data is .* old/ })
        .and(githubFreshness.locator('button.stale-dot-btn[type="button"]')).waitFor();
      await page.locator('.pulse-tiles [data-freshness-source="semon:spend"][data-freshness-state="fresh"]').waitFor();
    } else {
      await hero.locator('.pulse-decision-action[href="https://example.test/release"][target="_blank"]').waitFor();
    }
    const stats = page.locator(".pulse-stats .pulse-stat-tile");
    await stats.filter({ hasText: "Active lanes" }).waitFor();
    await page.locator(".pulse-spend-row").waitFor();
    if (await stats.count() > 4 || !(await stats.filter({ hasText: "Owner interactions" }).isVisible())
      || /interactions/i.test(await hero.innerText()) || /of 6 clear|Area Status/.test(await page.locator("#view").innerText())) {
      throw new Error("Home must show owner work in the hero and use compact metrics below");
    }
    const alerts = page.locator(".pulse-problems-btn");
    const summary = (await alerts.locator(".pulse-problems-summary").innerText()).trim();
    if (!/^\d+ alerts · .+$/.test(summary) || await alerts.getAttribute("aria-label") !== summary) {
      throw new Error("The Home alerts group must show and announce the same count and short title");
    }
  }],
  ["lanes", "#lanes", async (page, label) => {
    if (label === "candidate") {
      const nav = page.viewportSize().width < 1024 ? "#mobile-nav" : "#rail-nav";
      await page.locator(`${nav} a[href="#lanes"]`).click();
      await page.waitForURL((url) => url.hash === "#lanes");
    }
    await page.getByText("Waiting on Worker", { exact: true }).waitFor();
    await page.getByText("Waiting on CI", { exact: true }).waitFor();
    await pickResponsive(page, "Lane filter", "lane-filter-menu", "All lanes");
    const idle = page.getByRole("button", { name: /^Idle \(/ });
    await idle.click();
    await page.locator('.fleet-lane-title:text-is("Maintenance")').waitFor();
    await idle.click();
    await pickResponsive(page, "Lane filter", "lane-filter-menu", "Active");
    await page.locator('.fleet-lane-title:text-is("Maintenance")').waitFor({ state: "hidden" });
    if (label === "base") return;
    if (await page.locator("#view nav.subtabs").count()) throw new Error("Lanes still shows a secondary navigation bar");
    const card = page.locator(releaseCard);
    if (await card.locator(":scope > *").count() !== 4 || await card.locator(".goal-result-row").count() !== 0
      || await card.locator("button, a").count() !== 0) throw new Error("Expected a four-part lane link");
    await card.locator(".fleet-card-progress .bar-track").waitFor();
    await page.locator(".lane-fleet .fleet-section").first().getByRole("button", { name: /^Needs attention \(/ }).waitFor();
  }],
  ["analytics", "#analytics", async (page, label) => {
    await page.locator('#view[data-view-ready="analytics"]').waitFor();
    if (fixture && label === "candidate") {
      await page.locator('#analytics-delivery[data-freshness-state="stale"] .stale-dot-btn').waitFor();
    }
  }],
  ["lane-detail", releaseRoute, async (page, label) => {
    await page.getByRole("heading", { name: "This week", exact: true }).waitFor();
    await page.getByRole("link", { name: /Prepare mobile release/ }).waitFor();
    if (label === "candidate" && page.viewportSize().width <= 720) {
      await page.locator('#view .lane-detail-tabs button[aria-label="Lane detail"]').waitFor();
    }
    await pickResponsive(page, "Lane detail", "lane-detail-menu", "Workers & Runs");
    await page.getByRole("heading", { name: "Active Runs", exact: true }).waitFor();
  }],
  ["session-inspector", `${releaseRoute}/workers`, async (page) => {
    const history = page.locator("section.band-group").filter({ has: page.getByRole("heading", { name: "Session History", exact: true }) });
    await history.locator("button.fleet-action").click();
    const sheet = page.locator("#fleet-lane-sheet[open]");
    if (page.viewportSize().width <= 720) {
      await sheet.getByRole("button", { name: "Lane sessions", exact: true }).click();
      await sheet.getByRole("menuitem", { name: /^Live \(/ }).click();
    } else await sheet.getByRole("tab", { name: /^Live \(/ }).click();
    await sheet.locator(".fleet-worker").filter({ hasText: "Release Engineering Manager" }).click();
    const dialog = page.getByRole("dialog", { name: "Session Inspector", exact: true });
    await dialog.getByText("Release Engineering Manager", { exact: true }).waitFor();
    await dialog.getByText(/Prepare mobile release/).waitFor();
  }],
  ["decisions", "#decisions", async (page, label) => {
    await page.locator('#view[data-view-ready="decisions"] .inbox-list').getByText("Approve the mobile release", { exact: true }).waitFor();
    if (label === "base") return;
    const controls = page.getByRole("group", { name: "Decision folders", exact: true });
    const labels = await controls.getByRole("button").allTextContents();
    if (labels.join(" · ") !== "Pending · Recent · All") throw new Error("Decisions needs three compact filters");
    await controls.getByRole("button", { name: "Pending", exact: true, pressed: true }).waitFor();
  }],
  ["system", "#system", async (page) => {
    await page.locator('#view[data-view-ready="system"]').waitFor();
    if (page.viewportSize().width <= 720) {
      await page.locator("#analytics-topbar-view button").first().click();
      await page.locator("#system-mobile-sections").getByRole("menuitem", { name: /^Digest/ }).click();
    } else await page.getByRole("tab", { name: "Digest", exact: true }).click();
    await page.getByRole("heading", { name: "Owner Digest", exact: true }).waitFor();
  }],
  ["orchestration", "#orchestration", async (page) => {
    await page.locator('#view[data-view-ready="orchestration"]').waitFor();
    const filter = page.getByRole("button", { name: "Filter sessions", exact: true });
    const folded = await filter.isVisible();
    if (folded) await filter.click();
    await page.getByRole("searchbox", { name: "Find a session or lane" }).waitFor();
    if (folded) await filter.click();
  }],
];

function inspectPage() {
  const root = document.documentElement;
  const issues = [];
  let targets = 0;
  let textSamples = 0;
  let graphicsSamples = 0;
  if (root.scrollWidth > root.clientWidth) {
    issues.push({ rule: "horizontal-overflow", scrollWidth: root.scrollWidth, clientWidth: root.clientWidth });
  }

  const scope = document.querySelector("dialog:modal") ?? document.body;
  const style = (node) => getComputedStyle(node);
  const participates = (node) => {
    if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    if (node.closest("[inert], :disabled, [aria-disabled=true]")) return false;
    const closed = node.parentElement?.closest("details:not([open])");
    return !closed || closed.querySelector(":scope > summary")?.contains(node);
  };
  const name = (node) => (node.getAttribute("aria-label") || node.innerText || node.getAttribute("class") ||
    node.localName).trim().replace(/\s+/g, " ").slice(0, 100);
  const controls = "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=radio], [role=switch], [role=slider]";
  for (const control of scope.querySelectorAll(controls)) {
    if (!participates(control) || style(control).pointerEvents === "none") continue;
    targets++;
    const { width, height } = control.getBoundingClientRect();
    if (width < 44 || height < 44) {
      issues.push({ rule: "touch-target", element: name(control), width, height, minimum: 44 });
    }
  }

  for (const disclosure of scope.querySelectorAll('.pulse-problems-btn[aria-expanded="true"]')) {
    if (!participates(disclosure) || !disclosure.closest('#view[data-view-ready="home"]')) continue;
    let bottom = disclosure.getBoundingClientRect().bottom;
    for (const row of disclosure.parentElement.querySelectorAll(".pulse-problems > *")) {
      const rect = row.getBoundingClientRect();
      const gap = rect.top - bottom;
      if (gap < 4) issues.push({ rule: "home-alert-gap", element: name(row), gap, minimum: 4 });
      bottom = rect.bottom;
    }
  }

  // Chromium resolves computed light-dark(), color-mix(), and CSS colors to paintable
  // values. Read back sRGB, then composite translucent fills over ancestor surfaces.
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const colors = new Map();
  function rgba(value) {
    if (!colors.has(value)) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "transparent";
      ctx.fillStyle = value;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      colors.set(value, [r / 255, g / 255, b / 255, a / 255]);
    }
    return colors.get(value);
  }
  const over = ([r, g, b, a], under) => [r, g, b].map((part, i) => a * part + (1 - a) * under[i]);
  const background = (node) => {
    const layers = [];
    for (let element = node; element; element = element.parentElement) {
      const layer = rgba(style(element).backgroundColor);
      layers.unshift(layer);
      if (layer[3] === 1) break;
    }
    return layers.reduce((under, layer) => over(layer, under), [1, 1, 1]);
  };
  const linear = (value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  function contrast(element, foreground, back, minimum, kind, label, opacity = 1) {
    const [r, g, b, a] = rgba(foreground);
    const front = luminance(over([r, g, b, a * opacity], back));
    const behind = luminance(back);
    const ratio = (Math.max(front, behind) + 0.05) / (Math.min(front, behind) + 0.05);
    if (ratio < minimum) issues.push({
      rule: "contrast", kind, element: name(element), label, foreground, background: back, ratio, minimum,
    });
  }

  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const label = text.textContent.trim();
    const element = text.parentElement;
    if (!label || element.closest("script, style, textarea, select, [aria-hidden=true]:not(svg), .sr-only") || !participates(element)) continue;
    range.selectNodeContents(text);
    if (![...range.getClientRects()].some(({ width, height }) => width > 0 && height > 0)) continue;
    const computed = style(element);
    const size = parseFloat(computed.fontSize);
    if (size < 15 && element.closest(".analytics-switch[role=tablist], .analytics-topbar-view, .analytics-topbar-controls, .analytics-panel")) {
      issues.push({ rule: "analytics-text-size", element: name(element), label: label.slice(0, 100), size, minimum: 15 });
    }
    const large = size >= 24 || (size >= 18.6667 && Number(computed.fontWeight) >= 700);
    textSamples++;
    contrast(element, computed.color, background(element), large ? 3 : 4.5, "text", label.slice(0, 100));
  }

  // Required graphical content includes chart data/legend marks, goal fills,
  // icon-only controls and the visible boundaries of enabled form inputs.
  const nonText = [".chart svg rect", ".chart svg path[stroke]", ".chart svg line:not([stroke='var(--line)'])",
    ".legend .sw", ".bar-fill", ".pulse-status path", ".pulse-spark path"].join(", ");
  for (const element of scope.querySelectorAll(nonText)) {
    if (!participates(element)) continue;
    const computed = style(element);
    const foreground = element instanceof SVGElement ? (element.localName === "line" || computed.fill === "none" ? computed.stroke : computed.fill)
      : element.classList.contains("dash") ? computed.borderTopColor : computed.backgroundColor;
    if (!foreground || foreground === "none") continue;
    graphicsSamples++;
    contrast(element, foreground, background(element.parentElement), 3, "graphic", element.localName, Number(computed.opacity));
  }
  for (const control of scope.querySelectorAll(controls)) {
    if (!participates(control)) continue;
    const icon = control.querySelector("svg");
    if (icon && !control.innerText?.trim()) {
      const computed = style(icon);
      const foreground = computed.stroke === "none" ? computed.fill : computed.stroke;
      if (foreground && foreground !== "none") {
        graphicsSamples++;
        contrast(control, foreground, background(control), 3, "icon", name(control));
      }
    }
    if (control.matches("input, select, textarea")) {
      const computed = style(control);
      const foreground = parseFloat(computed.borderTopWidth) ? computed.borderTopColor : computed.backgroundColor;
      graphicsSamples++;
      contrast(control, foreground, background(control.parentElement), 3, "boundary", name(control));
    }
  }
  for (const row of scope.querySelectorAll(".analytics-row")) {
    if (participates(row) && row.scrollWidth > row.clientWidth) {
      issues.push({ rule: "analytics-row-overflow", element: name(row), width: row.clientWidth, scrollWidth: row.scrollWidth });
    }
  }
  for (const short of scope.querySelectorAll(".analytics-scrub-short")) {
    if (!participates(short)) continue;
    const scrub = short.closest(".analytics-scrub");
    const nav = scrub.querySelector(".analytics-scrub-nav");
    const { top, bottom } = scrub.getBoundingClientRect();
    const navBounds = nav.getBoundingClientRect();
    if (short.scrollWidth > short.clientWidth || scrub.scrollWidth > scrub.clientWidth ||
      short.getBoundingClientRect().bottom < navBounds.top || bottom - top > navBounds.height + 1) {
      issues.push({ rule: "analytics-scrub-overflow", label: short.textContent, width: short.clientWidth, scrollWidth: short.scrollWidth });
    }
  }
  return {
    viewport: { width: innerWidth, height: innerHeight }, clientWidth: root.clientWidth, scrollWidth: root.scrollWidth,
    targets, textSamples, graphicsSamples, issues,
  };
}

if (!candidateUrl || !output || !candidateSha || !baseSha || !process.env.DUHEM_SIDECAR_DIR) {
  throw new Error("Usage: DUHEM_SIDECAR_DIR=… node scripts/pwa-gate-audit.mjs <candidate-url> <output-dir> <candidate-sha> <base-sha> [base-url]");
}

const viewports = [[360, 800], [390, 844], [430, 932], [728, 900], [1280, 900]];
const journeyViewports = viewports.filter(([width]) => [360, 390, 430, 1280].includes(width));
const journeySizes = [...journeyViewports, [1440, 900]];
const colorSchemes = ["light", "dark"];
function statesFor(selectedFlows, widths) {
  return selectedFlows.flatMap(([flow, hash, settle]) => widths.flatMap(([width, height]) => {
    if (flow === "home-owner-updates" && (!fixture || width !== 390)) return [];
    if (["decisions", "system", "orchestration"].includes(flow) && width !== 390 && width !== 1280) return [];
    return colorSchemes.map((colorScheme) => ({ flow, hash, settle, width, height, colorScheme }));
  }));
}
const chromiumStates = statesFor(flows, viewports);
const analyticsRoute = (tab) => tab === "delivery" ? "#analytics" : `#analytics/${tab}`;
for (const tab of ["cost", "delivery"]) {
  chromiumStates.push(...statesFor([[`analytics-ordinary-${tab}`, `${analyticsRoute(tab)}?range=7d&compare=on`, async (page) => {
    const panel = page.locator(`#analytics-${tab}`);
    await panel.locator(".kpi-val").first().waitFor();
    await panel.locator(".analytics-plot").first().waitFor();
  }]], [[390, 844], [728, 900], [1280, 800]]));
}
const webkitStates = statesFor(flows.filter(([flow]) => ["home", "lanes", "analytics"].includes(flow)), journeyViewports);

// Earlier dashboard versions have one scrolling page. Their Analytics sample is already complete.
async function inspectAnalyticsTabs(page, state, label, visual) {
  const tabList = page.locator('#view .analytics-switch[role="tablist"]');
  const picker = page.locator(".analytics-picker-btn");
  const mobile = await picker.isVisible();
  if (!mobile && !(await tabList.isVisible())) return;
  const inspectTab = async (name) => {
    if (!visual) return;
    const audit = await page.evaluate(inspectPage);
    state.issues.push(...audit.issues.map((issue) => ({ ...issue, tab: name })));
  };
  const range = page.getByRole("group", { name: "Analytics time range" });
  const selectRange = async (name) => {
    if (mobile) {
      await page.locator(".analytics-range-btn").click();
      await inspectTab("Delivery · range menu");
      await page.getByRole("menuitem", { name, exact: true }).click();
      return;
    }
    await range.getByRole("button", { name, exact: true }).click();
  };
  if (mobile) {
    if (label === "candidate") {
      const rangeButton = page.locator(".analytics-range-btn");
      await rangeButton.click();
      const compare = page.locator("#analytics-mobile-ranges").getByRole("menuitemcheckbox", { name: "Compare prior period", exact: true });
      const wasChecked = await compare.getAttribute("aria-checked");
      await compare.click();
      if (await compare.getAttribute("aria-checked") === wasChecked) throw new Error("Compare prior period did not toggle");
      await compare.click();
      await rangeButton.click();
    }
    if (label === "candidate") {
      const info = page.getByRole("button", { name: "About this tab" });
      await info.click();
      await inspectTab("Delivery · tab information");
      await info.click();
    }
  }
  await selectRange("Custom");
  if (label === "candidate" && state.width > 720) {
    const clear = page.getByRole("button", { name: "Clear range", exact: true });
    const headerClear = page.locator("header.topbar").getByRole("button", { name: "Clear range", exact: true });
    await headerClear.waitFor();
    const fontSize = await headerClear.evaluate((node) => getComputedStyle(node).fontSize);
    const count = await clear.count();
    if (count !== 1 || fontSize !== "15px") {
      throw new Error(`Expected one visible Clear range button at 15px in the Analytics header. Found ${count} visible and the header button is ${fontSize}`);
    }
    if (await page.locator("#analytics-topbar-controls .analytics-range-btn").isVisible()) {
      throw new Error("The phone range picker is visible in the desktop Analytics header");
    }
  }
  await inspectTab("Delivery · custom range");
  await selectRange("7d");
  if (label === "candidate" && fixture) {
    const comparison = page.locator("#analytics-delivery .analytics-compare-note");
    const daily = comparison.filter({ hasText: "Comparing 6 complete days vs prior 6" });
    await daily.waitFor();
    await selectRange("Today");
    await comparison.filter({ hasText: "22 complete hours so far" }).waitFor();
    await selectRange("7d");
    await daily.waitFor();
  }
  for (const name of ["Cost", "Quality", "Adoption", ...(label === "candidate" ? ["Health"] : [])]) {
    if (mobile) {
      await picker.click();
      await inspectTab(`${name} · tab menu`);
      await page.getByRole("menuitem", { name, exact: true }).click();
    } else {
      await tabList.getByRole("tab", { name, exact: true }).click();
    }
    await inspectTab(name);
    if (name === "Health") {
      const panel = page.locator("#analytics-health");
      if (new URL(page.url()).hash.split("?")[0] !== "#analytics/health") throw new Error("Health tab did not select its own route");
      await panel.getByRole("heading", { name: "System Health (Shadow)" }).waitFor();
      if (await panel.locator(".analytics-grid .band").count() !== 5 || await panel.locator(".health-money-row").count() !== 3) {
        throw new Error("Health readout is missing measures or separate money classes");
      }
      await panel.getByRole("heading", { name: "Advisory Rules (R1–R6 · Shadow Only)" }).waitFor();
      if (await panel.locator(".advisory-rule").count() !== 6) throw new Error("Health is missing shadow rules");
      const log = panel.locator(".advisory-log");
      await log.locator("summary").click();
      if (!(await log.evaluate((details) => details.open))) throw new Error("Shadow log does not expand");
      await inspectTab("Health · shadow log");
      const clipped = await panel.locator(".analytics-row > span, .description, li, .advisory-rule p, .advisory-rule h3, .advisory-log summary").evaluateAll((nodes) =>
        nodes.filter((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).display !== "inline")
          .map((node) => node.textContent));
      if (clipped.length) throw new Error(`Health readout clips text: ${clipped.join(", ")}`);
    }
    if (name === "Cost" && label === "candidate") {
      const cost = page.locator("#analytics-cost");
      await cost.locator('[data-drill-target="spend"] .kpi-val').waitFor();
      const copy = /\b(?:exact[\s\p{Pd}]*priced|source[\s\p{Pd}]*reported|coverage|metered|digest[\s\p{Pd}]*tokens)\b/iu;
      if (copy.test(await cost.innerText())) throw new Error("Cost contains technical pricing copy");
      if (await cost.locator(".data-health, .live-semon-spend").count()) {
        throw new Error("Spend diagnostics belong in System Data Health");
      }
      if (mobile) {
        const info = page.getByRole("button", { name: "About this tab", exact: true });
        await info.click();
        if (copy.test(await page.locator("#analytics-mobile-info").innerText())) throw new Error("Cost info contains technical pricing copy");
        await info.click();
      }
    }
    if (name === "Cost") {
      await selectRange("Today");
      const cost = page.locator("#analytics-cost");
      const chart = cost.locator('[data-metric="pricedUsd"]');
      await chart.waitFor();
      const freshness = cost.locator(".stale-dot-btn:visible");
      if (await freshness.count() && (!(await freshness.first().isEnabled())
        || !(await freshness.first().getAttribute("aria-label")))) {
        throw new Error("Cost Today must keep a rendered freshness control accessible");
      }
      if (label === "candidate") {
        const legend = chart.locator(".analytics-compare-legend");
        await legend.waitFor();
        const labels = (await legend.locator(".analytics-compare-item").allInnerTexts()).map((text) => text.trim());
        if (labels.join(",") !== "Today,Yesterday") throw new Error(`Hourly spend comparison labels are ${labels.join(", ")}`);
      }
      if (visual && state.width === 390) {
        const screenshot = `${label}/analytics-cost-today-390-${state.colorScheme}.png`;
        await page.screenshot({ path: join(output, screenshot), fullPage: true, animations: "disabled" });
        state.costTodayScreenshot = screenshot;
      }
    }
    if (name === "Quality") {
      const breakdown = page.locator("#analytics-quality .dated-quality-audit summary");
      if (await breakdown.isVisible()) {
        await breakdown.click();
        await inspectTab("Quality · repository breakdown");
      }
    }
  }
}

async function inspectAnalyticsParity(page, tab) {
  const panel = page.locator(`#analytics-${tab}`);
  const selectRange = async (range) => {
    await page.locator(".analytics-range-btn").click();
    await page.locator("#analytics-mobile-ranges").getByRole("menuitem", { name: range, exact: true }).click();
  };
  const chart = panel.locator(tab === "cost" ? '[data-metric="pricedUsd"]' : '[data-metric="mergedPrs"]');
  const breakdown = chart.getByRole("combobox");
  const dimension = tab === "cost" ? "Lane" : "Repository";
  const status = chart.getByRole("status");
  await breakdown.selectOption(dimension);
  await status.filter({ hasText: new RegExp(`2026-12-03 and 2026-11-26.*${dimension} values are unavailable`) }).waitFor();
  await chart.locator(".analytics-hit").nth(5).click();
  if (tab === "cost") {
    await chart.locator(".analytics-unpriced").first().waitFor({ state: "attached" });
    const ratioChart = panel.locator('[data-metric="costPerGoalDone"]');
    await ratioChart.locator(".analytics-breakdown-limit").waitFor();
    await ratioChart.getByText("Window spend ÷ goals finished (not per-output cost).", { exact: true }).waitFor();
    await panel.locator('[data-drill-target="cost-per-goal"]').getByText("Window spend ÷ goals finished (not per-output cost).", { exact: true }).waitFor();
    await status.filter({ hasText: /Semon does not report the prior cutoff or which usage was priced by lane/ }).waitFor();
  } else {
    const repository = "example-org/release";
    const row = chart.getByRole("button", { name: `${repository} · 15 PR merges`, exact: true });
    const list = panel.locator('[data-repository-coverage="available"]');
    const kpi = panel.locator(".kpi-cell").filter({ has: page.locator('.kpi-lbl:text-is("PRs merged")') });
    await kpi.locator('.kpi-val:text-is("20")').waitFor();
    await kpi.getByText("+13.3%", { exact: true }).waitFor();
    await list.getByText("Rows cover 17 of 20 merges in the selected period.").waitFor();
    await list.getByText("Parentheses show 15 of 18 merges in the prior repository window.").waitFor();
    const listRow = list.locator(".analytics-row").filter({ hasText: repository });
    await listRow.getByText("15 (13)", { exact: true }).waitFor();
    await listRow.getByText("+15.4%", { exact: true }).waitFor();
    const unsupported = panel.locator(".analytics-multiple .analytics-breakdown-limit:visible");
    if (await unsupported.count() !== 5) throw new Error("Delivery must declare all five unsupported Lane dimensions");
    await page.getByRole("button", { name: "About this tab" }).click();
    const info = page.locator("#analytics-mobile-info");
    await info.getByText(/Matched days · 2026-11-28 through 2026-12-03 and 2026-11-21 through 2026-11-26/).waitFor();
    await info.getByText(/PRs merged 17 and 15/).waitFor();
    await page.getByRole("button", { name: "About this tab" }).click();
    await row.click();
    await chart.getByRole("heading", { name: repository, exact: true }).waitFor();
    await chart.getByText("15 PR merges", { exact: true }).waitFor();
    await chart.getByText(/Current count · 2026-11-27T16:00:00.000Z to 2026-12-04T14:20:00.000Z.*Planned end · 2026-12-04T16:00:00.000Z/).last().waitFor();
    await chart.getByText("Prior · 13 PR merges", { exact: true }).waitFor();
    await chart.getByText(/Prior count · 2026-11-20T16:00:00.000Z to 2026-11-27T16:00:00.000Z/).last().waitFor();
    if (await chart.getAttribute("data-selected") !== "2026-12-03" ||
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) {
      throw new Error("Repository drill lost the inspected date or overflowed");
    }
    await chart.getByRole("button", { name: "Back to chart", exact: true }).click();
    await row.and(chart.locator('[aria-current="true"]:focus')).waitFor();
    await selectRange("30d");
    await chart.getByRole("button", { name: `${repository} · 36 PR merges`, exact: true })
      .and(chart.locator('[aria-current="true"]')).waitFor();
    if (await chart.getAttribute("data-selected") !== "2026-12-03") throw new Error("30d dropped an in-range date");
  }
  await selectRange("24h");
  await status.filter({ hasText: /^2026-12-03 23:00/ }).waitFor();
  if (await breakdown.inputValue() !== dimension) throw new Error(`Inspecting 24h dropped the selected ${dimension} breakdown`);
  if (tab === "cost") await status.filter({ hasText: /Lane totals are unavailable for the rolling 24-hour period/ }).waitFor();
  else {
    await status.filter({ hasText: /Recorded repository rows sum to 4. The selected period contains 3 merges/ }).waitFor();
    if (await chart.locator("button[data-repository]").count()) throw new Error("24h offered inconsistent repository totals");
  }
  await selectRange("Today");
  await panel.getByRole("status").filter({ hasText: /2026-12-03.*outside this range/ }).waitFor();
  if (await breakdown.inputValue() !== dimension ||
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) {
    throw new Error(`Today's chart lost the ${dimension} selection or overflowed`);
  }
  if (tab === "delivery") {
    if (await chart.locator("button[data-repository]").count()) throw new Error("Today offered inconsistent repository totals");
    const freshness = panel.locator("#delivery-source-freshness button");
    await freshness.focus();
    await panel.locator("#delivery-source-freshness .stale-dot-detail").waitFor();
    if (!(await freshness.innerText()).trim()) throw new Error("Delivery freshness label is hidden");
    await freshness.press("Escape");
    await panel.locator("#delivery-source-freshness .stale-dot-detail").waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "About this tab" }).click();
    const info = page.locator("#analytics-mobile-info");
    await info.getByText(/3 PRs merged so far through 2026-12-04 22:20/).waitFor();
    await info.getByText(/PRs merged 3 and 4/).waitFor();
    await info.getByText(/2026-11-23 through 2026-11-29.*21 PRs merged/).waitFor();
    const repositories = panel.locator('[data-repository-coverage="unavailable"]');
    await repositories.getByText("Recorded repository rows sum to 4. The selected period contains 3 merges.").waitFor();
    if (await repositories.locator(".analytics-row").count()) throw new Error("Inconsistent repository rows were displayed");
  }
}

async function inspectCostPricing(page, screenshot) {
  const factoryUrl = (url) => url.pathname === "/v1/factory";
  const summaryUrl = (url) => url.pathname === "/v1/analytics/summary";
  const panel = page.locator("#analytics-cost");
  const baseline = {
    exactUsd: 0, estimatedUsd: 0, antigravityListUsd: 0, totalTokens: 0,
    pricedSteps: 0, unpricedSteps: 0, totalUnpricedTokens: 0, cacheRangeOnlyTokens: 0,
  };
  const entries = [
    ["Quiet", {}, "$0.00 · No usage", /recorded no usage/],
    ["Priced zero", { pricedSteps: 1 }, "$0.00 · Priced usage", /priced activity with \$0\.00/],
    ["Unpriced", { totalTokens: 20, totalUnpricedTokens: 20, unpricedSteps: 1 }, "Unpriced", /1 of 1 steps lack a price/],
    ["Partial", { exactUsd: 2, pricedSteps: 1, unpricedSteps: 1 }, "$2.00 · Partial pricing", /1 of 2 steps lack a price/],
    ["Unknown", { pricedSteps: undefined, unpricedSteps: undefined }, "Unavailable", /no pricing details/],
  ];
  await page.route(factoryUrl, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.spend = { ...json.spend, completedGoals: 1, costPerGoalDone: null, goalCostWindowUnverified: true,
      mergedPrs: 20, costPerMergedPr: null, prCostWindowUnverified: true };
    await route.fulfill({ response, json });
  });
  await page.route(summaryUrl, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.cost.completeDelta = { ...json.cost.completeDelta, comparisonBasis: "semon_window", priorMergedPrs: 18,
      pricedUsd: 348.9, priorCostPerMergedPr: null, priorPrCostWindowUnverified: true };
    json.cost.windowBreakdown = {
      timeZone,
      byLane: entries.map(([name, coverage], index) => ({ ...baseline, ...coverage, name, lane: `lane-${index}`, status: "active" })),
      unmapped: baseline,
      byModel: entries.map(([model, coverage]) => ({ ...baseline, ...coverage, model, harness: "example" })),
    };
    await route.fulfill({ response, json });
  });
  await page.goto(new URL("#analytics/cost?range=7d&compare=on", page.url()).href);
  await page.reload();
  await panel.getByText(/Spend ÷ goals finished unavailable .* matching verified time bounds · 1 goal/).waitFor();
  await panel.getByText(/Spend ÷ PRs merged unavailable .* matching verified time bounds · 20 merged PRs/).waitFor();
  await panel.locator('[data-drill-target="spend"]').getByText("$348.90", { exact: true }).waitFor();
  if (await panel.locator('[data-drill-target="cost-per-goal"], [data-drill-target="cost-per-merge"]').count()) {
    throw new Error("A ratio appeared without a verified spend window");
  }
  await page.getByRole("button", { name: "About this tab" }).click();
  await page.locator("#analytics-mobile-info").getByText(/Prior spend ÷ PRs merged unavailable .* exact prior spend bounds are unavailable · 18 merged PRs/).waitFor();
  await page.getByRole("button", { name: "About this tab" }).click();
  for (const title of ["Spend by Lane", "Top Models"]) {
    const card = panel.locator(".band").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
    for (const [name, , value, explanation] of entries) {
      const label = title === "Top Models" ? `${name} · example` : name;
      const disclosure = card.locator(".cost-pricing").filter({
        has: page.locator("summary .analytics-row-name").filter({ hasText: new RegExp(`^${label}$`) }),
      });
      const summary = disclosure.locator("summary");
      await summary.locator(`span:nth-child(2):text-is(${JSON.stringify(value)})`).waitFor();
      const reason = disclosure.locator("p").filter({ hasText: explanation });
      await reason.waitFor({ state: "hidden" });
      if (title === "Spend by Lane") {
        await summary.focus();
        await summary.press("Enter");
      } else await summary.click();
      await reason.waitFor();
    }
  }
  const { issues } = await page.evaluate(inspectPage);
  if (issues.length) throw new Error(`Cost pricing details fail the visual audit: ${JSON.stringify(issues)}`);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: join(output, screenshot), fullPage: true, animations: "disabled" });
}

async function inspectPhoneHeaders(page) {
  await page.evaluate(() => localStorage.clear());
  const primary = [["#home", ["Home"]], ["#lanes", ["Lanes", "Active ▾"]], ["#analytics", ["Delivery ▾"]]];
  const secondary = [["#system", ["System & Health · Hosts ▾"]], ["#orchestration", ["Orchestration"]],
    ["#control", ["Control", "Threads ▾"]], ["#decisions", ["Decisions"]], ["#settings", ["Settings"]]];
  const more = page.locator('#mobile-nav button[aria-controls="more-popover"]');
  for (const [hash, expectedTitles] of [...primary, ...secondary]) {
    const inMore = secondary.some(([route]) => route === hash);
    if (inMore) await more.click();
    await page.locator(`${inMore ? "#more-popover" : "#mobile-nav"} a[href="${hash}"]`).click();
    await page.waitForURL((url) => url.hash === hash);
    const header = await page.locator(".topbar").evaluate((node) => {
      const visible = (item) => item.checkVisibility() && getComputedStyle(item).clipPath === "none";
      const titles = [...node.querySelectorAll('#page-title, .analytics-picker-btn, button[aria-controls="lane-filter-menu"]')].filter(visible)
        .map((item) => item.innerText.trim().replace(/\s+/g, " "));
      const invalidButtons = [...node.querySelectorAll("button")].filter(visible).filter((item) => {
        const bounds = item.getBoundingClientRect();
        return bounds.width < 44 || bounds.height < 44 || !(item.innerText.trim() || item.getAttribute("aria-label"));
      }).map((item) => item.id || item.className);
      return { titles, invalidButtons };
    });
    if (header.titles.length !== expectedTitles.length
      || expectedTitles.some((title, index) => header.titles[index] !== title) || header.invalidButtons.length) {
      throw new Error(`${hash} header expected titles ${JSON.stringify(expectedTitles)} and labeled 44 px buttons. Found ${JSON.stringify(header)}`);
    }
    if (["#home", "#lanes", "#analytics", "#system", "#decisions"].includes(hash)) {
      await page.locator("#view[data-view-ready]").waitFor();
      const chrome = await page.evaluate(() => {
        const view = document.querySelector("#view");
        const header = document.querySelector(".topbar");
        const nav = document.querySelector(".mobile-bar");
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        const alpha = (node) => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = getComputedStyle(node).backgroundColor;
          ctx.fillRect(0, 0, 1, 1);
          return ctx.getImageData(0, 0, 1, 1).data[3];
        };
        window.scrollTo(0, document.documentElement.scrollHeight);
        const lastRow = Math.max(...[...view.children].filter((row) => row.checkVisibility())
          .map((row) => row.getBoundingClientRect().bottom));
        return { opaque: alpha(header) === 255 && alpha(nav) === 255,
          clearance: nav.getBoundingClientRect().top - lastRow };
      });
      if (!chrome.opaque || chrome.clearance < 24) {
        throw new Error(`${hash} needs opaque bars and 24 px below its last row. Found ${JSON.stringify(chrome)}`);
      }
    }
  }
}

async function inspectHomeNavigation(page) {
  const home = page.locator('#view[data-view-ready="home"]');
  for (const [hash, view] of [
    ["#analytics?range=today&target=goals-done", "analytics"],
    ["#analytics?range=today&target=prs-merged", "analytics"],
    ["#analytics/cost?range=today&target=spend", "analytics"],
    ["#system?target=uptime", "system"],
  ]) {
    await home.locator(`a[href="${hash}"]`).first().click();
    await page.waitForURL((url) => url.hash === hash);
    await page.locator(`#view[data-view-ready="${view}"]`).waitFor();
    await page.getByRole("button", { name: "Back to Home", exact: true }).waitFor();
    if (view === "analytics") {
      const cost = hash.startsWith("#analytics/cost");
      const rangeLabel = cost ? /^Today · \S+$/ : /^Today$/;
      await page.locator(".analytics-range-btn > span:first-child").filter({ hasText: rangeLabel }).waitFor();
      if (cost) {
        await page.locator(`#analytics-cost .kpi-lbl:text-is("Today's spend")`).waitFor();
      }
    }
    await page.goBack();
    await page.waitForURL((url) => url.hash === "#home");
    await home.waitFor();
    await home.locator('.pulse-problems-btn[aria-expanded="false"]').waitFor();
  }
}

async function inspectHomeAlerts(page, state, label, visual) {
  const disclosure = page.locator(".pulse-problems-btn");
  const sheet = page.locator("#pulse-alert-sheet");
  if (label === "base" && (!(await disclosure.isVisible()) || !(await sheet.count()))) return;
  const initiallyExpanded = (await disclosure.getAttribute("aria-expanded")) === "true";
  const save = async (section) => {
    if (!visual) return;
    const audit = await page.evaluate(inspectPage);
    state.issues.push(...audit.issues.map((issue) => ({ ...issue, section })));
    if (state.width === 390) {
      const screenshot = `${label}/home-${section}-390-${state.colorScheme}.png`;
      await page.screenshot({ path: join(output, screenshot), animations: "disabled" });
      (state.alertScreenshots ??= []).push(screenshot);
    }
  };
  if (!initiallyExpanded) await disclosure.click();
  const alerts = page.locator("#pulse-problems-list .pulse-row");
  if (label === "candidate") {
    const summary = (await disclosure.locator(".pulse-problems-summary").innerText()).trim();
    const [, count, title] = /^(\d+) alerts · (.+)$/.exec(summary) ?? [];
    const members = (await alerts.locator(".pulse-alert-copy").allInnerTexts())
      .map((text) => text.replace(/\s+/g, " ").trim());
    if (Number(count) !== members.length || new Set(members).size !== members.length
      || members.includes(title)) {
      throw new Error("The Home alerts summary must count each expanded member without repeating its full text");
    }
  }
  await save("alerts");
  const alert = fixture && label === "candidate"
    ? alerts.filter({ has: page.locator("strong", { hasText: /^Codex data 4h behind$/ }) })
      .filter({ has: page.locator(".muted", { hasText: /^Semon · by 23:00$/ }) })
    : alerts.first();
  await alert.click();
  await page.locator("#pulse-alert-sheet[open]").waitFor();
  if (fixture && label === "candidate") {
    await sheet.getByRole("heading", { name: "Codex data 4h behind", exact: true }).waitFor();
    await sheet.getByText("by 23:00", { exact: true }).waitFor();
  }
  await save("alert-detail");
  if (label === "base") await page.locator("#pulse-alert-close").click();
  else await page.goBack();
  await sheet.waitFor({ state: "hidden" });
  if (label !== "base") {
    await page.waitForURL((url) => url.hash === "#home");
    if (await disclosure.getAttribute("aria-expanded") !== "true") throw new Error("Back collapsed the Home alerts");
    await alert.click();
    await page.locator("#pulse-alert-close").click();
    await sheet.waitFor({ state: "hidden" });
  }
  if (!initiallyExpanded) await disclosure.click();
}

async function homeDecision(page) {
  await page.locator(`.pulse-hero .pulse-decision-title[href="${decisionRoute}"]`).click();
  await page.waitForURL((url) => url.hash === decisionRoute);
  await page.locator("#view .inbox-pane").getByRole("heading", { name: "Approve the mobile release", exact: true }).waitFor();
  await page.locator('.decision-evidence:not([open]) summary:text-is("Evidence & references")').waitFor();
  await parentBack(page, "Home");
  await page.waitForURL((url) => url.hash === "#home");
  await page.locator('#view[data-view-ready="home"] .pulse-hero').getByRole("heading", { name: homeHeadline, exact: true }).waitFor();
}

async function lanesRoundTrip(page) {
  await page.locator(releaseCard).click();
  await page.waitForURL((url) => url.hash === releaseRoute);
  await page.getByRole("heading", { name: "This week", exact: true }).waitFor();
  await parentBack(page, "Lanes");
  await page.locator(`#view[data-view-ready="lanes"] ${releaseCard}`).waitFor();
  await page.waitForURL((url) => url.hash === "#lanes");
}

async function systemFreshness(page) {
  await page.locator('.pulse-stats a[href="#system?target=uptime"]').click();
  const visibleHosts = page.getByRole("tabpanel", { name: "Hosts", exact: true });
  for (const name of ["host-alpha", "host-beta", "host-control"]) {
    await visibleHosts.getByRole("heading", { name, exact: true }).waitFor();
  }
  const codex = visibleHosts.locator('.freshness-source[data-state="stale"]').filter({ hasText: "Semon · Codex" });
  await codex.getByText("Codex 4h old", { exact: true }).waitFor();
  await visibleHosts.locator('.freshness-source[data-state="stale"]').getByText("GitHub PRs", { exact: true }).waitFor();
  await visibleHosts.locator('.freshness-source[data-state="fresh"]').getByText("T3 · host-beta", { exact: true }).waitFor();
  const phoneFreshness = page.getByRole("button", { name: "Source freshness", exact: true });
  if (await phoneFreshness.isVisible()) {
    await phoneFreshness.click();
    const dialog = page.locator("#freshness-sheet[open]");
    await dialog.getByText("Semon · Codex", { exact: true }).waitFor();
    await dialog.locator("#freshness-close").click();
    await dialog.waitFor({ state: "hidden" });
  }
}

async function replayRecentWithReceipts(page, previewUrl) {
  const preview = new URL(previewUrl);
  if (preview.protocol !== "http:" || preview.hostname !== "127.0.0.1") {
    throw new Error("Recent capture receipts require the disposable loopback preview");
  }
  const path = "/v1/dashboard/recent";
  const recordedItems = fixture.responses[path].items;
  const seen = new Set(recordedItems.filter((item) => item.category === "Shipped").map(({ key }) => key));
  const keys = new Set(recordedItems.map(({ key }) => key));
  await page.route((url) => url.origin === preview.origin && url.pathname === path, (route) => {
    const request = new URL(route.request().url());
    const feed = recordedResponse(fixture, request.pathname + request.search);
    return route.fulfill({ json: { ...feed, canMarkSeen: true,
      items: feed.items.map((item) => ({ ...item, seen: seen.has(item.key) })) } });
  });
  await page.route(new URL(path + "/seen", preview).href, (route) => {
    const postedKeys = route.request().postDataJSON().keys.filter((key) => keys.has(key));
    for (const key of postedKeys) seen.add(key);
    return route.fulfill({ json: { seen: postedKeys } });
  });
}

async function inspectOwnerUpdates(page, label, state) {
  const nav = page.locator("#mobile-nav");
  await nav.waitFor();
  const position = await nav.evaluate((node) => getComputedStyle(node).position);
  if (position !== "fixed") throw new Error("Expected the normal fixed Home tab bar before capture");
  await nav.evaluate((node) => { node.hidden = true; });
  await nav.waitFor({ state: "hidden" });
  state.tabBar = { position, hiddenForCapture: true };
  if (label === "base") return;

  const recent = page.locator(".pulse-recent");
  const rows = recent.locator(".recent-row");
  const markAll = recent.getByRole("button", { name: "Mark all seen", exact: true });
  await markAll.waitFor();
  const badges = await rows.locator(".recent-new:visible").evaluateAll((markers) => markers.map((badge) => {
    const range = document.createRange();
    range.selectNodeContents(badge);
    const bounds = badge.getBoundingClientRect();
    const copyBounds = badge.parentElement.getBoundingClientRect();
    return {
      title: badge.parentElement.querySelector(".recent-line").textContent,
      textLines: range.getClientRects().length,
      fontSize: parseFloat(getComputedStyle(badge).fontSize),
      fits: badge.scrollWidth <= badge.clientWidth && badge.scrollHeight <= badge.clientHeight
        && bounds.left >= copyBounds.left && bounds.right <= copyBounds.right,
    };
  }));
  const newMarkers = badges.length;
  if (newMarkers !== 3 || await rows.count() !== 4 || !(await markAll.isEnabled())) {
    throw new Error("The Recent capture needs one seen row, three New markers and an enabled Mark all seen button");
  }
  state.recent = { newMarkers, seenRows: 1, markAllSeenEnabled: true, badges, metadata: {} };
  for (const badge of badges) {
    if (badge.textLines !== 1 || badge.fontSize < 15 || !badge.fits) {
      throw new Error(`Recent New badge must fit on one readable line: ${JSON.stringify(badge)}`);
    }
  }
  for (const [category, line] of [["Shipped", recentShipment], ["Incidents", "Opened: Repeated failures detected"]]) {
    const row = rows.filter({ has: page.getByText(line, { exact: true }) });
    const metadata = await measureRecentMeta(row);
    if (!metadata.singleLine || metadata.fontSize < 15 || metadata.clipped.length || !metadata.fitsWidth) {
      throw new Error(`${category} metadata and date must fit on one readable line: ${JSON.stringify(metadata)}`);
    }
    state.recent.metadata[category] = metadata;
  }
  const nextRow = rows.filter({ has: page.getByText("· Next for you", { exact: true }) });
  const nextMetadata = await measureRecentMeta(nextRow);
  if (!nextMetadata.singleLine || nextMetadata.clipped.includes("span") || !nextMetadata.fitsWidth) {
    throw new Error(`Next for you and its date must be visible: ${JSON.stringify(nextMetadata)}`);
  }
  state.recent.metadata["Next for you"] = nextMetadata;
}

async function capture(browser, label, url, states, visual = true) {
  const report = { expectedStates: states.length, states: [], errors: [] };
  const folder = visual ? label : "webkit";
  await mkdir(join(output, folder), { recursive: true });
  for (const { flow, hash, settle, width, height, colorScheme } of states) {
    const state = { flow, width, height, colorScheme, issues: [], errors: [] };
    report.states.push(state);
    const ownerUpdates = flow === "home-owner-updates";
    const context = await browser.newContext({ viewport: { width, height }, colorScheme, timezoneId: timeZone, locale: "en-US",
      ...(ownerUpdates && label === "candidate" ? { serviceWorkers: "block" } : {}) });
    try {
      const page = await context.newPage();
      await page.clock.setFixedTime(now);
      page.on("pageerror", (error) => state.errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") state.errors.push(message.text());
      });
      page.setDefaultTimeout(8_000);
      const start = flow === "lanes" && label === "candidate" ? "#home" : hash;
      const homeRequests = [];
      if (flow === "home" && label === "candidate") page.on("request", (request) => {
        homeRequests.push(new URL(request.url()));
      });
      if (ownerUpdates && label === "candidate") await replayRecentWithReceipts(page, url);
      const response = await page.goto(new URL(start, url).href);
      if (!response?.ok()) throw new Error(`Preview navigation returned ${response?.status()}`);
      await settle(page, label);
      const analyticsTab = flow.startsWith("analytics-ordinary-") ? flow.slice("analytics-ordinary-".length) : null;
      if (analyticsTab) {
        state.ordinary = await page.locator(`#analytics-${analyticsTab} > .panel-body`).evaluate((body) => ({
          route: location.hash.split("?")[0],
          range: document.querySelector('.analytics-range [aria-pressed="true"]')?.textContent
            ?? document.querySelector('#analytics-mobile-ranges [aria-current="true"]')?.textContent,
          compare: document.querySelector(".analytics-toggle")?.getAttribute("aria-pressed"),
          infoClosed: document.querySelector("#analytics-mobile-info")?.hidden === true && !document.querySelector(".analytics-info[open]"),
          headings: [...body.querySelectorAll("h2")].map((node) => node.textContent),
          values: [...body.querySelectorAll(".kpi-lbl, .kpi-val")].map((node) => node.textContent),
          viewport: { width: innerWidth, height: innerHeight },
        }));
        const { route, range, compare, infoClosed } = state.ordinary;
        if (route !== analyticsRoute(analyticsTab) || range !== "7d" || compare !== "true" || !infoClosed) {
          throw new Error(`Unexpected Analytics comparison state: ${JSON.stringify(state.ordinary)}`);
        }
        if (analyticsTab === "cost" && label === "candidate" && fixture) {
          const ratio = page.locator('#analytics-cost [data-drill-target="cost-per-merge"]');
          await ratio.getByText("Spend ÷ PRs merged", { exact: true }).waitFor();
          await ratio.getByText("20 merged PRs", { exact: true }).waitFor();
          await ratio.getByText("Window spend ÷ PRs merged (not per-output cost).", { exact: true }).waitFor();
        }
      }
      if (flow === "home" && label === "candidate") {
        const reads = (path) => homeRequests.filter(({ pathname }) => pathname.endsWith(path));
        const prs = reads("/v1/prs");
        const decisions = reads("/v1/decisions").map(({ searchParams }) => searchParams);
        const recent = reads("/v1/dashboard/recent");
        if (reads("/v1/health/summary").length || reads("/v1/dashboard").length !== 1) {
          throw new Error("Home should read the dashboard once without a separate health summary");
        }
        if (decisions.length !== 2 || decisions.some((query) => query.get("authority") !== "owner" || query.get("status") !== "all")
          || decisions.filter((query) => query.get("view") === "home").length !== 1
          || decisions.filter((query) => !query.has("view")).length !== 1) {
          throw new Error("Home should read owner decisions once for the lane directory and once with view=home for the owner list");
        }
        if (recent.length !== 1 || recent[0].searchParams.get("range") !== "24h" || recent[0].searchParams.get("limit") !== "12"
          || prs.length !== 1 || prs[0].searchParams.get("state") !== "open" || prs[0].searchParams.get("limit") !== "200") {
          throw new Error("Home should start with one bounded 24h Recent read and one bounded open PR read");
        }
      }
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.scrollTo(0, 0);
      });
      if (ownerUpdates) await inspectOwnerUpdates(page, label, state);
      if (visual) {
        Object.assign(state, await page.evaluate(inspectPage));
        if (state.viewport.width !== width || state.viewport.height !== height || !state.targets || !state.textSamples) {
          throw new Error("Missing audit coverage for the expected viewport");
        }
      }
      const screenshot = `${folder}/${flow}-${width}-${colorScheme}.png`;
      const path = join(output, screenshot);
      await page.screenshot({ path, fullPage: true, animations: "disabled" });
      if (!(await stat(path)).size) throw new Error("Audit screenshot is empty");
      state.screenshot = screenshot;
      if (ownerUpdates && label === "candidate") {
        const recent = page.locator(".pulse-recent");
        const markAll = recent.getByRole("button", { name: "Mark all seen", exact: true });
        await markAll.click();
        await recent.locator(".recent-new").first().waitFor({ state: "hidden" });
        state.recent.syntheticReceipt = await markAll.isDisabled();
        if (!state.recent.syntheticReceipt) throw new Error("The synthetic receipt did not clear Recent's new markers");
      }
      if (flow === "home") {
        if (label === "candidate") await homeDecision(page);
        await inspectHomeAlerts(page, state, label, visual);
        if (label === "candidate" && width <= 720) await inspectHomeNavigation(page);
        if (label === "candidate" && fixture) await systemFreshness(page);
        if (label === "candidate" && visual && width <= 720) await inspectPhoneHeaders(page);
      }
      if (flow === "lanes" && label === "candidate") await lanesRoundTrip(page);
      if (flow === "analytics") await inspectAnalyticsTabs(page, state, label, visual);
      if (analyticsTab && label === "candidate" && fixture && width === 390 && colorScheme === "light") {
        await inspectAnalyticsParity(page, analyticsTab);
        state.analyticsParity = "passed";
        if (analyticsTab === "cost") {
          const screenshot = "candidate/analytics-cost-pricing-390-light.png";
          await inspectCostPricing(page, screenshot);
          state.costPricingScreenshot = screenshot;
        }
      }
    } catch (error) {
      state.errors.push(error.message);
    } finally {
      await context.close();
    }
    console.log(`${folder} ${flow} ${width} ${colorScheme}: ${state.issues.length} audit findings, ${state.errors.length} errors`);
  }
  report.passed = report.states.every((state) => state.issues.length === 0 && state.errors.length === 0);
  return report;
}

const playwright = join(process.env.DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs");
const { chromium, webkit } = await import(pathToFileURL(playwright).href);
const writeJson = (name, value) => writeFile(join(output, name), `${JSON.stringify(value, null, 2)}\n`);

async function runBrowser(type, states, sizes, visual) {
  const empty = { expectedStates: states.length, states: [], errors: [], passed: false };
  let candidate = empty;
  let base;
  let complete = false;
  try {
    const browser = await type.launch();
    try {
      candidate = await capture(browser, "candidate", candidateUrl, states, visual);
      if (visual) {
        // Preserve matched captures before running the longer interactive journeys.
        if (baseUrl) base = await capture(browser, "base", baseUrl, states);
        complete = await writePairingManifest(candidate, base);
      }
      candidate.journeys = [];
      for (const [width, height] of sizes) {
        candidate.journeys.push(...await captureJourneys(browser, candidateUrl, output, {
          viewport: { width, height }, now: new Date(now), timeZone,
        }));
      }
      candidate.passed &&= candidate.journeys.every(({ status }) => status === "passed");
    } finally {
      await browser.close();
    }
  } catch (error) {
    candidate.errors.push(error.message);
  }
  return { candidate, base, complete };
}

async function writePairingManifest(candidate, base) {
  const renamedRatios = new Map([["Cost per goal done", "Spend ÷ goals finished"], ["Cost per merged PR", "Spend ÷ PRs merged"]]);
  const pairs = chromiumStates.map(({ flow, width, height, colorScheme }, index) => {
    const after = candidate.states[index];
    const before = base?.states[index];
    const ordinary = after?.ordinary;
    const baseline = before?.ordinary;
    const rename = (labels) => labels.map((label) => renamedRatios.get(label) ?? label);
    const expected = flow === "analytics-ordinary-cost" && baseline
      ? { ...baseline, headings: rename(baseline.headings), values: rename(baseline.values) } : baseline;
    return {
      flow, width, height, colorScheme,
      candidate: after?.screenshot ?? null,
      base: before?.screenshot ?? null,
      ...(flow.startsWith("analytics-ordinary-") ? {
        actualViewport: { candidate: ordinary?.viewport ?? null, base: baseline?.viewport ?? null },
        state: ordinary && { route: ordinary.route, range: ordinary.range, compare: ordinary.compare === "true", infoClosed: ordinary.infoClosed },
        comparison: ordinary && baseline
          ? JSON.stringify(expected) === JSON.stringify(ordinary) ? "same block order and KPI values" : "different Analytics state, block order, KPI values or viewport"
          : "unpaired",
        ...(flow === "analytics-ordinary-cost" && { intentionalLabelChanges: Object.fromEntries(renamedRatios) }),
        capture: "full page",
      } : {}),
      ...(flow === "analytics" && width === 390 ? {
        costToday: { candidate: after?.costTodayScreenshot ?? null, base: before?.costTodayScreenshot ?? null },
      } : {}),
    };
  });
  await writeJson("pairing-manifest.json", {
    candidateSha, baseSha, visualChanges: Boolean(baseUrl),
    fixture: fixture ? { version: fixture.fixtureVersion, capturedAt: fixture.capturedAt, timeZone,
      sha256: createHash("sha256").update(fixtureBytes).digest("hex") } : null,
    comparison: baseUrl ? "visual files changed" : "no visual files changed",
    pairs,
  });
  return pairs.every((pair) => pair.candidate && (!baseUrl || pair.base &&
    (!pair.actualViewport || pair.comparison === "same block order and KPI values")));
}

const [{ candidate, base, complete }, { candidate: webkitReport }] = await Promise.all([
  runBrowser(chromium, chromiumStates, journeySizes, true),
  runBrowser(webkit, webkitStates, journeySizes, false),
]);
await writeJson("audit.json", candidate);
await writeJson("webkit-audit.json", webkitReport);
if (base) await writeJson("base-audit.json", base);
if (!complete) console.error("The screenshot pairing manifest is incomplete");
const browserPassed = (report) => report.passed && !report.errors.length && report.states.length === report.expectedStates;
const passed = complete && browserPassed(candidate) && browserPassed(webkitReport)
  && (!process.env.PWA_GATE_DUHEM_STATUS || process.env.PWA_GATE_DUHEM_STATUS === "0");
const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
await writeJson("ci-journey-summary.json", {
  schema: "ostrom-ci-journey/v1",
  headSha: candidateSha,
  baseSha,
  fixtureVersion: fixture?.fixtureVersion ?? "seeded-preview",
  capturedAt: new Date(now).toISOString(),
  ciRunUrl: GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID
    ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : null,
  browsers: ["chromium", "webkit"],
  viewports: Object.fromEntries([["chromium", viewports], ["webkit", journeyViewports]].map(([browser, sizes]) =>
    [browser, sizes.map(([width, height]) => ({ width, height, colorSchemes }))])),
  timeZone,
  journeys: {
    chromium: { report: "audit.json", widths: journeySizes.map(([width]) => width) },
    webkit: { report: "webkit-audit.json", widths: journeySizes.map(([width]) => width) },
  },
  verdict: passed ? "pass" : "fail",
});
if (!passed) process.exitCode = 1;
