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

test("installed dashboard applies safely across two builds at the same origin", { timeout: 210_000 }, async (t) => {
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
    const host = { ...recordedResponse(fixture, "/v1/m4/hosts").hosts[0], status: "reachable",
      accessCeiling: "approval-required", capabilities: ["send", "queue", "start", "stop", "interrupt", "unlink"] };
    const session = { hostId: host.id, sessionId: "draft-session", title: "Before refresh", driver: "codex",
      runtimeCeiling: "approval-required", capabilities: host.capabilities };
    const other = { ...session, sessionId: "other", title: "Other session" };
    const target = { ...host, id: "replacement", transport: "outbound_connector", status: "unlinked" };
    const replacement = { ...host, id: "host-2", hostLabel: "Second host" };
    let hosts = [host, target];
    let catalogFailure;
    let sendAck;
    let actionAck;
    let actionStatus;
    let savedDays = 14;
    const firstPair = hold();
    let sessions = [session];
    let pairings = [];
    let starts = 0;
    const sent = [];
    const api = createServer(async (incoming, outgoing) => {
      const path = incoming.url;
      let payload;
      if (path === catalogFailure) {
        outgoing.writeHead(503, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ error: "Unavailable" }));
        return;
      }
      if (path === "/v1/m4/settings") {
        if (incoming.method === "POST") {
          const chunks = [];
          for await (const chunk of incoming) chunks.push(chunk);
          const { credentialTtlDays } = JSON.parse(Buffer.concat(chunks).toString());
          await actionAck?.pause(credentialTtlDays);
          if ((actionStatus ?? 200) === 200) savedDays = credentialTtlDays;
        }
        payload = { ...recordedResponse(fixture, path), credentialTtlDays: savedDays };
      }
      else if (path === "/v1/m4/hosts") payload = { hosts };
      else if (path === "/v1/m4/hosts/host-2/sessions") payload = { sessions: [{ ...other, hostId: replacement.id }] };
      else if (path === "/v1/m4/hosts/" + host.id + "/sessions") payload = { sessions };
      else if (path === "/v1/m4/hosts/" + host.id + "/projects") payload = { projects: [{ id: "project", title: "Project" }] };
      else if (path === "/v1/m4/hosts/" + host.id + "/models") payload = { providers: [{ driverKind: "codex",
        providerInstanceId: "codex", models: [{ id: "model" }] }] };
      else if (path === "/v1/m4/connector-pairings") payload = { pairings };
      else if (path === "/v1/m4/hosts/pair/start" && incoming.method === "POST") {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const { hostLabel, endpointUrl, method } = JSON.parse(Buffer.concat(chunks).toString());
        if (hostLabel === "Machine A") await firstPair.pause();
        payload = { host: { id: hostLabel, hostLabel, endpointUrl }, challenge: { id: hostLabel, method, instructions: "Enter code" } };
      }
      else if (path === "/v1/m4/sessions/start" && incoming.method === "POST") {
        starts++;
        if (actionAck) {
          const chunks = [];
          for await (const chunk of incoming) chunks.push(chunk);
          await actionAck.pause(JSON.parse(Buffer.concat(chunks).toString()).prompt);
        }
        sessions = [session, other];
        payload = { session: other };
      }
      else if (path === "/v1/m4/sessions/send" && incoming.method === "POST") {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        sent.push(JSON.parse(Buffer.concat(chunks).toString()));
        if (sendAck) await sendAck.pause();
        payload = {};
      } else if (incoming.method === "GET") payload = recordedResponse(fixture, path);
      else if (path === "/v1/m4/confirmations") payload = { confirmationToken: "test-confirmation" };
      else if (path === decisionPath) {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        await write.pause(JSON.parse(Buffer.concat(chunks).toString()));
        payload = { ...decision, status: "approved" };
      }
      const actionPost = incoming.method === "POST" && ["/v1/m4/settings", "/v1/m4/sessions/start"].includes(path);
      outgoing.writeHead(payload === undefined ? 404 : actionPost ? actionStatus ?? 200 : 200, { "Content-Type": "application/json" });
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

    for (const resolve of ["send", "clear"]) {
      await t.test("a foreground session redraw preserves a draft until " + resolve, async () => {
        deployed = a;
        session.title = "Before refresh";
        await openApp(browser, origin, "#control/threads", async (page) => {
          const message = page.getByLabel("Message", { exact: true });
          const mode = page.getByLabel("Delivery mode");
          await message.fill(draft);
          await mode.selectOption("queue");
          await mode.blur();
          deployed = b;
          await page.evaluate(async () => {
            window.testRegistration = await navigator.serviceWorker.getRegistration();
            await window.testRegistration.update();
          });
          await page.waitForFunction(() => window.testRegistration.waiting?.state === "installed");
          if (resolve === "clear") {
            await message.focus();
            await message.evaluate(field => field.setSelectionRange(2, 6, "backward"));
          }
          session.title = "After refresh";
          // The dashboard throttles foreground refreshes to one every five seconds.
          await setTimeout(5100);
          await foreground(page);
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await page.getByRole("heading", { name: session.title }).waitFor();
          assert.equal(await message.inputValue(), draft);
          assert.equal(await mode.inputValue(), "queue");
          assert.equal(await page.evaluate(() => sessionStorage.getItem("loads")), "1");
          assert.equal(await page.evaluate(() => window.testRegistration.waiting?.state), "installed");
          if (resolve === "clear") assert.deepEqual(await message.evaluate(field =>
            [field === document.activeElement, field.selectionStart, field.selectionEnd, field.selectionDirection]),
          [true, 2, 6, "backward"]);
          const send = page.getByRole("button", { name: "Send message", exact: true });
          await send.click();
          await page.getByRole("button", { name: "Cancel" }).click();
          assert.equal(await message.inputValue(), draft);
          if (resolve === "send") {
            await send.click();
            await page.locator(".control-confirm").getByRole("button", { name: "Send message" }).click();
          } else {
            await mode.selectOption("auto");
            await message.fill("");
            await message.blur();
          }
          await expectBuild(page, "b", bVersion, 2);
          if (resolve === "send") {
            assert.equal(sent.length, 1);
            assert.equal(sent[0].message, draft);
            assert.equal(sent[0].mode, "queue");
          }
        });
      });
    }

    async function stage(page) {
      deployed = b;
      await page.evaluate(async () => {
        window.testRegistration = await navigator.serviceWorker.getRegistration();
        await window.testRegistration.update();
      });
      await page.waitForFunction(() => window.testRegistration.waiting?.state === "installed");
    }
    async function refresh(page) {
      await setTimeout(5100);
      await foreground(page);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    }

    await t.test("starting a thread keeps the previous session draft until sent", async () => {
      deployed = a;
      await openApp(browser, origin, "#control/threads", async (page) => {
        const message = page.getByLabel("Message", { exact: true });
        await message.fill(draft);
        await message.blur();
        await stage(page);
        const submissions = sent.length;
        await page.getByRole("button", { name: "Start thread", exact: true }).click();
        await page.locator(".control-confirm").getByRole("button", { name: "Start thread" }).click();
        await page.getByRole("heading", { name: other.title }).waitFor();
        assert.equal(await page.evaluate(() => sessionStorage.getItem("loads")), "1");
        await page.getByRole("button", { name: session.title }).click();
        assert.equal(await message.inputValue(), draft);
        await page.getByRole("button", { name: "Send message" }).click();
        await page.locator(".control-confirm").getByRole("button", { name: "Send message" }).click();
        await expectBuild(page, "b", bVersion, 2);
        assert.equal(starts, 1);
        assert.deepEqual(sent.slice(submissions).map(({ message }) => message), [draft]);
      });
    });

    for (const action of ["Save expiry cap", "Start thread"]) {
      for (const outcome of ["saved", "newer edit", "failed"]) {
        await t.test(`detached ${action} with a waiting update: ${outcome}`, async () => {
          const save = action === "Save expiry cap";
          deployed = a;
          savedDays = 14;
          sessions = [session, other];
          const previousStarts = starts;
          const path = save ? "/v1/m4/settings" : "/v1/m4/sessions/start";
          actionAck = hold();
          actionStatus = outcome === "failed" ? 500 : 200;
          try {
            await openApp(browser, origin, save ? "#control/pairing" : "#control/threads", async (page) => {
              const field = page.getByLabel(save ? "Credential expiry cap (days)" : "Initial message (optional)");
              const submitted = save ? "30" : "Submitted prompt";
              const newer = save ? "45" : "Newer prompt";
              if (save) assert.equal(await field.inputValue(), "14");
              else await page.getByRole("button", { name: other.title }).click();
              await field.fill(submitted);
              await field.blur();
              await stage(page);
              const button = { name: action, exact: true };
              await page.getByRole("button", button).click();
              await page.locator(".control-confirm").getByRole("button", button).click();
              assert.equal(await actionAck.arrived(), save ? 30 : submitted);
              if (save) await page.getByRole("button", { name: "Unlink host" }).first().click();
              else await page.getByRole("button", { name: session.title }).click();
              if (outcome === "newer edit") await field.fill(newer);
              // Hold navigation until the response has run through the app callback.
              await field.focus();
              await page.evaluate(path => {
                const json = Response.prototype.json;
                Response.prototype.json = async function () {
                  const data = await json.call(this);
                  if (new URL(this.url).pathname === path) setTimeout(() => { window.actionConsumed = true; }, 0);
                  return data;
                };
              }, path);
              const response = page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === "POST");
              actionAck.release();
              assert.equal((await response).status(), actionStatus);
              await page.waitForFunction(() => window.actionConsumed);
              if (save) await page.getByRole("button", { name: "Cancel" }).click();
              else {
                assert.equal(starts, previousStarts + 1);
                assert.equal(await page.getByRole("button", { name: session.title }).getAttribute("aria-pressed"), "true");
              }
              await field.blur();
              if (outcome === "saved") {
                await expectBuild(page, "b", bVersion, 2);
                if (save) assert.equal(await field.inputValue(), "30");
              } else {
                await refresh(page);
                assert.equal(await field.inputValue(), outcome === "newer edit" ? newer : submitted);
                assert.equal(await page.evaluate(() => window.testRegistration.waiting?.state), "installed");
                assert.equal(await page.evaluate(() => sessionStorage.getItem("loads")), "1");
              }
            });
          } finally {
            actionAck.release();
            actionAck = undefined;
            actionStatus = undefined;
          }
        });
      }
    }

    const label = "Credential expiry cap (days)";
    async function saveCap(tab, value) {
      await tab.getByLabel(label).fill(value);
      const save = { name: "Save expiry cap", exact: true };
      await tab.getByRole("button", save).click();
      await tab.locator(".control-confirm").getByRole("button", save).click();
      await tab.getByText(`Current cap · ${value} days`, { exact: true }).waitFor();
    }

    for (const edit of ["reverted edit", "selected preset", "discard after save"]) {
      await t.test(`refresh adopts another tab's cap after a ${edit}`, async () => {
        deployed = a;
        savedDays = 14;
        await openApp(browser, origin, "#control/pairing", async (page) => {
          const days = page.getByLabel(label);
          if (edit === "selected preset") {
            await page.getByRole("button", { name: "14d", exact: true }).click();
          } else if (edit === "reverted edit") {
            await days.fill("30");
            await days.fill("14");
          } else {
            await saveCap(page, "30");
            await days.fill("20");
            await days.fill("30");
          }
          // Keep A installed until we inspect the refreshed input in the old shell.
          await page.getByRole("button", { name: "Unlink host" }).first().click();
          const writer = await page.context().newPage();
          await writer.goto(origin + "/#control/pairing");
          await saveCap(writer, "7");
          await writer.close();
          await stage(page);
          await refresh(page);
          await page.getByText("Current cap · 7 days", { exact: true }).waitFor();
          assert.equal(await days.inputValue(), "7");
          assert.equal(await page.evaluate(() => window.testRegistration.waiting?.state), "installed");
          await page.getByRole("button", { name: "Cancel" }).click();
          await expectBuild(page, "b", bVersion, 2);
        });
      });
    }

    await t.test("refresh preserves an edit made during a retried cap save", async () => {
      deployed = a;
      savedDays = 14;
      const retry = hold();
      try {
        await openApp(browser, origin, "#control/pairing", async (page) => {
          // Keep the other writer independent of the installed app’s update lifecycle.
          const writer = await browser.newPage({ serviceWorkers: "block" });
          await writer.goto(origin + "/#control/pairing");
          const field = page.getByLabel(label);
          const save = { name: "Save expiry cap", exact: true };
          const confirm = page.locator(".control-confirm").getByRole("button", save);
          assert.equal(await field.inputValue(), "14");
          await field.fill("30");
          await stage(page);
          await page.getByRole("button", save).click();
          actionStatus = 500;
          const failed = page.waitForResponse(r => new URL(r.url()).pathname === "/v1/m4/settings" && r.request().method() === "POST");
          await confirm.click();
          assert.equal((await failed).status(), 500);
          actionStatus = 200;
          actionAck = retry;
          await confirm.click();
          assert.equal(await retry.arrived(), 30);
          actionAck = undefined; // Only the retry is held. The second tab can save normally.
          await field.fill("14");
          await saveCap(writer, "7");
          await writer.close();
          await refresh(page);
          await page.getByText("Current cap · 7 days", { exact: true }).waitFor();
          assert.equal(await field.inputValue(), "14");
          retry.release();
          await page.getByText("Current cap · 30 days", { exact: true }).waitFor();
          await field.blur();
          assert.equal(await field.inputValue(), "14");
          assert.equal(await field.evaluate(input => input.defaultValue), "30");
          assert.equal(await page.evaluate(() => window.testRegistration.waiting?.state), "installed");
          await field.fill("30");
          await field.blur();
          await expectBuild(page, "b", bVersion, 2);
        });
      } finally {
        retry.release();
        actionAck = undefined;
        actionStatus = undefined;
      }
    });

    for (const timing of ["before", "after"]) {
      for (const resolution of ["apply", "discard"]) {
        await t.test(`edit back to 14 ${timing} cap acknowledgment, then ${resolution}`, async () => {
          deployed = a;
          savedDays = 14;
          actionAck = hold();
          actionStatus = 200;
          try {
            await openApp(browser, origin, "#control/pairing", async (page) => {
              const field = page.getByLabel("Credential expiry cap (days)");
              const save = { name: "Save expiry cap", exact: true };
              async function submit() {
                await page.getByRole("button", save).click();
                await page.locator(".control-confirm").getByRole("button", save).click();
              }
              assert.equal(await field.inputValue(), "14");
              await field.fill("30");
              await stage(page);
              await submit();
              assert.equal(await actionAck.arrived(), 30);
              await page.getByRole("button", { name: "Unlink host" }).first().click();
              if (timing === "before") await field.fill("14");
              actionAck.release();
              await refresh(page);
              await page.getByText("Current cap · 30 days", { exact: true }).waitFor();
              if (timing === "after") {
                assert.equal(await field.inputValue(), "30");
                await field.fill("14");
              }
              await page.getByRole("button", { name: "Cancel" }).click();
              await field.blur();
              await refresh(page);
              assert.equal(await field.inputValue(), "14");
              assert.equal(await page.evaluate(() => window.testRegistration.waiting?.state), "installed");
              assert.equal(await page.evaluate(() => sessionStorage.getItem("loads")), "1");
              if (resolution === "apply") {
                actionAck = hold();
                await submit();
                assert.equal(await actionAck.arrived(), 14);
                actionAck.release();
              } else {
                await field.fill("30");
                await field.blur();
              }
              await expectBuild(page, "b", bVersion, 2);
              assert.equal(savedDays, resolution === "apply" ? 14 : 30);
              assert.equal(await field.inputValue(), String(savedDays));
            });
          } finally {
            actionAck.release();
            actionAck = undefined;
            actionStatus = undefined;
          }
        });
      }
    }

    for (const edited of [false, true]) {
      await t.test("a detached Send acknowledgment " + (edited ? "preserves a subsequent edit" : "releases the submitted draft"), async () => {
        deployed = a;
        sessions = [session, other];
        const count = sent.length;
        sendAck = hold();
        try {
          await openApp(browser, origin, "#control/threads", async (page) => {
            const message = page.getByLabel("Message", { exact: true });
            await message.fill(draft);
            await message.blur();
            await stage(page);
            const send = { name: "Send message", exact: true };
            await page.getByRole("button", send).click();
            await page.locator(".control-confirm").getByRole("button", send).click();
            await sendAck.arrived();
            await page.getByRole("button", { name: other.title }).click();
            if (edited) {
              await page.getByRole("button", { name: session.title }).click();
              await message.fill("Newer draft");
              await message.blur();
            }
            const response = page.waitForResponse(r => r.url().endsWith("/sessions/send"));
            sendAck.release();
            assert.equal((await response).status(), 200);
            if (edited) {
              await page.getByRole("button", { name: other.title }).click();
              await page.getByRole("button", { name: session.title }).click();
              assert.equal(await message.inputValue(), "Newer draft");
              assert.equal(await page.evaluate(() => window.testRegistration.waiting?.state), "installed");
            } else {
              await expectBuild(page, "b", bVersion, 2);
              await page.getByRole("button", { name: session.title }).click();
              assert.equal(await message.inputValue(), "");
            }
            assert.deepEqual(sent.slice(count).map(send => send.message), [draft]);
          });
        } finally {
          sendAck.release();
          sendAck = undefined;
        }
      });
    }

    for (const outcome of ["unlinked", "omitted", "hosts 503", "sessions 503"]) {
      await t.test("a waiting update handles a host catalog refresh with " + outcome, async () => {
        deployed = a;
        sessions = [session];
        try {
          await openApp(browser, origin, "#control/threads", async (page) => {
            const message = page.getByLabel("Message", { exact: true });
            await message.fill(draft);
            await message.blur();
            await stage(page);
            if (outcome === "unlinked") hosts = [{ ...host, status: "unlinked" }];
            else if (outcome === "omitted") hosts = [replacement];
            else catalogFailure = outcome === "hosts 503" ? "/v1/m4/hosts" : "/v1/m4/hosts/" + host.id + "/sessions";
            const failed = catalogFailure && page.waitForResponse(r => new URL(r.url()).pathname === catalogFailure && r.status() === 503);
            await refresh(page);
            if (failed) {
              await failed;
              catalogFailure = undefined;
              await refresh(page);
              assert.equal(await message.inputValue(), draft);
              assert.equal(await page.evaluate(() => window.testRegistration.waiting?.state), "installed");
              assert.equal(await page.evaluate(() => sessionStorage.getItem("loads")), "1");
            } else {
              await expectBuild(page, "b", bVersion, 2);
              if (outcome === "unlinked") {
                await page.getByText("Pair a reachable host to make changes.", { exact: true }).first().waitFor();
                assert.equal(await message.count(), 0);
              } else {
                await page.getByRole("heading", { name: other.title }).waitFor();
                assert.equal(await page.locator("#control-live-filters select").inputValue(), replacement.id);
                assert.equal(await message.inputValue(), "");
              }
            }
          });
        } finally {
          hosts = [host, target];
          catalogFailure = undefined;
        }
      });
    }

    await t.test("removing the selected session releases its draft", async () => {
      deployed = a;
      await openApp(browser, origin, "#control/threads", async (page) => {
        const message = page.getByLabel("Message", { exact: true });
        await message.fill(draft);
        await message.blur();
        await stage(page);
        sessions = [other];
        await refresh(page);
        await expectBuild(page, "b", bVersion, 2);
        await page.getByRole("heading", { name: other.title }).waitFor();
        assert.equal(await message.inputValue(), "");
      });
    });

    await t.test("replacing Stop and cancelling Interrupt releases the edited reason", async () => {
      deployed = a;
      await openApp(browser, origin, "#control/threads", async (page) => {
        await page.getByRole("button", { name: "Stop", exact: true }).click();
        await page.getByLabel("Reason required").fill("Stop this session");
        await stage(page);
        await page.getByRole("button", { name: "Interrupt", exact: true }).click();
        await page.getByRole("heading", { name: "Confirm interrupt" }).waitFor();
        await page.getByRole("button", { name: "Cancel" }).click();
        await expectBuild(page, "b", bVersion, 2);
        assert.equal(await page.locator(".control-confirm").count(), 0);
      });
    });

    await t.test("a late pairing response preserves the newer machine's challenge", async () => {
      deployed = a;
      try {
        await openApp(browser, origin, "#control/pairing", async (page) => {
          // Observe the next task after the app consumes A's JSON so the assertion
          // runs after the confirmation callback, including when it does nothing.
          await page.evaluate(() => {
            const json = Response.prototype.json;
            Response.prototype.json = async function () {
              const data = await json.call(this);
              if (this.url.endsWith("/hosts/pair/start") && data.host.hostLabel === "Machine A") {
                window.setTimeout(() => { window.firstPairConsumed = true; }, 0);
              }
              return data;
            };
          });
          async function start(machine) {
            await page.getByLabel("Label", { exact: true }).fill("Machine " + machine);
            await page.getByLabel("HTTPS endpoint URL").fill("https://" + machine.toLowerCase() + ".example.test");
            await page.getByLabel("Pairing method").selectOption("code");
            await page.getByRole("button", { name: "Pair machine" }).click();
            await page.getByRole("button", { name: "Start pairing" }).click();
          }
          await start("A");
          await firstPair.arrived();
          await start("B");
          const challenge = page.getByText("Machine B · Enter code", { exact: true });
          await challenge.waitFor();
          firstPair.release();
          await page.waitForFunction(() => window.firstPairConsumed);
          assert.equal(await challenge.isVisible(), true);
          assert.equal(await page.getByText("Machine A · Enter code", { exact: true }).count(), 0);
        });
      } finally {
        firstPair.release();
      }
    });

    await t.test("a pairing redraw restores the selection until the request disappears", async () => {
      deployed = a;
      pairings = [{ userCode: "TEST", hostLabel: "Pending", connectorKind: target.connectorKind, detectedTools: [],
        keyFingerprint: "fingerprint", expiresAt: new Date(Date.now() + 120000).toISOString() }];
      await openApp(browser, origin, "#control/pairing", async (page) => {
        const select = page.getByLabel("Pair with");
        await select.selectOption(target.id);
        await select.blur();
        await stage(page);
        pairings[0].hostLabel = "Updated pending";
        await refresh(page);
        await page.getByText("Self-reported label: Updated pending").waitFor();
        assert.equal(await select.inputValue(), target.id);
        pairings = [];
        await refresh(page);
        await expectBuild(page, "b", bVersion, 2);
        await page.getByText(/No pending host connectors/).waitFor();
        assert.equal(await select.count(), 0);
      });
    });

    await t.test("a second tab activates B while the dirty tab waits for navigation", async () => {
      deployed = a;
      await openApp(browser, origin, "#control/threads", async (page) => {
        const message = page.getByLabel("Message", { exact: true });
        await message.fill(draft);
        await message.blur();
        const other = await page.context().newPage();
        await other.goto(origin + "/#home");
        await expectBuild(other, "a", aVersion, 1);
        deployed = b;
        await foreground(other);
        await expectBuild(other, "b", bVersion, 2);
        assert.equal(await message.inputValue(), draft);
        assert.equal(await page.evaluate(() => sessionStorage.getItem("loads")), "1");
        await page.evaluate(() => { location.hash = "#home"; });
        await page.waitForFunction(() => document.body.dataset.testBuild === "b" && sessionStorage.getItem("loads") === "2");
        assert.equal(await page.evaluate(() => sessionStorage.getItem("apply-states")), null);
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
