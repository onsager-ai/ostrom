import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [, , output, bundle] = process.argv;
const verdict = JSON.parse(await readFile(join(output, "duhem-verdict.json"), "utf8"));
const destinations = ["home", "lanes", "analytics", "lane-detail", "session-inspector"];
const variants = ["360-light", "360-dark", "390-light", "390-dark", "1280-light", "1280-dark"];
const tablet = ["728-light", "728-dark"];
const homeVariants = [...variants.slice(0, 4), ...tablet, ...variants.slice(4)];
const expected = new Map([
  ...homeVariants.map((variant, i) => [`AC-1.${i + 1}`, `home-${variant}.png`]),
  ["AC-1.9", "home-390-pointer-focus.png"],
  ["AC-1.10", "home-390-drill-target.png"],
  ["AC-2.9", "lanes-390-filter-reset.png"],
  ...destinations.slice(1).flatMap((destination, i) => {
    const viewports = ["lanes", "session-inspector"].includes(destination) ? [...variants, ...tablet] : variants;
    return viewports.map((variant, j) => [`AC-${i + 2}.${j + 1}`, `${destination}-${variant}.png`]);
  }),
]);
const events = (await readFile(join(bundle, "events.jsonl"), "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
const screenshots = join(output, "duhem-screenshots");
await mkdir(screenshots, { recursive: true });

const errors = [];
const observed = new Set();
let screenshot;
let navigatorStarted;
let consoleStarted;
for (const event of events) {
  // Each check's action/capture events precede its check_finished event in v0.9.7.
  if (event.kind === "step_started" && event.uses === "ui/navigate") navigatorStarted = Date.parse(event.ts);
  if (event.kind === "step_started" && event.uses === "ui/observe-console") consoleStarted = Date.parse(event.ts);
  if (event.kind === "step_observation" && event.output_name === "capture/screenshot") screenshot = event.blob_sha256;
  if (event.kind !== "check_finished") continue;

  const id = event.check_id;
  const filename = expected.get(id);
  if (!filename || observed.has(id)) {
    errors.push(`Unexpected or repeated check ${id}`);
  } else {
    observed.add(id);
    if (event.verdict !== "pass") errors.push(`${id} ended with ${event.verdict}`);
    const elapsed = consoleStarted - navigatorStarted;
    if (!(elapsed >= 0 && elapsed < 8_000)) errors.push(`${id} settled outside its console observation window`);
    try {
      if (!/^[a-f0-9]{64}$/.test(screenshot ?? "")) throw new Error("final screenshot observation missing");
      const png = await readFile(join(bundle, "artifacts", screenshot));
      if (png.length < 24 || !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
        throw new Error("final screenshot is not a PNG");
      }
      await writeFile(join(screenshots, filename), png);
    } catch (error) {
      errors.push(`${id}: ${error.message}`);
    }
  }
  screenshot = navigatorStarted = consoleStarted = undefined;
}
for (const id of expected.keys()) {
  if (!observed.has(id)) errors.push(`Missing Duhem check and screenshot ${id}`);
}

const total = expected.size;
const { totals, claim_scope: scope } = verdict;
if (verdict.schema_version !== "2" || verdict.verdict !== "pass" ||
    totals?.total !== total || totals.passed !== total || totals.failed !== 0 || totals.inconclusive !== 0 ||
    !scope || ["authored", "selected", "executed"].some((field) => scope.checks?.[field] !== total)) {
  errors.push(`Duhem verdict did not record ${total} selected and passing checks`);
}
if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
