import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { canonicalPagesFromHtml, dashboardSource, isPage, routeCases } from "./shared-ui-routes.mjs";

const { assertRouteCoverage } = await import(pathToFileURL(process.env.PWA_SHARED_UI_CHECKER).href);

test("a new page in the canonical router needs an explicit browser case", async () => {
  const dashboard = await readFile(dashboardSource, "utf8");
  const newPage = dashboard.replace("const routes = {", 'const routes = { synthetic: "Synthetic",');
  const scheduledPages = routeCases.map(({ hash }) => hash).filter(isPage);

  assert.doesNotThrow(() => assertRouteCoverage(canonicalPagesFromHtml(dashboard), scheduledPages));
  assert.throws(() => assertRouteCoverage(canonicalPagesFromHtml(newPage), scheduledPages),
    /missing route coverage: #synthetic/);
});
