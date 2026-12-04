import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { captureJourneys } from "./pwa-gate/journeys.mjs";

const [, , candidateUrl, output, candidateSha, baseSha, baseUrl] = process.argv;
const releaseRoute = "#lane/release-engineering";
const releaseCard = `a.fleet-card[href="${releaseRoute}"]`;
const flows = [
  ["home", "#home", async (page, label) => {
    await page.locator('#view[data-view-ready="home"]').waitFor();
    if (label === "base") return;
    const hero = page.locator(".pulse-hero");
    const title = hero.getByRole("heading", { name: /^\d+ things? needs? you$/ });
    await title.waitFor();
    const pending = await hero.locator(".pulse-decision").count();
    const expected = pending === 1 ? "1 thing needs you" : `${pending} things need you`;
    if (await title.innerText() !== expected) throw new Error("Home owner count disagrees with its list");
    await hero.getByText("Approve the mobile release", { exact: true }).waitFor();
    const stats = page.locator(".pulse-stats .pulse-stat-tile");
    if (await stats.count() !== 6 || !(await stats.filter({ hasText: "Owner interactions" }).isVisible())
      || /interactions/i.test(await hero.innerText()) || /of 6 clear|Area Status/.test(await page.locator("#view").innerText())) {
      throw new Error("Home must show owner work in the hero and six metric tiles including Owner interactions");
    }
    const alerts = page.locator(".pulse-problems-btn");
    if (!/^\d+ alerts?: /.test(await alerts.getAttribute("aria-label") ?? "")
      || /^\d+ alerts?\b/.test((await alerts.innerText()).trim())) {
      throw new Error("The Home alerts row must announce its count without repeating it visibly");
    }
  }],
  ["lanes", "#lanes", async (page, label) => {
    await page.getByText("Waiting on Worker", { exact: true }).waitFor();
    await page.getByText("Waiting on CI", { exact: true }).waitFor();
    await page.getByRole("button", { name: "All lanes", exact: true }).click();
    await page.locator('.fleet-lane-title:text-is("Maintenance")').waitFor();
    if (label === "base") return;
    if (await page.locator("#view nav.subtabs").count()) throw new Error("Lanes still shows a secondary navigation bar");
    const card = page.locator(releaseCard);
    if (await card.locator(":scope > *").count() !== 4 || await card.locator(".goal-result-row").count() !== 3
      || await card.locator("button, a").count() !== 0) throw new Error("Expected a four-part lane link with three KR summaries");
    await card.getByText("not scored yet", { exact: true }).waitFor();
    await page.locator(".lane-fleet .fleet-section").first().getByRole("heading", { name: "Blocked lanes", exact: true }).waitFor();
  }],
  ["analytics", "#analytics", async (page) => {
    await page.locator('#view[data-view-ready="analytics"]').waitFor();
  }],
  ["lane-detail", releaseRoute, async (page) => {
    await page.getByRole("heading", { name: "Weekly Goal", exact: true }).waitFor();
    await page.getByRole("link", { name: /Prepare mobile release/ }).waitFor();
    await page.getByRole("button", { name: "Workers & Runs", exact: true }).click();
    await page.getByRole("heading", { name: "Active Runs", exact: true }).waitFor();
  }],
  ["session-inspector", "#lanes", async (page, label) => {
    await page.locator(releaseCard).click();
    await page.locator('#view[data-view-ready="lane-detail"]').getByRole("button", { name: "Inspect session", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Session Inspector", exact: true });
    await dialog.getByText("Release Engineering Manager", { exact: true }).waitFor();
    await dialog.getByRole("link", { name: /Prepare mobile release/ }).waitFor();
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

const states = flows.flatMap(([flow, hash, settle]) => {
  const viewports = [[360, 800], [390, 844], [728, 900], [1280, 900]];
  return viewports.flatMap(([width, height]) =>
    ["light", "dark"].map((colorScheme) => ({ flow, hash, settle, width, height, colorScheme })));
});

// Earlier dashboard versions have one scrolling page. Their Analytics sample is already complete.
async function inspectAnalyticsTabs(page, state, label) {
  const tabList = page.locator('#view .analytics-switch[role="tablist"]');
  const picker = page.locator(".analytics-picker-btn");
  const mobile = await picker.isVisible();
  if (!mobile && !(await tabList.isVisible())) return;
  const inspectTab = async (name) => {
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
    const info = page.getByRole("button", { name: "About this tab" });
    await info.click();
    await inspectTab("Delivery · about this tab");
    await info.click();
  }
  await selectRange("Custom");
  await inspectTab("Delivery · custom range");
  await selectRange("7d");
  for (const name of ["Cost", "Quality", "Adoption"]) {
    if (mobile) {
      await picker.click();
      await inspectTab(`${name} · tab menu`);
      await page.getByRole("menuitem", { name, exact: true }).click();
    } else {
      await tabList.getByRole("tab", { name, exact: true }).click();
    }
    await inspectTab(name);
    if (name === "Cost") {
      await page.locator("#analytics-cost .data-health summary").click();
      await inspectTab("Cost · data health");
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

async function inspectPhoneHeaders(page) {
  const primary = [["#home", "Home"], ["#lanes", "Lanes"], ["#analytics", "Delivery ▾"]];
  const secondary = [["#system", "Hosts ▾"], ["#orchestration", "Orchestration"], ["#control", "Control"],
    ["#decisions", "Decisions"], ["#settings", "Settings"]];
  const more = page.locator('#mobile-nav button[aria-controls="more-popover"]');
  for (const [hash, title] of [...primary, ...secondary]) {
    const inMore = secondary.some(([route]) => route === hash);
    if (inMore) await more.click();
    await page.locator(`${inMore ? "#more-popover" : "#mobile-nav"} a[href="${hash}"]`).click();
    await page.waitForURL((url) => url.hash === hash);
    const header = await page.locator(".topbar").evaluate((node) => {
      const visible = (item) => item.checkVisibility() && getComputedStyle(item).clipPath === "none";
      const titles = [...node.querySelectorAll("#page-title, .analytics-picker-btn")].filter(visible)
        .map((item) => item.innerText.trim().replace(/\s+/g, " "));
      const invalidButtons = [...node.querySelectorAll("button")].filter(visible).filter((item) => {
        const bounds = item.getBoundingClientRect();
        const label = item.innerText.trim();
        return bounds.width < 44 || bounds.height < 44
          || (!label && !(item.id === "back-btn" && item.getAttribute("aria-label")?.startsWith("Back to ")));
      }).map((item) => item.id || item.className);
      return { titles, invalidButtons };
    });
    if (header.titles.length !== 1 || header.titles[0] !== title || header.invalidButtons.length) {
      throw new Error(`${hash} header expected one title (${title}) and labeled 44 px buttons. Found ${JSON.stringify(header)}`);
    }
  }
}

async function inspectHomeAlerts(page, state, label) {
  const disclosure = page.locator(".pulse-problems-btn");
  const sheet = page.locator("#pulse-alert-sheet");
  if (!(await disclosure.isVisible()) || !(await sheet.count())) return;
  const initiallyExpanded = (await disclosure.getAttribute("aria-expanded")) === "true";
  const save = async (section) => {
    const audit = await page.evaluate(inspectPage);
    state.issues.push(...audit.issues.map((issue) => ({ ...issue, section })));
    if (state.width === 390) {
      const screenshot = `${label}/home-${section}-390-${state.colorScheme}.png`;
      await page.screenshot({ path: join(output, screenshot), animations: "disabled" });
      (state.alertScreenshots ??= []).push(screenshot);
    }
  };
  if (!initiallyExpanded) await disclosure.click();
  await save("alerts");
  const firstAlert = page.locator("#pulse-problems-list .pulse-row").first();
  if (!(await firstAlert.isVisible())) throw new Error("Expanded Home alerts are hidden");
  await firstAlert.click();
  await page.locator("#pulse-alert-sheet[open]").waitFor();
  await save("alert-detail");
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  if (!initiallyExpanded) await disclosure.click();
}

async function capture(browser, label, url) {
  const report = { expectedStates: states.length, states: [], errors: [] };
  await mkdir(join(output, label), { recursive: true });
  for (const { flow, hash, settle, width, height, colorScheme } of states) {
    const state = { flow, width, height, colorScheme, issues: [], errors: [] };
    report.states.push(state);
    const context = await browser.newContext({ viewport: { width, height }, colorScheme });
    try {
      const page = await context.newPage();
      page.on("pageerror", (error) => state.errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") state.errors.push(message.text());
      });
      page.setDefaultTimeout(8_000);
      const response = await page.goto(new URL(hash, url).href);
      if (!response?.ok()) throw new Error(`Preview navigation returned ${response?.status()}`);
      await settle(page, label);
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.scrollTo(0, 0);
      });
      Object.assign(state, await page.evaluate(inspectPage));
      if (state.viewport.width !== width || state.viewport.height !== height || !state.targets || !state.textSamples) {
        throw new Error("Missing audit coverage for the expected viewport");
      }
      const screenshot = `${label}/${flow}-${width}-${colorScheme}.png`;
      const path = join(output, screenshot);
      await page.screenshot({ path, fullPage: true, animations: "disabled" });
      if (!(await stat(path)).size) throw new Error("Audit screenshot is empty");
      state.screenshot = screenshot;
      if (flow === "home") {
        await inspectHomeAlerts(page, state, label);
        if (label === "candidate" && width <= 720) await inspectPhoneHeaders(page);
      }
      if (flow === "analytics") await inspectAnalyticsTabs(page, state, label);
    } catch (error) {
      state.errors.push(error.message);
    } finally {
      await context.close();
    }
    console.log(`${label} ${flow} ${width} ${colorScheme}: ${state.issues.length} audit findings, ${state.errors.length} errors`);
  }
  report.passed = report.states.every((state) => state.issues.length === 0 && state.errors.length === 0);
  return report;
}

let candidate = { expectedStates: states.length, states: [], errors: [], passed: false };
let base;
try {
  // Run the exact Chromium and Playwright shipped with the pinned Duhem release.
  const playwright = join(process.env.DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs");
  const { chromium } = await import(pathToFileURL(playwright).href);
  const browser = await chromium.launch();
  try {
    candidate = await capture(browser, "candidate", candidateUrl);
    candidate.journeys = [];
    for (const viewport of [{ width: 360, height: 800 }, { width: 390, height: 844 }]) {
      candidate.journeys.push(...await captureJourneys(browser, candidateUrl, output, viewport));
    }
    candidate.passed &&= candidate.journeys.every(({ status }) => status === "passed");
    if (baseUrl) base = await capture(browser, "base", baseUrl);
  } finally {
    await browser.close();
  }
} catch (error) {
  candidate.errors.push(error.message);
}

const pairs = states.map(({ flow, width, height, colorScheme }, index) => ({
  flow, width, height, colorScheme,
  candidate: candidate.states[index]?.screenshot ?? null,
  base: base?.states[index]?.screenshot ?? null,
}));
const manifest = {
  candidateSha, baseSha, visualChanges: Boolean(baseUrl),
  comparison: baseUrl ? "visual files changed" : "no visual files changed",
  pairs,
};
const writeJson = (name, value) => writeFile(join(output, name), `${JSON.stringify(value, null, 2)}\n`);
await writeJson("audit.json", candidate);
if (base) await writeJson("base-audit.json", base);
await writeJson("pairing-manifest.json", manifest);

const complete = pairs.every((pair) => pair.candidate && (!baseUrl || pair.base));
if (!complete) console.error("The screenshot pairing manifest is incomplete");
if (!complete || !candidate.passed || candidate.errors.length) process.exitCode = 1;
