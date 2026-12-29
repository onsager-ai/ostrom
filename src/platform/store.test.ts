import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { adoptionSnapshot, adoptionTraffic, blueskyPost, blueskyProfile, blueskyUri, publicationEvent, vercelPageView } from "./adoption.fixture.ts";
import { offsetDay } from "./adoption.ts";
import { dispatchPlatformRequest } from "./api.ts";
import { sha256Hex } from "./connector-protocol.ts";
import { canonicalJson } from "./external-inbox-protocol.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner, verifyOwnerActor } from "./m4-write-policy.ts";
import type { OperatorAction, PolicyErrorCode, VerifiedOwnerActor } from "./m4-write-policy.ts";
import { decisionReadView, latestPlatformSchemaVersion } from "./migrations.ts";
import { readPlatformHealth } from "./policy-observer.ts";
import { pilotAttemptFixture, pilotHost, pilotReport, pilotSha } from "./pilot-attempts.fixture.ts";
import { semonSpendV2Fixture } from "./semon-api.fixture.ts";
import { parseSemonSpendV2 } from "./semon-api.ts";
import { semonDigestCost, semonDigestCostWithEstimates } from "./spend-digest-cost.fixture.ts";
import { emptySemonPricingPilot, semonPricingPilot } from "./spend.fixture.ts";
import { unavailableSpendSource } from "./spend.ts";
import { DecisionReplayError, DecisionStateError, M4AuditWriteError, PlatformForbiddenError, PlatformNotFoundError, PlatformStore, PlatformValidationError, calendarZone, t3AgentId } from "./store.ts";
import { repositoriesForLane } from "./repo-aliases.ts";
import type { CreateDecisionInput, T3HostUpdate, T3PrInput } from "./store.ts";
import { telegramAuditActions } from "./telegram-protocol.ts";
import { dashboardSpendWindows, spendWindow } from "./types.ts";
import type { AddCheckpointInput, CreateAnnouncementInput, FactoryRangeMetrics, GitHubMergedPrInput, JsonValue, SpendBucketRollup, SpendRollup, SyncDigestRemindersInput } from "./types.ts";

const request = {
  title: "Approve the weekly plan",
  authority: "owner",
  category: "weekly_plan",
  urgency: "blocking_today",
  recommendation: "Approve",
  requestedBy: "lane-manager",
  evidence: { measured: 3 },
  options: ["Approve", "Defer"],
} as const satisfies Omit<CreateDecisionInput, "options"> & { options: readonly string[] };

function decisionInput(id?: string): CreateDecisionInput {
  return { ...request, options: [...request.options], ...(id === undefined ? {} : { id }) };
}

function memory(t: TestContext, now: () => string = () => "2026-11-27T04:00:00Z"): PlatformStore {
  const store = PlatformStore.open(":memory:", { now });
  t.after(() => store.close());
  return store;
}

function disk(t: TestContext): { store: PlatformStore; db: DatabaseSync; path: string } {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-platform-store-"));
  const path = join(directory, "platform.sqlite");
  const store = PlatformStore.open(path);
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, db, path };
}

const t3ReconcileIndexes = [
  "idx_run_agent_id",
  "idx_run_host_connector",
  "idx_run_status",
  "idx_agent_host_connector",
  "idx_t3_pending_wait_host_thread",
  "idx_t3_thread_pr_host_thread",
];

function dropRosterMigration(db: DatabaseSync): void {
  db.exec("DROP INDEX lane_active_owner_unique; DROP TABLE lane_owner_history; DROP TABLE roster_meta; ALTER TABLE lane DROP COLUMN owner_harness");
  for (const column of ["owner_host", "owner_env_id", "owner_thread_id", "role", "parked_reason",
    "project_paths_json", "repositories_json", "silent_threshold_hours"]) db.exec(`ALTER TABLE lane DROP COLUMN ${column}`);
  db.exec("DROP TABLE control_model_advisories; DELETE FROM platform_schema_version WHERE version >= 48");
}

function dropCapabilityWriteAuditMigration(db: DatabaseSync): void {
  dropRosterMigration(db);
  db.exec("DROP TABLE capability_write_audit; DELETE FROM platform_schema_version WHERE version = 47");
}

function dropFollowUpGoalMigration(db: DatabaseSync): void {
  dropCapabilityWriteAuditMigration(db);
  db.exec(`DROP VIEW decision_read; DROP TABLE decision_follow_up_goal;
    ${decisionReadView}
    DELETE FROM platform_schema_version WHERE version = 46`);
}

function dropT3ReconcileMigration(db: DatabaseSync): void {
  dropFollowUpGoalMigration(db);
  for (const index of t3ReconcileIndexes) db.exec(`DROP INDEX ${index}`);
  db.exec("DELETE FROM platform_schema_version WHERE version = 45");
}

function dropLaneFeedMigration(db: DatabaseSync): void {
  dropT3ReconcileMigration(db);
  db.exec(`DROP TABLE announcement_reads; DROP TABLE announcements; DROP TABLE lane_checkpoints;
    DELETE FROM platform_schema_version WHERE version = 44`);
}

function dropSemonAnalyticsMigration(db: DatabaseSync): void {
  dropLaneFeedMigration(db);
  db.exec("DROP TABLE semon_analytics_snapshot; DROP TABLE semon_parity_log; DELETE FROM platform_schema_version WHERE version = 43");
}

function dropDashboardSpendMigration(db: DatabaseSync): void {
  dropSemonAnalyticsMigration(db);
  db.exec(`DROP TABLE spend_bucket_rollup;
    ALTER TABLE owner_interaction_rollup DROP COLUMN card_prompts;
    ALTER TABLE owner_interaction_hourly DROP COLUMN card_prompts;
    ALTER TABLE spend_rollup DROP COLUMN dashboard_estimate_json;
    DELETE FROM platform_schema_version WHERE version >= 35`);
}

function dropDecisionWriteMigrations(db: DatabaseSync): void {
  dropDashboardSpendMigration(db);
  db.exec(`DROP VIEW decision_read; DROP TABLE decision_outbox; DROP TABLE decision_audit; DROP TABLE decision_challenge;
    DROP TRIGGER decision_request_is_immutable; ALTER TABLE decision DROP COLUMN expires_at;
    DELETE FROM policy_rule WHERE code = 'decision_delivery_failed';
    DELETE FROM platform_schema_version WHERE version >= 33`);
}

function rewindMigrations(db: DatabaseSync, fromVersion: number): void {
  dropDecisionWriteMigrations(db);
  db.exec("DROP INDEX IF EXISTS idx_t3_thread_pr_lookup; DROP INDEX IF EXISTS idx_github_pr_check_recent_closed; DROP INDEX IF EXISTS idx_github_pr_check_open");
  db.exec("DROP TABLE spend_digest_readout; DROP TABLE adoption_publication_event; DROP TABLE connector_pairing_request; DROP TABLE m4_control_settings; DROP TABLE operator_audit_log; DROP TABLE orchestrator_host_pairing");
  if (fromVersion <= 21) db.exec("DROP TABLE pilot_attempt; DROP TABLE pilot_attempt_unjoined");
  if (fromVersion <= 20) db.exec("DROP TABLE semon_pricing_pilot");
  if (fromVersion <= 19) db.exec("DROP TABLE owner_interaction_hourly");
  if (fromVersion <= 18) db.exec("DROP TABLE github_merged_pr; DROP TABLE owner_interaction_rollup; DROP TABLE owner_interaction_source");
  if (fromVersion <= 17) db.exec("DELETE FROM policy_rule WHERE code = 'digest_reminder'");
  if (fromVersion <= 16) db.exec("ALTER TABLE github_pr_check DROP COLUMN merged_checked_at");
  if (fromVersion <= 15) db.exec("ALTER TABLE t3_thread_pr DROP COLUMN merged_at");
  if (fromVersion <= 14) db.exec("DROP TABLE adoption_page_view");
  if (fromVersion <= 13) db.exec("DROP TABLE adoption_social_profile; DROP TABLE adoption_post_snapshot");
  if (fromVersion <= 12) db.exec("ALTER TABLE adoption_snapshot DROP COLUMN archived");
  if (fromVersion <= 40) db.exec("ALTER TABLE goal DROP COLUMN metric_source");
  db.exec("ALTER TABLE agent DROP COLUMN delegation_json");
  db.prepare("DELETE FROM platform_schema_version WHERE version >= ?").run(fromVersion);
}

test("migration 48 preserves lane and goal rows and backfills legacy T3 owner coordinates", (t) => {
  const { store, db, path } = disk(t);
  const ownerAgentId = t3AgentId("fixture-host", "fixture-env", "fixture-thread-1");
  const lane = store.createLane({ slug: "fixture-roster", name: "Fixture roster", ownerAgentId, status: "paused", priorityRank: 7 });
  const opaqueOwner = store.upsertAgent({ id: "fixture-opaque-owner", hostId: "fixture-host", externalRef: "fixture-thread-2",
    role: "manager", connectorKind: "codex", label: "Fixture opaque owner", status: "idle" });
  const legacy = store.createLane({ slug: "fixture-legacy", name: "Fixture legacy", ownerAgentId: opaqueOwner.id });
  const malformedOwners = [
    ["fixture-empty-env", JSON.stringify(["t3", "fixture-host", "", "fixture-thread-empty-env"])],
    ["fixture-numeric-thread", JSON.stringify(["t3", "fixture-host", "fixture-env", 42])],
    ["fixture-untrimmed", JSON.stringify(["t3", "fixture-host", " fixture-env ", "fixture-thread-untrimmed"])],
    ["fixture-nbsp-host", JSON.stringify(["t3", "\u00a0fixture-host", "fixture-env", "fixture-thread-nbsp"])],
    ["fixture-emspace-env", JSON.stringify(["t3", "fixture-host", "fixture-env\u2003", "fixture-thread-emspace"])],
    ["fixture-bom-thread", JSON.stringify(["t3", "fixture-host", "fixture-env", "\ufefffixture-thread-bom"])],
  ] as const;
  const malformedLanes = malformedOwners.map(([slug, ownerId]) => {
    store.upsertAgent({ id: ownerId, hostId: "fixture-host", externalRef: slug, role: "manager", connectorKind: "t3", label: slug, status: "idle" });
    return { ownerId, lane: store.createLane({ slug, name: slug, ownerAgentId: ownerId, status: "active" }) };
  });
  const goal = store.setGoal({ laneId: lane.id, statement: "Preserve this goal", metricName: "checks", metricTarget: 1 });
  dropRosterMigration(db);
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], 47);

  const migrated = PlatformStore.open(path);
  t.after(() => migrated.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.deepEqual(migrated.getLaneBySlug(lane.slug), {
    ...lane, ownerHost: "fixture-host", ownerEnvId: "fixture-env", ownerThreadId: "fixture-thread-1", role: "lane",
    parkedReason: null, projectPaths: [], repositories: [], silentThresholdHours: null,
  });
  assert.deepEqual(migrated.getLaneBySlug(legacy.slug), legacy);
  for (const { ownerId, lane: malformedLane } of malformedLanes) {
    const expected = { ...malformedLane, ownerAgentId: ownerId, ownerHost: null, ownerEnvId: null, ownerThreadId: null,
      role: "lane", parkedReason: null, projectPaths: [], repositories: [], silentThresholdHours: null };
    assert.deepEqual(migrated.getLaneBySlug(malformedLane.slug), expected);
    assert.throws(() => migrated.setLaneRoster(malformedLane.slug, { ownerAgentId: ownerId }), /ostrom lane move/);
  }
  const nudgeCandidates = migrated.readLaneNudgeCandidates({ now: new Date(Date.now() + 48 * 3600_000) }).candidates;
  for (const { lane: malformedLane } of malformedLanes) {
    assert(!nudgeCandidates.some(({ slug }) => slug === malformedLane.slug));
  }
  assert.deepEqual(migrated.getLatestGoal(lane.id), goal);
  assert(db.prepare("PRAGMA foreign_key_list(lane)").all().some((fk) => fk["from"] === "owner_agent_id" && fk["table"] === "agent"));
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("migration 47 preserves version 46 decisions, linked goals, and operator audits", (t) => {
  const { store, db, path } = disk(t);
  const lane = store.createLane({ slug: "platform", name: "Platform" });
  const goal = store.setGoal({ laneId: lane.id, statement: "Ship it", metricName: "deliveries", metricTarget: 1 });
  const decision = store.createDecision({ ...decisionInput(), laneId: lane.id, followUpGoalId: goal.id });
  const audit = store.recordOperatorAudit({ actor: "owner", connectorKind: "t3", action: "send", outcome: "succeeded" });
  dropCapabilityWriteAuditMigration(db);
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], 46);

  const migrated = PlatformStore.open(path);
  t.after(() => migrated.close());
  assert.deepEqual(migrated.getDecision(decision.id), decision);
  assert.deepEqual(migrated.listOperatorAudit(), [audit]);
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  const entry = migrated.recordCapabilityWriteAudit({
    capabilityId: "CAP-81", capabilityName: "decision_link_goal", interface: "cli",
    actor: "operator", targetId: decision.id, outcome: "succeeded",
  });
  assert.deepEqual(migrated.listCapabilityWriteAudit({ interface: "cli", limit: 1 }), [entry]);
  assert.throws(() => db.exec("UPDATE capability_write_audit SET actor = 'other'"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM capability_write_audit"), /append-only/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO capability_write_audit SELECT * FROM capability_write_audit"), /append-only/);
});

test("migration 46 preserves decision and operator audit rows from version 45", (t) => {
  const { store, db, path } = disk(t);
  const original = store.createDecision(decisionInput());
  const audit = store.recordOperatorAudit({ actor: "owner", connectorKind: "t3", action: "send", outcome: "succeeded" });
  dropFollowUpGoalMigration(db);
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], 45);

  const migrated = PlatformStore.open(path);
  t.after(() => migrated.close());
  assert.deepEqual(migrated.getDecision(original.id), original);
  assert.deepEqual(migrated.listOperatorAudit(), [audit]);
  assert.throws(() => db.exec("DELETE FROM operator_audit_log"), /append-only/);
  assert.throws(() => migrated.recordOperatorAudit({
    actor: "owner", connectorKind: null, action: "decision_resolve", outcome: "succeeded",
  }), /CHECK constraint failed/);
  const rejection = migrated.recordOperatorAudit({
    actor: "owner via hayek", connectorKind: null, action: "decision_resolve", outcome: "succeeded", detail: { channel: "hayek" },
  });
  assert.equal(rejection.id, audit.id + 1);
});

test("migration 45 adds indexes for T3 reconciliation to an existing platform database", (t) => {
  const { db, path } = disk(t);
  dropT3ReconcileMigration(db);
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], 44);

  const migrated = PlatformStore.open(path);
  t.after(() => migrated.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").all();
  for (const name of t3ReconcileIndexes) assert(indexes.some((index) => index["name"] === name), name);

  const plan = db.prepare(`EXPLAIN QUERY PLAN UPDATE run SET status = 'interrupted'
    WHERE agent_id = ? AND status IN ('running', 'waiting_input', 'waiting_approval', 'stalled')`).all("agent");
  const details = plan.map((row) => row["detail"]).join("\n");
  assert.match(details, /SEARCH run USING INDEX idx_run_agent_id\b/);
  assert.doesNotMatch(details, /SCAN run\b/);
});

test("lists agents for a single host in ID order", (t) => {
  const store = memory(t);
  for (const [id, hostId] of [["b", "east"], ["a", "east"], ["c", "west"]] as const) {
    store.upsertAgent({ id, hostId, role: "worker", connectorKind: "t3", status: "idle", label: id, externalRef: id });
  }
  assert.deepEqual(store.listAgents("east").map(({ id }) => id), ["a", "b"]);
  assert.deepEqual(store.listAgents("missing"), []);
  assert.deepEqual(store.listAgents().map(({ id }) => id), ["a", "b", "c"]);
});

test("migration 43 adds empty Semon analytics tables to an existing platform database", (t) => {
  const { store, db, path } = disk(t);
  const lane = store.createLane({ slug: "example", name: "Example" });
  dropSemonAnalyticsMigration(db);
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], 42);
  const migrated = PlatformStore.open(path);
  t.after(() => migrated.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.deepEqual(migrated.getLaneBySlug(lane.slug), lane);
  assert.deepEqual(migrated.listSemonAnalyticsSnapshots(), []);
  assert.deepEqual(migrated.listSemonParitySamples(), []);
});

test("migration 33 preserves existing decisions and writes restart-safe confirmations and immutable audit rows", (t) => {
  const { store, db, path } = disk(t);
  const previous = store.createDecision(decisionInput("previous-request"));
  const request = store.createDecision({ ...decisionInput("owner-request"), options: [{ label: "Approve", tradeoff: "Ship" }] });
  dropDecisionWriteMigrations(db);
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const now = () => "2026-12-02T12:00:00.000Z";
  const prepareStore = PlatformStore.open(path, { now });
  assert.deepEqual(prepareStore.getDecision(previous.id), previous);
  const { confirmationToken } = prepareStore.issueOwnerDecisionChallenge(request.id, "approve", owner);
  const eventId = prepareStore.listDecisionEvents(request.id).at(-1)?.id;
  prepareStore.close();
  const stored = db.prepare("SELECT * FROM decision_challenge WHERE decision_id = ?").get(request.id);
  assert(stored);
  assert.equal(stored["token_digest"], sha256Hex(confirmationToken));
  assert(!Object.values(stored).includes(confirmationToken));
  assert.equal(stored["actor_sub"], actor.sub);
  assert.equal(stored["event_id"], eventId);
  assert.equal(stored["action"], "approve");
  assert.equal(stored["expires_at"], "2026-12-02T12:02:00.000Z");

  const reopened = PlatformStore.open(path, { now });
  t.after(() => reopened.close());
  const origin = "https://dashboard.example.test";
  const note = "Reviewed";
  const resolve = () => reopened.recordOwnerDecision(request.id, "approve", owner, confirmationToken, note, origin);
  assert.equal(resolve().status, "approved");
  const row = db.prepare("SELECT * FROM decision_audit WHERE decision_id = ?").get(request.id);
  assert(row);
  assert.equal(row["challenge_id"], stored["id"]);
  assert.equal(row["client_origin"], origin);
  assert.equal(row["note"], note);
  assert.equal(row["decision_sha256"], sha256Hex(canonicalJson({
    title: request.title, recommendation: request.recommendation, options: request.options,
  })));
  assert.throws(resolve, (error) => error instanceof DecisionReplayError && error.audit.audit_id === row["audit_id"]);
  assert.throws(() => db.exec("UPDATE decision_audit SET note = 'changed'"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM decision_audit"), /append-only/);
  assert.throws(() => db.exec("UPDATE decision SET title = 'changed' WHERE id = 'previous-request'"), /decision is immutable/);
});

test("migration 38 preserves challenges, audits and outbox links while allowing rejection", (t) => {
  const { store, db, path } = disk(t);
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const decided = store.createDecision(decisionInput("before-migration"));
  const token = store.issueOwnerDecisionChallenge(decided.id, "approve", owner).confirmationToken;
  store.recordOwnerDecision(decided.id, "approve", owner, token, "Existing", "https://dashboard.example.test");
  const pending = store.createDecision(decisionInput("pending-migration"));
  store.issueOwnerDecisionChallenge(pending.id, "defer", owner);
  const beforeChallenges = db.prepare("SELECT id, decision_id, action FROM decision_challenge ORDER BY id").all();
  const beforeAudits = db.prepare("SELECT audit_id, challenge_id, action FROM decision_audit ORDER BY audit_id").all();
  dropSemonAnalyticsMigration(db);
  db.exec("DELETE FROM platform_schema_version WHERE version >= 38");
  const migrated = PlatformStore.open(path);
  t.after(() => migrated.close());
  assert.deepEqual(db.prepare("SELECT id, decision_id, action FROM decision_challenge ORDER BY id").all(), beforeChallenges);
  assert.deepEqual(db.prepare("SELECT audit_id, challenge_id, action FROM decision_audit ORDER BY audit_id").all(), beforeAudits);
  assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
  assert.equal(migrated.pendingDecisionDeliveries()[0]?.decision_id, decided.id);
  const rejected = migrated.createDecision(decisionInput("after-migration"));
  const rejectToken = migrated.issueOwnerDecisionChallenge(rejected.id, "reject", owner).confirmationToken;
  assert.equal(migrated.recordOwnerDecision(rejected.id, "reject", owner, rejectToken, null,
    "https://dashboard.example.test").answer, "Rejected");
  assert.equal(db.prepare("SELECT action FROM decision_audit WHERE decision_id = ?").get(rejected.id)?.["action"], "rejected");
});

test("create decision reads requestedBy after evidence serialization", (t) => {
  const store = memory(t);
  const input: CreateDecisionInput = { ...decisionInput("late-requested-by"), requestedBy: "validated-requester", evidence: null };
  input.evidence = {
    get serialized() {
      input.requestedBy = "persisted-requester";
      return true;
    },
  };

  const decision = store.createDecision(input);

  assert.equal(decision.requestedBy, "persisted-requester");
  assert.deepEqual(decision.evidence, { serialized: true });
});

test("owner answers preserve chosen options and free-text replies", (t) => {
  const store = memory(t);
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  for (const [id, answer] of [["chosen-option", "Request revisions"], ["typed-reply", "Please send the four pair details."]] as const) {
    const decision = store.createDecision(decisionInput(id));
    const token = store.issueOwnerDecisionChallenge(id, "approve", owner).confirmationToken;
    assert.equal(store.recordOwnerDecision(id, "approve", owner, token, answer, "https://dashboard.example.test", answer).answer, answer);
    assert.equal(store.pendingDecisionDeliveries().find(({ decision_id }) => decision_id === id)?.answer, answer);
    assert.equal(store.getDecision(decision.id)?.status, "approved");
  }
});

test("migration 34 preserves queued and delivered outbox rows", (t) => {
  const { store, db, path } = disk(t);
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  for (const id of ["first", "second", "third"]) {
    store.createDecision(decisionInput(id));
    const { confirmationToken } = store.issueOwnerDecisionChallenge(id, "approve", owner);
    store.recordOwnerDecision(id, "approve", owner, confirmationToken, null, "https://dashboard.example.test");
  }
  const [first, second] = store.pendingDecisionDeliveries();
  store.recordDecisionDelivery(first!.audit_id, true);
  store.recordDecisionDelivery(second!.audit_id, false);
  const pending = store.pendingDecisionDeliveries();
  const readRows = () => db.prepare(`SELECT rowid, audit_id, client_request_id, wb_msg_id, delivery_status, delivered_at
    FROM decision_outbox ORDER BY rowid`).all();
  const rows = readRows();
  dropDashboardSpendMigration(db);
  db.exec(`ALTER TABLE decision_outbox DROP COLUMN thread_mismatches;
    DELETE FROM policy_rule WHERE code = 'decision_delivery_failed';
    DELETE FROM platform_schema_version WHERE version = 34`);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.deepEqual(readRows(), rows);
  assert.deepEqual(upgraded.pendingDecisionDeliveries(), pending);
  assert.equal(upgraded.getDecision("first")?.ownerDeliveryStatus, "delivered");
});

function withoutTelegramActions(table: string): string {
  const actions = telegramAuditActions.map((action) => `'${action}'`).join(", ");
  return table.replace(`, ${actions}`, "").replace(` OR action IN (${actions})`, "");
}

function withoutExternalActions(table: string): string {
  const actions = "'external_inbox_approve', 'external_inbox_reject', 'external_inbox_quarantine_drop'";
  return withoutTelegramActions(table).replace(`, ${actions}`, "").replace(` OR action IN (${actions})`, "");
}

function auditTableBeforeDecisionReplies(db: DatabaseSync): string {
  const table = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'operator_audit_log'").get()?.["sql"];
  assert(typeof table === "string");
  const v26 = withoutExternalActions(table).replaceAll(", 'decision_reply'", "");
  assert.notEqual(v26, table);
  return v26;
}

function rewindConnectorMigration(db: DatabaseSync): string {
  const table = auditTableBeforeDecisionReplies(db);
  dropDecisionWriteMigrations(db);
  db.exec("DROP TABLE connector_pairing_request; DROP TABLE m4_control_settings; ALTER TABLE agent DROP COLUMN delegation_json; DROP TABLE spend_digest_readout; DROP TABLE adoption_publication_event; DELETE FROM platform_schema_version WHERE version >= 26");
  for (const column of ["transport", "connector_public_key_spki", "connector_key_fingerprint", "connector_token_hash",
    "connector_token_issued_at", "connector_last_seen_at"]) {
    db.exec(`ALTER TABLE orchestrator_host_pairing DROP COLUMN ${column}`);
  }
  return table.replace(", 'connector_pair_approve', 'connector_pair_deny', 'credential_ttl_update'", "")
    .replace(" OR action IN ('credential_ttl_update', 'connector_pair_approve', 'connector_pair_deny')", "");
}

function auditTableBeforeDecisions(table: string): string {
  return table.replace(", 'decision_approve', 'decision_defer', 'decision_resolve'", "")
    .replace(" OR action IN ('decision_approve', 'decision_defer')", "");
}

test("creating a connector pairing prunes expired requests and preserves live requests", (t) => {
  const store = memory(t);
  const input = {
    hostLabel: "host-alpha", connectorKind: "t3" as const, detectedTools: ["t3"], publicKeySpki: "fixture-key",
    keyFingerprint: "fixture-fingerprint", createdAt: "2026-11-27T04:00:00.000Z",
  };
  const expiredAt = "2026-11-27T04:01:00.000Z";
  const liveUntil = "2026-11-27T04:02:00.000Z";
  assert(store.createConnectorPairing({ ...input, id: "old", userCode: "AAAA-AAAA", deviceCodeHash: "old-hash", expiresAt: expiredAt }));
  assert(store.createConnectorPairing({ ...input, id: "live", userCode: "BBBB-BBBB", deviceCodeHash: "live-hash", expiresAt: liveUntil }));
  assert(store.createConnectorPairing({
    ...input, id: "new", userCode: "AAAA-AAAA", deviceCodeHash: "new-hash", expiresAt: liveUntil, createdAt: expiredAt,
  }));
  assert.equal(store.getConnectorPairingByDeviceHash("old-hash"), null);
  assert.equal(store.getConnectorPairingByDeviceHash("live-hash")?.id, "live");
  assert.equal(store.getConnectorPairingByDeviceHash("new-hash")?.id, "new");
});

test("migration 17 seeds the digest reminder rule on an existing database", (t) => {
  const { db, path } = disk(t);
  rewindMigrations(db, 17);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.equal(db.prepare("SELECT version FROM platform_schema_version WHERE version = 17").get()?.["version"], 17);
  const rule = upgraded.listPolicyRules().find(({ code }) => code === "digest_reminder");
  assert.ok(rule);
  const { updatedAt, ...fields } = rule;
  assert.ok(Number.isFinite(Date.parse(updatedAt)));
  assert.deepEqual(fields, {
    id: "digest_reminder", code: "digest_reminder", sourceRef: "Operator team policy §4", mode: "observe", params: {}, enabled: true,
  });
});

test("the archived migration preserves existing snapshots and defaults them to unarchived", (t) => {
  const { store, db, path } = disk(t);
  const snapshot = adoptionSnapshot(undefined, { archived: true });
  store.recordAdoptionSnapshot(snapshot, []);
  assert.equal(db.prepare("SELECT archived FROM adoption_snapshot").get()?.["archived"], 1);
  rewindMigrations(db, 12);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.deepEqual(upgraded.readAdoptionSummary().products[0]?.latest, { ...snapshot, archived: false, historyDays: 0 });
  assert.throws(() => db.exec("UPDATE adoption_snapshot SET archived = 2"), /CHECK constraint failed/);
});

test("migration 31 adds an empty publication cache and keeps adoption snapshots", (t) => {
  const { store, db, path } = disk(t);
  const snapshot = adoptionSnapshot();
  store.recordAdoptionSnapshot(snapshot, []);
  dropDecisionWriteMigrations(db);
  db.exec("DROP TABLE spend_digest_readout; DROP TABLE adoption_publication_event; DELETE FROM platform_schema_version WHERE version >= 31");
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'adoption_publication_event'").get()?.["strict"], 1);
  const summary = upgraded.readAdoptionSummary();
  assert.deepEqual(summary.products[0]?.latest, { ...snapshot, historyDays: 0 });
  assert.deepEqual(summary.publications, []);
});

test("migration 32 adds the strict Semon cache and replays do not replace newer snapshots", (t) => {
  const { db, path } = disk(t);
  dropDecisionWriteMigrations(db);
  db.exec("DROP TABLE spend_digest_readout; DELETE FROM platform_schema_version WHERE version = 32");
  let now = "2026-12-02T01:00:00Z";
  const store = PlatformStore.open(path, { now: () => now });
  t.after(() => store.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'spend_digest_readout'").get()?.["strict"], 1);
  const asOf = "2026-12-02T13:00:00.000Z";
  assert.equal(store.latestSemonDigestCost(asOf), null);
  const report = semonDigestCost();
  assert.deepEqual(store.recordSemonDigestCost(report), report);
  assert.equal(store.latestSemonDigestCost("2026-12-02T00:50:00.123Z"), null);
  const getRow = () => db.prepare("SELECT * FROM spend_digest_readout WHERE date_utc = ?").get(report.date_utc);
  const first = getRow();
  now = "2026-12-02T02:00:00Z";
  assert.deepEqual(store.recordSemonDigestCost(report), report);
  assert.deepEqual(store.recordSemonDigestCost({ ...report, generated_at_utc: "2026-12-02T00:50:00.123455Z" }), report);
  assert.deepEqual(getRow(), first);

  const updated = { ...semonDigestCostWithEstimates(), generated_at_utc: "2026-12-02T02:50:00Z" };
  now = "2026-12-02T03:00:00Z";
  assert.deepEqual(store.recordSemonDigestCost(updated), updated);
  assert.deepEqual(store.recordSemonDigestCost(report), updated);
  assert.deepEqual(store.latestSemonDigestCost(asOf), updated);
  assert.equal(getRow()?.["schema_version"], updated.schema);
  assert.equal(getRow()?.["recorded_at"], "2026-12-02T03:00:00.000Z");
  assert.deepEqual(JSON.parse(String(getRow()?.["freshness_json"])), updated.freshness);
  assert.equal(db.prepare("SELECT count(*) AS count FROM spend_digest_readout").get()?.["count"], 1);
});

test("publication sync upserts by campaign, post and channel and prunes missing rows atomically", (t) => {
  const store = memory(t);
  const first = publicationEvent();
  const second = publicationEvent({ channel: "linkedin", postedAt: first.postedAt });
  const third = publicationEvent({ campaignId: "other-campaign", postedAt: null });
  const fourth = publicationEvent({ postId: "different-post", postedAt: "2026-12-01T04:05:00Z" });
  store.recordPublicationEvents([third, second, first, fourth]);
  assert.deepEqual(store.readAdoptionSummary().publications, [fourth, first, second, third]);
  const updated = { ...first, title: "Updated", externalId: "new-id" };
  const unsafe = { ...third, postedUrl: "javascript:alert(1)" };
  assert.throws(() => store.recordPublicationEvents([updated, unsafe]), /invalid publication URL/);
  assert.deepEqual(store.readAdoptionSummary().publications, [fourth, first, second, third]);
  store.recordPublicationEvents([updated, second]);
  store.recordPublicationEvents([updated, second]);
  assert.deepEqual(store.readAdoptionSummary().publications, [updated, second]);
  store.recordPublicationEvents([]);
  assert.deepEqual(store.readAdoptionSummary().publications, []);
});

test("each direct feed replaces only its own rows while Kirzner replaces its own publications", (t) => {
  const store = memory(t);
  const kirzner = publicationEvent();
  const rss = publicationEvent({ campaignId: "feed:rss:blog", channel: "blog", mode: "rss" });
  const bluesky = publicationEvent({ campaignId: "feed:bluesky:example.bsky.social", mode: "bluesky_feed" });
  store.recordPublicationEvents([kirzner]);
  store.recordPublicationEvents([rss], { feedCampaignId: rss.campaignId });
  store.recordPublicationEvents([bluesky], { feedCampaignId: bluesky.campaignId });
  assert.deepEqual(store.readAdoptionSummary().publications, [bluesky, rss, kirzner]);
  store.recordPublicationEvents([]);
  assert.deepEqual(store.readAdoptionSummary().publications, [bluesky, rss]);
  store.recordPublicationEvents([kirzner]);
  store.recordPublicationEvents([], { feedCampaignId: rss.campaignId });
  assert.deepEqual(store.readAdoptionSummary().publications, [bluesky, kirzner]);
});

test("migration 14 adds strict page view snapshots and keeps existing adoption data", (t) => {
  const { store, db, path } = disk(t);
  const snapshot = adoptionSnapshot();
  store.recordAdoptionSnapshot(snapshot, []);
  store.recordPublishedPostSnapshots([blueskyProfile()], [blueskyPost()]);
  rewindMigrations(db, 14);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  const summary = upgraded.readAdoptionSummary();
  assert.deepEqual(summary.products[0]?.latest, { ...snapshot, historyDays: 0 });
  assert.deepEqual(summary.publishedPosts.posts[0]?.latest, blueskyPost());
  assert.deepEqual(summary.pageViews, []);
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'adoption_page_view'").get()?.["strict"], 1);
  db.exec(`CREATE TRIGGER reject_page BEFORE INSERT ON adoption_page_view WHEN new.request_path = '/reject'
    BEGIN SELECT RAISE(ABORT, 'fixture page view write failure'); END`);
  const row = vercelPageView();
  assert.throws(() => upgraded.recordPageViewSnapshots([row, { ...row, requestPath: "/reject" }]), /fixture page view write failure/);
  assert.throws(() => upgraded.recordPageViewSnapshots([row, new Date()]), PlatformValidationError);
  assert.deepEqual(upgraded.readAdoptionSummary().pageViews, []);
});

test("page view summaries order current snapshots and keep unknown week-over-week counts null", (t) => {
  const store = memory(t);
  const latest = vercelPageView(undefined, { pageviewsDay: 4, visitorsDay: 3, pageviews7d: 18 });
  const empty = vercelPageView(undefined, { requestPath: "/blog/empty" });
  const zero = vercelPageView(undefined, { requestPath: "/zero", projectSlug: "alpha", pageviews7d: 0 });
  store.recordPageViewSnapshots([
    vercelPageView("2026-11-19", { pageviews7d: 1 }),
    vercelPageView("2026-11-21", { pageviewsDay: 1, pageviews7d: 5 }),
    vercelPageView("2026-11-22", { pageviewsDay: 2, visitorsDay: 0, pageviews7d: 11, visitors7d: 6 }),
    vercelPageView("2026-11-24", { pageviewsDay: 3, visitorsDay: 2, pageviews7d: 17 }),
    empty, zero, latest, { ...latest, pageviews7d: 10, capturedAt: "2026-11-30T04:00:00Z" },
  ]);
  assert.deepEqual(store.readAdoptionSummary().pageViews, [
    { latest, wow: { baselineDate: "2026-11-22", pageviewsDay: 2, visitorsDay: 3, pageviews7d: 7, visitors7d: null } },
    { latest: zero, wow: null }, { latest: empty, wow: null },
  ]);
});

test("published snapshot migration preserves adoption and rolls back both new tables on a write failure", (t) => {
  const { store, db, path } = disk(t);
  const product = adoptionSnapshot();
  store.recordAdoptionSnapshot(product, []);
  rewindMigrations(db, 13);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  const profile = blueskyProfile();
  const post = blueskyPost();
  assert.deepEqual(upgraded.readAdoptionSummary().products[0]?.latest, { ...product, historyDays: 0 });
  db.exec(`CREATE TRIGGER reject_post BEFORE INSERT ON adoption_post_snapshot WHEN new.label = 'Reject'
    BEGIN SELECT RAISE(ABORT, 'fixture post write failure'); END`);
  assert.throws(() => upgraded.recordPublishedPostSnapshots([profile], [post, { ...post, label: "Reject" }]),
    /fixture post write failure/);
  assert.deepEqual(upgraded.readAdoptionSummary().publishedPosts, { profiles: [], posts: [] });
  for (const invalid of [null, [], new Date(), { ...post, likeCount: true }, { ...post, repostCount: "0" },
    { ...post, replyCount: Number.MAX_SAFE_INTEGER + 1 }, { ...post, quoteCount: -1 }, { ...post, viewsCount: undefined },
    { ...post, publishedAt: "2026-11-31T12:00:00Z" }, { ...post, uri: "https://example.test" }]) {
    assert.throws(() => upgraded.recordPublishedPostSnapshots([profile], [invalid]), PlatformValidationError);
  }
  assert.deepEqual(upgraded.readAdoptionSummary().publishedPosts, { profiles: [], posts: [] });
});

test("published snapshots keep the newest capture per day and compare the closest eligible baseline", (t) => {
  const store = memory(t);
  const profile = blueskyProfile();
  const post = blueskyPost();
  const later = blueskyPost(undefined, { uri: blueskyUri("newest"), publishedAt: "2026-11-29T12:00:00.000Z" });
  const unknown = blueskyPost(undefined, { uri: blueskyUri("unknown"), publishedAt: null, likeCount: null });
  const first = blueskyProfile(undefined, { actor: "aaa.example", followersCount: null });
  for (const day of ["2026-11-19", "2026-11-21", "2026-11-24"]) {
    store.recordPublishedPostSnapshots([blueskyProfile(day, { followersCount: 100 })], [blueskyPost(day, { likeCount: 2 })]);
  }
  store.recordPublishedPostSnapshots([
    blueskyProfile("2026-11-23", { followersCount: 119 }), blueskyProfile("2026-11-23", { actor: first.actor }),
  ], [
    blueskyPost("2026-11-23", { likeCount: 9, repostCount: 2, replyCount: 3 }),
    blueskyPost("2026-11-23", { uri: unknown.uri, likeCount: 5 }),
  ]);
  store.recordPublishedPostSnapshots([profile, first], [unknown, post, later]);
  store.recordPublishedPostSnapshots(
    [{ ...profile, followersCount: 999, capturedAt: "2026-11-30T00:00:00Z" }],
    [{ ...post, likeCount: 999, capturedAt: "2026-11-30T00:00:00Z" }],
  );
  const updated = { ...post, capturedAt: "2026-11-30T05:00:00.000Z", quoteCount: 2 };
  store.recordPublishedPostSnapshots([], [updated]);
  const { profiles, posts } = store.readAdoptionSummary().publishedPosts;
  assert.deepEqual(profiles, [
    { latest: first, wow: { baselineDate: "2026-11-23", followersCount: null } },
    { latest: profile, wow: { baselineDate: "2026-11-23", followersCount: 4 } },
  ]);
  assert.deepEqual(posts, [
    { latest: later, wow: null },
    { latest: updated, wow: { baselineDate: "2026-11-23", likeCount: 3, repostCount: null, replyCount: -3, quoteCount: null } },
    { latest: unknown, wow: { baselineDate: "2026-11-23", likeCount: null, repostCount: null, replyCount: 0, quoteCount: null } },
  ]);
});

test("adoption weekly traffic deltas require two complete weeks", (t) => {
  for (const incompleteDay of ["2026-11-23", "2026-11-30"]) {
    const store = memory(t);
    const baseline = adoptionSnapshot("2026-11-23", { stars: 40 });
    const latest = adoptionSnapshot();
    for (const snapshot of [baseline, latest]) {
      store.recordAdoptionSnapshot(snapshot.snapshotDate === incompleteDay
        ? { ...snapshot, trafficWeekComplete: false, trafficWeekStart: incompleteDay }
        : snapshot, []);
    }
    const wow = store.readAdoptionSummary().products[0]?.wow;
    assert.ok(wow);
    assert.equal(wow.viewsWeek, null);
    assert.equal(wow.uniqueVisitorsWeek, null);
    assert.equal(wow.uniqueClonersWeek, null);
    assert.equal(wow.stars, 2);
  }
});

test("the host URL migration preserves existing rows and later URL updates", (t) => {
  const { store, db, path } = disk(t);
  const host = { hostId: "east", label: "East", mcpUrl: "http://127.0.0.1:8000/mcp",
    originNamespace: null, connectionState: "connected" } as const;
  const original = store.upsertT3HostState(host);
  assert.equal(original.webUrl, null);
  db.exec("ALTER TABLE t3_host_state DROP COLUMN web_url");
  rewindMigrations(db, 5);
  const upgraded = PlatformStore.open(path);
  const webUrl = "https://t3-east.example";
  try {
    assert.deepEqual(upgraded.listT3HostStates(), [original]);
    assert.equal(upgraded.upsertT3HostState({ ...host, webUrl }).webUrl, webUrl);
  } finally {
    upgraded.close();
  }
  const reopened = PlatformStore.open(path);
  try {
    assert.equal(reopened.listT3HostStates()[0]?.webUrl, webUrl);
    assert.equal(reopened.upsertT3HostState({ ...host, connectionState: "stale" }).webUrl, webUrl);
    assert.equal(reopened.upsertT3HostState({ ...host, webUrl: null }).webUrl, null);
  } finally {
    reopened.close();
  }
});

test("the PR draft migration preserves existing checks and persists draft changes", (t) => {
  const { store, db, path } = disk(t);
  const check = { headSha: "a".repeat(40), isDraft: false, rollupState: "failure", totalChecks: 2, failedChecks: 1 } as const;
  store.recordGitHubPrCheck("org/repo", 7, check);
  const before = store.listGitHubPrChecks();
  db.exec("ALTER TABLE github_pr_check DROP COLUMN is_draft");
  rewindMigrations(db, 6);
  const upgraded = PlatformStore.open(path);
  try {
    assert.deepEqual(upgraded.listGitHubPrChecks(), before);
    assert.equal(upgraded.listGitHubPrChecks()[0]?.isDraft, false);
    upgraded.recordGitHubPrCheck("org/repo", 7, { ...check, isDraft: true });
    assert.equal(db.prepare("SELECT is_draft FROM github_pr_check").get()?.["is_draft"], 1);
  } finally {
    upgraded.close();
  }
  rewindMigrations(db, 6);
  const reopened = PlatformStore.open(path);
  try {
    assert.equal(reopened.listGitHubPrChecks()[0]?.isDraft, true);
    reopened.recordGitHubPrCheck("org/repo", 7, check);
    assert.equal(reopened.listGitHubPrChecks()[0]?.isDraft, false);
  } finally {
    reopened.close();
  }
});

test("the goal stale policy migration seeds existing databases", (t) => {
  const { db, path } = disk(t);
  db.exec("DELETE FROM policy_rule WHERE code = 'goal_stale'");
  rewindMigrations(db, 7);
  const upgraded = PlatformStore.open(path);
  try {
    const rule = upgraded.listPolicyRules().find(({ code }) => code === "goal_stale");
    assert.equal(rule?.id, "goal_stale");
    assert.equal(rule?.sourceRef, "Operator team policy §3");
    assert.equal(rule?.mode, "observe");
    assert.deepEqual(rule?.params, { staleHours: 24 });
    assert.equal(rule?.enabled, true);
  } finally {
    upgraded.close();
  }
});

test("the spend rollup migration is idempotent and preserves per-session snapshots", (t) => {
  const { store, db, path } = disk(t);
  const snapshot = store.upsertSpendSnapshot({ sessionUid: "session-1", source: "semon", usdEst: 8 });
  rewindMigrations(db, 8);
  db.exec("DROP TABLE spend_rollup");
  const rollup: SpendRollup = {
    scopeKind: "team", scopeId: null, period: "daily", source: "semon", since: "2026-11-27T00:00:00.000Z",
    until: "2026-11-27T13:00:00.000Z", observedAt: "2026-11-27T13:00:00.000Z", sessionCount: 2,
    unpricedCount: 3, incompleteCount: 4, usdEst: 8, sourceReportedUsd: null, billedUsd: null, preferredUsd: 8,
    coverage: "partial", snapshotId: "generation-1", asOf: null,
  };
  const upgraded = PlatformStore.open(path);
  try {
    assert.equal(upgraded.getSpendRollup(rollup, rollup.since), null);
    assert.deepEqual(upgraded.upsertSpendRollup(rollup), rollup);
    assert.equal(db.prepare("SELECT scope_id FROM spend_rollup").get()?.["scope_id"], "");
    assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'spend_rollup'").get()?.["strict"], 1);
  } finally {
    upgraded.close();
  }
  rewindMigrations(db, 8);
  const reopened = PlatformStore.open(path);
  try {
    assert.deepEqual(reopened.getSpendRollup(rollup, "2026-11-27T00:00:00Z"), rollup);
    assert.deepEqual(reopened.getSpendSnapshot(snapshot.sessionUid), snapshot);
    const updated = { ...rollup, usdEst: 9, preferredUsd: 9, snapshotId: "generation-2" };
    assert.deepEqual(reopened.upsertSpendRollup(updated), updated);
    assert.deepEqual(reopened.getSpendRollup(rollup, rollup.since), updated);
    assert.equal(db.prepare("SELECT count(*) AS count FROM spend_rollup").get()?.["count"], 1);
    assert.equal(reopened.getSpendRollup({ ...rollup, source: "magpie" }, rollup.since), null);
    assert.equal(reopened.getSpendRollup({ ...rollup, period: "monthly" }, rollup.since), null);
    assert.equal(reopened.getSpendRollup({ ...rollup, scopeKind: "agent", scopeId: "agent-1" }, rollup.since), null);
    assert.equal(reopened.getSpendRollup(rollup, "2026-11-26T00:00:00Z"), null);
    for (const input of [
      { scopeKind: "other" }, { scopeId: "" }, { scopeKind: "lane" }, { scopeKind: "agent", scopeId: 42 },
      { period: "yearly" }, { source: "other" }, { sessionCount: -1 }, { unpricedCount: 1.5 }, { incompleteCount: Infinity },
      { usdEst: -1 }, { sourceReportedUsd: "8" }, { billedUsd: NaN }, { preferredUsd: Infinity },
      { since: "2026-11-31T00:00:00Z" }, { until: "2026-11-26T00:00:00Z" }, { observedAt: "yesterday" },
    ]) assert.throws(() => reopened.upsertSpendRollup({ ...rollup, ...input } as SpendRollup), PlatformValidationError);
  } finally {
    reopened.close();
  }
});

test("the goal completion migration preserves existing goals and their foreign keys", (t) => {
  const { store, db, path } = disk(t);
  const lane = store.createLane({ slug: "releases", name: "Releases" });
  const decision = store.createDecision({ ...decisionInput(), laneId: lane.id });
  store.answerDecision(decision.id, { status: "approved", decidedBy: "owner", answer: "yes" });
  const input = { laneId: lane.id, statement: "Ship the release", metricName: "Releases", metricUnit: "releases",
    metricCurrent: 0, metricTarget: 1, weekStart: "2026-11-23", weeklyPlan: ["Test", "Ship"], approvedDecisionId: decision.id };
  const original = store.setGoal({ ...input, id: "goal-original" });
  rewindMigrations(db, 9);
  db.exec(`DROP TABLE goal_audit_log;
    DROP INDEX idx_goal_active_lane_week;
    ALTER TABLE goal DROP COLUMN completed_at;
    CREATE UNIQUE INDEX goal_by_lane_week ON goal (lane_id, week_start)`);

  const upgraded = PlatformStore.open(path);
  try {
    assert.deepEqual(upgraded.listGoals(), [{ ...original, completedAt: null }]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_list(goal)").all().map(({ table }) => table).sort(), ["decision", "lane"]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const completed = upgraded.completeGoal(lane.id);
    const replacement = upgraded.setGoal({ ...input, id: "goal-replacement" });
    assert.notEqual(replacement.id, original.id);
    rewindMigrations(db, 9);
    const reopened = PlatformStore.open(path);
    try {
      assert.deepEqual(reopened.listGoals(), [replacement, completed]);
    } finally {
      reopened.close();
    }
  } finally {
    upgraded.close();
  }
});

const ownerGoalInput = { statement: "Ship the release", metricName: "Releases", metricUnit: "releases", metricSource: null,
  metricCurrent: 0, metricTarget: 2, weekStart: "2026-11-23" };

function laneWithOwner(store: PlatformStore, slug: string, externalRef: string) {
  const owner = store.upsertAgent({ id: `${slug}-owner`, role: "manager", connectorKind: "t3", hostId: "east",
    externalRef, label: "Manager", status: "active" });
  return store.createLane({ slug, name: slug, ownerAgentId: owner.id });
}

function registerLaneOwnerThread(store: PlatformStore, threadId: string, title: string, hostId = "east") {
  const environmentId = `env-${hostId}`;
  const id = t3AgentId(hostId, environmentId, threadId);
  store.upsertAgent({ id, role: "manager", connectorKind: "t3", hostId,
    externalRef: `${environmentId}/${threadId}`, label: title, status: "idle" });
  return { id, threadId, title, parentThreadId: null, relationshipToParent: null, archived: false, settled: false };
}

function rosterOwner() {
  const email = "owner@example.test";
  return verifyOwnerActor({ email }, createServerWritePolicyConfig({ ownerEmails: [email] }).ownerEmails);
}

test("a failed move rolls back the old-owner record, all owner fields and roster metadata", (t) => {
  const { store, db } = disk(t);
  const lane = store.createLane({ slug: "example", name: "Example", ownerHost: "host-a",
    ownerEnvId: "env-a", ownerThreadId: "thread-a", ownerHarness: "codex" });
  const snapshot = store.readRosterSnapshot();
  const meta = () => db.prepare("SELECT generation, as_of FROM roster_meta WHERE id = 1").get();
  const before = meta();
  db.exec(`CREATE TRIGGER reject_lane_move BEFORE UPDATE OF owner_thread_id ON lane
    WHEN NEW.owner_thread_id = 'thread-b'
    BEGIN SELECT RAISE(ABORT, 'fixture move failure'); END`);
  const move = () => store.moveLane(lane.slug, { to: "t3:host-b/env-b/thread-b", harness: "claude" },
    () => ({ thread: "thread-a", environmentId: "env-a" }));
  assert.throws(move, /fixture move failure/);
  assert.deepEqual(store.getLaneBySlug(lane.slug), lane);
  assert.equal(store.getAgent(t3AgentId("host-b", "env-b", "thread-b")), null);
  assert.deepEqual(db.prepare("SELECT * FROM lane_owner_history").all(), []);
  assert.deepEqual(meta(), before);
  assert.strictEqual(store.readRosterSnapshot(), snapshot);
  db.exec("DROP TRIGGER reject_lane_move");
  assert.equal(move().ownerHarness, "claude");
  const [history] = db.prepare("SELECT lane_id, host, env_id, thread_id, moved_at, moved_by, generation FROM lane_owner_history").all();
  assert.deepEqual({ ...history }, { lane_id: lane.id, host: "host-a", env_id: "env-a", thread_id: "thread-a",
    moved_by: "thread-a", moved_at: meta()?.["as_of"], generation: Number(before?.["generation"]) + 1 });
});

test("lane owner fields are capped and same-thread moves do not add history", (t) => {
  const { store, db } = disk(t);
  const owner = rosterOwner();
  for (const [field, length] of [["ownerHost", 65], ["ownerEnvId", 129], ["ownerThreadId", 129]] as const) {
    assert.throws(() => store.createLane({ slug: `bad-${field.toLowerCase()}`, name: "Bad", ownerHost: "host", ownerEnvId: "env",
      ownerThreadId: `thread-bad-${field}`, [field]: "x".repeat(length) }), PlatformValidationError);
    const part = field === "ownerHost" ? `h${"x".repeat(length - 1)}` : "x".repeat(length);
    const target = field === "ownerHost" ? `t3:${part}/env/thread` : field === "ownerEnvId" ? `t3:host/${part}/thread` : `t3:host/env/${part}`;
    const lane = store.createLane({ slug: `move-${field.toLowerCase()}`, name: "Move", ownerHost: "host", ownerEnvId: "env",
      ownerThreadId: `thread-move-${field}` });
    assert.throws(() => store.moveLane(lane.slug, { to: target }, owner), PlatformValidationError);
  }
  const lane = store.createLane({ slug: "same", name: "Same", ownerHost: "host", ownerEnvId: "env", ownerThreadId: "thread-same", ownerHarness: "codex" });
  const generation = store.readRosterSnapshot().etag;
  assert.throws(() => store.moveLane(lane.slug, { to: "t3:host/env/thread-same", harness: "codex" }, owner),
    (err: unknown) => err instanceof PlatformValidationError && err.message === "lane already owns this thread");
  assert.equal(store.readRosterSnapshot().etag, generation);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM lane_owner_history").get()?.["count"], 0);
  store.moveLane(lane.slug, { to: "t3:host/env/thread-same", harness: "claude" }, owner);
  assert.equal(store.getLaneBySlug(lane.slug)?.ownerHarness, "claude");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM lane_owner_history").get()?.["count"], 0);
  assert.equal(JSON.parse(store.readRosterSnapshot().body.toString()).lanes.find((item: { id: string }) => item.id === "same").previous_threads.length, 0);
});

test("v1 snapshots keep ordinary routing roles without changing stored lane roles", (t) => {
  const store = memory(t);
  for (const role of ["memory", "perception", "observer"] as const) {
    const slug = `fixture-${role}`;
    store.createLane({ slug, name: slug, role, ownerHost: "fixture-host", ownerEnvId: "fixture-env", ownerThreadId: slug });
    const snapshot = JSON.parse(store.readRosterSnapshot().body.toString());
    const row = snapshot.lanes.find((item: { id: string }) => item.id === slug);
    assert.equal(row.role, role === "observer" ? "observer" : "lane");
    assert.equal(row.thread, slug);
    assert.equal(store.getLaneBySlug(slug)?.role, role);
  }
});

test("worst-case roster snapshot stays under its byte ceiling and keeps routing fields", (t) => {
  const store = memory(t);
  const long = (length: number, prefix = "a") => prefix + "x".repeat(length - 1);
  const count = 35;
  for (let index = 0; index < count; index++) {
    const slug = `lane-${String(index).padStart(2, "0")}`;
    const lane = store.createLane({ slug, name: long(120), ownerHost: long(64), ownerEnvId: long(128, "e"),
      ownerThreadId: `${String(index).padStart(2, "0")}t${"x".repeat(125)}`, ownerHarness: "codex", projectPaths: Array(16).fill("p".repeat(256)),
      repositories: Array(16).fill("r".repeat(128)) });
    for (let move = 0; move < 5; move++) store.moveLane(slug,
      { to: `t3:${long(64)}/${long(128, "e")}/${String(index).padStart(2, "0")}${move}${"x".repeat(125)}` }, rosterOwner());
    assert(lane.id);
  }
  const snapshot = store.readRosterSnapshot();
  assert(snapshot.body.byteLength <= 40_960);
  const data = JSON.parse(snapshot.body.toString("utf8"));
  assert.equal(data.lanes.length, count);
  for (const lane of data.lanes) {
    for (const field of ["id", "state", "role", "host", "env", "thread", "harness"]) assert(field in lane);
  }
});

test("lane groups validate identifiers, update the roster ETag and serialize additively", (t) => {
  const { store, db } = disk(t);
  const lane = store.createLane({ slug: "grouped", name: "Grouped" });
  const meta = () => db.prepare("SELECT generation FROM roster_meta WHERE id = 1").get()?.["generation"];
  const initialGeneration = Number(meta());
  const initialSnapshot = JSON.parse(store.readRosterSnapshot().body.toString()) as { lanes: Array<Record<string, unknown>> };
  assert.equal(Object.hasOwn(initialSnapshot.lanes[0]!, "group"), false);
  for (const group of ["foreground", "background", "pilot-1", null]) {
    store.updateLane(lane.slug, { group }, rosterOwner());
  }
  const before = store.readRosterSnapshot();
  const beforeGeneration = Number(meta());
  const changed = store.updateLane(lane.slug, { group: "background" }, rosterOwner());
  const after = store.readRosterSnapshot();
  assert.equal(changed.group, "background");
  assert.equal(Number(meta()), beforeGeneration + 1);
  assert.notEqual(after.etag, before.etag);
  assert.equal((JSON.parse(after.body.toString()) as { lanes: Array<Record<string, unknown>> }).lanes[0]!.group, "background");
  assert(Number(meta()) > initialGeneration);
  for (const group of ["", "Background", "bad group", "x".repeat(65)]) {
    assert.throws(() => store.updateLane(lane.slug, { group }, rosterOwner()), PlatformValidationError);
  }
});

test("only an active Chief or verified owner can change ordinary lane groups", (t) => {
  const { store } = disk(t);
  store.createLane({ slug: "chief-of-staff", name: "Chief", ownerHost: "host", ownerEnvId: "env", ownerThreadId: "chief-thread" });
  const lane = store.createLane({ slug: "ordinary", name: "Ordinary" });
  assert.throws(() => store.updateLane(lane.slug, { group: "background" }, undefined, { thread: "ordinary-thread" }), PlatformForbiddenError);
  assert.equal(store.updateLane(lane.slug, { group: "background" }, undefined, { thread: "chief-thread" }).group, "background");
  const privileged = store.createLane({ slug: "coordinator", name: "Coordinator", role: "coordinator" }, rosterOwner());
  assert.throws(() => store.updateLane(privileged.slug, { group: "background" }, undefined, { thread: "chief-thread" }), /Cloudflare Access owner assertion/);
  assert.equal(store.updateLane(privileged.slug, { group: "background" }, rosterOwner()).group, "background");
});

test("roster snapshots cache exact bytes, bound fields and preserve five prior threads without time filtering", (t) => {
  let now = "2026-01-01T00:00:00Z";
  const store = memory(t, () => now);
  const owner = rosterOwner();
  for (let index = 19; index >= 0; index--) {
    const slug = `lane-${String(index).padStart(2, "0")}`;
    store.createLane({ slug, name: `Example lane ${index}`, status: index % 4 === 0 ? "paused" : "active",
      role: index === 1 ? "coordinator" : "lane", ownerHost: "example-host", ownerEnvId: "example-env",
      ownerThreadId: `${slug}-thread-0`, ownerHarness: "codex",
      projectPaths: [`/work/${slug}`, `/work/${slug}/docs`], repositories: [`example/${slug}`] });
    for (let move = 1; move <= (index === 0 ? 7 : 2); move++) {
      store.moveLane(slug, { to: `t3:example-host/example-env/${slug}-thread-${move}`, harness: "codex" }, owner);
    }
  }
  now = "2026-03-01T02:03:04Z";
  store.updateLane("lane-19", { name: "Different name" });
  const initial = store.readRosterSnapshot();
  assert(initial.body.length < 15_000);
  const data = JSON.parse(initial.body.toString("utf8"));
  assert.equal(data.schema, "ostrom-roster/v1");
  assert.equal(data.as_of, "2026-03-01T02:03:04.000Z");
  assert.equal(data.generated_at, data.as_of);
  assert.equal(initial.etag, `"ostrom-roster-v1-${data.generation}"`);
  assert.deepEqual(data.lanes.map(({ id }: { id: string }) => id),
    Array.from({ length: 20 }, (_, index) => `lane-${String(index).padStart(2, "0")}`));
  assert.deepEqual(data.lanes[0], {
    id: "lane-00", name: "Example lane 0", state: "parked", role: "lane", host: "example-host",
    env: "example-env", thread: "lane-00-thread-7", harness: null,
    previous_threads: [6, 5, 4, 3, 2].map((index) => ({
      env: "example-env", thread: `lane-00-thread-${index}`, moved_at: "2026-01-01T00:00:00.000Z",
    })),
    paths: ["/work/lane-00", "/work/lane-00/docs"], repos: ["example/lane-00"],
  });
  assert.equal(data.lanes[1].role, "coordinator");
  assert.equal(data.lanes[1].harness, "codex");
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
  const exec = t.mock.method(DatabaseSync.prototype, "exec");
  assert.strictEqual(store.readRosterSnapshot().body, initial.body);
  assert.strictEqual(store.readRosterSnapshot(), initial);
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(exec.mock.callCount(), 0);
  store.updateLane("lane-19", { priorityRank: 50 });
  assert.strictEqual(store.readRosterSnapshot(), initial);
  store.updateLane("lane-19", { name: "x".repeat(121), projectPaths: Array(17).fill("p".repeat(257)),
    repositories: Array(17).fill("r".repeat(129)), parkedReason: "Waiting" });
  const updated = store.readRosterSnapshot();
  assert.equal(updated.etag, `"ostrom-roster-v1-${Number(data.generation) + 1}"`);
  const capped = JSON.parse(updated.body.toString()).lanes[19];
  assert.equal(capped.name, "x".repeat(120));
  assert.deepEqual(capped.paths, Array(16).fill("p".repeat(256)));
  assert.deepEqual(capped.repos, Array(16).fill("r".repeat(128)));
  store.createLane({ slug: "zz", name: "Last" });
  assert.equal(store.readRosterSnapshot().etag, `"ostrom-roster-v1-${Number(data.generation) + 2}"`);
  store.updateLaneStatus(store.getLaneBySlug("zz")!.id, "archived");
  const parked = store.readRosterSnapshot();
  assert.equal(parked.etag, `"ostrom-roster-v1-${Number(data.generation) + 3}"`);
  assert.equal(JSON.parse(parked.body.toString()).lanes.at(-1).state, "parked");
});

test("a unique T3 title creates one pending proposal and an explicit owner move assigns the owner", (t) => {
  const store = memory(t);
  const lane = store.createLane({ slug: "blog", name: " Blog " });
  const pausedLane = store.createLane({ slug: "paused", name: "Paused", status: "paused" });
  const candidate = registerLaneOwnerThread(store, "candidate", "BLOG");
  const child = { ...registerLaneOwnerThread(store, "child", "blog"), parentThreadId: candidate.threadId };
  const paused = registerLaneOwnerThread(store, "paused", "Paused");
  const sync = () => store.syncLaneOwnersFromT3("east", "env-east", [candidate, child, paused]);

  const [proposal] = sync();
  assert.ok(proposal);
  const reason = "lane has no assigned owner";
  assert.deepEqual(proposal, { decisionId: proposal.decisionId, laneSlug: "blog",
    previousOwnerAgent: null, nextOwnerAgent: candidate.id, reason });
  const decision = store.getDecision(proposal.decisionId);
  assert.ok(decision);
  assert.equal(decision.laneId, lane.id);
  assert.equal(decision.status, "pending");
  assert.equal(decision.authority, "chief_pm");
  assert.equal(decision.category, "routine");
  assert.equal(decision.urgency, "digest");
  assert.equal(decision.requestedBy, "ostrom:t3-supervisor");
  assert.deepEqual(decision.evidence, { kind: "roster_owner_proposal", laneSlug: "blog",
    previousOwnerAgentId: null, proposedOwnerAgentId: candidate.id, proposedHostId: "east",
    proposedExternalRef: "env-east/candidate", matchedTitle: "Blog", reason });
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, null);
  assert.equal(store.getLaneBySlug("paused")?.ownerAgentId, null);
  assert.deepEqual(sync(), []);
  assert.deepEqual(store.listDecisions(), [decision]);

  store.answerDecision(decision.id, { status: "approved", decidedBy: "reviewer", answer: "Verified" });
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, null);
  store.moveLane("blog", { to: "t3:east/env-east/candidate" }, rosterOwner());
  assert.equal(store.assertLaneOwnerThread("blog", "env-east/candidate").ownerAgentId, candidate.id);
  assert.deepEqual(sync(), []);
});

for (const [state, reason] of [
  ["archived", "previous owner thread is archived"],
  ["settled", "previous owner thread is settled"],
  ["absent", "previous owner thread is absent from complete T3 thread listing"],
] as const) {
  test(`renaming a different thread cannot take roster ownership when the current owner is active or ${state}`, (t) => {
    const store = memory(t);
    const owner = registerLaneOwnerThread(store, "owner", "Original");
    const other = registerLaneOwnerThread(store, "other", "Unrelated");
    const lane = store.createLane({ slug: "blog", name: "Blog", ownerAgentId: owner.id });
    const renamed = { ...other, title: "Blog" };
    const assertOwnerUnchanged = () => {
      assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, owner.id);
      assert.throws(() => store.assertLaneOwnerThread("blog", "env-east/other"), PlatformForbiddenError);
    };

    assert.deepEqual(store.syncLaneOwnersFromT3("east", "env-east", [owner, other]), []);
    assert.deepEqual(store.syncLaneOwnersFromT3("east", "env-east", [owner, renamed]), []);
    assertOwnerUnchanged();
    assert.deepEqual(store.syncLaneOwnersFromT3("east", "env-east", [renamed], { completeThreadList: false }), []);
    assertOwnerUnchanged();

    const threads = state === "absent" ? [renamed] : [{ ...owner, [state]: true }, renamed];
    const proposals = store.syncLaneOwnersFromT3("east", "env-east", threads);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]?.reason, reason);
    assertOwnerUnchanged();
    assert.deepEqual(store.syncLaneOwnersFromT3("east", "env-east", threads), []);
    assert.deepEqual(store.listDecisions({ status: "pending", laneId: lane.id }).map(({ id }) => id),
      [proposals[0]?.decisionId]);
  });
}

function laneOwnerHosts(store: PlatformStore) {
  const register = (hostId: string, threadId: string) => {
    const environmentId = `env-${hostId}`;
    const thread = registerLaneOwnerThread(store, threadId, "Blog", hostId);
    store.upsertT3HostState({ hostId, environmentId, label: hostId, originNamespace: null,
      mcpUrl: `https://${hostId}.example.test/mcp`, connectionState: "connecting" });
    return thread;
  };
  const sync = (hostId: string, threads: Parameters<PlatformStore["syncLaneOwnersFromT3"]>[2]) => {
    const host = store.listT3HostStates().find((state) => state.hostId === hostId)!;
    store.upsertT3HostState({ ...host, connectionState: "connected" });
    return store.syncLaneOwnersFromT3(hostId, `env-${hostId}`, threads);
  };
  return { register, sync };
}

test("lane owner sync respects duplicate titles across hosts and preserves an owner on another host", (t) => {
  const store = memory(t);
  const { register, sync } = laneOwnerHosts(store);
  const east = register("east", "one");
  const west = register("west", "two-manager");
  store.createLane({ slug: "blog", name: "Blog" });
  assert.deepEqual(sync("east", [east]), []);
  assert.deepEqual(sync("west", [west]), []);
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, null);
  const proposals = sync("east", [{ ...east, title: "Renamed" }]);
  assert.deepEqual(proposals.map(({ nextOwnerAgent }) => nextOwnerAgent), [west.id]);
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, null);
  store.moveLane("blog", { to: "t3:west/env-west/two-manager" }, rosterOwner());
  assert.deepEqual(sync("west", [{ ...west, title: "Renamed" }]), []);
  assert.deepEqual(sync("east", [east]), []);
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, west.id);
});

test("the last host to reconcile proposes a unique lane owner from the first host's listing", (t) => {
  const store = memory(t);
  const { register, sync } = laneOwnerHosts(store);
  const east = register("east", "one");
  register("west", "two");
  store.createLane({ slug: "blog", name: "Blog" });

  assert.deepEqual(sync("east", [east]), []);
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, null);
  const proposals = sync("west", []);
  assert.deepEqual(proposals.map(({ nextOwnerAgent }) => nextOwnerAgent), [east.id]);
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, null);
});

test("lane owner sync proposes a thread on another host when the cached owner thread is archived", (t) => {
  const store = memory(t);
  const { register, sync } = laneOwnerHosts(store);
  const east = register("east", "one/manager");
  const west = register("west", "two");
  store.createLane({ slug: "blog", name: "Blog", ownerAgentId: east.id });

  assert.deepEqual(sync("east", [{ ...east, archived: true }]), []);
  const proposals = sync("west", [west]);
  assert.deepEqual(proposals.map(({ previousOwnerAgent, nextOwnerAgent, reason }) => ({ previousOwnerAgent, nextOwnerAgent, reason })),
    [{ previousOwnerAgent: east.id, nextOwnerAgent: west.id, reason: "previous owner thread is archived" }]);
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, east.id);
});

test("migration 44 preserves lanes and makes checkpoints append-only in SQLite", (t) => {
  const { store, db, path } = disk(t);
  const lane = laneWithOwner(store, "first", "thread-1");
  dropLaneFeedMigration(db);
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], 43);
  const migrated = PlatformStore.open(path);
  t.after(() => migrated.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.deepEqual(migrated.getLaneBySlug(lane.slug), lane);
  assert.deepEqual(db.prepare(`SELECT strict FROM pragma_table_list
    WHERE name IN ('lane_checkpoints', 'announcements', 'announcement_reads')`).all().map(({ strict }) => strict), [1, 1, 1]);
  assert.deepEqual(migrated.listCheckpoints(), []);
  assert.deepEqual(migrated.listAnnouncements(), []);
  const checkpoint = migrated.addCheckpointAsOwner("thread-1", { kind: "status", summary: "Ready" });
  assert.throws(() => db.exec("UPDATE lane_checkpoints SET summary = 'changed'"), /lane_checkpoints is append-only/);
  assert.throws(() => db.exec("DELETE FROM lane_checkpoints"), /lane_checkpoints is append-only/);
  db.exec("PRAGMA recursive_triggers = OFF");
  assert.throws(() => db.exec("INSERT OR REPLACE INTO lane_checkpoints SELECT * FROM lane_checkpoints"),
    /lane_checkpoints is append-only/);
  assert.deepEqual(migrated.listCheckpoints(), [checkpoint]);
});

test("checkpoint feeds derive the lane from the caller and filter before applying the limit", (t) => {
  let now = "2026-11-27T04:00:00Z";
  const store = memory(t, () => now);
  const first = laneWithOwner(store, "first", "environment/thread-1");
  laneWithOwner(store, "second", "environment/thread-2");
  const early = store.addCheckpointAsOwner("environment/thread-1", { kind: "status", summary: " Started " });
  now = "2026-11-27T05:00:00Z";
  const shipped = store.addCheckpointAsOwner("thread-1", { kind: "shipped", summary: " Shipped ", ownerLine: "Release Kit improved exports.", evidence: { ready: true }, refId: " run:12 " });
  const ack = store.addCheckpointAsOwner("thread-1", { kind: "ack", summary: "Acknowledged" });
  now = "2026-11-27T06:00:00Z";
  const other = store.addCheckpointAsOwner("thread-2", { kind: "shipped", summary: "Other lane", ownerLine: "Guidebook added a search page." });
  assert.match(shipped.id, /^chk_[0-9a-f]{12}$/);
  assert.deepEqual(shipped, {
    id: shipped.id, laneId: first.id, laneSlug: first.slug, laneName: first.name, actorThread: "thread-1",
    kind: "shipped", summary: "Shipped", ownerLine: "Release Kit improved exports.", evidence: { ready: true }, refId: "run:12", createdAt: "2026-11-27T05:00:00.000Z",
  });
  const tied = [shipped, ack].sort((a, b) => b.id.localeCompare(a.id));
  assert.deepEqual(store.listCheckpoints(), [other, ...tied, early]);
  assert.deepEqual(store.listCheckpoints({ laneSlug: first.slug, kind: "shipped", since: "2026-11-27T06:00:00+01:00", limit: 1 }), [shipped]);
  assert.deepEqual(store.listCheckpoints({ since: "2026-11-27T06:00:00Z", limit: 1 }), [other]);
  assert.throws(() => store.addCheckpointAsOwner("unknown", { kind: "status", summary: "Ready" }), PlatformForbiddenError);
  const invalidFields: Partial<AddCheckpointInput>[] = [
    { summary: "  " }, { summary: "x".repeat(1001) }, { refId: "x".repeat(121) }, { evidence: Infinity },
  ];
  for (const invalid of invalidFields) {
    assert.throws(() => store.addCheckpointAsOwner("thread-1", { kind: "eta", summary: "Tomorrow", ...invalid }), PlatformValidationError);
  }
  assert.throws(() => store.listCheckpoints({ kind: "other" }), PlatformValidationError);
  assert.throws(() => store.listCheckpoints({ since: "2026-02-31T00:00:00Z" }), PlatformValidationError);
  for (const limit of [0, 1.5, 201]) assert.throws(() => store.listCheckpoints({ limit }), PlatformValidationError);
});

test("announcements scope unread entries, count receipts, and preserve the first read time", (t) => {
  const { db, path } = disk(t);
  let now = "2026-11-27T04:00:00Z";
  const store = PlatformStore.open(path, { now: () => now });
  t.after(() => store.close());
  const author = laneWithOwner(store, "author", "environment/thread-author");
  const reader = laneWithOwner(store, "reader", "environment/thread-reader");
  const paused = laneWithOwner(store, "paused", "thread-paused");
  store.updateLaneStatus(paused.id, "paused");
  const broadcast = store.createAnnouncementAsOwner("thread-author", { title: " Broadcast ", body: " FYI ", scopeLanes: ["all"] });
  assert.match(broadcast.id, /^ann_[0-9a-f]{12}$/);
  assert.deepEqual(broadcast, {
    id: broadcast.id, title: "Broadcast", body: "FYI", scopeLanes: [], priority: "info", authorLaneId: author.id,
    authorLaneSlug: author.slug, authorLaneName: author.name, authorThread: "thread-author", evidence: null, expiresAt: null,
    createdAt: "2026-11-27T04:00:00.000Z", readCount: 1, targetLaneCount: 2, readByLaneSlugs: [author.slug], readByCaller: true,
  });
  now = "2026-11-27T05:00:00Z";
  const targeted = store.createAnnouncementAsOwner("thread-author", {
    title: "Review", body: "Review the plan", scopeLanes: [reader.slug, reader.slug, paused.slug], priority: "action",
    evidence: ["plan"], expiresAt: "2026-11-27T07:00:00+01:00",
  });
  assert.deepEqual(targeted.scopeLanes, [reader.slug, paused.slug]);
  assert.deepEqual(targeted.evidence, ["plan"]);
  assert.equal(targeted.expiresAt, "2026-11-27T06:00:00.000Z");
  assert.equal(targeted.targetLaneCount, 2);
  assert.deepEqual(targeted.readByLaneSlugs, [author.slug]);
  assert.deepEqual(store.listAnnouncements({ callerThread: "thread-author", unreadOnly: true }), []);
  assert.deepEqual(store.listAnnouncements({ laneSlug: paused.slug }).map(({ id }) => id), [targeted.id]);
  assert.deepEqual(store.listAnnouncements({ callerThread: "environment/thread-reader", unreadOnly: true, limit: 1 }),
    [{ ...targeted, readByCaller: false }]);
  assert.deepEqual(store.listAnnouncements().map(({ id, readByCaller }) => [id, readByCaller]), [[targeted.id, null], [broadcast.id, null]]);

  const read = store.markAnnouncementReadAsOwner(targeted.id, "thread-reader");
  assert.deepEqual(read, { ...targeted, readCount: 2, readByLaneSlugs: [author.slug, reader.slug], readByCaller: true });
  assert.deepEqual(store.listAnnouncements({ laneSlug: reader.slug, unreadOnly: true, limit: 1 }), [{ ...broadcast, readByCaller: false }]);
  now = "2026-11-27T06:00:00Z";
  assert.deepEqual(store.markAnnouncementReadAsOwner(targeted.id, "environment/thread-reader"), read);
  assert.equal(db.prepare("SELECT read_at FROM announcement_reads WHERE announcement_id = ? AND lane_id = ?")
    .get(targeted.id, reader.id)?.["read_at"], "2026-11-27T05:00:00.000Z");
  assert.deepEqual(store.listAnnouncements().map(({ id }) => id), [broadcast.id]);
  assert.deepEqual(store.listAnnouncements({ includeExpired: true }).map(({ id }) => id), [targeted.id, broadcast.id]);
  assert.throws(() => store.markAnnouncementReadAsOwner("missing", "thread-reader"), PlatformNotFoundError);
  assert.throws(() => store.markAnnouncementReadAsOwner(broadcast.id, "unknown"), PlatformForbiddenError);
  assert.throws(() => store.listAnnouncements({ unreadOnly: true }), PlatformValidationError);
  assert.throws(() => store.listAnnouncements({ laneSlug: reader.slug, callerThread: "thread-author" }), PlatformForbiddenError);
  const fields = { title: "Fixture", body: "Update" };
  assert.throws(() => store.createAnnouncementAsOwner("unknown", fields), PlatformForbiddenError);
  const invalidFields: Partial<CreateAnnouncementInput>[] = [
    { scopeLanes: ["missing"] }, { expiresAt: "2026-02-31T00:00:00Z" }, { title: " " }, { body: "" },
  ];
  for (const invalid of invalidFields) {
    assert.throws(() => store.createAnnouncementAsOwner("thread-author", { ...fields, ...invalid }), PlatformValidationError);
  }
});

test("lane owners can create and resolve only their own decisions", (t) => {
  const store = memory(t);
  const first = laneWithOwner(store, "first", "environment/thread-1");
  const second = laneWithOwner(store, "second", "environment/thread-2");
  const { requestedBy: _requestedBy, ...createInput } = decisionInput();
  const created = store.createDecisionAsOwner("thread-1", { ...createInput, laneSlug: first.slug });
  assert.equal(created.laneId, first.id);
  assert.equal(created.requestedBy, "thread-1");
  assert.throws(() => store.createDecisionAsOwner("thread-1", { ...decisionInput(), laneSlug: second.slug }), /caller|lane/i);
  assert.throws(() => store.createDecisionAsOwner("thread-1", { ...decisionInput(), requestedBy: "thread-2" }), /requestedBy/i);
  assert.equal(store.resolveDecisionAsOwner(created.id, "thread-1", "resolved", "Done").status, "resolved");
  const other = store.createDecision({ ...decisionInput(), id: "other-lane-item", laneId: second.id });
  assert.throws(() => store.resolveDecisionAsOwner(other.id, "thread-1", "retracted"), /caller lane/i);
  const unscoped = store.createDecision({ ...decisionInput(), id: "unscoped-item" });
  assert.throws(() => store.resolveDecisionAsOwner(unscoped.id, "thread-1", "retracted"), /caller lane/i);
  assert.equal(store.resolveDecisionAsOwner(other.id, "thread-2", "retracted").status, "retracted");
});

test("decision answer serialization happens before rationale is read", (t) => {
  const store = memory(t);
  const decision = store.createDecision(decisionInput("answer-rationale-order"));
  let input!: { status: "approved"; decidedBy: string; answer: JsonValue; rationale?: string | null };
  const answer: JsonValue = { get result() { input.rationale = "set while encoding"; return "decoded"; } };
  input = { status: "approved", decidedBy: "owner", answer, rationale: "before encoding" };

  const recorded = store.answerDecision(decision.id, input);

  assert.deepEqual(recorded.answer, { result: "decoded" });
  assert.equal(recorded.rationale, "set while encoding");
});

test("lane self-resolution validates status and checks ownership and generic-write policy before state", (t) => {
  const store = memory(t);
  const first = laneWithOwner(store, "first", "environment/thread-1");
  const second = laneWithOwner(store, "second", "environment/thread-2");
  const owned = store.createDecision({ ...decisionInput("already-decided"), laneId: first.id });
  store.answerDecision(owned.id, { status: "approved", decidedBy: "owner", answer: "yes" });
  assert.throws(() => store.resolveDecisionAsOwner(owned.id, "thread-1", "resolved"), DecisionStateError);
  assert.throws(() => store.resolveDecisionAsOwner(owned.id, "thread-2", "resolved"), PlatformForbiddenError);
  for (const status of ["approved", "rejected"] as const) {
    assert.throws(() => store.resolveDecisionAsOwner(owned.id, "thread-1", status as "resolved"), PlatformValidationError);
  }
  const external = store.createDecision({ ...decisionInput("external-decision"), laneId: first.id,
    evidence: { kind: "external_action" } });
  assert.throws(() => store.resolveDecisionAsOwner(external.id, "thread-1", "resolved"), PlatformForbiddenError);
  assert.throws(() => store.resolveDecisionAsOwner("missing", "thread-1", "resolved"), PlatformNotFoundError);
});

test("the goal audit migration is idempotent and protects existing rows from mutation", (t) => {
  const { store, db, path } = disk(t);
  const lane = laneWithOwner(store, "releases", "environment/thread-1");
  const original = store.setGoal({ ...ownerGoalInput, laneId: lane.id });
  db.exec("DROP TABLE goal_audit_log");
  rewindMigrations(db, 10);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.deepEqual(upgraded.listGoals(), [original]);
  assert.deepEqual(upgraded.listGoalAuditEvents(), []);
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'goal_audit_log'").get()?.["strict"], 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_list(goal_audit_log)").all().map(({ table }) => table).sort(), ["goal", "lane"]);
  const { audit } = upgraded.completeGoalAsOwner(lane.slug, "thread-1");
  assert.throws(() => db.exec("UPDATE goal_audit_log SET caller_thread = 'other'"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM goal_audit_log"), /append-only/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO goal_audit_log SELECT * FROM goal_audit_log"), /append-only/);
  rewindMigrations(db, 10);
  const reopened = PlatformStore.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.listGoalAuditEvents(), [audit]);
});

test("lane owners can set and complete goals with either exact thread reference", (t) => {
  const store = memory(t);
  const lane = laneWithOwner(store, "releases", "environment/thread-1");
  const other = laneWithOwner(store, "docs", "thread-2");
  const unowned = store.createLane({ slug: "triage", name: "Triage" });
  for (const [slug, caller] of [[lane.slug, "thread-2"], [other.slug, "thread-1"], [unowned.slug, "thread-1"]] as const) {
    assert.throws(() => store.setGoalAsOwner(slug, caller, ownerGoalInput), PlatformForbiddenError);
    assert.throws(() => store.completeGoalAsOwner(slug, caller), PlatformForbiddenError);
  }
  assert.throws(() => store.setGoalAsOwner(lane.slug, " ", ownerGoalInput), PlatformValidationError);
  assert.throws(() => store.setGoalAsOwner(lane.slug, " thread-1", ownerGoalInput), PlatformValidationError);
  assert.throws(() => store.setGoalAsOwner("missing", "thread-1", ownerGoalInput), PlatformNotFoundError);
  assert.deepEqual(store.listGoals(), []);
  assert.deepEqual(store.listGoalAuditEvents(), []);

  const set = store.setGoalAsOwner(lane.slug, "thread-1", ownerGoalInput);
  assert.deepEqual(set.audit, { id: 1, laneId: lane.id, goalId: set.goal.id, action: "set", callerThread: "thread-1",
    detail: { ...ownerGoalInput, completedAt: null }, createdAt: set.goal.updatedAt });
  const complete = store.completeGoalAsOwner(lane.slug, "environment/thread-1", { weekStart: set.goal.weekStart, metricCurrent: 2 });
  assert.equal(complete.goal.id, set.goal.id);
  assert.equal(complete.goal.metricCurrent, 2);
  assert.ok(complete.goal.completedAt);
  assert.deepEqual(complete.audit, { id: 2, laneId: lane.id, goalId: set.goal.id, action: "complete",
    callerThread: "environment/thread-1", detail: { ...ownerGoalInput, metricCurrent: 2, completedAt: complete.goal.completedAt },
    createdAt: complete.goal.updatedAt });
  const another = store.setGoalAsOwner(other.slug, "thread-2", ownerGoalInput);
  assert.deepEqual(store.listGoalAuditEvents(lane.id), [complete.audit, set.audit]);
  assert.deepEqual(store.listGoalAuditEvents(), [another.audit, complete.audit, set.audit]);
});

test("a failed goal audit insert rolls back goal changes", (t) => {
  const { store, db } = disk(t);
  const lane = laneWithOwner(store, "releases", "thread-1");
  db.exec(`CREATE TRIGGER reject_audit BEFORE INSERT ON goal_audit_log
    BEGIN SELECT RAISE(ABORT, 'audit insert failed'); END`);
  assert.throws(() => store.setGoalAsOwner(lane.slug, "thread-1", ownerGoalInput), /audit insert failed/);
  assert.deepEqual(store.listGoals(), []);
  const goal = store.setGoal({ ...ownerGoalInput, laneId: lane.id });
  assert.throws(() => store.setGoalAsOwner(lane.slug, "thread-1", { ...ownerGoalInput, metricCurrent: 1 }), /audit insert failed/);
  assert.throws(() => store.completeGoalAsOwner(lane.slug, "thread-1", { metricCurrent: 2 }), /audit insert failed/);
  assert.deepEqual(store.listGoals(), [goal]);
  assert.deepEqual(store.listGoalAuditEvents(), []);
});

test("decisions validate input, persist evidence, filter the inbox, and record the request", (t) => {
  const store = memory(t);
  const lane = store.createLane({ slug: "product", name: "Product" });
  const input = decisionInput();
  for (const field of ["title", "recommendation", "requestedBy"] as const) {
    assert.throws(() => store.createDecision({ ...input, [field]: "  " }), PlatformValidationError);
  }
  assert.throws(() => store.createDecision({ ...input, laneId: "unknown" }), PlatformValidationError);
  assert.deepEqual(store.listDecisions(), []);

  const entry = store.createDecision({ ...input, laneId: lane.id });
  assert.match(entry.id, /^dec_[0-9a-f]{12}$/);
  assert.equal(entry.status, "pending");
  assert.equal(entry.createdAt, "2026-11-27T04:00:00.000Z");
  assert.deepEqual(entry.evidence, input.evidence);
  assert.deepEqual(entry.options, input.options);
  assert.deepEqual(store.getDecision(entry.id), entry);
  assert.deepEqual(store.listDecisionEvents(entry.id).map(({ kind, actor }) => [kind, actor]), [["created", "lane-manager"]]);

  const other = store.createDecision({ ...decisionInput("dec_other"), authority: "chief_pm", urgency: "digest" });
  assert.deepEqual(store.listDecisions({ status: "pending", authority: "owner", urgency: "blocking_today", laneId: lane.id }), [entry]);
  assert.deepEqual(store.listDecisions({ laneId: null }), [other]);
  assert.deepEqual(store.listDecisions({ status: "approved" }), []);
});

test("decision IDs and lane slugs reject dot segments, separators, and other unsafe values", (t) => {
  const store = memory(t);
  for (const id of [".", "..", "one/two", "one\\two", "one two", "a".repeat(129)]) {
    assert.throws(() => store.createDecision(decisionInput(id)), PlatformValidationError);
    assert.throws(() => store.getDecision(id), PlatformValidationError);
    assert.throws(() => store.getLaneBySlug(id), PlatformValidationError);
  }
  for (const slug of [".", "..", "one/two", "one\\two", "one_two", "Product", "-product", "product-"]) {
    assert.throws(() => store.createLane({ slug, name: "Product" }), PlatformValidationError);
  }
  for (const slug of [".", "..", "one/two", "one\\two", "-product"]) {
    assert.throws(() => store.getLaneBySlug(slug), PlatformValidationError);
  }
  for (const slug of ["one_two", "Product", "product-"]) {
    assert.equal(store.getLaneBySlug(slug), null);
  }
  const id = "Product.2026_w48-1";
  assert.equal(store.createDecision(decisionInput(id)).id, id);
  const lane = store.createLane({ slug: "product-2026-w48-1", name: "Product" });
  assert.deepEqual(store.getLaneBySlug(lane.slug), { ...lane });
  assert.deepEqual(store.listLanes(), [{ ...lane }]);
});

test("decisions are answered once and verification allows only an active approval", (t) => {
  const store = memory(t);
  const original = store.createDecision(decisionInput("dec_original"));
  const replacement = store.createDecision(decisionInput("dec_replacement"));
  const expires = store.createDecision(decisionInput("dec_expires"));
  const retracted = store.createDecision(decisionInput("dec_retracted"));
  assert.deepEqual(store.verifyDecision(original.id), {
    valid: false, status: "pending", reason: "decision dec_original is pending", decision: original,
  });
  assert.deepEqual(store.verifyDecision("missing"), {
    valid: false, status: "not_found", reason: "decision missing not found", decision: null,
  });

  const approval = { status: "approved", decidedBy: "owner", answer: { allowed: true }, rationale: "Reviewed" } as const;
  const answered = store.answerDecision(original.id, approval);
  assert.equal(answered.decidedAt, "2026-11-27T04:00:00.000Z");
  assert.equal(answered.decidedBy, approval.decidedBy);
  assert.deepEqual(answered.answer, approval.answer);
  assert.equal(answered.rationale, approval.rationale);
  assert.equal(store.verifyDecision(original.id).valid, true);
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const approve = store.issueOwnerDecisionChallenge(retracted.id, "approve", owner).confirmationToken;
  store.recordOwnerDecision(retracted.id, "approve", owner, approve, null, "https://dashboard.example.test");
  const retract = store.issueOwnerDecisionChallenge(retracted.id, "retract", owner).confirmationToken;
  assert.equal(store.recordOwnerDecision(retracted.id, "retract", owner, retract, null, "https://dashboard.example.test").status, "retracted");
  assert.deepEqual(store.verifyDecision(retracted.id), {
    valid: false, status: "retracted", reason: `decision ${retracted.id} is retracted`, decision: store.getDecision(retracted.id),
  });
  assert.throws(() => store.answerDecision(original.id, approval), DecisionStateError);
  assert.throws(() => store.expireDecision(original.id, { actor: "owner" }), DecisionStateError);

  const rejected = store.answerDecision(replacement.id, { status: "rejected", decidedBy: "owner", answer: "Wait" });
  assert.equal(store.verifyDecision(rejected.id).valid, false);
  assert.throws(() => store.supersedeDecision(original.id, { supersededById: "missing", actor: "owner" }), PlatformValidationError);
  assert.throws(() => store.supersedeDecision(original.id, { supersededById: original.id, actor: "owner" }), PlatformValidationError);
  const superseded = store.supersedeDecision(original.id, { supersededById: replacement.id, actor: "lead", rationale: "Revisited" });
  assert.deepEqual(superseded, { ...answered, status: "superseded", supersededById: replacement.id });
  assert.equal(store.verifyDecision(original.id).valid, false);
  assert.throws(() => store.supersedeDecision(original.id, { supersededById: replacement.id, actor: "owner" }), DecisionStateError);
  assert.throws(() => store.answerDecision(original.id, approval), DecisionStateError);
  const events = store.listDecisionEvents(original.id);
  assert.deepEqual(events.map((event) => event.kind), ["created", "answered", "superseded"]);
  assert.deepEqual(events.at(-1)?.detail, { supersededById: replacement.id, rationale: "Revisited" });

  const expired = store.expireDecision(expires.id, { actor: "lead", rationale: "Window closed" });
  assert.equal(expired.status, "expired");
  assert.equal(store.verifyDecision(expires.id).valid, false);
  assert.deepEqual(store.listDecisionEvents(expires.id).at(-1)?.detail, { rationale: "Window closed" });
  assert.throws(() => store.answerDecision(expires.id, approval), DecisionStateError);
  assert.throws(() => store.supersedeDecision(expires.id, { supersededById: replacement.id, actor: "owner" }), DecisionStateError);

  const pending = store.createDecision(decisionInput());
  const another = store.createDecision(decisionInput());
  assert.equal(store.supersedeDecision(rejected.id, { supersededById: pending.id, actor: "lead" }).status, "superseded");
  assert.equal(store.supersedeDecision(pending.id, { supersededById: another.id, actor: "lead" }).status, "superseded");
});

test("raw SQLite rejects mutation of decided fields and replacement or mutation of audit events", (t) => {
  const { store, db, path } = disk(t);
  const original = store.createDecision(decisionInput("original"));
  const replacement = store.createDecision(decisionInput("replacement"));
  store.createDecision(decisionInput("expired"));
  store.expireDecision("expired", { actor: "owner" });
  const prior = store.answerDecision(original.id, { status: "approved", decidedBy: "owner", answer: "yes" });

  const assignments = [
    "id = 'renamed'", "lane_id = 'other'", "authority = 'chief_pm'", "category = 'routine'", "urgency = 'digest'",
    "title = 'different'", "evidence_json = 'null'", "recommendation = 'different'", "options_json = '[]'",
    "requested_by = 'other'", "decided_by = 'other'", "answer_json = 'null'", "rationale = 'changed'",
    "created_at = 'different'", "decided_at = 'different'",
  ];
  for (const assignment of assignments) {
    assert.throws(() => db.exec(`UPDATE decision SET status = 'superseded', superseded_by_id = 'replacement',
      ${assignment} WHERE id = 'original'`), /decision is immutable/);
  }
  assert.throws(() => db.exec("UPDATE decision SET status = 'superseded' WHERE id = 'original'"), /immutable/);
  assert.throws(() => db.exec("UPDATE decision SET status = 'pending' WHERE id = 'original'"), /immutable/);
  assert.throws(() => db.exec("DELETE FROM decision WHERE id = 'original'"), /cannot be deleted/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO decision SELECT * FROM decision WHERE id = 'original'"), /already exists/);
  assert.throws(() => db.exec("UPDATE OR REPLACE decision SET id = 'original' WHERE id = 'replacement'"), /immutable/);
  assert.throws(() => db.exec("UPDATE decision_event SET actor = 'other'"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM decision_event"), /append-only/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO decision_event SELECT * FROM decision_event LIMIT 1"), /append-only/);
  assert.deepEqual(store.getDecision(original.id), prior);

  assert.equal(store.supersedeDecision(original.id, { supersededById: replacement.id, actor: "owner" }).status, "superseded");
  assert.throws(() => db.exec("UPDATE decision SET title = title WHERE id IN ('expired', 'original')"), /immutable/);
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.["journal_mode"], "wal");

  const reopened = PlatformStore.open(path);
  t.after(() => reopened.close());
  assert.equal(reopened.getDecision(original.id)?.status, "superseded");
  assert.equal(reopened.listPolicyRules().length, 12);
});

test("a failed event insert rolls back decision creation and answer", (t) => {
  const { store, db } = disk(t);
  const original = store.createDecision(decisionInput());
  db.exec(`CREATE TRIGGER reject_event BEFORE INSERT ON decision_event
    BEGIN SELECT RAISE(ABORT, 'event insert failed'); END`);
  assert.throws(() => store.createDecision(decisionInput("missing")), /event insert failed/);
  assert.equal(store.getDecision("missing"), null);
  assert.throws(() => store.answerDecision(original.id, {
    status: "approved", decidedBy: "owner", answer: "yes",
  }), /event insert failed/);
  assert.deepEqual(store.getDecision(original.id), original);
  assert.deepEqual(store.listDecisionEvents(original.id).map(({ kind }) => kind), ["created"]);
});

test("goal KR titles are validated only when added or edited", (t) => {
  const { store, db } = disk(t);
  const lane = store.createLane({ slug: "product", name: "Product" });
  const base = { laneId: lane.id, statement: "Ship", metricName: "Units", metricTarget: 1, weekStart: "2026-11-23" };
  for (const title of ["x".repeat(61), "Launch (30%)", "weight 20%", "Launch 2026-12-04", "Launch Dec 4", "[Portfolio Obj #1] Ship"]) {
    assert.throws(() => store.setGoal({ ...base, weeklyPlan: { krs: [{ title }] } }), (error: unknown) => {
      assert.ok(error instanceof PlatformValidationError);
      assert.match(error.message, /current\/target/);
      assert.match(error.message, /nextStep/);
      return true;
    });
  }
  for (const title of ["Ship v31 dashboard", "Keep CI pass rate above 95%", "2/3 hosts active", "Decision 4 shipped"]) {
    assert.doesNotThrow(() => store.setGoal({ ...base, weeklyPlan: { krs: [{ title }] } }));
  }
  const legacy = store.setGoal({ ...base, weeklyPlan: { krs: [{ title: "Legacy KR", metricCurrent: 0 }] } });
  db.prepare("UPDATE goal SET weekly_plan_json = ? WHERE id = ?")
    .run(JSON.stringify({ krs: [{ title: "[Portfolio Obj #1] legacy KR", metricCurrent: 0 }] }), legacy.id);
  assert.equal(store.setGoal({ ...base, metricCurrent: 1, weeklyPlan: { krs: [{ title: "[Portfolio Obj #1] legacy KR", metricCurrent: 1, nextStep: "Continue" }] } }).id, legacy.id);
  assert.throws(() => store.setGoal({ ...base, weeklyPlan: { krs: [{ title: "[Portfolio Obj #1] legacy KR edited" }] } }), PlatformValidationError);
  assert.throws(() => store.setGoal({ ...base, weeklyPlan: { krs: [{ title: "[Portfolio Obj #1] legacy KR" }, { title: "weight 20%" }] } }), PlatformValidationError);
  assert.equal(store.setGoal({ ...base, weeklyPlan: { keyResults: [{ title: "Ship weekly releases" }] } }).weeklyPlan !== null, true);

  const completed = store.setGoal({ ...base, weekStart: "2026-11-30", weeklyPlan: { krs: [{ title: "Legacy completion case" }] } });
  db.prepare("UPDATE goal SET weekly_plan_json = ? WHERE id = ?")
    .run(JSON.stringify({ krs: [{ title: "[Portfolio Obj #1] legacy KR" }] }), completed.id);
  store.completeGoal(lane.id, { weekStart: "2026-11-30" });
  assert.throws(() => store.setGoal({ ...base, weekStart: "2026-11-30", weeklyPlan: { krs: [{ title: "[Portfolio Obj #1] legacy KR" }] } }), PlatformValidationError);
  assert.notEqual(completed.id, legacy.id);

  assert.throws(() => store.setGoal({ ...base, weekStart: "2026-12-07", weeklyPlan: { krs: [], keyResults: ["weight 20%"] } }), PlatformValidationError);
});

test("weekly goal approvals must be approved for the right category, lane, and plan", (t) => {
  const store = memory(t);
  const lane = store.createLane({ slug: "product", name: "Product", priorityRank: 2 });
  const other = store.createLane({ slug: "ops", name: "Operations", priorityRank: 1 });
  assert.deepEqual(store.listLanes(), [other, lane]);
  assert.deepEqual(store.getLaneById(lane.id), lane);
  assert.deepEqual(store.getLaneBySlug(lane.slug), lane);
  assert.equal(store.updateLaneStatus(other.id, "paused").status, "paused");

  const approved = store.createDecision(decisionInput());
  const rejected = store.createDecision(decisionInput());
  const expires = store.createDecision(decisionInput());
  const superseded = store.createDecision(decisionInput());
  const wrongLane = store.createDecision({ ...decisionInput(), laneId: other.id });
  const wrongCategory = store.createDecision({ ...decisionInput(), laneId: lane.id, category: "release" });
  const approve = (id: string) => store.answerDecision(id, { status: "approved", decidedBy: "owner", answer: "yes" });
  approve(wrongLane.id);
  approve(wrongCategory.id);
  store.answerDecision(rejected.id, { status: "rejected", decidedBy: "owner", answer: null });
  store.expireDecision(expires.id, { actor: "lead" });
  store.supersedeDecision(superseded.id, { supersededById: approved.id, actor: "lead" });
  const goal = { laneId: lane.id, statement: "Ship the release.", metricName: "Releases", metricTarget: 1 };
  for (const id of [approved.id, rejected.id, expires.id, superseded.id, "missing"]) {
    assert.throws(() => store.setGoal({ ...goal, approvedDecisionId: id }), PlatformValidationError);
  }
  for (const id of [wrongLane.id, wrongCategory.id]) {
    assert.throws(() => store.setGoal({ ...goal, approvedDecisionId: id }), /must approve a weekly plan for this lane or the team/);
  }
  assert.deepEqual(store.listGoals(), []);

  approve(approved.id);
  const plan = { ...goal, approvedDecisionId: approved.id, weeklyPlan: ["Test", "Ship"] };
  const current = store.setGoal({ ...plan, metricCurrent: 0 });
  assert.equal(current.weekStart, "2026-11-23");
  assert.equal(current.approvedDecisionId, approved.id);
  assert.equal(current.metricCurrent, 0);
  assert.deepEqual(store.getLatestGoal(lane.id), current);
  assert.deepEqual(store.listGoals(lane.id), [current]);
  const earlier = store.setGoal({ ...goal, weekStart: "2026-11-16" });
  assert.deepEqual(store.listGoals(lane.id), [current, earlier]);
  assert.deepEqual(store.setGoal({ ...plan, metricCurrent: 1 }), { ...current, metricCurrent: 1 });
  for (const update of [{ statement: "Ship two releases." }, { weeklyPlan: ["Ship"] }]) {
    assert.throws(() => store.setGoal({ ...plan, ...update }), /a changed weekly plan requires a new approval/);
    assert.equal(store.getLatestGoal(lane.id)?.approvedDecisionId, approved.id);
  }
  const cleared = store.setGoal({ ...goal, weeklyPlan: ["Ship"] });
  assert.equal(cleared.id, current.id);
  assert.equal(cleared.approvedDecisionId, null);
  assert.equal(store.getLatestGoal(lane.id)?.approvedDecisionId, null);

  const fresh = store.createDecision({ ...decisionInput(), laneId: lane.id });
  approve(fresh.id);
  assert.equal(store.setGoal({ ...goal, weeklyPlan: ["Review", "Ship"], approvedDecisionId: fresh.id }).approvedDecisionId, fresh.id);
  store.completeGoal(lane.id);
  assert.throws(() => store.setGoal({ ...goal, weeklyPlan: ["Ship"], approvedDecisionId: fresh.id }), /a changed weekly plan requires a new approval/);
  assert.equal(store.setGoal({ ...goal, weeklyPlan: ["Ship"], approvedDecisionId: null }).approvedDecisionId, null);
  assert.throws(() => store.setGoal({ ...goal, weekStart: "2026-02-30" }), PlatformValidationError);
});

test("completes a goal and keeps its history when replaced in the same week", (t) => {
  let now = "2026-11-27T04:00:00.000Z";
  const store = memory(t, () => now);
  const lane = store.createLane({ slug: "product", name: "Product" });
  const input = { laneId: lane.id, statement: "Ship a release", metricName: "Releases", metricCurrent: 1,
    metricTarget: 2, weekStart: "2026-11-23" };
  const original = store.setGoal({ ...input, id: "goal-original" });
  assert.equal(original.completedAt, null);
  assert.throws(() => store.completeGoal(""), PlatformValidationError);
  assert.throws(() => store.completeGoal(lane.id, { weekStart: "2026-02-30" }), PlatformValidationError);
  assert.throws(() => store.completeGoal(lane.id, { metricCurrent: Infinity }), PlatformValidationError);
  assert.throws(() => store.completeGoal(lane.id, { weekStart: "2026-11-16" }), PlatformNotFoundError);

  now = "2026-11-27T05:00:00.000Z";
  const completed = store.completeGoal(lane.id, { weekStart: input.weekStart, metricCurrent: 2 });
  assert.deepEqual(completed, { ...original, completedAt: now, updatedAt: now, metricCurrent: 2 });
  assert.deepEqual(store.getLatestGoal(lane.id), completed);
  assert.throws(() => store.completeGoal(lane.id), PlatformNotFoundError);

  const replacement = store.setGoal({ ...input, id: "goal-replacement", statement: "Ship the next release" });
  assert.notEqual(replacement.id, original.id);
  assert.equal(replacement.completedAt, null);
  assert.deepEqual(store.listGoals(lane.id), [replacement, completed]);
  assert.deepEqual(store.getLatestGoal(lane.id), replacement);

  const earlier = store.setGoal({ ...input, weekStart: "2026-11-16" });
  const completedReplacement = store.completeGoal(lane.id, { metricCurrent: null });
  assert.deepEqual(completedReplacement, { ...replacement, completedAt: now, metricCurrent: null });
  assert.deepEqual(store.getLatestGoal(lane.id), earlier);
  const completedEarlier = store.completeGoal(lane.id);
  assert.deepEqual(completedEarlier, { ...earlier, completedAt: now });
  assert.deepEqual(store.getLatestGoal(lane.id), completedReplacement);
  assert.deepEqual(store.listGoals(lane.id), [completedReplacement, completed, completedEarlier]);
});

test("lists goal history by week, open goals first, then update and insertion order, with an optional lane filter", (t) => {
  let now = "2026-11-27T04:00:00.000Z";
  const store = memory(t, () => now);
  const product = store.createLane({ slug: "product", name: "Product" });
  const docs = store.createLane({ slug: "docs", name: "Docs" });
  const input = { statement: "Ship", metricName: "Releases", metricTarget: 1, weekStart: "2026-11-23" };
  store.setGoal({ ...input, laneId: product.id, id: "goal-z" });
  const first = store.completeGoal(product.id);
  const replacement = store.setGoal({ ...input, laneId: product.id, id: "goal-a" });
  now = "2026-11-27T05:00:00.000Z";
  const latest = store.setGoal({ ...input, laneId: docs.id, id: "goal-b" });
  const earlierWeek = store.setGoal({ ...input, laneId: product.id, weekStart: "2026-11-16" });

  assert.deepEqual(store.listGoals(), [latest, replacement, first, earlierWeek]);
  assert.deepEqual(store.listGoals(product.id), [replacement, first, earlierWeek]);
  assert.deepEqual(store.listGoals(docs.id), [latest]);
  assert.deepEqual(store.listGoals("unknown"), []);
});

test("seeded policy rules observe, and the friction count uses UTC days and owner interventions only", (t) => {
  let now = "2026-11-27T23:59:59Z";
  const store = memory(t, () => now);
  const rules = store.listPolicyRules();
  assert.deepEqual(rules.map(({ code }) => code), [
    "authority_routing", "budget_cap", "decision_delivery_failed", "digest_reminder", "goal_drift", "goal_duplicate_open",
    "goal_exceeded_unclosed", "goal_stale", "host_limits", "pr_green_ci",
    "registered_automation_only", "two_failure_stop",
  ]);
  assert.deepEqual(rules.find(({ code }) => code === "goal_stale")?.params, { staleHours: 24 });
  assert.ok(rules.every((rule) => rule.mode === "observe" && rule.enabled
    && (rule.sourceRef.startsWith("Operator team policy") || rule.sourceRef === "data-provenance-audit #1"
      || rule.code === "goal_drift" || rule.code === "budget_cap" || rule.code === "decision_delivery_failed")));
  const policyEvent = store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Thermal gate reached", detail: { code: 75 } });
  assert.deepEqual(store.listPolicyEvents({ ruleCode: "host_limits" }), [policyEvent]);
  assert.deepEqual(store.listPolicyEvents({ ruleCode: "two_failure_stop" }), []);

  const entry = store.recordFriction({ kind: "owner_intervention", summary: "First" });
  store.recordFriction({ kind: "owner_intervention", summary: "Second", status: "selected" });
  now = "2026-11-28T08:00:00+08:00";
  store.recordFriction({ kind: "owner_intervention", summary: "Third" });
  store.recordFriction({ kind: "correction", summary: "Clarified", ruleCode: "authority_routing" });
  assert.deepEqual(store.countOwnerInterventionsByDay(), [{ day: "2026-11-27", count: 2 }, { day: "2026-11-28", count: 1 }]);
  assert.deepEqual(store.countOwnerInterventionsByDay("2026-11-28T00:00Z"), [{ day: "2026-11-28", count: 1 }]);
  assert.equal(store.listFriction({ status: "open" }).at(-1)?.id, entry.id);
});

test("migration 39 preserves legacy friction rows and adds retro actions", (t) => {
  const { store, db, path } = disk(t);
  const lane = store.createLane({ slug: "platform", name: "Platform" });
  dropSemonAnalyticsMigration(db);
  db.exec(`
    DROP TABLE friction_entry;
    CREATE TABLE friction_entry (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('correction', 'repeated_ask', 'owner_intervention', 'gate_block', 'policy_break')),
      summary TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'selected', 'kept', 'reverted')),
      lane_id TEXT REFERENCES lane(id),
      rule_code TEXT REFERENCES policy_rule(code),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX friction_owner_by_time ON friction_entry(created_at) WHERE kind = 'owner_intervention';
    ALTER TABLE goal DROP COLUMN metric_source;
    DELETE FROM platform_schema_version WHERE version >= 39
  `);
  const createdAt = "2026-11-27T13:00:00.000Z";
  const insert = db.prepare("INSERT INTO friction_entry VALUES (?, ?, ?, ?, ?, ?, ?)");
  insert.run("owner", "owner_intervention", "Clarified scope", "selected", lane.id, "authority_routing", createdAt);
  insert.run("gate", "gate_block", "Waited on CI", "reverted", null, null, createdAt);

  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.deepEqual(upgraded.listFriction(), [
    { id: "gate", kind: "gate_block", summary: "Waited on CI", status: "reverted", laneId: null, ruleCode: null,
      createdAt, dueDate: null, retroDate: null },
    { id: "owner", kind: "owner_intervention", summary: "Clarified scope", status: "selected", laneId: lane.id,
      ruleCode: "authority_routing", createdAt, dueDate: null, retroDate: null },
  ]);
  assert.deepEqual(upgraded.countOwnerInterventionsByDay(), [{ day: "2026-11-27", count: 1 }]);
  assert.equal(upgraded.recordFriction({ kind: "retro_action", summary: "Simplify CI" }).kind, "retro_action");
  assert.deepEqual(db.prepare(`SELECT name FROM pragma_index_list('friction_entry')
    WHERE name LIKE 'friction_%' ORDER BY name`).all().map(({ name }) => name), ["friction_by_kind_status", "friction_owner_by_time"]);
});

test("migration 40 adds metric sources and seeds goal provenance rules", (t) => {
  const { store, db, path } = disk(t);
  const lane = store.createLane({ slug: "provenance", name: "Provenance" });
  const original = store.setGoal({ ...ownerGoalInput, laneId: lane.id });
  dropSemonAnalyticsMigration(db);
  db.exec(`ALTER TABLE goal DROP COLUMN metric_source;
    DELETE FROM policy_rule WHERE code IN ('goal_exceeded_unclosed', 'goal_duplicate_open');
    DELETE FROM platform_schema_version WHERE version >= 40`);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.equal(upgraded.getLatestGoal(lane.id)?.id, original.id);
  assert.equal(upgraded.getLatestGoal(lane.id)?.metricSource, null);
  assert.deepEqual(upgraded.listPolicyRules().filter(({ code }) => code.startsWith("goal_"))
    .map(({ code, params, sourceRef }) => [code, params, sourceRef]), [
    ["goal_drift", { minConfidence: "medium" }, "goal-drift-auditor-pilot"],
    ["goal_duplicate_open", {}, "data-provenance-audit #1"],
    ["goal_exceeded_unclosed", { graceHours: 24 }, "data-provenance-audit #1"],
    ["goal_stale", { staleHours: 24 }, "Operator team policy §3"],
  ]);
});

test("friction updates are partial and require valid dates and fields", (t) => {
  const store = memory(t);
  store.recordFriction({ kind: "owner_intervention", summary: "Clarified scope" });
  const dueDate = "2028-02-29";
  const retroDate = "2026-11-27";
  const entry = store.recordFriction({ kind: "retro_action", summary: "Simplify CI", dueDate, retroDate });
  assert.equal(entry.dueDate, dueDate);
  assert.equal(entry.retroDate, retroDate);
  assert.deepEqual(store.listFriction({ status: "open", kind: "retro_action" }), [entry]);
  assert.deepEqual(store.listFriction({ status: "kept", kind: "retro_action" }), []);
  for (const status of ["kept", "reverted", "open"] as const) {
    assert.deepEqual(store.updateFriction(entry.id, { status }), { ...entry, status });
  }
  const changes = { kind: "correction", dueDate: null, retroDate: "2026-12-04", summary: "Revised summary" } as const;
  assert.deepEqual(store.updateFriction(entry.id, changes), { ...entry, ...changes });
  assert.equal(store.updateFriction(entry.id, { retroDate: null }).retroDate, null);
  assert.deepEqual(store.listFriction({ kind: "retro_action" }), []);
  for (const date of ["2026-02-30", "2026-2-03", "2026-11-27\n", "2026-11-27T00:00:00Z"]) {
    assert.throws(() => store.recordFriction({ kind: "retro_action", summary: "Bad date", dueDate: date }), PlatformValidationError);
    assert.throws(() => store.updateFriction(entry.id, { retroDate: date }), PlatformValidationError);
  }
  assert.throws(() => store.updateFriction(entry.id, {}), PlatformValidationError);
  assert.throws(() => store.updateFriction(entry.id, { summary: " " }), PlatformValidationError);
  assert.throws(() => store.updateFriction(" ", { status: "kept" }), PlatformValidationError);
  assert.throws(() => store.updateFriction("missing", { status: "kept" }), PlatformNotFoundError);
});

test("migration 35 preserves previous spend records and keeps a newer estimate on replay", (t) => {
  const { store, db, path } = disk(t);
  const until = "2026-12-03T09:00:00.000Z";
  const rollup: SpendRollup = {
    scopeKind: "team", scopeId: null, period: "daily", source: "semon", ...spendWindow("daily", until),
    observedAt: until, sessionCount: 2, unpricedCount: 1, incompleteCount: 1,
    usdEst: 4, sourceReportedUsd: null, billedUsd: null, preferredUsd: 4, coverage: "partial", snapshotId: null, asOf: null,
  };
  store.upsertSpendRollup(rollup);
  dropDashboardSpendMigration(db);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.deepEqual(upgraded.getSpendRollup(rollup, rollup.since), rollup);

  const estimate = (at: string) => ({
    windows: dashboardSpendWindows(at).map((window) => ({
      ...window, usdEst: 12, methodTokens: { exact: 1000, proxy: 1000, range: 1000 },
    })),
  });
  const dashboardEstimate = estimate(until);
  upgraded.upsertSpendRollup({ ...rollup, dashboardEstimate });
  upgraded.upsertSpendRollup(rollup);
  const prior = "2026-12-03T07:00:00.000Z";
  upgraded.upsertSpendRollup({ ...rollup, until: prior, dashboardEstimate: estimate(prior) });
  assert.deepEqual(upgraded.getSpendRollup(rollup, rollup.since)?.dashboardEstimate, dashboardEstimate);
  assert.throws(() => upgraded.upsertSpendRollup({ ...rollup, dashboardEstimate: estimate(prior) }), /dashboardEstimate window/);
  assert.throws(() => upgraded.upsertSpendRollup({ ...rollup, dashboardEstimate: { ...dashboardEstimate, windows: [] } }),
    /invalid dashboardEstimate/);
});

test("owner question card counts use user_input waits by UTC day and validate sinceIso", (t) => {
  const store = memory(t, () => "2026-11-28T13:00:00Z");
  store.upsertT3HostState({ hostId: "east", label: "East", mcpUrl: "https://t3.example/mcp",
    originNamespace: null, connectionState: "connected" });
  const wait = (requestId: string, kind: "user_input" | "approval", occurredAt: string) => store.recordT3Wait({
    hostId: "east", threadId: "thread", requestId, kind,
    questions: kind === "user_input" ? [{ question: "Continue?" }] : null, occurredAt,
  });
  wait("question-yesterday", "user_input", "2026-11-27T23:30:00Z");
  wait("question-today", "user_input", "2026-11-28T00:30:00Z");
  wait("approval-today", "approval", "2026-11-28T02:00:00Z");

  assert.deepEqual(store.countOwnerQuestionCardsByDay(), [
    { day: "2026-11-27", count: 1 }, { day: "2026-11-28", count: 1 },
  ]);
  assert.deepEqual(store.countOwnerQuestionCardsByDay("2026-11-28T00:00:00Z"), [{ day: "2026-11-28", count: 1 }]);
  assert.throws(() => store.countOwnerQuestionCardsByDay("invalid"),
    (error: unknown) => error instanceof PlatformValidationError && error.message === "invalid sinceIso");
});

function reconcileFactoryPr(store: PlatformStore, hostId: string, threadId: string, number: number, observedAt: string,
  fields: Partial<Pick<T3PrInput, "prHost" | "repository" | "state">> = {}) {
  const host: T3HostUpdate = { hostId, label: hostId, mcpUrl: "https://t3.example/mcp", originNamespace: null, connectionState: "connected" };
  const pr: T3PrInput = {
    hostId, threadId, prHost: "github.com", repository: "example/project", number, url: "", source: "watch",
    state: "merged", watching: false, title: null, headBranch: null, baseBranch: null, isDraft: false, ...fields,
  };
  store.reconcileT3Host(host, [{ threadId, agent: { id: `${hostId}-${threadId}`, role: "worker",
    connectorKind: "t3", hostId, externalRef: threadId, label: "Worker", status: "active" }, runs: [], prs: [pr] }], { observedAt });
}

test("goal metric sources validate, round-trip, and read existing local snapshots", (t) => {
  const store = memory(t, () => "2026-12-01T12:00:00.000Z");
  const lane = store.createLane({ slug: "metrics", name: "Metrics" });
  const base = { laneId: lane.id, statement: "Ship", metricName: "PRs", metricTarget: 1, weekStart: "2026-11-30" };
  for (const metricSource of ["github:merged_prs:onsager-ai/ostrom", "adoption:npm_7d:pkg", "adoption:npm_7d:@scope/pkg", "ostrom:uptime_24h"]) {
    assert.equal(store.setGoal({ ...base, metricSource }).metricSource, metricSource);
  }
  for (const metricSource of ["github:merged_prs:bad", "adoption:npm_7d:@/pkg", "adoption:npm_7d:Bad", "other:value",
    "", "  ", " padded", "line\nbreak", "mid\u0000label"]) {
    assert.throws(() => store.setGoal({ ...base, metricSource }), PlatformValidationError);
  }
  const goal = store.setGoal({ ...base, metricSource: "github:merged_prs:onsager-ai/ostrom" });
  store.upsertGitHubMergedPrs([{ repository: "onsager-ai/ostrom", number: 1, mergedAt: "2026-12-01T10:00:00.000Z" }]);
  assert.deepEqual(store.evaluateGoalMetricSource(goal), {
    metricInputStatus: "observed", measuredMetric: { source: goal.metricSource, value: 1, observedAt: "2026-12-01T10:00:00.000Z" },
  });
  store.recordAdoptionSnapshot(adoptionSnapshot("2026-12-01", { npmPackage: "pkg", npmDownloads7d: 123 }), []);
  const adoptionGoal = store.setGoal({ ...base, weekStart: "2026-12-07", metricSource: "adoption:npm_7d:pkg" });
  assert.deepEqual(store.evaluateGoalMetricSource(adoptionGoal), {
    metricInputStatus: "observed", measuredMetric: { source: "adoption:npm_7d:pkg", value: 123, observedAt: "2026-12-01T04:10:00.000Z" },
  });
  const uptimeGoal = store.setGoal({ ...base, metricSource: "ostrom:uptime_24h" });
  assert.deepEqual(store.evaluateGoalMetricSource(uptimeGoal, { availabilityUptime24h: 99.9, availabilityObservedAt: "2026-12-01T11:00:00Z" }), {
    metricInputStatus: "observed", measuredMetric: { source: "ostrom:uptime_24h", value: 99.9, observedAt: "2026-12-01T11:00:00Z" },
  });
});

test("metric source updates preserve omitted bindings and require approval for changes", (t) => {
  const store = memory(t, () => "2026-12-01T12:00:00.000Z");
  const lane = store.createLane({ slug: "metric-binding", name: "Metric binding" });
  const base = { laneId: lane.id, statement: "Ship releases", metricName: "Releases", metricTarget: 2 };
  const original = store.setGoal({ ...base, metricSource: "github:merged_prs:onsager-ai/ostrom" });
  assert.equal(store.setGoal({ ...base, metricCurrent: 1 }).metricSource, original.metricSource);
  assert.equal(store.setGoal({ ...base, metricSource: null }).metricSource, null);

  const decision = store.createDecision(decisionInput());
  store.answerDecision(decision.id, { status: "approved", decidedBy: "owner", answer: "yes" });
  const approved = store.setGoal({ ...base, metricSource: "github:merged_prs:onsager-ai/ostrom", approvedDecisionId: decision.id });
  assert.throws(() => store.setGoal({ ...base, metricSource: null, approvedDecisionId: decision.id }), /a changed weekly plan requires a new approval/);
  assert.equal(store.setGoal({ ...base, metricCurrent: 1, approvedDecisionId: decision.id }).metricSource, approved.metricSource);
});

test("lane PR reads resolve host/thread pairs once before stable pagination", (t) => {
  const { store, db } = disk(t);
  const at = "2026-12-01T12:00:00.000Z";
  const lane = store.createLane({ slug: "example", name: "Example",
    ownerHost: "east", ownerEnvId: "env", ownerThreadId: "owner" });
  const other = store.createLane({ slug: "other", name: "Other" });
  reconcileFactoryPr(store, "east", "owner", 1, at, { state: "open" });
  reconcileFactoryPr(store, "east", "historical", 2, at, { state: "closed" });
  reconcileFactoryPr(store, "west", "historical", 3, at);
  reconcileFactoryPr(store, "west", "bare", 4, at);
  reconcileFactoryPr(store, "east", "other", 5, at);
  db.prepare("UPDATE agent SET lane_id = ?, external_ref = 'env/historical' WHERE id = 'east-historical'").run(lane.id);
  db.prepare("UPDATE agent SET lane_id = ? WHERE id = 'west-bare'").run(lane.id);
  db.prepare("UPDATE agent SET lane_id = ? WHERE id IN ('east-other','west-historical')").run(other.id);
  for (let number = 1; number <= 5; number++) {
    store.recordGitHubPrCheck("example/project", number, { headSha: null, isDraft: false,
      rollupState: "pending", totalChecks: 0, failedChecks: 0 });
  }
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
  const rows = store.listT3ThreadPrs(undefined, undefined, { lane, limit: 2 });
  const sql = prepare.mock.calls[0]!.arguments[0];
  prepare.mock.restore();
  const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...Array(sql.split("?").length - 1).fill(null))
    .map(row => row.detail).join("\n");
  assert.doesNotMatch(plan, /CORRELATED/i);
  assert.match(plan, /SEARCH pr .*host_id=\? AND thread_id=\?/i);
  assert.deepEqual(rows.map(r => r.number), [2, 1]);
  assert.deepEqual(store.listT3ThreadPrs(undefined, undefined, { lane, limit: 2, offset: 2 }).map(r => r.number), [4]);
  assert.deepEqual(store.listT3ThreadPrs("east", undefined, { lane, state: "closed" }).map(r => r.number), [2]);
  assert.deepEqual(store.listT3ThreadPrs(undefined, "historical", { lane: other }).map(r => r.number), [3]);
  assert.deepEqual(store.listT3ThreadPrs(undefined, undefined, { lane, openOrSince: at }).map(r => r.number), [1]);
  assert.deepEqual(store.listGitHubPrChecks({ lane }).map(r => r.number), [1, 2, 4]);
  assert.deepEqual(store.listGitHubPrChecks({ lane: other }).map(r => r.number), [3, 5]);
  assert.equal(store.listT3ThreadPrs().length, 5);
});

test("linked PR reads resolve stale state beyond the health checks limit", (t) => {
  const { store, db } = disk(t);
  const repository = "example/project";
  const old = "2026-11-01T00:00:00.000Z";
  const recent = "2026-12-02T00:00:00.000Z";
  const closed = { headSha: null, isDraft: false, rollupState: "closed" as const, totalChecks: 0, failedChecks: 0 };
  const success = { headSha: "a", isDraft: false, rollupState: "success" as const, totalChecks: 1, failedChecks: 0 };
  for (const number of [1, 2, 4, 507]) store.recordGitHubPrCheck(repository, number, closed);
  for (const number of [7, 508]) store.recordGitHubPrCheck(repository, number, { ...success, mergedChecked: true });
  for (const number of [6, 8]) store.recordGitHubPrCheck(repository, number, { ...success, rollupState: "pending" });
  db.prepare("UPDATE github_pr_check SET updated_at = ?").run(old);
  db.prepare("UPDATE github_pr_check SET updated_at = ? WHERE number = 4").run(recent);
  const recentMerge = "2026-12-01T12:00:00.000Z";
  db.prepare("UPDATE github_pr_check SET updated_at = ?, merged_checked_at = ? WHERE number = 7").run(recentMerge, recentMerge);
  db.prepare("UPDATE github_pr_check SET merged_checked_at = ? WHERE number = 508").run(old);

  reconcileFactoryPr(store, "east", "historical-merged", 1, old, { repository, state: "merged" });
  reconcileFactoryPr(store, "east", "historical-closed", 2, old, { repository, state: "closed" });
  reconcileFactoryPr(store, "east", "stale-open-closed", 507, old, {
    prHost: "GitHub.com", repository: "Example/Project", state: "open",
  });
  reconcileFactoryPr(store, "east", "stale-open-merged", 508, old, { repository, state: "open" });
  reconcileFactoryPr(store, "east", "unknown-merged", 7, old, { repository, state: null });
  reconcileFactoryPr(store, "east", "still-open", 8, old, { repository, state: "open" });

  const since = "2026-12-01T00:00:00.000Z";
  assert.deepEqual(store.listHealthGitHubPrChecks(since, 1).map(({ number }) => number), [4, 6, 8]);
  assert.deepEqual(store.listHealthGitHubPrChecks(since, 2).map(({ number }) => number), [4, 6, 7, 8]);
  assert.deepEqual(store.listT3ThreadPrs(undefined, undefined, { state: "open" }).map(({ number }) => number), [8]);
  assert.deepEqual(store.listT3ThreadPrs(undefined, undefined, { openOrSince: since }).map(({ number, state }) => [number, state]),
    [[8, "open"], [7, "merged"]]);
  const links = new Map(store.listT3ThreadPrs().map(({ number, state }) => [number, state]));
  assert.equal(links.get(1), "merged");
  assert.equal(links.get(507), "closed");
  assert.equal(links.get(508), "merged");
});

test("migration 18 clears T3 observation times and never counts a legacy PR wake as a merge", (t) => {
  const { store, db, path } = disk(t);
  const wake = "2026-11-21T08:00:00.000Z";
  const sync = "2026-11-28T08:00:00.000Z";
  reconcileFactoryPr(store, "east", "one", 7, wake);
  store.recordT3PrWake({ hostId: "east", threadId: "one", prHost: "github.com", repository: "example/project", number: 7,
    outcome: "merged", summary: "Merged", occurredAt: wake, watchEnded: true });
  db.prepare("UPDATE t3_thread_pr SET merged_at = ?").run(wake);
  rewindMigrations(db, 18);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.equal(db.prepare("SELECT version FROM platform_schema_version WHERE version = 18").get()?.["version"], 18);
  for (const table of ["github_merged_pr", "owner_interaction_rollup", "owner_interaction_source"]) {
    assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = ?").get(table)?.["strict"], 1);
  }
  assert.equal(upgraded.listT3ThreadPrs()[0]?.mergedAt, null);
  assert.equal(upgraded.listT3ThreadPrs()[0]?.lastWakeAt, wake);
  assert.equal(upgraded.readFactoryMetrics(sync).dailySeries14d.find(({ day }) => day === wake.slice(0, 10))?.mergedPrs, 0);
  upgraded.setThreadPrMergedAt("github.com", "example/project", 7, "2019-11-21T08:00:00Z");
  reconcileFactoryPr(upgraded, "east", "one", 7, sync);
  assert.equal(upgraded.listT3ThreadPrs()[0]?.mergedAt, "2019-11-21T08:00:00.000Z");
  const metrics = upgraded.readFactoryMetrics(sync);
  assert.equal(metrics.ownerInteractionsPerUnit.mergedPrs7d, 0);
  assert(metrics.dailySeries14d.every(({ mergedPrs }) => mergedPrs === 0));
});

test("migration 19 preserves decision references, audit history and daily interaction rollups", (t) => {
  const { store, db, path } = disk(t);
  const lane = store.createLane({ slug: "awb", name: "Agent Workbench" });
  const request = store.createDecision({ ...decisionInput("plan"), laneId: lane.id });
  const decision = store.answerDecision(request.id, { status: "approved", decidedBy: "owner", answer: "yes" });
  const goal = store.setGoal({ ...ownerGoalInput, laneId: lane.id, approvedDecisionId: decision.id });
  const audit = store.listDecisionEvents(decision.id);
  const days = [{ day: "2026-09-15", typedMessages: 1, cardAnswers: 0, secretPrompts: 0, secretSaved: 0 }];
  store.upsertOwnerInteractionRollup({ hostId: "east", days });
  rewindMigrations(db, 19);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.equal(db.prepare("SELECT version FROM platform_schema_version WHERE version = 19").get()?.["version"], 19);
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'owner_interaction_hourly'").get()?.["strict"], 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(upgraded.getDecision(decision.id), decision);
  assert.deepEqual(upgraded.listDecisionEvents(decision.id), audit);
  assert.deepEqual(upgraded.getLatestGoal(lane.id), goal);
  assert.equal(upgraded.readOwnerInteractionSummary().days[0]?.day, days[0]?.day);
  assert.throws(() => db.exec("UPDATE decision SET title = 'changed' WHERE id = 'plan'"), /decision is immutable/);
  const reply = upgraded.createDecision(decisionInput("reply"));
  const resolved = upgraded.resolveDecision(reply.id, { action: "reply", note: "Different next step" });
  assert.equal(resolved.status, "resolved");
  assert.throws(() => db.exec("UPDATE decision SET title = 'changed' WHERE id = 'reply'"), /decision is immutable/);
});

test("migration 20 adds one replaceable Semon pricing pilot report and preserves existing spend", (t) => {
  const { store, db, path } = disk(t);
  const snapshot = store.upsertSpendSnapshot({ sessionUid: "session-1", source: "semon", billedUsd: 8 });
  rewindMigrations(db, 20);
  const upgraded = PlatformStore.open(path);
  t.after(() => upgraded.close());
  assert.equal(db.prepare("SELECT version FROM platform_schema_version WHERE version = 20").get()?.["version"], 20);
  assert.equal(upgraded.getSemonPricingPilotReport(), null);
  assert.deepEqual(upgraded.getSpendSnapshot(snapshot.sessionUid), snapshot);
  assert.deepEqual(upgraded.recordSemonPricingPilotReport(semonPricingPilot), semonPricingPilot);
  upgraded.recordSemonPricingPilotReport(semonPricingPilot);

  const reopened = PlatformStore.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.getSemonPricingPilotReport(), semonPricingPilot);
  reopened.recordSemonPricingPilotReport(emptySemonPricingPilot);
  assert.deepEqual(upgraded.getSemonPricingPilotReport(), emptySemonPricingPilot);
  assert.equal(db.prepare("SELECT count(*) AS count FROM semon_pricing_pilot").get()?.["count"], 1);
});

test("migration 21 persists pilot evidence and promotes a provisional attempt across re-ingests", (t) => {
  const { db, path } = disk(t);
  rewindMigrations(db, 21);
  let now = "2026-11-27T02:00:00.000Z";
  const store = PlatformStore.open(path, { now: () => now });
  t.after(() => store.close());
  assert.equal(db.prepare("SELECT version FROM platform_schema_version WHERE version = 21").get()?.["version"], 21);
  for (const table of ["pilot_attempt", "pilot_attempt_unjoined"]) {
    assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = ?").get(table)?.["strict"], 1);
  }
  assert.deepEqual(db.prepare("SELECT name FROM pragma_index_list('pilot_attempt') WHERE origin = 'c' ORDER BY name")
    .all().map((row) => row["name"]), ["pilot_attempt_by_cohort", "pilot_attempt_by_dispatch", "pilot_attempt_by_head"]);

  const attempt = pilotAttemptFixture(1, "2026-11-27T00:00:00.000Z");
  const missing = { source: attempt.dispatch, kind: "dispatch", reason: "missing_handback", fields: attempt.fields } as const;
  const malformed = { source: { ...attempt.dispatch, messageId: "malformed" }, kind: "multiple", reason: "malformed" } as const;
  const wrongOrigin = { source: { ...attempt.dispatch, messageId: "wrong-origin" }, kind: "review",
    reason: "wrong_origin", fields: { verdict: "pass", headSha: pilotSha } } as const;
  const unjoined = pilotReport({ unjoined: [missing, malformed, wrongOrigin] });
  assert.deepEqual(store.recordPilotAttempts(unjoined), { hostId: pilotHost, upsertedAttempts: 0, upsertedUnjoined: 3 });
  assert.deepEqual(store.listPilotAttempts().unjoined.map(({ reason }) => reason).sort(),
    ["malformed", "missing_handback", "wrong_origin"]);
  assert.deepEqual(store.recordPilotAttempts(pilotReport({ unjoined: [missing] })),
    { hostId: pilotHost, upsertedAttempts: 0, upsertedUnjoined: 0 });
  const corrected = { ...missing, reason: "malformed" } as const;
  assert.deepEqual(store.recordPilotAttempts(pilotReport({ unjoined: [corrected] })),
    { hostId: pilotHost, upsertedAttempts: 0, upsertedUnjoined: 1 });
  assert.equal(store.listPilotAttempts().unjoined.find(({ source }) => source.messageId === missing.source.messageId)?.reason, "malformed");
  const provisional = { ...attempt, fields: { ...attempt.fields, outcome: "early_stop", failureReason: "early_stop" },
    handback: { ...attempt.handback, messageId: "early-stop" } } as const;
  assert.deepEqual(store.recordPilotAttempts(pilotReport({ provisional: [provisional] })),
    { hostId: pilotHost, upsertedAttempts: 1, upsertedUnjoined: 0 });
  const firstRecordedAt = now;
  now = "2026-11-27T03:00:00.000Z";
  const confirmed = { ...attempt, handback: { ...attempt.handback, at: now }, earlyStop: provisional.handback };
  assert.deepEqual(store.recordPilotAttempts({ pilotAttempts: pilotReport({ confirmed: [confirmed] }) }),
    { hostId: pilotHost, upsertedAttempts: 1, upsertedUnjoined: 0 });
  assert.deepEqual(store.recordPilotAttempts(pilotReport({ confirmed: [confirmed], provisional: [provisional], unjoined: unjoined.unjoined })),
    { hostId: pilotHost, upsertedAttempts: 0, upsertedUnjoined: 0 });
  const modified = { ...confirmed, fields: { ...confirmed.fields, jobKind: "ci-log" } };
  assert.deepEqual(store.recordPilotAttempts(pilotReport({ confirmed: [modified] })),
    { hostId: pilotHost, upsertedAttempts: 1, upsertedUnjoined: 0 });
  assert.deepEqual(store.recordPilotAttempts(pilotReport({ confirmed: [modified] })),
    { hostId: pilotHost, upsertedAttempts: 0, upsertedUnjoined: 0 });
  assert.equal(db.prepare("SELECT count(*) AS count FROM pilot_attempt").get()?.["count"], 1);
  const reopened = PlatformStore.open(path, { now: () => now });
  t.after(() => reopened.close());
  const report = reopened.listPilotAttempts();
  assert.deepEqual(report.totals, { confirmed: 1, provisional: 0, unjoined: 2, ciVerifiedMerges: 0 });
  assert.deepEqual(report.attempts, [{ ...modified, hostId: pilotHost, bucket: "confirmed", recordedAt: firstRecordedAt,
    updatedAt: now, ciVerifiedMerge: null }]);
  assert.deepEqual({ ...db.prepare(`SELECT provider, source_thread_id, child_thread_id, dispatch_message_id,
    handback_message_id, early_stop_message_id FROM pilot_attempt`).get() }, {
    provider: "codex", source_thread_id: "manager-1", child_thread_id: "child-1", dispatch_message_id: "dispatch-1",
    handback_message_id: "handback-1", early_stop_message_id: "early-stop",
  });
});

test("the hub suppresses unjoined handbacks when the same Manager message supplied joined evidence", (t) => {
  const at = "2026-11-27T01:00:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => at });
  t.after(() => store.close());
  const joined = pilotAttemptFixture(1, at);
  const missing = { source: joined.handback, kind: "handback", reason: "missing_dispatch",
    fields: pilotAttemptFixture(2, at).fields } as const;
  const separate = { ...missing, source: { ...joined.handback, messageId: "separate-handback" },
    fields: pilotAttemptFixture(3, at).fields };

  assert.deepEqual(store.recordPilotAttempts(pilotReport({ unjoined: [missing] })),
    { hostId: pilotHost, upsertedAttempts: 0, upsertedUnjoined: 1 });
  assert.deepEqual(store.recordPilotAttempts(pilotReport({ confirmed: [joined], unjoined: [missing, separate] })),
    { hostId: pilotHost, upsertedAttempts: 1, upsertedUnjoined: 1 });
  assert.deepEqual(store.recordPilotAttempts(pilotReport({ unjoined: [missing] })),
    { hostId: pilotHost, upsertedAttempts: 0, upsertedUnjoined: 0 });

  const report = store.listPilotAttempts();
  assert.deepEqual(report.attempts.map(({ fields, handback }) => [fields, handback]), [[joined.fields, joined.handback]]);
  assert.deepEqual(report.unjoined.map(({ source, kind, reason, fields }) => ({ source, kind, reason, fields })), [separate]);
});

const ownerEmail = "fixture-owner@example.com";
const m4Policy = createServerWritePolicyConfig({ chiefPmSessionId: "chief-fixture", ownerEmails: [ownerEmail] });
const m4Owner = verifyOwnerActor(ownerEmail, m4Policy.ownerEmails);

function assertM4Denial(store: PlatformStore, action: OperatorAction, code: PolicyErrorCode, operation: () => unknown) {
  const previousId = store.listOperatorAudit({ limit: 1 })[0]?.id ?? 0;
  assert.throws(operation, { name: "M4WritePolicyError", code });
  const row = store.listOperatorAudit({ limit: 1 })[0]!;
  assert.equal(row.id, previousId + 1);
  assert.equal(row.outcome, "denied");
  assert.equal(row.action, action);
  assert.equal(row.reason, code);
  assert.deepEqual(row.detail, { policyDenial: code });
  return row;
}

test("migrations 22–32 upgrade schema 21 and enforce pairing and audit constraints", (t) => {
  const { db, path } = disk(t);
  rewindMigrations(db, 22);
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], 21);
  const store = PlatformStore.open(path);
  t.after(() => store.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  for (const table of ["orchestrator_host_pairing", "operator_audit_log"]) {
    assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = ?").get(table)?.["strict"], 1);
  }
  const host = store.createPendingHostPairing({
    connectorKind: "paseo", hostLabel: "Fixture host", endpointUrl: "https://host.example/api", createdBy: m4Owner,
  });
  for (const assignment of [
    "access_ceiling = 'full-access', full_access_approved_by = 'fixture-owner@example.com'",
    "access_ceiling = 'full-access', full_access_opt_in = 1",
    "full_access_opt_in = 2", "status = 'invalid'", "connector_kind = 'invalid'", "access_ceiling = 'invalid'",
  ]) {
    assert.throws(() => db.prepare(`UPDATE orchestrator_host_pairing SET ${assignment} WHERE id = ?`).run(host.id),
      /CHECK constraint failed/);
  }
  const enableFullAccess = db.prepare(`UPDATE orchestrator_host_pairing SET access_ceiling = 'full-access',
    full_access_opt_in = 1, full_access_approved_by = ? WHERE id = ?`);
  for (const actor of ["", "  ", " Agent ", "SYSTEM", " anonymous ", "bot", "claude"]) {
    assert.throws(() => enableFullAccess.run(actor, host.id), /CHECK constraint failed/);
  }
  const insertAudit = db.prepare(`INSERT INTO operator_audit_log (occurred_at, actor, connector_kind, action, outcome, detail_json)
    VALUES ('2026-12-01T00:00:00Z', 'fixture-owner', 'paseo', ?, ?, ?)`);
  for (const [action, outcome, detail] of [
    ["invalid", "succeeded", "{}"], ["pair_start", "invalid", "{}"], ["pair_start", "succeeded", "invalid"],
  ] as const) {
    assert.throws(() => insertAudit.run(action, outcome, detail), /CHECK constraint failed/);
  }
  const audit = store.listOperatorAudit();
  for (const sql of ["UPDATE operator_audit_log SET detail_json = '{}'", "DELETE FROM operator_audit_log",
    "INSERT OR REPLACE INTO operator_audit_log SELECT * FROM operator_audit_log"]) {
    assert.throws(() => db.exec(sql), /operator_audit_log is append-only/);
  }
  assert.deepEqual(store.listOperatorAudit(), audit);
});

test("migration 23 keeps existing delivery modes and restores append-only audit constraints", (t) => {
  const { db, path } = disk(t);
  const table = rewindConnectorMigration(db);
  const v22 = auditTableBeforeDecisions(table).replace(" CHECK (delivery_mode IS NULL OR delivery_mode IN ('auto', 'queue', 'steer', 'restart'))", "");
  assert.notEqual(v22, table);
  db.exec("DROP TABLE operator_audit_log; DELETE FROM platform_schema_version WHERE version >= 23");
  db.exec(v22);
  const insert = (mode: string | null) => db.prepare(`INSERT INTO operator_audit_log
    (occurred_at, actor, connector_kind, action, delivery_mode, outcome, detail_json)
    VALUES ('2026-12-01T00:00:00Z', 'fixture-owner', 't3', 'send', ?, 'succeeded', '{}')`).run(mode);
  const modes = [null, "auto", "queue", "steer", "restart"];
  for (const mode of modes) insert(mode);
  insert("legacy-invalid");
  const store = PlatformStore.open(path);
  t.after(() => store.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.deepEqual(store.listOperatorAudit().map((row) => [row.id, row.deliveryMode]),
    [...modes, null].map((mode, index) => [index + 1, mode]).reverse());
  assert.throws(() => insert("invalid-mode"), /CHECK constraint failed/);
  for (const sql of ["UPDATE operator_audit_log SET delivery_mode = 'queue'", "DELETE FROM operator_audit_log",
    "INSERT OR REPLACE INTO operator_audit_log SELECT * FROM operator_audit_log"]) {
    assert.throws(() => db.exec(sql), /operator_audit_log is append-only/);
  }
  assert.equal(insert("auto").lastInsertRowid, modes.length + 2);
});

test("migration 24 preserves existing audit rows and appends intents", (t) => {
  const { db, path } = disk(t);
  const table = rewindConnectorMigration(db);
  const v23 = auditTableBeforeDecisions(table).replace("'intent', ", "");
  assert.notEqual(v23, table);
  db.exec("DROP TABLE operator_audit_log; DELETE FROM platform_schema_version WHERE version >= 24");
  db.exec(v23);
  const insert = db.prepare(`INSERT INTO operator_audit_log
    (occurred_at, actor, connector_kind, action, delivery_mode, outcome, detail_json)
    VALUES ('2026-12-01T00:00:00Z', 'fixture-owner@example.test', 't3', 'send', 'queue', ?, '{}')`);
  for (const outcome of ["succeeded", "blocked", "failed", "denied"]) insert.run(outcome);
  const before = db.prepare("SELECT * FROM operator_audit_log ORDER BY id").all();
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], 23);
  const store = PlatformStore.open(path);
  t.after(() => store.close());
  const after = db.prepare("SELECT * FROM operator_audit_log ORDER BY id").all();
  assert.deepEqual(after, before);
  const intent = store.recordOperatorAudit({ actor: "fixture-owner@example.test", connectorKind: "t3", action: "send", outcome: "intent" });
  assert.equal(intent.outcome, "intent");
  assert.throws(() => insert.run("allowed"), /CHECK constraint failed/);
  for (const sql of ["UPDATE operator_audit_log SET reason = 'fixture'", "DELETE FROM operator_audit_log",
    "INSERT OR REPLACE INTO operator_audit_log SELECT * FROM operator_audit_log"]) {
    assert.throws(() => db.exec(sql), /operator_audit_log is append-only/);
  }
  assert.equal(store.listOperatorAudit().length, 5);
});

test("migration 25 keeps version 24 audit entries and permits connector-free decision actions", (t) => {
  const { db, path } = disk(t);
  const table = rewindConnectorMigration(db);
  const v24 = auditTableBeforeDecisions(table);
  assert.notEqual(v24, table);
  db.exec("DROP TABLE operator_audit_log; DELETE FROM platform_schema_version WHERE version >= 25");
  db.exec(v24);
  const insert = db.prepare(`INSERT INTO operator_audit_log (occurred_at, actor, connector_kind, action, outcome, detail_json)
    VALUES ('2026-12-01T00:00:00Z', 'fixture-owner', ?, ?, ?, '{}')`);
  const existing = insert.run("t3", "send", "intent");
  const before = db.prepare("SELECT * FROM operator_audit_log").get();
  assert.throws(() => insert.run(null, "decision_approve", "intent"), /CHECK constraint failed/);
  const store = PlatformStore.open(path);
  t.after(() => store.close());
  assert.deepEqual(db.prepare("SELECT * FROM operator_audit_log").get(), before);
  const decision = insert.run(null, "decision_approve", "intent");
  assert.equal(decision.lastInsertRowid, Number(existing.lastInsertRowid) + 1);
  assert.throws(() => insert.run(null, "send", "intent"), /CHECK constraint failed/);
  assert.throws(() => db.exec("DELETE FROM operator_audit_log"), /operator_audit_log is append-only/);
});

test("migration 26 preserves inbound credentials and decision audit entries and initializes connector settings", (t) => {
  const { db, path } = disk(t);
  const v25 = rewindConnectorMigration(db);
  db.exec("DROP TABLE operator_audit_log");
  db.exec(v25);
  const insert = db.prepare(`INSERT INTO operator_audit_log (occurred_at, actor, connector_kind, action, outcome, detail_json)
    VALUES ('2026-12-01T00:00:00Z', 'fixture-owner', NULL, ?, 'intent', '{}')`);
  const existing = insert.run("decision_approve");
  const before = db.prepare("SELECT * FROM operator_audit_log").get();
  assert.throws(() => insert.run("connector_pair_approve"), /CHECK constraint failed/);
  db.prepare(`INSERT INTO orchestrator_host_pairing
    (id, connector_kind, host_label, endpoint_url, status, token_secret_ref, token_expires_at, created_by, created_at, updated_at)
    VALUES ('host-alpha', 't3', 'Fixture host', 'https://example.test', 'reachable', 'fixture-ref',
      '2026-12-30T00:00:00.000Z', 'owner@example.test', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`).run();
  const store = PlatformStore.open(path, { now: () => "2026-12-01T00:00:00.000Z" });
  t.after(() => store.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.deepEqual(db.prepare("SELECT * FROM operator_audit_log").get(), before);
  assert.equal(insert.run("connector_pair_approve").lastInsertRowid, Number(existing.lastInsertRowid) + 1);
  assert.throws(() => insert.run("send"), /CHECK constraint failed/);
  assert.throws(() => db.exec("DELETE FROM operator_audit_log"), /operator_audit_log is append-only/);
  const host = store.getOrchestratorHost("host-alpha");
  assert.equal(host?.transport, "inbound_oauth");
  assert.equal(host?.connectorLastSeenAt, null);
  assert.equal(host?.keyFingerprint, null);
  assert.equal(store.getOrchestratorHostBinding("host-alpha")?.tokenSecretRef, "fixture-ref");
  assert.equal(store.getM4ControlSettings().credentialTtlDays, 30);
  assert.equal(store.getM4ControlSettings().updatedBy, null);
  assert.throws(() => db.exec("UPDATE m4_control_settings SET credential_ttl_days = 0"), /CHECK constraint failed/);
});

test("migration 27 retains decision and connector audits and permits connector-free replies", (t) => {
  const { db, path } = disk(t);
  const v26 = auditTableBeforeDecisionReplies(db);
  dropDecisionWriteMigrations(db);
  db.exec("DROP TABLE operator_audit_log; ALTER TABLE agent DROP COLUMN delegation_json; DROP TABLE spend_digest_readout; DROP TABLE adoption_publication_event; DELETE FROM platform_schema_version WHERE version >= 27");
  db.exec(v26);
  const insert = db.prepare(`INSERT INTO operator_audit_log (occurred_at, actor, action, outcome, detail_json)
    VALUES ('2026-12-01T00:00:00Z', 'fixture-owner', ?, ?, '{}')`);
  const actions = ["decision_approve", "decision_defer", "connector_pair_approve", "connector_pair_deny", "credential_ttl_update"];
  for (const action of actions) insert.run(action, "succeeded");
  const before = db.prepare("SELECT * FROM operator_audit_log ORDER BY id").all();
  assert.throws(() => insert.run("decision_reply", "intent"), /CHECK constraint failed/);
  const store = PlatformStore.open(path);
  t.after(() => store.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.deepEqual(db.prepare("SELECT * FROM operator_audit_log ORDER BY id").all(), before);
  assert.equal(insert.run("decision_reply", "intent").lastInsertRowid, actions.length + 1);
  for (const action of actions) insert.run(action, "intent");
  assert.throws(() => insert.run("send", "intent"), /CHECK constraint failed/);
  for (const sql of ["UPDATE operator_audit_log SET reason = 'fixture'", "DELETE FROM operator_audit_log",
    "INSERT OR REPLACE INTO operator_audit_log SELECT * FROM operator_audit_log"]) {
    assert.throws(() => db.exec(sql), /operator_audit_log is append-only/);
  }
});

test("migration 28 preserves prior operator audits and admits only the external Inbox actions", (t) => {
  const { db, path } = disk(t);
  const current = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'operator_audit_log'").get()?.["sql"];
  assert(typeof current === "string");
  dropDecisionWriteMigrations(db);
  db.exec("DROP TABLE operator_audit_log; ALTER TABLE agent DROP COLUMN delegation_json; DROP TABLE spend_digest_readout; DROP TABLE adoption_publication_event; DELETE FROM platform_schema_version WHERE version >= 28");
  db.exec(withoutExternalActions(current));
  const insert = db.prepare(`INSERT INTO operator_audit_log (occurred_at, actor, action, outcome, detail_json)
    VALUES ('2026-12-01T00:00:00Z', 'fixture-owner', ?, 'succeeded', '{}')`);
  insert.run("decision_reply");
  const before = db.prepare("SELECT * FROM operator_audit_log").all();
  const actions = ["external_inbox_approve", "external_inbox_reject", "external_inbox_quarantine_drop"];
  for (const action of actions) assert.throws(() => insert.run(action), /CHECK constraint failed/);
  const store = PlatformStore.open(path);
  t.after(() => store.close());
  assert.deepEqual(db.prepare("SELECT * FROM operator_audit_log").all(), before);
  for (const [index, action] of actions.entries()) assert.equal(insert.run(action).lastInsertRowid, index + 2);
  assert.throws(() => insert.run("external_inbox_other"), /CHECK constraint failed/);
  assert.throws(() => db.exec("DELETE FROM operator_audit_log"), /operator_audit_log is append-only/);
});

test("migration 29 preserves audit history and accepts the connector-free Telegram actions", (t) => {
  const { db, path } = disk(t);
  const current = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'operator_audit_log'").get()?.["sql"];
  assert(typeof current === "string");
  dropDecisionWriteMigrations(db);
  db.exec("DROP TABLE operator_audit_log; ALTER TABLE agent DROP COLUMN delegation_json; DROP TABLE spend_digest_readout; DROP TABLE adoption_publication_event; DELETE FROM platform_schema_version WHERE version >= 29");
  db.exec(withoutTelegramActions(current));
  const insert = db.prepare(`INSERT INTO operator_audit_log (occurred_at, actor, action, outcome, detail_json)
    VALUES ('2026-12-01T00:00:00Z', 'fixture-owner', ?, 'succeeded', '{}')`);
  insert.run("external_inbox_approve");
  const before = db.prepare("SELECT * FROM operator_audit_log").all();
  for (const action of telegramAuditActions) assert.throws(() => insert.run(action), /CHECK constraint failed/);
  const store = PlatformStore.open(path);
  t.after(() => store.close());
  assert.deepEqual(db.prepare("SELECT * FROM operator_audit_log").all(), before);
  for (const [index, action] of telegramAuditActions.entries()) assert.equal(insert.run(action).lastInsertRowid, index + 2);
  assert.throws(() => insert.run("telegram_other"), /CHECK constraint failed/);
  assert.throws(() => insert.run("send"), /CHECK constraint failed/);
  assert.throws(() => db.exec("DELETE FROM operator_audit_log"), /operator_audit_log is append-only/);
});

test("host pairing requires HTTPS for non-loopback endpoints", (t) => {
  const store = memory(t);
  const input = { connectorKind: "t3", hostLabel: "Fixture host", createdBy: m4Owner } as const;
  for (const hostname of ["host.example", "127.0.0.2", "localhost.example"]) {
    assert.throws(() => store.createPendingHostPairing({ ...input, endpointUrl: `http://${hostname}/api` }),
      /HTTPS for non-loopback hosts/);
  }
  for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
    const endpointUrl = `http://${hostname}:8080/api`;
    assert.equal(store.createPendingHostPairing({ ...input, endpointUrl }).endpointUrl, endpointUrl);
  }
});

test("the store records write policy denials before throwing the typed error", (t) => {
  const { store, db } = disk(t);
  const { id: hostId } = store.createPendingHostPairing({
    connectorKind: "t3", hostLabel: "Fixture host", endpointUrl: "https://host.example", createdBy: m4Owner,
  });
  const actor = m4Owner;
  store.approveHostPairing({ hostId, actor, ownerConfirmed: true, tokenSecretRef: "fixture-secret-ref",
    tokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  const request = { hostId, actor, action: "send", targetRuntimeCeiling: "approval-required", confirmed: true,
    clientRequestId: "fixture-request",
    session: { sessionId: "ordinary-fixture", driver: " Antigravity ", hasPendingQuestion: true },
    requestedMode: "steer" } as const;
  const policy = m4Policy;
  assert.throws(() => store.enforceWritePolicy({ ...request, session: { ...request.session, sessionId: "Chief-Fixture" } }, policy),
    { name: "M4WritePolicyError", code: "chief_pm_protected" });
  assert.deepEqual({ ...db.prepare(`SELECT actor, action, host_id, target_session_id, client_request_id, outcome, reason, detail_json
    FROM operator_audit_log WHERE outcome = 'denied'`).get() }, {
    actor: actor.email, action: "send", host_id: hostId, target_session_id: "Chief-Fixture", client_request_id: "fixture-request",
    outcome: "denied", reason: "chief_pm_protected", detail_json: JSON.stringify({ policyDenial: "chief_pm_protected" }),
  });
  assert.throws(() => store.enforceWritePolicy({ ...request, session: { ...request.session, sessionId: "" } }, policy),
    { code: "session_id_required" });
  assert.throws(() => store.enforceWritePolicy({ ...request, confirmed: false }, policy),
    { code: "confirmation_required" });
  assert.throws(() => store.enforceWritePolicy({ ...request, targetRuntimeCeiling: "full-access" }, policy),
    { code: "full_access_opt_in_required" });
  assert.deepEqual(store.enforceWritePolicy(request, policy),
    { effectiveMode: "queue", forcedQueue: true, guardReason: "antigravity_pending_question" });
  assert.deepEqual(store.listOperatorAudit({ action: "send", hostId }).map(({ outcome, reason, detail }) => [outcome, reason, detail]), [
    ["denied", "full_access_opt_in_required", { policyDenial: "full_access_opt_in_required" }],
    ["denied", "confirmation_required", { policyDenial: "confirmation_required" }],
    ["denied", "session_id_required", { policyDenial: "session_id_required" }],
    ["denied", "chief_pm_protected", { policyDenial: "chief_pm_protected" }],
  ]);
  for (const clientRequestId of ["x".repeat(2_000), "\x00\n\u202e", { malformed: true }]) {
    const row = assertM4Denial(store, "send", "chief_pm_protected", () =>
      store.enforceWritePolicy({ ...request, clientRequestId: clientRequestId as string,
        session: { ...request.session, sessionId: "Chief-Fixture" } }, policy));
    assert.equal(row.clientRequestId, null);
  }
  const unconfigured = createServerWritePolicyConfig({ ownerEmails: [ownerEmail] });
  assertM4Denial(store, "send", "policy_unconfigured", () => store.enforceWritePolicy(request, unconfigured));
});

test("pairing writes require owner clicks and commit the host and audit together", (t) => {
  const { store, db } = disk(t);
  const now = Date.now();
  const dayMs = 86_400_000;
  const input = { id: "fixture-host", connectorKind: "t3", hostLabel: "Fixture host",
    endpointUrl: "https://host.example/api", createdBy: m4Owner } as const;
  for (const endpointUrl of ["https://user:fixture-credential@host.example/api", "https://host.example/api?token=fixture-credential",
    "https://host.example/api#fixture-credential"]) {
    assert.throws(() => store.createPendingHostPairing({ ...input, endpointUrl }), /without credentials/);
  }
  const host = store.createPendingHostPairing(input);
  assert.equal(host.status, "pending");
  assert.equal(host.accessCeiling, "approval-required");
  assert.equal(host.fullAccessOptIn, false);
  assert.equal(host.expiryWarning, "none");
  assert.equal(host.daysRemaining, null);
  const target = { hostId: host.id, actor: m4Owner };
  const pairing = { ...target, tokenSecretRef: "secret-ref-fixture",
    tokenExpiresAt: new Date(now + 30 * dayMs).toISOString() };
  assertM4Denial(store, "pair_approve", "owner_confirmation_required", () => store.approveHostPairing(pairing));
  for (const tokenExpiresAt of ["invalid", new Date(now - 1).toISOString(), new Date(now + 32 * dayMs).toISOString()]) {
    assertM4Denial(store, "pair_approve", "invalid_token_expiry",
      () => store.approveHostPairing({ ...pairing, tokenExpiresAt, ownerConfirmed: true }));
  }
  assertM4Denial(store, "pair_approve", "invalid_pairing_secret_ref",
    () => store.approveHostPairing({ ...pairing, tokenSecretRef: "", ownerConfirmed: true }));
  assertM4Denial(store, "full_access_enable", "host_not_reachable",
    () => store.setHostFullAccessOptIn({ ...target, enabled: true, ownerConfirmed: true }));
  assertM4Denial(store, "full_access_revoke", "host_not_reachable",
    () => store.setHostFullAccessOptIn({ ...target, enabled: false }));
  assertM4Denial(store, "full_access_revoke", "invalid_full_access_opt_in",
    // @ts-expect-error malformed input at the runtime boundary
    () => store.setHostFullAccessOptIn({ ...target, enabled: "yes" }));
  db.exec(`CREATE TRIGGER reject_pair_approve BEFORE INSERT ON operator_audit_log WHEN new.action = 'pair_approve'
    BEGIN SELECT RAISE(ABORT, 'reject fixture audit'); END`);
  assert.throws(() => store.approveHostPairing({ ...pairing, ownerConfirmed: true }), (error) => {
    assert(error instanceof M4AuditWriteError);
    assert(error.cause instanceof Error);
    assert.match(error.cause.message, /reject fixture audit/);
    return true;
  });
  assert.equal(store.listOrchestratorHosts(now)[0]?.status, "pending");
  assert.equal(db.prepare("SELECT token_secret_ref FROM orchestrator_host_pairing").get()?.["token_secret_ref"], null);
  db.exec("DROP TRIGGER reject_pair_approve");
  const approved = store.approveHostPairing({ ...pairing, ownerConfirmed: true });
  assert.equal(approved.status, "reachable");
  assert.equal(approved.tokenExpiresAt, pairing.tokenExpiresAt);
  assert.equal(db.prepare("SELECT token_secret_ref FROM orchestrator_host_pairing").get()?.["token_secret_ref"], pairing.tokenSecretRef);
  assert.equal(store.listOrchestratorHosts(now + 22 * dayMs)[0]?.expiryWarning, "none");
  assert.equal(store.listOrchestratorHosts(now + 23 * dayMs)[0]?.expiryWarning, "expiring_soon");
  assert.equal(store.listOrchestratorHosts(now + 30 * dayMs)[0]?.expiryWarning, "expired");
  assertM4Denial(store, "pair_approve", "host_not_pending",
    () => store.approveHostPairing({ ...pairing, ownerConfirmed: true }));
  assertM4Denial(store, "full_access_enable", "owner_confirmation_required",
    () => store.setHostFullAccessOptIn({ ...target, enabled: true }));
  const enabled = store.setHostFullAccessOptIn({ ...target, enabled: true, ownerConfirmed: true });
  assert.equal(enabled.accessCeiling, "full-access");
  assert.equal(enabled.fullAccessOptIn, true);
  assert.equal(enabled.fullAccessApprovedBy, target.actor.email);
  assert.equal(enabled.fullAccessApprovedAt, enabled.updatedAt);
  const revoked = store.setHostFullAccessOptIn({ ...target, enabled: false });
  assert.equal(revoked.accessCeiling, "approval-required");
  assert.equal(revoked.fullAccessOptIn, false);
  assert.equal(revoked.fullAccessApprovedBy, null);
  assert.equal(revoked.fullAccessApprovedAt, null);
  store.setHostFullAccessOptIn({ ...target, enabled: true, ownerConfirmed: true });
  assertM4Denial(store, "unlink", "confirmation_required",
    () => store.unlinkHostPairing({ ...target, confirmed: true, reason: "Rotate pairing" }));
  assertM4Denial(store, "unlink", "reason_required",
    () => store.unlinkHostPairing({ ...target, confirmed: true, secondConfirmed: true }));
  const unlinked = store.unlinkHostPairing({ ...target, confirmed: true, secondConfirmed: true, reason: " Rotate pairing " });
  assert.equal(unlinked.status, "unlinked");
  assert.equal(unlinked.accessCeiling, "approval-required");
  assert.equal(unlinked.fullAccessOptIn, false);
  assert.equal(unlinked.tokenExpiresAt, null);
  assertM4Denial(store, "full_access_revoke", "host_unlinked",
    () => store.setHostFullAccessOptIn({ ...target, enabled: false }));
  assert.equal(db.prepare("SELECT token_secret_ref FROM orchestrator_host_pairing").get()?.["token_secret_ref"], null);
  const audit = store.listOperatorAudit({ hostId: host.id }).filter(({ outcome }) => outcome === "succeeded");
  assert.deepEqual(audit.map(({ action }) => action),
    ["unlink", "full_access_enable", "full_access_revoke", "full_access_enable", "pair_approve", "pair_start"]);
  assert.equal(audit[0]?.reason, "Rotate pairing");
  assert.doesNotMatch(JSON.stringify({ approved, audit }), /secret-ref-fixture|tokenSecretRef/);
});

test("all host write gates audit unknown hosts and reject forged actor values", (t) => {
  const store = memory(t);
  const start = { connectorKind: "t3", hostLabel: "Fixture host", endpointUrl: "https://host.example" } as const;
  const { id: hostId } = store.createPendingHostPairing({ ...start, createdBy: m4Owner });
  const actions: Array<[OperatorAction, (hostId: string, actor: VerifiedOwnerActor) => unknown]> = [
    ["pair_approve", (hostId, actor) => store.approveHostPairing({ hostId, actor, ownerConfirmed: true,
      tokenSecretRef: "fixture-secret-ref", tokenExpiresAt: "2026-12-01T00:00:00Z" })],
    ["full_access_enable", (hostId, actor) =>
      store.setHostFullAccessOptIn({ hostId, actor, enabled: true, ownerConfirmed: true })],
    ["full_access_revoke", (hostId, actor) => store.setHostFullAccessOptIn({ hostId, actor, enabled: false })],
    ["unlink", (hostId, actor) =>
      store.unlinkHostPairing({ hostId, actor, confirmed: true, secondConfirmed: true, reason: "Rotate pairing" })],
    ["start", (hostId, actor) => store.enforceWritePolicy({ hostId, actor, action: "start",
      targetRuntimeCeiling: "approval-required", confirmed: true }, m4Policy)],
  ];
  // Deliberately bypass the type system to exercise checks at the runtime boundary.
  const forged = "" as unknown as VerifiedOwnerActor;
  const startDenial = assertM4Denial(store, "pair_start", "owner_identity_required",
    () => store.createPendingHostPairing({ ...start, createdBy: forged }));
  assert.equal(startDenial.actor, "unverified");
  for (const [action, run] of actions) {
    const unknown = assertM4Denial(store, action, "host_not_found", () => run("missing-host", m4Owner));
    assert.equal(unknown.hostId, "missing-host");
    assert.equal(unknown.connectorKind, null);
    assert.equal(unknown.actor, ownerEmail);
    const denial = assertM4Denial(store, action, "owner_identity_required", () => run(hostId, forged));
    assert.equal(denial.actor, "unverified");
    assert.equal(denial.connectorKind, "t3");
  }
  assert.deepEqual(store.listOrchestratorHosts().map(({ id, status }) => [id, status]), [[hostId, "pending"]]);
});

test("pilot reports filter attempts and unjoined records and attribute only exact verified merges", (t) => {
  const at = "2026-11-27T01:00:00.000Z";
  const store = memory(t);
  const otherSha = "b".repeat(40);
  const failedSha = "c".repeat(40);
  const verified = pilotAttemptFixture(1, at);
  const failed = pilotAttemptFixture(2, at, { tier: "sol", outcome: "failed", failureReason: "ci_fail", verdict: "fail", headSha: failedSha });
  const blocked = pilotAttemptFixture(3, at, { jobKind: "ci-log", outcome: "blocked", failureReason: "quota_or_route",
    verdict: null, headSha: null });
  const early = pilotAttemptFixture(4, at, { jobKind: "ci-log", tier: "sol", outcome: "early_stop",
    failureReason: "early_stop", headSha: otherSha });
  const yesterday = pilotAttemptFixture(5, "2026-11-26T23:59:59.999Z", { headSha: null, verdict: null });
  const ancient = pilotAttemptFixture(6, "2026-08-01T00:00:00.000Z");
  store.recordPilotAttempts(pilotReport({ confirmed: [verified, failed, blocked, yesterday, ancient], provisional: [early],
    unjoined: [{ source: { ...blocked.dispatch, messageId: "extra-dispatch" }, kind: "dispatch",
      reason: "missing_handback", fields: blocked.fields }] }));
  store.recordPilotAttempts(pilotReport({ hostId: "second-fixture", confirmed: [verified] }));
  const repository = "example-org/example-app";
  store.upsertGitHubMergedPrs([pilotSha, otherSha, failedSha].map((headSha, index) =>
    ({ repository, number: index + 1, mergedAt: at, headSha })));
  store.recordGitHubPrCheck(repository, 1, { headSha: pilotSha, rollupState: "success", isDraft: false,
    mergedChecked: true, totalChecks: 2, failedChecks: 0 });
  store.recordGitHubPrCheck(repository, 2, { headSha: "d".repeat(40), rollupState: "success", isDraft: false,
    mergedChecked: true, totalChecks: 2, failedChecks: 0 });
  store.recordGitHubPrCheck(repository, 3, { headSha: failedSha, rollupState: "failure", isDraft: false,
    mergedChecked: true, totalChecks: 1, failedChecks: 1 });
  for (const hostId of [pilotHost, "second-fixture"]) {
    store.upsertOwnerInteractionRollup({ hostId, days: [{ day: at.slice(0, 10),
      typedMessages: 2, cardAnswers: 1, secretPrompts: 1, secretSaved: 1 }] });
  }
  const report = store.listPilotAttempts({ hostId: pilotHost, days: 1 });
  assert.deepEqual(report.totals, { confirmed: 3, provisional: 1, unjoined: 1, ciVerifiedMerges: 1 });
  assert.deepEqual(report.byCohort.map(({ jobKind, tier, outcomes, failureReasons, unjoined, ciVerifiedMerges }) =>
    [jobKind, tier, outcomes, failureReasons, unjoined, ciVerifiedMerges]), [
    ["ci-log", "luna", { blocked: 1 }, { quota_or_route: 1 }, 1, 0],
    ["ci-log", "sol", { early_stop: 1 }, { early_stop: 1 }, 0, 0],
    ["repo-change", "luna", { accepted: 1 }, {}, 0, 1],
    ["repo-change", "sol", { failed: 1 }, { ci_fail: 1 }, 0, 0],
  ]);
  assert.deepEqual(report.attempts.map(({ ciVerifiedMerge }) => ciVerifiedMerge),
    [{ repo: repository, number: 1, mergedAt: at, sha: pilotSha }, null, null, null]);
  assert.deepEqual(report.ownerInteractionsContext, {
    windowDays: 1, totalInteractions: 8, mergedPrs: 3, interactionsPerMergedPr: 2.67,
    note: "Fleet-window context from owner_interaction_rollup + github_merged_pr (not per-attempt attributed)",
  });
  assert.deepEqual(store.listPilotAttempts({ jobKind: "ci-log", tier: "sol", bucket: "provisional" }).attempts
    .map(({ fields }) => fields.attemptId), [early.fields.attemptId]);
  const fleet = store.listPilotAttempts();
  assert.equal(fleet.windowDays, 30);
  assert.equal(fleet.totals.confirmed, 5);
  assert.equal(fleet.totals.ciVerifiedMerges, 1);
  assert.throws(() => store.listPilotAttempts({ days: 91 }), PlatformValidationError);
});

test("factory metrics aggregate UTC days, distinct PRs, audited goals, CI checks and owner escalations", (t) => {
  let now = "2026-11-17T12:00:00.000Z";
  const store = memory(t, () => now);
  const asOf = "2026-11-30T00:00:00+08:00";
  const empty = store.readFactoryMetrics(asOf);
  assert.deepEqual(empty.ownerInteractionsPerUnit, { mergedPrs7d: 0, completedGoals7d: 0,
    ownerInteractions7d: 0, ownerResponses7d: 0, typedMessages7d: 0, cardAnswers7d: 0, secretPrompts7d: 0, secretSaved7d: 0,
    observedDays7d: 6.67, coverageStartAt: null, hostCount: 0, source: "pending_wait_fallback", interactionsPerDay7d: 0,
    decisionPrompts7d: 0, decisionPromptsPerDay7d: 0,
    s5BaselinePerDay: null, s5BaselineSource: null, s5BaselineLabel: null, value: null,
    interactionsPerMergedPr: null, interactionsPerGoalDone: null, responsesPerMergedPr: null,
    prevValue: null, wowDelta: null, missingReason: "No merged PRs in this range" });
  assert.deepEqual(empty.weeklyGoalsHit, { completed: 0, total: 0, rate: null, weekStart: "2026-11-23" });
  assert.deepEqual(empty.goalCycleTime, { medianHours: null, sampleSize: 0, windowDays: 14 });
  assert.deepEqual(empty.ciFailureRate, { totalPrs: 0, observedPrs: 0, failedPrs: 0, twoFailureStops: 0, coverage: null, rate: null });
  assert.equal(empty.ownerEscalationsPerOutput.value, null);
  assert.deepEqual(empty.ciVerifiedMergeRate, { verifiedMergedPrs: 0, observedMergedPrs: 0, totalMergedPrs: 0,
    coverage: null, rate: null, windowDays: 7 });

  reconcileFactoryPr(store, "east", "one", 9, now);
  store.setThreadPrMergedAt("github.com", "example/project", 9, now);
  const firstMerge = "2026-11-23T00:00:00.000Z";
  reconcileFactoryPr(store, "east", "one", 7, "2026-11-22T23:00:00.000Z", { state: "open" });
  assert.equal(store.listT3ThreadPrs().find(({ number }) => number === 7)?.mergedAt, null);
  reconcileFactoryPr(store, "east", "one", 7, firstMerge);
  assert.equal(store.listT3ThreadPrs().find(({ number }) => number === 7)?.mergedAt, null);
  store.setThreadPrMergedAt("github.com", "example/project", 7, firstMerge);
  reconcileFactoryPr(store, "east", "one", 7, "2026-11-25T08:00:00.000Z", { state: null });
  reconcileFactoryPr(store, "east", "one", 7, "2026-11-26T08:00:00.000Z");
  assert.equal(store.listT3ThreadPrs("east").find(({ number }) => number === 7)?.mergedAt, firstMerge);
  reconcileFactoryPr(store, "west", "two", 7, "2026-11-24T08:00:00.000Z", { prHost: "GitHub.com", repository: "Example/Project" });
  reconcileFactoryPr(store, "west", "two", 9, "2026-11-24T08:00:00.000Z");
  reconcileFactoryPr(store, "west", "two", 8, "2026-11-24T08:00:00.000Z");
  reconcileFactoryPr(store, "west", "two", 7, "2026-11-24T08:00:00.000Z", { prHost: "forge.example" });
  reconcileFactoryPr(store, "west", "two", 14, "2026-11-24T08:00:00.000Z", { state: "open" });
  store.setThreadPrMergedAt("github.com", "example/project", 7, firstMerge);
  store.setThreadPrMergedAt("github.com", "example/project", 9, now);
  store.setThreadPrMergedAt("github.com", "example/project", 8, "2026-11-24T08:00:00.000Z");
  store.setThreadPrMergedAt("forge.example", "example/project", 7, "2026-11-24T08:00:00.000Z");

  const wait = (requestId: string, occurredAt: string, kind: "user_input" | "approval" = "user_input") =>
    store.recordT3Wait({ hostId: "east", threadId: "one", requestId, kind, occurredAt, questions: null });
  wait("older", "2026-11-15T23:59:59.999Z");
  wait("previous", "2026-11-16T00:00:00.000Z");
  wait("current-1", firstMerge);
  wait("current-2", "2026-11-24T08:00:00.000Z");
  wait("current-3", "2026-11-29T08:00:00.000Z");
  wait("current-4", "2026-11-29T09:00:00.000Z");
  wait("approval", "2026-11-29T09:00:00.000Z", "approval");
  wait("tomorrow", "2026-11-30T00:00:00.000Z");

  const lane = laneWithOwner(store, "build", "environment/thread-owner");
  const paused = store.createLane({ slug: "paused", name: "Paused", status: "paused" });
  now = "2026-11-23T08:00:00.000Z";
  store.setGoalAsOwner(lane.slug, "thread-owner", ownerGoalInput);
  store.setGoal({ ...ownerGoalInput, laneId: paused.id });
  now = "2026-11-23T10:00:00.000Z";
  store.setGoalAsOwner(lane.slug, "thread-owner", ownerGoalInput);
  now = "2026-11-23T20:00:00.000Z";
  store.completeGoalAsOwner(lane.slug, "thread-owner");
  now = "2026-11-24T08:00:00.000Z";
  store.setGoalAsOwner(lane.slug, "thread-owner", ownerGoalInput);
  now = "2026-11-25T20:00:00.000Z";
  store.completeGoalAsOwner(lane.slug, "thread-owner");
  store.completeGoal(paused.id);
  store.setGoal({ ...ownerGoalInput, laneId: lane.id });

  const repo = "example/project";
  const success = { headSha: "a", isDraft: false, rollupState: "success", totalChecks: 2, failedChecks: 0 } as const;
  const failure = { ...success, rollupState: "failure", failedChecks: 1 } as const;
  const closed = { ...success, rollupState: "closed", totalChecks: 0 } as const;
  now = "2026-11-22T23:59:59.999Z";
  store.recordGitHubPrCheck(repo, 12, failure);
  store.createDecision(decisionInput("older-owner"));
  now = firstMerge;
  store.recordGitHubPrCheck(repo, 7, failure);
  store.recordGitHubPrCheck(repo, 7, { ...success, headSha: "b", mergedChecked: true });
  assert.equal(store.listGitHubPrChecks().find(({ number }) => number === 7)?.consecutiveFailures, 1);
  store.recordGitHubPrCheck(repo, 8, closed);
  store.recordGitHubPrCheck(repo, 9, { ...failure, mergedChecked: true });
  store.recordGitHubPrCheck(repo, 10, failure);
  store.recordGitHubPrCheck(repo, 10, { ...failure, headSha: "b" });
  store.recordGitHubPrCheck(repo, 11, failure);
  store.recordGitHubPrCheck(repo, 11, success);
  store.recordGitHubPrCheck(repo, 13, closed);
  store.recordGitHubPrCheck(repo, 15, failure);
  store.recordGitHubPrCheck(repo, 15, { ...failure, rollupState: "error" });
  store.createDecision(decisionInput("current-owner"));
  store.createDecision({ ...decisionInput("current-chief-pm"), authority: "chief_pm", category: "routine" });
  for (const ruleCode of ["goal_stale", "pr_green_ci", "digest_reminder", "host_limits", "two_failure_stop"]) {
    store.recordPolicyEvent({ ruleCode, summary: ruleCode });
  }
  store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Chief PM routed", detail: { routeTo: "chief_pm" } });
  store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Digest routed", detail: { routeTo: "digest_reminder" } });
  store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Not owner paged", detail: { ownerPage: false } });

  const metrics = store.readFactoryMetrics(asOf);
  assert.deepEqual(metrics.ownerInteractionsPerUnit, { mergedPrs7d: 3, completedGoals7d: 3,
    ownerInteractions7d: 4, ownerResponses7d: 4, typedMessages7d: 0, cardAnswers7d: 4, secretPrompts7d: 0, secretSaved7d: 0,
    observedDays7d: 6.67, coverageStartAt: "2026-11-15T23:59:59.999Z", hostCount: 1, source: "pending_wait_fallback",
    interactionsPerDay7d: 0.6, decisionPrompts7d: 4, decisionPromptsPerDay7d: 0.6, s5BaselinePerDay: null, s5BaselineSource: null, s5BaselineLabel: null,
    value: 1.33, interactionsPerMergedPr: 1.33, interactionsPerGoalDone: 1.33, responsesPerMergedPr: 1.33,
    prevValue: 1, wowDelta: 0.33 });
  assert.deepEqual(metrics.weeklyGoalsHit, { completed: 2, total: 3, rate: 2 / 3, weekStart: "2026-11-23" });
  assert.deepEqual(metrics.goalCycleTime, { medianHours: 24, sampleSize: 2, windowDays: 14 });
  assert.deepEqual(metrics.ciFailureRate, { totalPrs: 6, observedPrs: 3, failedPrs: 2, twoFailureStops: 1, coverage: 1 / 2, rate: 2 / 3 });
  assert.deepEqual(metrics.ownerEscalationsPerOutput, { ownerPrompts7d: 4, ownerDecisions7d: 1, ownerPageAlerts7d: 2,
    totalEscalations7d: 7, value: 2.3 });
  assert.deepEqual(metrics.ciVerifiedMergeRate, { verifiedMergedPrs: 1, observedMergedPrs: 1, totalMergedPrs: 3,
    coverage: 1 / 3, rate: 1, windowDays: 7 });
  const daily: Record<string, [number, number, number]> = {
    "2026-11-16": [0, 0, 1], "2026-11-17": [1, 0, 0], "2026-11-23": [1, 1, 1],
    "2026-11-24": [2, 0, 1], "2026-11-25": [0, 2, 0], "2026-11-29": [0, 0, 2],
  };
  assert.deepEqual(metrics.dailySeries14d, Array.from({ length: 14 }, (_, index) => {
    const day = `2026-11-${16 + index}`;
    const [mergedPrs, completedGoals, cardAnswers] = daily[day] ?? [0, 0, 0];
    return { day, mergedPrs, completedGoals,
      typedMessages: 0, cardAnswers, secretPrompts: 0, secretSaved: 0, ownerInteractions: cardAnswers, decisionPrompts: cardAnswers };
  }));

  store.recordGitHubPrCheck(repo, 8, { ...closed, rollupState: "pending", mergedChecked: true });
  assert.deepEqual(store.readFactoryMetrics(asOf).ciVerifiedMergeRate, { verifiedMergedPrs: 1, observedMergedPrs: 2, totalMergedPrs: 3,
    coverage: 2 / 3, rate: 1 / 2, windowDays: 7 });
});

test("Factory excludes untracked T3 merges once the tracked repository table is populated", (t) => {
  const now = "2026-11-28T13:00:00Z";
  const store = memory(t, () => now);
  const repository = "example-org/example-untracked";
  reconcileFactoryPr(store, "east", "one", 7, now, { repository });
  store.setThreadPrMergedAt("github.com", repository, 7, "2026-11-27T10:00:00Z");
  assert.equal(store.readFactoryMetrics().dailySeries14d.find(({ day }) => day === "2026-11-27")?.mergedPrs, 1);

  store.upsertGitHubMergedPrs([{ repository: "example-org/example-app", number: 8, mergedAt: now }]);
  const metrics = store.readFactoryMetrics();
  assert.equal(metrics.ownerInteractionsPerUnit.mergedPrs7d, 1);
  assert.equal(metrics.ciVerifiedMergeRate.totalMergedPrs, 1);
  assert.equal(metrics.dailySeries14d.find(({ day }) => day === "2026-11-27")?.mergedPrs, 0);
  assert.equal(metrics.dailySeries14d.find(({ day }) => day === "2026-11-28")?.mergedPrs, 1);
});

test("Factory owner interactions use native counts across hosts and time since coverage began", (t) => {
  const now = "2026-11-30T16:48:00.000Z";
  const store = memory(t, () => now);
  const repository = "example-org/example-app";
  store.upsertGitHubMergedPrs([20, 25, 28].map((day) => ({ repository, number: day, mergedAt: `2026-11-${day}T12:00:00Z` })));
  store.upsertT3HostState({ hostId: "east", label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: null, connectionState: "connected" });
  store.recordT3Wait({ hostId: "east", threadId: "thread", requestId: "card", kind: "user_input", occurredAt: now, questions: null });
  const coverageStartAt = "2026-11-27T12:00:00.000Z";
  const day = { day: "2026-11-27", typedMessages: 3, cardAnswers: 2, secretPrompts: 4, secretSaved: 1 };
  const east = { hostId: "east", coverageStartAt, latestInteractionAt: now, days: [day] };
  store.upsertOwnerInteractionRollup({ ...east, days: [day, { ...day, day: "2026-11-30" }] });
  store.upsertOwnerInteractionRollup(east);
  store.upsertOwnerInteractionRollup(east);
  store.upsertOwnerInteractionRollup({ hostId: "west", coverageStartAt: "2026-11-29T12:00:00Z", days: [
    { day: "2026-11-29", typedMessages: 2, cardAnswers: 1, secretPrompts: 0, secretSaved: 0 },
  ] });
  assert.throws(() => store.upsertOwnerInteractionRollup({ ...east, days: [{ ...day, typedMessages: -1 }] }), PlatformValidationError);
  assert.equal(store.readOwnerInteractionSummary().days.length, 2);

  const metrics = store.readFactoryMetrics();
  assert.deepEqual(metrics.ownerInteractionsPerUnit, {
    mergedPrs7d: 2, completedGoals7d: 0, ownerInteractions7d: 12, ownerResponses7d: 9,
    typedMessages7d: 5, cardAnswers7d: 3, secretPrompts7d: 4, secretSaved7d: 1, observedDays7d: 3.2,
    coverageStartAt, hostCount: 2, source: "native_t3", interactionsPerDay7d: 3.8,
    decisionPrompts7d: 7, decisionPromptsPerDay7d: 2.2, s5BaselinePerDay: null, s5BaselineSource: null, s5BaselineLabel: null,
    value: 6, interactionsPerMergedPr: 6, interactionsPerGoalDone: null, responsesPerMergedPr: 4.5, prevValue: null, wowDelta: null,
  });
  assert.equal(metrics.ownerEscalationsPerOutput.value, 3.5);
  assert.deepEqual(metrics.dailySeries14d.find((item) => item.day === day.day), {
    ...day, cardPrompts: 2, mergedPrs: 0, completedGoals: 0, ownerInteractions: 9, decisionPrompts: 6,
  });
  store.upsertOwnerInteractionRollup({ ...east, coverageStartAt: now, days: [] });
  store.upsertOwnerInteractionRollup({ hostId: "west", days: [] });
  const empty = store.readFactoryMetrics().ownerInteractionsPerUnit;
  assert.equal(empty.observedDays7d, 0);
  assert.equal(empty.interactionsPerDay7d, null);
  assert.equal(empty.decisionPrompts7d, 0);
  assert.equal(empty.decisionPromptsPerDay7d, null);
  assert.equal(empty.value, 0);
});

test("Analytics compares complete daily buckets at matching indices and ranks tracked merges across both windows", (t): void => {
  let now: string = "2026-11-24T12:00:00.000Z";
  const store = memory(t, (): string => now);
  const lane = laneWithOwner(store, "analytics", "environment/thread-owner");
  store.setGoalAsOwner(lane.slug, "thread-owner", ownerGoalInput);
  store.completeGoalAsOwner(lane.slug, "thread-owner");
  now = "2026-12-02T12:00:00.000Z";
  store.setGoalAsOwner(lane.slug, "thread-owner", { ...ownerGoalInput, weekStart: "2026-11-30" });
  store.completeGoalAsOwner(lane.slug, "thread-owner");
  now = "2026-12-04T13:00:00.000Z";
  store.upsertGitHubMergedPrs(([
    ["org/a", "2026-11-20T23:59:59.999Z"], ["org/a", "2026-11-21T00:00:00Z"],
    ["org/a", "2026-11-28T00:00:00Z"], ["org/a", "2026-12-04T11:00:00Z"],
    ["org/a", "2026-12-05T00:00:00Z"], ["org/b", "2026-11-26T12:00:00Z"],
    ["org/b", "2026-11-27T12:00:00Z"], ["org/b", "2026-12-03T12:00:00Z"],
    ["org/c", "2026-11-21T12:00:00Z"], ["org/c", "2026-11-27T12:00:00Z"],
    ["org/d", "2026-11-27T12:00:00Z"],
  ] as const).map(([repository, mergedAt], index): GitHubMergedPrInput => ({ repository, mergedAt, number: index + 1 })));
  store.upsertOwnerInteractionRollup({ hostId: "east", coverageStartAt: "2026-11-21T00:00:00Z", days: [
    { day: "2026-11-21", typedMessages: 1, cardAnswers: 2, secretPrompts: 0, secretSaved: 0 },
    { day: "2026-11-27", typedMessages: 100, cardAnswers: 50, secretPrompts: 0, secretSaved: 0 },
    { day: "2026-11-28", typedMessages: 3, cardAnswers: 2, secretPrompts: 1, secretSaved: 0 },
    { day: "2026-12-04", typedMessages: 100, cardAnswers: 50, secretPrompts: 0, secretSaved: 0 },
  ] });
  const bucket = (day: string, pricedUsd: number): SpendBucketRollup => ({ bucket: day, granularity: "day", source: "semon",
    pricedUsd, pricedSteps: 1, unpricedSteps: 0, observedAt: now });
  const rollup: SpendRollup = {
    scopeKind: "team", scopeId: null, period: "weekly", source: "semon", since: "2026-11-28T00:00:00Z",
    until: now, observedAt: now, sessionCount: 0, unpricedCount: 0, incompleteCount: 0, usdEst: 20,
    sourceReportedUsd: null, billedUsd: null, coverage: "partial", snapshotId: null, asOf: null,
    buckets: [bucket("2026-11-21", 8), bucket("2026-11-27", 500), bucket("2026-11-28", 12), bucket("2026-12-04", 500)],
  };
  store.upsertSpendRollup(rollup);

  const { delivery } = store.readAnalyticsSummary();
  assert.equal(delivery.priorRange?.from, "2026-11-21T00:00:00.000Z");
  assert.equal(delivery.priorRange?.to, "2026-11-28T00:00:00.000Z");
  assert.equal(delivery.priorRange?.series.length, 7);
  assert.deepEqual(delivery.priorRange?.series.filter(({ partial }) => partial), []);
  assert.equal(delivery.priorRange?.series.at(-1)?.mergedPrs, 3);
  assert.deepEqual(delivery.completeDelta, {
    completeDays: 6, mergedPrs: 2, priorMergedPrs: 3,
    completedGoals: 1, priorCompletedGoals: 1, ownerInteractions: 6, priorOwnerInteractions: 3,
    decisionPrompts: 3, priorDecisionPrompts: 2, pricedUsd: 12, priorPricedUsd: 8,
    costPerGoalDone: 12, priorCostPerGoalDone: 8, costPerMergedPr: 6, priorCostPerMergedPr: 8 / 3,
    interactionsPerMergedPr: 3, priorInteractionsPerMergedPr: 1,
  });
  assert.deepEqual(delivery.mergedPrsByRepo, [
    { repository: "org/a", current: 2, prior: 1 }, { repository: "org/b", current: 1, prior: 2 },
    { repository: "org/c", current: 0, prior: 2 }, { repository: "org/d", current: 0, prior: 1 },
  ]);
  const today = store.readAnalyticsSummary({ from: "2026-12-04", to: "2026-12-05", granularity: "day" });
  assert.equal(today.delivery.priorRange?.series.length, 1);
  assert.equal(today.delivery.completeDelta, null);
  store.upsertGitHubMergedPrs([{ repository: "org/gap", number: 99, mergedAt: "2026-12-03T18:00:00Z" }]);
  const rollingToday = store.readAnalyticsSummary({ range: "today" });
  assert.equal(rollingToday.delivery.mergedPrsByRepo.some(({ repository }) => repository === "org/gap"), false,
    "a merge between the prior comparison cutoff and today must not produce a 0 (0) row");
  const clipped = store.readAnalyticsSummary({ from: "2026-12-02T12:00:00Z", to: "2026-12-03T12:00:00Z", granularity: "day" });
  assert.equal(clipped.delivery.completeDelta, null);
  assert(clipped.delivery.priorRange?.series.every(({ partial }) => partial));
  const hourly = store.readAnalyticsSummary({ from: "2026-12-04T11:00:00Z", to: "2026-12-04T12:00:00Z" });
  const { currentRange, ...hourlyDelivery } = hourly.delivery;
  assert.equal(currentRange?.ownerInteractionsPerUnit.mergedPrs, 1);
  assert.equal(hourly.series?.[0]?.mergedPrs, 1);
  assert.deepEqual(hourlyDelivery, { priorRange: null, completeDelta: null, mergedPrsByRepo: [{ repository: "org/a", current: 1, prior: 0 }],
    repositoryWindow: { current: { from: hourly.from, to: hourly.to, total: 1 }, prior: null } });
});

test("Analytics projects the latest stored Semon digest and omits unusable optional fields or rows", (t): void => {
  const store = memory(t);
  const base = semonDigestCost();
  store.recordSemonDigestCost(base);
  const options = { from: "2026-11-19", to: "2026-11-26" };
  const old = store.readAnalyticsSummary(options).cost.digest;
  assert.equal(old?.eodProjection, null);
  assert.equal(old?.antigravityQuota, null);
  assert.equal(old?.pricingCoverage?.exactPct, null);
  assert.deepEqual(old?.byRoute, []);

  const latest = semonDigestCost("2026-12-03");
  const reset = "2026-12-06 01:30:00+00";
  store.recordSemonDigestCost({
    ...latest,
    pricing_coverage: { ...latest.pricing_coverage, exact_pct: 55, proxy_pct: 20, range_pct: "unknown", unpriced_pct: 25 },
    eod_projection: { elapsed_day_fraction: 0.5, fact_step_projected_eod_usd_est: 20, fact_step_exact_prev_7d_daily_usd: 10,
      fact_step_projected_vs_7d_ratio: 2, combined_list_projected_eod_usd_est: 30, combined_projected_vs_7d_ratio: -1 },
    by_lane: [...latest.by_lane, ...Array.from({ length: 10 }, (_, index) => ({ ...latest.by_lane[0]!, lane: `lane-${index}`, usd_est: index }))],
    by_route: [null, { route: "google_ultra", access: "subscription", calls: 5, usd_est: 2 },
      { route: "magpie:example", access: "api", calls: 2, usd_est: 5 }, { route: "free", access: "api", calls: 3, usd_est: 0 },
      { route: "invalid", access: "api", calls: "5", usd_est: 8 }],
    antigravity_quota: { ag_quota_pct: 70, ag_limit_hits_24h: 0, next_known_weekly_reset_utc: reset },
  });
  const { digest } = store.readAnalyticsSummary(options).cost;
  assert(digest);
  assert.equal(digest.dateUtc, latest.date_utc);
  assert.equal(digest.generatedAtUtc, latest.generated_at_utc);
  assert.deepEqual(digest.eodProjection, { elapsedDayFraction: 0.5, exactProjectedUsd: 20, exactPrev7dDailyUsd: 10,
    exactVs7dRatio: 2, combinedProjectedUsd: 30, combinedVs7dRatio: null });
  assert.deepEqual(digest.pricingCoverage, { pricedPct: latest.pricing_coverage.priced_pct,
    prev7dPricedPct: latest.pricing_coverage.prev_7d_priced_pct, exactPct: 55, proxyPct: 20,
    rangePct: null, unpricedPct: 25 });
  assert.deepEqual(digest.byLane.map(({ todayUsd }) => todayUsd), [9, 8, 7, 6, 6, 5, 4, 4, 3, 2]);
  assert.deepEqual(digest.byLane[0], { lane: "lane-9", todayUsd: 9, prev7dDailyAvgUsd: 2 });
  assert.deepEqual(digest.byModel, [{ harness: "codex", model: "gpt-6.2-sol", todayUsd: 10, prev7dDailyAvgUsd: 5 }]);
  assert.deepEqual(digest.byRoute, [{ route: "magpie:example", access: "api", calls: 2, todayUsd: 5 },
    { route: "google_ultra", access: "subscription", calls: 5, todayUsd: 2 }]);
  assert.deepEqual(digest.antigravityQuota, { quotaPct: 70, limitHits24h: 0, nextWeeklyResetUtc: "2026-12-06T01:30:00.000Z" });
});

test("Analytics windows quality records and summarizes open friction and recent adoption", (t): void => {
  const from = "2026-11-28T00:00:00.000Z";
  const to = "2026-12-03T00:00:00.000Z";
  let now: string = "2026-11-27T23:59:59.999Z";
  const store = memory(t, (): string => now);
  const check = { headSha: "a", rollupState: "failure", isDraft: false, totalChecks: 2, failedChecks: 0 } as const;
  const attemptAt = "2026-11-27T12:00:00.000Z";
  store.recordPilotAttempts(pilotReport({ confirmed: [pilotAttemptFixture(1, attemptAt)] }));
  store.recordGitHubPrCheck("org/excluded", 1, check);
  store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Open from an earlier period" });
  store.recordDedupedPolicyEvent({ ruleCode: "authority_routing", summary: "Resolved earlier" }, "old", now);
  store.resolveInactivePolicyEvents("authority_routing", [], now);
  const earlier = store.recordFriction({ kind: "correction", summary: "Earlier open friction" });

  now = from;
  store.recordPilotAttempts(pilotReport({ confirmed: [pilotAttemptFixture(2, attemptAt),
    pilotAttemptFixture(3, attemptAt, { tier: "sol", outcome: "failed", failureReason: "ci_fail", verdict: "fail" }),
    pilotAttemptFixture(5, attemptAt, { outcome: "blocked", failureReason: "quota_or_route", headSha: null, verdict: null })],
  provisional: [pilotAttemptFixture(4, attemptAt, { outcome: "early_stop", failureReason: "early_stop", verdict: null })] }));
  store.recordGitHubPrCheck("org/checks", 1, check);
  store.recordGitHubPrCheck("org/checks", 1, { ...check, headSha: "b" });
  store.recordGitHubPrCheck("org/checks", 2, { ...check, rollupState: "pending", failedChecks: 1 });
  store.recordGitHubPrCheck("org/checks", 3, { ...check, rollupState: "success" });
  store.recordDedupedPolicyEvent({ ruleCode: "host_limits", summary: "Resolved within the range" }, "current", now);
  store.resolveInactivePolicyEvents("host_limits", [], now);
  store.recordFriction({ kind: "gate_block", summary: "Already handled", status: "kept" });

  now = to;
  store.recordPilotAttempts(pilotReport({ confirmed: [pilotAttemptFixture(6, attemptAt)] }));
  store.recordGitHubPrCheck("org/excluded", 2, check);
  store.recordPolicyEvent({ ruleCode: "authority_routing", summary: "Open after the range" });
  const newer = store.recordFriction({ kind: "policy_break", ruleCode: "authority_routing", summary: "New open friction" });
  store.recordFriction({ kind: "retro_action", summary: "Follow up on the retro", retroDate: "2026-12-04" });

  const traffic = Array.from({ length: 16 }, (_, index) => adoptionTraffic(offsetDay("2026-12-02", -index * 2)));
  store.recordAdoptionSnapshot(adoptionSnapshot("2026-12-02"), traffic);
  store.recordAdoptionSnapshot(adoptionSnapshot("2026-12-02", { slug: "other", repository: "example-org/other" }),
    [adoptionTraffic("2026-12-02", 15, 5)]);
  store.recordPublishedPostSnapshots([blueskyProfile("2026-11-29"),
    blueskyProfile("2026-12-02", { followersCount: 130, postsCount: 5 })], []);

  const { quality, adoption } = store.readAnalyticsSummary({ from, to });
  assert.deepEqual(quality.pilotSummary, {
    total: 4, accepted: 1, failed: 1, earlyStop: 1, blocked: 1,
    byTier: [{ tier: "luna", total: 3, accepted: 1, failed: 0 }, { tier: "sol", total: 1, accepted: 0, failed: 1 }],
    byReason: [{ reason: "ci_fail", count: 1 }, { reason: "early_stop", count: 1 }, { reason: "quota_or_route", count: 1 }],
  });
  assert.deepEqual(quality.repoChecks, [{ repository: "org/checks", prs: 3, failingPrs: 2, multiFailPrs: 1 }]);
  assert.deepEqual(quality.policyEvents, [{ ruleCode: "host_limits", inRangeCount: 1, openCount: 1 },
    { ruleCode: "authority_routing", inRangeCount: 0, openCount: 1 }]);
  assert.deepEqual(quality.openFriction, [newer, earlier].map(({ id, kind, ruleCode, summary, laneId, createdAt }) =>
    ({ id, kind, ruleCode, summary, laneId, createdAt })));
  assert.deepEqual(adoption.trafficDaily.map(({ day }) => day), traffic.slice(0, 14).reverse().map(({ day }) => day));
  assert.deepEqual(adoption.trafficDaily.at(-1), { day: "2026-12-02", views: 25, uniqueVisitors: 8, clones: 8, uniqueCloners: 2 });
  assert.deepEqual(adoption.socialProfiles, [{ platform: "bluesky", handle: "fixture-bluesky.example.test", label: "Example team",
    snapshotDate: "2026-12-02", followersCount: 130, postsCount: 5 }]);
});

test("Analytics compares feedback loops using half-open windows and stored event times", (t) => {
  const from = "2026-12-04T00:00:00.000Z";
  const to = "2026-12-05T00:00:00.000Z";
  let now = "2026-12-03T00:00:00.000Z";
  const store = memory(t, () => now);
  const recordDecision = (id: string, createdAt: string, decidedAt: string, authority: CreateDecisionInput["authority"] = "owner") => {
    now = createdAt;
    store.createDecision({ ...decisionInput(id), authority });
    now = decidedAt;
    store.answerDecision(id, { status: "approved", decidedBy: authority, answer: "yes" });
  };
  recordDecision("prior", now, "2026-12-03T01:00:00.000Z");
  recordDecision("current", "2026-12-03T23:30:00.000Z", from);
  recordDecision("chief-approved", "2026-12-04T01:00:00.000Z", "2026-12-04T03:00:00.000Z", "chief_pm");
  recordDecision("end", "2026-12-04T23:00:00.000Z", to);
  store.createDecision(decisionInput("pending"));
  store.createDecision({ ...decisionInput("chief-pending"), authority: "chief_pm" });

  const otherSha = "b".repeat(40);
  store.recordPilotAttempts(pilotReport({ confirmed: [
    pilotAttemptFixture(1, "2026-12-03T10:00:00.000Z"),
    pilotAttemptFixture(2, "2026-12-04T10:00:00.000Z", { headSha: otherSha }),
    pilotAttemptFixture(3, "2026-12-04T10:15:00.000Z", { headSha: otherSha }),
  ] }));
  const repository = "example/project";
  store.upsertGitHubMergedPrs([
    { repository, number: 1, mergedAt: "2026-12-03T10:45:00.000Z", headSha: pilotSha },
    { repository, number: 2, mergedAt: "2026-12-04T10:45:00.000Z", headSha: otherSha },
    { repository, number: 3, mergedAt: "2026-12-04T09:59:00.000Z", headSha: otherSha },
    { repository, number: 4, mergedAt: to, headSha: otherSha },
    { repository, number: 5, mergedAt: from, headSha: "c".repeat(40) },
  ]);

  const attempt = (dispatchedAt: string, minutes: number | null) =>
    ({ dispatchedAt, activeDurationMs: minutes === null ? null : minutes * 60_000 });
  const task = (openedAt: string, closedAt: string | null, actualWallClockMinutes: number | null,
    workerActiveMinutes: number, isPastEta = false) =>
    ({ openedAt, closedAt, actualWallClockMinutes, workerActiveMinutes, isPastEta });
  const attempts = [
    attempt("2026-12-03T12:00:00Z", 8), ...[9, 2, 0, 6, -1, null].map((minutes) => attempt(from, minutes)),
    attempt(to, 80), attempt("invalid", 80),
  ];
  const tasks = [
    task("2026-12-03T12:00:00Z", null, 10, 4),
    task("2026-12-03T23:55:00Z", from, 15, 4),
    task(from, null, 25, 8),
    task(from, null, null, 0, true),
    task(to, null, 300, 99, true),
  ];
  store.upsertSemonAnalyticsSnapshot({ endpoint: "pilot-attempts", schemaVersion: "semon-pilot-attempts/v1",
    asiSnapshot: null, generatedAt: to, fetchedAt: to, payloadJson: JSON.stringify({ attempts }) });
  store.upsertSemonAnalyticsSnapshot({ endpoint: "tasks", schemaVersion: "semon-analytics-tasks/v1",
    asiSnapshot: "1", generatedAt: to, fetchedAt: to, payloadJson: JSON.stringify({ tasks }) });

  const stats = (sampleCount: number, medianMinutes: number, p90Minutes = medianMinutes) =>
    ({ sampleCount, medianMinutes, p90Minutes });
  assert.deepEqual(store.readAnalyticsSummary({ from, to }).quality.feedbackLoops, {
    workerSession: { current: stats(4, 4, 9), prior: stats(1, 8), deltaPct: -50,
      source: "Semon pilot", cause: "50% faster than prior window (4 samples)" },
    ownerDecisionWait: { current: stats(1, 30), prior: stats(1, 60), deltaPct: -50,
      source: "Ostrom decisions", cause: "50% faster than prior window (1 sample)", openCount: 1 },
    taskTurnaround: { current: stats(2, 20, 25), prior: stats(1, 10), deltaPct: 100,
      source: "Semon tasks", cause: "100% slower than prior window (2 samples)", workerActiveMedianMinutes: 6, pastEtaCount: 2 },
    dispatchToMerge: { current: stats(1, 45), prior: stats(1, 45), deltaPct: 0,
      source: "GitHub + pilot", cause: "Unchanged vs prior window (1 sample)" },
  });
});

test("Analytics reports empty feedback windows and tolerates absent or malformed Semon snapshots", (t) => {
  const store = memory(t);
  const options = { from: "2026-11-26", to: "2026-11-27" };
  const read = () => store.readAnalyticsSummary(options).quality.feedbackLoops;
  const empty = read();
  for (const loop of Object.values(empty)) {
    assert.deepEqual(loop.current, { sampleCount: 0, medianMinutes: null, p90Minutes: null });
    assert.deepEqual(loop.prior, loop.current);
    assert.equal(loop.deltaPct, null);
    assert.equal(loop.cause, "No timed samples in window");
  }
  const generatedAt = "2026-11-27T00:00:00.000Z";
  store.upsertSemonAnalyticsSnapshot({ endpoint: "pilot-attempts", schemaVersion: "semon-pilot-attempts/v1",
    asiSnapshot: null, generatedAt, fetchedAt: generatedAt, payloadJson: "{broken" });
  store.upsertSemonAnalyticsSnapshot({ endpoint: "tasks", schemaVersion: "semon-analytics-tasks/v1",
    asiSnapshot: "1", generatedAt, fetchedAt: generatedAt, payloadJson: '{"tasks":[null,"unexpected"]}' });
  assert.deepEqual(read(), empty);
  store.upsertSemonAnalyticsSnapshot({ endpoint: "pilot-attempts", schemaVersion: "semon-pilot-attempts/v1",
    asiSnapshot: null, generatedAt, fetchedAt: generatedAt, payloadJson: JSON.stringify({ attempts: [
      { dispatchedAt: "2026-11-26T12:00:00Z", activeDurationMs: 90_630 },
      { dispatchedAt: "2026-11-25T12:00:00Z", activeDurationMs: 0 },
    ] }) });
  assert.deepEqual(read().workerSession, {
    current: { sampleCount: 1, medianMinutes: 1.51, p90Minutes: 1.51 },
    prior: { sampleCount: 1, medianMinutes: 0, p90Minutes: 0 },
    deltaPct: null, source: "Semon pilot", cause: "1 sample in window, no prior baseline",
  });
});

test("windowed Factory KPIs use half-open timestamps and retain hourly source coverage", (t) => {
  let now = "2026-11-30T07:00:00.000Z";
  const store = memory(t, () => now);
  const lane = laneWithOwner(store, "build", "environment/thread-owner");
  store.setGoalAsOwner(lane.slug, "thread-owner", { ...ownerGoalInput, weekStart: "2026-11-30" });
  const repository = "example/project";
  const check = { headSha: "a", isDraft: false, totalChecks: 2 } as const;
  store.recordGitHubPrCheck(repository, 4, { ...check, rollupState: "failure", failedChecks: 1 });
  now = "2026-11-30T08:00:00.000Z";
  store.upsertGitHubMergedPrs([
    { repository, number: 1, mergedAt: now },
    { repository, number: 2, mergedAt: "2026-11-30T10:00:00Z" },
    { repository, number: 3, mergedAt: "2026-11-30T07:59:59.999Z" },
  ]);
  store.recordGitHubPrCheck(repository, 1, { ...check, rollupState: "success", failedChecks: 0, mergedChecked: true });
  store.recordGitHubPrCheck(repository, 5, { ...check, rollupState: "failure", failedChecks: 1 });
  store.createDecision(decisionInput("in-window"));
  store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Owner alert" });
  now = "2026-11-30T09:10:00.000Z";
  store.completeGoalAsOwner(lane.slug, "thread-owner");
  now = "2026-11-30T10:00:00.000Z";
  store.createDecision(decisionInput("at-end"));
  store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Next window" });
  const from = "2026-11-30T08:00:00Z";
  const to = now;
  const options = { from, to };
  const zero = { typedMessages: 0, cardAnswers: 0, secretPrompts: 0, secretSaved: 0 };
  const input = { hostId: "east", coverageStartAt: from, days: [{ day: "2026-11-30", ...zero, typedMessages: 4 }] };
  assert.throws(() => store.upsertOwnerInteractionRollup({
    ...input, hours: [{ hourUtc: "2026-02-30T11", ...zero }],
  }), PlatformValidationError);
  assert.deepEqual(store.readOwnerInteractionSummary().sources, []);
  store.upsertOwnerInteractionRollup(input);
  const missing = store.readFactoryMetricsForRange(options);
  assert.equal(missing.hourlyAvailable, false);
  assert.equal(missing.ownerInteractionsPerUnit.value, null);
  assert(missing.series.every(({ ownerInteractions }) => ownerInteractions === null));

  store.upsertOwnerInteractionRollup({ ...input, hours: [
    { hourUtc: "2026-11-30T08", typedMessages: 4, cardAnswers: 2, secretPrompts: 1, secretSaved: 1 },
    { hourUtc: "2026-11-30T09", ...zero },
  ] });
  store.upsertOwnerInteractionRollup(input);
  const metrics = store.readFactoryMetricsForRange(options);
  assert.equal(metrics.hourlyAvailable, true);
  assert.equal(metrics.s5BaselinePerBucket, null);
  assert.equal(store.readFactoryMetricsForRange(options, undefined, { perDay: 53, label: "Nov", source: null }).s5BaselinePerBucket, 2.2);
  assert.deepEqual(metrics.series, [
    { bucket: "2026-11-30T08", label: "11-30 08:00", partial: false, mergedPrs: 1, completedGoals: 0,
      pricedUsd: null, spendObservedAt: null, pricedSteps: null, unpricedSteps: null, costPerGoalDone: null, costPerMergedPr: null,
      typedMessages: 4, cardAnswers: 2, cardPrompts: 2, secretPrompts: 1, secretSaved: 1, decisionPrompts: 3, ownerInteractions: 7 },
    { bucket: "2026-11-30T09", label: "11-30 09:00", partial: false, mergedPrs: 0, completedGoals: 1,
      pricedUsd: null, spendObservedAt: null, pricedSteps: null, unpricedSteps: null, costPerGoalDone: null, costPerMergedPr: null,
      ...zero, cardPrompts: 0, decisionPrompts: 0, ownerInteractions: 0 },
  ]);
  assert.equal(metrics.ownerInteractionsPerUnit.value, 7);
  assert.equal(metrics.ownerInteractionsPerUnit.ownerResponses, 7);
  assert.deepEqual(metrics.weeklyGoalsHit, { completed: 1, total: 1, rate: 1 });
  assert.equal(metrics.goalCycleTime.sampleSize, 1);
  assert.equal(metrics.goalCycleTime.medianHours, 13 / 6);
  assert.deepEqual(metrics.ciFailureRate, { totalPrs: 2, observedPrs: 2, failedPrs: 1, twoFailureStops: 0, coverage: 1, rate: 0.5 });
  assert.deepEqual(metrics.ownerEscalationsPerOutput, {
    ownerPrompts: 3, ownerDecisions: 1, ownerPageAlerts: 1, totalEscalations: 5, value: 5,
  });
  assert.deepEqual(metrics.ciVerifiedMergeRate, { verifiedMergedPrs: 1, observedMergedPrs: 1, totalMergedPrs: 1,
    coverage: 1, rate: 1, windowDays: 1 / 12 });
  const grouped = store.readFactoryMetricsForRange({ ...options, granularity: "day" });
  assert.equal(grouped.series.length, 1);
  assert.equal(grouped.series[0]?.ownerInteractions, 7);
  assert.equal(grouped.ownerInteractionsPerUnit.value, 7);

  const goalsOnly = store.readFactoryMetricsForRange({ from: "2026-11-30T09:00:00Z", to });
  assert.equal(goalsOnly.ownerInteractionsPerUnit.completedGoals, 1);
  assert.equal(goalsOnly.ownerInteractionsPerUnit.interactionsPerGoalDone, 0);
  assert.equal(goalsOnly.ownerInteractionsPerUnit.interactionsPerMergedPr, null);
  assert.equal(goalsOnly.ownerInteractionsPerUnit.missingReason, "No merged PRs in this range");
  assert.equal(goalsOnly.ownerEscalationsPerOutput.value, null);

  store.upsertOwnerInteractionRollup({ hostId: "west", days: [], hours: [{ hourUtc: "2026-11-30T08", ...zero }] });
  const partial = store.readFactoryMetricsForRange(options);
  assert.equal(partial.hourlyAvailable, false);
  assert.deepEqual(partial.series.map(({ ownerInteractions }) => ownerInteractions), [7, null]);
  assert.equal(partial.ownerEscalationsPerOutput.value, 5);
  const clipped = store.readFactoryMetricsForRange({ from: "2026-11-30T08:30:00Z", to });
  assert.equal(clipped.series[0]?.ownerInteractions, null);
  assert.equal(clipped.series[0]?.mergedPrs, 0);
});

test("Today compares completed local hours and a lagging host does not erase observed interactions", (t) => {
  let now = "2026-12-03T07:56:00.000Z";
  const store = memory(t, () => now);
  const zero = { typedMessages: 0, cardAnswers: 0, secretPrompts: 0, secretSaved: 0 };
  const hours = (host: string, current: boolean) => ["2026-12-02T06", "2026-12-02T07", "2026-12-03T06", "2026-12-03T07",
    ...(current ? ["2026-12-03T08"] : [])].map((hourUtc) => ({ hourUtc, ...zero,
    typedMessages: hourUtc === "2026-12-03T07" ? 2 : 1, cardAnswers: host === "a" ? 1 : 0 }));
  store.upsertOwnerInteractionRollup({ hostId: "a", coverageStartAt: "2026-12-02T00:00:00Z", days: [], hours: hours("a", false) });
  now = "2026-12-03T08:20:00.000Z";
  for (const host of ["b", "c"]) store.upsertOwnerInteractionRollup({ hostId: host,
    coverageStartAt: "2026-12-02T00:00:00Z", days: [], hours: hours(host, true) });
  store.upsertGitHubMergedPrs([{ repository: "org/one", number: 1, mergedAt: "2026-12-03T07:10:00Z" },
    { repository: "org/one", number: 2, mergedAt: "2026-12-02T07:10:00Z" }]);

  const rolling = store.readFactoryMetricsForRange({ range: "24h" });
  assert.equal(rolling.hourlyAvailable, false);
  assert.equal(rolling.series.at(-1)?.ownerInteractions, null);
  assert.equal(rolling.ownerInteractionsPerUnit.value !== null, true);
  assert.equal(rolling.ownerInteractionsPerUnit.decisionPrompts !== null, true);

  const today = store.readFactoryMetricsForRange({ range: "today", tz: "Asia/Shanghai" });
  assert.equal(today.from, "2026-12-02T16:00:00.000Z");
  assert.equal(today.to, "2026-12-03T09:00:00.000Z");
  assert.equal(today.granularity, "hour");
  assert.equal(today.series.length, 17);
  assert.equal(today.series.at(-1)?.partial, true);
  assert.equal(today.ownerInteractionsPerUnit.value !== null, true);
  const spend: SpendRollup = { scopeKind: "team", scopeId: null, period: "daily", source: "semon", ...spendWindow("daily", now),
    observedAt: now, sessionCount: 1, unpricedCount: 0, incompleteCount: 0, usdEst: 32, sourceReportedUsd: null,
    billedUsd: null, preferredUsd: 32, coverage: "partial", snapshotId: null, asOf: null,
    buckets: ["2026-12-01T16:00:00Z", "2026-12-02T16:00:00Z"].flatMap((start) =>
      utcHours(start, new Date(Date.parse(start) + 17 * 3_600_000).toISOString()).map((bucket): SpendBucketRollup => ({
        bucket, granularity: "hour", source: "semon", pricedUsd: 1, pricedSteps: 1, unpricedSteps: 0, observedAt: now }))) };
  store.upsertSpendRollup(spend);
  const summary = store.readAnalyticsSummary({ range: "today", tz: "Asia/Shanghai" });
  assert.equal(summary.delivery.priorRange?.from, "2026-12-01T16:00:00.000Z");
  assert.equal(summary.delivery.priorRange?.to, "2026-12-02T08:20:00.000Z");
  assert.equal(summary.delivery.priorRange?.series.length, today.series.length);
  assert.equal(summary.delivery.completeDelta?.comparisonBasis, "same_time_yesterday");
  assert.equal(summary.delivery.completeDelta?.completeHours, 16);
  assert.equal(summary.cost.completeDelta?.comparisonBasis, "same_time_yesterday");
  assert.equal(summary.cost.completeDelta?.completeHours, 16);
  assert.equal(summary.cost.completeDelta?.pricedUsd, 16);
  assert.equal(summary.cost.completeDelta?.priorPricedUsd, 16);
  assert.deepEqual(summary.delivery.mergedPrsByRepo, [{ repository: "org/one", current: 1, prior: 1 }]);
  const localDays = store.readFactoryMetricsForRange({ range: "7d", tz: "Asia/Shanghai" });
  assert.equal(localDays.series.at(-1)?.ownerInteractions !== null, true);
  assert.equal(localDays.ownerInteractionsPerUnit.decisionPrompts !== null, true);
});

test("Today cost ratios and repository counts use the clipped prior local day", async (t) => {
  const cases = [
    ["Asia/Shanghai", "2026-12-07T18:30:00Z", "2026-12-07T16:00:00Z", "2026-12-06T16:00:00Z", "2026-12-06T18:30:00Z", 1],
    ["America/Los_Angeles", "2026-12-08T04:30:00Z", "2026-12-07T08:00:00Z", "2026-12-06T08:00:00Z", "2026-12-07T04:30:00Z", 1],
    // The 25-hour Sunday clips the comparison at midnight, which includes the boundary goal in Sunday.
    ["America/Los_Angeles", "2026-11-02T07:30:00Z", "2026-11-01T07:00:00Z", "2026-10-31T07:00:00Z", "2026-11-01T07:00:00Z", 2],
    ["UTC", "2026-12-08T04:30:00Z", "2026-12-08T00:00:00Z", "2026-12-07T00:00:00Z", "2026-12-07T04:30:00Z", 1],
  ] as const;
  for (const [tz, at, start, priorStart, priorEnd, completedGoals] of cases) await t.test(`${tz} at ${at}`, (t) => {
    let now: string = priorStart;
    const store = memory(t, () => now);
    for (const [name, addedAt] of [["before", priorStart], ["boundary", priorEnd], ["current", at]] as const) {
      now = addedAt;
      const lane = store.createLane({ slug: name, name });
      const id = `goal-${name}`;
      store.setGoal({ id, laneId: lane.id, statement: "Finish a goal", metricName: "Goals", metricTarget: 1 });
      const completed = store.completeGoal(lane.id);
      assert.equal(completed.id, id);
      assert.equal(completed.completedAt, new Date(addedAt).toISOString());
      store.upsertGitHubMergedPrs([{ repository: `org/${name}`, number: 1, mergedAt: addedAt }]);
    }
    const options = { range: "today", ...(tz === "UTC" ? {} : { tz }) };
    const day = calendarZone(tz).day(Date.parse(at));
    const fixture = semonSpendV2Fixture(at, { range: "today", granularity: "hour", tz, windowDay: day, todayUsd: 17 });
    const end = new Date(Date.parse(at) + 1).toISOString();
    const [priced, partial] = fixture.window.buckets;
    const window = { ...fixture.window, start, end, as_of: end, buckets: [
      { ...priced!, bucket: `${start.slice(0, 13)}:00Z` },
      { ...partial!, bucket: `${at.slice(0, 13)}:00Z` },
    ] };
    assert.equal(window.start, start);
    assert.equal(window.end, end);
    assert.equal("start" in window.prior_comparable, false);
    assert.equal("end" in window.prior_comparable, false);
    const report = parseSemonSpendV2({ ...fixture, window });
    const summary = store.readAnalyticsSummary(options, at, { today: report, requested: report });
    const prior = summary.delivery.priorRange;
    assert(prior);
    assert.equal(summary.from, new Date(start).toISOString());
    assert.equal(prior.from, new Date(priorStart).toISOString());
    assert.equal(prior.to, new Date(priorEnd).toISOString());
    assert.equal(prior.series.reduce((sum, bucket) => sum + bucket.mergedPrs, 0), 1);
    assert.equal(prior.series.reduce((sum, bucket) => sum + bucket.completedGoals, 0), 1);
    assert.equal(summary.cost.todayBreakdown?.total.exactUsd, 4);
    assert.equal(summary.delivery.currentRange?.countedThrough, end);
    assert.equal(summary.delivery.currentRange?.ownerInteractionsPerUnit.completedGoals, completedGoals);
    assert.deepEqual(summary.cost.todayCompare, { currentUsd: 5, priorUsd: 4, mode: "same_time_yesterday" });
    const delta = summary.cost.completeDelta;
    assert(delta);
    assert.equal(delta.pricedUsd, 5);
    assert.equal(delta.completedGoals, completedGoals);
    assert.equal(delta.costPerGoalDone, 5 / completedGoals);
    assert.equal(delta.priorPricedUsd, 4);
    assert.equal(delta.priorCostPerMergedPr, null);
    assert.equal(delta.priorCostPerGoalDone, null);
    assert.equal(delta.priorCompletedGoals, null);
    assert.equal(delta.priorMergedPrs, 1);
    assert.equal(summary.delivery.mergedPrsByRepo.find(({ repository }) => repository === "org/before")?.prior, 1);
    assert.equal(summary.delivery.mergedPrsByRepo.find(({ repository }) => repository === "org/boundary")?.prior ?? 0, 0);
    assert.equal(summary.series?.[0]?.completedGoals, completedGoals - 1);
    assert.equal(summary.series?.at(-1)?.completedGoals, 1);
    const earlier = parseSemonSpendV2({ ...fixture, window: { ...window,
      end: new Date(Date.parse(at) - 60_000).toISOString() } });
    const unmatched = store.readAnalyticsSummary(options, at, { today: earlier, requested: earlier });
    assert.equal(unmatched.spend.completedGoals, completedGoals);
    assert.equal(unmatched.spend.costPerGoalDone, null);
    assert.equal(unmatched.spend.goalCostWindowUnverified, true);
    assert.equal(unmatched.cost.completeDelta?.costPerGoalDone, null);
  });
});

test("Today projects metered prior hours and distinguishes empty hours from unpriced usage", (t) => {
  const now = "2026-12-03T03:30:00Z";
  const store = memory(t, () => now);
  const base = semonSpendV2Fixture(now, { range: "today", granularity: "hour" });
  const amount = { ...base.window.current, exact_usd: 0, metered_exact_usd: 0, metered_exact_plus_proxy_usd: 0,
    exact_plus_proxy_usd: 0, antigravity_list_usd: 0, total_tokens: 0, priced_steps: 0, unpriced_tokens: 0, unpriced_steps: 0 };
  const hours = [
    { bucket: "2026-12-02T00", ...amount, exact_usd: 1, metered_exact_usd: 1, metered_exact_plus_proxy_usd: 2,
      exact_plus_proxy_usd: 2, total_tokens: 10, priced_steps: 1 },
    { bucket: "2026-12-02T01", ...amount, total_tokens: 10, priced_steps: 1 },
    { bucket: "2026-12-02T02", ...amount, total_tokens: 8, unpriced_steps: 2, unpriced_tokens: 8 },
    { bucket: "2026-12-02T03", ...amount, exact_usd: 2, metered_exact_usd: 2, metered_exact_plus_proxy_usd: 3,
      exact_plus_proxy_usd: 3, total_tokens: 10, priced_steps: 1 },
  ];
  const report = parseSemonSpendV2({ ...base, buckets: { ...base.buckets, hourly_48h: hours },
    window: { ...base.window, buckets: [{ ...base.window.buckets[0]!, bucket: "2026-12-03T00:00Z" }] } });
  const emptyHistory = { ...report, buckets: { ...report.buckets, hourly_48h: [] } };
  for (const bundle of [
    { requested: report, today: emptyHistory }, { requested: emptyHistory, today: report }, { requested: null, today: report },
  ]) {
    const { series, delivery, cost } = store.readAnalyticsSummary({ range: "today" }, now, bundle);
    // The positive $3 history row covers a whole hour, but the prior window clips it at 03:30.
    assert.deepEqual(delivery.priorRange?.series.map(({ pricedUsd }) => pricedUsd), [2, 0, null, null]);
    assert.equal(delivery.priorRange?.series.at(-1)?.partial, true);
    const current = series?.[0]?.pricedUsd;
    const previous = delivery.priorRange?.series[0]?.pricedUsd;
    assert.equal(current, 4);
    assert.equal(previous, 2);
    assert.equal(current! / previous! - 1, 1);
    assert.equal(cost.completeDelta?.comparisonBasis, "same_time_yesterday");
    assert.equal(cost.completeDelta?.priorPricedUsd, 4);
  }
  report.buckets.hourly_48h[3] = { ...report.buckets.hourly_48h[3]!, ...amount, total_tokens: 10, priced_steps: 1 };
  const clipped = store.readAnalyticsSummary({ range: "today" }, now, { requested: report, today: report });
  assert.equal(clipped.delivery.priorRange?.series.at(-1)?.pricedUsd, null);
});

test("a host synced at 07:56 keeps the 08 hour out of hourly owner totals", (t) => {
  let now = "2026-12-04T07:56:00.000Z";
  const store = memory(t, () => now);
  const zero = { cardAnswers: 0, secretPrompts: 0, secretSaved: 0 };
  store.upsertOwnerInteractionRollup({ hostId: "late", coverageStartAt: "2026-12-04T07:00:00Z", days: [],
    hours: [{ hourUtc: "2026-12-04T07", typedMessages: 3, ...zero }] });
  now = "2026-12-04T08:23:00.000Z";
  for (const hostId of ["east", "west"]) store.upsertOwnerInteractionRollup({ hostId,
    coverageStartAt: "2026-12-04T07:00:00Z", days: [], hours: [
      { hourUtc: "2026-12-04T07", typedMessages: 2, ...zero },
      { hourUtc: "2026-12-04T08", typedMessages: 9, ...zero },
    ] });
  const result = store.readFactoryMetricsForRange({ from: "2026-12-04T07:00:00Z", to: "2026-12-04T09:00:00Z" });
  assert.equal(result.hourlyAvailable, false);
  assert.deepEqual(result.series.map(({ ownerInteractions }) => ownerInteractions), [7, null]);
  assert.equal(result.ownerInteractionsPerUnit.ownerInteractions, 7);
  assert.equal(result.ownerInteractionsPerUnit.decisionPrompts, 0);
  assert.equal(result.ownerInteractionsPerUnit.observedDays, 0.04);
  assert.equal(result.ownerInteractionsPerUnit.observedThroughAt, "2026-12-04T08:00:00.000Z");
  const local = store.readFactoryMetricsForRange({ range: "7d", tz: "Asia/Shanghai" });
  assert.equal(local.ownerInteractionsPerUnit.observedThroughAt, "2026-12-04T08:00:00.000Z");
  assert.equal(local.ownerInteractionsPerUnit.ownerInteractions, 7);
});

test("daily Factory interaction rates use only measured time after collection begins", (t) => {
  const store = memory(t, () => "2026-11-30T12:00:00.000Z");
  const range = { from: "2026-11-27", to: "2026-11-30", granularity: "day" };
  const assertUnobserved = (options = range) => {
    const { series, ownerInteractionsPerUnit: totals, ownerEscalationsPerOutput: escalations } = store.readFactoryMetricsForRange(options);
    assert(series.every(({ ownerInteractions, decisionPrompts }) => ownerInteractions === null && decisionPrompts === null));
    assert.equal(totals.observedDays, 0);
    assert.equal(totals.ownerInteractions, null);
    assert.equal(totals.ownerResponses, null);
    assert.equal(totals.interactionsPerDay, null);
    assert.equal(totals.decisionPromptsPerDay, null);
    assert.equal(escalations.ownerPrompts, null);
  };
  assertUnobserved();
  store.upsertOwnerInteractionRollup({ hostId: "east", days: [] });
  assertUnobserved();

  const coverageStartAt = "2026-11-28T12:00:00.000Z";
  store.upsertOwnerInteractionRollup({ hostId: "east", coverageStartAt, days: [
    { day: "2026-11-28", typedMessages: 3, cardAnswers: 2, secretPrompts: 1, secretSaved: 1 },
  ] });
  assertUnobserved({ ...range, to: coverageStartAt });
  const { series, ownerInteractionsPerUnit: totals } = store.readFactoryMetricsForRange(range);
  assert.deepEqual(series.map(({ bucket, typedMessages, cardAnswers, secretPrompts, secretSaved, decisionPrompts, ownerInteractions }) =>
    [bucket, typedMessages, cardAnswers, secretPrompts, secretSaved, decisionPrompts, ownerInteractions]), [
    ["2026-11-27", null, null, null, null, null, null],
    ["2026-11-28", 3, 2, 1, 1, 3, 6],
    ["2026-11-29", 0, 0, 0, 0, 0, 0],
  ]);
  assert.equal(totals.observedDays, 1.5);
  assert.equal(totals.ownerInteractions, 6);
  assert.equal(totals.interactionsPerDay, 4);
  assert.equal(totals.decisionPromptsPerDay, 2);
});

test("hourly rollups upsert by host and hour, expire after 45 days and retain daily history", (t) => {
  let now = "2026-11-30T14:28:00.000Z";
  const store = memory(t, () => now);
  const counts = { typedMessages: 1, cardAnswers: 0, secretPrompts: 0, secretSaved: 0 };
  const days = [{ day: "2026-09-25", ...counts }];
  const current = { hourUtc: "2026-11-30T14", ...counts };
  store.upsertOwnerInteractionRollup({ hostId: "east", days, hours: [
    { hourUtc: "2026-10-16T13", ...counts }, { hourUtc: "2026-10-16T14", ...counts }, current,
  ] });
  const history = { from: "2026-10-16T13:00:00Z", to: "2026-10-16T15:00:00Z" };
  assert.deepEqual(store.readFactoryMetricsForRange(history).series.map(({ typedMessages }) => typedMessages), [null, 1]);
  assert.throws(() => store.upsertOwnerInteractionRollup({ hostId: "east", days: [], hours: [current, current] }), PlatformValidationError);
  now = "2026-11-30T15:00:00.000Z";
  store.upsertOwnerInteractionRollup({ hostId: "east", days, hours: [{ ...current, typedMessages: 3 }] });
  assert.deepEqual(store.readFactoryMetricsForRange(history).series.map(({ typedMessages }) => typedMessages), [null, null]);
  assert.equal(store.readFactoryMetricsForRange({ range: "24h" }).series.at(-1)?.typedMessages, 3);
  assert.equal(store.readOwnerInteractionSummary().days[0]?.day, days[0]?.day);
});

test("migration 37 preserves legacy prompt counts and adds spend buckets", (t) => {
  const { store, db, path } = disk(t);
  const day = "2026-11-29";
  store.upsertOwnerInteractionRollup({ hostId: "local", coverageStartAt: `${day}T00:00:00Z`, days: [
    { day, typedMessages: 1, cardAnswers: 2, secretPrompts: 1, secretSaved: 0 },
  ] });
  dropSemonAnalyticsMigration(db);
  db.exec(`DROP TABLE spend_bucket_rollup;
    ALTER TABLE owner_interaction_rollup DROP COLUMN card_prompts;
    ALTER TABLE owner_interaction_hourly DROP COLUMN card_prompts;
    DELETE FROM platform_schema_version WHERE version >= 37`);
  const upgraded = PlatformStore.open(path, { now: () => "2026-11-30T00:00:00Z" });
  t.after(() => upgraded.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.equal(db.prepare("SELECT card_prompts FROM owner_interaction_rollup").get()?.["card_prompts"], null);
  assert.equal(upgraded.readFactoryMetricsForRange({ from: day, to: "2026-11-30", granularity: "day" }).series[0]?.decisionPrompts, 3);
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'spend_bucket_rollup'").get()?.["strict"], 1);
  upgraded.upsertOwnerInteractionRollup({ hostId: "local", coverageStartAt: `${day}T00:00:00Z`, days: [
    { day, typedMessages: 1, cardAnswers: 2, cardPrompts: 5, secretPrompts: 1, secretSaved: 0 },
  ] });
  assert.equal(upgraded.readFactoryMetricsForRange({ from: day, to: "2026-11-30", granularity: "day" }).series[0]?.decisionPrompts, 6);
});

test("Factory spend uses UTC buckets, step coverage and separate delivery counts", (t) => {
  const now = "2026-12-03T12:00:00Z";
  const store = memory(t, () => now);
  const observedAt = now;
  const rollup: SpendRollup = {
    scopeKind: "team", scopeId: null, period: "daily", source: "semon", ...spendWindow("daily", now),
    observedAt, sessionCount: 1, unpricedCount: 3, incompleteCount: 3,
    usdEst: 8, sourceReportedUsd: null, billedUsd: null, preferredUsd: 8, coverage: "partial", snapshotId: null, asOf: null,
  };
  const bucket = (day: string, pricedSteps: number, unpricedSteps: number, pricedUsd: number | null) =>
    ({ granularity: "day" as const, bucket: day, source: "semon" as const, pricedSteps, unpricedSteps, pricedUsd, observedAt });
  store.upsertSpendRollup({ ...rollup, buckets: [bucket("2026-12-01", 2, 1, 8), bucket("2026-12-02", 0, 2, null)] });
  store.upsertGitHubMergedPrs([{ repository: "fixture/example", number: 1, mergedAt: "2026-12-01T12:00:00Z" }]);
  const result = store.readFactoryMetricsForRange({ from: "2026-12-01", to: "2026-12-04" });
  assert.deepEqual(result.series.map(({ pricedUsd, pricedSteps, unpricedSteps, costPerMergedPr }) =>
    [pricedUsd, pricedSteps, unpricedSteps, costPerMergedPr]), [[8, 2, 1, 8], [null, 0, 2, null], [null, null, null, null]]);
  assert.deepEqual(result.spend, { rollupPaused: true, observedAt: new Date(observedAt).toISOString(), todayObservedAt: null, pricedUsd: 8, pricedSteps: 2, unpricedSteps: 3, unpricedShare: 3 / 5,
    completedGoals: 0, mergedPrs: 1, costPerGoalDone: null, costPerMergedPr: 8, bucketsWithSpend: 2, bucketsMissingSpend: 1, partialBackfill: true,
    missingReason: "No goals done in this range · not measured yet: Ostrom measuring by 2026-12-08", missingSince: null });
  const unpriced = store.readFactoryMetricsForRange({ from: "2026-12-02", to: "2026-12-03", granularity: "day" });
  assert.equal(unpriced.spend.pricedUsd, null);
  assert.equal(unpriced.spend.costPerMergedPr, null);
  assert.equal(unpriced.spend.costPerGoalDone, null);
  assert.equal(unpriced.spend.missingReason, "Unavailable");
  assert.equal(unpriced.spend.observedAt, null);
  assert.equal(unpriced.spend.todayObservedAt, null);
  assert.equal(unpriced.spend.unpricedShare, 1);
  assert.equal(unpriced.spend.partialBackfill, false);
  store.upsertSpendRollup({ ...rollup, buckets: [bucket("2026-12-03", 1, 0, 4)] });
  const pricedWithoutDelivery = store.readFactoryMetricsForRange({ from: "2026-12-03", to: "2026-12-04", granularity: "day" });
  assert.equal(pricedWithoutDelivery.series[0]?.pricedUsd, 4);
  assert.equal(pricedWithoutDelivery.spend.todayObservedAt, new Date(observedAt).toISOString());
  assert.equal(pricedWithoutDelivery.series[0]?.costPerMergedPr, null);
  assert.equal(pricedWithoutDelivery.spend.costPerMergedPr, null);
  assert.equal(pricedWithoutDelivery.spend.costPerGoalDone, null);
});

test("Factory reports independent goals, merged PRs and ratios on store and API responses", async (t) => {
  const day = "2026-12-03";
  const now = `${day}T12:00:00Z`;
  const store = memory(t, () => now);
  store.upsertGitHubMergedPrs(Array.from({ length: 5 }, (_, index) => ({
    repository: "fixture/project", number: index + 1, mergedAt: `${day}T10:00:00Z`,
  })));
  store.upsertOwnerInteractionRollup({ hostId: "fixture", coverageStartAt: `${day}T00:00:00Z`, days: [
    { day, typedMessages: 8, cardAnswers: 2, secretPrompts: 0, secretSaved: 0 },
  ] });
  store.upsertSpendRollup({
    scopeKind: "team", scopeId: null, period: "daily", source: "semon", ...spendWindow("daily", now),
    observedAt: now, sessionCount: 1, unpricedCount: 0, incompleteCount: 0, usdEst: 100,
    sourceReportedUsd: null, billedUsd: null, coverage: "partial", snapshotId: null, asOf: null,
    buckets: [{ bucket: day, granularity: "day", source: "semon", pricedUsd: 100, pricedSteps: 1, unpricedSteps: 0, observedAt: now }],
  });

  const options = { from: day, to: "2026-12-04", granularity: "day" };
  const noGoals = store.readFactoryMetricsForRange(options);
  assert.equal(noGoals.spend.costPerGoalDone, null);
  assert.equal(noGoals.spend.costPerMergedPr, 20);
  assert.equal(noGoals.spend.missingReason, "No goals done in this range · not measured yet: Ostrom measuring by 2026-12-08");
  assert.match(noGoals.spend.missingReason, /No goals done in this range/);
  assert.match(noGoals.spend.missingReason, /Ostrom measuring by 2026-12-08/);
  assert.equal(noGoals.series[0]?.costPerGoalDone, null);

  for (const slug of ["first", "second"]) {
    const lane = laneWithOwner(store, slug, `environment/${slug}-owner`);
    store.setGoalAsOwner(lane.slug, `${slug}-owner`, { ...ownerGoalInput, weekStart: "2026-11-30" });
    store.completeGoalAsOwner(lane.slug, `${slug}-owner`);
  }

  const removedFields = new Set(["shippedUnits", "shippedUnits7d", "costPerUnit", "interactionsPerUnit"]);
  const assertSeparated = (object: unknown): void => {
    if (object === null || typeof object !== "object") return;
    for (const [key, value] of Object.entries(object)) {
      assert(!removedFields.has(key), key);
      if (typeof value === "number" && /(?:count|goals|prs|units)(?:7d)?$/i.test(key)) assert.notEqual(value, 7, key);
      assertSeparated(value);
    }
  };
  for (const path of ["/v1/factory", `/v1/factory?${new URLSearchParams(options)}`]) {
    const { status, body } = await dispatchPlatformRequest(store, "GET", path, async (): Promise<null> => null);
    assert.equal(status, 200);
    assertSeparated(body);
    const { series, spend, ownerInteractionsPerUnit } = body as FactoryRangeMetrics;
    assert.equal(ownerInteractionsPerUnit.completedGoals, 2);
    assert.equal(ownerInteractionsPerUnit.mergedPrs, 5);
    assert.equal(ownerInteractionsPerUnit.ownerInteractions, 10);
    assert.equal(ownerInteractionsPerUnit.interactionsPerMergedPr, 2);
    assert.equal(ownerInteractionsPerUnit.interactionsPerGoalDone, 5);
    assert.equal(ownerInteractionsPerUnit.value, 2);
    assert.equal(spend.costPerGoalDone, 50);
    assert.equal(spend.costPerMergedPr, 20);
    const bucket = series.find(({ bucket }) => bucket === day);
    assert.deepEqual(
      [bucket?.completedGoals, bucket?.mergedPrs, bucket?.costPerGoalDone, bucket?.costPerMergedPr],
      [2, 5, 50, 20],
    );
  }

  const legacy = store.readFactoryMetrics();
  assertSeparated(legacy);
  assert.equal(legacy.ownerInteractionsPerUnit.completedGoals7d, 2);
  assert.equal(legacy.ownerInteractionsPerUnit.mergedPrs7d, 5);
  assert.equal(legacy.ownerInteractionsPerUnit.interactionsPerMergedPr, 2);
});

const zeroInteractions = { typedMessages: 0, cardAnswers: 0, secretPrompts: 0, secretSaved: 0 };
function utcHours(from: string, through: string) {
  const start = Date.parse(from);
  return Array.from({ length: (Date.parse(through) - start) / 3_600_000 + 1 },
    (_, index) => new Date(start + index * 3_600_000).toISOString().slice(0, 13));
}

test("Factory and dashboard use viewer calendar dates for exact events and UTC hourly interactions", (t) => {
  let now = "2026-12-01T12:00:00Z";
  const store = memory(t, () => now);
  const lane = laneWithOwner(store, "delivery", "environment/thread-owner");
  store.setGoalAsOwner(lane.slug, "thread-owner", { ...ownerGoalInput, weekStart: "2026-11-30" });
  store.upsertT3HostState({ hostId: "east", label: "East", mcpUrl: "https://t3.example/mcp",
    originNamespace: null, connectionState: "connected" });
  const repository = "fixture/project";
  now = "2026-12-03T18:00:00Z";
  store.completeGoalAsOwner(lane.slug, "thread-owner");
  store.upsertGitHubMergedPrs([
    { number: 1, repository, mergedAt: "2026-12-03T15:59:59.999Z" },
    { number: 2, repository, mergedAt: now },
  ]);
  store.recordT3Wait({ hostId: "east", threadId: "thread", requestId: "card", occurredAt: now,
    kind: "user_input", questions: [{ question: "Continue?" }] });

  assert.equal(store.readFactoryMetricsForRange({ tz: "Asia/Shanghai" }, "2026-12-03T18:01:00Z").series.at(-1)?.decisionPrompts, 1);
  const hours = utcHours("2026-11-20T00:00:00Z", now);
  store.upsertOwnerInteractionRollup({ hostId: "east", coverageStartAt: "2026-11-20T00:00:00Z",
    days: [{ day: "2026-12-03", ...zeroInteractions, typedMessages: 1 }],
    hours: hours.map((hourUtc) => ({ hourUtc, ...zeroInteractions, typedMessages: Number(hourUtc === "2026-12-03T18") })) });
  for (const [tz, lastDay, offset, merges, numbers] of [
    ["UTC", "2026-12-03", "UTC", 2, [1, 2]],
    ["Asia/Shanghai", "2026-12-04", "UTC+8", 1, [2]],
    ["America/New_York", "2026-12-03", "UTC-5", 2, [1, 2]],
  ] as const) {
    const result = store.readFactoryMetricsForRange({ tz }, now);
    const last = result.series.at(-1)!;
    assert.deepEqual([result.timeZone, result.timeZoneOffset], [tz, offset]);
    assert.deepEqual([last.bucket, last.mergedPrs, last.completedGoals, last.ownerInteractions, last.partial], [lastDay, merges, 1, 1, true]);
    const health = readPlatformHealth(store, { now, zone: calendarZone(tz) });
    assert.deepEqual(health.mergedPrsToday.map(({ number }) => number), numbers);
    assert.deepEqual(health.ownerQuestionCardsByDay.at(-1), { day: lastDay, count: 1 });
    const analytics = store.readAnalyticsSummary({ tz }, now);
    assert.deepEqual(analytics.delivery.mergedPrsByRepo, [{ repository, current: 2, prior: 0 }]);
    assert.equal(analytics.delivery.completeDelta?.completeDays, 6);
    assert.equal(analytics.delivery.completeDelta?.mergedPrs, tz === "Asia/Shanghai" ? 1 : 0);
    assert.equal(analytics.delivery.completeDelta?.completedGoals, 0);
  }
  assert.equal(store.readFactoryMetricsForRange({ tz: "Asia/Shanghai" }, now).series.at(-2)?.partial, false);
  assert.equal(store.readFactoryMetricsForRange({ tz: "UTC" }, now).series.at(-1)?.bucket, "2026-12-03");
  assert.throws(() => store.readFactoryMetricsForRange({ tz: "+08:00" }), PlatformValidationError);
});

test("local-day Analytics uses adjacent comparison windows and exact repository bounds", (t) => {
  const store = memory(t, () => "2026-12-03T18:00:00Z");
  const repository = "fixture/project";
  const tz = "Asia/Shanghai";
  const granularity = "day";
  store.upsertGitHubMergedPrs([
    { repository, number: 1, mergedAt: "2026-12-02T15:59:59.999Z" },
    { repository, number: 2, mergedAt: "2026-12-02T16:00:00Z" },
    { repository, number: 3, mergedAt: "2026-12-03T16:30:00Z" },
    { repository, number: 4, mergedAt: "2026-12-03T17:30:00Z" },
  ]);

  const oneDay = store.readAnalyticsSummary({ range: "24h", granularity, tz });
  assert.equal(oneDay.delivery.priorRange, null);
  assert.deepEqual(oneDay.delivery.mergedPrsByRepo, [{ repository, current: 2, prior: 1 }]);

  const aligned = store.readAnalyticsSummary({ from: "2026-12-04", to: "2026-12-05", granularity, tz });
  assert.equal(aligned.delivery.priorRange?.to, aligned.from);
  const partial = store.readAnalyticsSummary({ from: "2026-12-03T17:00:00Z", to: "2026-12-04T17:00:00Z", granularity, tz });
  assert.equal(partial.delivery.priorRange, null);
  assert.equal(partial.delivery.completeDelta, null);
  assert.deepEqual(partial.delivery.mergedPrsByRepo, [{ repository, current: 1, prior: 1 }]);
});

test("local-day owner questions retain fractional seconds and timezone suffixes", (t) => {
  const now = "2026-12-03T21:00:00Z";
  const store = memory(t, () => now);
  store.upsertT3HostState({ hostId: "east", label: "East", mcpUrl: "https://t3.example/mcp",
    originNamespace: null, connectionState: "connected" });
  for (const [requestId, occurredAt] of [
    ["fraction", "2026-12-03T15:30:00.123456Z"], ["offset", "2026-12-03T15:59:59.123-01:00"],
  ] as const) {
    store.recordT3Wait({ hostId: "east", threadId: "thread", requestId, occurredAt, kind: "user_input", questions: [] });
  }

  const tz = "Asia/Shanghai";
  assert.deepEqual(store.countOwnerQuestionCardsByDay(undefined, calendarZone(tz)), [
    { day: "2026-12-03", count: 1 }, { day: "2026-12-04", count: 1 },
  ]);
  const { series } = store.readFactoryMetricsForRange({ tz });
  assert.deepEqual(series.slice(-2).map(({ bucket, decisionPrompts }) => [bucket, decisionPrompts]), [
    ["2026-12-03", 1], ["2026-12-04", 1],
  ]);
});

test("local daily interactions require every retained host-hour, including 23- and 25-hour DST days", (t) => {
  for (const [day, from, to, through, count, afterOffset] of [
    ["2026-03-08", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z", "2026-03-09T03:00:00.000Z", 23, "UTC-4"],
    ["2026-11-01", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", "2026-11-02T04:00:00.000Z", 25, "UTC-5"],
  ] as const) {
    const store = memory(t, () => to);
    const tz = "America/New_York";
    const options = { from: day, to: offsetDay(day, 1), tz, granularity: "day" };
    const hours = utcHours(from, through).map((hourUtc) => ({ hourUtc, ...zeroInteractions, typedMessages: 1 }));
    const source = { coverageStartAt: from, days: [{ day, ...zeroInteractions, typedMessages: 800 }] };
    store.upsertOwnerInteractionRollup({ ...source, hostId: "east", hours });
    store.upsertOwnerInteractionRollup({ ...source, hostId: "west", hours: hours.slice(1) });
    const missing = store.readFactoryMetricsForRange(options);
    assert.deepEqual([missing.from, missing.to, missing.series[0]?.ownerInteractions], [from, to, null]);
    store.upsertOwnerInteractionRollup({ ...source, hostId: "west", hours: hours.slice(0, 1) });
    const complete = store.readFactoryMetricsForRange(options);
    assert.equal(complete.timeZoneOffset, afterOffset);
    assert.equal(complete.series[0]?.ownerInteractions, count * 2);
    assert.equal(complete.series[0]?.partial, false);
    const preset = store.readFactoryMetricsForRange({ range: "7d", tz });
    assert.equal(preset.series.length, 7);
    const prior = store.readAnalyticsSummary({ range: "7d", tz }).delivery.priorRange;
    assert.equal(prior?.series.length, 7);
    assert.equal(prior?.to, preset.from);
  }

  const store = memory(t, () => "2026-12-03T19:00:00Z");
  const day = "2026-10-05";
  store.upsertOwnerInteractionRollup({ hostId: "east", coverageStartAt: "2026-10-01T00:00:00Z",
    days: [{ day, ...zeroInteractions, typedMessages: 7 }],
    hours: [{ hourUtc: `${day}T18`, ...zeroInteractions, typedMessages: 7 }] });
  const range = { from: day, to: offsetDay(day, 1), granularity: "day" };
  assert.equal(store.readFactoryMetricsForRange(range).series[0]?.ownerInteractions, 7);
  assert.equal(store.readFactoryMetricsForRange({ ...range, tz: "Asia/Shanghai" }).series[0]?.ownerInteractions, null);
});

test("local spend uses a single series for full hourly coverage and otherwise uses separate UTC days", (t) => {
  const now = "2026-12-03T18:59:00Z";
  const store = memory(t, () => now);
  const rollup: SpendRollup = { scopeKind: "team", scopeId: null, period: "daily", source: "semon", ...spendWindow("daily", now),
    observedAt: now, sessionCount: 1, unpricedCount: 0, incompleteCount: 0, usdEst: 50, sourceReportedUsd: null,
    billedUsd: null, preferredUsd: 50, coverage: "partial", snapshotId: null, asOf: null };
  const bucket = (key: string, granularity: "hour" | "day", pricedUsd: number): SpendBucketRollup => ({
    granularity, bucket: key, source: "semon", pricedSteps: 1, unpricedSteps: 0, pricedUsd, observedAt: now,
  });
  const hours = utcHours("2026-12-02T16:00:00Z", "2026-12-03T18:00:00Z").map((key) => bucket(key, "hour", 1));
  store.upsertSpendRollup({ ...rollup, buckets: [bucket("2026-12-03", "day", 50), ...hours.slice(1)] });
  store.upsertGitHubMergedPrs([{ number: 1, repository: "fixture/project", mergedAt: "2026-12-03T18:00:00Z" }]);
  const options = { from: "2026-12-03", to: "2026-12-05", granularity: "day", tz: "Asia/Shanghai" };
  const fallback = store.readFactoryMetricsForRange(options);
  assert.equal(fallback.spendTimeZone, "UTC");
  const sevenDays = store.readFactoryMetricsForRange({ range: "7d", tz: "Asia/Shanghai" });
  const today = store.readFactoryMetricsForRange({ range: "today", tz: "Asia/Shanghai" });
  assert.equal(sevenDays.todayPricedUsd, today.todayPricedUsd);
  assert.equal(sevenDays.todayTimeZone, "Asia/Shanghai");
  assert.equal(today.todayTimeZone, "Asia/Shanghai");
  assert(fallback.series.every(({ pricedUsd, costPerMergedPr }) => pricedUsd === null && costPerMergedPr === null));
  const priced = fallback.spendSeries?.find(({ pricedUsd }) => pricedUsd !== null);
  assert.deepEqual(
    [priced?.bucket, priced?.pricedUsd, priced?.mergedPrs, priced?.completedGoals, priced?.costPerMergedPr, priced?.costPerGoalDone],
    ["2026-12-03", 50, 1, 0, 50, null],
  );
  assert.equal(fallback.spend.pricedUsd, 50);

  store.upsertSpendRollup({ ...rollup, buckets: hours.slice(0, 1) });
  const local = store.readFactoryMetricsForRange(options);
  assert.equal(local.spendTimeZone, "Asia/Shanghai");
  assert.equal(local.spendSeries, undefined);
  assert.deepEqual(local.series.map(({ bucket, pricedUsd, costPerMergedPr }) =>
    [bucket, pricedUsd, costPerMergedPr]), [["2026-12-03", 24, null], ["2026-12-04", 3, 3]]);
  assert.equal(store.readAnalyticsSummary(options).spendTimeZone, "Asia/Shanghai");
  const hourly = store.readFactoryMetricsForRange({ range: "24h", tz: "Asia/Shanghai" });
  assert.equal(hourly.spendTimeZone, "Asia/Shanghai");
  assert.deepEqual(hourly.series.slice(-1).map(({ bucket, label, pricedUsd }) =>
    [bucket, label, pricedUsd]), [["2026-12-03T18", "12-04 02:00", 1]]);
});

test("Shanghai Cost compares paired UTC spend days and matching completed hours when available", (t) => {
  const now = "2026-12-04T03:30:00Z";
  const store = memory(t, () => now);
  const rollup: SpendRollup = { scopeKind: "team", scopeId: null, period: "daily", source: "semon", ...spendWindow("daily", now),
    observedAt: now, sessionCount: 1, unpricedCount: 0, incompleteCount: 0, usdEst: 50, sourceReportedUsd: null,
    billedUsd: null, coverage: "partial", snapshotId: null, asOf: null };
  const bucket = (key: string, granularity: "hour" | "day", pricedUsd: number, pricedSteps = 1, unpricedSteps = 0): SpendBucketRollup => ({
    granularity, bucket: key, source: "semon", pricedSteps, unpricedSteps, pricedUsd, observedAt: now,
  });
  store.upsertGitHubMergedPrs(["2026-11-26T18:00:00Z", "2026-12-03T02:00:00Z", "2026-12-03T18:00:00Z"]
    .map((mergedAt, index) => ({ repository: "org/cost", number: index + 1, mergedAt })));
  store.upsertSpendRollup({ ...rollup, buckets: [
    bucket("2026-11-20", "day", 900), bucket("2026-11-26", "day", 20, 1, 1), bucket("2026-11-27", "day", 800),
    bucket("2026-11-29", "day", 700), bucket("2026-12-03", "day", 30, 3, 1), bucket("2026-12-04", "day", 12),
    ...utcHours("2026-12-03T00:00:00Z", "2026-12-03T02:00:00Z").map((key) => bucket(key, "hour", 4)),
    bucket("2026-12-04T00", "hour", 2), bucket("2026-12-04T02", "hour", 2),
    bucket("2026-12-04T03", "hour", 99), bucket("2026-12-03T03", "hour", 999),
  ] });
  const options = { tz: "Asia/Shanghai" };
  const { cost, spendTimeZone } = store.readAnalyticsSummary(options);
  assert.equal(spendTimeZone, "UTC");
  assert.deepEqual(cost.completeDelta, { completeDays: 1, pricedUsd: 30, priorPricedUsd: 20,
    completedGoals: 0, priorCompletedGoals: 0, mergedPrs: 2, priorMergedPrs: 1,
    costPerGoalDone: null, costPerMergedPr: 15, priorCostPerGoalDone: null, priorCostPerMergedPr: 20, pricedShare: 0.75, priorPricedShare: 0.5 });
  assert.deepEqual(cost.todayCompare, { currentUsd: 12, priorUsd: 30, mode: "yesterday" });

  store.upsertSpendRollup({ ...rollup, buckets: [bucket("2026-12-04T00", "hour", 2), bucket("2026-12-04T01", "hour", 2), bucket("2026-12-04T02", "hour", 2), bucket("2026-12-04T03", "hour", 99)] });
  const sevenDays = store.readFactoryMetricsForRange({ range: "7d", tz: "Asia/Shanghai" });
  const today = store.readFactoryMetricsForRange({ range: "today", tz: "Asia/Shanghai" });
  assert.equal(sevenDays.todayPricedUsd, 105);
  assert.equal(today.todayPricedUsd, 105);
  assert.equal(sevenDays.todayTimeZone, "Asia/Shanghai");
  assert.equal(today.todayTimeZone, "Asia/Shanghai");
  assert.deepEqual(store.readAnalyticsSummary(options).cost.todayCompare,
    { currentUsd: 12, priorUsd: 30, mode: "yesterday" });

  // Full hours for just the current range leave the prior range on UTC daily rollups.
  store.upsertSpendRollup({ ...rollup, buckets: utcHours("2026-11-27T16:00:00Z", "2026-12-04T03:00:00Z")
    .map((key) => bucket(key, "hour", 1)) });
  const mixed = store.readAnalyticsSummary(options);
  assert.equal(mixed.spendTimeZone, "Asia/Shanghai");
  assert.equal(mixed.delivery.priorRange?.spendTimeZone, "UTC");
  assert.deepEqual(mixed.cost.completeDelta, cost.completeDelta);

  store.upsertSpendRollup({ ...rollup, buckets: utcHours("2026-11-20T16:00:00Z", "2026-11-27T15:00:00Z")
    .map((key) => bucket(key, "hour", 2)) });
  const local = store.readAnalyticsSummary(options);
  assert.equal(local.delivery.priorRange?.spendTimeZone, "Asia/Shanghai");
  assert.deepEqual(local.cost.completeDelta, { completeDays: 6, pricedUsd: 144, priorPricedUsd: 288,
    completedGoals: 0, priorCompletedGoals: 0, mergedPrs: 1, priorMergedPrs: 0,
    costPerGoalDone: null, costPerMergedPr: 144, priorCostPerGoalDone: null, priorCostPerMergedPr: null, pricedShare: 1, priorPricedShare: 1 });
  assert.deepEqual(local.cost.todayCompare, { currentUsd: 11, priorUsd: 11, mode: "same_time_yesterday" });
});

test("today spend falls back to the UTC daily bucket when local hourly spend is absent", (t) => {
  const now = "2026-12-04T03:30:00Z";
  const store = memory(t, () => now);
  const rollup: SpendRollup = { scopeKind: "team", scopeId: null, period: "daily", source: "semon", ...spendWindow("daily", now),
    observedAt: now, sessionCount: 1, unpricedCount: 0, incompleteCount: 0, usdEst: 12, sourceReportedUsd: null,
    billedUsd: null, coverage: "partial", snapshotId: null, asOf: null };
  store.upsertSpendRollup({ ...rollup, buckets: [{ granularity: "day", bucket: "2026-12-04", source: "semon",
    pricedSteps: 1, unpricedSteps: 0, pricedUsd: 12, observedAt: now }] });
  const sevenDays = store.readFactoryMetricsForRange({ range: "7d", tz: "Asia/Shanghai" });
  const today = store.readFactoryMetricsForRange({ range: "today", tz: "Asia/Shanghai" });
  assert.equal(sevenDays.todayPricedUsd, 12);
  assert.equal(today.todayPricedUsd, 12);
  assert.equal(sevenDays.todayTimeZone, "UTC");
  assert.equal(today.todayTimeZone, "UTC");
});

test("syncing digest reminders updates open rows and resolves only omitted items from that source", (t) => {
  let now = "2026-11-27T04:00:00.000Z";
  const store = memory(t, () => now);
  const source = "check_in";
  const lane = store.createLane({ slug: "delivery", name: "Delivery" });
  const other = { key: "review:notes", summary: "Another producer's reminder", laneSlug: "" };
  for (const otherSource of ["checkXin", "check_in.followup"]) {
    store.syncDigestReminders({ source: otherSource, reminders: [other] });
  }
  const reminder = {
    key: "review:notes", summary: "Review the notes", laneSlug: lane.slug,
    detail: { source: "wrong", key: "wrong", routeTo: "owner", ownerPage: true, count: 2 },
  };
  const initial = store.syncDigestReminders({ source, reminders: [reminder, { key: "draft", summary: "Draft the agenda" }] });
  assert.equal(initial.source, source);
  assert.equal(initial.resolvedCount, 0);
  assert.equal(initial.reminders.length, 2);
  const original = initial.reminders.find(({ summary }) => summary === reminder.summary);
  assert.ok(original);
  assert.equal(original.laneId, lane.id);
  assert.deepEqual(original.detail, { source, key: reminder.key, routeTo: "digest_reminder", ownerPage: false, count: 2 });

  now = "2026-11-27T13:00:00.000Z";
  const result = store.syncDigestReminders({
    source, reminders: [{ ...reminder, laneSlug: null, summary: "Review the revised notes", detail: null }],
  });
  assert.equal(result.resolvedCount, 1);
  assert.deepEqual(result.reminders, [{
    ...original, laneId: null, summary: "Review the revised notes",
    detail: { source, key: reminder.key, routeTo: "digest_reminder", ownerPage: false },
  }]);
  assert.deepEqual(store.listDigestReminders(source), result.reminders);
  assert.equal(store.listDigestReminders().length, 3);
  assert.deepEqual(store.syncDigestReminders({ source, reminders: [] }), { source, reminders: [], resolvedCount: 1 });
  assert.deepEqual(store.syncDigestReminders({ source, reminders: [] }), { source, reminders: [], resolvedCount: 0 });
  assert.equal(store.listDigestReminders().length, 2);
  for (const otherSource of ["checkXin", "check_in.followup"]) {
    assert.equal(store.listDigestReminders(otherSource)[0]?.summary, other.summary);
    assert.equal(store.listDigestReminders(otherSource)[0]?.laneId, null);
  }
  assert.equal(store.listPolicyEvents({ ruleCode: "digest_reminder" }).length, 4);
  assert.deepEqual(store.listFriction(), []);
});

test("invalid digest reminder batches leave open items and history intact", (t) => {
  const store = memory(t);
  const source = "check-in";
  const item = { key: "review", summary: "Review the notes" };
  const { reminders } = store.syncDigestReminders({ source, reminders: [item] });
  const update = { ...item, summary: "Review the revised notes" };
  for (const input of [
    ...["", "bad:source", "bad source", "bad\t", " leading", "trailing\n", "-leading", "x".repeat(65), 7]
      .map((invalid) => ({ source: invalid, reminders: [] })),
    { source, reminders: {} },
    { source, reminders: Array.from({ length: 201 }, (_, i) => ({ ...item, key: String(i) })) },
    ...[null, { ...item, key: "" }, { ...item, key: "key\0more" }, { ...item, key: " review" }, update,
      { ...item, key: "blank", summary: "  " },
      { ...item, key: "array", detail: [] }, { ...item, key: "primitive", detail: 7 },
      { ...item, key: "class", detail: new Date() }, { ...item, key: "bad-json", detail: { count: Infinity } },
      { ...item, key: "bad-lane", laneSlug: 7 },
    ].map((invalid) => ({ source, reminders: [update, { ...item, key: "new" }, invalid] })),
  ]) {
    assert.throws(() => store.syncDigestReminders(input as SyncDigestRemindersInput), PlatformValidationError);
    assert.deepEqual(store.listDigestReminders(source), reminders);
  }
  assert.throws(() => store.syncDigestReminders({
    source, reminders: [update, { ...item, key: "missing-lane", laneSlug: "missing" }],
  }), PlatformNotFoundError);
  assert.deepEqual(store.listDigestReminders(source), reminders);
  assert.deepEqual(store.listPolicyEvents({ ruleCode: "digest_reminder" }), reminders);
});

test("resolving policy events keeps friction open while any alert shares its rule and summary", (t) => {
  const now = "2026-11-28T13:00:00.000Z";
  const store = memory(t, () => now);
  const ruleCode = "two_failure_stop";
  const summary = "Worker failed two consecutive runs";
  store.recordDedupedPolicyEvent({ ruleCode, summary }, "first", now, true);
  store.recordDedupedPolicyEvent({ ruleCode, summary }, "second", now);
  const correction = store.recordFriction({ kind: "correction", ruleCode, summary });
  const otherRule = store.recordFriction({ kind: "policy_break", ruleCode: "pr_green_ci", summary });

  store.resolveInactivePolicyEvents(ruleCode, ["second"], now);
  assert.equal(store.listFriction({ status: "open" }).length, 3);
  store.resolveInactivePolicyEvents(ruleCode, [], now);
  assert.deepEqual(store.listFriction({ status: "open" }), [otherRule, correction]);
  assert.deepEqual(store.listFriction({ status: "kept" }).map(({ kind, summary }) => [kind, summary]), [["policy_break", summary]]);
});

test("budgets are scoped by period and updates preserve their identity", (t) => {
  const store = memory(t);
  const input = { scopeKind: "team", period: "weekly", capUsd: 10, warnPct: 80, spendSource: "semon" } as const;
  const initial = store.upsertBudget(input);
  const updated = store.upsertBudget({ ...input, capUsd: 12, enabled: false });
  assert.deepEqual(updated, { ...initial, capUsd: 12, enabled: false });
  const lane = store.createLane({ slug: "ops", name: "Operations" });
  const other = store.upsertBudget({ ...input, scopeKind: "lane", scopeId: lane.id });
  assert.deepEqual(store.listBudgets(), [other, updated]);
  assert.throws(() => store.upsertBudget({ ...input, warnPct: 101 }), PlatformValidationError);
});

test("linking or re-reading a historical run does not reset lane silence", (t) => {
  const now = "2026-11-27T04:00:00Z";
  const store = memory(t, () => now);
  const lane = store.createLane({ slug: "history", name: "History" });
  const agent = store.upsertAgent({ id: "worker", hostId: "fixture", connectorKind: "t3",
    role: "worker", label: "Worker", laneId: lane.id, externalRef: "thread", status: "idle" });
  const run = { id: "older", agentId: agent.id, hostId: "fixture", connectorKind: "t3",
    externalRunRef: "prior", status: "completed", completedAt: "2026-11-24T09:00:00+05:00" } as const;
  store.upsertRun(run);
  store.linkRunSemonSession(run.id, "linked");
  store.upsertRun(run);
  store.upsertRun({ ...run, id: "unknown-time", externalRunRef: "unknown", completedAt: null });
  const checkin = store.readLaneCheckin({ now: new Date(now), silentHours: 24 }).lanes[0]!;
  assert.equal(checkin.lastActivityAt, "2026-11-24T04:00:00.000Z");
  assert.equal(checkin.isSilent, true);
  assert.equal(checkin.activeRuns, 0);
  store.upsertRun({ ...run, status: "running" });
  assert.deepEqual(store.listLiveRuns(), []);
});

test("run reads resolve lane attribution in precedence order", (t) => {
  let clock = "2026-11-27T04:00:00Z";
  const store = memory(t, () => clock);
  const owner = store.createLane({ slug: "owner", name: "Owner",
    ownerHost: "fixture-host", ownerEnvId: "fixture-env", ownerThreadId: "owner-thread" });
  const assigned = store.createLane({ slug: "assigned", name: "Assigned" });
  const explicit = store.createLane({ slug: "explicit", name: "Explicit" });
  const storedParent = { parentRef: "fixture-env/owner-thread", awaitedThreadIds: [] };
  const connector = { connectorKind: "t3" } as const;
  for (const [id, hostId, runLane, agentLane, delegation, expectedLane, at] of [
    ["explicit", "fixture-host", explicit.id, assigned.id, storedParent, explicit.id, "2026-11-27T04:01:00Z"],
    ["assigned", "fixture-host", null, assigned.id, storedParent, assigned.id, "2026-11-27T04:02:00Z"],
    ["owner", "fixture-host", null, null, null, owner.id, "2026-11-27T04:03:00Z"],
    ["stored-parent", "fixture-host", null, null, storedParent, owner.id, "2026-11-27T04:04:00Z"],
    ["cross-host-parent", "remote-host", null, null, storedParent, owner.id, "2026-11-27T04:05:00Z"],
    ["unattributed", "fixture-host", null, null, null, null, "2026-11-27T04:06:00Z"],
  ] as const) {
    clock = at;
    const agentId = id === "owner" ? owner.ownerAgentId! : id;
    store.upsertAgent({ ...connector, hostId, id: agentId, laneId: agentLane, externalRef: id,
      label: id, role: "worker", status: "active", delegation });
    const run = store.upsertRun({ ...connector, hostId, id, agentId, laneId: runLane, externalRunRef: id, status: "running" });
    assert.equal(run.laneId, runLane);
    assert.equal(store.listLiveRuns().find((row) => row.id === id)?.laneId, expectedLane);
    assert.equal(store.listRuns({ active: true }).find((row) => row.id === id)?.laneId, expectedLane);
  }
  assert.deepEqual(store.listRuns({ lane: owner }).map(({ id }) => id), ["cross-host-parent", "stored-parent", "owner"]);
  const ownerCheckin = store.readLaneCheckin({ now: new Date("2026-11-27T05:00:00Z") }).lanes
    .find(({ lane }) => lane.id === owner.id);
  assert.equal(ownerCheckin?.activeRuns, 3);
  assert.equal(ownerCheckin?.lastActivityAt, "2026-11-27T04:05:00.000Z");
  assert.deepEqual(
    store.listLaneDetailAgents(owner).map(({ id }) => id),
    ["cross-host-parent", "stored-parent", owner.ownerAgentId!].sort(),
  );
});

test("unpriced spend stays null and Semon session UIDs stay separate from runtime references", async (t) => {
  const store = memory(t);
  assert.deepEqual(await unavailableSpendSource().getSnapshot("session-1"), { status: "unavailable", snapshot: null });
  const agent = store.upsertAgent({
    id: "agent-1", role: "manager", connectorKind: "t3", hostId: "host-1", externalRef: "thread-1",
    label: "Manager", status: "active",
  });
  assert.equal(Object.getPrototypeOf(agent), Object.prototype);
  assert.deepEqual(store.listAgents(), [{ ...agent }]);
  const input = {
    id: "run-1", agentId: agent.id, connectorKind: "t3", hostId: "host-1", externalRunRef: "t3-run-1",
    status: "waiting_input", waitingDetail: { reason: "Decision pending" },
  } as const;
  const run = store.upsertRun(input);
  assert.equal(run.semonSessionUid, null);
  const linked = store.linkRunSemonSession(run.id, "semon-session-1");
  assert.equal(linked.externalRunRef, input.externalRunRef);
  assert.equal(linked.semonSessionUid, "semon-session-1");
  assert.equal(store.upsertRun({ ...input, status: "completed" }).semonSessionUid, linked.semonSessionUid);
  assert.equal(store.listRuns()[0]?.externalRunRef, input.externalRunRef);
  assert.equal(store.getSpendSnapshot(input.externalRunRef), null);

  const snapshot = store.upsertSpendSnapshot({ sessionUid: "semon-session-1", source: "semon", sourceReportedUsd: 0 });
  assert.equal(snapshot.usdEst, null);
  assert.equal(snapshot.sourceReportedUsd, 0);
  assert.equal(snapshot.billedUsd, null);
  assert.deepEqual(store.getSpendSnapshot(snapshot.sessionUid), snapshot);
  const updated = store.upsertSpendSnapshot({ sessionUid: snapshot.sessionUid, source: "semon", billedUsd: 0 });
  assert.equal(updated.sourceReportedUsd, null);
  assert.equal(updated.billedUsd, 0);
  assert.equal(store.upsertRun({ ...input, externalRunRef: "different-external-run" }).semonSessionUid, null);
});

test("recent merged PRs deduplicate multi-thread links and match lane repository aliases", (t) => {
  const store = memory(t);
  store.upsertT3HostState({ hostId: "east", label: "East", mcpUrl: "http://localhost", originNamespace: "east", connectionState: "connected" });
  store.upsertGitHubMergedPrs([{ repository: "onsager-ai/agent-workbench", number: 42, mergedAt: "2026-12-03T12:00:00Z" }]);
  for (const threadId of ["thread-a", "thread-b"]) {
    store.recordT3PrWake({ hostId: "east", threadId, prHost: "github.com", repository: "onsager-ai/agent-workbench", number: 42,
      outcome: "delivered", summary: "merged", occurredAt: "2026-12-03T12:00:00Z", watchEnded: false });
  }
  const rows = store.listRecentMergedPrs("2026-12-01T00:00:00Z", repositoriesForLane("awb", [], { awb: ["agent-workbench"] }), 10);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.number, 42);
});
