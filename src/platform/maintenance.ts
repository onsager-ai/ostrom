import fs from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerOptions, ServerResponse } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";

import { platformStateDirectory } from "./config.ts";

type MaintenanceState = "open" | "fenced" | "indeterminate";

function markerState(directory: string, owner: number | undefined): MaintenanceState {
  try {
    const parent = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (parent === undefined) return "open";
    if (!parent.isDirectory() || parent.uid !== owner || (parent.mode & 0o022) !== 0) {
      return "indeterminate";
    }
    return fs.lstatSync(join(directory, "maintenance"), { throwIfNoEntry: false }) === undefined ? "open" : "fenced";
  } catch {
    return "indeterminate";
  }
}

export function maintenanceState(env: NodeJS.ProcessEnv = process.env): MaintenanceState {
  // The system operator's pause must survive a different service or CLI state directory.
  const system = markerState("/etc/ostrom", 0);
  return system === "open" ? markerState(platformStateDirectory(env), process.geteuid?.()) : system;
}

export class PlatformMaintenanceError extends Error {
  constructor() {
    super("Platform temporarily unavailable");
  }
}

export function requirePlatformAdmission(env?: NodeJS.ProcessEnv): void {
  if (maintenanceState(env) !== "open") throw new PlatformMaintenanceError();
}

export function createMaintenanceServer({
  surface, env, http, onConnect, drainCounts,
}: {
  surface: string;
  env?: NodeJS.ProcessEnv;
  http?: ServerOptions;
  onConnect?: (request: IncomingMessage, socket: Duplex) => void;
  drainCounts?: () => Record<string, number>;
}, handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>) {
  let handlers = 0;
  const admit = async (request: IncomingMessage, response: ServerResponse) => {
    handlers++;
    try {
      await handle(request, response);
    } finally {
      handlers--;
    }
  };
  const refuse = (response: ServerResponse) => {
    response.writeHead(503, {
      "Cache-Control": "no-store", "Connection": "close", "Content-Type": "application/json",
    }).end(JSON.stringify({ error: "Platform temporarily unavailable", code: "platform_unavailable" }));
  };
  const dispatch = (request: IncomingMessage, response: ServerResponse, expectContinue = false) => {
    if (maintenanceState(env) !== "open") {
      refuse(response);
      return;
    }
    if (expectContinue) response.writeContinue();
    return admit(request, response);
  };
  const server = createServer(http ?? {}, dispatch);
  // Node normally sends the interim response before calling the request listener.
  server.on("checkContinue", (request, response) => dispatch(request, response, true));
  server.on("checkExpectation", (_request, response) => {
    if (maintenanceState(env) !== "open") refuse(response);
    else response.writeHead(417).end();
  });
  server.on("connect", (request, socket) => {
    if (maintenanceState(env) !== "open") {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    } else if (onConnect !== undefined) {
      onConnect(request, socket);
    } else {
      socket.destroy();
    }
  });

  // A local operator can sample even an idle listener without a network bypass.
  const report = () => console.info("Platform maintenance", { surface, state: maintenanceState(env), handlers, ...drainCounts?.() });
  server.once("listening", () => process.on("SIGUSR2", report));
  server.once("close", () => process.off("SIGUSR2", report));
  return server;
}
