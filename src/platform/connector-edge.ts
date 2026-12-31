import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  CONNECTOR_INSTRUCTION_TTL_MS, CONNECTOR_MAX_BODY_BYTES, CONNECTOR_PAIRING_TTL_MS, CONNECTOR_SSE_HEARTBEAT_MS,
  NonceReplayCache, computeKeyFingerprint, sha256Hex, signInstructionEnvelope, verifyPopRequest,
} from "./connector-protocol.ts";
import type { ConnectorKeypair, ConnectorResult, InstructionEnvelope } from "./connector-protocol.ts";
import { createMaintenanceServer } from "./maintenance.ts";
import { orchestratorKinds } from "./orchestrator-adapter.ts";
import type { PlatformStore } from "./store.ts";

const handoffTtlMs = 120_000;
const pairingStartWindowMs = 60_000;
const pairingStartPerIpLimit = 20;
const pairingStartGlobalLimit = 60;
const userCodeAlphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const edge = "/v1/connector";

export class ConnectorError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const offline = () => new ConnectorError(503, "host_offline", "connector host is offline");
const expired = () => new ConnectorError(401, "token_expired", "connector credential has expired");
const revoked = () => new ConnectorError(401, "host_revoked", "connector host was unlinked");
const timedOut = () => new ConnectorError(504, "instruction_timeout", "connector instruction expired");
const unauthorized = () => new ConnectorError(401, "invalid_credential", "connector authentication failed");

export type ConnectorInstruction = Omit<InstructionEnvelope, "instructionId" | "hostId" | "issuedAt" | "expiresAt">;

interface PendingInstruction {
  hostId: string;
  deadline: number;
  finish(error: ConnectorError | null, value?: unknown): void;
}

interface Stream {
  response: ServerResponse;
  timer: NodeJS.Timeout;
}

interface TokenHandoff {
  hostId: string;
  connectorToken: string;
  handoffExpiresAt: number;
  timer: NodeJS.Timeout;
}

export class ConnectorHub {
  private readonly store: PlatformStore;
  private readonly keys: ConnectorKeypair;
  private readonly clock: () => number;
  private readonly streams = new Map<string, Stream>();
  private readonly pending = new Map<string, PendingInstruction>();
  private readonly handoffs = new Map<string, TokenHandoff>();

  constructor(store: PlatformStore, keys: ConnectorKeypair, now: () => number = Date.now) {
    this.store = store;
    this.keys = keys;
    this.clock = now;
  }

  drainCounts() {
    return { streams: this.streams.size, pendingInstructions: this.pending.size, handoffs: this.handoffs.size };
  }

  now(): number {
    return this.clock();
  }

  serverPublicKeySpki(): string {
    return this.keys.publicKeySpki;
  }

  isConnected(hostId: string): boolean {
    const response = this.streams.get(hostId)?.response;
    return response !== undefined && !response.destroyed && !response.writableEnded;
  }

  private credentialError(hostId: string, now: number): ConnectorError | null {
    const credential = this.store.getConnectorCredential(hostId);
    if (!credential) return new ConnectorError(404, "host_not_found", "outbound connector host not found");
    if (credential.status === "unlinked") return revoked();
    if (!credential.expiresAt || !(Date.parse(credential.expiresAt) > now)) return expired();
    return null;
  }

  attach(hostId: string, response: ServerResponse, heartbeatMs: number): void {
    this.disconnect(hostId, offline());
    const stream = {
      response,
      timer: setInterval(() => {
        const error = this.credentialError(hostId, this.now());
        if (error) this.disconnect(hostId, error);
        else response.write(": ping\n\n");
      }, heartbeatMs),
    };
    this.streams.set(hostId, stream);
    response.once("close", () => {
      if (this.streams.get(hostId) === stream) this.disconnect(hostId, offline());
    });
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    }).flushHeaders();
  }

  private disconnect(hostId: string, error: ConnectorError): void {
    const stream = this.streams.get(hostId);
    if (!stream) return;
    this.streams.delete(hostId);
    clearInterval(stream.timer);
    for (const pending of this.pending.values()) {
      if (pending.hostId === hostId) pending.finish(error);
    }
    if (!stream.response.destroyed) {
      if (error.code === "host_revoked" || error.code === "token_expired") {
        stream.response.end(`event: revoked\ndata: ${JSON.stringify({ reason: error.code })}\n\n`);
      } else {
        stream.response.end();
      }
    }
  }

  revokeHost(hostId: string): void {
    this.disconnect(hostId, revoked());
    for (const [requestId, handoff] of this.handoffs) {
      if (handoff.hostId === hostId) this.deleteHandoff(requestId);
    }
  }

  closeExpiredStreams(): void {
    const now = this.now();
    for (const hostId of this.streams.keys()) {
      const error = this.credentialError(hostId, now);
      if (error) this.disconnect(hostId, error);
    }
  }

  queueHandoff(requestId: string, hostId: string, connectorToken: string, requestExpiresAt: string): void {
    this.revokeHost(hostId);
    const now = this.now();
    const handoffExpiresAt = Math.min(now + handoffTtlMs, Date.parse(requestExpiresAt));
    const timer = setTimeout(() => this.deleteHandoff(requestId), Math.max(0, handoffExpiresAt - now));
    this.handoffs.set(requestId, { hostId, connectorToken, handoffExpiresAt, timer });
  }

  private deleteHandoff(requestId: string): void {
    clearTimeout(this.handoffs.get(requestId)?.timer);
    this.handoffs.delete(requestId);
  }

  consumeHandoff(requestId: string) {
    const handoff = this.handoffs.get(requestId);
    this.deleteHandoff(requestId);
    if (!handoff || handoff.handoffExpiresAt <= this.now()) return null;
    const credential = this.store.getConnectorCredential(handoff.hostId);
    if (!credential?.expiresAt || Date.parse(credential.expiresAt) <= this.now() ||
        credential.tokenHash !== sha256Hex(handoff.connectorToken)) return null;
    return {
      hostId: handoff.hostId, connectorToken: handoff.connectorToken, expiresAt: credential.expiresAt,
      serverPublicKeySpki: this.keys.publicKeySpki,
    };
  }

  async dispatch(hostId: string, instruction: ConnectorInstruction, { timeoutMs = CONNECTOR_INSTRUCTION_TTL_MS } = {}): Promise<unknown> {
    const now = this.now();
    const error = this.credentialError(hostId, now);
    if (error) throw error;
    const stream = this.streams.get(hostId);
    if (!stream || !this.isConnected(hostId)) throw offline();
    const instructionId = randomUUID();
    const expiresAt = now + CONNECTOR_INSTRUCTION_TTL_MS;
    const wait = Math.min(timeoutMs, CONNECTOR_INSTRUCTION_TTL_MS);
    const signed = signInstructionEnvelope({
      ...instruction, instructionId, hostId, issuedAt: new Date(now).toISOString(), expiresAt: new Date(expiresAt).toISOString(),
    }, this.keys.privateKeyPem);
    const event = `event: instruction\ndata: ${JSON.stringify(signed)}\n\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(timedOut()), wait);
      const finish = (failure: ConnectorError | null, result?: unknown) => {
        this.pending.delete(instructionId);
        clearTimeout(timer);
        if (failure) reject(failure);
        else resolve(result);
      };
      this.pending.set(instructionId, { hostId, deadline: now + wait, finish });
      stream.response.write(event, (error) => {
        if (error) finish(offline());
      });
    });
  }

  resolveInstruction(hostId: string, result: ConnectorResult): boolean {
    const pending = this.pending.get(result.instructionId);
    if (!pending || pending.hostId !== hostId) return false;
    if (pending.deadline <= this.now()) {
      pending.finish(timedOut());
      return false;
    }
    pending.finish(result.ok ? null : new ConnectorError(502, "connector_action_failed", "connector action failed"), result.result);
    return true;
  }

  close(): void {
    for (const hostId of this.streams.keys()) this.disconnect(hostId, offline());
    for (const requestId of this.handoffs.keys()) this.deleteHandoff(requestId);
  }
}

function header(request: IncomingMessage, name: string): string | undefined {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > CONNECTOR_MAX_BODY_BYTES) throw new ConnectorError(413, "body_too_large", "connector request exceeds 16 KiB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

const invalidInput = () => new ConnectorError(400, "invalid_input", "invalid connector request");
const missingRoute = () => new ConnectorError(404, "not_found", "route not found");

function parseBody(bytes: Buffer): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(bytes.toString("utf8"));
    if (typeof data === "object" && data !== null && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch {
    // Invalid JSON and values other than objects share the same response.
  }
  throw invalidInput();
}

function generateUserCode(): string {
  let code = "";
  for (let index = 0; index < 8; index++) code += userCodeAlphabet.charAt(randomInt(userCodeAlphabet.length));
  return code.slice(0, 4) + "-" + code.slice(4);
}

function json(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(data));
}

export function parseConnectorListen(value: string): { host: string; port: number } {
  const match = /^(127\.0\.0\.1|\[::1\]):(\d{1,5})$/.exec(value);
  const port = Number(match?.[2]);
  if (!match || port < 1 || port > 65_535) {
    throw new Error("connector listen must be a numeric loopback address and port (1–65535)");
  }
  return { host: match[1] === "[::1]" ? "::1" : "127.0.0.1", port };
}

export async function startConnectorEdgeServer({
  host, port, store, hub, allowedHosts = [], env = process.env, heartbeatMs = CONNECTOR_SSE_HEARTBEAT_MS, now = () => hub.now(),
}: {
  host: string;
  port: number;
  store: PlatformStore;
  hub: ConnectorHub;
  allowedHosts?: readonly string[];
  env?: NodeJS.ProcessEnv;
  heartbeatMs?: number;
  now?: () => number;
}): Promise<{ port: number; close(): Promise<void> }> {
  if (host !== "127.0.0.1" && host !== "::1") throw new Error("connector edge must listen on loopback");
  const hostNonces = new NonceReplayCache({ maxPerScope: 4_096, maxEntries: 65_536 });
  const pairingNonces = new NonceReplayCache({ maxPerScope: 256, maxEntries: 16_384 });
  let pairingStarts: { ip: string; at: number }[] = [];
  const hosts = new Set<string>();
  for (const entry of allowedHosts) {
    const hostname = entry.trim().toLowerCase().replace(/:(80|443)$/, "");
    if (!hostname) continue;
    hosts.add(hostname);
    hosts.add(hostname + ":80");
    hosts.add(hostname + ":443");
  }

  function rateLimit(ip: string, nowMs: number): void {
    pairingStarts = pairingStarts.filter(({ at }) => at > nowMs - pairingStartWindowMs);
    if (pairingStarts.length >= pairingStartGlobalLimit ||
        pairingStarts.filter((start) => start.ip === ip).length >= pairingStartPerIpLimit) {
      throw new ConnectorError(429, "rate_limited", "too many connector pairing requests");
    }
    pairingStarts.push({ ip, at: nowMs });
  }

  function verifyPop(request: IncomingMessage, bytes: Buffer, nonces: NonceReplayCache, scope: string, publicKeySpki: string, nowMs: number): void {
    const timestamp = header(request, "x-ostrom-timestamp") ?? "";
    const nonce = header(request, "x-ostrom-nonce") ?? "";
    const signatureB64 = header(request, "x-ostrom-signature") ?? "";
    if (!verifyPopRequest({
      method: request.method ?? "", path: request.url ?? "", body: bytes, timestamp, nonce, signatureB64, publicKeySpki, nowMs,
    })) throw new ConnectorError(401, "invalid_pop", "invalid connector proof of possession");
    if (!nonces.accept(scope, nonce, nowMs)) throw new ConnectorError(401, "replayed_nonce", "connector nonce already used or unavailable");
  }

  // Handle missing Host here so it receives the same response as any other disallowed Host.
  const server = createMaintenanceServer({
    surface: "connector", env, http: { requireHostHeader: false }, drainCounts: () => hub.drainCounts(),
  }, async (request, response) => {
    try {
      if (request.headersDistinct["origin"] !== undefined) {
        throw new ConnectorError(403, "cross_origin_forbidden", "connector requests cannot include Origin");
      }
      const requestHost = header(request, "host")?.toLowerCase();
      if (requestHost === undefined || !hosts.has(requestHost)) {
        throw new ConnectorError(403, "invalid_host", "connector request host is not allowed");
      }
      const path = request.url;
      if (request.method === "POST" && path?.startsWith(edge + "/")) {
        const mediaType = header(request, "content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (mediaType !== "application/json") {
          throw new ConnectorError(415, "unsupported_media_type", "connector POST requests require application/json");
        }
      }
      const events = path === edge + "/events" && request.method === "GET";
      const post = request.method === "POST" && (path === edge + "/pair/start" || path === edge + "/pair/poll" ||
        path === edge + "/results" || path === edge + "/heartbeat");
      if (!events && !post) throw missingRoute();
      if (path === edge + "/pair/start") {
        const clientIp = request.headersDistinct["cf-connecting-ip"]?.[0]?.trim();
        rateLimit(clientIp || (request.socket.remoteAddress ?? ""), now());
      }
      const bytes = await readBody(request);
      const nowMs = now();
      const timestamp = new Date(nowMs).toISOString();
      if (path === edge + "/pair/start") {
        const { hostLabel, connectorKind, publicKeySpki, detectedTools } = parseBody(bytes);
        const kind = orchestratorKinds.find((item) => item === connectorKind);
        if (typeof hostLabel !== "string" || !hostLabel.trim() || hostLabel.length > 200 || kind === undefined ||
            !Array.isArray(detectedTools) || detectedTools.length > 32 ||
            !detectedTools.every((tool) => typeof tool === "string" && tool.trim() && tool.length <= 128) ||
            typeof publicKeySpki !== "string" || publicKeySpki.length > 256) throw invalidInput();
        let keyFingerprint: string;
        try {
          keyFingerprint = computeKeyFingerprint(publicKeySpki);
        } catch {
          throw invalidInput();
        }
        const requestId = randomUUID();
        const deviceCode = randomBytes(32).toString("base64url");
        const expiresAt = new Date(nowMs + CONNECTOR_PAIRING_TTL_MS).toISOString();
        const input = { id: requestId, deviceCodeHash: sha256Hex(deviceCode), hostLabel: hostLabel.trim(),
          connectorKind: kind, detectedTools, publicKeySpki, keyFingerprint, expiresAt, createdAt: timestamp };
        for (let attempt = 0; attempt < 5; attempt++) {
          const userCode = generateUserCode();
          if (store.createConnectorPairing({ ...input, userCode })) {
            return json(response, 201, { requestId, deviceCode, userCode, keyFingerprint, expiresAt, pollIntervalMs: 3000,
              serverPublicKeySpki: hub.serverPublicKeySpki() });
          }
        }
        throw new ConnectorError(503, "pairing_unavailable", "could not allocate a connector pairing code");
      }
      if (path === edge + "/pair/poll") {
        const { deviceCode } = parseBody(bytes);
        if (typeof deviceCode !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(deviceCode)) throw invalidInput();
        const pairing = store.getConnectorPairingByDeviceHash(sha256Hex(deviceCode));
        if (!pairing) throw unauthorized();
        verifyPop(request, bytes, pairingNonces, pairing.id, pairing.publicKeySpki, nowMs);
        if (pairing.status === "denied") return json(response, 200, { status: "denied" });
        if (pairing.expiresAt <= timestamp || pairing.status === "expired" || pairing.status === "consumed") {
          hub.consumeHandoff(pairing.id);
          store.finishConnectorPairing(pairing.id, "expired", timestamp);
          return json(response, 200, { status: "expired" });
        }
        if (pairing.status === "pending") return json(response, 200, { status: "pending" });
        const handoff = hub.consumeHandoff(pairing.id);
        if (handoff && store.finishConnectorPairing(pairing.id, "consumed", timestamp)) {
          return json(response, 200, { status: "approved", ...handoff });
        }
        store.finishConnectorPairing(pairing.id, "expired", timestamp);
        return json(response, 200, { status: "expired" });
      }

      const hostId = header(request, "x-ostrom-host");
      const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header(request, "authorization") ?? "")?.[1];
      if (!hostId || !bearer) throw unauthorized();
      const credential = store.getConnectorCredential(hostId);
      if (!credential?.publicKeySpki) throw unauthorized();
      if (credential.status !== "unlinked" && (!credential.tokenHash ||
          !timingSafeEqual(Buffer.from(sha256Hex(bearer), "hex"), Buffer.from(credential.tokenHash, "hex")))) {
        throw unauthorized();
      }
      verifyPop(request, bytes, hostNonces, hostId, credential.publicKeySpki, nowMs);
      if (credential.status === "unlinked") throw revoked();
      if (!credential.expiresAt || credential.expiresAt <= timestamp) throw expired();
      if (events) {
        if (bytes.length !== 0) throw invalidInput();
        store.touchConnectorHost(hostId, timestamp, true);
        hub.attach(hostId, response, heartbeatMs);
        return;
      }
      if (path === edge + "/heartbeat") {
        store.touchConnectorHost(hostId, timestamp, false);
        return json(response, 200, { ok: true, expiresAt: credential.expiresAt });
      }
      const result = parseBody(bytes);
      if (typeof result.instructionId !== "string" || typeof result.ok !== "boolean" ||
          (result.errorCode !== undefined && typeof result.errorCode !== "string") ||
          (result.errorMessage !== undefined && typeof result.errorMessage !== "string")) throw invalidInput();
      if (!hub.resolveInstruction(hostId, { instructionId: result.instructionId, ok: result.ok, result: result.result })) {
        throw new ConnectorError(404, "instruction_not_found", "connector instruction has expired or is unknown");
      }
      return json(response, 200, { ok: true });
    } catch (error) {
      const failure = error instanceof ConnectorError ? error : new ConnectorError(500, "internal_error", "connector request failed");
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (!request.readableEnded) {
        response.setHeader("Connection", "close");
        request.resume();
      }
      json(response, failure.status, { code: failure.code, error: failure.message });
    }
  });
  const boundPort = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const address = server.address();
      if (typeof address === "object" && address !== null) {
        for (const loopback of ["127.0.0.1", "[::1]", "localhost"]) hosts.add(`${loopback}:${address.port}`);
        resolve(address.port);
      } else reject(new Error("connector edge did not bind TCP"));
    });
  });
  return { port: boundPort, close: () => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    hub.close();
    server.closeAllConnections();
  }) };
}
