import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const origin = "https://dashboard.example";
const shellCache = "ostrom-shell-v31-1";
const shellPaths = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/icon-512-maskable.png",
  "/apple-touch-icon.png"];
const contentTypes: Record<string, string> = { "/": "text/html; charset=utf-8", "/manifest.webmanifest": "application/manifest+json; charset=utf-8" };

interface FakeResponse {
  ok: boolean;
  status: number;
  type: string;
  redirected: boolean;
  headers: Headers;
  label: string;
  clone(): FakeResponse;
  text(): Promise<string>;
}
function response(label: string, { status = 200, type = "basic", redirected = false, contentType = "text/html; charset=utf-8" } = {}): FakeResponse {
  const result: FakeResponse = { ok: status >= 200 && status < 300, status, type, redirected, label,
    headers: new Headers({ "content-type": contentType }), clone: () => result, text: async () => label };
  return result;
}
const shellResponse = (path: string, label = "network") =>
  response(label, { contentType: contentTypes[path] ?? "image/png" });

type Network = (input: string | { url: string }, init?: RequestInit) => Promise<FakeResponse>;

type DeletionEvent = "onsuccess" | "onerror" | "onblocked";

async function serviceWorker(network: Network, { immediateTimeout = false, deletionEvent = "onsuccess", windowCount = 1 }: {
  immediateTimeout?: boolean; deletionEvent?: DeletionEvent | "throw"; windowCount?: number;
} = {}) {
  const source = await readFile(new URL("./pwa/sw.js", import.meta.url), "utf8");
  const listeners = new Map<string, (event: object) => void>();
  const stores = new Map<string, Map<string, FakeResponse>>();
  const posted: unknown[] = [];
  let skipWaitingCalls = 0;
  let claimed = false;
  const clientQueries: { claimed: boolean; options: unknown }[] = [];
  const deletedDatabases: string[] = [];
  const fetches: { input: string | { url: string }; init: RequestInit | undefined }[] = [];
  const caches = {
    async keys() { return [...stores.keys()]; },
    async delete(name: string) { return stores.delete(name); },
    async open(name: string) {
      const store = stores.get(name) ?? new Map<string, FakeResponse>();
      stores.set(name, store);
      return {
        async put(path: string, value: FakeResponse) { store.set(path, value); },
        async match(path: string) { return store.get(path); },
      };
    },
  };
  const self = {
    location: { origin },
    addEventListener(type: string, listener: (event: object) => void) { listeners.set(type, listener); },
    async skipWaiting() { skipWaitingCalls++; },
    clients: {
      async claim() { claimed = true; },
      async matchAll(options: { includeUncontrolled?: boolean }) {
        clientQueries.push({ claimed, options: structuredClone(options) });
        const client = { postMessage(message: unknown) { posted.push(structuredClone(message)); } };
        const count = claimed || options.includeUncontrolled ? windowCount : Math.min(windowCount, 1);
        return Array.from({ length: count }, () => client);
      },
    },
  };
  runInNewContext(source, {
    self, caches, URL,
    indexedDB: {
      deleteDatabase(name: string) {
        deletedDatabases.push(name);
        if (deletionEvent === "throw") throw new Error("Storage blocked");
        const deletion: Partial<Record<DeletionEvent, () => void>> = {};
        queueMicrotask(() => deletion[deletionEvent]?.());
        return deletion;
      },
    },
    fetch(input: string | { url: string }, init?: RequestInit) {
      fetches.push({ input, init });
      return network(input, init);
    },
    setTimeout: immediateTimeout ? (callback: () => void) => { queueMicrotask(callback); return 0; } : setTimeout,
    clearTimeout,
  });
  async function dispatch(type: string, fields: object = {}) {
    const waits: Promise<unknown>[] = [];
    let responded: Promise<FakeResponse> | undefined;
    listeners.get(type)?.({
      ...fields,
      waitUntil(promise: Promise<unknown>) { waits.push(promise); },
      respondWith(promise: Promise<FakeResponse>) { responded = promise; },
    });
    const result = responded === undefined ? undefined : await responded.catch(() => undefined);
    await Promise.allSettled(waits);
    return { responded: responded !== undefined, result };
  }
  const request = (path: string, { method = "GET", mode = path === "/" ? "navigate" : "no-cors", host = origin } = {}) =>
    ({ request: { url: `${host}${path}`, method, mode } });
  const shell = () => [...(stores.get(shellCache)?.keys() ?? [])].sort();
  return { stores, posted, clientQueries, deletedDatabases, fetches, dispatch, request, shell,
    get skipWaitingCalls() { return skipWaitingCalls; } };
}

test("an installed worker waits for an explicit activation request", async () => {
  const worker = await serviceWorker(async (input) => shellResponse(String(input)));
  await worker.dispatch("install");
  assert.equal(worker.skipWaitingCalls, 0);
  await worker.dispatch("message", { data: { type: "IGNORED" } });
  assert.equal(worker.skipWaitingCalls, 0);
  assert.deepEqual(worker.clientQueries, []);
});

test("an activation request counts uncontrolled windows and defers only with multiple windows", async () => {
  for (const [windowCount, manual] of [[0, false], [1, true], [2, false], [2, true]] as const) {
    const worker = await serviceWorker(async (input) => shellResponse(String(input)), { windowCount });
    const replies: unknown[] = [];
    await worker.dispatch("message", {
      data: { type: "SKIP_WAITING", manual },
      source: { postMessage(message: unknown) { replies.push(structuredClone(message)); } },
    });
    assert.deepEqual(worker.clientQueries, [{ claimed: false, options: { type: "window", includeUncontrolled: true } }]);
    assert.equal(worker.skipWaitingCalls, windowCount <= 1 ? 1 : 0);
    assert.deepEqual(replies, windowCount <= 1 ? [] : [{ type: "SKIP_WAITING_DEFERRED", manual }]);
    assert.deepEqual(worker.posted, []);
  }
});

test("the service worker precaches only a clean app shell and leaves API, legacy and other requests to the network", async () => {
  const worker = await serviceWorker(async (input) => shellResponse(typeof input === "string" ? input : new URL(input.url).pathname));
  await worker.dispatch("install");
  assert.deepEqual(worker.shell(), [...shellPaths].sort());
  for (const { init } of worker.fetches) {
    assert.equal(init?.redirect, "manual");
    assert.equal(init?.cache, "no-store");
  }

  for (const [path, options] of [
    ["/v1/hosts", {}], ["/v1/m4/hosts", {}],
    ...["/v1/dashboard", "/v1/factory", "/v1/analytics/summary"].map((path) => [`${path}?tz=Asia%2FShanghai`, {}] as const),
    ["/v1/prs?state=open&limit=200", {}], ["/v1/prs?openOrSince=2026-11-27T14%3A00%3A00.000Z&limit=200", {}],
    ["/v1/decisions?status=all", {}], ["/legacy", { mode: "navigate" }],
    ["/preview", { mode: "navigate" }], ["/sw.js", {}], ["/?x=1", { mode: "navigate" }], ["/", { mode: "cors" }],
    ["/", { method: "POST", mode: "navigate" }], ["/manifest.webmanifest", { host: "https://elsewhere.example" }],
  ] as const) {
    const before = worker.fetches.length;
    const { responded } = await worker.dispatch("fetch", worker.request(path, options));
    assert.equal(responded, false, `${path} ${JSON.stringify(options)}`);
    assert.equal(worker.fetches.length, before);
  }
  assert.equal(worker.shell().some((path) => path.startsWith("/v1/") || path === "/legacy"), false);
});

test("the service worker never stores a redirected, opaque, failed, or wrong-type shell response", async () => {
  for (const bad of [
    response("redirected", { redirected: true }),
    response("opaque", { type: "opaque", status: 0 }),
    response("cors", { type: "cors" }),
    response("error", { status: 500 }),
    response("partial", { status: 203 }),
    response("text", { contentType: "text/plain" }),
  ]) {
    const worker = await serviceWorker(async (input) => input === "/" || (typeof input === "object") ? bad : shellResponse(String(input)));
    await worker.dispatch("install");
    assert.equal(worker.shell().includes("/"), false, bad.label);
  }
});

test("a page load falls back to the shell offline or during gateway errors and purges on authentication failure", async () => {
  let online = true;
  let failure: FakeResponse | undefined;
  const worker = await serviceWorker(async (input) => {
    if (!online) throw new TypeError("Failed to fetch");
    const path = typeof input === "string" ? input : new URL(input.url).pathname;
    return path === "/" && failure ? failure : shellResponse(path, "fresh");
  });
  await worker.dispatch("install");
  const fresh = await worker.dispatch("fetch", worker.request("/"));
  assert.equal(fresh.result?.label, "fresh");

  online = false;
  const offline = await worker.dispatch("fetch", worker.request("/"));
  assert.equal(offline.result?.label, "fresh", "the cached shell answers offline");
  const icon = await worker.dispatch("fetch", worker.request("/icons/icon-192.png"));
  assert.equal(icon.result?.label, "fresh");

  online = true;
  for (const status of [502, 503, 504]) {
    failure = response("gateway error", { status });
    const result = await worker.dispatch("fetch", worker.request("/"));
    assert.equal(result.result?.label, "fresh", `HTTP ${status} falls back to the shell`);
    assert.deepEqual(worker.deletedDatabases, []);
  }
  worker.stores.delete(shellCache);
  const uncached = await worker.dispatch("fetch", worker.request("/"));
  assert.equal(uncached.result, failure, "a first visit still receives the gateway response");
  failure = undefined;

  for (const bad of [response("401", { status: 401, contentType: "text/plain" }), response("403", { status: 403, contentType: "text/plain" }),
    response("login", { type: "opaqueredirect", status: 0 }), response("redirected", { redirected: true, status: 502 })]) {
    await worker.dispatch("install");
    worker.stores.set("ostrom-shell-v1", new Map());
    worker.posted.length = 0;
    worker.deletedDatabases.length = 0;
    failure = bad;
    const result = await worker.dispatch("fetch", worker.request("/"));
    assert.equal(result.result, bad, `${bad.label} reaches the browser so Access can show its login page`);
    assert.deepEqual([...worker.stores.keys()], [], bad.label);
    assert.deepEqual(worker.deletedDatabases, ["ostrom-pwa-cache-v1"], bad.label);
    assert.deepEqual(worker.posted, [{ type: "SESSION_ENDED" }], bad.label);
    failure = undefined;
  }
});

test("an authentication failure purges IndexedDB without an open window", async () => {
  const expired = response("expired", { status: 403 });
  const worker = await serviceWorker(async (input) => typeof input === "string" ? shellResponse(input) : expired, { windowCount: 0 });
  await worker.dispatch("install");
  const { result } = await worker.dispatch("fetch", worker.request("/"));
  assert.equal(result, expired);
  assert.deepEqual([...worker.stores.keys()], []);
  assert.deepEqual(worker.deletedDatabases, ["ostrom-pwa-cache-v1"]);
  assert.deepEqual(worker.posted, []);
});

test("a slow launch opens the cached shell, and a late 401 still purges it and tells every window", async () => {
  const gate: { release?: (value: FakeResponse) => void } = {};
  let slow = false;
  const worker = await serviceWorker((input) => {
    const path = typeof input === "string" ? input : new URL(input.url).pathname;
    if (!slow) return Promise.resolve(shellResponse(path, "cached"));
    return new Promise((resolve) => { gate.release = resolve; });
  }, { immediateTimeout: true });
  await worker.dispatch("install");
  slow = true;
  const pending = worker.dispatch("fetch", worker.request("/"));
  await new Promise((resolve) => setImmediate(resolve));
  assert(gate.release);
  gate.release(response("expired", { status: 401, contentType: "text/plain" }));
  const { result } = await pending;
  assert.equal(result?.label, "cached");
  assert.deepEqual([...worker.stores.keys()], []);
  assert.deepEqual(worker.deletedDatabases, ["ostrom-pwa-cache-v1"]);
  assert.deepEqual(worker.posted, [{ type: "SESSION_ENDED" }]);
});

test("a slow launch announces a background shell update only when the cached HTML changed", async () => {
  for (const [fresh, cached, updated] of [
    [response("new HTML"), true, true],
    [response("cached"), true, false],
    [response("not HTML", { contentType: "text/plain" }), true, false],
    [response("new HTML"), false, false],
  ] as const) {
    const gate = Promise.withResolvers<FakeResponse>();
    const worker = await serviceWorker((input) => typeof input === "string"
      ? Promise.resolve(shellResponse(input, "cached")) : gate.promise, { immediateTimeout: true });
    if (cached) await worker.dispatch("install");
    const pending = worker.dispatch("fetch", worker.request("/"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(worker.posted, []);
    gate.resolve(fresh);
    const { result } = await pending;
    assert.equal(result?.label, cached ? "cached" : fresh.label);
    assert.deepEqual(worker.posted, updated ? [{ type: "ostrom-shell-updated", version: shellCache }] : []);
    if (updated) assert.equal(worker.stores.get(shellCache)?.get("/"), fresh);
  }
});

test("activation drops older Ostrom caches and announces the new shell to windows after claiming them", async () => {
  const worker = await serviceWorker(async (input) => shellResponse(String(input)), { windowCount: 2 });
  await worker.dispatch("install");
  worker.stores.set("ostrom-shell-v1", new Map());
  worker.stores.set("ostrom-shell-v18", new Map());
  worker.stores.set("ostrom-shell-v29", new Map());
  worker.stores.set("unrelated", new Map());
  await worker.dispatch("activate");
  assert.deepEqual([...worker.stores.keys()].sort(), [shellCache, "unrelated"]);
  assert.deepEqual(worker.clientQueries, [{ claimed: true, options: { type: "window" } }]);
  assert.deepEqual(worker.posted, [
    { type: "ostrom-shell-updated", version: shellCache },
    { type: "ostrom-shell-updated", version: shellCache },
  ]);
  await worker.dispatch("message", { data: { type: "IGNORED" } });
  assert.deepEqual([...worker.stores.keys()].sort(), [shellCache, "unrelated"]);
  assert.deepEqual(worker.deletedDatabases, []);
  await worker.dispatch("message", { data: { type: "PURGE_CACHE" } });
  assert.deepEqual([...worker.stores.keys()], ["unrelated"]);
  assert.deepEqual(worker.deletedDatabases, ["ostrom-pwa-cache-v1"]);
});

test("a blocked or failed IndexedDB deletion still purges the shell and tells clients the session ended", async () => {
  for (const deletionEvent of ["onblocked", "onerror", "throw"] as const) {
    const expired = response("expired", { status: 401 });
    const worker = await serviceWorker(async (input) => typeof input === "string" ? shellResponse(input) : expired, { deletionEvent });
    await worker.dispatch("install");
    const { result } = await worker.dispatch("fetch", worker.request("/"));
    assert.equal(result, expired, deletionEvent);
    assert.deepEqual([...worker.stores.keys()], [], deletionEvent);
    assert.deepEqual(worker.deletedDatabases, ["ostrom-pwa-cache-v1"], deletionEvent);
    assert.deepEqual(worker.posted, [{ type: "SESSION_ENDED" }], deletionEvent);
  }
});
