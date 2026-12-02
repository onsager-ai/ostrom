import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import {
  a2aVersion, envelope, object, requestId, rpcPath, sha256, strictJson, taskId, trialHost,
} from "./external-inbox-protocol.ts";
import type { ExternalInboxStore, InboxResult, RequestProof } from "./external-inbox-store.ts";

const headerLimit = 8 * 1024;
const bodyLimit = 16 * 1024;
const deadlineMs = 5_000;

const errors = {
  path: [404, -32010, "Request refused"],
  method: [405, -32010, "Request refused"],
  authority: [403, -32010, "Request refused"],
  query: [400, -32600, "Request payload validation error"],
  json: [400, -32700, "Invalid JSON payload"],
  invalid_envelope: [400, -32600, "Request payload validation error"],
  unsupported_method: [400, -32601, "Method not found"],
  invalid_params: [400, -32602, "Invalid parameters"],
  internal: [500, -32603, "Internal error"],
  not_found: [404, -32001, "Task not found", "TASK_NOT_FOUND"],
  media: [415, -32005, "Content type not supported", "CONTENT_TYPE_NOT_SUPPORTED"],
  version: [400, -32009, "Version not supported", "VERSION_NOT_SUPPORTED"],
  auth: [403, -32010, "Request refused"],
  refused: [403, -32010, "Request refused"],
  conflict: [409, -32010, "Request refused"],
  size: [413, -32010, "Request refused"],
  rate: [429, -32010, "Request refused"],
  deadline: [408, -32010, "Request refused"],
  headers: [431, -32010, "Request refused"],
} as const;

type Failure = keyof typeof errors;

function errorBody(reason: Failure, id: string | null) {
  const [, code, message, detail]: readonly [number, number, string, string?] = errors[reason];
  return {
    jsonrpc: "2.0", id, error: {
      code, message,
      ...(detail === undefined ? {} : {
        data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: detail, domain: "a2a-protocol.org" }],
      }),
    },
  };
}

function reply(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json", "cache-control": "no-store", "connection": "close",
    ...(status === 405 ? { allow: "POST" } : {}),
  });
  response.end(JSON.stringify(payload));
}

export function header(request: IncomingMessage, name: string): string | null {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] ?? null : null;
}

function proof(request: IncomingMessage): RequestProof | null {
  const keyId = header(request, "x-ostrom-key-id");
  const timestamp = header(request, "x-ostrom-timestamp");
  const nonce = header(request, "x-ostrom-nonce");
  const signature = header(request, "x-ostrom-signature");
  return keyId === null || timestamp === null || nonce === null || signature === null
    ? null : { keyId, timestamp, nonce, signature };
}

export function readBody(request: IncomingMessage, remaining: number, limit = bodyLimit): Promise<Buffer | "size" | "deadline" | "json"> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => finish("deadline"), remaining);
    function finish(result: Buffer | "size" | "deadline" | "json") {
      clearTimeout(timer);
      request.off("data", data);
      request.off("end", end);
      request.off("error", failed);
      request.off("aborted", failed);
      resolve(result);
    }
    function data(chunk: Buffer) {
      size += chunk.length;
      if (size > limit) {
        request.pause();
        finish("size");
        return;
      }
      chunks.push(chunk);
    }
    function end() { finish(Buffer.concat(chunks, size)); }
    function failed() { finish("json"); }
    request.on("data", data);
    request.once("end", end);
    request.once("error", failed);
    request.once("aborted", failed);
  });
}

async function handle(
  inbox: ExternalInboxStore, request: IncomingMessage, response: ServerResponse,
  authority: string, deadline: number, admit: () => boolean,
): Promise<void> {
  let id: string | null = null;
  function fail(reason: Failure, audit = true) {
    if (audit) inbox.auditTransport(reason);
    reply(response, errors[reason][0], errorBody(reason, id));
  }
  function result(value: InboxResult, send: boolean) {
    if (value.kind === "ok") {
      reply(response, 200, { jsonrpc: "2.0", id, result: send ? { task: value.task } : value.task });
    } else fail(value.kind);
  }

  if (!admit()) return fail("rate", false);
  const url = request.url ?? "";
  if (url.split("?", 1)[0] !== rpcPath) return fail("path");
  if (request.method !== "POST") return fail("method");
  if (url !== rpcPath) return fail("query");
  if (header(request, "host") !== authority || request.headersDistinct["origin"] !== undefined) return fail("authority");
  if (header(request, "a2a-version") !== a2aVersion) return fail("version");
  if (!/^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(header(request, "content-type") ?? "")
    || request.headersDistinct["content-encoding"] !== undefined
    || (request.headersDistinct["transfer-encoding"] !== undefined && header(request, "transfer-encoding") !== "chunked")) {
    return fail("media");
  }
  if (Number(header(request, "content-length")) > bodyLimit) return fail("size");
  if (performance.now() >= deadline) return fail("deadline");
  // Keep the end-to-end deadline even while receiving an incomplete body.
  request.on("error", () => { /* the response cannot be delivered on a disconnected socket */ });
  const raw = await readBody(request, deadline - performance.now());
  if (typeof raw === "string") return fail(raw);
  if (performance.now() >= deadline) return fail("deadline");
  let data: unknown;
  try {
    data = strictJson(raw);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError) return fail("json");
    throw error;
  }
  id = requestId(data);
  const credentials = proof(request);
  const bodySha256 = sha256(raw);
  const caller = credentials === null ? null : inbox.authenticate(credentials, bodySha256);
  if (caller === null) return fail("auth");
  const rpc = envelope(data);
  // Authenticated submissions go through quarantine, including those with an
  // invalid envelope. The untrusted method is never used as an action name.
  if (object(data) && data["method"] === "SendMessage") {
    return result(inbox.submit(caller, data["params"], raw, bodySha256, rpc !== null), true);
  }
  if (rpc === null) return fail("invalid_envelope");
  if (rpc.method !== "GetTask") return fail("unsupported_method");
  return result(inbox.poll(caller, taskId(rpc.params)), false);
}

export async function listenTrial(server: Server, host: string, port: number): Promise<{ port: number; close(): Promise<void> }> {
  if (host !== trialHost) throw new Error("Trial listeners require 127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: trialHost, port }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Trial requires a TCP listener");
  return {
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

export async function startExternalInboxBridge(options: {
  inbox: ExternalInboxStore;
  host: string;
  port: number;
  now?: () => number;
}) {
  const { inbox, host, port, now = Date.now } = options;
  if (host !== trialHost) throw new Error("Trial listeners require 127.0.0.1");
  inbox.purge();
  let authority: string;
  const requests: number[] = [];
  const connections = new WeakMap<Socket, number>();
  let purgeTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  function admit() {
    const time = now();
    while (requests.length > 0 && requests[0]! <= time - 60_000) requests.shift();
    if (requests.length >= 120) return false;
    requests.push(time);
    return true;
  }

  function schedulePurge() {
    if (purgeTimer !== undefined) clearTimeout(purgeTimer);
    if (closed) return;
    const delay = inbox.delayUntilPurge();
    if (delay === null) return;
    purgeTimer = setTimeout(() => {
      inbox.purge();
      schedulePurge();
    }, delay);
    purgeTimer.unref();
  }

  const server = createServer({
    maxHeaderSize: headerLimit, headersTimeout: deadlineMs, requestTimeout: 0, connectionsCheckingInterval: 250,
  });
  const onRequest = (request: IncomingMessage, response: ServerResponse) => {
    const deadline = connections.get(request.socket) ?? performance.now();
    void handle(inbox, request, response, authority, deadline, admit).then(schedulePurge, () => {
      if (!response.headersSent) reply(response, 500, errorBody("internal", null));
      schedulePurge();
    });
  };
  server.on("request", onRequest);
  server.on("checkContinue", (request, response) => {
    // No interim success is sent by this listener. The bounded request is otherwise identical.
    onRequest(request, response);
  });
  server.on("checkExpectation", onRequest);
  server.on("connection", (socket: Socket) => {
    connections.set(socket, performance.now() + deadlineMs);
    const timer = setTimeout(() => socket.destroy(), deadlineMs + 250);
    timer.unref();
    socket.once("close", () => clearTimeout(timer));
  });
  server.on("clientError", (error: NodeJS.ErrnoException, socket) => {
    const reason = error.code === "HPE_HEADER_OVERFLOW" ? "headers"
      : error.code === "ERR_HTTP_REQUEST_TIMEOUT" ? "deadline" : "invalid_envelope";
    const failure = admit() ? reason : "rate";
    if (failure !== "rate") inbox.auditTransport(failure);
    const payload = JSON.stringify(errorBody(failure, null));
    if (socket.writable && error.code !== "ECONNRESET") {
      socket.end(`HTTP/1.1 ${errors[failure][0]} Error\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
    } else socket.destroy();
    schedulePurge();
  });

  const listener = await listenTrial(server, host, port);
  authority = `${trialHost}:${listener.port}`;
  schedulePurge();
  return {
    url: `http://${authority}${rpcPath}`,
    close: async () => {
      closed = true;
      if (purgeTimer !== undefined) clearTimeout(purgeTimer);
      await listener.close();
      inbox.purge();
    },
  };
}
