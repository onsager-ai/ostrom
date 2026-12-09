import assert from "node:assert/strict";
import { test } from "node:test";

import { captureJourney } from "./journeys.mjs";

const crash = "page.goto: WebKit encountered an internal error";
const viewport = { width: 430, height: 932 };
const now = new Date("2026-12-01T04:00:00Z");
const app = new URL("http://127.0.0.1:8080");
const home = new URL("#home", app).href;
const detail = new URL("#lane/release-engineering", app).href;

async function run({
  browserName = "webkit", name = "navigation-rule", navigationErrors = [],
  check = async (_page, { goto }) => {
    await goto("about:blank");
    await goto(detail);
  },
} = {}) {
  const contexts = [];
  const navigations = [];
  let closed = 0;
  const browser = {
    browserType: () => ({ name: () => browserName }),
    newContext: async (options) => {
      contexts.push(options);
      return {
        newPage: async () => ({
          clock: { setFixedTime: async (time) => assert.equal(time, now) },
          setDefaultTimeout() {},
          on() {},
          off() {},
          goto: async (url) => {
            const error = navigationErrors[navigations.length];
            navigations.push(url);
            if (error) throw error;
            return { ok: () => true };
          },
          waitForURL: async () => {},
          locator: () => ({ waitFor: async () => {} }),
          url: () => home,
          isClosed: () => false,
          screenshot: async () => {},
        }),
        close: async () => { closed++; },
      };
    },
  };
  const result = await captureJourney(browser, app, "/evidence", {
    name, hash: "#home", check,
    options: { colorScheme: "dark", serviceWorkers: "block" },
  }, { viewport, day: "2026-12-01", now, timeZone: "Asia/Shanghai", phone: true });
  assert.equal(closed, 1);
  assert.deepEqual(contexts, [{
    viewport, hasTouch: false, timezoneId: "Asia/Shanghai", locale: "en-US", baseURL: app.origin,
    colorScheme: "dark", serviceWorkers: "block",
  }]);
  return { result, navigations };
}

const crashOnNavigation = (callLog) => new Error(crash + "\nCall log:\n  " + callLog);

test("a WebKit crash at the direct navigation-rule goto retries only that navigation", async () => {
  const { result, navigations } = await run({ navigationErrors: [null, null, crashOnNavigation("first URL")] });
  assert.deepEqual(navigations, [home, "about:blank", detail, detail]);
  assert.equal(result.status, "passed");
  assert.equal(result.navigationRetry.status, "infrastructure-failure");
  assert.match(result.navigationRetry.error, /first URL/);
});

test("two WebKit crashes at the direct goto fail as infrastructure", async () => {
  const { result, navigations } = await run({
    navigationErrors: [null, null, crashOnNavigation("first URL"), crashOnNavigation("retry URL")],
  });
  assert.deepEqual(navigations, [home, "about:blank", detail, detail]);
  assert.equal(result.status, "infrastructure-failure");
  assert.equal(result.navigationRetry.status, result.status);
  assert.match(result.navigationRetry.error, /first URL/);
  assert.match(result.error, /retry URL/);
  assert.equal(result.screenshot, "journeys/webkit/navigation-rule-430.png");
});

test("an assertion after a recovered navigation remains a product failure", async () => {
  const { result, navigations } = await run({
    navigationErrors: [null, crashOnNavigation("first URL")],
    check: async (_page, { goto }) => {
      await goto(detail);
      assert.fail(crash);
    },
  });
  assert.deepEqual(navigations, [home, detail, detail]);
  assert.equal(result.status, "product-failure");
  assert.equal(result.navigationRetry.status, "infrastructure-failure");
  assert.equal(result.error, crash);
});

test("an ordinary goto error in another WebKit journey does not retry", async () => {
  const { result, navigations } = await run({
    name: "alerts-clearance",
    navigationErrors: [null, new Error("page.goto: net::ERR_CONNECTION_REFUSED")],
    check: (_page, { goto }) => goto("/#decisions"),
  });
  assert.deepEqual(navigations, [home, "/#decisions"]);
  assert.equal(result.status, "product-failure");
  assert.equal(result.navigationRetry, undefined);
});

test("a lookalike error outside goto does not retry", async () => {
  const { result, navigations } = await run({
    name: "alerts-clearance",
    check: () => { throw crashOnNavigation("callback error"); },
  });
  assert.deepEqual(navigations, [home]);
  assert.equal(result.status, "product-failure");
  assert.equal(result.navigationRetry, undefined);
});

test("the same goto error in Chromium does not retry", async () => {
  const { result, navigations } = await run({
    browserName: "chromium",
    navigationErrors: [null, null, crashOnNavigation("first URL")],
  });
  assert.deepEqual(navigations, [home, "about:blank", detail]);
  assert.equal(result.status, "product-failure");
  assert.equal(result.navigationRetry, undefined);
});
