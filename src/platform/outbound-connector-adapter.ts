import { ConnectorError } from "./connector-edge.ts";
import type { ConnectorHub } from "./connector-edge.ts";
import type { ConnectorAction } from "./connector-protocol.ts";
import type {
  InterruptSessionRequest, LifecycleActionRequest, OrchestratorSession, SendMessageRequest, StartSessionRequest,
} from "./orchestrator-adapter.ts";
import type { T3OrchestratorAdapter } from "./t3-orchestrator-adapter.ts";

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

  async listProjects(hostId: string): ReturnType<T3OrchestratorAdapter["listProjects"]> {
    return await this.hub.dispatch(hostId, { action: "list_projects", payload: {} }) as Awaited<ReturnType<T3OrchestratorAdapter["listProjects"]>>;
  }

  async listModels(hostId: string): ReturnType<T3OrchestratorAdapter["listModels"]> {
    return await this.hub.dispatch(hostId, { action: "list_models", payload: {} }) as Awaited<ReturnType<T3OrchestratorAdapter["listModels"]>>;
  }

  async listSessions(hostId: string): Promise<OrchestratorSession[]> {
    const result = await this.hub.dispatch(hostId, { action: "list_sessions", payload: {} });
    if (!Array.isArray(result)) throw invalidSession();
    return result.map((session: unknown) => parseSession(session, hostId));
  }

  async readSession(hostId: string, sessionId: string): Promise<OrchestratorSession> {
    const result = await this.hub.dispatch(hostId, { action: "read_session", payload: {}, sessionId });
    const session = parseSession(result, hostId);
    if (session.sessionId !== sessionId) throw invalidSession();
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

const invalidSession = () => new ConnectorError(502, "invalid_connector_result", "connector returned an invalid session");

function parseSession(value: unknown, hostId: string): OrchestratorSession {
  if (typeof value !== "object" || value === null) throw invalidSession();
  const session = value as Partial<OrchestratorSession>;
  if (typeof session.sessionId !== "string" || !session.sessionId || session.hostId !== hostId ||
      typeof session.title !== "string" || typeof session.driver !== "string" ||
      typeof session.hasPendingQuestion !== "boolean" || !Array.isArray(session.capabilities) ||
      (session.runtimeCeiling !== "approval-required" && session.runtimeCeiling !== "read-only" && session.runtimeCeiling !== "full-access")) {
    throw invalidSession();
  }
  const { sessionId, title, driver, hasPendingQuestion, runtimeCeiling, capabilities } = session;
  return { sessionId, hostId, title, driver, hasPendingQuestion, runtimeCeiling, capabilities };
}
