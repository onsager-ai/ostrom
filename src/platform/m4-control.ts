import { createHash, randomBytes, randomUUID } from "node:crypto";

import { ConnectorError } from "./connector-edge.ts";
import type { ConnectorHub } from "./connector-edge.ts";
import { CONNECTOR_MAX_TTL_DAYS, CONNECTOR_MIN_TTL_DAYS, sha256Hex } from "./connector-protocol.ts";
import { externalChoices } from "./external-inbox-protocol.ts";
import {
  M4WritePolicyError, assertWritePolicyConfigured, connectorOwnerActions, destructiveActions, externalDecisionOperatorActions, operatorActions,
  sanitizeClientRequestId, verifyDecisionOwner, verifyOwnerActor,
} from "./m4-write-policy.ts";
import type { ConnectorOwnerAction, ExternalDecisionOperatorAction, OperatorAction, OperatorAuditAction, OperatorConfirmation, OwnerIdentity,
  ServerWritePolicyConfig, VerifiedOwnerActor } from "./m4-write-policy.ts";
import { sendDeliveryModes } from "./orchestrator-adapter.ts";
import type { LifecycleActionRequest, OrchestratorHost, PairingProof } from "./orchestrator-adapter.ts";
import { OutboundConnectorAdapter, outboundConnectorCapabilities } from "./outbound-connector-adapter.ts";
import { decodeRouteParam, M4AuditWriteError, PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError, requireLaneOwnerIdentity, validateHostEndpoint } from "./store.ts";
import type { CreateLaneInput, DecisionDeliveryPath, MoveLaneInput, PlatformStore, RecordOperatorAuditInput } from "./store.ts";
import type { LaneStatus } from "./types.ts";
import type { T3OrchestratorAdapter } from "./t3-orchestrator-adapter.ts";

const sessionRoutes = /^\/v1\/m4\/sessions\/(start|send|interrupt|stop|lifecycle)$/;
const hostRoutes = /^\/v1\/m4\/hosts\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(pair\/complete|full-access|unlink)$/;
const decisionIdPattern = "[A-Za-z0-9][A-Za-z0-9._-]{0,127}";
const decisionIdRegex = new RegExp(`^${decisionIdPattern}$`);
const decisionRoute = new RegExp(`^/v1/m4/decisions/(${decisionIdPattern})/(resolve|retract)$`);
const confirmations = "/v1/m4/confirmations";
const confirmationTtlMs = 120_000;
const pairingStart = "/v1/m4/hosts/pair/start";
const createLanePath = "/v1/m4/lanes";
const laneRoutes = /^\/v1\/m4\/lanes\/([^/]+)\/(move|status|group)$/;
const confirmationActions = [...operatorActions, ...connectorOwnerActions];
const connectorOwnerRoutes = {
  "/v1/m4/settings": "credential_ttl_update",
  "/v1/m4/connector-pairings/approve": "connector_pair_approve",
  "/v1/m4/connector-pairings/deny": "connector_pair_deny",
} as const satisfies Record<string, ConnectorOwnerAction>;
const lifecycleActions = ["settle", "unsettle", "archive", "unarchive"] as const satisfies readonly LifecycleActionRequest["action"][];

export function isM4WriteRoute(path: string): boolean {
  return isM4DecisionWritePath(path) || isM4LaneWriteRoute(path) || path === pairingStart || sessionRoutes.test(path)
    || hostRoutes.test(path) || Object.hasOwn(connectorOwnerRoutes, path);
}

export function isM4LaneWriteRoute(path: string): boolean {
  return path === createLanePath || laneRoutes.test(path);
}

export function isM4DecisionWritePath(path: string): boolean {
  return path === confirmations || decisionRoute.test(path);
}

export function isOwnerDecisionWrite(path: string, action: unknown): boolean {
  if (path === confirmations) return typeof action === "string" && action.startsWith("decision_");
  const route = decisionRoute.exec(path);
  return route !== null && (route[2] === "retract" || !externalDecisionOperatorActions.some((item) => item === action));
}

export const dashboardOriginHeader = "x-ostrom-dashboard-origin";

export function decisionRequestOrigin(
  headers: Record<string, string[] | undefined>, expectedOrigin: string | undefined, allowedOrigins?: ReadonlySet<string>,
): string | null {
  const one = (name: string) => headers[name]?.length === 1 ? headers[name][0] : undefined;
  const expected = expectedOrigin === undefined ? null : URL.parse(expectedOrigin);
  const origin = one("origin");
  const fetchSite = one("sec-fetch-site");
  if (expected === null || expected.origin !== expectedOrigin || one("host") !== expected.host ||
      one("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json" ||
      one("x-ostrom-decision") !== "1") return null;
  if (origin === expected.origin && fetchSite === "same-origin") return expected.origin;
  if (origin !== undefined && allowedOrigins?.has(origin) && (fetchSite === "same-origin" || fetchSite === "same-site")) return origin;
  return null;
}

type M4Identity = string | OwnerIdentity | M4WritePolicyError;

export class M4BusyError extends Error {}

function text(value: unknown, field: string, max = 1024): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new PlatformValidationError(`${field} must be text of 1–${max} characters`);
  }
  return value.trim();
}

function oneOf<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  const match = choices.find((choice) => choice === value);
  if (match === undefined) throw new PlatformValidationError(`invalid ${field}`);
  return match;
}

function pairingMethod(value: unknown) {
  return value === undefined ? "oauth" : oneOf(value, ["oauth", "code"] as const, "method");
}

function proof(body: Record<string, unknown>): PairingProof {
  return {
    code: text(body.code, "code", 10_240),
    ...(body.state === undefined ? {} : { state: text(body.state, "state") }),
    ...(body.issuer === undefined ? {} : { issuer: text(body.issuer, "issuer") }),
  };
}

function lifecycleAction(value: unknown) {
  return oneOf(value, lifecycleActions, "lifecycle action");
}

function pairingUserCode(action: ConfirmationTarget["action"], value: unknown): string | null {
  if (action !== "connector_pair_approve" && action !== "connector_pair_deny") return null;
  const code = text(value, "userCode").toUpperCase();
  if (!/^[2-9A-HJKM-NP-Z]{4}-[2-9A-HJKM-NP-Z]{4}$/.test(code)) {
    throw new PlatformValidationError("invalid userCode");
  }
  return code;
}

interface ConfirmationTarget {
  action: OperatorAction | ConnectorOwnerAction | ExternalDecisionOperatorAction;
  hostId: string | null;
  sessionId: string | null;
  decisionId?: string;
  actionDigest?: string;
  userCode: string | null;
  secondStep: boolean;
}

interface IssuedConfirmation extends ConfirmationTarget {
  email: string;
  expiresAt: number;
}

export class M4Control {
  private readonly confirmations = new Map<string, IssuedConfirmation>();
  // Serialize a host's writes across the network calls and their local commits.
  private readonly busyHosts = new Set<string>();

  private readonly store: PlatformStore;
  private readonly adapter: T3OrchestratorAdapter;
  private readonly config: ServerWritePolicyConfig;
  private readonly hub: ConnectorHub | undefined;
  private readonly decisionDeliveryPath: DecisionDeliveryPath;

  constructor(store: PlatformStore, adapter: T3OrchestratorAdapter, config: ServerWritePolicyConfig, hub?: ConnectorHub,
    decisionDeliveryPath: DecisionDeliveryPath = "legacy") {
    this.store = store;
    this.adapter = adapter;
    this.config = config;
    this.hub = hub;
    this.decisionDeliveryPath = decisionDeliveryPath;
  }

  hostCapabilities(host: OrchestratorHost) {
    if (host.transport === "outbound_connector") return outboundConnectorCapabilities;
    return host.connectorKind === this.adapter.kind ? this.adapter.capabilities : [];
  }

  connectorConnected(host: OrchestratorHost): boolean {
    return host.transport === "outbound_connector" && (this.hub?.isConnected(host.id) ?? false);
  }

  readSettings() {
    return { ...this.store.getM4ControlSettings(), minDays: CONNECTOR_MIN_TTL_DAYS, maxDays: CONNECTOR_MAX_TTL_DAYS };
  }

  listConnectorPairings() {
    return this.store.listPendingConnectorPairings(this.hub ? new Date(this.hub.now()).toISOString() : undefined);
  }

  private sessionAdapter(host: OrchestratorHost) {
    if (host.transport !== "outbound_connector") return this.adapter;
    if (!this.hub) throw new ConnectorError(503, "host_offline", "connector host is offline");
    return new OutboundConnectorAdapter(this.hub);
  }

  requireOwner(identity: M4Identity): VerifiedOwnerActor {
    if (identity instanceof M4WritePolicyError) throw identity;
    assertWritePolicyConfigured(this.config);
    return verifyOwnerActor(identity, this.config.ownerEmails);
  }

  verifyLaneOwner(identity: OwnerIdentity | undefined): VerifiedOwnerActor {
    return verifyOwnerActor(identity, this.config.ownerEmails);
  }

  writeLane(route: string, body: Record<string, unknown>, owner: VerifiedOwnerActor) {
    requireLaneOwnerIdentity(owner);
    if (route === createLanePath) return { status: 201, body: this.store.createLane(body as CreateLaneInput, owner) };
    const [, encodedSlug, action] = laneRoutes.exec(route)!;
    const slug = decodeRouteParam(encodedSlug!);
    if (action === "move") return { status: 200, body: this.store.moveLane(slug, body as MoveLaneInput, owner) };
    if (action === "group") {
      if (body.group !== null && typeof body.group !== "string") throw new PlatformValidationError("group must be a string or null");
      return { status: 200, body: this.store.updateLane(slug, { group: body.group as string | null }, owner) };
    }
    if (body.status === undefined) throw new PlatformValidationError("status is required");
    return { status: 200, body: this.store.updateLane(slug, { status: body.status as LaneStatus }, owner) };
  }

  async read(hostId: string, resource: string) {
    const host = this.store.getOrchestratorHost(hostId);
    if (!host || (host.transport !== "outbound_connector" && host.connectorKind !== "t3")) {
      throw new PlatformNotFoundError("T3 host not found");
    }
    const adapter = this.sessionAdapter(host);
    switch (resource) {
      case "projects": return { projects: await adapter.listProjects(hostId) };
      case "models": return { providers: await adapter.listModels(hostId) };
      case "sessions": return { sessions: await adapter.listSessions(hostId) };
      default: throw new PlatformNotFoundError("route not found");
    }
  }

  private issueConfirmation(body: Record<string, unknown>, identity: M4Identity) {
    const decisionAction = externalDecisionOperatorActions.find((item) => item === body.action);
    const action = decisionAction ?? confirmationActions.find((item) => item === body.action);
    const hostId = typeof body.hostId === "string" ? body.hostId.trim() || null : null;
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() || null : null;
    const decisionId = decisionAction !== undefined && typeof body.decisionId === "string" && decisionIdRegex.test(body.decisionId)
      ? body.decisionId : undefined;
    let actor: VerifiedOwnerActor | undefined;
    try {
      actor = this.requireOwner(identity);
      if (action === undefined || (body.secondStep !== undefined && typeof body.secondStep !== "boolean")) {
        throw new PlatformValidationError("invalid confirmation request");
      }
      const global = action === "pair_start" || action === "credential_ttl_update" || action === "connector_pair_deny";
      const hostOnly = global || ["pair_approve", "full_access_enable", "full_access_revoke", "unlink", "start",
        "connector_pair_approve"].includes(action);
      const validTarget = decisionAction !== undefined
        ? decisionId !== undefined && body.hostId === undefined && body.sessionId === undefined
        : (action === "connector_pair_approve" || (hostId !== null) === !global) &&
          (sessionId !== null) === !hostOnly;
      if (!validTarget) {
        throw new PlatformValidationError("invalid confirmation target");
      }
      const actionDigest = decisionAction === undefined || decisionId === undefined ? undefined
        : this.store.checkExternalDecisionConfirmation(decisionId, body.actionDigest);
      const secondStep = body.secondStep === true;
      if (secondStep !== destructiveActions.includes(action)) {
        throw new M4WritePolicyError("confirmation_required", "invalid confirmation step for this action");
      }
      const userCode = pairingUserCode(action, body.userCode);
      const now = Date.now();
      for (const [key, issued] of this.confirmations) {
        if (issued.expiresAt <= now) this.confirmations.delete(key);
      }
      const confirmationToken = randomBytes(32).toString("base64url");
      this.confirmations.set(confirmationToken, {
        email: actor.email, action, hostId, sessionId, userCode, ...(decisionId === undefined ? {} : { decisionId }),
        ...(actionDigest === undefined ? {} : { actionDigest }), secondStep, expiresAt: now + confirmationTtlMs,
      });
      return { confirmationToken };
    } catch (error) {
      const denial = error instanceof M4WritePolicyError ? error : new M4WritePolicyError("invalid_input", "invalid confirmation request");
      this.store.recordOperatorDenial(denial, action ?? "lifecycle", actor, null, hostId, null, sessionId, decisionId);
      throw error;
    }
  }

  private consumeConfirmation(token: unknown, actor: VerifiedOwnerActor, target: ConfirmationTarget): void {
    const issued = typeof token === "string" ? this.confirmations.get(token) : undefined;
    if (issued === undefined || issued.expiresAt <= Date.now() || issued.email !== actor.email ||
        issued.action !== target.action || issued.hostId !== target.hostId || issued.sessionId !== target.sessionId ||
        issued.decisionId !== target.decisionId || issued.actionDigest !== target.actionDigest ||
        issued.userCode !== target.userCode || issued.secondStep !== target.secondStep) {
      throw new M4WritePolicyError("confirmation_required", "a valid confirmation token is required");
    }
    this.confirmations.delete(token as string);
  }

  private resolveExternalDecision(decisionId: string, body: Record<string, unknown>, identity: M4Identity) {
    const externalChoice = oneOf(body.action, externalDecisionOperatorActions, "external decision action");
    const choice = externalChoices.find((item) => `external_inbox_${item}` === externalChoice)!;
    let owner: VerifiedOwnerActor | undefined;
    let actionDigest: string;
    try {
      owner = this.requireOwner(identity);
      actionDigest = this.store.checkExternalDecisionConfirmation(decisionId, body.actionDigest);
      this.consumeConfirmation(body.confirmationToken, owner, {
        action: externalChoice, decisionId, actionDigest, hostId: null, sessionId: null, userCode: null, secondStep: false,
      });
    } catch (error) {
      const denial = error instanceof M4WritePolicyError ? error
        : new M4WritePolicyError("invalid_input", "invalid external action");
      this.store.recordOperatorDenial(denial, externalChoice, owner, null, null, null, null, decisionId);
      throw error;
    }
    return this.store.resolveExternalDecision(decisionId, choice, actionDigest, owner);
  }

  private writeOwnerDecision(route: string, body: Record<string, unknown>, identity: M4Identity, origin: string) {
    if (identity instanceof M4WritePolicyError) throw identity;
    assertWritePolicyConfigured(this.config);
    if (!this.config.chiefPmEnvironmentId) {
      throw new M4WritePolicyError("policy_unconfigured", "configure a Chief PM environment before recording decisions");
    }
    const owner = verifyDecisionOwner(identity, this.config);
    if (route === confirmations) {
      const action = oneOf(body.action, ["decision_approve", "decision_defer", "decision_reject", "decision_retract"] as const, "decision action");
      const id = text(body.decisionId, "decisionId", 128);
      if (!decisionIdRegex.test(id) || body.hostId !== undefined || body.sessionId !== undefined ||
          (body.secondStep !== undefined && body.secondStep !== false)) {
        throw new PlatformValidationError("invalid decision confirmation target");
      }
      const choices = { decision_approve: "approve", decision_defer: "defer", decision_reject: "reject", decision_retract: "retract" } as const;
      return this.store.issueOwnerDecisionChallenge(id, choices[action], owner);
    }
    const [, id, verb] = decisionRoute.exec(route)!;
    const action = verb === "retract" ? oneOf(body.action ?? "retract", ["retract"] as const, "decision action")
      : oneOf(body.action, ["approve", "defer", "reject"] as const, "decision action");
    if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 2000)) {
      throw new PlatformValidationError("note must be at most 2000 characters");
    }
    const answer = body.answer === undefined ? null : text(body.answer, "answer", 2000);
    if (typeof body.confirmationToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.confirmationToken)) {
      throw new M4WritePolicyError("confirmation_required", "a valid confirmation token is required");
    }
    return this.store.recordOwnerDecision(id!, action, owner, body.confirmationToken, body.note?.trim() || null, origin, answer, {
      deliveryPath: this.decisionDeliveryPath,
      ...(origin === "hayek" ? { source: "hayek", actorLabel: "owner via hayek" } : {}),
    });
  }

  private writeConnectorControl(action: ConnectorOwnerAction, body: Record<string, unknown>, identity: M4Identity) {
    const hostId = action === "connector_pair_approve" && typeof body.hostId === "string" ? body.hostId.trim() : null;
    const clientRequestId = sanitizeClientRequestId(body.clientRequestId);
    let actor: VerifiedOwnerActor | undefined;
    try {
      actor = this.requireOwner(identity);
      const userCode = pairingUserCode(action, body.userCode);
      this.consumeConfirmation(body.confirmationToken, actor, { action, hostId, sessionId: null, userCode, secondStep: false });
      const audit = { actor: actor.email, action, connectorKind: null, hostId, clientRequestId };
      this.store.recordOperatorAudit({ ...audit, outcome: "intent" });
      const now = new Date(this.hub?.now() ?? Date.now()).toISOString();
      if (userCode === null) {
        const { credentialTtlDays } = body;
        const settings = this.store.updateM4CredentialTtlDays({ credentialTtlDays, updatedBy: actor, now, clientRequestId });
        this.hub?.closeExpiredStreams();
        return { ...settings, minDays: CONNECTOR_MIN_TTL_DAYS, maxDays: CONNECTOR_MAX_TTL_DAYS };
      }
      if (action === "connector_pair_deny") {
        this.store.denyConnectorPairing({ userCode, actor, now, clientRequestId });
        return { ok: true };
      }
      if (!this.hub) throw new ConnectorError(503, "connector_disabled", "connector edge is disabled");
      if (body.hostId !== undefined && (hostId === null || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(hostId))) {
        throw new PlatformValidationError("invalid hostId");
      }
      const connectorToken = randomBytes(32).toString("base64url");
      const approved = this.store.approveConnectorPairing({
        userCode, hostId, tokenHash: sha256Hex(connectorToken), actor, now, clientRequestId,
      });
      this.hub.queueHandoff(approved.requestId, approved.hostId, connectorToken, approved.requestExpiresAt);
      return { hostId: approved.hostId, expiresAt: approved.expiresAt };
    } catch (error) {
      if (error instanceof M4WritePolicyError || error instanceof PlatformValidationError || error instanceof PlatformNotFoundError) {
        const denial = error instanceof M4WritePolicyError ? error : new M4WritePolicyError("invalid_input", error.message);
        this.store.recordOperatorDenial(denial, action, actor, null, hostId, clientRequestId);
      } else if (actor) {
        this.store.recordOperatorAudit({ actor: actor.email, action, connectorKind: null, hostId, clientRequestId, outcome: "failed" });
      }
      throw error;
    }
  }

  async write(route: string, body: Record<string, unknown>, identity: M4Identity, origin?: string) {
    if (isOwnerDecisionWrite(route, body.action)) {
      if (origin === undefined) throw new PlatformForbiddenError("decision requires a same-origin dashboard request");
      return this.writeOwnerDecision(route, body, identity, origin);
    }
    if (route === confirmations) return this.issueConfirmation(body, identity);
    const decisionId = decisionRoute.exec(route)?.[1];
    if (decisionId !== undefined) return this.resolveExternalDecision(decisionId, body, identity);
    if (Object.hasOwn(connectorOwnerRoutes, route)) {
      return this.writeConnectorControl(connectorOwnerRoutes[route as keyof typeof connectorOwnerRoutes], body, identity);
    }
    const hostRoute = hostRoutes.exec(route);
    const sessionRoute = sessionRoutes.exec(route)?.[1];
    const newPairing = route === pairingStart;
    const fullAccess = hostRoute?.[2] === "full-access";
    const enabled = body.enabled === undefined ? true : body.enabled;
    const hostId = hostRoute?.[1] ?? (newPairing ? `host_${randomUUID()}`
      : typeof body.hostId === "string" ? body.hostId.trim() : "");
    const sessionId = typeof body.sessionId === "string" && !newPairing && sessionRoute !== "start" && !hostRoute
      ? body.sessionId.trim() : null;
    const host = this.store.getOrchestratorHost(hostId);
    const connectorKind = newPairing ? "t3" : host?.connectorKind ?? null;
    const clientRequestId = sanitizeClientRequestId(body.clientRequestId);
    let actor: VerifiedOwnerActor | undefined;
    let auditAction: OperatorAction | "lifecycle" = "lifecycle";
    let action: OperatorAction;
    let secondStep = false;
    try {
      auditAction = newPairing ? "pair_start"
        : fullAccess ? (enabled === false ? "full_access_revoke" : "full_access_enable")
        : hostRoute?.[2] === "pair/complete" ? "pair_approve"
        : hostRoute?.[2] === "unlink" ? "unlink"
        : sessionRoute === "lifecycle" ? lifecycleActions.find((choice) => choice === body.action) ?? "lifecycle"
        : oneOf(sessionRoute, ["start", "send", "interrupt", "stop"] as const, "session action");
      actor = this.requireOwner(identity);
      if (auditAction === "lifecycle") throw new PlatformValidationError("invalid lifecycle action");
      action = auditAction;
      if ((host !== null && host.transport !== "outbound_connector" && host.connectorKind !== "t3") ||
          (newPairing && body.connectorKind !== undefined && body.connectorKind !== "t3")) {
        throw new M4WritePolicyError("connector_unsupported", "the M4 write routes support T3 hosts");
      }
      if (host?.transport === "outbound_connector" && (auditAction === "pair_approve" || fullAccess)) {
        throw new M4WritePolicyError("connector_unsupported", "outbound connectors use device-code pairing and approval-required access");
      }
      secondStep = destructiveActions.includes(action);
      this.consumeConfirmation(body.confirmationToken, actor, {
        action, hostId: newPairing ? null : hostId, sessionId, userCode: null, secondStep,
      });
    } catch (error) {
      if (error instanceof M4WritePolicyError || error instanceof PlatformValidationError) {
        const denial = error instanceof M4WritePolicyError ? error : new M4WritePolicyError("invalid_input", error.message);
        this.store.recordOperatorDenial(denial, auditAction, actor, connectorKind, hostId || null, clientRequestId, sessionId);
      }
      throw error;
    }

    const acceptedId = clientRequestId === null ? {} : { clientRequestId };
    const wireId = clientRequestId === null ? {} : {
      clientRequestId: "ostrom-m4:" + createHash("sha256").update(JSON.stringify([action, hostId, actor.email, clientRequestId])).digest("hex"),
    };
    const confirmation: OperatorConfirmation = {
      confirmed: true,
      secondConfirmed: secondStep,
      ownerConfirmed: true,
      ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
    };
    const input = { hostId, actor, ...acceptedId, ...confirmation };
    const audit: Omit<RecordOperatorAuditInput, "outcome"> = {
      actor: actor.email, action, hostId, targetSessionId: sessionId, clientRequestId, connectorKind: connectorKind ?? "t3",
      ...(secondStep ? { reason: confirmation.reason?.trim() ?? null } : {}),
    };

    const intent = () => this.store.recordOperatorAudit({ ...audit, outcome: "intent" });

    if (this.busyHosts.has(hostId)) {
      this.store.recordOperatorAudit({ ...audit, reason: "host_busy", outcome: "denied" });
      throw new M4BusyError("another M4 write is in progress on this host");
    }
    this.busyHosts.add(hostId);
    try {
      this.store.enforceWritePolicy({ ...input, action, sessionId, targetRuntimeCeiling: "approval-required" }, this.config);
      if (newPairing) {
        const endpointUrl = validateHostEndpoint(text(body.endpointUrl, "endpointUrl"));
        const method = pairingMethod(body.method);
        const hostLabel = text(body.hostLabel, "hostLabel", 200);
        const externalEnvironmentId = body.externalEnvironmentId === undefined ? {}
          : { externalEnvironmentId: text(body.externalEnvironmentId, "externalEnvironmentId") };
        intent();
        const challenge = await this.adapter.startPairing({ hostId, endpointUrl, method });
        const pendingHost = this.store.createPendingHostPairing({
          id: hostId, connectorKind: "t3", hostLabel, endpointUrl, createdBy: actor, ...externalEnvironmentId, ...acceptedId,
        });
        return { host: pendingHost, challenge };
      }

      // The store's policy check has established that the host exists.
      if (host === null) throw new PlatformNotFoundError("T3 host not found");
      if (action === "pair_approve") {
        const challengeId = text(body.challengeId, "challengeId");
        const pairingProof = proof(body);
        intent();
        const credential = await this.adapter.approvePairing(hostId, challengeId, pairingProof);
        try {
          return { host: this.store.approveHostPairing({ ...input, ...credential }) };
        } catch (error) {
          try {
            intent();
          } catch {
            // Discard the unused credential even if the cleanup audit cannot be written.
          }
          try {
            await this.adapter.discardCredential(host.endpointUrl, credential.tokenSecretRef);
          } catch {
            // Preserve the pairing error if cleanup fails.
          }
          throw error;
        }
      }
      if (fullAccess) {
        if (typeof enabled !== "boolean") throw new PlatformValidationError("enabled must be boolean");
        const access = enabled ? "full-access" : "approval-required";
        if (body.challengeId === undefined) {
          const method = pairingMethod(body.method);
          intent();
          const challenge = await this.adapter.startPairing({ hostId, endpointUrl: host.endpointUrl, method }, access);
          this.store.recordOperatorSuccess(audit);
          return { host, challenge };
        }
        const previous = this.store.getOrchestratorHostBinding(hostId);
        if (previous === null) throw new PlatformNotFoundError("T3 host binding not found");
        const challengeId = text(body.challengeId, "challengeId");
        const pairingProof = proof(body);
        intent();
        const credential = await this.adapter.approvePairing(hostId, challengeId, pairingProof, access);
        let updatedHost: ReturnType<PlatformStore["setHostFullAccessOptIn"]>;
        try {
          updatedHost = this.store.setHostFullAccessOptIn({ ...input, enabled, credential });
        } catch (error) {
          try {
            intent();
          } catch {
            // Record cleanup intent independently so an audit failure cannot skip credential cleanup.
          }
          try {
            await this.adapter.discardCredential(host.endpointUrl, credential.tokenSecretRef);
          } catch {
            // The old grant remains active; failed cleanup only leaves the unused credential orphaned.
          }
          throw error;
        }
        try {
          intent();
        } catch {
          // Record cleanup intent independently so an audit failure cannot skip credential cleanup.
        }
        try {
          await this.adapter.discardCredential(host.endpointUrl, previous.tokenSecretRef);
        } catch {
          // The new grant is committed; failed cleanup of the prior credential is an orphan.
        }
        return { host: updatedHost };
      }
      if (action === "unlink") {
        if (host.status !== "unlinked") {
          intent();
          if (host.transport !== "outbound_connector") await this.adapter.unlinkHost(hostId);
        }
        const unlinked = this.store.unlinkHostPairing(input);
        if (host.transport === "outbound_connector") this.hub?.revokeHost(hostId);
        return { host: unlinked };
      }
      const sessionAdapter = this.sessionAdapter(host);
      if (action === "start") {
        const runtimeCeiling = body.runtimeCeiling === undefined ? "approval-required"
          : oneOf(body.runtimeCeiling, ["approval-required", "full-access"] as const, "runtimeCeiling");
        this.store.enforceWritePolicy({ ...input, action, targetRuntimeCeiling: runtimeCeiling }, this.config);
        const projectId = text(body.projectId, "projectId");
        const driver = text(body.driver, "driver");
        const selected = body.model === undefined && body.providerInstanceId === undefined ? {}
          : { modelSelection: { instanceId: text(body.providerInstanceId, "providerInstanceId"), model: text(body.model, "model") } };
        const prompt = body.prompt === undefined ? {} : { prompt: text(body.prompt, "prompt", 120_000) };
        const title = body.title === undefined ? {} : { title: text(body.title, "title") };
        intent();
        const session = await sessionAdapter.startSession({ hostId, projectId, driver, runtimeCeiling, ...prompt, ...title, ...selected, ...wireId });
        this.store.recordOperatorSuccess({ ...audit, targetSessionId: session.sessionId });
        return { session };
      }

      if (sessionId === null || sessionId === "") throw new PlatformValidationError("sessionId is required");
      const session = await sessionAdapter.readSession(hostId, sessionId);
      if (action === "send") {
        const requestedMode = oneOf(body.mode ?? "auto", sendDeliveryModes, "mode");
        const resolution = this.store.enforceWritePolicy({
          ...input, action, session, requestedMode, targetRuntimeCeiling: session.runtimeCeiling,
        }, this.config);
        if (resolution === null) throw new Error("send delivery mode was not resolved");
        const { effectiveMode, forcedQueue, guardReason } = resolution;
        audit.deliveryMode = effectiveMode;
        audit.detail = { forcedQueue, ...(guardReason === null ? {} : { guardReason }) };
        const message = text(body.message, "message", 120_000);
        intent();
        await sessionAdapter.sendMessage({ hostId, sessionId, message, mode: effectiveMode, ...wireId });
        this.store.recordOperatorSuccess(audit);
        return { ok: true, mode: effectiveMode, forcedQueue };
      }

      this.store.enforceWritePolicy({ ...input, action, sessionId, targetRuntimeCeiling: session.runtimeCeiling }, this.config);
      const target = { hostId, sessionId, ...wireId };
      intent();
      if (action === "interrupt") await sessionAdapter.interruptSession({ ...target, reason: audit.reason ?? "" });
      else if (action === "stop") await sessionAdapter.stopSession({ ...target, reason: audit.reason ?? "" });
      else await sessionAdapter.setSessionLifecycle({ ...target, action: lifecycleAction(action),
        ...(audit.reason === undefined || audit.reason === null ? {} : { reason: audit.reason }),
      });
      this.store.recordOperatorSuccess(audit);
      return { ok: true };
    } catch (error) {
      if (error instanceof PlatformValidationError) {
        this.store.recordOperatorDenial(
          new M4WritePolicyError("invalid_input", error.message), action, actor, connectorKind, hostId || null, clientRequestId, sessionId,
        );
      } else if (!(error instanceof M4WritePolicyError || error instanceof M4AuditWriteError)) {
        this.store.recordOperatorAudit({ ...audit, outcome: "failed" });
      }
      throw error;
    } finally {
      this.busyHosts.delete(hostId);
    }
  }
}
