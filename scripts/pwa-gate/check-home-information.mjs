import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [actionable, clear, checker, sidecar] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(join(sidecar, "node_modules/playwright/index.mjs")).href);
const { runBlockInformation } = await import(pathToFileURL(checker).href);

const home = '#view[data-view-ready="home"]';
const goals = 'a[href="#analytics?range=today&target=goals-done"]';
const prs = 'a[href="#analytics?range=today&target=prs-merged"]';
const states = [{
  id: "no-owner-decisions",
  selector: `${home} .pulse-hero[data-tone="all-clear"], ${home} :text-is("Nothing needs you"):not(.pulse-hero *)`,
  state: "ok", maxHeight: 48, fullCard: ".pulse-hero",
}, {
  id: "cost-per-goal-unavailable",
  selector: `${home} [href="#analytics/cost?target=cost-per-goal"]:has(> strong:text-matches("^(—|Not measured yet|Unavailable)$"))`,
  state: "unavailable", maxHeight: 58, fullCard: ".pulse-tile",
  reason: /(?:no (?:goals?|priced spend|spend)|cost attribution (?:pending|is pending)|has not synced|not synced yet)[^.·]*/i,
}];

const metrics = [{
  key: "goals-completed/all/today",
  selector: `${home} ${goals}, ${home} .pulse-verdict p:text-matches("[0-9] goals done", "i")`,
  required: true,
}, {
  key: "prs-merged/all/today",
  selector: `${home} ${prs}, ${home} .pulse-verdict p:text-matches("[0-9] PRs merged today", "i")`,
  required: true,
}];

await runBlockInformation(chromium, [
  { origin: actionable, ready: `${home} a.pulse-decision-title:has-text("Approve the mobile release")` },
  { origin: clear, ready: `${home} ${prs}` },
].flatMap(({ origin, ready }) => [390, 1280].map(width => ({
  url: new URL("/#home", origin).href,
  ready,
  viewport: { width, height: 844 },
  states,
  metrics,
}))));
