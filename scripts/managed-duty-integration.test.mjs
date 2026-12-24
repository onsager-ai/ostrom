// Hosted integration with the pinned AWB binaries. Only synthetic input ever
// reaches the example executable. No service, live credentials or checkout edits.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { at, exampleDuties } from "../src/platform/managed-duties.fixture.ts";

const cli = resolve(process.argv[2] ?? ".awb/target/debug/awb");
const consumer = resolve(process.argv[3] ?? ".awb/target/debug/examples/managed");
const sources = { objectives: ["open", "overdue"] };

function local(home, ...args) {
  return JSON.parse(execFileSync(cli, ["policy", ...args], { env: { AWB_HOME: home }, encoding: "utf8" }));
}

function preview(home, agents, observations) {
  const rules = join(home, "intent.json");
  const context = join(home, "observations.json");
  writeFileSync(rules, JSON.stringify({ agents }));
  writeFileSync(context, JSON.stringify({ role: "coordinator", sources, observations }));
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
  const original = structuredClone(app.context.objectives);
  for (const revision of [1, 2, 3]) {
    app.clock.now = at(["10:00", "11:30", "12:10"][revision - 1]);
    const change = { base: revision - 1, effectiveAt: revision === 2 ? at("12:00") : app.clock.now };
    if (revision === 3) await request("edit", "rollback", { ...change, restoreFrom: 1 });
    else await request("edit", "draft", { ...change, enabled: revision === 2 });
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
      app.clock.now = at("12:05");
      app.context.targets[0].online = true;
    }
    const publication = await request("north", "pull");
    const input = app.input(publication);
    const result = JSON.parse(execFileSync(consumer, [], { input: JSON.stringify(input), encoding: "utf8", env: {} }));
    const view = await request("read", "preview", { revision });
    assert.deepEqual(view.outcomes, result.findings);
    assert.deepEqual(view.advisory, revision === 2 ? ["A"] : []);
    const context = join(home, "observations.json");
    writeFileSync(context, JSON.stringify({ role: input.role, sources, observations: input.observations }));
    const draft = revision === 3 ? local(home, "rollback", "1", context)
      : preview(home, publication.agents, input.observations);
    assert.equal(draft.revision, revision);
    assert.deepEqual(draft.permissionChanges, []);
    local(home, "approve", String(revision), draft.digest);
    const standalone = local(home, "apply", String(revision), context);
    assert.deepEqual(standalone.findings, result.findings);
    if (revision === 2) {
      assert.deepEqual(result.findings.map(f => [f.id, f.outcome]), [
        ["A", "matched"], ["B", "held"], ["C", "clear"], ["D", "clear"],
        ["E", "unknown"], ["F", "unknown"], ["G", "unknown"],
      ]);
    } else assert.deepEqual(result.findings, []);
    assert.deepEqual(result.receipt, { scope: "example", revision, appliedAt: app.clock.now, result: "applied" });
    await request("north", "receipt", result.receipt);
    const state = await request("read", "status");
    assert.equal(state.targets[0].applied, revision);
    assert.equal(state.targets[0].stale, false);
    assert.equal(state.targets[1].applied, null);
    assert.deepEqual(app.context.objectives, original);
  }
});
