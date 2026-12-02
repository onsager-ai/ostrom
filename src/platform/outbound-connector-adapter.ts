import { ConnectorError } from "./connector-edge.ts";
import type { ConnectorHub } from "./connector-edge.ts";
import type { ConnectorAction } from "./connector-protocol.ts";
import type {
  InterruptSessionRequest, LifecycleActionRequest, OrchestratorSession, SendMessageRequest, StartSessionRequest,
} from "./orchestrator-adapter.ts";
import type { T3OrchestratorAdapter } from "./t3-orchestrator-adapter.ts";

type Project = Awaited<ReturnType<T3OrchestratorAdapter["listProjects"]>>[number];
type Provider = Awaited<ReturnType<T3OrchestratorAdapter["listModels"]>>[number];

export const outboundConnectorCapabilities = [
  "start", "send", "queue", "steer", "interrupt", "stop", "settle", "archive", "pair_code", "unlink",
] as const;

export class OutboundConnectorAdapter {
  private readonly hub: ConnectorHub;
  private readonly ownerJwt: string | undefined;

  constructor(hub: ConnectorHub, ownerJwt?: string) {
    this.hub = hub;
    this.ownerJwt = ownerJwt;
  }

  async listProjects(hostId: string): Promise<Project[]> {
    const result = await this.hub.dispatch(hostId, { action: "list_projects", payload: {} });
    if (!Array.isArray(result)) throw invalidResult("project list");
    return result.map(parseProject);
  }

  async listModels(hostId: string): Promise<Provider[]> {
    const result = await this.hub.dispatch(hostId, { action: "list_models", payload: {} });
    if (!Array.isArray(result)) throw invalidResult("provider list");
    return result.map(parseProvider);
  }

  async listSessions(hostId: string): Promise<OrchestratorSession[]> {
    const result = await this.hub.dispatch(hostId, { action: "list_sessions", payload: {} });
    if (!Array.isArray(result)) throw invalidResult("session");
    return result.map((session: unknown) => parseSession(session, hostId));
  }

  async readSession(hostId: string, sessionId: string): Promise<OrchestratorSession> {
    const result = await this.hub.dispatch(hostId, { action: "read_session", payload: {}, sessionId });
    const session = parseSession(result, hostId);
    if (session.sessionId !== sessionId) throw invalidResult("session");
    return session;
  }

  async startSession({ hostId, ...payload }: StartSessionRequest): Promise<OrchestratorSession> {
    return parseSession(await this.write(hostId, "start_session", payload), hostId);
  }

  async sendMessage({ hostId, sessionId, ...payload }: SendMessageRequest): Promise<void> {
    await this.write(hostId, "send_message", payload, sessionId);
  }

  async interruptSession({ hostId, sessionId, reason, ...payload }: InterruptSessionRequest): Promise<void> {
    await this.write(hostId, "interrupt_session", payload, sessionId, reason);
  }

  async stopSession({ hostId, sessionId, reason, ...payload }: InterruptSessionRequest): Promise<void> {
    await this.write(hostId, "stop_session", payload, sessionId, reason);
  }

  async setSessionLifecycle({ hostId, sessionId, reason, ...payload }: Omit<LifecycleActionRequest, "action"> & {
    action: Exclude<LifecycleActionRequest["action"], "stop">;
  }): Promise<void> {
    await this.write(hostId, "set_session_lifecycle", payload, sessionId, reason);
  }

  private write(hostId: string, action: ConnectorAction, payload: unknown, sessionId?: string, reason?: string) {
    if (!this.ownerJwt) throw new ConnectorError(403, "owner_identity_required", "a verified owner assertion is required");
    return this.hub.dispatch(hostId, {
      action, payload, ownerJwt: this.ownerJwt, ...(sessionId === undefined ? {} : { sessionId }),
      ...(reason === undefined ? {} : { reason }),
    });
  }
}

const invalidResult = (shape: string) => new ConnectorError(502, "invalid_connector_result", `connector returned an invalid ${shape}`);

function parseProject(value: unknown): Project {
  if (typeof value !== "object" || value === null) throw invalidResult("project");
  const { id, title } = value as Record<string, unknown>;
  if (typeof id !== "string" || typeof title !== "string") throw invalidResult("project");
  return { id, title };
}

function parseProvider(value: unknown): Provider {
  if (typeof value !== "object" || value === null) throw invalidResult("provider");
  const { providerInstanceId, driverKind, displayName, models } = value as Record<string, unknown>;
  if (typeof providerInstanceId !== "string" || typeof driverKind !== "string" ||
      (displayName !== null && typeof displayName !== "string") || !Array.isArray(models)) throw invalidResult("provider");
  return { providerInstanceId, driverKind, displayName, models: models.map(parseModel) };
}

function parseModel(value: unknown): Provider["models"][number] {
  if (typeof value !== "object" || value === null) throw invalidResult("model");
  const { id, label } = value as Record<string, unknown>;
  if (typeof id !== "string" || (label !== undefined && typeof label !== "string")) throw invalidResult("model");
  return { id, ...(label === undefined ? {} : { label }) };
}

function parseSession(value: unknown, hostId: string): OrchestratorSession {
  if (typeof value !== "object" || value === null) throw invalidResult("session");
  const session = value as Partial<OrchestratorSession>;
  if (typeof session.sessionId !== "string" || !session.sessionId || session.hostId !== hostId ||
      typeof session.title !== "string" || typeof session.driver !== "string" ||
      typeof session.hasPendingQuestion !== "boolean" || !Array.isArray(session.capabilities) ||
      (session.runtimeCeiling !== "approval-required" && session.runtimeCeiling !== "read-only" && session.runtimeCeiling !== "full-access")) {
    throw invalidResult("session");
  }
  const { sessionId, title, driver, hasPendingQuestion, runtimeCeiling, capabilities } = session;
  return { sessionId, hostId, title, driver, hasPendingQuestion, runtimeCeiling, capabilities };
}
