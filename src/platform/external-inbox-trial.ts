import {
  generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject,
} from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";

import { PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { listenTrial, startExternalInboxBridge } from "./external-inbox-http.ts";
import {
  a2aVersion, canonicalJson, fixtureAction, fixtureParameters, object, requestId, requestSigningInput,
  rpcPath, sha256, trialHost,
} from "./external-inbox-protocol.ts";
import type { AgentCardPin, ExternalChoice } from "./external-inbox-protocol.ts";
import type { TrialKey, TrialPrincipal } from "./external-inbox-store.ts";
import { PlatformStore } from "./store.ts";
import type { Decision } from "./types.ts";

const cardPath = "/.well-known/agent-card.json";
const fixtureOwner = ["trial-owner", "fixture.invalid"].join(String.fromCharCode(64));

export function fixtureCaller(id: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const config: TrialKey = {
    id, status: "active", publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    spkiSha256: sha256(publicKey.export({ type: "spki", format: "der" })),
  };
  return { config, privateKey };
}

export function signedHeaders(
  body: Uint8Array, audience: string, key: { config: TrialKey; privateKey: KeyObject }, options: {
    timestamp?: number; nonce?: string;
  } = {},
): Record<string, string> {
  const timestamp = String(options.timestamp ?? Date.now());
  const nonce = options.nonce ?? randomBytes(16).toString("base64url");
  const signature = sign(null, requestSigningInput(audience, key.config.id, timestamp, nonce, sha256(body)), key.privateKey);
  return {
    "a2a-version": a2aVersion, "content-type": "application/json", "x-ostrom-key-id": key.config.id,
    "x-ostrom-timestamp": timestamp, "x-ostrom-nonce": nonce, "x-ostrom-signature": signature.toString("base64"),
  };
}

export function submission(id: string, messageId: string = randomUUID()) {
  return {
    jsonrpc: "2.0", id, method: "SendMessage",
    params: {
      message: { messageId, role: "ROLE_USER", parts: [{ data: { action: fixtureAction, ...fixtureParameters } }] },
      configuration: { returnImmediately: true },
    },
  };
}

export function pollRequest(id: string, taskId: string) {
  return { jsonrpc: "2.0", id, method: "GetTask", params: { id: taskId } };
}

export async function trialRpc(
  endpoint: string, request: unknown, audience: string, key: ReturnType<typeof fixtureCaller>, timestamp = Date.now(),
): Promise<Record<string, unknown>> {
  const url = new URL(endpoint);
  if (url.protocol !== "http:" || url.hostname !== trialHost || url.pathname !== rpcPath || url.search !== ""
    || url.hash !== "" || url.username !== "" || url.password !== "") throw new Error("Invalid trial RPC endpoint");
  const body = Buffer.from(JSON.stringify(request));
  const response = await fetch(url, {
    method: "POST", body, headers: signedHeaders(body, audience, key, { timestamp }), redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  const data: unknown = await response.json();
  if (!response.ok || !object(data) || data["jsonrpc"] !== "2.0" || data["id"] !== requestId(request)
    || Object.hasOwn(data, "error") || !object(data["result"])) throw new Error(`Trial RPC refused (HTTP ${response.status})`);
  return data["result"];
}

function signedFixtureCard(url: string): AgentCardPin {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publisherKeyId = "fixture-publisher";
  const card = {
    name: "Synthetic fixture caller",
    description: "Loopback trial fixture",
    version: "1.0.0",
    supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: a2aVersion }],
    capabilities: { streaming: false },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [{ id: fixtureAction, name: "Fixture read", description: "Read one synthetic status", tags: ["fixture"] }],
  };
  const protectedHeader = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JOSE", kid: publisherKeyId })).toString("base64url");
  const payload = Buffer.from(canonicalJson(card)).toString("base64url");
  const signature = sign("sha256", Buffer.from(`${protectedHeader}.${payload}`, "ascii"), {
    key: privateKey, dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  const bytes = Buffer.from(JSON.stringify({ ...card, signatures: [{ protected: protectedHeader, signature }] }));
  return {
    bytes, sha256: sha256(bytes), protocolVersion: a2aVersion, publisherKeyId,
    publisherKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

export async function startMockExternalAgent(host: string, port = 0) {
  let pin: AgentCardPin;
  const server = createServer({ maxHeaderSize: 8 * 1024, requestTimeout: 5_000, headersTimeout: 5_000 }, (request, response) => {
    if (request.headersDistinct["host"]?.length !== 1 || request.headers.host !== `${trialHost}:${listener.port}`
      || request.headersDistinct["origin"] !== undefined) {
      response.writeHead(403, { connection: "close" }).end();
    } else if (request.method === "GET" && request.url === cardPath) {
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", connection: "close" })
        .end(pin.bytes);
    } else response.writeHead(404, { connection: "close" }).end();
  });
  const listener = await listenTrial(server, host, port);
  const url = `http://${trialHost}:${listener.port}`;
  pin = signedFixtureCard(url + rpcPath);
  return { ...listener, cardUrl: url + cardPath, pin };
}

export async function startTrialOwnerSocket(store: PlatformStore, directory: string) {
  const socketPath = join(directory, "owner.sock");
  const ownerApi = await startPlatformApiServer({ store, socketPath, env: {}, externalInboxTrialOwner: fixtureOwner });
  return { client: new PlatformApiClient(socketPath), close: ownerApi.close };
}

export async function resolveTrialDecision(client: PlatformApiClient, decisionId: string, choice: ExternalChoice, digest: string) {
  const action = `external_inbox_${choice}`;
  const { confirmationToken } = await client.request<{ confirmationToken: string }>("POST", "/v1/m4/confirmations", {
    action, decisionId, actionDigest: digest,
  });
  return client.request<Decision>("POST", `/v1/m4/decisions/${decisionId}/resolve`, {
    action, confirmationToken, actionDigest: digest,
  });
}

export async function createExternalInboxTrial(options: {
  directory: string; host: string; mockHost: string; now?: () => number;
}) {
  if (options.host !== trialHost || options.mockHost !== trialHost) throw new Error("Trial listeners require 127.0.0.1");
  const mock = await startMockExternalAgent(options.mockHost);
  const audience = randomUUID();
  const caller = fixtureCaller("fixture-caller-key");
  const principal: TrialPrincipal = { id: "fixture-caller", enabled: true, action: fixtureAction, card: mock.pin, keys: [caller.config] };
  const dbPath = join(options.directory, "trial.sqlite");
  const now = options.now ?? Date.now;
  try {
    const { store, inbox } = PlatformStore.openExternalInboxTrial(dbPath, { audience, allowlist: [principal], now });
    try {
      const bridge = await startExternalInboxBridge({ inbox, host: options.host, port: 0, now });
      try {
        const owner = await startTrialOwnerSocket(store, options.directory);
        return {
          mock, audience, caller, principal, dbPath, store, inbox, bridge, owner,
          close: async () => {
            try {
              await Promise.all([owner.close(), bridge.close(), mock.close()]);
            } finally {
              store.close();
            }
          },
        };
      } catch (error) {
        await bridge.close();
        throw error;
      }
    } catch (error) {
      store.close();
      throw error;
    }
  } catch (error) {
    await mock.close();
    throw error;
  }
}
