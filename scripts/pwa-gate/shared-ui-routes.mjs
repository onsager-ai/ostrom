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
export const isPage = (hash) => !hash.includes("/");

export async function canonicalPages() {
  const html = await readFile(dashboardSource, "utf8");
  return canonicalPagesFromHtml(html);
}

export function canonicalPagesFromHtml(html) {
  // Read the actual router table without running the dashboard script. Its
  // current format is a flat literal with double-quoted display labels.
  const literal = html.match(/^  const routes = (\{[^{}]+\});/m)?.[1];
  if (!literal) throw new Error("The PWA router must expose its routes object in dashboard-v2.html");
  const routes = JSON.parse(literal.replace(/([{,]\s*)([\w-]+)\s*:/g, '$1"$2":').replace(/,\s*}$/, "}"));
  return Object.keys(routes).map((page) => `#${page}`);
}
