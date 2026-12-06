// Run with DUHEM_SIDECAR_DIR pointing to the pinned Playwright installation:
// node --test scripts/pwa-gate/update.test.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

import { startPlatformDashboard } from "../../src/platform/dashboard.ts";
import { recordedResponse, validateSanitizedFixture } from "./sanitize-fixture.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = validateSanitizedFixture(JSON.parse(await readFile(join(root, "qa/fixtures/recorded-live-v1.json"), "utf8")));
const { chromium } = await import(pathToFileURL(join(process.env.DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs")).href);
const decisionId = "decision-1";
const decisionPath = "/v1/m4/decisions/" + decisionId + "/resolve";
const draft = "Keep this unsent answer";
const note = "Keep this note until the write succeeds";

async function listen(server, ...address) {
  await new Promise((resolve, reject) => server.once("error", reject).listen(...address, resolve));
  return async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
}

function hold() {
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  return {
    release: release.resolve,
    async pause(value) { arrived.resolve(value); await release.promise; },
    async arrived() {
      return Promise.race([arrived.promise, setTimeout(10_000, null, { ref: false }).then(() => {
        throw new Error("The expected browser request did not arrive");
      })]);
    },
  };
}

async function foreground(page) {
  // Chromium headless does not reliably background a tab. Drive the document's two
  // visibility events while keeping service worker, navigation and requests native.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

async function openApp(browser, origin, hash, run) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    await context.addInitScript(() => {
      sessionStorage.setItem("loads", String(Number(sessionStorage.getItem("loads")) + 1));
      const postMessage = ServiceWorker.prototype.postMessage;
      ServiceWorker.prototype.postMessage = function (message, ...rest) {
        if (message?.type === "APPLY_UPDATE") {
          const states = JSON.parse(sessionStorage.getItem("apply-states") ?? "[]");
          sessionStorage.setItem("apply-states", JSON.stringify([...states, this.state]));
        }
        return postMessage.call(this, message, ...rest);
      };
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin + "/" + hash);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function expectBuild(page, build, version, loads) {
  await page.waitForFunction(({ build, loads }) => (document.body.dataset.testBuild ?? "a") === build
    && Number(sessionStorage.getItem("loads")) === loads, { build, loads });
  assert.deepEqual(await page.evaluate(() => caches.keys()), [version]);
  const applyStates = await page.evaluate(() => JSON.parse(sessionStorage.getItem("apply-states") ?? "[]"));
  assert.deepEqual(applyStates, Array(loads - 1).fill("installed"));
  assert.equal(await page.getByRole("button", { name: /updated.*reload/i }).count(), 0);
}

test("installed dashboard applies safely across two builds at the same origin", { timeout: 90_000 }, async (t) => {
  const directory = await mkdtemp(join(root, ".pwa-update-"));
  const cleanup = [() => rm(directory, { recursive: true, force: true })];
  const write = hold();
  let delayedWorker;
  try {
    const socketPath = join(directory, "api.sock");
    const tokenFile = join(directory, "dashboard-token");
    const bearer = randomBytes(32).toString("hex");
    await writeFile(tokenFile, bearer, { mode: 0o600 });
    const decision = recordedResponse(fixture, "/v1/decisions").find(({ id }) => id === decisionId);
    assert(decision, "The fixture must contain the owner decision used for the test");
    const api = createServer(async (incoming, outgoing) => {
      const path = incoming.url;
      let payload;
      if (incoming.method === "GET") payload = recordedResponse(fixture, path);
      else if (path === "/v1/m4/confirmations") payload = { confirmationToken: "test-confirmation" };
      else if (path === decisionPath) {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        await write.pause(JSON.parse(Buffer.concat(chunks).toString()));
        payload = { ...decision, status: "approved" };
      }
      outgoing.writeHead(payload === undefined ? 404 : 200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify(payload ?? { error: "No recorded response" }));
    });
    cleanup.push(await listen(api, socketPath));

    // Start two actual dashboard servers from distinct shell inputs. Both compute
    // the production cache ID and serve the unmodified service worker template.
    await cp(join(root, "src"), join(directory, "src"), { recursive: true });
    const htmlPath = join(directory, "src/platform/dashboard-v2.html");
    const html = await readFile(htmlPath, "utf8");
    await writeFile(htmlPath, html.replace("<body>", '<body data-test-build="b">'));
    const variant = await import(pathToFileURL(join(directory, "src/platform/dashboard.ts")).href);
    const publicUrl = new URL("https://preview.example.test");
    const options = { publicUrl: publicUrl.origin, tokenFile, socketPath };
    const a = await startPlatformDashboard(options);
    cleanup.push(() => a.close());
    const b = await variant.startPlatformDashboard(options);
    cleanup.push(() => b.close());

    let deployed = a;
    const proxy = createServer(async (incoming, outgoing) => {
      const target = new URL(incoming.url, deployed.url);
      if (target.pathname === "/sw.js" && delayedWorker) await delayedWorker.pause();
      if (outgoing.destroyed) return;
      const headers = { ...incoming.headers, host: publicUrl.host, authorization: "Bearer " + bearer };
      if (headers.origin) headers.origin = publicUrl.origin;
      const upstream = request(target, { method: incoming.method, headers }, (response) => {
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
      });
      outgoing.once("close", () => upstream.destroy());
      upstream.once("error", () => outgoing.destroy());
      incoming.pipe(upstream);
    });
    cleanup.push(await listen(proxy, 0, "127.0.0.1"));
    const origin = "http://127.0.0.1:" + proxy.address().port;
    async function shellVersion(server) {
      deployed = server;
      const response = await fetch(origin + "/sw.js");
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
      const declaration = /const shellCache = "(ostrom-shell-[0-9a-f]{12})";/.exec(await response.text());
      assert(declaration);
      return declaration[1];
    }
    const aVersion = await shellVersion(a);
    const bVersion = await shellVersion(b);
    assert.notEqual(aVersion, bVersion);

    const browser = await chromium.launch();
    cleanup.push(() => browser.close());
    await t.test("clean A → late B → rollback A, with one reload per staged worker", async () => {
      deployed = a;
      await openApp(browser, origin, "#home", async (page) => {
        await expectBuild(page, "a", aVersion, 1);
        deployed = b;
        const pending = delayedWorker = hold();
        try {
          await foreground(page);
          await pending.arrived();
          await expectBuild(page, "a", aVersion, 1);
        } finally {
          delayedWorker = undefined;
          pending.release();
        }
        await expectBuild(page, "b", bVersion, 2);
        deployed = a;
        await foreground(page);
        await expectBuild(page, "a", aVersion, 3);
        console.log(`Late discovery and rollback: ${aVersion} → ${bVersion} → ${aVersion}; one reload per update; old cache gone`);
      });
    });

    await t.test("the waiting build preserves a cleared custom range date until Apply", async () => {
      deployed = a;
      await openApp(browser, origin, "#analytics", async (page) => {
        await expectBuild(page, "a", aVersion, 1);
        await page.locator(".analytics-range-btn").click();
        await page.getByRole("menu", { name: "Analytics time range" }).getByRole("menuitem", { name: "Custom" }).click();
        const from = page.getByLabel("From", { exact: true });
        const through = page.getByLabel("Through", { exact: true });
        const initial = await from.inputValue();
        const lastDay = await through.inputValue();
        assert.match(initial, /^\d{4}-\d{2}-\d{2}$/);
        assert(lastDay > initial);
        await from.fill("");
        await from.blur();
        assert.equal(await from.inputValue(), "");

        deployed = b;
        await page.evaluate(async () => { window.testRegistration = await navigator.serviceWorker.getRegistration(); });
        await foreground(page);
        await page.waitForFunction(() => window.testRegistration.waiting?.state === "installed", null, { timeout: 10_000 });
        assert.equal(await from.inputValue(), "");
        assert.equal(await page.evaluate(() => sessionStorage.getItem("loads")), "1");
        assert.equal(await page.evaluate(() => sessionStorage.getItem("apply-states")), null);

        await from.fill(lastDay);
        await page.getByRole("button", { name: "Apply", exact: true }).click();
        await expectBuild(page, "b", bVersion, 2);
        assert.equal(await from.inputValue(), lastDay);
      });
    });

    await t.test("the waiting build preserves the decision draft and holds through the write", async () => {
      deployed = a;
      await openApp(browser, origin, "#decisions/decision/" + decisionId, async (page) => {
        await expectBuild(page, "a", aVersion, 1);
        await page.getByRole("button", { name: "Reply…" }).click();
        const reply = page.getByRole("textbox", { name: "Reply to decision" });
        await reply.fill(draft);
        await reply.blur();

        deployed = b;
        await page.evaluate(async () => { window.testRegistration = await navigator.serviceWorker.getRegistration(); });
        await foreground(page);
        await page.waitForFunction(() => window.testRegistration.waiting?.state === "installed");
        assert.equal(await reply.inputValue(), draft);
        assert.equal(await page.evaluate(() => sessionStorage.getItem("loads")), "1");
        assert.deepEqual((await page.evaluate(() => caches.keys())).sort(), [aVersion, bVersion].sort());

        await page.getByRole("button", { name: "Send reply" }).click();
        const optionalNote = page.getByRole("textbox", { name: "Optional note" });
        await optionalNote.fill(note);
        try {
          await page.getByRole("button", { name: "Confirm answer" }).click();
          const body = await write.arrived();
          assert.equal(body.answer, draft);
          assert.equal(body.note, note);
          assert.equal(await optionalNote.inputValue(), note);
          assert.equal(await page.evaluate(() => sessionStorage.getItem("loads")), "1");
          assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state), "installed");
        } finally {
          write.release();
        }
        await expectBuild(page, "b", bVersion, 2);
        console.log("The draft and note survived while B waited. The held POST completed before the single automatic reload.");
      });
    });
  } finally {
    delayedWorker?.release();
    write.release();
    for (const close of cleanup.reverse()) await close();
  }
});
