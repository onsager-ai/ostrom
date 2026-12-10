import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , output, baseUrl, baseSha, headUrl, headSha] = process.argv;
const fixture = await readFile(process.env.PWA_GATE_FIXTURE);
const { capturedAt, timeZone } = JSON.parse(fixture);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const playwright = join(process.env.DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs");
const { chromium } = await import(pathToFileURL(playwright));
const browser = await chromium.launch();
const captures = [];
const errors = [];
try {
  for (const [side, url, sourceSha] of [["base", baseUrl, baseSha], ["head", headUrl, headSha]]) {
    await mkdir(join(output, side), { recursive: true });
    for (const tab of ["delivery", "cost"]) {
      for (const [width, height] of [[390, 844], [728, 900]]) {
        for (const colorScheme of ["light", "dark"]) {
          const viewport = { width, height };
          const hash = `#analytics${tab === "cost" ? "/cost" : ""}?range=7d&compare=on`;
          const name = `${side}/${tab}-${width}-${colorScheme}.png`;
          const context = await browser.newContext({ viewport, colorScheme, timezoneId: timeZone, locale: "en-US", deviceScaleFactor: 1 });
          try {
            const page = await context.newPage();
            page.setDefaultTimeout(8_000);
            await page.clock.setFixedTime(Date.parse(capturedAt));
            const response = await page.goto(new URL(hash, url).href);
            assert(response?.ok(), "Dashboard failed to load");
            const panel = page.locator(`#analytics-${tab}:visible`);
            await panel.locator(".analytics-multiple").first().waitFor();
            const state = await panel.evaluate(async (panel) => {
              await document.fonts.ready;
              window.scrollTo(0, 0);
              return {
                viewport: { width: innerWidth, height: innerHeight },
                scrollY,
                overflow: document.documentElement.scrollWidth - innerWidth,
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
                hash: location.hash,
                labels: [...panel.querySelectorAll(".kpi-lbl, h2")].map((node) => node.textContent),
              };
            });
            assert.deepEqual(state.viewport, viewport);
            assert.equal(state.scrollY, 0);
            assert.equal(state.overflow, 0);
            assert.equal(state.timeZone, timeZone);
            assert.equal(state.colorScheme, colorScheme);
            assert.equal(state.hash, hash);
            const raw = await page.screenshot({ path: join(output, name), animations: "disabled" });
            captures.push({ side, sourceSha, tab, name, sha256: sha256(raw), ...state });
          } catch (error) {
            errors.push({ name, message: error.message });
          } finally {
            await context.close();
          }
        }
      }
    }
  }
} finally {
  await browser.close();
  await writeFile(join(output, "analytics-capture.json"), JSON.stringify({
    capturedAt, timeZone, fixtureSha256: sha256(fixture), browser: browser.version(), captures, errors,
  }, null, 2));
}
assert.deepEqual(errors, []);
assert.equal(captures.length, 16);
