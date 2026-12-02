import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  M4WritePolicyError, assertWritePolicyConfigured, decisionOperatorActions, destructiveActions, operatorActions,
  sanitizeClientRequestId, verifyOwnerActor,
} from "./m4-write-policy.ts";
import type { DecisionOperatorAction, OperatorAction, OperatorConfirmation, ServerWritePolicyConfig, VerifiedOwnerActor } from "./m4-write-policy.ts";
import { sendDeliveryModes } from "./orchestrator-adapter.ts";
import type { LifecycleActionRequest, PairingProof } from "./orchestrator-adapter.ts";
import { DecisionStateError, M4AuditWriteError, PlatformNotFoundError, PlatformValidationError, validateHostEndpoint } from "./store.ts";
import type { PlatformStore, RecordOperatorAuditInput } from "./store.ts";
import type { T3OrchestratorAdapter } from "./t3-orchestrator-adapter.ts";

const sessionRoutes = /^\/v1\/m4\/sessions\/(start|send|interrupt|stop|lifecycle)$/;
const hostRoutes = /^\/v1\/m4\/hosts\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(pair\/complete|full-access|unlink)$/;
const decisionIdPattern = "[A-Za-z0-9][A-Za-z0-9._-]{0,127}";
const decisionIdRegex = new RegExp(`^${decisionIdPattern}$`);
const decisionResolveRoute = new RegExp(`^/v1/m4/decisions/(${decisionIdPattern})/resolve$`);
const confirmations = "/v1/m4/confirmations";
const confirmationTtlMs = 120_000;
const pairingStart = "/v1/m4/hosts/pair/start";
const lifecycleActions = ["settle", "unsettle", "archive", "unarchive"] as const satisfies readonly LifecycleActionRequest["action"][];

export function isM4WriteRoute(path: string): boolean {
  return path === confirmations || path === pairingStart || sessionRoutes.test(path)
    || hostRoutes.test(path) || decisionResolveRoute.test(path);
}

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

interface ConfirmationTarget {
  action: OperatorAction | DecisionOperatorAction;
  hostId: string | null;
  sessionId: string | null;
  decisionId?: string;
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

  constructor(store: PlatformStore, adapter: T3OrchestratorAdapter, config: ServerWritePolicyConfig) {
    this.store = store;
    this.adapter = adapter;
    this.config = config;
  }

  hostCapabilities(connectorKind: string) {
    return connectorKind === this.adapter.kind ? this.adapter.capabilities : [];
  }

  requireOwner(identity: string | M4WritePolicyError): VerifiedOwnerActor {
    if (identity instanceof M4WritePolicyError) throw identity;
    assertWritePolicyConfigured(this.config);
    return verifyOwnerActor(identity, this.config.ownerEmails);
  }

  async read(hostId: string, resource: string) {
    const host = this.store.getOrchestratorHost(hostId);
    if (host?.connectorKind !== "t3") throw new PlatformNotFoundError("T3 host not found");
    switch (resource) {
      case "projects": return { projects: await this.adapter.listProjects(hostId) };
      case "models": return { providers: await this.adapter.listModels(hostId) };
      case "sessions": return { sessions: await this.adapter.listSessions(hostId) };
      default: throw new PlatformNotFoundError("route not found");
    }
  }

  private issueConfirmation(body: Record<string, unknown>, identity: string | M4WritePolicyError) {
    const decisionAction = decisionOperatorActions.find((item) => item === body.action);
    const action = decisionAction ?? operatorActions.find((item) => item === body.action);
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
      const hostOnly = ["pair_approve", "full_access_enable", "full_access_revoke", "unlink", "start"].includes(action);
      const validTarget = decisionAction !== undefined
        ? decisionId !== undefined && body.hostId === undefined && body.sessionId === undefined
        : (hostId !== null) === (action !== "pair_start") &&
          (sessionId !== null) === (!hostOnly && action !== "pair_start");
      if (!validTarget) {
        throw new PlatformValidationError("invalid confirmation target");
      }
      const secondStep = body.secondStep === true;
      if (secondStep !== destructiveActions.includes(action)) {
        throw new M4WritePolicyError("confirmation_required", "invalid confirmation step for this action");
      }
      const now = Date.now();
      for (const [key, issued] of this.confirmations) {
        if (issued.expiresAt <= now) this.confirmations.delete(key);
      }
      const confirmationToken = randomBytes(32).toString("base64url");
      this.confirmations.set(confirmationToken, {
        email: actor.email, action, hostId, sessionId, ...(decisionId === undefined ? {} : { decisionId }),
        secondStep, expiresAt: now + confirmationTtlMs,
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
        issued.decisionId !== target.decisionId || issued.secondStep !== target.secondStep) {
      throw new M4WritePolicyError("confirmation_required", "a valid confirmation token is required");
    }
    this.confirmations.delete(token as string);
  }

  private resolveDecision(decisionId: string, body: Record<string, unknown>, identity: string | M4WritePolicyError) {
    const action = body.action === "approve" ? "decision_approve" : body.action === "defer" ? "decision_defer" : null;
    let actor: VerifiedOwnerActor | undefined;
    try {
      actor = this.requireOwner(identity instanceof M4WritePolicyError && identity.code === "policy_unconfigured"
        ? new M4WritePolicyError("owner_identity_required", "a verified Cloudflare Access email is required") : identity);
      if (action === null) throw new PlatformValidationError("invalid decision action");
      this.consumeConfirmation(body.confirmationToken, actor, { action, decisionId, hostId: null, sessionId: null, secondStep: false });
    } catch (error) {
      const denial = error instanceof M4WritePolicyError ? error : new M4WritePolicyError("invalid_input", "invalid decision action");
      this.store.recordOperatorDenial(denial, action ?? "decision_resolve", actor, null, null, null, null, decisionId);
      throw error;
    }

    const clientRequestId = randomUUID();
    const audit: Omit<RecordOperatorAuditInput, "outcome"> = {
      actor: actor.email, action, connectorKind: null, clientRequestId, detail: { decisionId },
    };
    this.store.recordOperatorAudit({ ...audit, outcome: "intent" });
    try {
      return this.store.resolveConfirmedDecision(decisionId, action === "decision_approve" ? "approve" : "defer", actor, clientRequestId);
    } catch (error) {
      const reason = error instanceof DecisionStateError ? "decision_state"
        : error instanceof PlatformNotFoundError ? "decision_not_found" : null;
      this.store.recordOperatorAudit({ ...audit, outcome: reason === null ? "failed" : "denied", reason });
      throw error;
    }
  }

  async write(route: string, body: Record<string, unknown>, identity: string | M4WritePolicyError) {
    if (route === confirmations) return this.issueConfirmation(body, identity);
    const decisionId = decisionResolveRoute.exec(route)?.[1];
    if (decisionId !== undefined) return this.resolveDecision(decisionId, body, identity);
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
      if ((host !== null && host.connectorKind !== "t3") || (newPairing && body.connectorKind !== undefined && body.connectorKind !== "t3")) {
        throw new M4WritePolicyError("connector_unsupported", "the M4 write routes support T3 hosts");
      }
      secondStep = destructiveActions.includes(action);
      this.consumeConfirmation(body.confirmationToken, actor, { action, hostId: newPairing ? null : hostId, sessionId, secondStep });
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
      actor: actor.email, action, hostId, targetSessionId: sessionId, clientRequestId, connectorKind: "t3",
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
          await this.adapter.unlinkHost(hostId);
        }
        return { host: this.store.unlinkHostPairing(input) };
      }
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
        const session = await this.adapter.startSession({ hostId, projectId, driver, runtimeCeiling, ...prompt, ...title, ...selected, ...wireId });
        this.store.recordOperatorSuccess({ ...audit, targetSessionId: session.sessionId });
        return { session };
      }

      if (sessionId === null || sessionId === "") throw new PlatformValidationError("sessionId is required");
      const session = await this.adapter.readSession(hostId, sessionId);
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
        await this.adapter.sendMessage({ hostId, sessionId, message, mode: effectiveMode, ...wireId });
        this.store.recordOperatorSuccess(audit);
        return { ok: true, mode: effectiveMode, forcedQueue };
      }

      this.store.enforceWritePolicy({ ...input, action, sessionId, targetRuntimeCeiling: session.runtimeCeiling }, this.config);
      const target = { hostId, sessionId, ...wireId };
      intent();
      if (action === "interrupt") await this.adapter.interruptSession({ ...target, reason: audit.reason ?? "" });
      else if (action === "stop") await this.adapter.stopSession({ ...target, reason: audit.reason ?? "" });
      else await this.adapter.setSessionLifecycle({ ...target, action: lifecycleAction(action) });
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
