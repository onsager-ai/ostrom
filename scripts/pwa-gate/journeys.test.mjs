import assert from "node:assert/strict";
import { test } from "node:test";

import { captureJourney } from "./journeys.mjs";

const crash = "page.goto: WebKit encountered an internal error";
const viewport = { width: 430, height: 932 };
const now = new Date("2026-12-01T04:00:00Z");
const app = new URL("http://127.0.0.1:8080");

async function run(browserName, checks) {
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
            navigations.push(url);
            return { ok: () => true };
          },
          waitForURL: async () => {},
          locator: () => ({ waitFor: async () => {} }),
          url: () => new URL("#home", app).href,
          isClosed: () => false,
          screenshot: async () => {},
        }),
        close: async () => { closed++; },
      };
    },
  };
  let checked = 0;
  const result = await captureJourney(browser, app, "/evidence", {
    name: "navigation-rule",
    hash: "#home",
    check: (page) => checks[checked++](page),
    options: { colorScheme: "dark", serviceWorkers: "block" },
  }, { viewport, day: "2026-12-01", now, timeZone: "Asia/Shanghai", phone: true });
  assert.equal(checked, checks.length);
  assert.equal(closed, checks.length);
  assert.deepEqual(navigations, checks.map(() => new URL("#home", app).href));
  assert.deepEqual(contexts, checks.map(() => ({
    viewport, hasTouch: false, timezoneId: "Asia/Shanghai", locale: "en-US", baseURL: app.origin,
    colorScheme: "dark", serviceWorkers: "block",
  })));
  return result;
}

const crashOnNavigation = (callLog) => () => {
  throw new Error(`${crash}\nCall log:\n  ${callLog}`);
};

test("a WebKit internal navigation error retries the journey in a fresh context", async () => {
  const result = await run("webkit", [crashOnNavigation("first URL"), async () => {}]);
  assert.equal(result.status, "passed");
  assert.equal(result.firstAttempt.status, "infrastructure-failure");
  assert.match(result.firstAttempt.error, /first URL/);
  assert.equal(result.firstAttempt.screenshot, "journeys/webkit/navigation-rule-430.png");
});

test("two WebKit internal navigation errors fail with both attempts recorded", async () => {
  const result = await run("webkit", [crashOnNavigation("first URL"), crashOnNavigation("retry URL")]);
  assert.equal(result.status, "infrastructure-failure");
  assert.equal(result.firstAttempt.status, result.status);
  assert.match(result.firstAttempt.error, /first URL/);
  assert.match(result.error, /retry URL/);
  assert.equal(result.firstAttempt.screenshot, "journeys/webkit/navigation-rule-430.png");
  assert.equal(result.screenshot, "journeys/webkit/navigation-rule-430-retry.png");
});

const productAssertion = () => assert.fail(crash);

test("an assertion on retry remains a product failure", async () => {
  const result = await run("webkit", [crashOnNavigation("first URL"), productAssertion]);
  assert.equal(result.status, "product-failure");
  assert.equal(result.firstAttempt.status, "infrastructure-failure");
  assert.equal(result.error, crash);
});

for (const [name, browser, check] of [
  ["an ordinary WebKit navigation error", "webkit", () => { throw new Error("page.goto: net::ERR_CONNECTION_REFUSED"); }],
  ["an assertion with the same message", "webkit", productAssertion],
  ["the same navigation error in Chromium", "chromium", crashOnNavigation("first URL")],
]) {
  test(`${name} fails without retry`, async () => {
    const result = await run(browser, [check]);
    assert.equal(result.status, "product-failure");
    assert.equal(result.firstAttempt, undefined);
  });
}
