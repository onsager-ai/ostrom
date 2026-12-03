import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , candidateUrl, output, candidateSha, baseSha, baseUrl] = process.argv;
const releaseCard = '.fleet-card:has(.fleet-lane-title:text-is("Release Engineering"))';
const flows = [
  ["home", "#home", async (page) => {
    await page.locator('.home-decisions .t1:text-is("Approve the mobile release")').waitFor();
    await page.locator('#view .row:has-text("Release Engineering")').waitFor();
  }],
  ["lanes", "#lanes", async (page) => {
    await page.getByText("Waiting on Worker", { exact: true }).waitFor();
    await page.getByText("Waiting on CI", { exact: true }).waitFor();
    await page.getByRole("button", { name: "All lanes", exact: true }).click();
    await page.getByRole("button", { name: "Maintenance", exact: true }).waitFor();
    await page.locator(releaseCard).getByRole("button", { name: "+2 more", exact: true }).click();
    await page.getByText("Complete mobile QA", { exact: true }).waitFor();
  }],
  ["analytics", "#analytics", async (page) => {
    await page.locator("#analytics-spend details.data-health:not([open]) summary").waitFor();
    await page.getByText("Google AI Ultra · plan allocation", { exact: true }).waitFor();
    await page.locator("#analytics-throughput").getByText("Factory Activity", { exact: true }).waitFor();
    await page.locator("#analytics-quality").getByText("CI-Verified Merges", { exact: true }).waitFor();
    await page.locator("#analytics-adoption a").first().waitFor();
  }],
  ["lane-detail", "#lane/release", async (page) => {
    await page.getByRole("heading", { name: "Weekly Goal", exact: true }).waitFor();
    await page.getByRole("link", { name: /Prepare mobile release/ }).waitFor();
    await page.getByRole("button", { name: "Workers & Runs", exact: true }).click();
    await page.getByRole("heading", { name: "Active Runs", exact: true }).waitFor();
  }],
  ["session-inspector", "#lanes", async (page) => {
    await page.locator(releaseCard).getByRole("button", { name: "Inspect session", exact: true }).click();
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
  const controls = "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=checkbox], [role=radio], [role=switch], [role=slider]";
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
    const large = size >= 24 || (size >= 18.6667 && Number(computed.fontWeight) >= 700);
    textSamples++;
    contrast(element, computed.color, background(element), large ? 3 : 4.5, "text", label.slice(0, 100));
  }

  // Required graphical content includes chart data/legend marks, goal fills,
  // icon-only controls and the visible boundaries of enabled form inputs.
  const nonText = ".chart svg rect, .chart svg path[stroke], .chart svg line:not([stroke='var(--line)']), .legend .sw, .bar-fill";
  for (const element of scope.querySelectorAll(nonText)) {
    if (!participates(element)) continue;
    const computed = style(element);
    const foreground = element instanceof SVGElement ? (computed.fill === "none" ? computed.stroke : computed.fill)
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
  return {
    viewport: { width: innerWidth, height: innerHeight }, clientWidth: root.clientWidth, scrollWidth: root.scrollWidth,
    targets, textSamples, graphicsSamples, issues,
  };
}

if (!candidateUrl || !output || !candidateSha || !baseSha || !process.env.DUHEM_SIDECAR_DIR) {
  throw new Error("Usage: DUHEM_SIDECAR_DIR=… node scripts/pwa-gate-audit.mjs <candidate-url> <output-dir> <candidate-sha> <base-sha> [base-url]");
}

const states = flows.flatMap(([flow, hash, settle]) =>
  [[360, 800], [390, 844], [1280, 900]].flatMap(([width, height]) =>
    ["light", "dark"].map((colorScheme) => ({ flow, hash, settle, width, height, colorScheme }))));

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
      await settle(page);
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
