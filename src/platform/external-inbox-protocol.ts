import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";

export const trialHost = "127.0.0.1";
export const rpcPath = "/a2a/rpc";
export const a2aVersion = "1.0";
export const fixtureAction = "read_fixture_status";
export const fixtureParameters = Object.freeze({ fixtureId: "demo" });
export const externalChoices = ["approve", "reject", "quarantine_drop"] as const;
export type ExternalChoice = typeof externalChoices[number];
export const uuidPattern = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export const digestPattern = /^[a-f\d]{64}$/;
const rpcId = /^[A-Za-z0-9_-]{1,64}$/;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type ObjectValue = Record<string, unknown>;

export function object(value: unknown): value is ObjectValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function fields(value: ObjectValue, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

export function strictJson(bytes: Uint8Array): unknown {
  const source = decoder.decode(bytes);
  const value: unknown = JSON.parse(source);
  // JSON.parse checks syntax. Scan only tokens that affect object scopes and compare
  // decoded member names so an escaped spelling cannot bypass duplicate detection.
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/g;
  const scopes: (Set<string> | null)[] = [];
  for (const match of source.matchAll(tokens)) {
    const token = match[0];
    if (token === "{") scopes.push(new Set());
    else if (token === "[") scopes.push(null);
    else if (token === "}" || token === "]") scopes.pop();
    else if (token.startsWith('"') && source[nextNonWhitespace(source, match.index + token.length)] === ":") {
      const keys = scopes.at(-1);
      if (keys == null) throw new SyntaxError("invalid JSON member");
      const key = JSON.parse(token) as string;
      if (keys.has(key)) throw new SyntaxError("duplicate JSON member");
      keys.add(key);
    }
  }
  return value;
}

function nextNonWhitespace(source: string, offset: number): number {
  while (offset < source.length && /[ \t\r\n]/.test(source.charAt(offset))) offset++;
  return offset;
}

// RFC 8785 uses ECMAScript primitive serialization and UTF-16 code-unit key order.
export function canonicalJson(value: unknown): string {
  if (typeof value === "string" && !value.isWellFormed()) throw new SyntaxError("invalid JSON string");
  if (typeof value === "number" && !Number.isFinite(value)) throw new SyntaxError("invalid JSON number");
  if (value === null || ["boolean", "string", "number"].includes(typeof value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (object(value)) {
    return `{${Object.keys(value).sort().map((key) => `${canonicalJson(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new SyntaxError("invalid JSON value");
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function actionDigest(principal: string, bodySha256: string, expiresAt: string): string {
  return sha256(canonicalJson(["ostrom-external-action-v1", principal, bodySha256, fixtureAction, fixtureParameters, expiresAt]));
}

export function isExternalDecisionEvidence(evidence: unknown): evidence is ObjectValue {
  return object(evidence) && evidence["kind"] === "external_action";
}

export function externalDecisionDigest(evidence: unknown): string | null {
  return isExternalDecisionEvidence(evidence) && typeof evidence["actionDigest"] === "string"
    && digestPattern.test(evidence["actionDigest"]) ? evidence["actionDigest"] : null;
}

export function requestSigningInput(audience: string, keyId: string, timestamp: string, nonce: string, bodySha256: string): Buffer {
  return Buffer.from(JSON.stringify(["ostrom-a2a-inbox-v1", audience, keyId, "POST", rpcPath, a2aVersion, timestamp, nonce, bodySha256]));
}

export function decodedBase64(value: unknown, encoding: "base64" | "base64url", length?: number): Buffer | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const bytes = Buffer.from(value, encoding);
  return bytes.toString(encoding) === value && (length === undefined || bytes.length === length) ? bytes : null;
}

export function readCallerKey(pem: string, pinnedDigest: string): KeyObject {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519" || sha256(key.export({ type: "spki", format: "der" })) !== pinnedDigest) {
    throw new Error("Caller key does not match its Ed25519 SPKI pin");
  }
  return key;
}

export function requestId(value: unknown): string | null {
  const id = object(value) ? value["id"] : null;
  return typeof id === "string" && rpcId.test(id) ? id : null;
}

export function envelope(value: unknown): { id: string; method: string; params: unknown } | null {
  const id = requestId(value);
  if (id === null || !object(value) || !fields(value, ["id", "jsonrpc", "method", "params"])
    || value["jsonrpc"] !== "2.0" || typeof value["method"] !== "string") return null;
  return { id, method: value["method"], params: value["params"] };
}

export function taskId(params: unknown): string | null {
  if (!object(params) || !fields(params, ["id"])) return null;
  const id = params["id"];
  return typeof id === "string" && uuidPattern.test(id) ? id.toLowerCase() : null;
}

export function messageIdentity(params: unknown): { messageId: string; messageDigest: string } | null {
  if (!object(params) || !object(params["message"])) return null;
  const id = params["message"]["messageId"];
  if (typeof id !== "string" || !uuidPattern.test(id)) return null;
  try {
    return { messageId: id.toLowerCase(), messageDigest: sha256(canonicalJson(params["message"])) };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) return null;
    throw error;
  }
}

export function validSubmission(params: unknown): boolean {
  if (!object(params) || !fields(params, ["message", "configuration"])) return false;
  const { message, configuration } = params;
  if (!object(configuration) || !fields(configuration, ["returnImmediately"]) || configuration["returnImmediately"] !== true
    || !object(message) || !fields(message, ["messageId", "role", "parts"]) || message["role"] !== "ROLE_USER") return false;
  const parts: unknown = message["parts"];
  if (!Array.isArray(parts) || parts.length !== 1 || !object(parts[0]) || !fields(parts[0], ["data"])) return false;
  const data = parts[0]["data"];
  return object(data) && fields(data, ["action", "fixtureId"])
    && data["action"] === fixtureAction && data["fixtureId"] === fixtureParameters.fixtureId;
}

const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";
const strings = (value: unknown): boolean => Array.isArray(value) && value.every(nonEmpty);
const optional = (value: unknown, validate: (input: unknown) => boolean): boolean => value === undefined || validate(value);
function absoluteUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  return url !== null && (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === trialHost))
    && url.username === "" && url.password === "";
}

// Validate the trial subset of AgentCard, AgentInterface, AgentCapabilities,
// AgentProvider, AgentSkill and AgentCardSignature in the pinned a2a.proto.
function cardPayload(value: unknown): ObjectValue | null {
  if (!object(value) || !fields(value,
    ["name", "description", "supportedInterfaces", "version", "capabilities", "defaultInputModes", "defaultOutputModes", "skills", "signatures"],
    ["provider", "documentationUrl", "iconUrl"])) return null;
  const { name, description, version, defaultInputModes, defaultOutputModes, documentationUrl, iconUrl,
    supportedInterfaces, capabilities, skills, provider } = value;
  if (![name, description, version].every(nonEmpty) || !strings(defaultInputModes) || !strings(defaultOutputModes)
    || !optional(documentationUrl, absoluteUrl) || !optional(iconUrl, absoluteUrl)
    || !optional(provider, (item) => object(item) && fields(item, ["url", "organization"])
      && absoluteUrl(item["url"]) && nonEmpty(item["organization"]))) return null;
  if (!Array.isArray(supportedInterfaces) || !supportedInterfaces.every((item: unknown) =>
    object(item) && fields(item, ["url", "protocolBinding", "protocolVersion"]) && absoluteUrl(item["url"])
      && nonEmpty(item["protocolBinding"]) && nonEmpty(item["protocolVersion"]))
    || !supportedInterfaces.some((item: unknown) =>
      object(item) && item["protocolVersion"] === a2aVersion && item["protocolBinding"] === "JSONRPC")) return null;
  const flags = ["streaming", "pushNotifications", "extendedAgentCard"];
  if (!object(capabilities) || !fields(capabilities, [], flags)
    || !Object.values(capabilities).every((flag) => typeof flag === "boolean")) return null;
  if (!Array.isArray(skills) || skills.length === 0 || !skills.every((item: unknown) =>
    object(item) && fields(item, ["id", "name", "description", "tags"], ["examples", "inputModes", "outputModes"])
      && [item["id"], item["name"], item["description"]].every(nonEmpty) && strings(item["tags"])
      && ["examples", "inputModes", "outputModes"].every((key) => optional(item[key], strings)))) return null;
  return {
    name, description, version, defaultInputModes, defaultOutputModes, supportedInterfaces, capabilities,
    skills: skills.map((item: ObjectValue) => Object.fromEntries(Object.entries(item)
      .filter(([key, entry]) => !["examples", "inputModes", "outputModes"].includes(key) || (entry as unknown[]).length > 0))),
    ...(provider === undefined ? {} : { provider }),
    ...(documentationUrl === undefined ? {} : { documentationUrl }),
    ...(iconUrl === undefined ? {} : { iconUrl }),
  };
}

export interface AgentCardPin {
  bytes: Uint8Array;
  sha256: string;
  publisherKey: string;
  publisherKeyId: string;
  protocolVersion: typeof a2aVersion;
}

export function verifyAgentCard(pin: AgentCardPin): void {
  if (pin.protocolVersion !== a2aVersion || sha256(pin.bytes) !== pin.sha256) throw new Error("Agent Card pin mismatch");
  const publisherKey = createPublicKey(pin.publisherKey);
  if (!nonEmpty(pin.publisherKeyId) || publisherKey.asymmetricKeyType !== "ec"
    || publisherKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("Invalid Agent Card publisher key");
  const card = strictJson(pin.bytes);
  const payload = cardPayload(card);
  if (payload === null || !object(card) || !Array.isArray(card["signatures"]) || card["signatures"].length === 0) {
    throw new Error("Invalid Agent Card schema");
  }
  const canonicalPayload = Buffer.from(canonicalJson(payload)).toString("base64url");
  const signatures = card["signatures"].map((signature: unknown) => {
    if (!object(signature) || !fields(signature, ["protected", "signature"], ["header"])
      || !optional(signature["header"], object)) throw new Error("Invalid Agent Card signature");
    const protectedBytes = decodedBase64(signature["protected"], "base64url");
    const signatureBytes = decodedBase64(signature["signature"], "base64url");
    if (protectedBytes === null || signatureBytes === null) throw new Error("Invalid Agent Card signature encoding");
    const header = strictJson(protectedBytes);
    if (!object(header) || typeof header["alg"] !== "string" || typeof header["kid"] !== "string"
      || !fields(header, ["alg", "kid"], ["typ", "jku"])
      || !optional(header["typ"], (typ) => typ === "JOSE") || !optional(header["jku"], absoluteUrl)
      || (object(signature["header"]) && Object.keys(signature["header"]).some((key) => Object.hasOwn(header, key)))) {
      throw new Error("Invalid Agent Card protected header");
    }
    return { header, signatureBytes, signed: Buffer.from(`${signature["protected"]}.${canonicalPayload}`, "ascii") };
  });
  if (!signatures.some(({ header, signatureBytes, signed }) =>
    header["alg"] === "ES256" && header["kid"] === pin.publisherKeyId && signatureBytes.length === 64
    && verify("sha256", signed, { key: publisherKey, dsaEncoding: "ieee-p1363" }, signatureBytes))) {
    throw new Error("Unverified Agent Card publisher signature");
  }
}
