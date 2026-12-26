import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { emulateOwnerSafeArea, ownerRefreshPresentation } from "./owner-refresh.mjs";
import { ownerPricingCopy, ownerSpendContext, ownerTodaySpend, visibleCopy } from "./owner-view.mjs";
import {
  alertFindings, amberPaint, decisionEmptyFindings, duplicateMetricFindings,
  freshnessFindings, freshnessTextFindings, ownerContentFindings, spacingFindings,
} from "./owner-experience.mjs";

const MAX_POLLING_PAYLOAD_BYTES = 500_000;
const internalTitle = "Approve the mobile release";
const alertName = /^Repeated failures(?: ·|$)/;
const costJargon = /\b(?:exact[\s\p{Pd}]*priced|source[\s\p{Pd}]*reported|coverage|metered|digest[\s\p{Pd}]*tokens)\b/iu;
const decisionTabs = (page) => page.getByRole("group", { name: "Decision folders", exact: true });
const pendingRows = ".inbox-list .inbox-item";
const view = (page, key) => page.locator(`#view[data-view-ready="${key}"]`);
const heading = (scope, name) => scope.getByRole("heading", { name, exact: typeof name === "string" });
const button = (scope, name) => scope.getByRole("button", { name, exact: typeof name === "string" });
const mobileAnalyticsRange = (page, range) => button(page.locator("#analytics-topbar-controls"),
  new RegExp(`^${range}(?: · [^,]+)?(?:, Compare prior period (?:on|off))?$`));
const link = (scope, name) => scope.getByRole("link", { name, exact: typeof name === "string" });
const moreButton = (page) => button(page.locator("#mobile-nav"), "More");
const moreDecisions = (page) => page.locator("#more-popover").getByRole("menuitem", { name: /^Decisions\b/ });

class FixtureMissing extends Error {}

function fixture(condition, message) {
  if (!condition) throw new FixtureMissing(message);
}

async function at(page, hash, key = hash.slice(1)) {
  // Bare hashes name a surface. Some journeys enter one that already has saved filters.
  await page.waitForURL((url) => hash.includes("?") ? url.hash === hash : url.hash.split("?")[0] === hash);
  await view(page, key).waitFor();
}

async function pressBack(page, kind, origin) {
  if (kind === "browser") await page.goBack({ waitUntil: "commit" });
  else if (page.viewportSize().width <= 720) await button(page, `Back to ${origin}`).click();
  else await page.locator("#breadcrumbs").getByRole("link", { name: origin, exact: true }).click();
}

async function pick(page, label, option, desktop = page) {
  if (page.viewportSize().width <= 720) {
    const trigger = button(page, label);
    const menu = page.locator(`#${await trigger.getAttribute("aria-controls")}`);
    const bounds = await trigger.boundingBox();
    assert(bounds?.width >= 44 && bounds?.height >= 44, `${label} should be a 44 px touch target`);
    await trigger.click();
    const choice = menu.getByRole("menuitem", { name: option, exact: typeof option === "string" });
    const optionBounds = await choice.boundingBox();
    assert(optionBounds?.width >= 44 && optionBounds?.height >= 44, `${option} should be a 44 px touch target`);
    await choice.click();
    await menu.waitFor({ state: "hidden" });
  } else {
    await button(desktop, option).click();
  }
}

function tile(page, name) {
  if (name === "Today's spend") return page.locator(".pulse-spend-row");
  return page.locator(".pulse-tile, .pulse-stat-tile").filter({ has: page.getByText(name, { exact: true }) });
}

function kpi(page, panel, name) {
  return page.locator(`#analytics-${panel} .kpi-cell`).filter({ has: page.getByText(name, { exact: true }) });
}

async function openDetail(page, titleLink, title) {
  const route = await titleLink.getAttribute("href");
  assert.match(route ?? "", /^#decisions\/decision\/.+/, "The title should open an Ostrom decision");
  assert.equal(await titleLink.getAttribute("target") ?? "_self", "_self", "The title should stay in its tab");
  await titleLink.click();
  await at(page, route, "decisions");
  await heading(page.locator(".inbox-pane"), title).waitFor();
  await heading(page.locator(".inbox-pane"), "Recommendation").waitFor();
}

async function homeDecision(page, kind, { phone }, state) {
  const title = link(page.locator(".pulse-decisions"), internalTitle);
  await title.waitFor();
  // The collapsed Home content can fit within a taller phone viewport.
  if (phone) await openHomeAlerts(page);
  await page.evaluate(() => window.scrollTo(0, 24));
  // Check the actual position after Playwright makes the title actionable.
  await title.click({ trial: true });
  const scroll = await page.evaluate(() => {
    const root = document.scrollingElement;
    return { max: root.scrollHeight - root.clientHeight, before: window.scrollY };
  });
  state.homeScroll = scroll;
  fixture(!phone || scroll.max >= 20, "Expanded Home alerts must provide at least 20 px of phone scroll");
  assert(scroll.before >= Math.min(scroll.max, 20),
    `The decision title should be reachable with Home scrolled (scrollY ${scroll.before}, max ${scroll.max})`);
  await openDetail(page, title, internalTitle);
  await pressBack(page, kind, "Home");
  await at(page, "#home");
  await title.waitFor();
  try {
    await page.waitForFunction((y) => Math.abs(window.scrollY - y) <= (y > 2 ? 2 : 0), scroll.before);
  } finally {
    scroll.after = await page.evaluate(() => window.scrollY);
  }
}

async function pendingDecision(page, kind, { phone }) {
  if (phone) {
    await moreButton(page).click();
    await moreDecisions(page).click();
  } else {
    const desktopNav = page.getByRole("navigation", { name: "More places", exact: true });
    await link(desktopNav, "Decisions").click();
  }
  await at(page, "#decisions");
  const pending = decisionTabs(page).getByRole("button", { name: "Pending", exact: true, pressed: true });
  await pending.waitFor();
  const row = page.locator(pendingRows).filter({ has: page.getByText(internalTitle, { exact: true }) });
  await openDetail(page, row, internalTitle);
  await pressBack(page, kind, "Decisions");
  await at(page, "#decisions");
  await pending.waitFor();
  await row.waitFor();
  await page.locator(".inbox.reading").waitFor({ state: "hidden" });
}

async function fixtureJson(page, path) {
  const response = await page.request.get(path, { timeout: 4_000 });
  fixture(response.ok(), `Preview fixture GET ${path} returned HTTP ${response.status()}`);
  return response.json();
}

async function fixtureDecisions(page) {
  const rows = await fixtureJson(page, "/v1/decisions?status=pending&authority=owner");
  fixture(Array.isArray(rows) && rows.some(({ title }) => title === internalTitle),
    "Preview must serve the seeded internal decision");
  return rows;
}

function externalFixture(decisions) {
  const row = decisions.find(({ evidence }) => evidence?.actionUrl);
  fixture(row, "Preview needs a seeded pending decision with evidence.actionUrl");
  fixture(URL.canParse(row.evidence.actionUrl), "External decision fixture needs an absolute action URL");
  const url = new URL(row.evidence.actionUrl);
  fixture(url.protocol === "https:" &&
    (url.hostname.endsWith(".test") || url.hostname === "example.org" ||
       (url.hostname === "github.com" && url.pathname.startsWith("/example-org/"))),
    "External decision must point at a synthetic fixture destination");
  return { ...row, url };
}

async function allDecisionTitles(page) {
  const decisions = await fixtureDecisions(page);
  externalFixture(decisions);
  const home = page.locator(".pulse-decisions");
  for (const { id, title } of decisions) {
    const titleLink = link(home, title);
    assert.equal(await titleLink.getAttribute("href"), `#decisions/decision/${encodeURIComponent(id)}`);
    await openDetail(page, titleLink, title);
    await pressBack(page, "browser");
    await at(page, "#home");
  }
  await link(view(page, "home"), /^All decisions\b/).click();
  await at(page, "#decisions?status=all", "decisions");
}

async function externalShortcut(page) {
  const { title, evidence, url } = externalFixture(await fixtureDecisions(page));
  const row = page.locator(".pulse-decision").filter({ has: link(page, title) });
  const actionLabel = evidence.actionLabel ?? "Open shortcut";
  const shortcut = link(row, `${actionLabel} · ${title}`).and(row.locator('[target="_blank"]'));
  assert.equal(await shortcut.getAttribute("href"), url.href);
  assert.notEqual(await shortcut.getAttribute("aria-label") ?? await shortcut.innerText(), title);
  // The fixture destination represents the tab the user returns from. Intercept its exact
  // address before clicking so this exercise cannot send a request to an outside service.
  await page.context().route(url.href, (route) => route.fulfill({ contentType: "text/html", body: "<h1>Fixture destination</h1>" }));
  const [popup] = await Promise.all([page.waitForEvent("popup"), shortcut.click()]);
  await popup.waitForURL(url.href);
  await heading(popup, "Fixture destination").waitFor();
  await popup.close();
  await at(page, "#home");
  await link(row, title).waitFor();
}

async function replyDraftAndReturn(page) {
  const original = (await fixtureDecisions(page)).find(({ title }) => title === internalTitle);
  await openDetail(page, link(page.locator(".pulse-decisions"), original.title), original.title);
  const detail = page.locator(".inbox-pane");
  await button(detail, "Reply…").click();
  const draft = detail.getByRole("textbox", { name: "Reply to decision" });
  await draft.fill("Preview-only reply draft");
  assert(await button(detail, "Send reply").isEnabled());
  await button(detail, "Cancel").click();
  await draft.waitFor({ state: "hidden" });
  await pressBack(page, "app", "Home");
  await at(page, "#home");
  await link(page.locator(".pulse-decisions"), original.title).waitFor();
  assert.deepEqual((await fixtureDecisions(page)).find(({ id }) => id === original.id), original,
    "Canceling a draft should leave the fixture decision unchanged");
}

async function ownerDecisionExpiry(page, { now, timeZone }) {
  const decisionsPath = "/v1/decisions?status=all&authority=owner";
  const decisions = await fixtureJson(page, decisionsPath);
  const original = Array.isArray(decisions) && decisions.find(({ title }) => title === internalTitle);
  fixture(original?.status === "pending" && original.authority === "owner",
    "Preview needs a pending owner decision to exercise confirmation expiry");
  const expiresAt = new Date(now.getTime() + 10 * 60_000).toISOString();
  const confirmationToken = "fixture-expired";
  const decisionsUrl = new URL(decisionsPath, page.url()).href;
  const allDecisionsUrl = new URL("/v1/decisions?status=all", page.url()).href;
  const pendingDecisionsUrl = new URL("/v1/decisions?status=pending&authority=owner", page.url()).href;
  const confirmationsUrl = new URL("/v1/m4/confirmations", page.url()).href;
  const resolveUrl = new URL(`/v1/m4/decisions/${encodeURIComponent(original.id)}/resolve`, page.url()).href;
  const expiresAtDecisions = decisions.map((decision) => decision.id === original.id ? { ...decision, expiresAt } : decision);
  await page.route((url) => [decisionsUrl, allDecisionsUrl, pendingDecisionsUrl].includes(url.href), (route) => {
    const list = new URL(route.request().url()).href === pendingDecisionsUrl
      ? expiresAtDecisions.filter(({ status }) => status === "pending")
      : expiresAtDecisions;
    return route.fulfill({ json: list });
  });
  await page.route((url) => url.href === confirmationsUrl, (route) => route.fulfill({ json: { confirmationToken } }));
  await page.route((url) => url.href === resolveUrl, (route) => route.fulfill({
    status: 410, json: { error: "Confirmation expired", code: "decision_expired" },
  }));

  const title = link(page.locator(".pulse-decisions"), original.title);
  await openDetail(page, title, original.title);
  const detail = page.locator(".inbox-pane");
  const due = detail.locator(`summary time[datetime="${expiresAt}"]`);
  await due.waitFor();
  const local = new Intl.DateTimeFormat("sv-SE", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(Date.parse(expiresAt));
  assert((await due.innerText()).startsWith(`Due ${local} UTC`));
  assert.equal(await due.getAttribute("title"), expiresAt);
  const layout = () => assertFeedLayout(page, ".inbox-pane", "h2, h3, p, summary, .metadata, .acts, .confirm-strip, button, textarea");
  await layout();

  const reply = button(detail, "Reply…");
  const draft = detail.getByRole("textbox", { name: "Reply to decision" });
  const answer = "Preview-only expiry check";
  await reply.click();
  await draft.fill(answer);
  await button(detail, "Send reply").click();
  const confirmation = detail.locator(".confirm-strip");
  await confirmation.getByText(`Answer: ${answer}`, { exact: true }).waitFor();
  await layout();
  await button(confirmation, "Confirm answer").click();
  await detail.getByRole("alert").and(page.getByText("Confirmation expired", { exact: true })).waitFor();
  await confirmation.waitFor({ state: "hidden" });
  assert.equal(await detail.locator(".decision-controls").getByRole("button", { disabled: true }).count(), 0,
    "Decision controls should be enabled after an expired confirmation");
  await layout();
  await reply.click();
  await draft.waitFor();
  await button(detail, "Cancel").click();

  await pressBack(page, "app", "Home");
  await at(page, "#home");
  await link(page.locator(".pulse-decisions"), original.title).waitFor();
}

async function openHomeAlerts(page) {
  const disclosure = page.locator(".pulse-problems-btn");
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  return disclosure;
}

async function alertSheet(page, dismiss) {
  const { policyAlerts } = await fixtureJson(page, "/v1/dashboard");
  const alert = policyAlerts?.find(({ ruleCode, detail }) =>
    ruleCode === "two_failure_stop" && detail?.ownerPage !== false
    && detail?.repository === "example-org/release" && detail?.number === 42);
  fixture(alert?.summary && Number.isInteger(alert.detail.consecutiveFailures),
    "Preview needs the repeated failure summary and consecutive head count for release #42");
  const disclosure = await openHomeAlerts(page);
  const problems = page.locator("#pulse-problems-list");
  const laneIssues = page.locator('.pulse-lane-issues[href="#lanes?filter=attention"]');
  await laneIssues.waitFor();
  assert.equal(await laneIssues.count(), 1);
  assert.match(await laneIssues.innerText(), /^Lanes handling [\d,]+ issues? ›$/);
  assert.doesNotMatch(await problems.innerText(), /Lane quiet|Waiting for input|Stalled run|Duplicate open goals|Exceeded goal still open|Goal update overdue/);
  const row = button(problems, alertName);
  await row.click();
  const sheet = page.getByRole("dialog", { name: alertName });
  await sheet.getByText(alert.summary, { exact: true }).waitFor();
  await sheet.getByText(`${alert.detail.consecutiveFailures} consecutive failed heads`, { exact: true }).waitFor();
  await sheet.locator("dl > div").filter({ has: page.getByText("Owner", { exact: true }) })
    .getByText("Release Engineering", { exact: true }).waitFor();
  const opened = sheet.locator("dl > div").filter({ has: page.getByText("Opened", { exact: true }) }).locator("dd");
  assert.equal(await opened.innerText(), await opened.locator("time").innerText());
  if (dismiss === "back") await pressBack(page, "browser");
  else await button(sheet, "Close alert").click();
  await sheet.waitFor({ state: "hidden" });
  await at(page, "#home");
  assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
  await row.waitFor();
}

async function bottomSheetChecker() {
  const checkerPath = process.env.OSTROM_BOTTOM_SHEET_CHECK;
  fixture(checkerPath, "OSTROM_BOTTOM_SHEET_CHECK must point to the pinned UI-28 checker");
  return import(pathToFileURL(checkerPath).href);
}

async function pulseAlertSheet(page) {
  await openHomeAlerts(page);
  const trigger = button(page.locator("#pulse-problems-list"), alertName);
  await trigger.waitFor({ state: "visible" });
  assert(await trigger.isEnabled(), "Pulse alert trigger should be enabled");
  const alertDialog = page.locator("#pulse-alert-sheet");
  const { assertModalBottomSheet } = await bottomSheetChecker();
  await assertModalBottomSheet(page, {
    name: "pulse-alert-sheet",
    sheet: alertDialog,
    scrollBody: ".inspector-content",
    open: async () => {
      assert(await trigger.isEnabled(), "Pulse alert trigger should remain attached and enabled");
      await trigger.evaluate((element) => element.click());
      await alertDialog.waitFor({ state: "visible" });
    },
    close: () => button(alertDialog, "Close alert").click(),
  });
  assert.equal(await page.evaluate(() => Boolean(history.state?.ostromSheet)), false);
}

async function freshnessSheet(page) {
  const trigger = button(page, "Source freshness");
  await trigger.waitFor({ state: "visible" });
  const freshnessDialog = page.locator("#freshness-sheet");
  const { assertModalBottomSheet } = await bottomSheetChecker();
  await assertModalBottomSheet(page, {
    name: "freshness-sheet",
    sheet: freshnessDialog,
    scrollBody: ".inspector-content",
    open: async () => {
      assert(await trigger.isEnabled(), "Source freshness trigger should remain attached and enabled");
      await trigger.evaluate((element) => element.click());
      await freshnessDialog.waitFor({ state: "visible" });
    },
    close: () => page.locator("#freshness-close").click(),
  });
}

async function fleetLaneSheet(page) {
  const history = page.locator("section.band-group").filter({ has: heading(page, "Session History") });
  await history.waitFor({ state: "visible" });
  const trigger = history.locator("button.fleet-action");
  await trigger.waitFor({ state: "visible" });
  assert(await trigger.isEnabled(), "Session History trigger should be enabled");
  const laneDialog = page.locator("#fleet-lane-sheet");
  const { assertModalBottomSheet } = await bottomSheetChecker();
  await assertModalBottomSheet(page, {
    name: "fleet-lane-sheet",
    sheet: laneDialog,
    scrollBody: ".inspector-content",
    open: async () => {
      assert(await trigger.isEnabled(), "Session History trigger should remain attached and enabled");
      await trigger.evaluate((element) => element.click());
      await laneDialog.waitFor({ state: "visible" });
    },
    close: () => button(laneDialog, "Close lane sessions").click(),
  });
}

async function sessionInspectorSheet(page) {
  const history = page.locator("section.band-group").filter({ has: heading(page, "Session History") });
  const trigger = history.locator("button.fleet-action");
  const laneSheet = page.locator("#fleet-lane-sheet");
  const inspector = page.locator("#session-inspector");
  const { assertModalBottomSheet } = await bottomSheetChecker();
  await assertModalBottomSheet(page, {
    name: "session-inspector",
    sheet: inspector,
    scrollBody: ".inspector-content",
    open: async () => {
      if (!await laneSheet.isVisible()) await trigger.evaluate((element) => element.click());
      if (page.viewportSize().width <= 720) await pick(page, "Lane sessions", /^Live \(/);
      else await laneSheet.getByRole("tab", { name: /^Live \(/ }).click();
      await laneSheet.locator("#fleet-sheet-panel .fleet-worker").filter({ hasText: "Release Engineering Manager" })
        .evaluate((element) => element.click());
    },
    close: () => button(inspector, "Close Session Inspector").click(),
  });
}

async function ownerAlertsFreshness(page, settings, state) {
  await openHomeAlerts(page);
  const rows = page.locator("#pulse-problems-list button.pulse-row:visible");
  await rows.first().waitFor();
  const alerts = await rows.evaluateAll((nodes) => nodes.map((node) => ({
    severity: node.dataset.severity,
    dueAt: node.dataset.dueAt,
  })));
  assert(alerts.length > 0, "The expanded fixture must show at least one alert");
  for (const [index, alert] of alerts.entries()) {
    const title = await textGeometry(rows.nth(index).locator(".pulse-alert-copy > strong"));
    Object.assign(alert, { title: title.text, clipped: title.clipped });
  }
  state.alerts = alerts;
  const alertIssues = alertFindings(alerts, settings.now.getTime());
  assert.equal(alertIssues.length, 0, alertIssues.join("\n"));
  await ownerTopbarFreshness(page, settings, state);
}

async function requireTodayRange(page, phone) {
  if (phone) {
    await mobileAnalyticsRange(page, "Today").waitFor();
  } else {
    const range = page.getByRole("group", { name: "Analytics time range" });
    await range.getByRole("button", { name: "Today", exact: true, pressed: true }).waitFor();
  }
}

async function deliveryToday(page, { day, timeZone, phone }) {
  const goals = tile(page, "Goals done today");
  const prs = tile(page, "PRs merged today");
  const tiles = page.locator(".pulse-tiles");
  const spendRow = page.locator(".pulse-tiles .pulse-spend-row");
  const spendCard = page.locator(".pulse-tiles > :has(> .pulse-spend-row), .pulse-tiles > .pulse-spend-row").first();
  const factory = await fixtureJson(page, `/v1/factory?range=today&tz=${encodeURIComponent(timeZone)}`);
  const { completedGoals, mergedPrs } = factory.ownerInteractionsPerUnit;
  fixture(Number.isInteger(completedGoals) && Number.isInteger(mergedPrs),
    `Preview needs goals and PR counts for ${day} in ${timeZone}`);
  const [goalCount, prCount] = await Promise.all([goals.locator("strong").innerText(), prs.locator("strong").innerText()]);
  assert.equal(Number(goalCount.replaceAll(",", "")), completedGoals, "Home should show today's goals done");
  assert.equal(Number(prCount.replaceAll(",", "")), mergedPrs, "Home should show today's PRs merged");

  await spendRow.waitFor();
  assert.match(await spendRow.locator("strong").innerText(), /^\$[\d,.]+ today$/);
  await spendRow.getByText("Detail ›", { exact: true }).waitFor();
  assert.equal(await spendRow.getAttribute("href"), "#analytics/cost?range=today&target=spend");
  assert.equal(await page.locator(".pulse-tile-cost").count(), 0);
  assert.equal(await page.locator('#view [data-drill-target="cost-per-goal"]').count(), 0);
  const [goalBox, prBox, spendBox, tilesBox] = await Promise.all([
    goals.boundingBox(), prs.boundingBox(), spendCard.boundingBox(), tiles.boundingBox(),
  ]);
  assert(goalBox && prBox && spendBox && tilesBox, "Both delivery tiles and the compact Spend row should be visible");
  assert.equal(goalBox.y, prBox.y, "Goals and PRs should share the first row");
  assert(spendBox.y >= goalBox.y + goalBox.height && spendBox.height < goalBox.height,
    "Spend belongs below delivery as a compact row");
  assert(Math.abs(spendBox.x - tilesBox.x) <= 1 && Math.abs(spendBox.x + spendBox.width - tilesBox.x - tilesBox.width) <= 1,
    "Spend should span the full delivery grid");

  await goals.click();
  await view(page, "analytics").waitFor();
  await requireTodayRange(page, phone);
  assert.equal(await kpi(page, "delivery", "Goals done").locator(".kpi-val").innerText(), goalCount);
  assert.equal(await kpi(page, "delivery", "PRs merged").locator(".kpi-val").innerText(), prCount);
  for (const metric of ["completedGoals", "mergedPrs"]) {
    await page.locator(`#analytics-delivery [data-metric="${metric}"] .analytics-plot`).waitFor();
  }
  const scrub = page.locator("#analytics-delivery .analytics-scrub-label");
  const inspected = phone ? await scrub.locator(".analytics-scrub-short").getAttribute("title")
    : await scrub.locator(".analytics-scrub-full").innerText();
  assert(inspected?.includes(day) && inspected.includes(timeZone),
    `Delivery chart should show ${day} in ${timeZone}. Saw ${inspected}`);
  await pressBack(page, "browser");
  await at(page, "#home");
}

async function costFromHome(page, { phone }) {
  const spend = tile(page, "Today's spend");
  const amount = (await spend.locator("strong").innerText()).replace(/ today$/, "");
  await spend.click();
  await view(page, "analytics").waitFor();
  await requireTodayRange(page, phone);
  const panel = page.locator("#analytics-cost");
  const today = panel.locator('[data-drill-target="spend"]');
  assert.match(amount, /^\$[\d,.]+$/, "Fixture should have spend recorded today");
  assert.equal(await today.locator(".kpi-val").innerText(), amount);
  if (phone) {
    const picker = page.locator(".analytics-page-picker .analytics-picker-btn");
    assert.equal((await picker.innerText()).replace(/\s+/g, " "), "Cost ▾");
    const label = picker.locator("span").first();
    assert(await label.evaluate((node) => node.scrollWidth <= node.clientWidth), "The Cost tab label should fit");
    const range = mobileAnalyticsRange(page, "Today");
    const [control, chevron] = await Promise.all([range.boundingBox(), range.locator("span").last().boundingBox()]);
    assert(control && chevron && chevron.x + chevron.width <= control.x + control.width
      && control.x + control.width <= page.viewportSize().width, "The Today control and chevron should fit inside the viewport");
  }
  assert.equal(await panel.locator('.kpi-cell:has(.kpi-lbl:is(:text-is("Today\'s spend"), :text-is("Spend")))').count(), 1);
  const chart = panel.locator('[data-metric="pricedUsd"]');
  await heading(chart, /(?:Hourly|Daily) spend/).waitFor();
  await chart.locator(".analytics-plot").waitFor();
  await assertCostCopy(page);
  await heading(panel, "Spend by Lane").waitFor();
  await pressBack(page, "browser");
  await at(page, "#home");
}

async function analyticsBreakdownLayout(page) {
  const assertLayout = async (panel, scrollTarget, notices, chooser) => {
    await scrollTarget.locator(".analytics-plot").scrollIntoViewIfNeeded();
    for (const [metric, reason] of Object.entries(notices)) {
      const card = panel.locator(`[data-metric="${metric}"]`);
      const notice = card.locator(".analytics-breakdown-limit");
      await notice.waitFor();
      assert.equal(await notice.innerText(), `Total only. The source has ${reason}.`, metric);
      assert.equal(await card.getByRole("combobox").count(), 0, metric);
    }
    await panel.getByRole("combobox", { name: chooser, exact: true }).waitFor();
    const layout = await panel.evaluate((panel) => {
      const overflow = [];
      for (const card of panel.querySelectorAll(".analytics-multiple")) {
        const { left, right } = card.getBoundingClientRect();
        for (const node of [card, ...card.querySelectorAll(".analytics-breakdown, .analytics-breakdown-limit, label, select")]) {
          const bounds = node.getBoundingClientRect();
          if (bounds.left < left - 1 || bounds.right > right + 1 || bounds.left < -1
            || bounds.right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 1) {
            overflow.push(`${card.dataset.metric} ${node.tagName}: ${bounds.left}–${bounds.right}, ${node.scrollWidth}/${node.clientWidth}px`);
          }
        }
      }
      return { width: innerWidth, height: innerHeight, scrolled: scrollY > 0, documentWidth: document.documentElement.scrollWidth, overflow };
    });
    assert.deepEqual(layout, { width: 390, height: 844, scrolled: true, documentWidth: 390, overflow: [] });
  };

  const delivery = page.locator("#analytics-delivery");
  await assertLayout(delivery, delivery.locator('[data-metric="interactionsPerMergedPr"]'), {
    completedGoals: "no goal counts by lane",
    interactionsPerMergedPr: "no interaction and merge counts by lane",
    ownerInteractions: "no interaction counts by lane",
    typedMessages: "no message counts by lane",
    decisionPrompts: "no prompt counts by lane",
  }, "PRs merged breakdown");
  assert.match(await delivery.locator(".analytics-scrub-short").getAttribute("title"), /Inspecting \d{4}-\d{2}-\d{2} vs \d{4}-\d{2}-\d{2}/);
  assert.equal(await page.locator(".analytics-toggle").getAttribute("aria-pressed"), "true");

  const costHash = "#analytics/cost?range=7d&compare=on";
  await page.goto(`/${costHash}`);
  await at(page, costHash, "analytics");
  const cost = page.locator("#analytics-cost");
  await assertLayout(cost, cost.locator('[data-metric="costPerGoalDone"]'),
    { costPerGoalDone: "no goal counts by lane" }, "Daily spend breakdown");
}

async function lanesAndWorkers(page, { phone }) {
  await pick(page, "Lane filter", "All lanes");
  const idle = button(page, /^Idle \(/);
  if (await idle.getAttribute("aria-expanded") === "false") await idle.click();
  await page.getByText("Maintenance", { exact: true }).waitFor();
  const lane = page.locator(".fleet-card").filter({ has: page.getByText("Release Engineering", { exact: true }) });
  const hash = await lane.getAttribute("href");
  await lane.click();
  await at(page, hash, "lane-detail");
  await heading(page, "This week").waitFor();
  const goal = page.locator(".band.weekly-goal");
  await goal.getByText("2 of 5 done", { exact: true }).waitFor();
  await goal.getByText("Publish the candidate", { exact: true }).waitFor();
  assert.doesNotMatch(await goal.innerText(), /\b(?:[A-Za-z]+_[A-Za-z_]+|usd_est|ratio_pct)\b/i,
    "Weekly Goal should use readable units");
  const paths = await Promise.all(["This week", "Open Decisions", "Policy Alerts", "Open Friction", "GitHub PRs", "Checkpoints"]
    .map((title) => heading(page, title).locator('svg[data-ui-icon="ostrom"] path').getAttribute("d")));
  assert(paths.every((path) => path && path !== "M3 6h18M3 12h18M3 18h18") && new Set(paths).size === paths.length,
    "Lane detail section headings should have distinct icons");
  const laneTabs = page.locator("#view .lane-detail-tabs");
  const workers = phone ? button(laneTabs, "Lane detail") : button(laneTabs, "Workers & Runs");
  if (phone) {
    await workers.waitFor();
    assert.equal(await button(page.locator(".topbar"), "Lane detail").count(), 0);
    await heading(page.locator(".topbar"), "Release Engineering").waitFor();
    await page.locator(".topbar #back-btn").waitFor();
    await page.locator("#snapshot-age").waitFor({ state: "hidden" });
    assert.doesNotMatch(await page.locator(".lane-detail-head").innerText(), /updated|as of|synced/i);
    assert.equal(await button(view(page, "lane-detail"), "Inspect session").count(), 0);
    assert.match(await workers.innerText(), /PRs & Merges\s*▾/);
    const style = await workers.evaluate((node) => {
      const css = getComputedStyle(node);
      return { border: `${css.borderTopWidth} ${css.borderTopStyle}`, background: css.backgroundColor,
        height: node.getBoundingClientRect().height, clipped: node.scrollWidth > node.clientWidth };
    });
    assert.equal(style.border, "1px solid");
    assert.notEqual(style.background, "rgba(0, 0, 0, 0)");
    assert(style.height >= 44 && !style.clipped, "Lane detail picker should fit its label and have a 44 px touch target");
  }
  await pick(page, "Lane detail", "Workers & Runs");
  await heading(page, "Active Runs").waitFor();
  await page.getByText("Mobile QA Worker", { exact: true }).first().waitFor();
  await pressBack(page, "app", "Lanes");
  await at(page, "#lanes");
  await (phone ? button(page, "Lane filter").filter({ hasText: "All lanes" })
    : page.getByRole("button", { name: "All lanes", exact: true, pressed: true })).waitFor();
  await page.getByText("Maintenance", { exact: true }).waitFor();
  await lane.click();
  await view(page, "lane-detail").waitFor();
  await heading(page, "Active Runs").waitFor();
  if (phone) assert.match(await workers.innerText(), /Workers & Runs/);
  else assert.equal(await workers.getAttribute("aria-pressed"), "true");
}

async function assertFeedLayout(page, selector, elements = "article, p, strong, .pill, button, .task-row, .analytics-detail-row, .notice") {
  const findings = await page.locator(selector).evaluate((feed, elements) => {
    const root = document.documentElement;
    const clipped = [...feed.querySelectorAll(elements)].filter((node) => {
      const bounds = node.getBoundingClientRect();
      return node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight
        || bounds.left < 0 || bounds.right > root.clientWidth;
    });
    return { overflow: root.scrollWidth > root.clientWidth, clipped: clipped.map((node) => node.textContent) };
  }, elements);
  assert.deepEqual(findings, { overflow: false, clipped: [] });
}

async function wave3Feeds(page, { phone }) {
  const lanes = tile(page, "Active lanes");
  const lane = page.locator('.fleet-card[href="#lane/release-engineering"]');
  const laneHash = "#lane/release-engineering";
  const announcements = await fixtureJson(page, "/v1/announcements?limit=20");
  fixture(Array.isArray(announcements) && announcements.length > 0, "Preview needs an agent announcement");

  async function assertAnnouncementsHidden() {
    const ownerView = page.locator("#view");
    assert.equal(await ownerView.locator(".announcement-strip, [data-drill-target=announcements], a[href^=\"#announcements\"]").count(), 0);
    assert.equal(await ownerView.getByText("Pulled by lanes on wake", { exact: true }).count(), 0);
    for (const { body } of announcements) {
      if (body) {
        assert.equal(await ownerView.getByText(body, { exact: true }).count(), 0,
          `Announcement body should not appear on Home or Lanes: ${body}`);
      }
    }
  }

  async function openLanes() {
    await lanes.waitFor();
    await assertAnnouncementsHidden();
    if (phone) await openHomeAlerts(page);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await lanes.click({ trial: true });
    const originY = await page.evaluate(() => window.scrollY);
    assert(!phone || originY > 2, `Home should be scrolled at the lanes tile (scrollY ${originY})`);
    await lanes.click();
    await at(page, "#lanes");
    await assertAnnouncementsHidden();
    if (!await lane.isVisible()) await pick(page, "Lane filter", "All lanes", page.locator(".fleet-filter"));
    return originY;
  }

  async function openLane() {
    await lane.click();
    await at(page, laneHash, "lane-detail");
  }

  async function returnHome(kind, originY) {
    await pressBack(page, kind, "Lanes");
    await at(page, "#lanes");
    if (kind === "browser") await pressBack(page, "browser");
    else await pressBack(page, "app", "Home");
    await at(page, "#home");
    await lanes.waitFor();
    if (kind === "browser") await page.waitForFunction((y) => Math.abs(window.scrollY - y) <= 2, originY);
  }

  const appOriginY = await openLanes();
  await openLane();
  const checkpoints = page.locator(".lane-feed").filter({ has: page.getByText("Checkpoints", { exact: true }) });
  const filters = checkpoints.getByRole("group", { name: "Checkpoint filter" });
  const shipped = checkpoints.getByText("Complete mobile QA", { exact: true });
  const status = checkpoints.getByText("Verify narrow screens", { exact: true });
  await shipped.waitFor();
  await status.waitFor();
  await assertFeedLayout(page, ".lane-feed");
  await pick(page, "Checkpoint filter", "Shipped", filters);
  await status.waitFor({ state: "hidden" });
  assert(await shipped.isVisible());
  await pick(page, "Checkpoint filter", "Status", filters);
  await shipped.waitFor({ state: "hidden" });
  assert(await status.isVisible());
  await pick(page, "Checkpoint filter", "Blocked", filters);
  await checkpoints.getByText("No checkpoints match this filter.", { exact: true }).waitFor();
  await pick(page, "Checkpoint filter", "All", filters);
  await shipped.waitFor();
  await status.waitFor();
  await assertFeedLayout(page, ".lane-feed");

  await pick(page, "Checkpoint filter", "Shipped", filters);
  const evidence = checkpoints.locator("article")
    .filter({ has: page.getByText("Complete mobile QA", { exact: true }) })
    .getByRole("link");
  const url = await evidence.getAttribute("href");
  assert.match(url ?? "", /^https:\/\/example\.test\//);
  assert.equal(await evidence.getAttribute("target"), "_blank");
  assert.equal(await evidence.getAttribute("rel"), "noopener noreferrer");
  const context = page.context();
  await context.route(url, (route) => route.fulfill({ contentType: "text/html", body: "<h1>Checkpoint evidence</h1>" }));
  let popup;
  try {
    [popup] = await Promise.all([context.waitForEvent("page"), evidence.click()]);
    await popup.waitForURL(url);
    await heading(popup, "Checkpoint evidence").waitFor();
  } finally {
    if (popup && !popup.isClosed()) await popup.close();
  }

  await at(page, laneHash, "lane-detail");
  await (phone ? button(page, "Checkpoint filter").filter({ hasText: "Shipped" })
    : filters.getByRole("button", { name: "Shipped", exact: true, pressed: true })).waitFor();
  await shipped.waitFor();
  await status.waitFor({ state: "hidden" });

  await returnHome("app", appOriginY);
  const browserOriginY = await openLanes();
  await openLane();
  await returnHome("browser", browserOriginY);
  await page.evaluate(() => window.scrollTo(0, 0));
}

async function uptimeAndBack(page) {
  const tileLink = tile(page, "Ostrom uptime");
  const { availability } = await fixtureJson(page, "/v1/dashboard");
  const expectedUptimePct = availability?.window24h?.uptimePct;
  fixture(Number.isFinite(expectedUptimePct), "Preview needs a populated 24-hour uptime measurement");
  const homeUptime = await tileLink.locator("strong").innerText();
  assert.match(homeUptime, /^\d+(?:\.\d+)?%$/);
  assert(Math.abs(Number.parseFloat(homeUptime) - expectedUptimePct) <= 0.05, "Home should show the fixture's 24-hour uptime");
  await tileLink.click();
  await at(page, "#system");
  const availabilityCard = heading(page, "Ostrom Availability").locator("..");
  const systemUptime = await availabilityCard.getByText(/over 24h/).innerText();
  assert.equal(systemUptime.split(" over 24h")[0], homeUptime, "System should show Home's uptime");
  await heading(page.getByRole("tabpanel", { name: "Hosts", exact: true }), "Hosts").waitFor();
  await pressBack(page, "browser");
  await at(page, "#home");
  await tileLink.waitFor();
}

async function sourceFreshness(page, { now, phone }) {
  const { sourceFreshness } = await fixtureJson(page, "/v1/dashboard");
  const seeded = sourceFreshness?.find(({ key, lastSuccessAt }) =>
    key === "github:prs" && now.getTime() - Date.parse(lastSuccessAt) > 2 * 3_600_000);
  fixture(seeded, "Preview needs a delayed PR feed");
  const target = `source:${seeded.key}`;
  const hash = `#system?tab=hosts&target=${encodeURIComponent(target)}`;
  const card = page.locator('.pulse-tiles [data-freshness-source="github:prs"]');
  const dot = card.locator(".stale-dot-btn");
  const details = card.getByRole("link", { name: "Source freshness ›" });
  const chip = page.locator("#snapshot-age");
  const settled = () => page.locator("#sync-line").waitFor({ state: "hidden" });
  const silent = async () => {
    await chip.waitFor({ state: "hidden" });
    assert.equal(await chip.textContent(), "");
    assert.equal(await chip.getAttribute("data-state"), "fresh");
  };
  await dot.waitFor();
  await settled();
  await silent();
  assert.equal(await page.locator(`.pulse-stats a[data-freshness-link][href="${hash}"]`).count(), 1,
    "The same freshness destination should also appear in the Home stats");
  assert.equal(await card.getAttribute("data-freshness-state"), "stale");
  assert.match(await dot.getAttribute("aria-label"), /GitHub PRs data is .* old/);
  const bounds = await dot.boundingBox();
  assert(bounds.width >= 24 && bounds.height >= 24);
  const stale = view(page, "system").locator(`[data-drill-target=${JSON.stringify(target)}]`);
  const highlighted = stale.and(page.locator('[data-drill-highlight="true"]'));
  const tap = (locator) => phone ? locator.tap() : locator.click();
  const outline = (locator) => locator.evaluate((element) => {
    const { outlineStyle, outlineWidth } = getComputedStyle(element);
    return outlineStyle !== "none" && outlineWidth !== "0px";
  });
  const modality = () => page.locator("html").getAttribute("data-input-modality");
  await tap(dot);
  assert.equal(await dot.getAttribute("aria-expanded"), "true");
  await tap(details);
  await at(page, hash, "system");
  await highlighted.waitFor();
  assert.equal(await modality(), "pointer");
  assert.equal(await outline(stale), false, "The drilled row should have no pointer outline");
  const time = stale.locator("time[datetime]");
  assert.equal(Date.parse(await time.getAttribute("datetime")), Date.parse(seeded.lastSuccessAt));
  assert.match(await time.innerText(), /\bago\b/);
  await pressBack(page, "browser", "Home");
  await at(page, "#home");

  await page.keyboard.press("Tab");
  await dot.focus();
  assert.equal(await modality(), "keyboard");
  assert.equal(await outline(dot), true, "The stale button should show a keyboard focus outline");
  await details.press("Enter");
  await at(page, hash, "system");
  await highlighted.waitFor();

  if (phone) {
    const trigger = button(page, "Source freshness");
    const sheet = page.getByRole("dialog", { name: "Source freshness" });
    const close = sheet.locator("#freshness-close");
    await tap(trigger);
    await sheet.waitFor();
    assert.equal(await modality(), "pointer");
    assert.equal(await outline(close), false, "The close button should have no pointer outline");
    await tap(close);
    await sheet.waitFor({ state: "hidden" });
    assert.equal(await outline(trigger), false, "The sheet trigger should have no pointer outline");
    await page.keyboard.press("Tab");
    await trigger.focus();
    await page.keyboard.press("Enter");
    await sheet.waitFor();
    assert.equal(await outline(close), true, "The close button should show a keyboard focus outline");
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "hidden" });
  }

  await pressBack(page, "browser", "Home");
  await at(page, "#home");
  await dot.and(page.locator(":focus")).waitFor();

  let majorityStale = false;
  await page.route((url) => url.pathname === "/v1/dashboard" || url.pathname === "/v1/factory", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const status = majorityStale ? "stale" : "fresh";
    const observedAt = new Date(now.getTime() - (majorityStale ? 30 * 86_400_000 : 0)).toISOString();
    json.sourceFreshness = json.sourceFreshness.map((source) => ({
      ...source, lastSuccessAt: observedAt, status, stale: majorityStale, error: null,
    }));
    if (json.spend) Object.assign(json.spend, { observedAt, todayObservedAt: observedAt });
    await route.fulfill({ response, json });
  });
  async function reloadHome() {
    await page.reload();
    await at(page, "#home");
    await page.locator(".pulse-spend-row").waitFor();
    await settled();
  }
  await reloadHome();
  await silent();
  assert.equal(await page.locator('#view .stale-dot-btn:visible').count(), 0);

  majorityStale = true;
  await reloadHome();
  await chip.waitFor();
  assert.equal(await chip.getAttribute("data-state"), "stale");
  assert.match(await chip.innerText(), /^\d+ data sources are delayed$/);
}

async function phoneChrome(page) {
  const nav = page.locator("#mobile-nav");
  const more = moreButton(page);
  const label = more.locator(".mobile-tab-label[data-ui-label]");
  await label.waitFor({ state: "visible" });
  assert.equal(await label.textContent(), "More");
  await page.evaluate(async () => { await document.fonts.ready; });
  for (const colorScheme of ["dark", "light"]) {
    await page.emulateMedia({ colorScheme });
    const [tab, text] = await Promise.all([more.boundingBox(), label.boundingBox()]);
    assert(tab && text?.width > 0 && text.height > 0
      && text.x >= tab.x && text.y >= tab.y
      && text.x + text.width <= tab.x + tab.width && text.y + text.height <= tab.y + tab.height,
      `More should fit inside its tab in ${colorScheme} mode`);
    assert(await label.evaluate((node) => node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      && node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight),
      `More should be visible without clipping in ${colorScheme} mode`);
  }
  await openHomeAlerts(page);
  const title = page.locator(".topbar");
  await title.waitFor();
  const before = await Promise.all([title.boundingBox(), nav.boundingBox()]);
  const scrolled = await page.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    return window.scrollY;
  });
  fixture(scrolled > 20, "Expanded Home alerts must allow more than 20 px of scrolling to exercise sticky chrome");
  const after = await Promise.all([title.boundingBox(), nav.boundingBox()]);
  for (const [index, { y, height }] of after.entries()) {
    assert(Math.abs(before[index].y - y) <= 2 && y >= -2 && y + height <= page.viewportSize().height + 2,
      "Phone header and tabs should stay inside the viewport as the page scrolls");
  }
  await more.click();
  const menu = page.locator("#more-popover");
  await moreDecisions(page).waitFor();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  const lastTile = view(page, "home").locator(".pulse-stat-tile").last();
  await lastTile.click({ trial: true });
}

async function v32Surfaces(page, { phone }) {
  async function layout(selector) {
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await assertFeedLayout(page, selector);
    }
  }
  async function analyticsTab(name) {
    if (phone) {
      await page.locator("#analytics-topbar-view .analytics-picker-btn").click();
      await page.locator("#analytics-mobile-tabs").getByRole("menuitem", { name, exact: true }).click();
    } else {
      await page.getByRole("tab", { name, exact: true }).click();
    }
  }
  await link(page, "Lanes").click();
  await at(page, "#lanes");
  const board = page.locator(".task-board");
  await heading(board, "Tasks").waitFor();
  const accuracy = board.locator(".kpi-cell").filter({ has: page.getByText("Estimate accuracy", { exact: true }) });
  await accuracy.getByText("0.93×", { exact: true }).waitFor();
  await accuracy.getByText("Actual vs estimate across 1 completed task", { exact: true }).waitFor();
  for (const name of ["Planned work", "Past ETA"]) {
    await board.locator(".kpi-cell").filter({ has: page.getByText(name, { exact: true }) }).waitFor();
  }
  for (const pricing of [/^\$[\d.]+ exact$/, /^\$[\d.]+ · partly priced$/, /^not priced$/]) {
    await board.getByText(pricing).waitFor();
  }
  const filters = board.getByRole("group", { name: "Task filter" });
  const filterButtons = phone ? [button(page, "Task filter")] : await filters.getByRole("button").all();
  for (const target of filterButtons) {
    const bounds = await target.boundingBox();
    assert(bounds?.height >= 44 && bounds?.width >= 44, "Task filter controls should meet the minimum touch size");
  }
  await layout(".task-board");
  await pick(page, "Task filter", "Past ETA", filters);
  assert.equal(await board.locator(".task-row").count(), 1);
  await board.getByText(/partly priced$/).waitFor();

  await page.locator('.fleet-card[href="#lane/release-engineering"]').click();
  await at(page, "#lane/release-engineering", "lane-detail");
  await pressBack(page, "app", "Lanes");
  await at(page, "#lanes");
  await (phone ? button(page, "Task filter").filter({ hasText: "Past ETA" })
    : filters.getByRole("button", { name: "Past ETA", exact: true, pressed: true })).waitFor();
  assert.equal(await board.locator(".task-row").count(), 1);
  await board.getByText(/partly priced$/).waitFor();

  await link(page, "Analytics").click();
  await at(page, "#analytics");
  await analyticsTab("Quality");
  const feedback = heading(page, "Feedback Loops").locator("..");
  for (const label of ["Worker session duration", "Owner decision wait", "Task turnaround", "Dispatch → merge"]) {
    await feedback.getByText(label, { exact: true }).waitFor();
  }
  const pipeline = heading(page, "Pipeline & Audit Freshness").locator("..");
  await pipeline.getByText("0 restarts / 1h", { exact: true }).waitFor();
  await pipeline.getByText(/^4\/4 active healthy · /).waitFor();
  await pipeline.getByText(/^Stale · 9d ago$/).waitFor();
  await feedback.getByText(/Median 5m 20s · p90 14m/).waitFor();
  await layout("#analytics-quality");

  await analyticsTab("Cost");
  await assertCostCopy(page);
  await layout("#analytics-cost");

  if (phone) {
    await moreButton(page).click();
    await page.locator("#more-popover").getByRole("menuitem", { name: /^System & Health\b/ }).click();
  } else {
    await link(page, "System & Health").click();
  }
  await at(page, "#system");
  await systemSection(page, "Data Health", phone);
  const spend = heading(page.locator("#system-data-health"), "Live Semon Spend & Pricing Coverage").locator("..");
  await spend.getByText("3.6% unpriced (360 of 10,360 steps unpriced; below 5% alert cap)", { exact: true }).waitFor();
  await systemSection(page, "Hosts", phone);
  const fallback = page.locator(".system-host").filter({ has: page.getByText("Metrics not connected yet.", { exact: true }) });
  await fallback.getByText(/^Connected in T3, but Prometheus host telemetry/).waitFor();
  const metered = page.locator(".system-host").filter({ has: page.getByText("host-alpha", { exact: true }) });
  await metered.getByText("connected", { exact: true }).waitFor();
  await metered.getByText("57%", { exact: true }).waitFor();
  await metered.getByText("62%", { exact: true }).waitFor();
  await layout(".system-hosts");
}

async function assertDrillHeader(page, parent, title) {
  const back = page.locator("#back-btn");
  assert.equal(await back.getAttribute("aria-label"), `Back to ${parent}`);
  assert.equal(await back.innerText(), `‹ ${parent}`);
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    const layout = await page.locator("#page-title").evaluate((node) => {
      const back = document.querySelector("#back-btn").getBoundingClientRect();
      const bar = node.closest(".topbar").getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      return {
        text: node.innerText.trim().replace(/\s+/g, " "),
        clipped: !rect.width || node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1,
        fits: back.width >= 44 && back.height >= 44 && rect.top >= back.bottom - 1 && rect.right <= bar.right,
      };
    });
    if (title) assert.equal(layout.text, title);
    assert(layout.text && layout.text !== parent && !/…|\.\.\./.test(layout.text), `Full title expected at ${page.url()}`);
    assert(!layout.clipped && layout.fits,
      `Title should fit below Back at ${page.viewportSize().width}px (${colorScheme}): ${page.url()}`);
  }
}

async function textGeometry(locator) {
  return locator.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node);
    const text = node.innerText.trim();
    return {
      text,
      clipped: [...range.getClientRects()].some((line) =>
        line.left < rect.left - 1 || line.right > rect.right + 1 ||
        line.top < rect.top - 1 || line.bottom > rect.bottom + 1),
    };
  });
}

async function navigationRule(page, { phone }) {
  const roots = [
    ["#home", "Home"], ["#lanes", "Lanes"], ["#analytics", "Analytics", "Delivery"],
    ["#system", "System & Health"], ["#decisions", "Decisions"], ["#orchestration", "Orchestration"],
    ["#control", "Control"], ["#control/pairing", "Control"], ["#control/audit", "Control"],
    ["#settings", "Settings"],
  ];
  const drills = [
    ["#decisions/decision/decision-1", "decisions", "#decisions", "Decisions"],
    ["#decisions/reminder/reminder-1", "decisions", "#decisions", "Decisions"],
    ["#lane/release-engineering", "lane-detail", "#lanes", "Lanes"],
    ["#lane/release-engineering/workers", "lane-detail", "#lanes", "Lanes"],
    ["#lane/release-engineering/session/fixture-session", "lane-detail", "#lanes", "Lanes"],
    ["#lanes/topology/release-engineering", "lanes", "#lanes", "Lanes"],
    ["#analytics/cost", "analytics", "#analytics", "Analytics"],
    ["#analytics/quality", "analytics", "#analytics", "Analytics"],
    ["#analytics/adoption", "analytics", "#analytics", "Analytics"],
    ["#analytics/health", "analytics", "#analytics", "Analytics"],
    ["#factory", "factory", "#analytics", "Analytics"],
    ["#adoption", "adoption", "#analytics", "Analytics"],
    ["#adoption/product", "adoption", "#analytics", "Analytics"],
    ["#adoption/post", "adoption", "#analytics", "Analytics"],
    ["#adoption/publication", "adoption", "#analytics", "Analytics"],
    ["#adoption/page", "adoption", "#analytics", "Analytics"],
    ["#adoption/product/release-kit", "adoption-detail", "#adoption/product", "Open-Source"],
    ["#settings/appearance", "settings", "#settings", "Settings"],
    ["#settings/health", "settings", "#settings", "Settings"],
    ["#settings/session", "settings", "#settings", "Settings"],
  ];
  const back = page.locator("#back-btn");
  const breadcrumbs = page.locator("#breadcrumbs");
  const current = breadcrumbs.locator('[aria-current="page"]');
  async function enter(hash, key) {
    await page.evaluate((href) => {
      const anchor = document.createElement("a");
      anchor.href = href;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
    }, hash);
    await at(page, hash, key);
  }
  async function layout() {
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      const overflow = await page.evaluate(() => {
        const root = document.documentElement;
        if (root.scrollWidth > root.clientWidth + 1) return "document";
        const topbar = document.querySelector(".topbar");
        const heading = topbar.querySelector(".topbar-heading").getBoundingClientRect();
        const age = topbar.querySelector("#snapshot-age").getBoundingClientRect();
        const header = topbar.getBoundingClientRect();
        if (age.height && (age.top < header.top - 1 || age.bottom > header.bottom + 1
          || age.top >= heading.bottom - 1 || age.bottom <= heading.top + 1 || age.left < heading.right - 1)) return "freshness line";
        // Modal scroll lock preserves the page offset on the fixed body.
        const bodyStyle = getComputedStyle(document.body);
        const scrollLockedBelowTop = Boolean(document.querySelector("dialog[open]"))
          && bodyStyle.position === "fixed" && Number.parseFloat(bodyStyle.top) < 0;
        if (window.scrollY === 0 && !scrollLockedBelowTop
          && document.querySelector("#view").getBoundingClientRect().top < header.bottom - 1) return "view under header";
        const controls = document.querySelectorAll(".topbar, .topbar button, .topbar a, #breadcrumbs, .inline-header button, .filter-panel input, .filter-panel select, .inspector-head button");
        for (const item of controls) {
          const rect = item.getBoundingClientRect();
          if (!rect.width || !rect.height) continue;
          if (rect.left < -1 || rect.right > root.clientWidth + 1) return item.getAttribute("aria-label") ?? item.textContent;
        }
      });
      assert.equal(overflow, undefined, `Horizontal overflow (${overflow}) at ${new URL(page.url()).hash} (${colorScheme})`);
    }
  }
  for (const [hash, title, phoneTitle = title] of [...roots.slice(1), roots[0]]) {
    await enter(hash, hash.slice(1).split("/")[0]);
    await back.waitFor({ state: "hidden" });
    await breadcrumbs.waitFor({ state: phone ? "hidden" : "visible" });
    if (!phone) assert.equal(await current.innerText(), title);
    else if (page.viewportSize().width === 390) {
      const leading = await page.evaluate(() => {
        const label = document.querySelector(".topbar :is(.analytics-page-picker, .system-picker) .analytics-picker-btn span")
          ?? document.querySelector("#page-title");
        const range = document.createRange();
        range.selectNodeContents(label);
        return { x: range.getBoundingClientRect().left, text: label.textContent };
      });
      assert(Math.abs(leading.x - 32) <= 1, `${hash} title should start within 1 px of x=32 (got ${leading.x})`);
      assert(leading.text.startsWith(phoneTitle));
      if (hash === "#control/pairing") {
        const card = page.locator(".control-card").filter({ has: heading(page, "Pair new machine") });
        const pair = button(card, /^(Pair machine|Start pairing)$/);
        await pair.scrollIntoViewIfNeeded();
        const [action, tabbar] = await Promise.all([pair.boundingBox(), page.locator("#mobile-nav").boundingBox()]);
        assert(action && tabbar && action.y + action.height <= tabbar.y, "Pairing action should clear the bottom tab bar");
      }
    }
    await layout();
  }
  const gaps = [];
  const firstCard = ".pulse-hero, .pulse-stats, .inbox-head, .inbox-list, .fleet-section.card, .lane-detail-head, .card, .band";
  for (const [hash, key] of [["#home", "home"], ["#lanes", "lanes"], ["#analytics", "analytics"],
    ["#decisions", "decisions"], ["#lane/release-engineering", "lane-detail"], ["#system", "system"]]) {
    await enter(hash, key);
    if (hash === "#lanes") await page.locator("#view .fleet-section.card").first().waitFor();
    else await page.locator(`#view :is(${firstCard}):visible`).first().waitFor();
    gaps.push([hash, await page.evaluate((selector) => {
      const main = document.querySelector("#view");
      const node = Array.from(main.querySelectorAll(`:is(${selector})`))
        .find((card) => card.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
      return node.getBoundingClientRect().top - main.getBoundingClientRect().top;
    }, firstCard)]);
  }
  const spacingIssues = spacingFindings(gaps.map(([page, top]) => ({ page, top })));
  assert.equal(spacingIssues.length, 0, spacingIssues.join("\n"));
  const url = new URL(page.url());
  for (const [hash, key, parent, title] of drills) {
    for (const direct of phone ? [true, false] : [true]) {
      if (direct) {
        const directUrl = new URL(hash, url);
        await page.goto("about:blank");
        await page.goto(directUrl.href);
        await at(page, hash, key);
      } else {
        await enter("#home");
        await enter(hash, key);
      }
      await back.waitFor({ state: phone ? "visible" : "hidden" });
      if (phone) await assertDrillHeader(page, title);
      else {
        const ancestor = breadcrumbs.locator(`a[href="${parent}"]`);
        await ancestor.waitFor();
        assert.equal(await ancestor.innerText(), title);
        assert.equal(await current.innerText(), await page.locator("#page-title").innerText());
        assert.notEqual(await current.innerText(), title);
      }
      await layout();
      await pressBack(page, "app", title);
      await at(page, parent, parent.startsWith("#adoption/") ? "adoption" : undefined);
    }
  }
  await enter("#lane/release-engineering/workers", "lane-detail");
  const history = page.locator("section.band-group").filter({ has: page.getByRole("heading", { name: "Session History", exact: true }) });
  await history.locator("button.fleet-action").click();
  const laneSheet = page.locator("#fleet-lane-sheet[open]");
  await laneSheet.waitFor();
  if (phone) await pick(page, "Lane sessions", /^Live \(/);
  else await laneSheet.getByRole("tab", { name: /^Live/ }).click();
  await laneSheet.locator(".fleet-worker").first().click();
  const inspector = page.locator("#session-inspector[open]");
  await inspector.waitFor();
  const inspectorBack = inspector.locator("#inspector-back");
  const inspectorTrail = inspector.locator("#inspector-breadcrumbs");
  await inspectorBack.waitFor({ state: phone ? "visible" : "hidden" });
  await inspectorTrail.waitFor({ state: phone ? "hidden" : "visible" });
  await layout();
  if (phone) await inspectorBack.click();
  else await button(inspectorTrail, "Lane sessions").click();
  await inspector.waitFor({ state: "hidden" });
  await laneSheet.waitFor();
  await button(laneSheet, "Close lane sessions").click();
}

async function mobileControls(page, { phone }) {
  if (!phone || ![360, 390, 430].includes(page.viewportSize().width)) return;
  async function enter(hash, key = hash.slice(1).split("/")[0]) {
    await page.evaluate((href) => { location.hash = href; }, hash);
    await at(page, hash, key);
  }
  async function layout() {
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      const overflow = await page.evaluate(() => {
        const root = document.documentElement;
        if (root.scrollWidth > root.clientWidth + 1) return "document";
        const controls = document.querySelectorAll(".topbar, .topbar button, .inline-header button, .filter-panel input, .filter-panel select, .inspector-head button");
        for (const item of controls) {
          const rect = item.getBoundingClientRect();
          if (!rect.width || !rect.height) continue;
          if (rect.left < -1 || rect.right > root.clientWidth + 1) return item.getAttribute("aria-label") ?? item.textContent;
        }
      });
      assert.equal(overflow, undefined, `Horizontal overflow at ${new URL(page.url()).hash} (${colorScheme})`);
    }
  }

  await enter("#home");
  const alertCount = await page.locator("#pulse-problems-list > .pulse-row").count();
  fixture(alertCount > 1, "Home fixture should include multiple alerts");
  const summary = await textGeometry(page.locator(".pulse-problems-summary"));
  assert(summary.text.startsWith(`${alertCount} alerts · `), "Home disclosure should count all alerts");
  assert(!summary.clipped, `Home alert summary should fit at ${page.viewportSize().width}px`);

  await enter("#lanes");
  await pick(page, "Lane filter", "All lanes");
  const idle = button(page, /^Idle \(/);
  if (await idle.getAttribute("aria-expanded") === "false") await idle.click();
  await page.getByText("Maintenance", { exact: true }).waitFor();
  await pick(page, "Task filter", "Past ETA");
  assert.equal(await page.locator(".task-row").count(), 1);
  await layout();

  await enter("#lane/release-engineering", "lane-detail");
  await pick(page, "Lane detail", "Workers & Runs");
  await heading(page, "Active Runs").waitFor();
  await assertDrillHeader(page, "Lanes", "Release Engineering");
  assert.equal(await page.locator(".topbar .snapshot-actions").isVisible(), false);
  assert.equal(await page.locator("#snapshot-age").isVisible(), false);
  assert.equal(await button(view(page, "lane-detail"), "Inspect session").count(), 0);
  await pick(page, "Checkpoint filter", "Shipped");
  const checkpoints = page.locator(".lane-feed").filter({ has: page.getByText("Checkpoints", { exact: true }) });
  await checkpoints.getByText("Complete mobile QA", { exact: true }).waitFor();
  await checkpoints.getByText("Verify narrow screens", { exact: true }).waitFor({ state: "hidden" });
  await pick(page, "Checkpoint filter", "Blocked");
  await checkpoints.getByText("No checkpoints match this filter.", { exact: true }).waitFor();
  await layout();

  await enter("#lane/release-engineering/workers", "lane-detail");
  const history = page.locator("section.band-group").filter({ has: heading(page, "Session History") });
  await history.locator("button.fleet-action").click();
  const sheet = page.locator("#fleet-lane-sheet[open]");
  await sheet.waitFor();
  await pick(page, "Lane sessions", /^History \(/);
  await sheet.locator("#fleet-sheet-panel").getByText("Includes worker sub-sessions").waitFor();
  const statusOption = sheet.locator("#fleet-session-menu").getByRole("menuitem", { name: /^Stale \(/, includeHidden: true });
  if (await statusOption.count()) await pick(page, "Lane sessions", /^Stale \(/);
  await layout();
  await button(sheet, "Close lane sessions").click();

  await enter("#decisions");
  await button(decisionTabs(page), "Recent").click();
  await decisionTabs(page).getByRole("button", { name: "Recent", exact: true, pressed: true }).waitFor();
  await button(decisionTabs(page), "Pending").click();
  await layout();

  await enter("#orchestration");
  await button(view(page, "orchestration"), "Start work").waitFor();
  const filters = page.locator("#orchestration-filters");
  await filters.waitFor({ state: "hidden" });
  await button(page, "Filter sessions").click();
  await filters.waitFor();
  await button(filters, "Orca").click();
  await page.getByText("No Orca sessions connected", { exact: true }).waitFor();
  await button(filters, "T3 Code").click();
  const search = filters.getByRole("searchbox");
  await search.fill("no matching fixture session");
  await page.getByText("No sessions match your search.", { exact: true }).waitFor();
  await layout();
  await search.press("Escape");
  await filters.waitFor({ state: "hidden" });

  await enter("#control");
  await button(page, "Filter live sessions").click();
  await page.locator("#control-live-filters").getByRole("combobox", { name: "Host" }).waitFor();
  await button(page.locator("#control-live-filters"), "Orca").click();
  await layout();
  await pick(page, "Control views", "Audit Trail");
  await at(page, "#control/audit", "control");

  await enter("#system");
  await page.locator("#analytics-topbar-view button").first().click();
  await page.locator("#system-mobile-sections").getByRole("menuitem", { name: /^Digest/ }).click();
  await pick(page, "Digest window", "weekly");
  await page.getByText(/^Weekly digest ·/).waitFor();
  await button(page, "Copy Markdown").waitFor();
  await layout();

  await enter("#lanes/topology/release-engineering", "lanes");
  const lane = page.locator(".fleet-topology").getByRole("combobox", { name: "Lane", exact: true });
  await lane.waitFor();
  assert.equal(await page.locator(".topbar select").count(), 0);
  await assertDrillHeader(page, "Lanes", "Lane Topology");
  assert((await lane.boundingBox())?.height >= 44, "Lane picker should be at least 44 px tall");
  assert.equal(await lane.evaluate((node) => getComputedStyle(node).fontSize), "16px");
  await lane.selectOption("documentation");
  await at(page, "#lanes/topology?lane=documentation", "lanes");
  await layout();

  await enter("#factory");
  await pick(page, "Factory time range", "14d");
  const activity = page.locator(".factory-activity-head");
  await button(activity, /^Series \(/).click();
  await page.getByRole("group", { name: "Chart series" }).waitFor();
  await button(activity, "Normalized").click();
  await layout();

  await enter("#adoption/product", "adoption");
  await pick(page, "Adoption data", "Blog Views");
  await at(page, "#adoption/page", "adoption");
  await layout();

  if (page.viewportSize().width === 390) {
    await enter("#decisions/decision/decision-1", "decisions");
    const detail = page.locator(".inbox-pane");
    await button(detail, "Reply…").click();
    await detail.getByRole("textbox", { name: "Reply to decision" }).fill("Preview reply");
    await layout();
    await assertFeedLayout(page, ".inbox-pane", "h2, .acts, .decision-reply, button, textarea");
    await button(detail, "Cancel").click();
    await enter("#settings/session", "settings");
    await button(page, "Command palette").click();
    await page.getByRole("dialog", { name: "Command palette", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await button(page, "Refresh now").click();
    await view(page, "settings").waitFor();
    await layout();
    await assertFeedLayout(page, ".settings-pane", ".card, .mrow, button, a");
  }
}

async function controlStopCancel(page, _settings, state) {
  const stop = await button(page.locator(".control-session"), "Stop").elementHandle();
  assert(stop, "The fixture-backed Stop button should exist");
  assert((await stop.boundingBox())?.width > 0, "The fixture-backed Stop action should be visible");
  await stop.click();

  const confirmation = page.locator(".control-confirm");
  await confirmation.waitFor();
  const reason = confirmation.getByRole("textbox", { name: "Reason required", exact: true });
  await reason.waitFor();
  const action = button(confirmation, "Stop");
  const cancel = button(confirmation, "Cancel");
  assert(await action.isVisible() && await cancel.isVisible(), "The confirmation prompt and both actions should be visible");
  assert.doesNotMatch(await confirmation.innerText(), /Confirm within 2 minutes/,
    "Second-step Stop should not show first-step timer copy");
  assert.equal(await reason.evaluate((element) => document.activeElement === element), true,
    "Opening Stop should focus the required reason field");
  state.stopConfirmation = await confirmation.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return { left: bounds.left, right: bounds.right, viewport: innerWidth, documentWidth: document.documentElement.scrollWidth };
  });
  assert(state.stopConfirmation.left >= -1 && state.stopConfirmation.right <= state.stopConfirmation.viewport + 1,
    "Stop confirmation should fit the viewport");
  assert(state.stopConfirmation.documentWidth <= state.stopConfirmation.viewport + 1,
    "Stop confirmation should not cause horizontal page overflow");

  await reason.press("Tab");
  assert.equal(await action.evaluate((element) => document.activeElement === element), true, "Tab should reach the confirmation action");
  await page.keyboard.press("Tab");
  assert.equal(await cancel.evaluate((element) => document.activeElement === element), true, "Tab should reach keyboard Cancel");
  await page.keyboard.press("Enter");
  await confirmation.waitFor({ state: "detached" });
  assert.equal(await stop.evaluate((element) => element.isConnected && document.activeElement === element), true,
    "Cancel should restore focus to the original connected Stop button");
  assert.equal(state.m4WriteCount, 0, "Cancel should submit no M4 action or confirmation request");
}

async function filterPersistence(page, { phone }) {
  const nav = page.locator(phone ? "#mobile-nav" : "#rail-nav");
  const home = nav.locator('a[href="#home"]');
  const lanes = nav.locator('a[href="#lanes"]');
  const openDecisions = async () => {
    if (phone) {
      await moreButton(page).click();
      await moreDecisions(page).click();
    } else await link(page.locator("#rail-secondary"), "Decisions").click();
  };
  const cases = [
    ["lanes", "Lane filter", "Blocked", "Active", "filter", "blocked", () => lanes.click()],
  ];
  for (const [surface, label, option, defaultOption, param, value, enter] of cases) {
    const storageKey = `ostrom-filter-v1:${surface}`;
    const trigger = button(page, label);
    const desktopReset = page.locator(`summary[aria-label="${label} reset"]`);
    const openFilters = () => phone ? trigger.click() : desktopReset.click();
    const saved = () => page.evaluate((key) => localStorage.getItem(key), storageKey);
    const selected = (name) => phone ? button(page, label).filter({ hasText: name })
      : page.getByRole("group", { name: label, exact: true }).getByRole("button", { name, exact: true, pressed: true });
    const expected = `#${surface}?${param}=${value}`;
    await enter();
    await at(page, `#${surface}`);
    await pick(page, label, option);
    await at(page, expected, surface);
    assert.equal(new URLSearchParams(await saved()).get(param), value);
    await page.reload();
    await at(page, expected, surface);
    await selected(option).waitFor();
    await home.click();
    await at(page, "#home");
    await enter();
    await at(page, expected, surface);
    await selected(option).waitFor();
    const clear = phone
      ? page.locator(`#${await trigger.getAttribute("aria-controls")}`).getByRole("menuitem", { name: "Clear", exact: true })
      : button(page, `Clear ${label}`);
    await openFilters();
    const bounds = await clear.boundingBox();
    assert(bounds?.width >= 44 && bounds?.height >= 44);
    await clear.click();
    await page.waitForURL((url) => url.hash === `#${surface}`);
    await selected(defaultOption).waitFor();
    assert.equal(await saved(), null);
    await clear.waitFor({ state: "hidden" });
  }

  await openDecisions();
  await at(page, "#decisions");
  await button(decisionTabs(page), "Recent").click();
  await at(page, "#decisions?status=recent", "decisions");
  await page.reload();
  await at(page, "#decisions?status=recent", "decisions");
  await decisionTabs(page).getByRole("button", { name: "Recent", exact: true, pressed: true }).waitFor();
  await home.click();
  await at(page, "#home");
  await openDecisions();
  await at(page, "#decisions?status=recent", "decisions");
  await button(decisionTabs(page), "Pending").click();
  await page.waitForURL((url) => url.hash === "#decisions");
  assert.equal(await page.evaluate(() => localStorage.getItem("ostrom-filter-v1:decisions")), null);

  if (!phone || page.viewportSize().width !== 390) return;
  const clearRange = page.locator("#analytics-mobile-ranges").getByRole("menuitem", { name: "Clear range", exact: true });
  const range = (value) => mobileAnalyticsRange(page, value);
  const analyticsTab = async (name) => {
    await page.locator("#analytics-topbar-view .analytics-picker-btn").click();
    await page.locator("#analytics-mobile-tabs").getByRole("menuitem", { name, exact: true }).click();
  };
  const analytics = nav.locator('a[href="#analytics"]');
  await analytics.click();
  await at(page, "#analytics");
  await range("7d").click();
  await page.locator("#analytics-mobile-ranges").getByRole("menuitem", { name: "30d", exact: true }).click();
  await at(page, "#analytics?range=30d", "analytics");
  await range("30d").waitFor();
  await page.reload();
  await at(page, "#analytics?range=30d", "analytics");
  await range("30d").waitFor();
  await analyticsTab("Cost");
  await at(page, "#analytics?range=30d&tab=cost", "analytics");
  await range("30d").waitFor();
  await page.locator("#analytics-cost").waitFor();
  await analyticsTab("Delivery");
  await at(page, "#analytics?range=30d", "analytics");
  await home.click();
  await at(page, "#home");
  await analytics.click();
  await at(page, "#analytics?range=30d", "analytics");
  await range("30d").waitFor();
  await home.click();
  await at(page, "#home");
  await tile(page, "Today's spend").click();
  await at(page, "#analytics/cost?range=today&target=spend", "analytics");
  await requireTodayRange(page, phone);
  await range("Today").click();
  await clearRange.click();
  await at(page, "#analytics/cost", "analytics");
  await page.locator("#analytics-cost").waitFor();
  await range("7d").waitFor();
  await analyticsTab("Quality");
  await at(page, "#analytics?tab=quality", "analytics");
  await page.locator("#analytics-quality").waitFor();
  await range("7d").click();
  await clearRange.waitFor({ state: "hidden" });
  await page.locator("#analytics-mobile-ranges").getByRole("menuitem", { name: "30d", exact: true }).click();
  await range("30d").click();
  await clearRange.click();
  await at(page, "#analytics?tab=quality", "analytics");
  await page.locator("#analytics-quality").waitFor();
  await range("7d").waitFor();

  await lanes.click();
  await at(page, "#lanes");
  const lane = "#lane/release-engineering";
  await page.locator(`.fleet-card[href="${lane}"]`).click();
  await at(page, lane, "lane-detail");
  const checkpoint = button(page, "Checkpoint filter");
  const checkpoints = page.locator(".lane-feed").filter({ has: heading(page, "Checkpoints") });
  const shipped = checkpoints.getByText("Complete mobile QA", { exact: true });
  const status = checkpoints.getByText("Verify narrow screens", { exact: true });
  await pick(page, "Checkpoint filter", "Shipped");
  const filteredLane = `${lane}?checkpoint=shipped`;
  await at(page, filteredLane, "lane-detail");
  await page.reload();
  await at(page, filteredLane, "lane-detail");
  await checkpoint.filter({ hasText: "Shipped" }).waitFor();
  await home.click();
  await at(page, "#home");
  await pressBack(page, "browser");
  await at(page, filteredLane, "lane-detail");
  await checkpoint.filter({ hasText: "Shipped" }).waitFor();
  await shipped.waitFor();
  await status.waitFor({ state: "hidden" });
  const laneTabs = button(page, "Lane detail");
  const tabClear = page.locator("#lane-detail-menu").getByRole("menuitem", { name: "Clear", exact: true });
  const checkpointClear = page.locator("#checkpoint-filter-menu").getByRole("menuitem", { name: "Clear", exact: true });
  await laneTabs.click();
  await tabClear.waitFor({ state: "hidden" });
  await page.locator("#lane-detail-menu").getByRole("menuitem", { name: "Workers & Runs", exact: true }).click();
  await at(page, `${filteredLane}&tab=workers`, "lane-detail");
  await laneTabs.click();
  await tabClear.waitFor();
  await checkpoint.click();
  await checkpointClear.click();
  await at(page, `${lane}?tab=workers`, "lane-detail");
  await laneTabs.filter({ hasText: "Workers & Runs" }).waitFor();
  await checkpoint.filter({ hasText: "All" }).click();
  await checkpointClear.waitFor({ state: "hidden" });
  await shipped.waitFor();
  await status.waitFor();
  await pick(page, "Lane detail", "Clear");
  await at(page, lane, "lane-detail");
  await laneTabs.filter({ hasText: "PRs & Merges" }).click();
  await tabClear.waitFor({ state: "hidden" });
}

async function homeDrillins(page, { phone }) {
  const nav = page.locator(phone ? "#mobile-nav" : "#rail-nav");
  const home = nav.locator('a[href="#home"]');
  async function lands(trigger, key, id, params, kind = "browser", alertRow) {
    const source = alertRow ?? trigger;
    await source.click({ trial: true });
    const y = await page.evaluate(() => window.scrollY);
    if (alertRow) await alertRow.click();
    const href = await trigger.getAttribute("href");
    assert(href?.startsWith("#"));
    const query = new URLSearchParams(href.split("?")[1]);
    for (const [name, value] of Object.entries(params)) assert.equal(query.get(name), value, href);
    await trigger.click();
    await at(page, href, key);
    const target = page.locator(`[data-drill-target="${id}"][data-drill-highlight="true"]:visible`).first();
    await target.waitFor();
    const position = await target.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const stickyTabs = document.querySelector(".analytics-switch-sticky")?.getBoundingClientRect();
      const top = document.querySelector(".topbar").getBoundingClientRect().bottom + (stickyTabs?.height ?? 0);
      const nav = document.querySelector("#mobile-nav").getBoundingClientRect();
      const bottom = nav.height ? nav.top : window.innerHeight;
      const outline = getComputedStyle(node).outlineStyle;
      return { y: rect.top, end: rect.bottom, top, bottom, outline };
    });
    assert(position.y >= position.top - 1 && position.y < position.bottom, JSON.stringify({ id, ...position }));
    assert(position.end <= position.bottom + 1 || position.end - position.y > position.bottom - position.top,
      `Target ${id} should fit above the bottom tabs when possible`);
    assert.equal(position.outline, "none");
    await pressBack(page, kind, "Home");
    await at(page, "#home");
    await page.waitForFunction((offset) => window.scrollY === offset, y);
  }

  const decision = link(page.locator(".pulse-decisions"), internalTitle);
  await openHomeAlerts(page);
  const decisionId = decodeURIComponent((await decision.getAttribute("href")).split("/").at(-1));
  await lands(decision, "decisions", `decision:${decisionId}`, {}, "app");
  await lands(page.locator(".pulse-lane-issues"), "lanes", "attention", { filter: "attention" });
  await lands(page.locator(".pulse-decisions-link"), "decisions", "decisions", { status: "all" }, "app");
  for (const [name, key, target, params] of [
    ["Goals done today", "analytics", "goals-done", { range: "today" }],
    ["PRs merged today", "analytics", "prs-merged", { range: "today" }],
    ["Today's spend", "analytics", "spend", { range: "today" }],
    ["Owner interactions", "analytics", "interactions", { range: "today" }],
    ["Failing open PRs", "analytics", "failing-prs", { filter: "failing" }],
    ["Ostrom uptime", "system", "uptime", {}],
  ]) await lands(tile(page, name), key, target, { ...params, target });

  const activeBlocked = tile(page, "Active lanes");
  const laneFilter = new URLSearchParams((await activeBlocked.getAttribute("href")).split("?")[1]).get("filter");
  assert(["active", "blocked"].includes(laneFilter));
  await lands(activeBlocked, "lanes", laneFilter, { filter: laneFilter }, "app");

  const problems = page.locator("#pulse-problems-list .pulse-row");
  const alertDialog = page.locator("#pulse-alert-sheet");
  async function alertDrill(row, label, key, targetPrefix) {
    await row.click();
    const action = link(alertDialog, label);
    const href = await action.getAttribute("href");
    const target = new URLSearchParams(href.split("?")[1]).get("target");
    assert(target?.startsWith(targetPrefix), href);
    await button(alertDialog, "Close alert").click();
    await action.waitFor({ state: "hidden" });
    await lands(action, key, target, { target }, "app", row);
  }
  await alertDrill(problems.filter({ hasText: /data (?:.+ behind|update failed)/ }).first(),
    "Source freshness ›", "system", "source:");
  await alertDrill(button(page.locator("#pulse-problems-list"), alertName), "View lane ›", "lane-detail", "alert:");
  const hostAlert = problems.filter({ hasText: /(?:sign-in expired|is offline|failed service|disk .* full)/ }).first();
  if (await hostAlert.isVisible()) await alertDrill(hostAlert, "Open System & Health ›", "system", "host:");

  if (await page.locator(".pulse-lane-row").first().isVisible()) {
    const lane = page.locator(".pulse-lane-row").first();
    const id = new URLSearchParams((await lane.getAttribute("href")).split("?")[1]).get("target");
    await lands(lane, "lane-detail", id, { target: id });
    await lands(page.locator(".pulse-lanes-head a"), "lanes", "active", { filter: "active" });
    const moreLanes = page.locator(".pulse-lanes-foot a");
    if (await moreLanes.isVisible()) await lands(moreLanes, "lanes", "active", { filter: "active" });
  }

  await page.evaluate(() => { location.hash = "#system?target=source:resolved-example"; });
  await view(page, "system").getByRole("status").filter({ hasText: /^This item was resolved$/ }).waitFor();
  await home.click();
  await at(page, "#home");
  await page.getByText("This item was resolved", { exact: true }).waitFor({ state: "hidden" });
}

async function keyboardDrillBack(page, { phone }) {
  const opener = tile(page, "Goals done today");
  const hash = "#analytics?range=today&target=goals-done";
  const target = view(page, "analytics").locator('[data-drill-target="goals-done"]');
  const back = phone ? button(page, "Back to Home") : link(page.locator("#breadcrumbs"), "Home");
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    for (const key of ["Enter", "Space"]) {
      await opener.press(key);
      await at(page, hash, "analytics");
      await target.and(page.locator('[data-drill-highlight="true"]:focus-within')).waitFor();
      const outline = await target.evaluate((node) => {
        const { outlineColor, outlineStyle, outlineWidth } = getComputedStyle(node);
        return { outlineColor, outlineStyle, outlineWidth };
      });
      const color = colorScheme === "light" ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)";
      assert.deepEqual(outline, { outlineColor: color, outlineStyle: "solid", outlineWidth: "2px" }, `${colorScheme} KPI focus outline`);

      if (key === "Enter") await pressBack(page, "browser", "Home");
      else await back.press("Enter");
      await at(page, "#home");
      await opener.and(page.locator(":focus")).waitFor();
    }
  }
}

async function sharedOwnerChecks() {
  const sharedChecks = process.env.PWA_GATE_SHARED_UI;
  fixture(sharedChecks, "Run the PWA gate with its pinned Onsager shared UI checks");
  return import(pathToFileURL(sharedChecks).href);
}

async function ownerTopbarFreshness(page, { phone }, state) {
  const bar = page.getByRole("banner");
  const title = bar.locator(phone && new URL(page.url()).hash === "#system?tab=hosts"
    ? ".system-picker .analytics-picker-btn" : "#page-title");
  const chip = bar.locator("#snapshot-age");
  await page.locator("#sync-line").waitFor({ state: "hidden" });
  const text = (await chip.textContent()).trim();
  state.freshness = { text, titleBox: await title.boundingBox(), chipBox: await chip.boundingBox() };
  if (text) {
    assert.match(text, /^(?:Offline|\d+ data sources? (?:is|are) delayed)/);
    assert.equal(await chip.getAttribute("href"), "#system?tab=hosts&target=freshness");
    const bounds = await bar.boundingBox();
    const age = state.freshness.chipBox;
    assert(age && age.x >= bounds.x && age.x + age.width <= bounds.x + bounds.width + 1);
  } else {
    assert.equal(await chip.getAttribute("data-state"), "fresh");
    assert(!await chip.isVisible());
  }
  assert.equal(await bar.getByText(/^Updated (?!· reload)/).count(), 0);
  const hash = new URL(page.url()).hash;
  const visibleText = await visibleCopy(page, ".topbar");
  const labels = freshnessTextFindings(visibleText
    .filter(({ text }) => text !== "Updated · reload")
    .map(({ element, text }) => ({ area: element, text })));
  assert.deepEqual(labels, []);

  if (hash === "#home") {
    const cards = await page.locator('#view :is(.pulse-tile, .pulse-stat-tile, .pulse-spend-row)[href*="target="]:visible')
      .evaluateAll((nodes) => nodes.map((node) => ({
        metric: node.getAttribute("href"),
        name: node.querySelector(".pulse-stat-label, .pulse-tile-label, .pulse-spend-copy strong")?.textContent.trim(),
      })));
    assert.deepEqual(duplicateMetricFindings(cards), []);
  }

  const bindings = page.locator("#view [data-freshness-source][data-freshness-state]:visible");
  const cards = [];
  for (const binding of await bindings.all()) {
    const { source, state: freshnessState } = await binding.evaluate(({ dataset }) => ({
      source: dataset.freshnessSource, state: dataset.freshnessState,
    }));
    const marker = binding.locator(".stale-dot-btn:visible");
    if (!await marker.count()) {
      cards.push({ source, state: freshnessState });
      continue;
    }
    const control = await marker.evaluate((node) => ({
      tag: node.tagName, type: node.getAttribute("type"), ariaLabel: node.getAttribute("aria-label"),
      paint: getComputedStyle(node, "::before").backgroundColor, marker: true,
    }));
    await marker.focus();
    const detail = binding.locator(".stale-dot-detail p");
    await detail.waitFor();
    cards.push({ source, state: freshnessState, ...control, detail: await detail.innerText(), amber: amberPaint([control.paint]) });
    await marker.press("Escape");
  }
  state.freshness.cards = cards;
  assert.deepEqual(freshnessFindings({ cards }), []);
  assert.deepEqual(ownerContentFindings(cards.filter(({ detail }) => detail)
    .map(({ source, detail }) => ({ area: source, text: detail }))), []);
}

async function ownerRefreshProgress(page, { completionOrder }, state) {
  const hostsUrl = new URL("/v1/hosts", page.url()).href;
  const response = await page.request.get(hostsUrl, { timeout: 4_000 });
  fixture(response.ok(), `Preview fixture GET /v1/hosts returned HTTP ${response.status()}`);
  const progress = page.locator("#sync-line");
  await progress.waitFor({ state: "hidden" });
  const captures = [Promise.withResolvers(), Promise.withResolvers()];
  const held = [];
  const capture = (route) => {
    if (held.length >= captures.length) return route.fallback();
    held.push(route);
    captures[held.length - 1].resolve(route);
  };
  await page.route(hostsUrl, capture);
  try {
    const navigate = (surface) => Promise.all([
      page.waitForRequest(hostsUrl),
      page.locator(`#mobile-nav a[href="#${surface}"]`).click(),
    ]);
    await navigate("lanes");
    await captures[0].promise;
    await progress.waitFor();
    const bounds = await progress.boundingBox();
    const topbarBounds = await page.locator(".topbar").boundingBox();
    assert(bounds && topbarBounds, "Sync line and topbar should be visible");
    assert.equal(bounds.x, 0);
    assert(Math.abs((bounds.y + bounds.height) - (topbarBounds.y + topbarBounds.height)) <= 1,
      `Sync line bottom (${bounds.y + bounds.height}) should equal topbar bottom (${topbarBounds.y + topbarBounds.height})`);
    assert.equal(bounds.width, page.viewportSize().width);
    assert.equal(bounds.height, 2);
    const style = await progress.evaluate((node) => ({
      reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
      highlight: getComputedStyle(node, "::before").display,
      animation: getComputedStyle(node, "::before").animationName,
      transition: getComputedStyle(node).transitionDuration,
      runningAnimations: node.getAnimations({ subtree: true }).filter((animation) => animation.playState === "running").length,
    }));
    assert.equal(style.transition, "0.2s");
    if (style.reduced) {
      assert.equal(style.highlight, "none");
      assert.equal(style.runningAnimations, 0);
    } else assert.equal(style.animation, "sync-sweep");

    await navigate("home");
    const second = await captures[1].promise;
    const [firstRoute, secondRoute] = completionOrder === "older-first" ? held : [second, held[0]];
    const overlap = await progress.evaluateHandle((node) => {
      let drops = 0;
      const sample = (mutations = []) => {
        // Previous attribute values expose drops that were restored before the observer ran.
        if (node.hidden || node.dataset.active !== "true" || getComputedStyle(node).opacity === "0" ||
          mutations.some(({ attributeName, oldValue }) => attributeName === "hidden" ? oldValue !== null : oldValue !== "true")) drops++;
      };
      const observer = new MutationObserver(sample);
      observer.observe(node, { attributeFilter: ["hidden", "data-active"], attributeOldValue: true });
      function frame() {
        sample();
        frameId = requestAnimationFrame(frame);
      }
      sample();
      let frameId = requestAnimationFrame(frame);
      return () => {
        sample(observer.takeRecords());
        observer.disconnect();
        cancelAnimationFrame(frameId);
        return drops;
      };
    });
    let drops;
    try {
      await firstRoute.fulfill({ response });
      const firstResponse = await firstRoute.request().response();
      assert(firstResponse, "The first refresh should receive its response");
      await firstResponse.finished();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    } finally {
      drops = await overlap.evaluate((stop) => stop()).finally(() => overlap.dispose());
    }
    assert.equal(drops, 0, "The sync line should stay visible while the second request is pending");
    assert.equal(await progress.getAttribute("data-active"), "true");
    assert(await progress.isVisible());
    await secondRoute.fulfill({ response });
    await page.locator('#sync-line[data-active="false"]:visible').waitFor();
    await progress.waitFor({ state: "hidden" });
    await at(page, "#home");
    assert.equal(await view(page, "lanes").count(), 0);
    state.refresh = { completionOrder, bounds };
  } finally {
    await page.unroute(hostsUrl, capture);
  }
}

async function ownerContent(page) {
  const { assertOwnerContent } = await sharedOwnerChecks();
  const announcements = await fixtureJson(page, "/v1/announcements?limit=20");
  const markdown = "Private candidate handoff";
  const file = "notes/mobile-candidate-handoff";
  const seeded = announcements.find(({ body }) => body?.includes(`**${markdown}**`) && body.includes(file));
  fixture(seeded?.id && seeded.title, "Preview needs a private announcement with Markdown and a file reference");
  const digest = await fixtureJson(page, "/v1/digest");
  fixture(digest.markdown?.startsWith("# Owner Digest"), "Preview needs a raw Markdown digest");
  await assertOwnerContent(page, {
    announcements: page.locator('.announcement-strip, [data-drill-target="announcements"], a[href^="#announcements"]'),
    title: seeded.title,
    sentinels: [seeded.id, markdown, file, "# Owner Digest"],
  });
}

async function ownerLaneContent(page) {
  if (new URL(page.url()).hash === "#lanes") {
    const ordinaryCards = page.locator(".fleet-card:not(.fleet-attention):visible");
    await ordinaryCards.first().waitFor();
    assert.equal(await ordinaryCards.locator(".fleet-card-head .pill.warn").count(), 0);
  } else {
    await page.locator(".weekly-goal .lane-goal-title").waitFor();
  }
  const copy = await visibleCopy(page, ".fleet-card-goal, .fleet-card-progress, .fleet-card-next, .weekly-goal :is(.lane-goal-title, .goal-result-title, .goal-plan li)");
  const findings = ownerContentFindings(copy.map(({ element, text }) => ({ area: element, text })));
  assert.equal(findings.length, 0, findings.join("\n"));
}

async function ownerStatusIcon(page) {
  const { assertStatusIcon } = await sharedOwnerChecks();
  const pending = await fixtureDecisions(page);
  const attentionMessage = pending.length === 1 ? "1 thing needs you" : `${pending.length} things need you`;
  const decisions = (url) => url.pathname === "/v1/decisions" && url.searchParams.get("authority") === "owner";
  const noDecisions = (route) => route.fulfill({ json: [] });
  await page.locator("#sync-line").waitFor({ state: "hidden" });
  await page.route(decisions, noDecisions);
  try {
    await page.clock.fastForward(30_000);
    const status = page.locator(".pulse-verdict");
    await heading(status, "Nothing needs you").waitFor();
    await assertStatusIcon(page, {
      status,
      warning: 'svg.pulse-status:has(path[d="M12 3 2 21h20z M12 9v5m0 3h.01"])',
      attentionMessage,
      async showAttention() {
        await page.unroute(decisions, noDecisions);
        await page.clock.fastForward(30_000);
      },
    });
  } finally {
    await page.unroute(decisions, noDecisions);
  }
}

async function systemSection(page, name, phone) {
  if (phone) {
    await page.locator("#analytics-topbar-view .analytics-picker-btn").click();
    await page.locator("#system-mobile-sections").getByRole("menuitem", { name: new RegExp(`^${name}\\b`) }).click();
  } else await page.getByRole("tab", { name, exact: true }).click();
}

async function assertCostCopy(page) {
  const panel = page.locator("#analytics-cost");
  assert.doesNotMatch(await panel.innerText(), costJargon);
  assert.equal(await panel.locator(".data-health, .live-semon-spend").count(), 0);
  const metadata = panel.locator(".panel-body :is(.kpi-foot, .analytics-meta-note, .band > .muted, .analytics-detail-row > .muted)");
  assert.doesNotMatch((await metadata.allInnerTexts()).join(" "), /\b(?:UTC|GMT|Asia\/\w+|Today|7d|Last 7 days|As of|Updated|Synced)\b/);
}

async function costEmptyAndUnavailable(page, { phone }) {
  const factory = (url) => url.pathname === "/v1/factory";
  const emptyUnits = async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const withoutUnitCosts = (row) => ({ ...row, completedGoals: 0, mergedPrs: 0, costPerGoalDone: null, costPerMergedPr: null });
    json.series = json.series.map(withoutUnitCosts);
    if (json.spendSeries) json.spendSeries = json.spendSeries.map(withoutUnitCosts);
    json.spend = withoutUnitCosts(json.spend);
    json.ownerInteractionsPerUnit = { ...json.ownerInteractionsPerUnit, completedGoals: 0, mergedPrs: 0 };
    await route.fulfill({ response, json });
  };
  await page.route(factory, emptyUnits);
  await page.reload();
  await page.locator("#analytics-cost .cost-unit-note").getByText(/unavailable — no goals completed in this period · 0 goals/).waitFor();
  assert.equal(await page.locator('#analytics-cost [data-metric="costPerGoalDone"]').count(), 0);
  await assertCostCopy(page);
  if (phone) {
    await button(page, "About this tab").click();
    const info = page.locator("#analytics-mobile-info");
    await info.waitFor();
    assert.doesNotMatch(await info.innerText(), costJargon);
  }
  await page.unroute(factory, emptyUnits);
  await page.route(factory, (route) => route.fulfill({ status: 503, json: { error: "Spend source unavailable" } }));
  await page.goto("about:blank");
  await page.goto("/#analytics/cost?range=today");
  const error = page.locator("#analytics-cost .panel-body .load-error");
  await error.waitFor();
  assert.equal(await error.count(), 1);
  assert.match(await error.innerText(), /Spend (?:unavailable|is out of date)/);
  assert.equal(await page.locator("#snapshot-banner:visible").count(), 0);
  await assertCostCopy(page);
}

async function decisionsHistory(page, { now, phone }, state) {
  const pending = await fixtureDecisions(page);
  const original = pending.find(({ title }) => title === internalTitle);
  fixture(original, "Preview needs one owner decision");
  const records = ["approved", "rejected"].map((status, index) => ({
    ...original, status, id: `outcome-${index}`, title: index === 0 ? "Approve the release" : "Review the backlog",
    authority: index === 0 ? "owner" : "chief_pm", decidedBy: index === 0 ? "owner" : "chief_pm",
    decidedAt: new Date(now.getTime() - index * 60_000).toISOString(),
  }));
  let all = records;
  const path = (url) => url.pathname === "/v1/decisions";
  await page.route(path, (route) => route.fulfill({
    json: new URL(route.request().url()).searchParams.get("status") === "all" ? all : [],
  }));
  await page.reload();
  const tabs = decisionTabs(page);
  await tabs.waitFor();
  const layout = await tabs.evaluate((node) => {
    const buttons = [...node.querySelectorAll("button")];
    const bounds = buttons.map((button) => button.getBoundingClientRect());
    return {
      labels: buttons.map((button) => button.innerText),
      compact: node.scrollWidth <= node.clientWidth && bounds.every(({ top, width, height }) =>
        Math.abs(top - bounds[0].top) <= 1 && width >= 44 && height >= 44 && height <= 64),
    };
  });
  const scope = page.locator("#view");
  const bar = scope.getByText("Nothing waiting for you", { exact: true });
  await bar.waitFor();
  const waitingLines = await bar.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].filter(({ width }) => width > 0).length;
  });
  const recentHeading = heading(scope, "Recently decided");
  await recentHeading.waitFor();
  const rows = scope.locator(".inbox-list a.inbox-item");
  for (const [index, record] of records.entries()) {
    const row = rows.nth(index);
    assert.equal(await row.getAttribute("href"), `#decisions/decision/${record.id}`);
    await row.getByText(record.title, { exact: true }).waitFor();
    assert.equal((await row.locator(".pill").innerText()).toLowerCase(), record.status);
    await row.locator("time[datetime]").waitFor();
  }
  let blankBelowViewportRatio = 0;
  if (phone) {
    const [nav, end] = await Promise.all([page.locator("#mobile-nav").boundingBox(), rows.last().boundingBox()]);
    blankBelowViewportRatio = Math.max(0, nav.y - end.y - end.height) / nav.y;
  }
  const oversizedTitle = await page.locator(".topbar #page-title, #view :is(h2, h3)").evaluateAll((nodes) =>
    nodes.some((node) => node.checkVisibility() && node.innerText.trim() === "Pending" && parseFloat(getComputedStyle(node).fontSize) > 20));
  const sample = {
    pendingCount: 0, recentCount: records.length, waitingBar: true, waitingLines,
    recentHeading: true, recentItems: await rows.count(),
    ownerItems: await rows.getByText("Owner", { exact: true }).count(),
    coaseItems: await rows.getByText("Chief of Staff", { exact: true }).count(),
    statusPills: true, compactControl: layout.compact && layout.labels.join(" · ") === "Pending · Recent · All",
    oversizedTitle, blankBelowViewportRatio,
  };
  state.decisionEmpty = [sample];
  assert.deepEqual(decisionEmptyFindings(sample), []);
  await button(tabs, "Recent").click();
  assert.equal(await rows.count(), 2);
  assert.equal(await heading(scope, "Recently decided").count(), 0);
  all = [original, ...records];
  await button(tabs, "All").click();
  await page.reload();
  await at(page, "#decisions?status=all", "decisions");
  await rows.first().getByText(original.title, { exact: true }).waitFor();
  assert.equal(await rows.count(), 3);
  all = [];
  await button(tabs, "Pending").click();
  await page.reload();
  await bar.waitFor();
  const empty = { ...sample, recentCount: 0, recentHeading: await recentHeading.isVisible(), recentItems: await rows.count() };
  state.decisionEmpty.push(empty);
  assert.deepEqual(decisionEmptyFindings(empty), []);
}

async function alertsAndClearance(page, { now, phone }) {
  const samples = [];
  async function clearance(locator) {
    await locator.waitFor();
    return locator.evaluate((node) => node.getBoundingClientRect().top - document.querySelector("#view").getBoundingClientRect().top);
  }
  samples.push(await clearance(page.locator(".pulse-hero")));
  await page.goto("/#analytics/cost?range=today");
  samples.push(await clearance(page.locator('#analytics-cost [data-drill-target="spend"]')));
  await page.goto("/#decisions");
  samples.push(await clearance(page.locator(".inbox-head")));
  const dueDates = [-1, 7, 8].map((days) => new Date(now.getTime() + days * 86_400_000).toISOString());
  const dueAlerts = dueDates.map((dueAt, index) => ({
    id: `reminder-${index}`, ruleCode: "digest_reminder", createdAt: now.toISOString(),
    summary: "Record 62f90b29-9974-4a03-a9c2-228a79896df8 at 2026-12-04T09:00:00Z (3.2/4.1)",
    detail: { dueAt },
  }));
  await page.route((url) => ["/v1/health/summary", "/v1/digest"].includes(url.pathname), async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    (json.sections ?? json).policyAlerts = dueAlerts;
    await route.fulfill({ response, json });
  });
  await page.goto("/#system?tab=alerts");
  const alerts = page.locator("#system-alerts");
  const rows = alerts.locator(".alert-row[data-due-at]");
  await rows.first().waitFor();
  samples.push(await clearance(alerts.locator('[data-panel-id="alerts-policy"] .panel-body')));
  if (phone) {
    assert(Math.max(...samples) - Math.min(...samples) <= 8, `First card clearance differed: ${samples.join(", ")}px`);
    const header = page.getByRole("button", { name: "Alerts", exact: true });
    await header.waitFor();
    assert.match(await header.innerText(), /Alerts\s+\d+\s+▾/);
  } else await heading(page.locator(".topbar"), "Alerts").waitFor({ state: "attached" });
  assert.equal(await page.locator(".system-critical").count(), 0);
  assert.doesNotMatch(await page.locator(".topbar").innerText(), /Updated just now/);
  for (const [index, severity] of ["Critical", "Warning", "Info"].entries()) {
    const row = rows.nth(index);
    assert.equal(await row.getAttribute("data-severity"), severity);
    assert.equal(await row.getAttribute("data-due-at"), dueDates[index]);
    const summary = row.locator("summary");
    assert.equal(await summary.innerText(), "Digest reminder");
    assert((await summary.boundingBox()).height >= 44);
    assert(await summary.locator(".alert-title").evaluate((title) => {
      const style = getComputedStyle(title);
      return style.textOverflow !== "ellipsis" && title.scrollWidth <= title.clientWidth && title.scrollHeight <= title.clientHeight;
    }));
    assert.doesNotMatch(await row.innerText(), /62f90b29|3\.2\/4\.1|2026-12-04T/);
    await summary.click();
    await row.getByText(/Record 62f90b29/).waitFor();
    await summary.click();
  }
}

async function measureOwnerTitle(line) {
  await line.waitFor();
  return line.evaluate((node) => {
    const lineRects = (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return [...range.getClientRects()].filter(({ width }) => width > 0);
    };
    const bounds = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const visible = lineRects(node).filter(({ top }) => style.overflowY === "visible" || top < bounds.bottom);
    const clone = node.cloneNode(true);
    Object.assign(clone.style, { position: "absolute", visibility: "hidden", width: `${bounds.width}px`, display: "block",
      maxHeight: "none", overflow: "visible", webkitLineClamp: "unset" });
    node.after(clone);
    const natural = lineRects(clone);
    clone.remove();
    const count = (rects) => new Set(rects.map(({ top }) => Math.round(top))).size;
    return { visible: count(visible), natural: count(natural), fitsWidth: node.scrollWidth <= node.clientWidth };
  });
}

export async function measureRecentMeta(row) {
  return row.locator(".recent-meta").evaluate((meta) => {
    const fields = [...meta.querySelectorAll("strong, .recent-category, time")];
    const lineTops = fields.flatMap((field) => {
      const range = document.createRange();
      range.selectNodeContents(field);
      return [...range.getClientRects()].map(({ top }) => top);
    });
    return {
      singleLine: Math.max(...lineTops) - Math.min(...lineTops) <= 2,
      fontSize: Math.min(...fields.map((field) => parseFloat(getComputedStyle(field).fontSize))),
      clipped: fields.filter((field) => field.scrollWidth > field.clientWidth).map((field) => field.localName),
      fitsWidth: meta.scrollWidth <= meta.clientWidth && document.documentElement.scrollWidth <= innerWidth,
    };
  });
}

async function ownerRecent(page, { now }, state) {
  const recent = page.locator(".pulse-recent");
  const rows = recent.locator(".recent-row");
  const row = (label) => rows.filter({ has: page.getByText(label, { exact: true }) });
  const shipped = "Release Kit now keeps the sign-in screen readable on narrow phones.";
  const incident = "Opened: Repeated failures detected";
  const older = "A host is nearly out of disk space";
  const loaded = async (count, range) => {
    await recent.locator(`button[aria-pressed="true"]:text-is("${range}")`).waitFor();
    await page.waitForFunction((expected) => document.querySelectorAll(".pulse-recent .recent-row").length === expected, count);
    return rows.evaluateAll((links) => links.map((link) => ({
      line: link.querySelector(".recent-line").innerText,
      context: link.querySelector(".recent-meta").innerText,
      at: link.querySelector("time").dateTime,
    })));
  };
  await heading(recent, "Recent").waitFor();
  const today = await loaded(3, "24h");
  assert.deepEqual(today.map(({ line }) => line), [shipped, internalTitle, incident]);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  state.readableOwnerLine = await measureOwnerTitle(row(shipped).locator(".recent-line"));
  const { visible, natural, fitsWidth } = state.readableOwnerLine;
  assert(natural >= 1 && natural <= 2 && visible === natural && fitsWidth,
    "The shipped owner line must be fully readable at 390 px");
  state.metadata = {};
  for (const [category, line] of [["Shipped", shipped], ["Incidents", incident]]) {
    const metadata = await measureRecentMeta(row(line));
    assert.deepEqual(metadata, { singleLine: true, fontSize: 15, clipped: [], fitsWidth: true },
      `${category} metadata and date must fit on one readable line at 390 px`);
    state.metadata[category] = metadata;
  }
  for (const [index, category] of ["Shipped", "Next for you", "Incidents"].entries()) {
    assert(today[index].context.includes(category), `Recent row should show ${category}`);
  }
  await button(recent, "7d").click();
  const week = await loaded(4, "7d");
  assert.deepEqual(week.slice(0, today.length), today);
  assert.equal(week.at(-1).line, older);
  assert(Date.parse(week.at(-1).at) < now.getTime() - 86_400_000);
  assert(week.every(({ at }, i) => i === 0 || Date.parse(week[i - 1].at) >= Date.parse(at)), "Recent must be newest first");
  assert.doesNotMatch(await recent.innerText(), /\b(?:[a-f0-9]{7,}|(?:checkpoint|event|decision)-\d+|run:\d+|BA1 M4|Coase 3406 option A)\b/i);
  state.ranges = { "24h": today.length, "7d": week.length };

  for (const [line, detail, original] of [
    [shipped, "checkpoint-detail", "Complete mobile QA"],
    [incident, "incident-detail", "Two checks failed on four consecutive heads."],
    [older, "incident-detail", "Disk usage exceeded the critical threshold."],
  ]) {
    await row(line).click();
    await page.locator(`[data-panel-id="${detail}"]`).getByText(original, { exact: true }).waitFor();
    await pressBack(page, "app", "Home");
    await at(page, "#home");
    await loaded(4, "7d");
  }
  await openDetail(page, row(internalTitle), internalTitle);
  await pressBack(page, "app", "Home");
  await at(page, "#home");
  await button(recent, "24h").click();
  await loaded(3, "24h");
  await row(older).waitFor({ state: "hidden" });
}

async function ownerTitleWrapping(page, settings, state) {
  const title = "Release Kit now keeps multilingual confirmation messages readable for customers using smaller older phones.";
  const recent = (url) => url.pathname === "/v1/dashboard/recent";
  const decisions = (url) => url.pathname === "/v1/decisions" && url.searchParams.get("authority") === "owner";
  await page.route(recent, async (route) => {
    const response = await route.fetch();
    const feed = await response.json();
    feed.items.find(({ category }) => category === "Shipped").line = title;
    Object.assign(feed.items.find(({ category }) => category === "Incidents"), {
      product: "LongMultiwordProductName".repeat(4), category: "Long incident category ".repeat(5).trimEnd(),
    });
    await route.fulfill({ response, json: feed });
  });
  await page.route(decisions, async (route) => {
    const response = await route.fetch();
    const rows = await response.json();
    rows.find(({ title }) => title === internalTitle).title = title;
    await route.fulfill({ response, json: rows });
  });
  await page.reload();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  state.wrapping = {};
  for (const [name, selector] of Object.entries({ decision: ".pulse-decision-title > span", recent: ".recent-line" })) {
    state.wrapping[name] = await measureOwnerTitle(page.locator(selector).filter({ hasText: title }));
  }
  for (const [name, { visible, natural }] of Object.entries(state.wrapping)) {
    assert(natural > 2, `The ${name} fixture needs more than two unclamped lines at 390 px`);
    assert.equal(visible, 2, `The ${name} title should render exactly two lines at 390 px`);
  }
  state.longMetadata = await measureRecentMeta(page.locator(".recent-row").filter({ hasText: "LongMultiwordProductName" }));
  assert.deepEqual(state.longMetadata, { singleLine: true, fontSize: 15, clipped: ["strong", "span"], fitsWidth: true },
    "Long Recent labels should truncate on one line with the date still visible");
}

const sharedOwnerJourneys = [
  ...["light", "dark"].flatMap((colorScheme) => [
    [`ostrom-owner-recent-${colorScheme}`, "#home", ownerRecent, { colorScheme }],
    [`ostrom-owner-title-wrapping-${colorScheme}`, "#home", ownerTitleWrapping, { colorScheme, serviceWorkers: "block" }],
  ]),
  ["ui-25-freshness-home", "#home", ownerTopbarFreshness],
  ["ui-25-freshness-lanes", "#lanes", ownerTopbarFreshness],
  ["ui-25-freshness-analytics", "#analytics", ownerTopbarFreshness],
  ["ui-25-freshness-decisions", "#decisions", ownerTopbarFreshness],
  ["ui-25-freshness-alerts", "#home", ownerAlertsFreshness],
  ["ui-25-freshness-system", "#system?tab=hosts", ownerTopbarFreshness],
  ...["older-first", "newer-first"].flatMap((completionOrder) => [
    [`ui-14-refresh-progress-${completionOrder}`, "#home", ownerRefreshProgress,
      { completionOrder, reducedMotion: "no-preference" }],
    [`ui-14-refresh-progress-${completionOrder}-reduced`, "#home", ownerRefreshProgress,
      { completionOrder, reducedMotion: "reduce" }],
  ]),
  ["ui-19-owner-content-home", "#home", ownerContent],
  ["ui-19-owner-content-lanes", "#lanes", ownerContent],
  ["ostrom-lane-list-owner-copy", "#lanes", ownerLaneContent],
  ["ui-19-owner-content-lane-detail", "#lane/release-engineering", ownerLaneContent],
  ["ui-19-owner-content-digest", "#system?tab=digest", ownerContent],
  ["ui-05-status-icon", "#home", ownerStatusIcon],
];

const ostromOwnerJourneys = [
  ["ostrom-owner-pricing-copy", "#home", ownerPricingCopy],
  ["ostrom-owner-today-spend", "#analytics/cost?range=today", ownerTodaySpend],
  ["ostrom-owner-spend-context", "#home", ownerSpendContext],
];

async function analyticsRangeClear(page, { phone }) {
  const menu = page.locator("#analytics-mobile-ranges");
  const desktop = page.locator(".analytics-range");
  const headerControls = page.locator("header.topbar #analytics-topbar-controls");
  const desktopClear = button(headerControls, "Clear range");
  const menuClear = menu.getByRole("menuitem", { name: "Clear range", exact: true });
  const clear = phone ? menuClear : desktopClear;
  const compare = phone ? menu.getByRole("menuitemcheckbox", { name: "Compare prior period", exact: true }) : button(desktop, "Compare prior");
  const compareState = phone ? "aria-checked" : "aria-pressed";
  const range = page.getByRole("group", { name: "Analytics time range", exact: true });
  const openRange = async (name) => {
    if (phone) await mobileAnalyticsRange(page, name).click();
  };
  const enter = async (hash) => {
    await page.evaluate((hash) => { location.hash = hash; }, hash);
    await at(page, hash, "analytics");
  };
  const merged = kpi(page, "delivery", "PRs merged");
  const pref = "ostrom-analytics-compare";
  await page.evaluate((key) => localStorage.setItem(key, "off"), pref);
  await enter("#analytics?compare=on");
  await openRange("7d");
  assert.equal(await compare.getAttribute(compareState), "true");
  assert.equal(await clear.isVisible(), false, "A comparison override alone must not show Clear range");
  await (phone ? menu.getByRole("menuitem", { name: "30d", exact: true }) : button(range, "30d")).click();
  await at(page, "#analytics?compare=on&range=30d", "analytics");
  await merged.getByText("41", { exact: true }).waitFor();
  await openRange("30d");
  const bounds = await clear.boundingBox();
  assert(bounds?.width >= 44 && bounds?.height >= 44, "Clear range should be a 44 px target");
  assert.equal(await desktop.locator("summary").count(), 0);
  if (phone) {
    await assertFeedLayout(page, "#analytics-mobile-ranges", "button");
    await page.keyboard.press("End");
    assert.equal(await clear.evaluate((node) => node === document.activeElement), true);
    assert.equal(await desktopClear.isVisible(), false);
  } else {
    const sevenDays = button(range, "7d");
    await sevenDays.evaluate((node) => window.scrollBy(0, node.getBoundingClientRect().bottom + 8));
    assert(await sevenDays.evaluate((node) => node.getBoundingClientRect().bottom <= 0),
      "The desktop range controls must be scrolled above the viewport before clearing");
    const headerAction = await desktopClear.boundingBox();
    assert(headerAction && headerAction.y >= 0 && headerAction.y + headerAction.height <= page.viewportSize().height,
      "The sticky desktop Clear range must remain in the viewport");
  }
  await clear.press("Enter");
  await page.waitForURL((url) => url.hash === (phone ? "#analytics" : "#analytics?compare=on"));
  const defaultRange = phone ? mobileAnalyticsRange(page, "7d") : range.getByRole("button", { name: "7d", exact: true, pressed: true });
  await defaultRange.waitFor();
  assert.equal(await defaultRange.evaluate((node) => node === document.activeElement), true);
  if (!phone) {
    assert(await defaultRange.evaluate((node) => {
      const { top, bottom } = node.getBoundingClientRect();
      const header = document.querySelector("header.topbar").getBoundingClientRect();
      const tabs = document.querySelector(".analytics-switch-sticky").getBoundingClientRect();
      return top >= Math.max(header.bottom, tabs.bottom) && bottom <= window.innerHeight;
    }), "The focused desktop range must be fully visible below both sticky bars");
  }
  await merged.getByText("20", { exact: true }).waitFor();
  await openRange("7d");
  assert.equal(await compare.getAttribute(compareState), phone ? "false" : "true");
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), pref), "off");
  assert.equal(await clear.isVisible(), false);

  if (!phone) {
    assert.equal(await headerControls.boundingBox(), null, "An inactive desktop Clear range must take up no space");
    await page.evaluate((key) => localStorage.setItem(key, "on"), pref);
    await compare.click();
    assert.equal(await compare.getAttribute(compareState), "false");
    await button(range, "30d").click();
    const tabs = page.getByRole("tablist", { name: "Analytics", exact: true });
    for (const name of ["Adoption", "Health"]) {
      await tabs.getByRole("tab", { name, exact: true }).click();
      assert.equal(await headerControls.boundingBox(), null, `${name} must have no desktop range controls`);
    }
    await tabs.getByRole("tab", { name: "Delivery", exact: true }).click();
    await clear.waitFor();
    await page.locator('#rail-nav a[href="#home"]').click();
    await at(page, "#home");
    assert.equal(await page.locator(".analytics-clear-range").count(), 0, "Home must have no stale Analytics range action");
    assert.equal(await button(page, "Clear range").count(), 0);
    await pressBack(page, "browser");
    await at(page, "#analytics?compare=off&range=30d", "analytics");
    assert.equal(await button(range, "30d").getAttribute("aria-pressed"), "true");
    await desktopClear.waitFor();
    assert.equal(await button(page, "Clear range").count(), 1, "Back must restore a single desktop range action");
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await mobileAnalyticsRange(page, "30d").click();
    await menuClear.waitFor();
    assert.equal(await desktopClear.isVisible(), false);
    await page.setViewportSize(viewport);
    await desktopClear.waitFor();
    assert.equal(await menuClear.isVisible(), false);
    await page.evaluate(() => window.scrollTo(0, 0));
    const scrollBeforeClear = await page.evaluate(() => window.scrollY);
    await clear.press("Enter");
    await at(page, "#analytics?compare=off", "analytics");
    assert.equal(await compare.getAttribute(compareState), "false");
    assert.equal(await defaultRange.evaluate((node) => node === document.activeElement), true);
    assert.equal(await page.evaluate(() => window.scrollY), scrollBeforeClear,
      "Clearing a desktop range that is already visible must preserve the scroll position");
    await page.evaluate((key) => localStorage.setItem(key, "off"), pref);
  }

  await enter("#analytics/quality?range=custom&from=2026-12-02&to=2026-12-05&compare=on&filter=failing&target=failing-prs");
  await page.getByLabel("From", { exact: true }).waitFor();
  await openRange("Custom");
  await clear.click();
  await page.waitForURL((url) => url.hash === (phone ? "#analytics/quality?filter=failing" : "#analytics/quality?compare=on&filter=failing"));
  await heading(page.locator("#analytics-quality"), "Failing Open PRs").waitFor();
  await page.getByLabel("From", { exact: true }).waitFor({ state: "hidden" });
  await openRange("7d");
  assert.equal(await clear.isVisible(), false, "A Quality filter alone must not show Clear range");
}

const journeys = [
  ["filter-persistence", "#home", filterPersistence],
  ["ui-28-pulse-alert-sheet", "#home", pulseAlertSheet],
  ["ui-28-freshness-sheet", "#system?tab=hosts", freshnessSheet],
  ["ui-28-fleet-lane-sheet", "#lane/release-engineering/workers", fleetLaneSheet],
  ["ui-28-session-inspector", "#lane/release-engineering/workers", sessionInspectorSheet],
  ["home-drillins", "#home", homeDrillins],
  ["keyboard-drill-back", "#home", keyboardDrillBack],
  ["navigation-rule", "#home", navigationRule],
  ["mobile-controls", "#home", mobileControls],
  ["owner-home-app-back", "#home", (page, settings, state) => homeDecision(page, "app", settings, state)],
  ["owner-home-browser-back", "#home", (page, settings, state) => homeDecision(page, "browser", settings, state)],
  ["owner-pending-app-back", "#home", (page, settings) => pendingDecision(page, "app", settings)],
  ["owner-pending-browser-back", "#home", (page, settings) => pendingDecision(page, "browser", settings)],
  ["owner-all-titles", "#home", allDecisionTitles],
  ["owner-external-tab", "#home", externalShortcut],
  ["owner-reply-draft", "#home", replyDraftAndReturn],
  ["owner-decision-expiry", "#home", ownerDecisionExpiry],
  ["alert-close", "#home", (page) => alertSheet(page, "close")],
  ["alert-back", "#home", (page) => alertSheet(page, "back")],
  ["delivery-today", "#home", deliveryToday],
  ["cost-from-home", "#home", costFromHome],
  ["cost-empty-and-unavailable", "#analytics?tab=cost", costEmptyAndUnavailable, { serviceWorkers: "block" }],
  ["decisions-history", "#decisions", decisionsHistory, { serviceWorkers: "block" }],
  ["alerts-clearance", "#home", alertsAndClearance, { serviceWorkers: "block" }],
  ["lanes-workers", "#lanes", lanesAndWorkers],
  ["wave-3-feeds", "#home", wave3Feeds],
  ["v32-surfaces", "#home", v32Surfaces],
  ["system-uptime", "#home", uptimeAndBack],
  ["system-source-freshness", "#home", sourceFreshness],
  ["phone-chrome", "#home", phoneChrome],
];

function monitorPollingPayloads(page, origin) {
  const reads = [];
  const violations = [];
  let largest = null;
  const onResponse = (response) => {
    const { origin: responseOrigin, pathname } = new URL(response.url());
    if (responseOrigin !== origin || !pathname.startsWith("/v1/") || response.status() !== 200) return;
    reads.push(response.body().catch(() => undefined).then((body) => {
      if (!body) return; // The request can be aborted after the response headers arrive.
      const bytes = body.byteLength;
      if (!largest || bytes > largest.bytes) largest = { path: pathname, bytes };
      if (bytes >= MAX_POLLING_PAYLOAD_BYTES) {
        violations.push(`${pathname} returned ${bytes} bytes (must be under ${MAX_POLLING_PAYLOAD_BYTES} bytes)`);
      }
    }));
  };
  page.on("response", onResponse);
  return async () => {
    page.off("response", onResponse);
    await Promise.all(reads);
    return { largest, violations };
  };
}

export async function captureJourneys(browser, candidateUrl, output, { viewport, now, timeZone }) {
  const results = [];
  const browserName = browser.browserType().name();
  const phone = viewport.width <= 720;
  const app = new URL(candidateUrl);
  fixture(app.protocol === "http:" && app.hostname === "127.0.0.1", "Journeys require the disposable loopback fixture");
  fixture(Number.isFinite(now.getTime()), "Journeys require the preview fixture's clock");
  const day = new Intl.DateTimeFormat("sv-SE", {
    timeZone, calendar: "iso8601", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);

  const scheduled = [...journeys];
  if ([390, 1280].includes(viewport.width)) {
    scheduled.push(["analytics-range-clear", "#analytics", analyticsRangeClear],
      ["control-stop-cancel", "#control?tab=threads", controlStopCancel], ...ostromOwnerJourneys);
  }
  if (viewport.width === 390) {
    scheduled.push(...sharedOwnerJourneys);
    for (const colorScheme of ["light", "dark"]) {
      scheduled.push([`analytics-breakdown-layout-${colorScheme}`, "#analytics?range=7d&compare=on",
        analyticsBreakdownLayout, { colorScheme, isMobile: true, hasTouch: true }]);
    }
    if (browserName === "chromium") {
      scheduled.push(["ostrom-owner-refresh", "#home", ownerRefreshPresentation, {
        isMobile: true, hasTouch: true, reducedMotion: "no-preference",
      }]);
    }
  }
  for (const [name, hash, check, options] of scheduled) {
    if (name.startsWith("ui-28-") && ![360, 390].includes(viewport.width)) continue;
    if (check === keyboardDrillBack ? ![390, 1440].includes(viewport.width) : viewport.width === 1440) continue;
    if (!phone && ["phone-chrome", "mobile-controls"].includes(name)) continue;
    const state = { name, browser: browserName, ...viewport, day, timeZone, status: "setup-error" };
    const { completionOrder, ...contextOptions } = options ?? {};
    const ownerRefresh = check === ownerRefreshPresentation;
    const controlledRefresh = ownerRefresh || check === ownerRefreshProgress || check === ownerStatusIcon;
    if (options?.reducedMotion) state.reducedMotion = options.reducedMotion;
    results.push(state);
    let context;
    let page;
    let finishPayloads;
    try {
      context = await browser.newContext({
        viewport,
        hasTouch: name === "system-source-freshness" && phone,
        timezoneId: timeZone,
        locale: "en-US",
        baseURL: app.origin,
        ...(name === "owner-decision-expiry" || check === sourceFreshness || controlledRefresh ? { serviceWorkers: "block" } : {}),
        ...contextOptions,
      });
      page = await context.newPage();
      if (ownerRefresh) await emulateOwnerSafeArea(context, page);
      page.setDefaultTimeout(4_000);
      if (name === "control-stop-cancel") {
        state.m4WriteCount = 0;
        const host = { id: "fixture-host", hostLabel: "Synthetic fixture host", connectorKind: "t3",
          accessCeiling: "approval-required", status: "reachable", authKind: "oauth", expiryWarning: null,
          connectorConnected: true, fullAccessOptIn: false, capabilities: ["sessions"] };
        const session = { sessionId: "fixture-session", title: "Synthetic fixture thread", driver: "codex",
          runtimeCeiling: "workspace-write", capabilities: ["stop"], hasPendingQuestion: false };
        const fixtures = new Map([
          ["/v1/m4/hosts", { generatedAt: now.toISOString(), hosts: [host] }],
          ["/v1/m4/hosts/fixture-host/sessions", { sessions: [session] }],
          ["/v1/m4/hosts/fixture-host/projects", { projects: [] }],
          ["/v1/m4/hosts/fixture-host/models", { providers: [] }],
        ]);
        await page.route((url) => url.pathname.startsWith("/v1/m4/"), async (route) => {
          const request = route.request();
          if (request.method() !== "GET") {
            state.m4WriteCount++;
            await route.fulfill({ status: 500, json: { error: "M4 writes are blocked in this synthetic journey" } });
            return;
          }
          const fixture = fixtures.get(new URL(request.url()).pathname);
          if (fixture === undefined) await route.continue();
          else await route.fulfill({ json: fixture });
        });
      }
      finishPayloads = monitorPollingPayloads(page, app.origin);
      const errors = [];
      if ([wave3Feeds, v32Surfaces, ownerDecisionExpiry, filterPersistence, homeDrillins].includes(check)) {
        page.on("pageerror", (error) => errors.push(error.message));
      }
      if (check === wave3Feeds || check === v32Surfaces) {
        page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
        page.on("requestfailed", (request) => {
          const reason = request.failure()?.errorText;
          if (reason === "net::ERR_ABORTED" || reason === "cancelled") return;
          errors.push(`${request.method()} ${request.url()} failed${reason ? ` (${reason})` : ""}`);
        });
        page.on("response", (response) => {
          if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
        });
      }
      if (check === ownerStatusIcon) await page.clock.install({ time: now });
      else await page.clock.setFixedTime(now);
      const response = await page.goto(new URL(hash, app).href, { timeout: 8_000 });
      if (!response?.ok()) throw new Error(`Preview navigation returned HTTP ${response?.status()}`);
      state.status = "product-failure";
      const viewKey = hash.startsWith("#lane/") ? "lane-detail" : hash.slice(1).split(/[/?]/)[0];
      await at(page, hash, viewKey);
      await check(page, { day, now, timeZone, phone, completionOrder }, state);
      assert.deepEqual(errors, []);
      state.status = "passed";
    } catch (error) {
      if (error instanceof FixtureMissing) state.status = "setup-error";
      state.error = error.message;
    }
    try {
      if (finishPayloads) {
        const { largest, violations } = await finishPayloads();
        state.largestPollingPayload = largest;
        if (violations.length) {
          state.status = "product-failure";
          state.error = [...violations, state.error].filter(Boolean).join("\n");
        }
      }
      if (state.error && page && !page.isClosed()) {
        state.hash = new URL(page.url()).hash;
        const screenshot = `journeys/${browserName}/${name}-${viewport.width}.png`;
        try {
          await page.screenshot({ path: join(output, screenshot), animations: "disabled", timeout: 4_000 });
          state.screenshot = screenshot;
        } catch (captureError) {
          state.captureError = captureError.message;
        }
      }
    } finally {
      await context?.close();
    }
    console.log(`${browserName} journey ${name} ${viewport.width}: ${state.status}`);
    if (state.error) console.log(state.error.split("\n")[0]);
  }
  return results;
}
