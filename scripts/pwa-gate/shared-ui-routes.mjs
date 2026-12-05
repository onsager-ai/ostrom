import { readFile } from "node:fs/promises";

import { navigationDrills, navigationRoots } from "./navigation-cases.mjs";

// These cases use the populated preview. The route inventory comes from the
// dashboard router below, so adding a page does not implicitly grant coverage.
export const routeCases = [
  ...navigationRoots.map(([hash]) => [hash, hash.slice(1).split("/")[0]]),
  ...navigationDrills.map(([hash, view]) => [hash, view]),
  ["#analytics/adoption", "analytics"],
  ["#lanes/topology", "lanes"],
].map(([hash, view]) => ({ hash, view }));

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
