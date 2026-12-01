self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// Leave each request to the browser's normal network handling.
self.addEventListener("fetch", () => {});
