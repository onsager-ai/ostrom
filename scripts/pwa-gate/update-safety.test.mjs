import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { renderServiceWorker } from "../../src/platform/dashboard.ts";
import { recordedResponse, validateSanitizedFixture } from "./sanitize-fixture.mjs";

const playwright = pathToFileURL(join(process.env.DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs"));
const { chromium, webkit } = await import(playwright.href);
const platform = new URL("../../src/platform/", import.meta.url);
const fixture = validateSanitizedFixture(JSON.parse(await readFile(new URL("../../qa/fixtures/recorded-live-v1.json", import.meta.url), "utf8")));
const html = (await readFile(new URL("dashboard-v2.html", platform), "utf8")).replace('<html lang="en">', '<html lang="en" data-auth="proxy">');
const template = await readFile(new URL("pwa/sw.js", platform));
const assets = new Map(await Promise.all([
  ["/manifest.webmanifest", "manifest.webmanifest", "application/manifest+json"],
  ["/apple-touch-icon.png", "apple-touch-icon.png", "image/png"],
  ...["icon-192.png", "icon-512.png", "icon-512-maskable.png"].map((name) => [`/icons/${name}`, name, "image/png"]),
].map(async ([path, name, type]) => [path, [type, await readFile(new URL(`pwa/${name}`, platform))]])));
const builds = ["initial", "updated"].map((name) => {
  const shell = html.replace("<body>", `<body data-test-build="${name}">`);
  return { shell, worker: renderServiceWorker(template, [shell, ...Array.from(assets.values(), ([, body]) => body)]) };
});

async function startFixture() {
  let build = builds[0];
  const server = createServer((incoming, outgoing) => {
    const path = incoming.url;
    if (path === "/") return outgoing.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(build.shell);
    if (path === "/sw.js") return outgoing.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-store" }).end(build.worker.body);
    if (assets.has(path)) {
      const [type, body] = assets.get(path);
      return outgoing.writeHead(200, { "Content-Type": type }).end(body);
    }
    const data = incoming.method === "GET" && path.startsWith("/v1/") ? recordedResponse(fixture, path) : undefined;
    outgoing.writeHead(data === undefined ? 404 : 200, {
      "Content-Type": "application/json", "X-Ostrom-Cache-Scope": "a".repeat(24),
    }).end(JSON.stringify(data ?? { error: "No fixture response" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    deploy(index) { build = builds[index]; },
    close() { return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); },
  };
}

function foreground() {
  // Headless tabs do not reliably background. Only the visibility signals are synthetic.
  for (const state of ["hidden", "visible"]) {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  }
  delete document.visibilityState;
  return document.querySelector("#shell-reload").hidden;
}

for (const browserType of [chromium, webkit]) {
  test(`${browserType.name()} updates the dashboard shell safely at 390×844`, { timeout: 120_000 }, async (t) => {
    const server = await startFixture();
    t.after(() => server.close());
    const browser = await browserType.launch();
    t.after(() => browser.close());
    for (const flow of ["clean", "dirty-pairing", "dirty-custom-range"]) {
      await t.test(flow, { timeout: 30_000 }, async () => {
        server.deploy(0);
        const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "UTC" });
        try {
          await context.addInitScript(() => {
            sessionStorage.setItem("test-loads", String(Number(sessionStorage.getItem("test-loads")) + 1));
          });
          const page = await context.newPage();
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.message));
          page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
          await page.clock.setFixedTime(new Date(fixture.capturedAt));
          const pairing = flow === "dirty-pairing";
          const hash = pairing ? "#control/pairing" : "#analytics?range=custom";
          await page.goto(server.origin + "/" + hash);
          await page.waitForFunction(() => navigator.serviceWorker.controller && document.querySelector("#view").dataset.viewReady);
          const workerVersion = (index) => page.waitForFunction((version) => caches.keys().then((keys) => keys.length === 1 && keys[0] === version),
            builds[index].worker.version);
          await workerVersion(0);
          const field = pairing ? page.getByLabel("Label", { exact: true }) : page.locator(".custom-bar input").first();
          const baseline = await field.inputValue();
          if (!pairing) assert.match(baseline, /^\d{4}-\d{2}-\d{2}$/);
          const draft = pairing ? "QA draft only" : new Date(Date.parse(baseline) - 86_400_000).toISOString().slice(0, 10);
          if (flow !== "clean") await field.fill(draft);

          server.deploy(1);
          await page.evaluate(async () => (await navigator.serviceWorker.ready).update().then(() => undefined));
          const reload = page.locator("#shell-reload");
          await reload.waitFor({ state: "visible" });
          await workerVersion(1);
          assert.equal(await page.locator("body").getAttribute("data-test-build"), "initial");
          if (flow !== "clean") {
            assert.equal(await page.evaluate(foreground), false, "foregrounding leaves the manual reload available");
            assert.equal(await field.inputValue(), draft);
            if (pairing) await field.fill("");
            else await page.getByRole("button", { name: "Apply", exact: true }).click();
            assert.equal(await field.inputValue(), pairing ? baseline : draft);
            assert.equal(await reload.isVisible(), true);
            assert.equal(await page.locator("body").getAttribute("data-test-build"), "initial");
          }

          await Promise.all([page.waitForEvent("domcontentloaded"), page.evaluate(foreground)]);
          await page.waitForFunction(() => document.body.dataset.testBuild === "updated" && document.querySelector("#view").dataset.viewReady);
          assert.equal(await page.evaluate(() => sessionStorage.getItem("test-loads")), "2");
          assert.equal(await reload.isVisible(), false);
          assert.equal(await field.inputValue(), flow === "dirty-custom-range" ? draft : baseline);
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });
    }
  });
}
