import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startPlatformApiServer } from "../src/platform/api.ts";
import { startPlatformDashboard } from "../src/platform/dashboard.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { seedPreview } from "./pwa-gate/seed.ts";

const port = Number(process.env.PWA_GATE_PORT ?? 0);
if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid PWA_GATE_PORT");
const directory = await mkdtemp(join(tmpdir(), "ostrom-pwa-"));
const signal = new AbortController();
const stop = () => signal.abort();
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

try {
  const now = new Date();
  const store = PlatformStore.open(join(directory, "platform.sqlite"), { now: () => now });
  try {
    seedPreview(store, now);
    const socketPath = join(directory, "api.sock");
    const api = await startPlatformApiServer({ store, socketPath, env: { XDG_STATE_HOME: directory } });
    try {
      // Use the deployed dashboard's proxy mode. Only this loopback proxy holds the
      // disposable bearer, so browser URLs, network captures and reports are credential-free.
      const publicUrl = new URL("https://preview.example.test");
      const tokenFile = join(directory, "dashboard-auth");
      const bearer = randomBytes(32).toString("hex");
      await writeFile(tokenFile, bearer, { mode: 0o600 });
      const dashboard = await startPlatformDashboard({ socketPath, publicUrl: publicUrl.origin, tokenFile });
      try {
        const target = new URL(dashboard.url);
        const server = createServer((incoming, outgoing) => {
          const path = incoming.url;
          const address = server.address();
          if (incoming.method !== "GET" || !path?.startsWith("/") || typeof address !== "object" || address === null
              || incoming.headers.host !== `127.0.0.1:${address.port}`) {
            outgoing.writeHead(403).end();
            return;
          }
          const upstream = request({
            hostname: target.hostname, port: target.port, path,
            headers: { host: publicUrl.host, authorization: `Bearer ${bearer}` },
          }, (response) => {
            outgoing.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(outgoing);
          });
          outgoing.once("close", () => upstream.destroy());
          upstream.once("error", () => {
            if (outgoing.headersSent) outgoing.destroy();
            else outgoing.writeHead(502).end();
          });
          upstream.end();
        });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(port, "127.0.0.1", resolve);
        });
        try {
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Preview did not bind TCP");
          console.log(`http://127.0.0.1:${address.port}`);
          if (!signal.signal.aborted) {
            await new Promise<void>((resolve) => signal.signal.addEventListener("abort", () => resolve(), { once: true }));
          }
        } finally {
          await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
      } finally {
        await dashboard.close();
      }
    } finally {
      await api.close();
    }
  } finally {
    store.close();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
  process.off("SIGTERM", stop);
  process.off("SIGINT", stop);
}
