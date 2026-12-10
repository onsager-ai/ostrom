import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { syncTrackedRepoMerges } from "./github-observer.ts";
import { homeDecisionTitle, markRecent, readRecent } from "./recent.ts";
import { PlatformStore } from "./store.ts";

const internalTitles = ["BA1 M4", "Coase 3406 option A"];

test("Recent migrates old shipments and deduplicates confirmed merges before the display limit", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-recent-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "platform.sqlite");
  const captured = Date.parse("2026-12-04T14:20:00Z");
  const at = (minutes: number) => new Date(captured + minutes * 60_000).toISOString();
  let now = at(0);
  const options = { now: () => now };
  const initial = PlatformStore.open(path, options);
  const owner = initial.upsertAgent({ id: "release-owner", externalRef: "thread-release", role: "manager",
    hostId: "example-host", connectorKind: "t3", label: "Release manager", status: "active" });
  const lane = initial.createLane({ slug: "release", name: "Release Kit", ownerAgentId: owner.id });
  initial.close();

  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`ALTER TABLE lane_checkpoints DROP COLUMN owner_line;
    ALTER TABLE github_merged_pr DROP COLUMN merge_sha;
    ALTER TABLE github_merged_pr DROP COLUMN title;
    DELETE FROM platform_schema_version WHERE version >= 58;`);
  const legacy = db.prepare(`INSERT INTO lane_checkpoints (id, lane_id, kind, summary, ref_id, actor_thread, created_at)
    VALUES (?, ?, 'shipped', ?, ?, 'thread-release', ?)`);
  legacy.run("legacy-good", lane.id, "Resolved merge validation for event-42", "https://github.com/example/release/pull/5", at(-20));
  legacy.run("legacy-unsafe", lane.id, "Raw technical text", "https://github.com/example/release/pull/6", at(-17));
  legacy.run("legacy-unlinked", lane.id, "Another raw summary", null, at(-18));
  for (const [index, title] of internalTitles.entries()) {
    const number = 7 + index;
    legacy.run(`legacy-${number}`, lane.id, `Legacy summary for ${title}`,
      `https://github.com/example/release/pull/${number}`, at(-22 + index));
  }
  const store = PlatformStore.open(path, options);
  db.prepare("INSERT INTO lane_checkpoints (id, lane_id, kind, summary, owner_line, actor_thread, created_at)"
    + " VALUES ('stored-unsafe', ?, 'shipped', 'An older update', 'Release Kit finished BA1 M4.', 'thread-release', ?)")
    .run(lane.id, at(-11));
  const commonHead = "9".repeat(40);
  const numbers = [1, 2, 5, 6];
  const sync = await syncTrackedRepoMerges((prs) => { store.upsertGitHubMergedPrs(prs); }, ["example/release"], at(-30), {
    read: async () => numbers.map((number) => ({ number, merged_at: at(-30), updated_at: at(-30),
      head: { sha: commonHead }, merge_commit_sha: String(number).repeat(40),
      title: number === 5 ? "Speed up report searches (#5)" : number === 6 ? "Merge ref:55" : "Improve exports",
    })),
  });
  assert.equal(sync.mergedUpserted, 4);
  const ship = (minutes: number, number: number, ownerLine: string, evidence = {}) => {
    now = at(minutes);
    return store.addCheckpointAsOwner("thread-release", { kind: "shipped", summary: "Technical merge report",
      ownerLine, evidence: { prUrl: `https://github.com/example/release/pull/${number}`, ...evidence } });
  };
  ship(-16, 2, "Release Kit made report downloads faster.");
  const earlier = ship(-15, 1, "Release Kit added a report export.");
  const duplicate = ship(-14, 1, "Release Kit added a report export.", { mergeSha: "1".repeat(40) });
  const direct = ship(-13, 3, "Release Kit added delivery alerts.", { mergeSha: "A".repeat(40) });
  ship(-12, 4, "Release Kit added delivery alerts.", { mergeCommitSha: "a".repeat(40) });
  const page = readRecent(store, captured, "24h", 3, "viewer");
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.items.map(({ line }) => line), [
    "Release Kit added delivery alerts.", "Release Kit added a report export.", "Release Kit made report downloads faster.",
  ]);
  assert.match(page.items[1]!.href, new RegExp(duplicate.id));
  assert.notEqual(earlier.id, duplicate.id);
  assert.doesNotMatch(JSON.stringify(page), new RegExp(direct.id));
  const full = readRecent(store, captured, "7d", 12, "viewer");
  assert.equal(full.items.length, 4);
  assert.equal(full.items.at(-1)?.line, "Speed up report searches");
  assert.doesNotMatch(JSON.stringify(full), /Raw technical text|merge validation|ref:55|Technical merge report/);
  assert.doesNotMatch(JSON.stringify(full), /BA1 M4/);
  assert.equal(store.getCheckpoint("legacy-good")?.ownerLine, null);
  assert.equal(store.getCheckpoint("legacy-good")?.pullRequestUrl, "https://github.com/example/release/pull/5");
  const key = page.items[1]!.key;
  markRecent(store, captured, "viewer", [key]);
  store.close();

  db.exec("DELETE FROM platform_schema_version WHERE version >= 58");
  const reopened = PlatformStore.open(path, options);
  t.after(() => reopened.close());
  assert.equal(readRecent(reopened, captured, "24h", 3, "viewer").items[1]?.seen, true);
  assert.throws(() => db.exec("UPDATE lane_checkpoints SET owner_line = 'changed'"), /append-only/);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  for (const [index, title] of internalTitles.entries()) {
    await t.test(`legacy PR title does not expose ${title}`, () => {
      const number = 7 + index;
      reopened.upsertGitHubMergedPrs([{ repository: "example/release", number, mergedAt: at(-30),
        title: `${title} (#${number})` }]);
      assert.equal(reopened.getCheckpoint(`legacy-${number}`)?.ownerLine, null);
      assert(!readRecent(reopened, captured, "7d", 12).items.some(({ line }) => line.includes(title)),
        "A technical PR title must leave the legacy checkpoint in lane detail only");
    });
  }

  for (const title of internalTitles) {
    await t.test(`shipped ownerLine rejects ${title}`, () => {
      assert.throws(() => reopened.addCheckpointAsOwner("thread-release", {
        kind: "shipped", summary: "Published the candidate", ownerLine: title,
      }), /readable ownerLine/);
    });
  }
});

test("Recent uses source-owned incident copy and keeps receipt batches scoped to their event keys", async (t) => {
  const now = Date.parse("2026-12-04T14:20:00Z");
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const store = PlatformStore.open(":memory:", { now: () => at(-6) });
  t.after(() => store.close());
  const alert = store.recordDedupedPolicyEvent({ ruleCode: "two_failure_stop", summary: "Run ref:123 failed" },
    "example-failure", at(-10))!;
  store.recordDedupedPolicyEvent({ ruleCode: "goal_stale", summary: "Internal reminder" }, "reminder", at(-9));
  store.rememberHostIncidents([{ id: "host-alert", name: "DiskUsageCritical", host: "example-host", severity: "critical",
    summary: "/dev/example reached 99%", startsAt: at(-8) }], at(-10_080));
  const decision = store.createDecision({ id: "review", authority: "owner", category: "release", urgency: "blocking_today",
    title: "Review ref:772", recommendation: "Check the release", requestedBy: "fixture" });
  const before = readRecent(store, now, "24h", 12, "one");
  assert.deepEqual(before.items.map(({ line }) => line), [
    "Review this decision", "A host is nearly out of disk space", "Opened: Repeated failures detected",
  ]);
  assert.equal(store.getDecision(decision.id)?.title, "Review ref:772");
  assert.equal(store.getOwnerIncident(alert.id)?.summary, "Run ref:123 failed");
  assert.equal(store.getHostIncident("host-alert")?.summary, "/dev/example reached 99%");
  assert.doesNotMatch(JSON.stringify(before), /ref:123|ref:772|\/dev\/example|Internal reminder|example-host/);
  const keys = before.items.map(({ key }) => key);
  store.resolveInactivePolicyEvents("two_failure_stop", [], at(-2));
  store.recordDedupedPolicyEvent({ ruleCode: "two_failure_stop", summary: "A new failure" }, "example-failure", at(-1));
  assert.deepEqual(markRecent(store, now, "one", [...keys, "0".repeat(64)]).seen.sort(), [...keys].sort());
  assert.deepEqual(markRecent(store, now, "one", keys).seen.sort(), [...keys].sort());
  const after = readRecent(store, now, "7d", 12, "one");
  assert.deepEqual(after.items.map(({ seen }) => seen), [false, false, true, true, true]);
  assert.equal(after.items[1]?.line, "Resolved: Repeated failures detected");
  assert(readRecent(store, now, "7d", 12, "two").items.every(({ seen }) => !seen));
  for (const [index, title] of internalTitles.entries()) {
    await t.test(`decision title uses the public fallback for ${title}`, () => {
      const decision = store.createDecision({ id: `decision-${index + 1}`, authority: "owner", category: "release",
        urgency: "blocking_today", title, recommendation: "Check the release", requestedBy: "fixture" });
      assert.equal(store.getDecision(decision.id)?.title, title);
      assert.equal(readRecent(store, now, "24h", 12).items.find(({ href }) =>
        href === `#decisions/decision/${decision.id}`)?.line, "Review this decision");
    });
  }
});

test("Recent decision titles suppress internal references and keep plain wording", () => {
  for (const title of ["Finish BA1 M4", "Approve Coase 3406 option A"]) {
    assert.equal(homeDecisionTitle({ authority: "owner", title }), "Review this decision");
    assert.equal(homeDecisionTitle({ authority: "chief_pm", title }), "View decision outcome");
  }
  const title = "Choose option A for the next release";
  assert.equal(homeDecisionTitle({ authority: "owner", title }), title);
});

test("Recent groups observed merges across lanes and scopes claimed hashes and seen receipts to one lane", (t) => {
  const captured = Date.parse("2026-12-04T14:20:00Z");
  const at = (minutes: number) => new Date(captured + minutes * 60_000).toISOString();
  let now = at(-30);
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  for (const [slug, name] of [["release", "Release Kit"], ["reports", "Report Kit"]] as const) {
    const owner = store.upsertAgent({ id: slug + "-owner", externalRef: slug + "-thread", role: "manager",
      hostId: "example-host", connectorKind: "t3", label: name + " manager", status: "active" });
    store.createLane({ slug, name, ownerAgentId: owner.id });
  }
  const mergeSha = "a".repeat(40);
  store.upsertGitHubMergedPrs([{ repository: "example/release", number: 1, mergedAt: now, mergeSha }]);
  const ship = (minutes: number, lane: string, ownerLine: string, evidence: Record<string, string>) => {
    now = at(minutes);
    return store.addCheckpointAsOwner(lane + "-thread", { kind: "shipped", summary: "Merge report", ownerLine, evidence });
  };
  const prUrl = "https://github.com/example/release/pull/1";
  ship(-20, "release", "Release Kit added report exports.", { prUrl });
  const observed = ship(-19, "reports", "Report Kit added report exports.", { prUrl, mergeSha: "b".repeat(40) });
  ship(-18, "release", "Release Kit added alerts.", { merge_commit_sha: mergeSha.toUpperCase() });
  const releaseClaim = ship(-17, "release", "Release Kit added delivery alerts.", { mergeCommitSha: mergeSha });
  const reportClaim = ship(-16, "reports", "Report Kit added export alerts.", { mergeSha });

  const page = readRecent(store, captured, "24h", 3, "viewer");
  assert.equal(page.hasMore, false);
  assert.deepEqual(page.items.map(({ line }) => line), [reportClaim.ownerLine, releaseClaim.ownerLine, observed.ownerLine]);
  const [reportItem, releaseItem, observedItem] = page.items;
  assert(reportItem && releaseItem && observedItem);
  assert.equal(new Set(page.items.map(({ key }) => key)).size, 3);
  assert.deepEqual(markRecent(store, captured, "viewer", [reportItem.key]).seen, [reportItem.key]);
  assert.deepEqual(readRecent(store, captured, "24h", 3, "viewer").items.map(({ seen }) => seen), [true, false, false]);
});
