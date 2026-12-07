import { createHash, createPublicKey, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";

import type { AgentIdentityKey, IdentityShadowAttribution, IdentityShadowStatus } from "./types.ts";

export const identityKeyIdPattern = /^ed25519-[0-9a-f]{64}$/;
const timestampPattern = /^(?:0|[1-9][0-9]*)$/;
const noncePattern = /^[0-9a-f]{32}$/;
const headerNames = ["x-ostrom-key-id", "x-ostrom-timestamp", "x-ostrom-nonce", "x-ostrom-signature"] as const;
const replayTtlMs = 600_000;
const maxReplayEntries = 10_000;

type IdentityHeaders = Readonly<Record<string, readonly string[] | undefined>>;

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readPublicKey(der: Buffer): KeyObject {
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

export function isRegisteredIdentityKey(keyId: unknown, publicKeySpkiB64: unknown): boolean {
  // An Ed25519 SPKI is 44 bytes or 60 standard base64 characters.
  if (typeof keyId !== "string" || !identityKeyIdPattern.test(keyId)
    || typeof publicKeySpkiB64 !== "string" || publicKeySpkiB64.length !== 60) return false;
  try {
    const der = Buffer.from(publicKeySpkiB64, "base64");
    if (der.toString("base64") !== publicKeySpkiB64 || keyId !== `ed25519-${sha256(der)}`) return false;
    const key = readPublicKey(der);
    return key.asymmetricKeyType === "ed25519" && key.export({ format: "der", type: "spki" }).equals(der);
  } catch {
    return false;
  }
}

export function createIdentityShadowVerifier(
  audience: string, readKey: (keyId: string) => AgentIdentityKey | null, now: () => number = Date.now,
) {
  // The map keys each nonce by key ID. In-memory tracking leaves a 5-minute replay gap across
  // restarts, acceptable in shadow mode. Enforcement needs persisted nonces or a process-start
  // cutoff for timestamps.
  const nonces = new Map<string, number>();

  return (headers: IdentityHeaders, method: string | undefined, path: string, body?: Buffer): IdentityShadowAttribution => {
    let keyId: string | null = null;
    let laneId: string | null = null;
    const result = (status: IdentityShadowStatus): IdentityShadowAttribution =>
      ({ identityStatus: status, identityKeyId: keyId, identityLaneId: laneId });
    try {
      const fields = headerNames.map((name) => headers[name]);
      if (fields.every((values) => values === undefined)) return result("unsigned");

      const [id, timestamp, nonce, signatureB64] = fields.map((values) => values?.length === 1 ? values[0] : undefined);
      if (id !== undefined && identityKeyIdPattern.test(id)) keyId = id;
      if (keyId === null || timestamp === undefined || !timestampPattern.test(timestamp)
        || nonce === undefined || !noncePattern.test(nonce) || signatureB64 === undefined
        || !/^[A-Za-z0-9+/]{86}==$/.test(signatureB64)
        || body === undefined || method === undefined || /[\r\n]/.test(path)) return result("invalid_signature");

      const signature = Buffer.from(signatureB64, "base64");
      if (signature.toString("base64") !== signatureB64) return result("invalid_signature");
      const time = now();
      if (!Number.isFinite(time) || /[\r\n]/.test(audience)) return result("verifier_error");
      if (Math.abs(time - Number(timestamp) * 1000) > 300_000) return result("expired_timestamp");

      const key = readKey(keyId);
      if (key === null) return result("unknown_key");
      laneId = key.laneId;
      if (key.status === "revoked") return result("revoked_key");

      const intent = ["ostrom-write-intent/v1", audience, method.toUpperCase(), path, sha256(body), timestamp, nonce, keyId].join("\n");
      const publicKey = readPublicKey(Buffer.from(key.publicKeySpkiB64, "base64"));
      if (!verify(null, Buffer.from(intent, "utf8"), publicKey, signature)) return result("invalid_signature");

      for (const [entry, expires] of nonces) {
        if (expires >= time) break;
        nonces.delete(entry);
      }
      const replayKey = `${keyId}:${nonce}`;
      if (nonces.has(replayKey)) return result("replayed_nonce");
      // Preserve live entries at capacity so reaching the limit cannot reopen their replay window.
      if (nonces.size >= maxReplayEntries) return result("verifier_error");
      nonces.set(replayKey, time + replayTtlMs);
      return result("verified");
    } catch {
      return result("verifier_error");
    }
  };
}
