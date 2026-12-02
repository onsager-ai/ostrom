import type { ResolvedSendDeliveryMode } from "./m4-write-policy.ts";

export const orchestratorKinds = ["t3", "orca", "paseo"] as const;
export type OrchestratorKind = typeof orchestratorKinds[number];

export type OrchestratorCapability =
  | "start" | "send" | "queue" | "steer" | "interrupt" | "stop" | "settle" | "archive"
  | "pair_oauth" | "pair_code" | "unlink";

export type HostAccessCeiling = "read-only" | "approval-required" | "full-access";
export type HostPairingStatus = "pending" | "reachable" | "unreachable" | "expired" | "unlinked";
export type TokenExpiryWarning = "none" | "expiring_soon" | "expired";

export const sendDeliveryModes = ["auto", "queue", "steer", "restart"] as const;
export type SendDeliveryMode = typeof sendDeliveryModes[number];

export interface OrchestratorHost {
  id: string;
  connectorKind: OrchestratorKind;
  hostLabel: string;
  endpointUrl: string;
  transport: "inbound_oauth" | "outbound_connector";
  connectorLastSeenAt: string | null;
  keyFingerprint: string | null;
  externalEnvironmentId: string | null;
  status: HostPairingStatus;
  accessCeiling: HostAccessCeiling;
  fullAccessOptIn: boolean;
  fullAccessApprovedBy: string | null;
  fullAccessApprovedAt: string | null;
  tokenExpiresAt: string | null;
  expiryWarning: TokenExpiryWarning;
  daysRemaining: number | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrchestratorSession {
  sessionId: string;
  hostId: string;
  title: string;
  driver: string;
  hasPendingQuestion: boolean;
  runtimeCeiling: HostAccessCeiling;
  capabilities: readonly OrchestratorCapability[];
}

export interface StartSessionRequest {
  hostId: string;
  projectId: string;
  driver: string;
  prompt?: string;
  title?: string;
  modelSelection?: { instanceId: string; model: string };
  runtimeCeiling: HostAccessCeiling;
  clientRequestId?: string;
}

interface SessionTarget {
  hostId: string;
  sessionId: string;
  clientRequestId?: string;
}

export interface SendMessageRequest extends SessionTarget {
  message: string;
  mode: ResolvedSendDeliveryMode;
}

export interface InterruptSessionRequest extends SessionTarget {
  reason: string;
}

export interface LifecycleActionRequest extends SessionTarget {
  action: "stop" | "settle" | "unsettle" | "archive" | "unarchive";
  reason?: string;
}

export interface PairingStartRequest {
  hostId: string;
  endpointUrl: string;
  method: "oauth" | "code";
}

export interface PairingProof {
  code: string;
  state?: string;
  issuer?: string;
}

export interface PairingCredential {
  tokenSecretRef: string;
  tokenExpiresAt: string;
}

export interface PairingChallenge {
  id: string;
  method: PairingStartRequest["method"];
  instructions: string;
  approvalUrl?: string;
  expiresAt: string | null;
}

// Callers apply Ostrom's write policy before invoking adapter writes.
export interface OrchestratorAdapter {
  readonly kind: OrchestratorKind;
  readonly capabilities: readonly OrchestratorCapability[];
  listSessions(hostId: string): Promise<OrchestratorSession[]>;
  startSession(request: StartSessionRequest): Promise<OrchestratorSession>;
  sendMessage(request: SendMessageRequest): Promise<void>;
  interruptSession(request: InterruptSessionRequest): Promise<void>;
  applyLifecycleAction(request: LifecycleActionRequest): Promise<void>;
  startPairing(request: PairingStartRequest): Promise<PairingChallenge>;
  approvePairing(hostId: string, challengeId: string, proof: PairingProof): Promise<PairingCredential>;
  unlinkHost(hostId: string): Promise<void>;
}
