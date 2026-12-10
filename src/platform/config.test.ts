import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadLaneDisplayMetadata, loadPlatformDisplayConfig } from "./config.ts";
import { invertRepoAliases, repositoriesForLane } from "./repo-aliases.ts";

test("lane display metadata loads only an explicitly configured, valid YAML file", async (t) => {
  assert.equal(await loadLaneDisplayMetadata({}), undefined);
  const dir = mkdtempSync(join(tmpdir(), "ostrom-lane-display-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "lanes.yml");
  const env = { OSTROM_LANE_DISPLAY_FILE: path };
  await assert.rejects(loadLaneDisplayMetadata(env), /cannot read OSTROM_LANE_DISPLAY_FILE/);
  writeFileSync(path, `lanes:
  example: {canonicalRepo: Example-Org/Core, ownerProjectId: sample-project}
  another: {logoRepo: Example-Org/Assets, logoPath: icons/mark.svg}
  third: {}
`);
  assert.deepEqual(await loadLaneDisplayMetadata(env), new Map<string, object>([
    ["example", { canonicalRepo: "example-org/core", ownerProjectId: "sample-project" }],
    ["another", { logoRepo: "example-org/assets", logoPath: "icons/mark.svg" }],
    ["third", {}],
  ]));

  for (const [source, error] of [
    ["lanes: {", /invalid YAML in OSTROM_LANE_DISPLAY_FILE/],
    ["lanes: {example: {}, example: {}}", /invalid YAML in OSTROM_LANE_DISPLAY_FILE/],
    ["version: 1", /OSTROM_LANE_DISPLAY_FILE.lanes/],
    ["lanes: []", /OSTROM_LANE_DISPLAY_FILE.lanes/],
    ["lanes: {Bad: {}}", /invalid lane slug/],
    ["lanes: {example: null}", /expected an object/],
    ["lanes: {example: {canonicalRepo: https://example.com/repo}}", /canonicalRepo/],
    ["lanes: {example: {ownerProjectId: 42}}", /ownerProjectId/],
    ["lanes: {example: {logoRepo: example-org/assets}}", /must be set together/],
    ["lanes: {example: {logoRepo: example-org/assets, logoPath: ../mark.svg}}", /logoPath/],
    [`lanes: {example: {ownerProjectId: ${"x".repeat(257)}}}`, /ownerProjectId/],
    [`lanes: {example: {ownerProjectId: ${"x".repeat(129)}}}`, /at most 128 characters/],
  ] as const) {
    writeFileSync(path, source);
    await assert.rejects(loadLaneDisplayMetadata(env), error);
  }
  writeFileSync(path, "x".repeat(64 * 1024 + 1));
  await assert.rejects(loadLaneDisplayMetadata(env), /no larger than 65536 bytes/);
});

test("display configuration defaults to unrestricted digest owners and no aliases or prompt baseline", () => {
  const config = loadPlatformDisplayConfig({
    OSTROM_DIGEST_MERGE_OWNERS: "  ",
    OSTROM_LANE_REPO_ALIASES: "  ",
    OSTROM_PROMPT_BASELINE_PER_DAY: "  ",
    OSTROM_PROMPT_BASELINE_LABEL: "Unused",
  });
  assert.deepEqual(config, {
    digestMergeOwners: null, repoAliases: {}, promptBaseline: null,
    hostAlertOwner: null, defaultPolicyOwner: null, decisionDeliveryTarget: null, silentLaneHours: 24,
  });
  assert.deepEqual(repositoriesForLane("Ops", ["Org/Explicit"]), ["ops", "org/explicit"]);
  assert.equal(invertRepoAliases().size, 0);
});

test("display configuration normalizes owners and validates aliases and prompt baselines", () => {
  const config = loadPlatformDisplayConfig({
    OSTROM_DIGEST_MERGE_OWNERS: " First-Org, SECOND, ",
    OSTROM_LANE_REPO_ALIASES: '{"ops":["operations","status.example"]}',
    OSTROM_PROMPT_BASELINE_PER_DAY: "53.3",
    OSTROM_PROMPT_BASELINE_LABEL: " Nov ",
    OSTROM_PROMPT_BASELINE_SOURCE: " Historical measurements ",
    OSTROM_HOST_ALERT_OWNER: " Fleet ",
    OSTROM_DEFAULT_POLICY_OWNER: " Operations ",
    OSTROM_DECISION_DELIVERY_TARGET: " Decision desk ",
    OSTROM_SILENT_LANE_HOURS: "36.5",
  });
  assert.deepEqual(config, {
    digestMergeOwners: ["first-org", "second"], repoAliases: { ops: ["operations", "status.example"] },
    promptBaseline: { perDay: 53.3, label: "Nov", source: "Historical measurements" },
    hostAlertOwner: "Fleet", defaultPolicyOwner: "Operations", decisionDeliveryTarget: "Decision desk", silentLaneHours: 36.5,
  });
  assert.deepEqual(repositoriesForLane("ops", [], config.repoAliases), ["ops", "operations", "status.example"]);
  assert.equal(invertRepoAliases(config.repoAliases).get("status.example"), "ops");

  for (const input of ["{", "null", "[]", '{"Ops":["valid"]}', '{"ops":["Org/repo"]}', '{"ops":"invalid"}']) {
    assert.throws(() => loadPlatformDisplayConfig({ OSTROM_LANE_REPO_ALIASES: input }), /OSTROM_LANE_REPO_ALIASES/);
  }
  for (const input of ["0", "-1", "Infinity", "NaN"]) {
    assert.throws(() => loadPlatformDisplayConfig({ OSTROM_PROMPT_BASELINE_PER_DAY: input }), /OSTROM_PROMPT_BASELINE_PER_DAY/);
    assert.throws(() => loadPlatformDisplayConfig({ OSTROM_SILENT_LANE_HOURS: input }), /OSTROM_SILENT_LANE_HOURS/);
  }
  assert.throws(() => loadPlatformDisplayConfig({ OSTROM_DIGEST_MERGE_OWNERS: "org/repo" }), /OSTROM_DIGEST_MERGE_OWNERS/);
});
