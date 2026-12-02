import { readPrivateConnectorFile } from "./connector-state.ts";
import type { ConnectorState } from "./connector-state.ts";
import type { InstructionEnvelope } from "./connector-protocol.ts";
import type { ResolvedSendDeliveryMode } from "./m4-write-policy.ts";
import { sendDeliveryModes } from "./orchestrator-adapter.ts";
import type {
  InterruptSessionRequest, LifecycleActionRequest, OrchestratorSession, SendDeliveryMode, SendMessageRequest,
  StartSessionRequest,
} from "./orchestrator-adapter.ts";
import { T3ControlClient, T3SessionOperations } from "./t3-orchestrator-adapter.ts";

type SessionTarget = { hostId: string; sessionId: string };
type SendRequest = Omit<SendMessageRequest, "mode"> & { mode: SendDeliveryMode };
type LifecycleRequest = Omit<LifecycleActionRequest, "action"> & { action: Exclude<LifecycleActionRequest["action"], "stop"> };

export type LocalInstruction =
  | { action: "list_projects" | "list_models" | "list_sessions"; request: { hostId: string } }
  | { action: "read_session"; request: SessionTarget }
  | { action: "start_session"; request: StartSessionRequest }
  | { action: "send_message"; request: SendRequest }
  | { action: "interrupt_session" | "stop_session"; request: InterruptSessionRequest }
  | { action: "set_session_lifecycle"; request: LifecycleRequest };

export interface LocalConnectorAdapter {
  detectLocalT3(signal?: AbortSignal): Promise<{ detectedTools: ["t3"]; environmentId?: string }>;
  readSession(hostId: string, sessionId: string, signal: AbortSignal): Promise<OrchestratorSession>;
  execute(instruction: LocalInstruction, signal: AbortSignal): Promise<unknown>;
}

export class ConnectorInstructionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function loopbackT3Url(value: string): string {
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/?$/.exec(value);
  const port = Number(match?.[2]);
  if (!match || match[0] !== value || port < 1 || port > 65_535) {
    throw new Error("T3 URL must be an HTTP loopback origin with a port");
  }
  // Resolve the loopback alias without consulting the system resolver.
  return `http://${match[1] === "localhost" ? "127.0.0.1" : match[1]}:${port}`;
}

export class T3LocalAdapter implements LocalConnectorAdapter {
  private readonly mcpUrl: string;
  private readonly tokenPath: string | undefined;
  private readonly runtimeCeiling: ConnectorState["runtimeCeiling"];

  constructor({ t3Url, t3TokenPath, runtimeCeiling = "approval-required" }:
    Pick<ConnectorState, "t3Url" | "t3TokenPath"> & Partial<Pick<ConnectorState, "runtimeCeiling">>) {
    this.mcpUrl = new URL("/mcp", loopbackT3Url(t3Url)).href;
    this.tokenPath = t3TokenPath;
    this.runtimeCeiling = runtimeCeiling;
  }

  private async client(signal?: AbortSignal): Promise<T3ControlClient> {
    const token = this.tokenPath === undefined ? undefined : (await readPrivateConnectorFile(this.tokenPath)).trim();
    if (token !== undefined && (!token || /\s/.test(token))) throw new Error("Invalid local T3 bearer token");
    return new T3ControlClient({ mcpUrl: this.mcpUrl }, token, { "t3-mode-limit": `${this.runtimeCeiling}/default` }, signal);
  }

  async detectLocalT3(signal?: AbortSignal): Promise<{ detectedTools: ["t3"]; environmentId: string }> {
    const client = await this.client(signal);
    const timeout = AbortSignal.timeout(5_000);
    try {
      await client.initialize(signal === undefined ? timeout : AbortSignal.any([signal, timeout]));
      const { environmentId } = await client.call<{ environmentId: string }>("t3_environment_read", {});
      if (typeof environmentId === "string" && environmentId.trim()) return { detectedTools: ["t3"], environmentId };
    } catch {
      // Local transport errors can include request details.
    }
    throw new Error("Could not verify the local T3 MCP endpoint");
  }

  private async operations(signal: AbortSignal): Promise<T3SessionOperations> {
    const client = await this.client(signal);
    return new T3SessionOperations(async () => ({ client, environmentId: undefined }), { useThreadPendingState: true });
  }

  async readSession(hostId: string, sessionId: string, signal: AbortSignal): Promise<OrchestratorSession> {
    return (await this.operations(signal)).readSession(hostId, sessionId);
  }

  async execute(instruction: LocalInstruction, signal: AbortSignal): Promise<unknown> {
    const operations = await this.operations(signal);
    const { action, request } = instruction;
    switch (action) {
      case "list_projects": return operations.listProjects(request.hostId);
      case "list_models": return operations.listModels(request.hostId);
      case "list_sessions": return operations.listSessions(request.hostId);
      case "read_session": return operations.readSession(request.hostId, request.sessionId);
      case "start_session": return operations.startSession(request);
      case "send_message": return operations.sendMessage({ ...request, mode: request.mode as ResolvedSendDeliveryMode });
      case "interrupt_session": return operations.interruptSession(request);
      case "stop_session": return operations.stopSession(request);
      case "set_session_lifecycle": return operations.setSessionLifecycle(request);
    }
  }
}

function invalidInstruction(): never {
  throw new ConnectorInstructionError("invalid_instruction", "Invalid connector action or arguments");
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalidInstruction();
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return invalidInstruction();
  return value;
}

export function parseLocalInstruction(envelope: InstructionEnvelope): LocalInstruction {
  const { action, hostId } = envelope;
  const payload = object(envelope.payload);
  // The connector only operates on this T3 environment.
  if (payload.environmentId !== undefined) return invalidInstruction();
  const clientRequestId = payload.clientRequestId === undefined ? {} : { clientRequestId: string(payload.clientRequestId) };
  const target = () => ({ hostId, sessionId: string(envelope.sessionId), ...clientRequestId });
  switch (action) {
    case "list_projects":
    case "list_models":
    case "list_sessions":
      return { action, request: { hostId } };
    case "read_session":
      return { action, request: target() };
    case "start_session": {
      const runtimeCeiling = payload.runtimeCeiling ?? "approval-required";
      if (runtimeCeiling !== "approval-required" && runtimeCeiling !== "full-access") return invalidInstruction();
      const selection = payload.modelSelection === undefined ? undefined : object(payload.modelSelection);
      return { action, request: {
        hostId, projectId: string(payload.projectId), driver: string(payload.driver), runtimeCeiling, ...clientRequestId,
        ...(payload.title === undefined ? {} : { title: string(payload.title) }),
        ...(payload.prompt === undefined ? {} : { prompt: string(payload.prompt) }),
        ...(selection === undefined ? {} : { modelSelection: { instanceId: string(selection.instanceId), model: string(selection.model) } }),
      } };
    }
    case "send_message": {
      const mode = sendDeliveryModes.find((mode) => mode === (payload.mode ?? "auto"));
      if (mode === undefined) return invalidInstruction();
      return { action, request: { ...target(), message: string(payload.message), mode } };
    }
    case "interrupt_session":
    case "stop_session":
      return { action, request: { ...target(), reason: envelope.reason === undefined ? "" : string(envelope.reason) } };
    case "set_session_lifecycle": {
      const lifecycle = payload.action;
      if (lifecycle !== "settle" && lifecycle !== "unsettle" && lifecycle !== "archive" && lifecycle !== "unarchive") {
        return invalidInstruction();
      }
      return { action, request: { ...target(), action: lifecycle } };
    }
    default: return invalidInstruction();
  }
}
