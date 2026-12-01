import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadToken } from "../connectors/t3/tokens.ts";
import { M4Control } from "./m4-control.ts";
import { fixtureEnvironment, fixturePairCode, fixtureProject, fixtureProvider, fixtureThread, mockT3 } from "./m4-adapter.fixture.ts";
import { createServerWritePolicyConfig, M4WritePolicyError, resolveSendDeliveryMode } from "./m4-write-policy.ts";
import type { HostAccessCeiling, PairingCredential } from "./orchestrator-adapter.ts";
import type { PlatformStore } from "./store.ts";
import { T3OrchestratorAdapter, T3PairingError } from "./t3-orchestrator-adapter.ts";

test("T3 v0.1.13 PKCE pairing, reads, writes, and unlink use the pinned MCP wire format", async (t) => {
  const t3 = await mockT3(t);
  const secretDirectory = await mkdtemp(join(tmpdir(), "ostrom-m4-adapter-"));
  t.after(() => rm(secretDirectory, { recursive: true, force: true }));
  const hostId = "fixture-host";
  let saved: PairingCredential | undefined;
  const adapter = new T3OrchestratorAdapter({
    secretDirectory, redirectUri: t3.redirectUri,
    binding: (id) => id !== hostId || saved === undefined ? null : {
      endpointUrl: t3.endpoint, externalEnvironmentId: fixtureEnvironment, accessCeiling: "approval-required",
      tokenSecretRef: saved.tokenSecretRef,
    },
  });
  const challenge = await adapter.startPairing({ hostId, endpointUrl: t3.endpoint, method: "oauth" });
  assert(challenge.approvalUrl);
  const proof = await t3.browserApproval(challenge.approvalUrl);
  await assert.rejects(adapter.approvePairing(hostId, challenge.id, { ...proof, state: "wrong-state" }), T3PairingError);
  await assert.rejects(adapter.approvePairing("other-host", challenge.id, proof), T3PairingError);
  saved = await adapter.approvePairing(hostId, challenge.id, proof);
  await assert.rejects(adapter.approvePairing(hostId, challenge.id, proof), T3PairingError);
  const { tokenSecretRef } = saved;
  const path = join(secretDirectory, tokenSecretRef + ".json");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const token = await loadToken(tokenSecretRef, secretDirectory);
  assert(token && t3.tokens.has(token.accessToken));
  assert(!JSON.stringify(saved).includes(token.accessToken));

  assert.deepEqual(await adapter.listProjects(hostId), [fixtureProject]);
  assert.deepEqual(await adapter.listModels(hostId), [fixtureProvider]);
  assert.deepEqual(await adapter.listHosts(hostId), { environmentId: "fixture-host", links: [] });
  const [session] = await adapter.listSessions(hostId);
  assert(session && session.hasPendingQuestion);
  const launched = await adapter.startSession({
    hostId, projectId: fixtureProject.id, driver: fixtureProvider.driverKind, prompt: "Fixture prompt",
    runtimeCeiling: "approval-required", modelSelection: { instanceId: fixtureProvider.providerInstanceId, model: "fixture-model" },
  });
  assert.equal(launched.sessionId, "fixture-launched");
  const { effectiveMode } = resolveSendDeliveryMode(session, "restart");
  const target = { hostId, sessionId: fixtureThread.threadId };
  await adapter.sendMessage({ ...target, message: "Fixture follow-up", mode: effectiveMode });
  await adapter.interruptSession({ ...target, reason: "Fixture interrupt" });
  await adapter.stopSession({ ...target, reason: "Fixture stop" });
  for (const action of ["settle", "unsettle", "archive", "unarchive"] as const) {
    await adapter.setSessionLifecycle({ ...target, action });
  }
  await adapter.unlinkHost(hostId);
  assert.deepEqual(await readdir(secretDirectory), []);
  assert.equal(t3.tokens.size, 0);
  assert.equal(t3.revoked.length, 1);
  const find = (name: string) => t3.calls.filter((call) => call.name === name);
  assert.deepEqual(find("t3_thread_launch")[0]?.args, {
    environmentId: fixtureEnvironment, projectId: fixtureProject.id, title: "Ostrom session",
    modelSelection: { instanceId: fixtureProvider.providerInstanceId, model: "fixture-model" },
    message: "Fixture prompt", runtimeMode: "approval-required",
  });
  assert.equal(find("t3_thread_send")[0]?.args.mode, "queue");
  assert.deepEqual(find("t3_thread_interrupt").map((call) => call.args.stop), [false, true]);
  assert.deepEqual(find("t3_thread_organize").map((call) => call.args.action), ["settle", "unsettle", "archive", "unarchive"]);
  assert.deepEqual(find("t3_environment_unlink")[0]?.args, { environmentId: fixtureEnvironment });
  assert(t3.calls.every(({ ceiling }) => ceiling === "approval-required/default"));
});

test("a host pairing code exchanges once and full access requires a separate explicit challenge", async (t) => {
  const t3 = await mockT3(t);
  const secretDirectory = await mkdtemp(join(tmpdir(), "ostrom-m4-code-"));
  t.after(() => rm(secretDirectory, { recursive: true, force: true }));
  const hostId = "fixture-host";
  let accessCeiling: HostAccessCeiling = "approval-required";
  let saved: PairingCredential | undefined;
  const adapter = new T3OrchestratorAdapter({
    secretDirectory, redirectUri: t3.redirectUri,
    binding: () => saved === undefined ? null : {
      endpointUrl: t3.endpoint, externalEnvironmentId: null, accessCeiling, tokenSecretRef: saved.tokenSecretRef,
    },
  });
  const request = { hostId, endpointUrl: t3.endpoint, method: "code" } as const;
  const proof = { code: fixturePairCode };
  const ordinary = await adapter.startPairing(request);
  assert.equal(ordinary.approvalUrl, undefined);
  await assert.rejects(adapter.approvePairing(hostId, ordinary.id, { code: "BAD0CODE" }), T3PairingError);
  await assert.rejects(adapter.approvePairing(hostId, ordinary.id, proof, "full-access"), T3PairingError);
  assert.deepEqual(t3.decisions, []);
  saved = await adapter.approvePairing(hostId, ordinary.id, proof);
  const oldRef = saved.tokenSecretRef;

  const elevated = await adapter.startPairing(request, "full-access");
  await assert.rejects(adapter.approvePairing(hostId, elevated.id, proof), T3PairingError);
  saved = await adapter.approvePairing(hostId, elevated.id, proof, "full-access");
  accessCeiling = "full-access";
  await adapter.discardCredential(t3.endpoint, oldRef);
  await adapter.listProjects(hostId);
  assert.deepEqual(t3.decisions, ["approval-required", "full-access"]);
  assert.equal(t3.calls.at(-1)?.ceiling, "full-access/default");
  assert.equal(await loadToken(oldRef, secretDirectory), null);
  await adapter.unlinkHost(hostId);
  assert.deepEqual(await readdir(secretDirectory), []);
  assert.equal(t3.tokens.size, 0);
});

test("failed full-access re-grant keeps the previous credential and discards only the new one", async (t) => {
  const t3 = await mockT3(t);
  const secretDirectory = await mkdtemp(join(tmpdir(), "ostrom-m4-regrant-"));
  t.after(() => rm(secretDirectory, { recursive: true, force: true }));
  const hostId = "fixture-host";
  let saved: PairingCredential | undefined;
  const adapter = new T3OrchestratorAdapter({
    secretDirectory, redirectUri: t3.redirectUri,
    binding: () => saved === undefined ? null : {
      endpointUrl: t3.endpoint, externalEnvironmentId: null, accessCeiling: "approval-required",
      tokenSecretRef: saved.tokenSecretRef,
    },
  });
  const pairing = await adapter.startPairing({ hostId, endpointUrl: t3.endpoint, method: "code" });
  saved = await adapter.approvePairing(hostId, pairing.id, { code: fixturePairCode });
  const previousRef = saved.tokenSecretRef;
  const regrant = await adapter.startPairing({ hostId, endpointUrl: t3.endpoint, method: "code" }, "full-access");
  const host = {
    id: hostId, connectorKind: "t3", endpointUrl: t3.endpoint,
  };
  let replacementRef: string | undefined;
  let cleanupAuditThrew = false;
  const store = {
    getOrchestratorHost: () => host,
    getOrchestratorHostBinding: () => ({ tokenSecretRef: previousRef }),
    enforceWritePolicy: () => null,
    recordOperatorAudit: (() => {
      let calls = 0;
      return () => {
        if (++calls === 2) {
          cleanupAuditThrew = true;
          throw new Error("cleanup audit unavailable");
        }
      };
    })(),
    recordOperatorDenial: (error: Error) => assert.fail(`unexpected write policy denial: ${error.message}`),
    setHostFullAccessOptIn: ({ credential }: { credential: PairingCredential }) => {
      replacementRef = credential.tokenSecretRef;
      throw new M4WritePolicyError("invalid_token_expiry", "tokenExpiresAt must be a future timestamp within 31 days");
    },
  } as unknown as PlatformStore;
  const control = new M4Control(store, adapter, createServerWritePolicyConfig({
    chiefPmSessionId: "chief-fixture", ownerEmails: ["owner@example.test"],
  }));

  const result = await control.write("/v1/m4/confirmations", {
    action: "full_access_enable", hostId,
  }, "owner@example.test");
  assert("confirmationToken" in result);
  await assert.rejects(control.write(`/v1/m4/hosts/${hostId}/full-access`, {
    confirmationToken: result.confirmationToken, challengeId: regrant.id, code: fixturePairCode,
  }, "owner@example.test"), { name: "M4WritePolicyError", code: "invalid_token_expiry" });
  assert.equal(cleanupAuditThrew, true);
  assert(replacementRef);
  const previousToken = await loadToken(previousRef, secretDirectory);
  assert(previousToken);
  assert.equal(t3.revoked.length, 1);
  assert.notEqual(t3.revoked[0], previousToken.accessToken);
  assert(t3.tokens.has(previousToken.accessToken));
  assert.equal(t3.tokens.size, 1);
  assert.equal(await loadToken(replacementRef, secretDirectory), null);
});
