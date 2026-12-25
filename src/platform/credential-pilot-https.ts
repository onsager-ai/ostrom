// Disposable HTTPS pilot only. No listener, account configuration or live
// route is installed. The test operator supplies the pairing independently.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { request } from "node:https";
import { TLSSocket } from "node:tls";
import {
  CONNECTOR_MAX_BODY_BYTES, NonceReplayCache, signPopRequest, verifyPopRequest,
} from "./connector-protocol.ts";
import type { PilotResult } from "./credential-pilot.ts";

const path = "/v1/pilot/call";

interface Principal {
  tenant: string;
  host: string;
  credentialId: string;
}

export interface PilotPair extends Principal {
  publicKeySpki: string;
  expiresAt: number;
}

export interface PilotAuthority {
  present(key: string, name: string, args: Record<string, unknown>, pair: PilotPair,
    stillPaired: () => boolean): PilotResult | Promise<PilotResult>;
}

export function pilotHttpsHandler(authority: PilotAuthority, tenant: string, pairs: ReadonlyMap<string, PilotPair>,
  now = Date.now) {
  const nonces = new NonceReplayCache({ maxPerScope: 1024, maxEntries: 4096 });
  return async (req: IncomingMessage, res: ServerResponse) => {
    const answer = (status: number, result: PilotResult) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(result));
    };
    const reject = () => answer(403, { exitCode: 3, error_code: "access_denied", denial_reason: "invalid_request" });
    const header = (key: string) => req.headersDistinct[key]?.length === 1 ? req.headersDistinct[key]![0]! : "";
    if (!(req.socket instanceof TLSSocket) || req.method !== "POST" || req.url !== path ||
        header("content-type") !== "application/json") return reject();
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header("authorization"))?.[1];
    if (!bearer) return reject();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > CONNECTOR_MAX_BODY_BYTES) return reject();
        chunks.push(chunk);
      }
    } catch { return reject(); }
    const body = Buffer.concat(chunks);
    let call;
    try { call = JSON.parse(body.toString("utf8")); } catch { return reject(); }
    if (!call || typeof call.credentialId !== "string" || typeof call.name !== "string" ||
        !call.args || typeof call.args !== "object" || Array.isArray(call.args) ||
        Object.keys(call).some(k => !["tenant", "host", "credentialId", "name", "args"].includes(k))) return reject();
    const pair = pairs.get(call.credentialId);
    const nowMs = now();
    if (!pair || !tenant || pair.tenant !== tenant || call.tenant !== tenant || call.host !== pair.host ||
        pair.credentialId !== call.credentialId || !Number.isFinite(nowMs) ||
        !Number.isFinite(pair.expiresAt) || nowMs >= pair.expiresAt) return reject();
    const nonce = header("x-ostrom-nonce");
    if (!verifyPopRequest({ method: "POST", path, body, timestamp: header("x-ostrom-timestamp"), nonce,
      signatureB64: header("x-ostrom-signature"), publicKeySpki: pair.publicKeySpki, nowMs }) ||
        !nonces.accept(pair.credentialId, nonce, nowMs)) return reject();
    try {
      const result = await authority.present(bearer, call.name, call.args, pair,
        () => pairs.get(pair.credentialId) === pair && now() < pair.expiresAt);
      if (call.name === "whoami" && result.exitCode === 0) result.endpoint = "https";
      answer(result.exitCode === 3 ? 403 : 200, result);
    } catch {
      // A write may have committed. Never serialize the exception or request.
      answer(503, { exitCode: 5, error_code: "unconfirmed" });
    }
  };
}

export interface PilotClient extends Principal {
  laneId: string;
  bearer: string;
  privateKeyPem: string;
  ca: string;
  port: number;
}

// No retries, redirects, proxy, agent-provided address or fallback credentials.
export async function callPilotHttps(client: PilotClient, name: string, args: Record<string, unknown>,
  proof: { timestamp: string; nonce: string } = { timestamp: String(Date.now()), nonce: randomUUID() }): Promise<PilotResult> {
  const { tenant, host, credentialId, bearer, privateKeyPem, ca, port } = client;
  const write = name === "checkpoint_add";
  const key = typeof args.idempotency_key === "string" ? args.idempotency_key : undefined;
  let sent = false;
  let result: PilotResult;
  try {
    const body = JSON.stringify({ tenant, host, credentialId, name, args });
    const { timestamp, nonce } = proof;
    const signature = signPopRequest({ method: "POST", path, body, timestamp, nonce, privateKeyPem });
    result = await new Promise<PilotResult>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method: "POST", ca, rejectUnauthorized: true,
        agent: false, signal: AbortSignal.timeout(5000), headers: {
          Authorization: "Bearer " + bearer, "Content-Type": "application/json",
          "X-Ostrom-Timestamp": timestamp, "X-Ostrom-Nonce": nonce, "X-Ostrom-Signature": signature,
        } }, async res => {
        try {
          if ((res.statusCode !== 200 && res.statusCode !== 403) ||
              res.headers["content-type"] !== "application/json") throw new Error("Unconfirmed response");
          let text = "";
          res.setEncoding("utf8");
          for await (const part of res) text += part;
          const reply = JSON.parse(text);
          if (name === "checkpoint_list" && reply?.exitCode === 0) {
            const rows = reply.checkpoints;
            if (!Array.isArray(rows) || (key !== undefined && rows.length > 1) ||
                rows.some(row => !row?.checkpoint_id || typeof row.checkpoint_id !== "string" ||
                  row.laneId !== client.laneId || row.original_author?.laneId !== client.laneId ||
                  (key !== undefined && row.idempotency_key !== key))) {
              throw new Error("Invalid receipt lookup");
            }
          }
          if (!res.complete || ![0, 2, 3, 4, 6].includes(reply?.exitCode) ||
              (res.statusCode === 403) !== (reply.exitCode === 3) ||
              (reply.exitCode === 3 && reply.error_code !== "access_denied") ||
              (reply.exitCode === 4 && !["storage_busy", "storage_unavailable"].includes(reply.error_code)) ||
              (reply.exitCode === 6 && (!write || reply.idempotency_key !== key || reply.error_code !== "idempotency_conflict")) ||
              (write && reply.exitCode !== 0 && reply.write_state !== undefined && reply.write_state !== "not_written") ||
              (write && reply.exitCode === 0 && (reply.write_state !== "committed" ||
                !key || reply.idempotency_key !== key || !reply.checkpoint_id || typeof reply.checkpoint_id !== "string" ||
                typeof reply.replayed !== "boolean" || !reply.original_author?.credentialId ||
                reply.original_author.laneId !== client.laneId))) {
            throw new Error("Invalid response");
          }
          resolve(reply);
        } catch (error) { res.destroy(); reject(error); }
      });
      req.once("error", reject);
      req.once("socket", socket => socket.once("secureConnect", () => {
        sent = true;
        req.end(body);
      }));
    });
  } catch {
    result = sent ? { exitCode: 5, error_code: "unconfirmed" } : { exitCode: 4, error_code: "unavailable_not_sent" };
  }
  if (!write) return name === "checkpoint_list" && key && result.denial_reason === "enrollment_inactive"
    ? { ...result, idempotency_key: key } : result;
  return { ...result, ...(key !== undefined && { idempotency_key: key }),
    write_state: result.write_state ?? (result.exitCode === 5 ? "unknown" : "not_written"),
    ...((result.exitCode === 5 || result.exitCode === 6) && typeof key === "string" && {
      reconcile_action: { tool: "checkpoint_list", args: { idempotency_key: key, limit: 1 } },
    }) };
}
