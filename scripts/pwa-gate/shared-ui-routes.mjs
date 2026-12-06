import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { navigationDrills, navigationRoots } from "./navigation-cases.mjs";

export const viewports = [[360, 800], [390, 844], [430, 932], [728, 900], [1280, 900]];
export const colorSchemes = ["light", "dark"];
export const iconSet = "ostrom";
export const bottomBarDesign = {
  controlSelector: ":scope > :is(a, button)",
  normalPadding: 4,
  controlPadding: 4,
};
export const simulatedIPhoneInset = 34;

// These cases use the populated preview. The route inventory comes from the
// dashboard router below, so adding a page does not implicitly grant coverage.
export const routeCases = [
  ...navigationRoots.map(([hash]) => [hash, hash.slice(1).split("/")[0]]),
  ...navigationDrills.map(([hash, view]) => [hash, view]),
  ["#analytics/adoption", "analytics"],
  ["#lanes/topology", "lanes"],
].map(([hash, view]) => ({ hash, view }));

// Bind the shared VD to Ostrom's router and to real selectable menu choices.
export const ready = (view) => `#view[data-view-ready="${view}"]`;
const filterCases = [
  ["#lanes", "lanes", "lane-filter-menu", "Active", "Blocked"],
  ["#decisions", "decisions", "decision-folders-menu", "Pending", "Deferred"],
  ["#lane/release-engineering", "lane-detail", "checkpoint-filter-menu", "All", "Shipped"],
  ...["#analytics", "#analytics/cost", "#analytics/quality"].map((hash) =>
    [`${hash}?range=7d`, "analytics", "analytics-mobile-ranges", "7d", "Today"]),
];

export function ui25Inputs(origin) {
  const viewport = { width: 390, height: 844 };
  const url = (hash) => new URL(hash, origin).href;
  return {
    pages: routeCases.flatMap(({ hash, view }) => [viewport, { width: 1280, height: 900 }]
      .map((size) => ({ url: url(hash), ready: ready(view), ...size }))),
    filters: filterCases.map(([hash, view, menu, defaultChoice, changedChoice]) => {
      const choice = (name) => `:is([role="menuitem"], [role="menuitemradio"]):has-text("${name}")`;
      const selected = (name) => `${choice(name)}:is([aria-current="true"], [aria-checked="true"])`;
      return {
        url: url(hash), ready: ready(view), ...viewport,
        trigger: `button[aria-controls="${menu}"]`, menu: `#${menu}`,
        change: choice(changedChoice), clear: "[data-ui-filter-clear]",
        default_selection: selected(defaultChoice), changed_selection: selected(changedChoice),
      };
    }),
  };
}

export const dashboardSource = new URL("../../src/platform/dashboard-v2.html", import.meta.url);
export async function canonicalRoutes(fixture) {
  return canonicalRoutesFromHtml(await readFile(dashboardSource, "utf8"), fixture);
}

export function canonicalRoutesFromHtml(html, { responses }) {
  // Read the product's literal inventories without executing the dashboard.
  // Fail if they move or change shape so coverage cannot silently shrink.
  const literal = (pattern, name) => {
    const value = html.match(pattern)?.[1];
    if (!value) throw new Error(`The PWA router must expose its ${name} in dashboard-v2.html`);
    return JSON.parse(value.replace(/([{,]\s*)([\w-]+)\s*:/g, '$1"$2":').replace(/,\s*([}\]])/g, "$1"));
  };
  const pages = Object.keys(literal(/^  const routes = (\{[^{}]+\});/m, "routes object"));
  const settings = Object.keys(literal(/^  const settingsSections = (\{[^{}]+\});/m, "settings sections"));
  const tabs = (name) => literal(new RegExp(`^  const ${name} = (\\[[^;]+\\]);`, "m"), name)
    .map(([key]) => key);
  const analytics = literal(/\btab:\s*key === undefined && (\[[^\]]+\])\.includes\(kind\)/, "Analytics path tabs");
  const decisionKinds = literal(/page === "decisions" && (\[[^\]]+\])\.includes\(kind\)/, "decision detail kinds");

  return [
    ...pages.map((page) => `#${page}`),
    ...analytics.map((tab) => `#analytics/${tab}`),
    // The router canonicalizes /threads to the Control root.
    ...tabs("controlTabs").filter((tab) => tab !== "threads").map((tab) => `#control/${tab}`),
    ...tabs("adoptionTabs").map((tab) => `#adoption/${tab}`),
    ...settings.map((section) => `#settings/${section}`),
    ...decisionKinds.map((kind) => {
      const record = responses[`/v1/${kind}s`]?.[0];
      if (!record) throw new Error(`The PWA fixture needs a ${kind} detail record`);
      return `#decisions/${kind}/${encodeURIComponent(record.id)}`;
    }),
    ...Object.keys(responses).filter((path) => path.startsWith("/v1/adoption/detail?")).map((path) => {
      const { kind, key } = Object.fromEntries(new URLSearchParams(path.split("?")[1]));
      return `#adoption/${kind}/${encodeURIComponent(key)}`;
    }),
  ];
}

export function scheduledInventoryRoutes(inventoriedRoutes, scheduledRoutes) {
  const inventory = new Set(inventoriedRoutes);
  // Keep checking for stale root entries. Other scheduled drill-ins have no
  // independent inventory and are checked by the rendered coverage assertion.
  return scheduledRoutes.filter((hash) => !hash.includes("/") || inventory.has(hash));
}

function childTarget(hash) {
  const [page, child, key, detail] = hash.split("/");
  switch (page) {
    case "#analytics":
      return `#view [role="tabpanel"][data-drill-target=${JSON.stringify(child ?? "delivery")}]:visible`;
    case "#control":
      return child && `#view .control-tabs a[href=${JSON.stringify(hash)}][aria-current="page"]`;
    case "#adoption":
      return key ? "#view .stat-row:visible"
        : child && `#view .adoption-list[data-drill-target=${JSON.stringify(child)}]:visible`;
    case "#settings":
      return {
        appearance: '#view .settings-pane :text-is("Display mode"):visible',
        health: '#view .settings-pane h2:text-is("Availability (SLO)"):visible',
        session: '#view .settings-pane button .lbl:text-is("Refresh now"):visible',
      }[child];
    case "#decisions":
      return key && `#view .inbox-pane [data-drill-target=${JSON.stringify(`decision:${decodeURIComponent(key)}`)}]:visible`;
    case "#lanes":
      return child === "topology" && (key
        ? `.fleet-select select:visible option[value=${JSON.stringify(key)}]:checked`
        : "#view .fleet-topology:visible");
    case "#lane":
      if (detail) return "#view .fleet-focused:visible";
      if (key === "workers") return '#view h2:text-is("Assigned Agents"):visible';
      return `#view [data-drill-target=${JSON.stringify(`lane:${decodeURIComponent(child)}`)}]:visible`;
  }
}

export async function assertReachedRoute(page, { hash, view }) {
  await page.locator(ready(view)).waitFor();
  assert.equal(new URL(page.url()).hash.split("?")[0], hash, "The browser reached a different route");
  const target = childTarget(hash);
  if (target) {
    assert(await page.locator(target).count(), `Expected ${hash} to render ${target}`);
  }
}
