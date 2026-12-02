import { randomUUID } from "node:crypto";

import { T3AuthError, T3McpTransport } from "../connectors/t3/mcp-client.ts";
import {
  approveWithPairingCode, buildAuthorizationRequest, buildAuthorizeUrl, exchangeAuthorizationCode,
  generatePkcePair, registerOAuthClient, revokeOAuthToken,
} from "../connectors/t3/oauth.ts";
import type { T3AuthorizeOptions, T3OAuthAccess } from "../connectors/t3/oauth.ts";
import { deleteToken, loadToken, saveToken } from "../connectors/t3/tokens.ts";
import type { T3Project, T3ReadToolResults, T3ThreadListItem } from "../connectors/t3/types.ts";
import type { ResolvedSendDeliveryMode } from "./m4-write-policy.ts";
import type {
  InterruptSessionRequest, LifecycleActionRequest, OrchestratorAdapter, OrchestratorCapability, OrchestratorHost,
  OrchestratorSession, PairingChallenge, PairingCredential, PairingProof, PairingStartRequest, SendMessageRequest,
  StartSessionRequest,
} from "./orchestrator-adapter.ts";

interface T3Provider {
  providerInstanceId: string;
  driverKind: string;
  displayName: string | null;
  models: { id: string; label?: string }[];
}

interface T3EnvironmentLinks {
  environmentId: string;
  links: { environmentId: string; label: string; status: string; access: string; expiresAt: string }[];
}

type Access = Exclude<T3OAuthAccess, "read-only">;
interface T3AdapterOptions {
  secretDirectory: string;
  redirectUri: string | undefined;
  binding: (hostId: string, includeInactive?: boolean) => Binding | null;
}

type Binding = Pick<OrchestratorHost, "endpointUrl" | "externalEnvironmentId" | "accessCeiling"> & { tokenSecretRef: string };
interface PendingPairing {
  hostId: string;
  method: PairingStartRequest["method"];
  access: Access;
  verifier: string;
  expiresAt: number;
  authorization: T3AuthorizeOptions & { resource: string };
}

const timeoutMs = 15_000;
const pairingWindowMs = 5 * 60_000;
const sessionCapabilities = ["send", "queue", "steer", "interrupt", "stop", "settle", "archive"] as const;

export class T3AdapterError extends Error {}

export class T3PairingError extends T3AdapterError {}

export class T3ControlClient extends T3McpTransport {
  private readonly signal: AbortSignal | undefined;

  constructor(target: { mcpUrl: string }, token: string | undefined, headers: Readonly<Record<string, string>>, signal?: AbortSignal) {
    super(target, token, headers);
    this.signal = signal;
  }

  call<Result>(name: string, args: object): Promise<Result> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = this.signal === undefined ? timeout : AbortSignal.any([this.signal, timeout]);
    return this.invokeTool<Result>(name, args, signal).catch((error: unknown) => {
      if (error instanceof T3AuthError && error.status !== 403) throw error;
      // Remote tool errors may include request text or credentials.
      throw new T3AdapterError(`T3 tool ${name} failed`);
    });
  }
}

async function oauth<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    // Provider errors can include URL parameters or credentials.
    throw new T3AdapterError("T3 OAuth request failed");
  }
}

type ControlConnection = (hostId: string) => Promise<{ client: T3ControlClient; environmentId: string | undefined }>;

export class T3SessionOperations {
  protected readonly connection: ControlConnection;
  private readonly useThreadPendingState: boolean;

  constructor(connection: ControlConnection, { useThreadPendingState = false } = {}) {
    this.connection = connection;
    this.useThreadPendingState = useThreadPendingState;
  }

  async listProjects(hostId: string) {
    const { client, environmentId } = await this.connection(hostId);
    const projects: Pick<T3Project, "id" | "title">[] = [];
    let cursor: number | null = null;
    do {
      const page: { projects: T3Project[]; nextCursor: number | null } = await client.call("t3_project_list", {
        environmentId, limit: 100, cursor: cursor ?? undefined,
      });
      projects.push(...page.projects.map(({ id, title }) => ({ id, title })));
      if (page.nextCursor !== null && (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= (cursor ?? -1))) {
        throw new T3AdapterError("Invalid T3 project cursor");
      }
      cursor = page.nextCursor;
    } while (cursor !== null);
    return projects;
  }

  async listModels(hostId: string): Promise<T3Provider[]> {
    const { client, environmentId } = await this.connection(hostId);
    const { providers } = await client.call<{ providers: T3Provider[] }>("orchestrator_capabilities", { environmentId });
    return providers.map(({ providerInstanceId, driverKind, displayName, models }) => ({
      providerInstanceId, driverKind, displayName, models: models.map(({ id, label }) => ({ id, ...(label === undefined ? {} : { label }) })),
    }));
  }

  private async session(hostId: string, thread: T3ThreadListItem & { pendingRequestCount?: number; hasPendingQuestion?: boolean }, providers: T3Provider[]): Promise<OrchestratorSession> {
    const driver = providers.find((provider) => provider.providerInstanceId === thread.providerInstanceId)?.driverKind;
    if (!driver) throw new T3AdapterError("Unknown T3 session provider");
    const pendingFromThread = this.useThreadPendingState &&
      (typeof thread.hasPendingQuestion === "boolean" || typeof thread.pendingRequestCount === "number");
    let hasPendingQuestion = pendingFromThread && (thread.hasPendingQuestion === true || (thread.pendingRequestCount ?? 0) > 0);
    if (!pendingFromThread && driver.trim().toLowerCase() === "antigravity") {
      const { client, environmentId } = await this.connection(hostId);
      const { requestIds } = await client.call<{ requestIds: string[] }>(
        "t3_pending_request", { environmentId, threadId: thread.threadId, action: "list" });
      hasPendingQuestion = requestIds.length > 0;
    }
    return {
      sessionId: thread.threadId, hostId, title: thread.title, driver, hasPendingQuestion,
      runtimeCeiling: thread.runtimeMode === "approval-required" ? "approval-required" : "full-access",
      capabilities: sessionCapabilities,
    };
  }

  async listSessions(hostId: string): Promise<OrchestratorSession[]> {
    const { client, environmentId } = await this.connection(hostId);
    const [{ threads }, providers] = await Promise.all([
      client.call<T3ReadToolResults["t3_thread_list"]>("t3_thread_list", { environmentId, allProjects: true, limit: 25 }),
      this.listModels(hostId),
    ]);
    return Promise.all(threads.map((thread) => this.session(hostId, thread, providers)));
  }

  async readSession(hostId: string, sessionId: string): Promise<OrchestratorSession> {
    const { client, environmentId } = await this.connection(hostId);
    const [{ thread }, providers] = await Promise.all([
      client.call<T3ReadToolResults["t3_thread_read"]>("t3_thread_read", { environmentId, threadId: sessionId, limit: 1, runLimit: 1 }),
      this.listModels(hostId),
    ]);
    if (thread.threadId !== sessionId) throw new T3AdapterError("T3 returned a different session ID");
    return this.session(hostId, thread, providers);
  }

  async startSession(request: StartSessionRequest): Promise<OrchestratorSession> {
    const { hostId, projectId, driver, prompt, modelSelection, clientRequestId } = request;
    const title = request.title ?? "Ostrom session";
    const runtimeCeiling = request.runtimeCeiling === "full-access" ? "full-access" : "approval-required";
    const { client, environmentId } = await this.connection(hostId);
    const { threadId } = await client.call<{ threadId: string }>("t3_thread_launch", {
      environmentId, projectId, title, modelSelection, ...(prompt === undefined ? {} : { message: prompt }), runtimeMode: runtimeCeiling, clientRequestId,
    });
    if (typeof threadId !== "string" || !threadId) throw new T3AdapterError("Invalid T3 launch result");
    return { sessionId: threadId, hostId, title, driver, hasPendingQuestion: false, runtimeCeiling, capabilities: sessionCapabilities };
  }

  async sendMessage({ hostId, sessionId, message, mode, clientRequestId }: Omit<SendMessageRequest, "mode"> & { mode: ResolvedSendDeliveryMode }): Promise<void> {
    const { client, environmentId } = await this.connection(hostId);
    await client.call("t3_thread_send", { environmentId, threadId: sessionId, message, mode, clientRequestId });
  }

  interruptSession(request: InterruptSessionRequest): Promise<void> {
    return this.interrupt(request, false);
  }

  stopSession(request: InterruptSessionRequest): Promise<void> {
    return this.interrupt(request, true);
  }

  private async interrupt({ hostId, sessionId, reason, clientRequestId }: InterruptSessionRequest, stop: boolean): Promise<void> {
    const { client, environmentId } = await this.connection(hostId);
    await client.call("t3_thread_interrupt", { environmentId, threadId: sessionId, reason, stop, clientRequestId });
  }

  async setSessionLifecycle({ hostId, sessionId, action }: Omit<LifecycleActionRequest, "action"> & {
    action: Exclude<LifecycleActionRequest["action"], "stop">;
  }): Promise<void> {
    const { client, environmentId } = await this.connection(hostId);
    await client.call("t3_thread_organize", { environmentId, threadId: sessionId, action });
  }

  applyLifecycleAction(request: LifecycleActionRequest): Promise<void> {
    if (request.action === "stop") return this.stopSession({ ...request, reason: request.reason ?? "" });
    return this.setSessionLifecycle({ ...request, action: request.action });
  }
}

export class T3OrchestratorAdapter extends T3SessionOperations implements OrchestratorAdapter {
  readonly kind = "t3";
  readonly capabilities: readonly OrchestratorCapability[] = ["start", ...sessionCapabilities, "pair_oauth", "pair_code", "unlink"];
  private readonly pending = new Map<string, PendingPairing>();

  private readonly options: T3AdapterOptions;

  constructor(options: T3AdapterOptions) {
    super(async (hostId) => {
      const binding = options.binding(hostId);
      if (binding === null) throw new T3AdapterError("T3 host has no active pairing");
      const credential = await loadToken(binding.tokenSecretRef, options.secretDirectory).catch(() => null);
      if (credential === null || credential.expiresAt <= Date.now()) throw new T3AdapterError("T3 host token is unavailable");
      const mcpUrl = new URL("/mcp", binding.endpointUrl).href;
      // T3 does not accept read-only as a runtime mode. The bearer grant still caps those reads.
      const ceiling = binding.accessCeiling === "full-access" ? "full-access" : "approval-required";
      const client = new T3ControlClient({ mcpUrl }, credential.accessToken, { "t3-mode-limit": `${ceiling}/default` });
      return { client, environmentId: binding.externalEnvironmentId ?? undefined };
    });
    this.options = options;
  }

  async listHosts(hostId: string): Promise<T3EnvironmentLinks> {
    const { client } = await this.connection(hostId);
    return client.call("t3_environment_links", {});
  }

  async startPairing(request: PairingStartRequest, access: Access = "approval-required"): Promise<PairingChallenge> {
    const redirect = URL.parse(this.options.redirectUri ?? "");
    if (redirect === null || redirect.username || redirect.password || redirect.search || redirect.hash
      || (redirect.protocol !== "https:" && !(redirect.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname)))) {
      throw new T3PairingError("Configure a dashboard OAuth redirect URI before pairing");
    }
    const endpoint = new URL(request.endpointUrl);
    const resource = new URL("/mcp", endpoint).href;
    const { client_id: clientId } = await oauth(() => registerOAuthClient(new URL("/oauth/mcp/register", endpoint), {
      clientName: `Ostrom (${access})`, redirectUris: [redirect.href],
    }));
    if (typeof clientId !== "string" || !clientId) throw new T3AdapterError("Invalid T3 client registration");
    const id = randomUUID();
    const { verifier, challenge, state } = generatePkcePair();
    const authorization = { clientId, redirectUri: redirect.href, challenge, state, resource };
    const now = Date.now();
    for (const [key, pending] of this.pending) {
      if (pending.expiresAt <= now || pending.hostId === request.hostId) this.pending.delete(key);
    }
    const expiresAt = now + pairingWindowMs;
    this.pending.set(id, { hostId: request.hostId, method: request.method, access, verifier, expiresAt, authorization });
    const approvalUrl = buildAuthorizeUrl(new URL("/oauth/mcp/authorize", endpoint), authorization);
    return {
      id, method: request.method, expiresAt: new Date(expiresAt).toISOString(),
      instructions: request.method === "oauth" ? `Open the approval URL and select ${access}.` : "Paste the host pairing code.",
      ...(request.method === "oauth" ? { approvalUrl: approvalUrl.href } : {}),
    };
  }

  async approvePairing(hostId: string, challengeId: string, proof: PairingProof, access: Access = "approval-required"): Promise<PairingCredential> {
    const pending = this.pending.get(challengeId);
    if (!pending || pending.hostId !== hostId || pending.expiresAt <= Date.now() || pending.access !== access) {
      throw new T3PairingError("Invalid or expired T3 pairing challenge");
    }
    const { authorization } = pending;
    const issuer = new URL(authorization.resource).origin;
    let code = proof.code;
    if (pending.method === "oauth") {
      if (proof.state !== authorization.state || proof.issuer !== issuer) throw new T3PairingError("Invalid T3 OAuth callback");
    } else if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/.test(code)) {
      throw new T3PairingError("Invalid T3 pairing code");
    }
    this.pending.delete(challengeId);
    if (pending.method === "code") {
      const { redirectTo } = await oauth(() => approveWithPairingCode(issuer, {
        authorization: buildAuthorizationRequest(authorization), access, code,
      }));
      const returned = typeof redirectTo === "string" ? URL.parse(redirectTo) : null;
      const redirect = new URL(authorization.redirectUri);
      if (returned?.origin !== redirect.origin || returned.pathname !== redirect.pathname
        || returned.username || returned.password || returned.hash || returned.searchParams.has("error")
        || returned.searchParams.get("state") !== authorization.state || returned.searchParams.get("iss") !== issuer) {
        throw new T3PairingError("Invalid T3 pairing redirect");
      }
      code = returned.searchParams.get("code") ?? "";
      if (!code) throw new T3PairingError("T3 pairing approval was declined");
    }
    const token = await oauth(() => exchangeAuthorizationCode(new URL("/oauth/mcp/token", issuer), {
      ...authorization, code, verifier: pending.verifier, access,
    }));
    const tokenSecretRef = randomUUID();
    try {
      await saveToken(tokenSecretRef, token, this.options.secretDirectory);
      return { tokenSecretRef, tokenExpiresAt: new Date(token.expiresAt).toISOString() };
    } catch {
      await this.revoke(issuer, token.accessToken);
      throw new T3AdapterError("Could not persist the T3 bearer grant");
    }
  }

  private revoke(endpoint: string, token: string): Promise<void> {
    return oauth(() => revokeOAuthToken(new URL("/oauth/mcp/revoke", endpoint), token));
  }

  async discardCredential(endpoint: string, ref: string): Promise<void> {
    const token = await loadToken(ref, this.options.secretDirectory);
    if (token !== null) await this.revoke(endpoint, token.accessToken);
    await deleteToken(ref, this.options.secretDirectory);
  }

  async unlinkHost(hostId: string): Promise<void> {
    const binding = this.options.binding(hostId, true);
    // Direct OAuth grants are revoked at the issuer. Only actual T3 links have an unlink target.
    if (binding !== null) {
      if (binding.externalEnvironmentId !== null && this.options.binding(hostId) !== null) {
        const { client } = await this.connection(hostId);
        // T3 reports endedThere when the remote peer's linked MCP session ended.
        await client.call("t3_environment_unlink", { environmentId: binding.externalEnvironmentId });
      }
      await this.discardCredential(binding.endpointUrl, binding.tokenSecretRef);
    }
    for (const [key, pending] of this.pending) {
      if (pending.hostId === hostId) this.pending.delete(key);
    }
  }
}
