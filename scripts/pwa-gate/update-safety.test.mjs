import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { renderServiceWorker } from "../../src/platform/dashboard.ts";
import { loadDashboardV2 } from "../../src/platform/dashboard-v2-source.ts";
import { recordedResponse, validateSanitizedFixture } from "./sanitize-fixture.mjs";

const playwright = pathToFileURL(join(process.env.DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs"));
const { chromium, webkit } = await import(playwright.href);
const platform = new URL("../../src/platform/", import.meta.url);
const fixture = validateSanitizedFixture(JSON.parse(await readFile(new URL("../../qa/fixtures/recorded-live-v1.json", import.meta.url), "utf8")));
const html = (await loadDashboardV2()).replace('<html lang="en">', '<html lang="en" data-auth="proxy">');
const template = await readFile(new URL("pwa/sw.js", platform), "utf8");
const assets = new Map(await Promise.all([
  ["/manifest.webmanifest", "manifest.webmanifest", "application/manifest+json"],
  ["/apple-touch-icon.png", "apple-touch-icon.png", "image/png"],
  ...["icon-192.png", "icon-512.png", "icon-512-maskable.png"].map((name) => [`/icons/${name}`, name, "image/png"]),
].map(async ([path, name, type]) => [path, [type, await readFile(new URL(`pwa/${name}`, platform))]])));
// Reproduce the updater in tabs that were opened before waiting workers were supported.
const updater = /    if \(!readOnlyPreview && typeof navigator !== "undefined" && "serviceWorker" in navigator\) \{[\s\S]+?(?=  } catch \{\n    \/\/ Installation is optional)/;
assert.match(html, updater);
const legacyHtml = html.replace(updater, `    if (!readOnlyPreview && typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      const reload = byId("shell-reload");
      const worker = navigator.serviceWorker;
      let controller = worker.controller;
      const controlledOnLoad = Boolean(controller);
      const promptReload = () => { if (!sessionEnded) reload.hidden = false; };
      const reloadShell = () => {
        reload.hidden = true;
        location.reload();
      };
      reload.addEventListener("click", reloadShell);
      worker.addEventListener("message", ({ data }) => {
        if (data?.type === "SESSION_ENDED") endSession();
        else if (data?.type === "ostrom-shell-updated" && controlledOnLoad) promptReload();
      });
      worker.addEventListener("controllerchange", () => {
        const previous = controller;
        controller = worker.controller;
        if (previous && controller && controller !== previous) promptReload();
      });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && !reload.hidden && !decisionConfirmationOpen(view)
          && !document.querySelector("dialog[open], .control-confirm")) reloadShell();
      });
      worker.register("/sw.js").then((registration) => {
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") registration.update().catch(() => {});
        });
      }).catch(() => {});
    }
`);
const precache = "  await Promise.allSettled([...shellTypes.keys()].map((path) => fromNetwork(path)));";
assert.ok(template.includes(precache));
const legacyTemplate = template.replace(precache, precache + "\n  await self.skipWaiting();")
  .replace(/^  else if \(event\.data\?\.type === "SKIP_WAITING"\)[\s\S]+?(?=^\}\);$)/m, "");
function makeBuild(name, page = html, serviceWorker = template) {
  const shell = page.replace("<body>", `<body data-test-build="${name}">`);
  return { shell, worker: renderServiceWorker(serviceWorker, [shell, ...Array.from(assets.values(), ([, body]) => body)]) };
}
const initial = makeBuild("initial");
const legacy = makeBuild("legacy", legacyHtml, legacyTemplate);
const updated = makeBuild("updated");
const host = { id: "fixture-host", hostLabel: "QA draft only" };
const pairingStart = { host, challenge: { id: "fixture-challenge", method: "code", instructions: "Enter the host code" } };
const mutations = new Map([
  ["/v1/m4/hosts/pair", pairingStart],
  ["/v1/m4/hosts/pair/start", pairingStart],
  ["/v1/m4/confirmations", { confirmationToken: "fixture-confirmation" }],
  [`/v1/m4/hosts/${host.id}/pair/complete`, { host }],
]);

async function startFixture() {
  let build = initial;
  const server = createServer((incoming, outgoing) => {
    const path = incoming.url;
    if (path === "/") return outgoing.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(build.shell);
    if (path === "/sw.js") return outgoing.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-store" }).end(build.worker.body);
    if (assets.has(path)) {
      const [type, body] = assets.get(path);
      return outgoing.writeHead(200, { "Content-Type": type }).end(body);
    }
    const data = incoming.method === "POST" ? mutations.get(path)
      : incoming.method === "GET" && path.startsWith("/v1/")
        ? path === "/v1/control-model/health" ? null : recordedResponse(fixture, path)
        : undefined;
    if (incoming.method === "POST") incoming.resume();
    outgoing.writeHead(data === undefined ? 404 : 200, {
      "Content-Type": "application/json", "X-Ostrom-Cache-Scope": "a".repeat(24),
    }).end(JSON.stringify(data ?? { error: "No fixture response" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    deploy(next) { build = next; },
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

async function shellPage(context, url, errors) {
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto(url);
  await page.waitForFunction(() => navigator.serviceWorker.controller && document.querySelector("#view").dataset.viewReady);
  await page.evaluate(() => {
    window.testInitialController = navigator.serviceWorker.controller;
    if (!window.testInitialController) throw new Error("Shell lost its initial controller");
  });
  return page;
}

async function shellContext(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "UTC" });
  await context.clock.setFixedTime(new Date(fixture.capturedAt));
  await context.addInitScript(() => {
    sessionStorage.setItem("test-loads", String(Number(sessionStorage.getItem("test-loads")) + 1));
    // Observe before the dashboard can request navigation. Arm only after
    // shellPage sees the original controller, ignoring a delayed first claim.
    const workers = navigator.serviceWorker;
    workers.addEventListener("controllerchange", () => {
      if (!window.testInitialController || workers.controller === window.testInitialController) return;
      sessionStorage.setItem("test-controller-changed", workers.controller ? "1" : "lost");
    }, { capture: true });
  });
  return context;
}

const waitForInstalled = (page) => page.waitForFunction(async () => (await navigator.serviceWorker.ready).waiting?.state === "installed");
const workerVersion = (page, build) => page.waitForFunction((version) => caches.keys().then((keys) => keys.length === 1 && keys[0] === version),
  build.worker.version);
const loads = (page) => page.evaluate(() => sessionStorage.getItem("test-loads"));
const controllerChanged = (page) => page.evaluate(() => sessionStorage.getItem("test-controller-changed"));
const buildName = (page) => page.locator("body").getAttribute("data-test-build");
const updateWorker = (page) => page.evaluate(async () => (await navigator.serviceWorker.ready).update().then(() => undefined));
const previousDay = (value) => new Date(Date.parse(value) - 86_400_000).toISOString().slice(0, 10);

async function foregroundAndReload(page) {
  await Promise.all([page.waitForEvent("domcontentloaded"), page.evaluate(foreground)]);
  await page.waitForFunction(() => document.body.dataset.testBuild === "updated" && document.querySelector("#view").dataset.viewReady);
  assert.equal(await loads(page), "2");
  assert.equal(await controllerChanged(page), "1");
  assert.equal(await page.locator("#shell-reload").isVisible(), false);
  await workerVersion(page, updated);
}

for (const browserType of [chromium, webkit]) {
  test(`${browserType.name()} updates the dashboard shell safely at 390×844`, { timeout: 240_000 }, async (t) => {
    const server = await startFixture();
    t.after(() => server.close());
    const browser = await browserType.launch();
    t.after(() => browser.close());
    for (const flow of ["clean", "dirty-pairing", "dirty-custom-range", "pairing-challenge-empty-cancel",
      "pairing-challenge-empty-complete", "legacy-dirty-pairing", "legacy-dirty-custom-range"]) {
      await t.test(flow, { timeout: 30_000 }, async () => {
        const from = flow.startsWith("legacy-") ? legacy : initial;
        server.deploy(from);
        const context = await shellContext(browser);
        try {
          const errors = [];
          const challenge = flow.startsWith("pairing-challenge-empty-");
          const pairing = challenge || flow.endsWith("dirty-pairing");
          const hash = pairing ? "#control/pairing" : "#analytics?range=custom";
          const page = await shellPage(context, server.origin + "/" + hash, errors);
          await workerVersion(page, from);
          const field = pairing ? page.getByLabel("Label", { exact: true }) : page.locator(".custom-bar input").first();
          const baseline = await field.inputValue();
          if (!pairing) assert.match(baseline, /^\d{4}-\d{2}-\d{2}$/);
          const draft = pairing ? "QA draft only" : previousDay(baseline);
          if (flow !== "clean") await field.fill(draft);
          const code = page.getByLabel("Host code", { exact: true });
          if (challenge) {
            await page.getByLabel("HTTPS endpoint URL").fill("https://fixture.example.test");
            await page.getByLabel("Pairing method").selectOption("code");
            await page.getByRole("button", { name: "Pair machine", exact: true }).click();
            await page.getByRole("button", { name: "Start pairing", exact: true }).click();
            await code.waitFor({ state: "visible" });
            assert.equal(await code.inputValue(), "");
          }

          server.deploy(updated);
          await updateWorker(page);
          await waitForInstalled(page);
          const reload = page.locator("#shell-reload");
          if (from === initial) await reload.waitFor({ state: "visible" });
          assert.ok((await page.evaluate(() => caches.keys())).includes(from.worker.version), "the old cache is available while the update waits");
          assert.equal(await buildName(page), from === legacy ? "legacy" : "initial");
          if (flow !== "clean") {
            assert.equal(await page.evaluate(foreground), from === legacy);
            // The foreground update check can find an installing worker before it finds the waiting worker.
            await waitForInstalled(page);
            assert.equal(await controllerChanged(page), null, "foregrounding did not activate the update");
            assert.equal(await loads(page), "1");
            assert.equal(await buildName(page), from === legacy ? "legacy" : "initial");
            assert.equal(await field.inputValue(), draft);
            if (from === legacy) {
              assert.equal(await reload.isVisible(), false);
              assert.deepEqual(errors, []);
              return;
            }
            if (challenge) {
              assert.equal(await code.isVisible(), true);
              assert.equal(await code.inputValue(), "");
              assert.equal(await code.isEditable(), true);
              if (flow.endsWith("-cancel")) await page.getByRole("button", { name: "Cancel", exact: true }).click();
              else {
                await code.fill("ABCD2345EFGH");
                await page.getByRole("button", { name: "Review approval", exact: true }).click();
                await page.getByRole("button", { name: "Complete pairing", exact: true }).click();
              }
              await code.waitFor({ state: "detached" });
            } else if (pairing) await field.fill("");
            else await page.getByRole("button", { name: "Apply", exact: true }).click();
            assert.equal(await reload.isVisible(), true);
            assert.equal(await buildName(page), "initial");
          }

          await foregroundAndReload(page);
          assert.equal(await field.inputValue(), flow === "dirty-custom-range" ? draft : baseline);
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });
    }

    for (const flow of ["pairing", "custom-range"]) {
      await t.test(`legacy-two-tab-${flow}`, { timeout: 30_000 }, async () => {
        server.deploy(legacy);
        const context = await shellContext(browser);
        try {
          const errors = [];
          const pairing = flow === "pairing";
          const tabA = await shellPage(context, server.origin + (pairing ? "/#control/pairing" : "/#analytics?range=custom"), errors);
          await workerVersion(tabA, legacy);
          const field = pairing ? tabA.getByLabel("Label", { exact: true }) : tabA.getByLabel("From", { exact: true });
          const draft = pairing ? "Keep this label" : previousDay(await field.inputValue());
          await field.fill(draft);

          server.deploy(updated);
          await updateWorker(tabA);
          await waitForInstalled(tabA);
          const tabB = await shellPage(context, server.origin + "/#home", errors);
          assert.equal(await buildName(tabB), "updated");
          const reload = tabB.locator("#shell-reload");
          await reload.waitFor({ state: "visible" });
          await tabB.evaluate(() => {
            navigator.serviceWorker.addEventListener("message", ({ data }) => {
              if (data?.type === "SKIP_WAITING_DEFERRED" && data.manual === false) {
                sessionStorage.setItem("test-activation-deferred", "1");
              }
            });
          });
          await tabB.evaluate(foreground);
          await tabB.waitForFunction(() => sessionStorage.getItem("test-activation-deferred") === "1", null, { timeout: 5000 });
          await waitForInstalled(tabB);
          assert.equal(await loads(tabB), "1");
          assert.equal(await reload.isVisible(), true);
          assert.equal(await controllerChanged(tabB), null);
          assert.equal(await controllerChanged(tabA), null);

          await tabA.evaluate(foreground);
          assert.equal(await loads(tabA), "1");
          assert.equal(await buildName(tabA), "legacy");
          assert.equal(await controllerChanged(tabA), null);
          assert.equal(await field.inputValue(), draft);
          assert.ok((await tabA.evaluate(() => caches.keys())).includes(legacy.worker.version));

          await tabA.close();
          await foregroundAndReload(tabB);
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });
    }

    await t.test("clear-reopen-custom", { timeout: 60_000 }, async () => {
      for (const [surface, menuId] of [["analytics", "analytics-mobile-ranges"], ["factory", "factory-range-menu"]]) {
        server.deploy(initial);
        const context = await shellContext(browser);
        try {
          const errors = [];
          const page = await shellPage(context, `${server.origin}/#${surface}?range=custom`, errors);
          await workerVersion(page, initial);
          const field = page.getByLabel("From", { exact: true });
          const baseline = await field.inputValue();
          const applied = previousDay(baseline);
          await field.fill(applied);
          await page.getByRole("button", { name: "Apply", exact: true }).click();
          assert.match(page.url(), new RegExp(`from=${applied}`));
          await field.fill(baseline);
          const trigger = page.locator(`[aria-controls="${menuId}"]`);
          const menu = page.locator(`#${menuId}`);
          await trigger.click();
          await menu.getByRole("menuitem", { name: surface === "analytics" ? "Clear range" : "Clear", exact: true }).click();
          await field.waitFor({ state: "hidden" });
          await trigger.click();
          await menu.getByRole("menuitem", { name: "Custom", exact: true }).click();
          await field.waitFor({ state: "visible" });
          assert.equal(await field.inputValue(), applied);
          assert.equal(await field.evaluate((input) => input.defaultValue), applied);

          server.deploy(updated);
          await updateWorker(page);
          await waitForInstalled(page);
          await page.locator("#shell-reload").waitFor({ state: "visible" });
          await foregroundAndReload(page);
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      }
    });
  });
}
