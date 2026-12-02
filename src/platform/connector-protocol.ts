import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify,
} from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CONNECTOR_INSTRUCTION_TTL_MS = 30_000;
export const CONNECTOR_SSE_HEARTBEAT_MS = 25_000;
export const CONNECTOR_PAIRING_TTL_MS = 600_000;
export const CONNECTOR_MAX_BODY_BYTES = 16_384;
export const CONNECTOR_MIN_TTL_DAYS = 1;
export const CONNECTOR_MAX_TTL_DAYS = 365;
export const CONNECTOR_DEFAULT_TTL_DAYS = 30;
export const CONNECTOR_DAY_MS = 86_400_000;

export type ConnectorAction =
  | "list_projects" | "list_models" | "list_sessions" | "read_session" | "start_session"
  | "send_message" | "interrupt_session" | "stop_session" | "set_session_lifecycle";

export interface InstructionEnvelope {
  instructionId: string;
  hostId: string;
  action: ConnectorAction;
  sessionId?: string;
  payload: unknown;
  reason?: string;
  issuedAt: string;
  expiresAt: string;
}

export interface SignedInstructionEnvelope {
  // Verify the UTF-8 bytes of this JSON string before parsing it.
  payload: string;
  signatureB64: string;
}

// The connector signs the POST request containing this result using PoP.
export interface ConnectorResult {
  instructionId: string;
  ok: boolean;
  result?: unknown;
  errorCode?: string;
  errorMessage?: string;
}

export interface ConnectorKeypair {
  publicKeySpki: string;
  privateKeyPem: string;
}

export function generateEd25519Keypair(): ConnectorKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKeySpki: publicKey, privateKeyPem: privateKey };
}

export function loadOrCreateServerSigningKey(stateDir: string): ConnectorKeypair {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  assertPrivate(stateDir, "directory");
  const path = join(stateDir, "connector-ed25519.pem");
  const load = () => {
    assertPrivate(path, "file");
    const privateKeyPem = readFileSync(path, "utf8");
    const key = createPrivateKey(privateKeyPem);
    if (key.asymmetricKeyType !== "ed25519") throw new Error("invalid connector signing key type");
    const publicKeySpki = createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
    return { privateKeyPem, publicKeySpki };
  };
  try {
    return load();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temp = join(stateDir, `connector-key-${randomUUID()}.tmp`);
  writeFileSync(temp, generateEd25519Keypair().privateKeyPem, { flag: "wx", mode: 0o600 });
  try {
    // Publish the complete key atomically and preserve the first key if two daemons start together.
    linkSync(temp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    unlinkSync(temp);
  }
  return load();
}

function assertPrivate(path: string, kind: "directory" | "file"): void {
  const stat = lstatSync(path);
  const uid = process.getuid?.();
  if (!(kind === "directory" ? stat.isDirectory() : stat.isFile()) || (stat.mode & 0o077) !== 0 ||
      (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`connector key ${kind} must be private and owned by the current user`);
  }
}

function ed25519PublicKey(publicKeySpki: string) {
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/.test(publicKeySpki)) {
    throw new Error("expected an SPKI PEM public key");
  }
  const key = createPublicKey(publicKeySpki);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("expected an Ed25519 public key");
  return key;
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function computeKeyFingerprint(publicKeySpki: string): string {
  return sha256Hex(ed25519PublicKey(publicKeySpki).export({ type: "spki", format: "der" }));
}

interface PopRequest {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  body: string | Buffer;
}

function popBytes({ method, path, timestamp, nonce, body }: PopRequest): Buffer {
  return Buffer.from(JSON.stringify(["ostrom-connector-pop-v1", method, path, timestamp, nonce, sha256Hex(body)]));
}

export function signPopRequest(input: PopRequest & { privateKeyPem: string }): string {
  return sign(null, popBytes(input), input.privateKeyPem).toString("base64");
}

export function verifyPopRequest(input: PopRequest & {
  signatureB64: string;
  publicKeySpki: string;
  nowMs: number;
  maxSkewMs?: number;
}): boolean {
  const { timestamp, nonce, signatureB64, publicKeySpki, nowMs, maxSkewMs = 30_000 } = input;
  const unixMs = /^\d{1,15}$/.test(timestamp) ? Number(timestamp) : NaN;
  if (!Number.isFinite(unixMs) || Math.abs(nowMs - unixMs) > maxSkewMs ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return false;
  return verifyBytes(popBytes(input), signatureB64, publicKeySpki);
}

function verifyBytes(bytes: Buffer, signatureB64: string, publicKeySpki: string): boolean {
  if (!/^[A-Za-z0-9+/]{86}==$/.test(signatureB64)) return false;
  try {
    return verify(null, bytes, ed25519PublicKey(publicKeySpki), Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

export function signInstructionEnvelope(envelope: InstructionEnvelope, serverPrivateKeyPem: string): SignedInstructionEnvelope {
  const payload = JSON.stringify(envelope);
  return { payload, signatureB64: sign(null, Buffer.from(payload, "utf8"), serverPrivateKeyPem).toString("base64") };
}

export function verifyInstructionEnvelope(signed: SignedInstructionEnvelope, serverPublicKeySpki: string): boolean {
  return typeof signed.payload === "string" &&
    verifyBytes(Buffer.from(signed.payload, "utf8"), signed.signatureB64, serverPublicKeySpki);
}

export class NonceReplayCache {
  private readonly entries = new Map<string, { scope: string; expiresAt: number }>();
  private readonly scopeSizes = new Map<string, number>();
  private readonly maxPerScope: number;
  private readonly maxEntries: number;

  constructor({ maxPerScope, maxEntries }: { maxPerScope: number; maxEntries: number }) {
    this.maxPerScope = maxPerScope;
    this.maxEntries = maxEntries;
  }

  accept(scope: string, nonce: string, nowMs: number): boolean {
    for (const [key, { scope: expiredScope, expiresAt }] of this.entries) {
      if (expiresAt >= nowMs) break;
      this.entries.delete(key);
      const remaining = (this.scopeSizes.get(expiredScope) ?? 0) - 1;
      if (remaining === 0) this.scopeSizes.delete(expiredScope);
      else this.scopeSizes.set(expiredScope, remaining);
    }
    const key = JSON.stringify([scope, nonce]);
    const scopeSize = this.scopeSizes.get(scope) ?? 0;
    // Fail closed at capacity. Eviction of valid entries would allow their replay.
    if (this.entries.has(key) || scopeSize >= this.maxPerScope || this.entries.size >= this.maxEntries) return false;
    this.entries.set(key, { scope, expiresAt: nowMs + 60_000 });
    this.scopeSizes.set(scope, scopeSize + 1);
    return true;
  }
}
