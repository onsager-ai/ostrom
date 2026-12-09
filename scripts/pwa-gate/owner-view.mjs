import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { spendContextFindings } from "./owner-experience.mjs";

const pricingTerms = /\b(?:exact[\s\p{Pd}]*priced|source[\s\p{Pd}]*reported|coverage|metered|digest[\s\p{Pd}]*tokens)\b/giu;
const cost = "#analytics-cost";
const homeSpend = '#view a[href^="#analytics/cost?range=today&target=spend"]';
const costSpend = `${cost} [data-drill-target="spend"] .kpi-val`;
const todayTotal = `${cost} > .panel-body > .kpi-grid > .kpi-cell:has(.kpi-lbl:is(:text-is("Today's spend"), :text-is("Metered Spend"), :text-is("Spend")))`;

export async function visibleCopy(page, selector) {
  return page.locator(selector).evaluateAll((roots) => {
    const copy = [];
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const fragments = new Map();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const element = node.parentElement;
        if (!element || element.closest("script, style, template, svg title, svg desc")) continue;
        const style = getComputedStyle(element);
        if (style.visibility !== "visible") continue;
        const staleControl = element.closest('button[data-freshness-state="stale"], [data-freshness-state="stale"] :is(.stale-dot-btn, .stale-dot-detail, [role="tooltip"])');
        let block = staleControl ?? element;
        while (!staleControl && block !== root && getComputedStyle(block).display.startsWith("inline")) block = block.parentElement;
        const range = document.createRange();
        range.selectNodeContents(node);
        if (![...range.getClientRects()].some(({ width, height }) => width > 1 && height > 1)) continue;
        if (element.closest('[hidden]') || !element.checkVisibility({ opacityProperty: true, checkOpacity: true })) continue;
        if (style.clipPath === "inset(50%)" || element.closest(".sr-only, .visually-hidden")) continue;
        fragments.set(block, (fragments.get(block) ?? "") + node.textContent);
      }
      for (const [element, raw] of fragments) {
        const text = raw.replace(/\s+/gu, " ").trim();
        if (text) copy.push({
          element: element.id ? `#${element.id}` : element.localName, text,
          state: element.closest('[data-freshness-state="stale"]') &&
            element.matches('button[data-freshness-state], .stale-dot-btn, .stale-dot-detail, [role="tooltip"]') ? "stale" : undefined,
        });
      }
    }
    return copy;
  });
}

async function recordPricing(page, state, presentation) {
  const copy = await visibleCopy(page, "#view, .topbar");
  const matches = copy.flatMap(({ element, text }) => [...text.matchAll(pricingTerms)].map((match) => ({
    element, term: match[0],
    excerpt: text.slice(Math.max(0, match.index - 22), match.index + match[0].length + 22),
  })));
  state.copy ??= [];
  state.copy.push({ presentation, visibleBlocks: copy.length, count: matches.length, matches: matches.slice(0, 12) });
}

async function openCost(page, range) {
  await page.goto("about:blank");
  const response = await page.goto(`/#analytics/cost?range=${range}`);
  assert(response?.ok(), `Analytics Cost preview returned HTTP ${response?.status()}`);
  await page.locator(costSpend).waitFor();
}

export async function ownerPricingCopy(page, { phone }, state) {
  await page.locator(homeSpend).waitFor();
  await recordPricing(page, state, "Home");
  // The cost-empty-unavailable journey checks the failed response separately.
  for (const range of ["today", "7d"]) {
    await openCost(page, range);
    await recordPricing(page, state, `Analytics Cost ${range}`);
    if (phone) {
      await page.getByRole("button", { name: "About this tab" }).click();
      await page.locator("#analytics-mobile-info").waitFor();
      await recordPricing(page, state, `Analytics Cost ${range} info`);
    }
  }
  assert(state.copy.every(({ count }) => count === 0), state.copy
    .filter(({ count }) => count > 0)
    .map(({ presentation, count }) => `${presentation}: ${count} pricing terms`).join("; "));
}

export async function ownerTodaySpend(page, settings, state) {
  const checkerPath = process.env.PWA_GATE_BLOCK_INFORMATION;
  assert(checkerPath, "PWA_GATE_BLOCK_INFORMATION must point to the pinned Onsager block information checker");
  await page.locator(costSpend).waitFor();
  const primary = await page.locator(costSpend).innerText();
  assert.match(primary, /^\$[\d,.]+$/, "The Today control needs a populated spend total");
  const { checkBlockInformation } = await import(pathToFileURL(checkerPath).href);
  // The target and labels identify the selected Today total and any duplicate KPI.
  state.metrics = await checkBlockInformation(page, {
    metrics: [{
      key: "Ostrom · recorded compute spend · viewer's Today",
      selector: `${cost} [data-drill-target="spend"], ${todayTotal}`,
      required: true,
    }],
  });
  assert.equal(state.metrics.findings.length, 0, "Analytics Cost repeats the same Today spend total");
}

const zonePattern = /\b(?:[A-Za-z_]+(?:\/[A-Za-z_]+)+|UTC|GMT)\b/g;
const observationLabel = /(?:^|[·,]\s*)(?:updated|as\s+of|synced)\b|·\s*stale\s*$/iu;

export async function ownerSpendContext(page, { phone, timeZone }, state) {
  const response = await page.request.get("/v1/dashboard");
  assert(response.ok(), "The spend context control needs a dashboard snapshot");
  const { sourceFreshness } = await response.json();
  const rollup = sourceFreshness.find(({ key }) => key === "semon:spend")
    ?? sourceFreshness.find(({ key }) => key === "semon:rollup");
  state.spendSource = { status: rollup?.status, observedAt: rollup?.lastSuccessAt };
  assert.equal(rollup?.status, "fresh", "The spend context control needs a fresh spend observation");

  const home = page.locator(homeSpend);
  await home.waitFor();
  const homeLabel = await home.locator(".pulse-spend-copy strong").innerText();
  assert.match(homeLabel, /^\$[\d,.]+ today$/i);
  assert.doesNotMatch(await home.innerText(), observationLabel);

  state.context = [{ route: "Home", spend: homeLabel }];
  const costContext = [];
  for (const [range, period] of [["today", "Today"], ["7d", "7d"]]) {
    await openCost(page, range);
    const rangeControl = phone
      ? page.locator(".topbar .analytics-range-btn > span:first-child")
      : page.locator(`${cost} .analytics-range .seg button[aria-pressed="true"]`);
    const selected = (await rangeControl.innerText()).trim();
    const zone = phone ? selected.split(" · ")[1] : (await page.locator(`${cost} .cost-zone`).innerText()).trim();
    assert.equal(selected, phone ? `${period} · ${timeZone}` : period);
    assert.equal(zone, timeZone);

    const header = await visibleCopy(page, `.topbar, ${cost} > .analytics-panel-head`);
    const body = await visibleCopy(page, `${cost} > .panel-body`);
    const metadata = await visibleCopy(page,
      `${cost} .panel-body :is(.kpi-foot, .analytics-meta-note, .band > .muted, .analytics-detail-row > .muted)`);
    const labels = (copy) => copy.map(({ text }) => text).filter((text) => observationLabel.test(text));
    costContext.push({
      route: `Analytics Cost ${range}`,
      header: {
        period: header.flatMap(({ text }) => text.split("·").map((part) => part.trim())).filter((part) => part === period),
        timeZone: header.flatMap(({ text }) => text.match(zonePattern) ?? []),
      },
      cards: {
        period: metadata.flatMap(({ text }) => text.split("·").map((part) => part.trim())).filter((part) => part === period),
        timeZone: metadata.flatMap(({ text }) => text.match(zonePattern) ?? []),
      },
      headerFreshnessLabels: labels(header.filter(({ text }) => text !== "Updated · reload")),
      cardFreshnessLabels: labels(body.filter(({ state }) => state !== "stale")),
    });
  }
  state.context.push(...costContext);
  assert.deepEqual(spendContextFindings(costContext), []);
}
