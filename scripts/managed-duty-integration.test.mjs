// Hosted integration with the pinned AWB binaries. Only synthetic input ever
// reaches the example executable. No service, live credentials or checkout edits.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { at, exampleDuties, exampleScope } from "../src/platform/managed-duties.fixture.ts";

const cli = resolve(process.argv[2] ?? ".awb/target/debug/awb");
const consumer = resolve(process.argv[3] ?? ".awb/target/debug/examples/managed");
const sources = { objectives: ["open", "overdue"] };

test("one enrolled consumer receives an atomic policy and observation set with missing facts marked unknown", async t => {
  const app = exampleDuties(() => []);
  t.after(app.close);
  app.context.targets = app.context.targets.slice(0, 1);
  app.clock.now = at("12:00");
  assert.equal((await app.api("edit", "draft", { base: 0, enabled: true, effectiveAt: app.clock.now })).status, 200);
  for (const action of ["approve", "publish"]) assert.equal((await app.api("approve", action, { revision: 1 })).status, 200);
  assert.equal((await app.api("south", "context")).status, 403);
  const consume = async () => {
    const response = await app.api("north", "context");
    assert.equal(response.status, 200);
    const input = await response.json();
    assert.deepEqual(input, app.input(await (await app.api("north", "pull")).json()));
    return JSON.parse(execFileSync(consumer, [], { input: JSON.stringify(input), encoding: "utf8", env: {} }));
  };
  const result = await consume();
  assert.deepEqual(result.findings.map(f => f.outcome), ["matched", "held", "clear", "clear", "unknown", "unknown", "unknown"]);
  delete app.context.objectives[0].held;
  delete app.context.objectives[1].assignmentCurrent;
  assert.deepEqual((await consume()).findings.slice(0, 2).map(f => f.outcome), ["unknown", "unknown"]);
  assert.equal((await app.api("north", "receipt", result.receipt)).status, 200);
});

function local(home, ...args) {
  return JSON.parse(execFileSync(cli, ["policy", ...args], { env: { AWB_HOME: home }, encoding: "utf8" }));
}

function preview(home, agents, observations) {
  const rules = join(home, "intent.json");
  const context = join(home, "observations.json");
  writeFileSync(rules, JSON.stringify({ agents }));
  writeFileSync(context, JSON.stringify({ scope: exampleScope, role: "coordinator", sources, observations }));
  return local(home, "preview", rules, context);
}

test("standalone and managed advisory findings agree and the actual application receipt updates just its target", async t => {
  const home = mkdtempSync(join(tmpdir(), "advisory-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const app = exampleDuties((agents, observations) => {
    // A managed preview must never edit the standalone journal.
    const scratch = mkdtempSync(join(home, "preview-"));
    try { return preview(scratch, agents, observations).findings; }
    finally { rmSync(scratch, { recursive: true, force: true }); }
  });
  t.after(app.close);
  const request = async (...args) => {
    const response = await app.api(...args);
    assert.equal(response.status, 200, args[1]);
    return response.json();
  };
  const consume = publication => JSON.parse(execFileSync(consumer, [], {
    input: JSON.stringify(app.input(publication)), encoding: "utf8", env: {},
  }));
  const original = structuredClone(app.context.objectives);
  let retained;
  for (const revision of [1, 2, 3]) {
    app.clock.now = at(["10:00", "11:30", "12:10"][revision - 1]);
    const change = { base: revision - 1, effectiveAt: revision === 2 ? at("12:00") : app.clock.now };
    if (revision === 3) {
      app.context.coordinators = ["new-desk"];
      assert.equal((await app.api("north", "pull")).status, 409);
      const restored = await request("edit", "rollback", { ...change, restoreFrom: 1 });
      assert.equal(restored.binding, "new-desk");
      assert.equal(restored.approvedAt, null);
    } else await request("edit", "draft", { ...change, enabled: revision === 2 });
    await request("approve", "approve", { revision });
    await request("approve", "publish", { revision });
    if (revision === 2) {
      assert.equal((await request("north", "pull")).revision, 1);
      app.context.targets[0].online = false;
      app.clock.now = at("12:00");
      const view = await request("read", "status");
      assert.equal(view.intended, 2);
      assert.equal(view.targets[0].applied, 1);
      assert.equal(view.targets[0].stale, true);
      // Re-evaluate only the local copy. Do not pull or submit a new receipt offline.
      assert.equal(retained.revision, 1);
      assert.deepEqual(consume(retained).findings, []);
      app.clock.now = at("12:05");
      app.context.targets[0].online = true;
    }
    const publication = await request("north", "pull");
    const input = app.input(publication);
    const result = consume(publication);
    retained = publication;
    const view = await request("read", "preview", { revision });
    assert.deepEqual(view.outcomes, result.findings);
    assert.deepEqual(view.advisory, revision === 2 ? ["A"] : []);
    const context = join(home, "observations.json");
    writeFileSync(context, JSON.stringify({ scope: input.scope, role: input.role, sources, observations: input.observations }));
    const draft = revision === 3 ? local(home, "rollback", "1", context)
      : preview(home, publication.agents, input.observations);
    assert.equal(draft.revision, revision);
    assert.equal(draft.candidate.scope, publication.scope);
    assert.deepEqual(draft.permissionChanges, []);
    local(home, "approve", String(revision), draft.digest);
    const standalone = local(home, "apply", String(revision), context);
    assert.deepEqual(standalone.findings, result.findings);
    if (revision === 2) {
      for (const finding of result.findings) {
        assert.equal(finding.rule, "late-work");
        assert.equal(finding.warning ?? null, finding.id === "A" ? "Check what is blocking delivery." : null);
      }
      assert.deepEqual(result.findings.map(f => [f.id, f.outcome]), [
        ["A", "matched"], ["B", "held"], ["C", "clear"], ["D", "clear"],
        ["E", "unknown"], ["F", "unknown"], ["G", "unknown"],
      ]);
      app.context.coordinators = ["desk", "another"];
      const conflict = await request("read", "preview", { revision });
      assert.deepEqual(conflict.advisory, []);
      assert.deepEqual(conflict.outcomes, consume(publication).findings);
      assert.deepEqual(conflict.outcomes.map(o => o.outcome), Array(7).fill("unknown"));
      assert.equal((await app.api("north", "pull")).status, 409);
      app.context.coordinators = ["desk"];
    } else assert.deepEqual(result.findings, []);
    assert.deepEqual(result.receipt, { scope: "example", revision, appliedAt: app.clock.now, result: "applied" });
    await request("north", "receipt", result.receipt);
    const state = await request("read", "status");
    assert.equal(state.targets[0].applied, revision);
    assert.equal(state.targets[0].stale, false);
    assert.equal(state.targets[1].applied, null);
    assert.deepEqual(state.targets[0].receipts.map(r => r.revision),
      [3, 2, 1].filter(id => id <= revision));
    assert.deepEqual(app.context.objectives, original);
  }
});
