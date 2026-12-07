// Caches only the static app shell. API data (/v1/*), /legacy and every other path stay on the network.
const shellCache = "ostrom-shell-v31-1";
const shellTypes = new Map([
  ["/", "text/html"],
  ["/manifest.webmanifest", "application/manifest+json"],
  ["/icons/icon-192.png", "image/png"],
  ["/icons/icon-512.png", "image/png"],
  ["/icons/icon-512-maskable.png", "image/png"],
  ["/apple-touch-icon.png", "image/png"],
]);
// A launch waits this long for the network, so an expired Access session reaches its login page; then the cached shell opens.
const navigationTimeout = 2500;

// Ostrom never redirects; a redirect, 401 or 403 means Cloudflare Access wants a new sign-in.
const authFailure = (response) => response.type === "opaqueredirect" || response.redirected
  || response.status === 401 || response.status === 403;
const storable = (path, response) => response.ok && response.status === 200 && response.type === "basic"
  && !response.redirected && (response.headers.get("content-type") ?? "").startsWith(shellTypes.get(path));

async function purge(keep) {
  const keys = await caches.keys();
  await Promise.all(keys.filter((key) => key.startsWith("ostrom-") && key !== keep).map((key) => caches.delete(key)));
}
function deleteSnapshots() {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB !== "undefined" && typeof indexedDB.deleteDatabase === "function") {
        const deletion = indexedDB.deleteDatabase("ostrom-pwa-cache-v1");
        deletion.onsuccess = deletion.onerror = deletion.onblocked = () => resolve();
        return;
      }
    } catch {
      // Storage can be blocked. The shell purge and client notification still run.
    }
    resolve();
  });
}
const purgeSession = () => Promise.all([purge(), deleteSnapshots()]);
async function endSession() {
  await purgeSession();
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of windows) client.postMessage({ type: "SESSION_ENDED" });
}
async function announceShell() {
  const windows = await self.clients.matchAll({ type: "window" });
  for (const client of windows) client.postMessage({ type: "ostrom-shell-updated", version: shellCache });
}
async function fromNetwork(path, request) {
  const response = await fetch(request ?? path, request ? undefined : { redirect: "manual", cache: "no-store", credentials: "same-origin" });
  if (authFailure(response)) await endSession();
  else if (storable(path, response)) await (await caches.open(shellCache)).put(path, response.clone());
  return response;
}
async function respond(event, path) {
  const navigation = event.request.mode === "navigate";
  const cached = caches.open(shellCache).then((cache) => cache.match(path));
  const network = fromNetwork(path, navigation ? event.request : undefined);
  event.waitUntil(network.catch(() => {}));
  if (navigation) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, navigationTimeout); });
    try {
      const response = await Promise.race([network, timeout]);
      if (response) {
        if (authFailure(response) || response.status < 500) return response;
        return (await cached) ?? response;
      }
      const fallback = await cached;
      if (!fallback) return network;
      const previous = fallback.clone();
      event.waitUntil(network.then(async (fresh) => {
        if (storable(path, fresh) && await fresh.text() !== await previous.text()) await announceShell();
      }).catch(() => {}));
      return fallback;
    } catch {
      // Offline: fall back to the cached shell below.
    } finally {
      clearTimeout(timer);
    }
  }
  return (await cached) ?? network;
}

self.addEventListener("install", (event) => event.waitUntil((async () => {
  await Promise.allSettled([...shellTypes.keys()].map((path) => fromNetwork(path)));
})()));
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  await purge(shellCache);
  await self.clients.claim();
  await announceShell();
})()));
self.addEventListener("message", (event) => {
  if (event.data?.type === "PURGE_CACHE") event.waitUntil(purgeSession());
  else if (event.data?.type === "SKIP_WAITING") event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (windows.length <= 1) await self.skipWaiting();
    else event.source?.postMessage?.({ type: "SKIP_WAITING_DEFERRED", manual: Boolean(event.data.manual) });
  })());
});
self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.search || !shellTypes.has(url.pathname)) return;
  // The shell HTML is answered only for page loads; other requests for "/" keep normal network handling.
  if ((url.pathname === "/") !== (request.mode === "navigate")) return;
  event.respondWith(respond(event, url.pathname));
});
