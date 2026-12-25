import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { at, exampleDuties } from "./managed-duties.fixture.ts";
import { dutyHandler } from "./managed-duties-http.ts";
import { observations, type DutyEvaluator } from "./managed-duties.ts";

// Fixed evaluator response for UI tests. The cross-product test runs AWB.
const example: DutyEvaluator = (agents, items) => {
  if (!("late-work" in agents.coordinator.rules)) return [];
  const outcomes = ["matched", "held", "clear", "clear", "unknown", "unknown", "unknown"] as const;
  return items.map((item, i) => ({ id: item.id, outcome: item.current ? outcomes[i]! : "unknown" }));
};

function fixture(t: TestContext) {
  const app = exampleDuties(example);
  t.after(app.close);
  return app;
}

async function data(response: Promise<Response>) {
  const result = await response;
  assert.equal(result.status, 200);
  return await result.json() as Record<string, any>;
}

type Api = ReturnType<typeof exampleDuties>["api"];
async function publish(api: Api, revision: number, enabled: boolean, effectiveAt: string) {
  const response = await api("edit", "draft", { base: revision - 1, enabled, effectiveAt });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { revision: number }).revision, revision);
  assert.equal((await api("approve", "approve", { revision })).status, 200);
  assert.equal((await api("approve", "publish", { revision })).status, 200);
}

test("only the scoped actor can edit or approve, and a stale draft cannot replace a publication", async t => {
  const { api, context } = fixture(t);
  const draft = { base: 0, enabled: true, effectiveAt: at("12:00") };
  for (const [who, status] of [[null, 401], ["other", 403], ["read", 403], ["north", 403]] as const) {
    assert.equal((await api(who, "draft", draft)).status, status);
  }
  for (const field of ["actor", "role", "grant", "owner", "deadline", "scope", "target", "agents", "approvedBy"]) {
    assert.equal((await api("edit", "draft", { ...draft, [field]: "override" })).status, 400);
  }
  assert.equal((await api("edit", "draft", { ...draft, effectiveAt: "2030-02-31T12:00:00Z" })).status, 400);
  assert.equal((await api("edit", "draft", draft)).status, 200);
  assert.equal((await api("edit", "approve", { revision: 1 })).status, 403);
  assert.equal((await api("approve", "publish", { revision: 1 })).status, 409);
  assert.equal((await api("approve", "approve", { revision: 1, enabled: false })).status, 400);
  assert.equal((await api("edit", "draft", draft)).status, 200);
  context.coordinators = ["desk", "another"];
  const invalid = await data(api("read", "preview", { revision: 1 }));
  assert.deepEqual(invalid.advisory, []);
  assert.equal(invalid.validBinding, false);
  assert.equal((await api("approve", "approve", { revision: 1 })).status, 409);
  context.coordinators = ["desk"];
  assert.equal((await api("approve", "approve", { revision: 1 })).status, 200);
  context.coordinators = ["replacement"];
  assert.equal((await api("approve", "publish", { revision: 1 })).status, 409);
  context.coordinators = ["desk"];
  assert.equal((await api("approve", "publish", { revision: 1 })).status, 200);
  assert.equal((await api("approve", "approve", { revision: 2 })).status, 409);
  assert.equal((await api("edit", "draft", draft)).status, 409);
  assert.equal((await api("north", "pull")).status, 409);
});

test("publication, effective time, target application and reapproved rollback remain distinct", async t => {
  const { api, clock, context, input, request } = fixture(t);
  const original = structuredClone(context.objectives);
  await publish(api, 1, false, clock.now);
  const receipt = { scope: "example", revision: 1, appliedAt: at("10:00"), result: "applied" };
  assert.equal((await api("north", "receipt", receipt)).status, 200);
  context.targets[0]!.online = false;
  clock.now = at("11:30");
  await publish(api, 2, true, at("12:00"));
  assert.equal((await data(api("south", "pull"))).revision, 1);
  const r2 = { ...receipt, revision: 2, appliedAt: at("12:05") };
  assert.equal((await api("south", "receipt", r2)).status, 409);
  clock.now = at("12:00");
  const body = await data(api("south", "pull"));
  const exported = input(body);
  assert.deepEqual(body, { scope: "example", revision: 2, base: 1, publishedAt: at("11:30"), effectiveAt: at("12:00"),
    agents: { coordinator: { rules: { "late-work": { resource: "objectives", when: ["open", "overdue"],
      warn: "Check what is blocking delivery." } } } } });
  assert.deepEqual(exported.observations.map(o => [o.id, o.facts.open, o.facts.overdue, o.held, o.current]), [
    ["A", true, true, false, true], ["B", true, true, true, true], ["C", false, true, false, true],
    ["D", true, false, false, true], ["E", true, undefined, false, true], ["F", true, true, false, false],
    ["G", true, true, false, false],
  ]);
  const preview = await data(api("read", "preview", { revision: 2 }));
  assert.deepEqual(preview.advisory, ["A"]);
  assert.deepEqual(preview.permissionChanges, []);
  assert.deepEqual(preview.ownershipChanges, []);
  const status = () => data(api("read", "status"));
  assert.equal((await status()).intended, 2);
  assert.deepEqual((await status()).targets[0], { id: "north", online: false, applied: 1, appliedAt: at("10:00"),
    stale: true, receipts: [{ revision: 1, appliedAt: at("10:00") }] });
  assert.match(await (await request("read", "/duties")).text(), /Offline · Stale/);
  clock.now = at("12:05");
  for (const who of ["read", "edit", "approve"] as const) {
    assert.equal((await api(who, "pull")).status, 403);
    assert.equal((await api(who, "receipt", r2)).status, 403);
  }
  assert.equal((await api("read", "approve", { revision: 999 })).status, 403);
  assert.equal((await api("north", "preview", {})).status, 403);
  assert.equal((await api("south", "receipt", { ...r2, scope: "other" })).status, 403);
  assert.equal((await api("south", "receipt", { ...r2, target: "north" })).status, 400);
  assert.equal((await api("south", "receipt", { ...r2, appliedAt: at("11:59") })).status, 409);
  assert.equal((await api("south", "receipt", { ...r2, result: "downloaded" })).status, 409);
  assert.equal((await api("south", "receipt", r2)).status, 200);
  assert.equal((await api("south", "receipt", r2)).status, 200);
  assert.equal((await api("south", "receipt", { ...r2, appliedAt: at("12:03") })).status, 409);
  assert.equal((await status()).targets[1].stale, false);
  assert.equal((await status()).targets[0].applied, 1);
  context.targets[0]!.online = true;
  assert.equal((await status()).targets[0].stale, true);
  assert.equal((await api("north", "receipt", r2)).status, 200);
  assert.equal((await status()).targets[0].stale, false);
  assert.deepEqual(context.objectives, original);

  clock.now = at("12:10");
  context.coordinators = ["new-desk"];
  assert.equal((await api("south", "pull")).status, 409);
  assert.equal((await status()).intendedValid, false);
  assert.match(await (await request("read", "/duties")).text(), /Coordinator binding changed/);
  const restore = await data(api("edit", "rollback", { base: 2, restoreFrom: 1, effectiveAt: at("12:00") }));
  assert.equal(restore.binding, "new-desk");
  assert.equal(restore.revision, 3);
  assert.equal(restore.approvedAt, null);
  assert.equal((await api("approve", "publish", { revision: 3 })).status, 409);
  await api("approve", "approve", { revision: 3 });
  await api("approve", "publish", { revision: 3 });
  const rollback = await data(api("south", "pull"));
  assert.deepEqual(rollback.agents.coordinator.rules, {});
  assert.equal(rollback.base, 2);
  assert.equal((await status()).targets[1].stale, true);
  assert.equal((await api("south", "receipt", { ...r2, revision: 3, appliedAt: at("12:09") })).status, 409);
  assert.equal((await api("south", "receipt", { ...r2, revision: 3, appliedAt: at("12:10") })).status, 200);
  assert.deepEqual((await status()).targets[0].receipts, [
    { revision: 2, appliedAt: at("12:05") }, { revision: 1, appliedAt: at("10:00") },
  ]);
  assert.deepEqual((await status()).history.map((r: { revision: number }) => r.revision), [3, 2, 1]);
  assert.deepEqual(context.objectives, original);
});

test("managed forms use the same permissions as JSON and preserve history on reopen", async t => {
  const dir = mkdtempSync(join(tmpdir(), "managed-duties-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "example.sqlite");
  const app = exampleDuties(example, path);
  const origin = "https://example.invalid";
  try {
    const form = (role: "edit" | "approve", name: string, body: string, from = origin) =>
      dutyHandler(app.service, () => app.principals[role])(new Request(origin + "/duties/" + name, {
        method: "POST", headers: { origin: from, "content-type": "application/x-www-form-urlencoded" }, body,
      }));
    const data = "base=0&enabled=true&effectiveAt=" + encodeURIComponent(at("12:00"));
    assert.equal((await form("edit", "draft", data, "https://other.invalid")).status, 403);
    assert.equal((await form("edit", "draft", data)).status, 303);
    assert.equal((await form("edit", "approve", "revision=1")).status, 403);
    assert.match(await (await app.request("approve", "/duties")).text(), /Approve R1/);
    assert.equal((await form("approve", "approve", "revision=1")).status, 303);
    assert.equal((await form("approve", "publish", "revision=1")).status, 303);
  } finally { app.close(); }
  const reopened = exampleDuties(example, path);
  t.after(reopened.close);
  const status = await data(reopened.api("read", "status"));
  assert.equal(status.head, 1);
  assert.equal(status.history[0].publishedBy, "approver");
  assert.equal(status.history[0].editor, "editor");
});

test("a late offline load is recorded as stale and cannot replace a newer application", async t => {
  const { api, clock } = fixture(t);
  await publish(api, 1, false, clock.now);
  clock.now = at("11:30");
  await publish(api, 2, true, at("12:00"));
  clock.now = at("12:05");
  assert.equal((await data(api("north", "pull"))).revision, 2);
  clock.now = at("12:10");
  await publish(api, 3, false, clock.now);
  clock.now = at("12:15");
  const late = { scope: "example", revision: 2, result: "applied", appliedAt: at("12:12") };
  await data(api("north", "receipt", late));
  const target = async () => (await data(api("read", "status"))).targets[0];
  assert.equal((await target()).applied, 2);
  assert.equal((await target()).stale, true);
  await data(api("north", "receipt", { ...late, revision: 3, appliedAt: at("12:14") }));
  await data(api("north", "receipt", { ...late, appliedAt: "2030-01-02T12:12:00.000Z" }));
  assert.equal((await target()).applied, 3);
  assert.equal((await target()).stale, false);
  assert.equal((await target()).receipts.length, 2);
});

test("approval fixes the reviewed audience and policy, including after a target change", async t => {
  const { api, context, clock } = fixture(t);
  const draft = await data(api("edit", "draft", { base: 0, enabled: true, effectiveAt: clock.now }));
  assert.deepEqual(draft.targets, ["north", "south"]);
  context.targets = context.targets.toReversed();
  await data(api("approve", "approve", { revision: 1 }));
  context.targets = [...context.targets, { id: "added", online: true }];
  assert.equal((await api("approve", "publish", { revision: 1 })).status, 409);
  context.targets = context.targets.slice(0, 2);
  await data(api("approve", "publish", { revision: 1 }));
  assert.deepEqual((await data(api("north", "pull"))).agents, draft.agents);
  assert.equal((await api("north", "context")).status, 403);
  context.targets = context.targets.slice(0, 1);
  assert.equal((await api("south", "pull")).status, 409);
  assert.equal((await data(api("read", "status"))).intendedValid, false);
  const added = { ...context.targets[0]!, id: "north" };
  context.targets = [...context.targets, added, added];
  assert.equal((await api("north", "pull")).status, 409);
});

test("missing hold or assignment facts cannot become advice and unknown coverage is explicit", async t => {
  const { api, context, clock, request } = fixture(t);
  await publish(api, 1, true, clock.now);
  clock.now = at("12:00");
  assert.deepEqual((await data(api("read", "preview", { revision: 1 }))).coverage,
    { matched: 1, held: 1, clear: 2, unknown: 3 });
  const partial = [{ id: "A", open: true, dueAt: at("11:00"), assignmentCurrent: true },
    { id: "B", open: true, dueAt: at("11:00"), held: false }];
  assert.deepEqual(observations({ ...context, objectives: partial }, clock.now).map(x => x.current), [false, false]);
  context.objectives.forEach(item => { item.assignmentCurrent = false; });
  const preview = await data(api("read", "preview", { revision: 1 }));
  assert.deepEqual(preview.coverage, { matched: 0, held: 0, clear: 0, unknown: 7 });
  assert.deepEqual(preview.advisory, []);
  assert.match(await (await request("read", "/duties")).text(), /All findings are unknown/);
});

test("a scheduled revision superseded before activation cannot be receipted", async t => {
  const { api, clock } = fixture(t);
  await publish(api, 1, false, clock.now);
  await publish(api, 2, true, at("12:00"));
  await publish(api, 3, false, at("11:00"));
  clock.now = at("12:10");
  assert.equal((await api("north", "receipt", {
    scope: "example", revision: 2, result: "applied", appliedAt: at("12:05"),
  })).status, 409);
});
