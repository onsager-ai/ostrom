import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  CONNECTOR_INSTRUCTION_TTL_MS, CONNECTOR_MAX_BODY_BYTES, computeKeyFingerprint, generateEd25519Keypair,
  signPopRequest, verifyInstructionEnvelope,
} from "./connector-protocol.ts";
import type { ConnectorResult, InstructionEnvelope, SignedInstructionEnvelope } from "./connector-protocol.ts";
import {
  clearConnectorToken, connectorTokenPattern, defaultLocalT3Url, readConnectorState, writeConnectorState,
} from "./connector-state.ts";
import type { ConnectorState } from "./connector-state.ts";
import { prepareConnectorT3 } from "./connector-t3-oauth.ts";
import type { ConnectorT3OAuthOptions } from "./connector-t3-oauth.ts";
import { resolveSendDeliveryMode } from "./m4-write-policy.ts";
import {
  ConnectorInstructionError, isLocalT3AuthError, localT3AuthMessage, loopbackT3Url, parseLocalInstruction, T3LocalAdapter,
} from "./t3-local-adapter.ts";
import type { LocalConnectorAdapter } from "./t3-local-adapter.ts";

const api = "/v1/connector";
const replayWindowMs = 10 * 60_000;
const requestTimeoutMs = 15_000;
const maxTimerMs = 2_147_483_647;

type ConnectorCredential = Pick<ConnectorState, "hostId"> & { connectorToken: string };
type InstructionAdapter = Pick<LocalConnectorAdapter, "readSession" | "execute" | "getEnvironmentId">;
type DaemonAdapter = InstructionAdapter & Pick<LocalConnectorAdapter, "getEnvironmentId">;

const credentialMessages = {
  host_revoked: "Connector host was unlinked.",
  token_expired: "Connector credential has expired.",
  missing_credential: "Connector credential is missing. Pair this host again.",
  credential_rejected: "Server rejected the connector credential. Pair this host again.",
};

export class ConnectorCredentialError extends Error {
  readonly code: keyof typeof credentialMessages;

  constructor(code: ConnectorCredentialError["code"], wipeFailed = false, wipeError?: string) {
    const message = credentialMessages[code];
    super(wipeFailed ? `${message} ERROR: Could not erase the local credential; the revoked token may still be on disk.${wipeError ? ` ${wipeError}` : ""}` : message);
    this.code = code;
  }
}

export class ConnectorEnvironmentError extends Error {}

class T3ProbeError extends Error {
  constructor(cause: unknown) { super("Local T3 environment probe failed", { cause }); }
}

class RemoteError extends Error {
  readonly retryAfterMs: number;
  readonly status: number;

  constructor(status: number, retryAfterMs = 0) {
    super(status === 0 ? "Connector connection interrupted" : `Connector endpoint returned HTTP ${status}`);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }

  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

function serverOrigin(value: string): string {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.pathname !== "/" || /[?#]/.test(value) ||
      !(url.protocol === "https:" || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/.test(value))) {
    throw new Error("Connector server must be an HTTPS origin or an HTTP loopback origin");
  }
  if (url.protocol === "http:" && url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.origin;
}

async function request(
  origin: string, path: string, fetcher: typeof fetch,
  { payload, privateKeyPem, credential, signal, now = Date.now }: {
    payload?: object;
    privateKeyPem?: string;
    credential?: ConnectorCredential;
    signal: AbortSignal;
    now?: () => number;
  },
): Promise<Response> {
  const method = payload === undefined ? "GET" : "POST";
  const body = payload === undefined ? "" : JSON.stringify(payload);
  const headers: Record<string, string> = method === "GET"
    ? { Accept: "text/event-stream" }
    : { "Content-Type": "application/json" };
  if (privateKeyPem !== undefined) {
    const timestamp = String(now());
    const nonce = randomUUID();
    headers["X-Ostrom-Timestamp"] = timestamp;
    headers["X-Ostrom-Nonce"] = nonce;
    headers["X-Ostrom-Signature"] = signPopRequest({ method, path, timestamp, nonce, body, privateKeyPem });
  }
  if (credential !== undefined) {
    headers.Authorization = `Bearer ${credential.connectorToken}`;
    headers["X-Ostrom-Host"] = credential.hostId;
  }

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), requestTimeoutMs);
  const requestSignal = AbortSignal.any([signal, timeout.signal]);
  try {
    const response = await fetcher(origin + path, {
      method, headers, ...(payload === undefined ? {} : { body }), signal: requestSignal, redirect: "manual",
    });
    if (response.ok) return response;
    if (response.status === 401 && credential !== undefined) {
      const failure = await response.json().catch(() => null) as { code?: unknown } | null;
      const code = failure?.code;
      throw new ConnectorCredentialError(code === "host_revoked" || code === "token_expired" ? code : "credential_rejected");
    }
    await response.body?.cancel();
    const retryAfter = response.headers.get("retry-after") ?? "";
    const retryAfterMs = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1_000 : Date.parse(retryAfter) - now();
    throw new RemoteError(response.status, Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs) : 0);
  } catch (error) {
    if (error instanceof ConnectorCredentialError) throw error;
    signal.throwIfAborted();
    if (error instanceof RemoteError) throw error;
    throw new RemoteError(0);
  } finally {
    clearTimeout(timer);
  }
}

export interface ConnectorPairingCode {
  userCode: string;
  keyFingerprint: string;
  expiresAt: string;
}

export async function runConnectorPair({
  hostLabel, serverUrl, serverKeyFingerprint, stateDir, t3Url = defaultLocalT3Url, t3TokenPath, t3OAuth, localAdapter,
  chiefPmSessionId, chiefPmEnvironmentId, onCode, signal = new AbortController().signal,
  fetcher = fetch, now = Date.now,
}: {
  hostLabel: string;
  serverUrl: string;
  serverKeyFingerprint?: string | undefined;
  stateDir: string;
  t3Url?: string;
  t3TokenPath?: string;
  t3OAuth?: ConnectorT3OAuthOptions;
  localAdapter?: Pick<LocalConnectorAdapter, "getEnvironmentId">;
  chiefPmSessionId?: string;
  chiefPmEnvironmentId?: string;
  onCode(code: ConnectorPairingCode): void | Promise<void>;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  now?: () => number;
}): Promise<{ hostId: string; expiresAt: string; statePath: string }> {
  if (serverKeyFingerprint === undefined || !/^[a-f0-9]{64}$/.test(serverKeyFingerprint)) {
    throw new Error("Pairing requires a 64-character lowercase hex server key fingerprint. Set --server-key-fingerprint or OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT.");
  }
  const origin = serverOrigin(serverUrl);
  t3Url = loopbackT3Url(t3Url);
  const tokenFile = t3TokenPath === undefined ? {} : { t3TokenPath };
  const verifiedT3 = localAdapter === undefined && t3OAuth !== undefined && t3TokenPath !== undefined
    ? await prepareConnectorT3({ t3Url, t3TokenPath, oauth: t3OAuth, signal })
    : { ...tokenFile, t3EnvironmentId: await (localAdapter ?? new T3LocalAdapter({ t3Url, ...tokenFile })).getEnvironmentId(signal) };
  const keys = generateEd25519Keypair();
  const keyFingerprint = computeKeyFingerprint(keys.publicKeySpki);
  const response = await request(origin, api + "/pair/start", fetcher, {
    payload: { hostLabel, connectorKind: "t3", publicKeySpki: keys.publicKeySpki, detectedTools: ["t3"] },
    signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]), now,
  });
  const start = await response.json() as ConnectorPairingCode & { deviceCode: string; pollIntervalMs: number; serverPublicKeySpki?: string };
  const deadline = Date.parse(start.expiresAt);
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(start.userCode) || start.keyFingerprint !== keyFingerprint ||
      !connectorTokenPattern.test(start.deviceCode) || !Number.isFinite(deadline) ||
      !Number.isSafeInteger(start.pollIntervalMs) || start.pollIntervalMs <= 0) {
    throw new Error("Invalid connector pairing response");
  }
  if (start.serverPublicKeySpki !== undefined && computeKeyFingerprint(start.serverPublicKeySpki) !== serverKeyFingerprint) {
    throw new Error("Connector server key fingerprint does not match the configured pin; no pairing code was shown");
  }
  await onCode({ userCode: start.userCode, keyFingerprint, expiresAt: start.expiresAt });
  for (let remaining = deadline - now(); remaining > 0; remaining = deadline - now()) {
    const pollSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(requestTimeoutMs, remaining))]);
    const poll = await request(origin, api + "/pair/poll", fetcher, {
      payload: { deviceCode: start.deviceCode }, privateKeyPem: keys.privateKeyPem, signal: pollSignal, now,
    });
    const pairing = await poll.json() as ConnectorCredential & Pick<ConnectorState, "expiresAt" | "serverPublicKeySpki"> & {
      status: "pending" | "denied" | "expired" | "approved";
    };
    if (pairing.status === "denied") throw new Error("Connector pairing was denied");
    if (pairing.status === "expired") break;
    if (pairing.status === "pending") {
      await delay(Math.min(start.pollIntervalMs, Math.max(0, deadline - now())), undefined, { signal });
      continue;
    }
    const { hostId, expiresAt, serverPublicKeySpki, connectorToken } = pairing;
    if (pairing.status !== "approved" || typeof hostId !== "string" || typeof connectorToken !== "string" ||
        !connectorTokenPattern.test(connectorToken) || !(Date.parse(expiresAt) > now())) {
      throw new Error("Invalid connector approval response");
    }
    if (computeKeyFingerprint(serverPublicKeySpki) !== serverKeyFingerprint) {
      throw new Error("Connector server key fingerprint does not match the configured pin after approval");
    }
    const statePath = await writeConnectorState(stateDir, {
      ...keys, ...verifiedT3, t3Url, hostId, hostLabel, connectorKind: "t3", serverUrl: origin, keyFingerprint, connectorToken,
      expiresAt, serverPublicKeySpki, runtimeCeiling: "approval-required",
      ...(chiefPmSessionId === undefined ? {} : { chiefPmSessionId }),
      ...(chiefPmEnvironmentId === undefined ? {} : { chiefPmEnvironmentId }),
    });
    return { hostId, expiresAt, statePath };
  }
  throw new Error("Connector pairing expired");
}

async function* eventStream(response: Response): AsyncGenerator<{ event: string; data: string }> {
  if (response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "text/event-stream" || !response.body) {
    await response.body?.cancel();
    throw new Error("Connector endpoint did not return an event stream");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const maxFrameSize = 2 * 1024 * 1024;
  let buffer = "";
  let event = "";
  let data = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      while (true) {
        const end = buffer.search(/[\r\n]/);
        if (end < 0 || (!done && buffer[end] === "\r" && end === buffer.length - 1)) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (buffer.startsWith("\r\n", end) ? 2 : 1));
        if (!line) {
          if (data || event === "revoked") yield { event, data: data.slice(0, -1) };
          event = "";
          data = "";
        } else if (line.startsWith("event:") || line === "event") {
          event = line.slice(line[6] === " " ? 7 : 6);
        } else if (line.startsWith("data:") || line === "data") {
          data += line.slice(line[5] === " " ? 6 : 5) + "\n";
        }
        if (event.length + data.length > maxFrameSize) throw new Error("Connector event is too large");
      }
      if (done) return;
      if (buffer.length > maxFrameSize) throw new Error("Connector event line is too large");
    }
  } catch {
    throw new RemoteError(0);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function verifiedInstruction(data: string, publicKey: string): InstructionEnvelope | undefined {
  try {
    const frame = JSON.parse(data) as SignedInstructionEnvelope;
    if (typeof frame.signatureB64 !== "string" || !verifyInstructionEnvelope(frame, publicKey)) return undefined;
    const parsed = JSON.parse(frame.payload) as InstructionEnvelope;
    if (typeof parsed.instructionId === "string" && parsed.instructionId.length > 0 && parsed.instructionId.length <= 128) return parsed;
  } catch {
    // Malformed frames without a verified instruction ID cannot be acknowledged.
  }
}

function checkDeadline(envelope: InstructionEnvelope, now: number, oldestIssuedAt: number): number {
  if (typeof envelope.issuedAt !== "string" || typeof envelope.expiresAt !== "string") {
    throw new ConnectorInstructionError("invalid_instruction", "Invalid connector instruction timestamps");
  }
  const expiresAt = Date.parse(envelope.expiresAt);
  const issuedAt = Date.parse(envelope.issuedAt);
  if (now > expiresAt) throw new ConnectorInstructionError("instruction_expired", "Connector instruction expired");
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt < issuedAt ||
      expiresAt - issuedAt > CONNECTOR_INSTRUCTION_TTL_MS || expiresAt - now > CONNECTOR_INSTRUCTION_TTL_MS) {
    throw new ConnectorInstructionError("invalid_instruction", "Connector instruction exceeds the 30-second validity window");
  }
  if (issuedAt < oldestIssuedAt) {
    throw new ConnectorInstructionError("stale_instruction", "Connector instruction predates daemon startup");
  }
  return expiresAt;
}

const readActions = new Set(["list_projects", "list_models", "list_sessions", "read_session"]);
const normalizeId = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";

function assertWriteTarget(
  envelope: InstructionEnvelope, state: ConnectorState, t3Url: string, env: NodeJS.ProcessEnv,
): void {
  // A deployment override may add a protected target to the one pinned at pairing.
  const sessions = [state.chiefPmSessionId, env.OSTROM_M4_CHIEF_PM_SESSION_ID].map(normalizeId).filter(Boolean);
  const environments = [state.chiefPmEnvironmentId, env.OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID].map(normalizeId).filter(Boolean);
  const payload = envelope.payload as { environmentId?: unknown } | undefined;
  const environmentTargets = [state.hostId, state.t3EnvironmentId, payload?.environmentId].map(normalizeId);
  if (sessions.includes(normalizeId(envelope.sessionId)) ||
      environmentTargets.some((target) => environments.includes(target))) {
    throw new ConnectorInstructionError("chief_pm_protected", "Writes targeting the Chief PM are prohibited");
  }
  if ((!sessions.length && !environments.length) ||
      (environments.length && (!normalizeId(state.t3EnvironmentId) || t3Url !== loopbackT3Url(state.t3Url)))) {
    throw new ConnectorInstructionError("policy_unconfigured", "Configure the Chief PM and verify the paired local T3 environment before writing");
  }
}

async function performInstruction(
  envelope: InstructionEnvelope, state: ConnectorState, t3Url: string, env: NodeJS.ProcessEnv,
  seen: Map<string, number>, adapter: InstructionAdapter, signal: AbortSignal, now: () => number, oldestIssuedAt: number,
): Promise<ConnectorResult> {
  const { instructionId, action } = envelope;
  try {
    signal.throwIfAborted();
    if (envelope.hostId !== state.hostId) {
      throw new ConnectorInstructionError("wrong_host", "Connector instruction targets a different host");
    }
    const time = now();
    const expiresAt = checkDeadline(envelope, time, oldestIssuedAt);
    for (const [id, seenUntil] of seen) {
      if (seenUntil > time) break;
      seen.delete(id);
    }
    if (seen.has(instructionId)) throw new ConnectorInstructionError("duplicate_instruction", "Connector instruction was already received");
    seen.set(instructionId, time + replayWindowMs);
    const write = !readActions.has(action);
    if (write) assertWriteTarget(envelope, state, t3Url, env);
    const instruction = parseLocalInstruction(envelope);
    const instructionSignal = AbortSignal.any([signal, AbortSignal.timeout(expiresAt - time + 1)]);
    if (instruction.action === "start_session") {
      if (instruction.request.runtimeCeiling === "full-access" && state.runtimeCeiling !== "full-access") {
        throw new ConnectorInstructionError("runtime_ceiling", "Full access is disabled on this connector");
      }
    } else if (write && "sessionId" in instruction.request) {
      const session = await adapter.readSession(state.hostId, instruction.request.sessionId, instructionSignal);
      if (session.sessionId !== instruction.request.sessionId || session.hostId !== state.hostId) {
        throw new ConnectorInstructionError("wrong_session", "Local T3 returned a different session");
      }
      if (session.runtimeCeiling !== "approval-required" && state.runtimeCeiling !== "full-access") {
        throw new ConnectorInstructionError("runtime_ceiling", "Full access is disabled on this connector");
      }
      if (instruction.action === "send_message") {
        instruction.request.mode = resolveSendDeliveryMode(session, instruction.request.mode).effectiveMode;
      }
    }
    checkDeadline(envelope, now(), oldestIssuedAt);
    instructionSignal.throwIfAborted();
    let environmentId: string;
    try {
      environmentId = await adapter.getEnvironmentId(instructionSignal);
    } catch (error) {
      if (signal.aborted || isLocalT3AuthError(error)) throw error;
      throw new T3ProbeError(error);
    }
    if (environmentId !== state.t3EnvironmentId) {
      throw new ConnectorEnvironmentError("Local T3 environment does not match the paired environment. Pair this host again.");
    }
    const result = await adapter.execute(instruction, instructionSignal);
    return { instructionId, ok: true, ...(result === undefined ? {} : { result }) };
  } catch (error) {
    if (isLocalT3AuthError(error)) throw error;
    signal.throwIfAborted();
    if (error instanceof ConnectorInstructionError) {
      return { instructionId, ok: false, errorCode: error.code, errorMessage: error.message };
    }
    if (error instanceof ConnectorEnvironmentError) {
      throw error;
    }
    if (error instanceof T3ProbeError) {
      return { instructionId, ok: false, errorCode: "t3_unreachable", errorMessage: "Local T3 environment could not be verified because T3 is unreachable" };
    }
    if (now() > Date.parse(envelope.expiresAt)) {
      return { instructionId, ok: false, errorCode: "instruction_expired", errorMessage: "Connector instruction expired" };
    }
    return { instructionId, ok: false, errorCode: "t3_action_failed", errorMessage: "Local T3 action failed" };
  }
}

async function wait(ms: number, signal: AbortSignal): Promise<void> {
  while (ms > maxTimerMs) {
    await delay(maxTimerMs, undefined, { signal });
    ms -= maxTimerMs;
  }
  await delay(ms, undefined, { signal });
}

export async function runConnectorDaemon({
  stateDir, hostId, t3Url, t3TokenPath, localAdapter, heartbeatMs = 60_000, signal: shutdown, fetcher = fetch, now = Date.now,
  env = process.env, startupClockSkewMs = 5_000,
}: {
  stateDir: string;
  hostId: string;
  t3Url?: string;
  t3TokenPath?: string;
  localAdapter?: DaemonAdapter;
  heartbeatMs?: number;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  startupClockSkewMs?: number;
}): Promise<void> {
  const daemonStartedAtMs = now();
  const oldestIssuedAt = daemonStartedAtMs - startupClockSkewMs;
  const state = await readConnectorState(stateDir, hostId);
  if (state.connectorToken === undefined) throw new ConnectorCredentialError("missing_credential");
  const credential = { hostId, connectorToken: state.connectorToken };
  const lifetime = new AbortController();
  const signal = shutdown === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, shutdown]);
  const expiresAt = Date.parse(state.expiresAt);
  const seen = new Map<string, number>();

  try {
    if (expiresAt <= now()) throw new ConnectorCredentialError("token_expired");
    if (signal.aborted) return;
    const origin = serverOrigin(state.serverUrl);
    const localUrl = loopbackT3Url(t3Url ?? state.t3Url);
    const adapter = localAdapter ?? new T3LocalAdapter({
      ...state, t3Url: localUrl, ...(t3TokenPath === undefined ? {} : { t3TokenPath }),
    });
    const pairedEnvironmentId = state.t3EnvironmentId;
    if (!pairedEnvironmentId?.trim()) throw new ConnectorEnvironmentError("Connector has no paired T3 environment. Pair this host again.");
    const terminalFailure = Promise.withResolvers<never>();

    async function connect(): Promise<void> {
      let backoff = 1_000;
      while (!signal.aborted) {
        try {
          if (await adapter.getEnvironmentId(signal) !== pairedEnvironmentId) {
            throw new ConnectorEnvironmentError("Local T3 environment does not match the paired environment. Pair this host again.");
          }
        } catch (error) {
          if (isLocalT3AuthError(error)) throw error;
          if (signal.aborted) return;
          if (error instanceof ConnectorEnvironmentError) throw error;
          console.warn("Local T3 environment probe failed; retrying connector connection", error);
          await wait(backoff * (1 + Math.random() / 4), signal);
          backoff = Math.min(30_000, backoff * 2);
          continue;
        }
        if (signal.aborted) return;
        const attempt = new AbortController();
        const attemptSignal = AbortSignal.any([signal, attempt.signal]);
        let connectedAt: number | undefined;
        let work = Promise.resolve();
        const options = { privateKeyPem: state.privateKeyPem, credential, signal: attemptSignal, now };

        async function send(path: string, payload?: object): Promise<Response> {
          try {
            return await request(origin, api + path, fetcher, payload === undefined ? options : { ...options, payload });
          } catch (error) {
            // A 401 on any request is terminal even if the event stream ends at the same time.
            if (error instanceof ConnectorCredentialError) terminalFailure.reject(error);
            throw error;
          }
        }

        async function events(): Promise<void> {
          const response = await send("/events");
          connectedAt = now();
          for await (const frame of eventStream(response)) {
            attemptSignal.throwIfAborted();
            if (frame.event === "revoked") {
              let reason: unknown;
              try {
                reason = (JSON.parse(frame.data) as { reason?: unknown }).reason;
              } catch {
                // A revoked event is terminal even when no reason was sent.
              }
              const revoked = new ConnectorCredentialError(reason === "token_expired" ? reason : "host_revoked");
              attempt.abort(revoked);
              throw revoked;
            }
            if (frame.event !== "instruction") continue;
            const envelope = verifiedInstruction(frame.data, state.serverPublicKeySpki);
            if (envelope === undefined) continue;
            // Serialize T3 actions while keeping the SSE reader free to receive revocations.
            work = work.then(async () => {
              const result = await performInstruction(envelope, state, localUrl, env, seen, adapter, attemptSignal, now, oldestIssuedAt);
              const size = Buffer.byteLength(JSON.stringify(result), "utf8");
              const payload = size <= CONNECTOR_MAX_BODY_BYTES ? result : {
                instructionId: result.instructionId, ok: false,
                errorCode: "result_too_large", errorMessage: "Local T3 result exceeds the connector response limit",
              };
              try {
                const receipt = await send("/results", payload);
                await receipt.body?.cancel();
              } catch (error) {
                // The edge no longer wants results for unknown or timed-out instructions.
                if (!(error instanceof RemoteError && error.status === 404)) throw error;
              }
            }).catch(async (error: unknown) => {
              if (isLocalT3AuthError(error)) {
                try {
                  const receipt = await request(origin, api + "/results", fetcher, {
                    ...options, payload: {
                      instructionId: envelope.instructionId, ok: false,
                      errorCode: "t3_auth_expired", errorMessage: localT3AuthMessage,
                    },
                  });
                  await receipt.body?.cancel();
                } catch {
                  // Reporting a T3 failure is best effort, including when the edge has disconnected.
                }
                terminalFailure.reject(error);
              }
              if (error instanceof ConnectorEnvironmentError) {
                try {
                  const receipt = await send("/results", {
                    instructionId: envelope.instructionId, ok: false,
                    errorCode: "t3_environment_mismatch", errorMessage: error.message,
                  });
                  await receipt.body?.cancel();
                } catch {
                  // The environment mismatch remains terminal even if its immediate reply fails.
                }
              }
              if (!attemptSignal.aborted) attempt.abort(error);
            });
          }
          throw new RemoteError(0);
        }

        async function heartbeat(): Promise<void> {
          while (!attemptSignal.aborted) {
            await delay(heartbeatMs, undefined, { signal: attemptSignal });
            const response = await send("/heartbeat", {});
            await response.body?.cancel();
          }
        }

        let retryAfter = 0;
        try {
          await Promise.race([events(), heartbeat()]);
        } catch (error) {
          if (signal.aborted) return;
          const failure: unknown = attempt.signal.aborted ? attempt.signal.reason : error;
          if (!(failure instanceof RemoteError && failure.retryable)) throw failure;
          retryAfter = failure.retryAfterMs;
        } finally {
          attempt.abort();
        }
        await work;
        if (connectedAt !== undefined && now() - connectedAt >= 30_000) backoff = 1_000;
        await wait(Math.max(retryAfter, Math.min(30_000, backoff * (1 + Math.random() / 4))), signal);
        backoff = Math.min(30_000, backoff * 2);
      }
    }

    async function expire(): Promise<never> {
      await wait(Math.max(0, expiresAt - now()), signal);
      throw new ConnectorCredentialError("token_expired");
    }

    await Promise.race([terminalFailure.promise, connect(), expire()]);
  } catch (error) {
    if (error instanceof ConnectorCredentialError) {
      lifetime.abort();
      try {
        await clearConnectorToken(stateDir, hostId, credential.connectorToken);
      } catch (wipeError) {
        throw new ConnectorCredentialError(error.code, true, wipeError instanceof Error ? wipeError.message : "unknown error");
      }
      throw error;
    }
    if (isLocalT3AuthError(error) || !shutdown?.aborted) throw error;
  } finally {
    lifetime.abort();
  }
}
