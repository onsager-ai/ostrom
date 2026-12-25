import assert from "node:assert/strict";
import test from "node:test";

import { readPlatformVersion } from "./build.ts";
import type { PilotCall } from "./credential-pilot.ts";
import { callPilotTool, runPilotCli } from "./credential-pilot-client.ts";

test("pilot CLI reports the local version without calling the service", () => {
  const neverCall: PilotCall = () => assert.fail("version reached the service");
  const version = readPlatformVersion();
  const display = version.sha === null ? "unknown" : `${version.shortSha} (${version.sha})${version.dirty ? " dirty" : ""}`;
  assert.deepEqual(runPilotCli(["version"], neverCall), { exitCode: 0, output: display + "\n" });
  for (const argv of [["--json", "version"], ["version", "--json"]]) {
    const result = runPilotCli(argv, neverCall);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.output), version);
  }
  assert.equal(runPilotCli(["version", "--lane", "quiet"], neverCall).exitCode, 2);
});

test("pilot CLI maps the five commands and preserves service values", () => {
  const cases = [
    [["whoami"], "whoami", {}],
    [["lane", "checkin", "--lane", "quiet"], "lane_checkin", { lane: "quiet" }],
    [["checkpoint", "add", "--kind", "status", "--summary", "Making progress", "--owner-line", "Next step", "--idempotency-key", "op_42"],
      "checkpoint_add", { kind: "status", summary: "Making progress", owner_line: "Next step", idempotency_key: "op_42" }],
    [["checkpoint", "list", "--limit=1", "--idempotency-key", "op_42"], "checkpoint_list", { limit: 1, idempotency_key: "op_42" }],
    [["checkpoint", "show", "cp_42", "--lane=quiet"], "checkpoint_show", { id: "cp_42", lane: "quiet" }],
  ] as const;
  for (const [argv, name, args] of cases) {
    const receipt = { checkpoint_id: "cp_42", original_author: "manager-a" };
    const reply = { exitCode: 0, lane: "quiet", identity_assurance: "enrolled_key_only",
      ...(name === "checkpoint_add" && { ...receipt, write_state: "committed", replayed: false, idempotency_key: args.idempotency_key }),
      ...(name === "checkpoint_list" && { checkpoints: [receipt] }),
      ...(name === "checkpoint_show" && { checkpoint: receipt }),
    };
    const call: PilotCall = (tool, passed) => {
      assert.equal(tool, name);
      assert.deepEqual(passed, args);
      return reply;
    };
    const cli = runPilotCli(["--json", ...argv], call);
    assert.equal(cli.exitCode, 0);
    assert.deepEqual(JSON.parse(cli.output), reply);
    const text = runPilotCli([...argv], call).output;
    assert.match(text, /lane: quiet/);
    if (name.startsWith("checkpoint_")) assert.match(text, /cp_42/);
    assert.deepEqual(callPilotTool(name, args, call).structuredContent, reply);
  }
});

test("pilot clients explicitly deny unknown operations and preserve authorization inputs", () => {
  const neverCall: PilotCall = () => assert.fail("request reached the service");
  const unknown = runPilotCli(["checkpoint", "delete", "cp_42"], neverCall);
  assert.equal(unknown.exitCode, 3);
  assert.match(unknown.output, /Unknown pilot request/);
  assert.doesNotMatch(unknown.output, /write state/);
  const unknownTool = callPilotTool("checkpoint.add", {}, neverCall);
  assert.equal(unknownTool.isError, true);
  assert.match(unknownTool.content[0]!.text, /checkpoint_add/);
  assert.doesNotMatch(unknownTool.content[0]!.text, /checkpoint add/);
  assert.equal(unknownTool.structuredContent.exitCode, 3);
  assert.equal(Object.hasOwn(unknownTool.structuredContent, "write_state"), false);
  assert.equal(runPilotCli(["session", "enroll"], neverCall).exitCode, 3);
  assert.equal(callPilotTool("session_enroll", {}, neverCall).structuredContent.exitCode, 3);

  const laneMismatch = runPilotCli(["lane", "checkin", "--lane", "other"], (name, args) => {
    assert.equal(name, "lane_checkin");
    assert.deepEqual(args, { lane: "other" });
    return { exitCode: 3, error_code: "access_denied", denial_reason: "lane_mismatch", lane: "quiet" };
  });
  assert.equal(laneMismatch.exitCode, 3);
  assert.match(laneMismatch.output, /lane: quiet/);
  assert.doesNotMatch(laneMismatch.output, /other/);

  const override = { idempotency_key: "op_42", kind: "status", summary: "Making progress", caller_thread: "other" };
  const denyOverride: PilotCall = (name, args) => {
    assert.equal(name, "checkpoint_add");
    assert.deepEqual(args, override);
    return { exitCode: 3, error_code: "access_denied", denial_reason: "identity_override_denied", write_state: "not_written" };
  };
  const cli = runPilotCli(["checkpoint", "add", "--kind", "status", "--summary", "Making progress",
    "--idempotency-key", "op_42", "--caller-thread", "other"], denyOverride);
  assert.equal(cli.exitCode, 3);
  assert.match(cli.output, /Remove the identity override/);
  assert.equal(callPilotTool("checkpoint_add", override, denyOverride).structuredContent.denial_reason, "identity_override_denied");
});

test("pilot CLI reports parser errors without write state on reads", () => {
  const neverCall: PilotCall = () => assert.fail("invalid request reached the service");
  for (const argv of [["checkpoint", "list", "--limit", "1", "--limit", "2"], ["whoami", "unexpected"]]) {
    const result = runPilotCli(["--json", ...argv], neverCall);
    assert.equal(result.exitCode, 2);
    assert.equal(Object.hasOwn(JSON.parse(result.output), "write_state"), false);
  }
  const write = runPilotCli(["--json", "checkpoint", "add", "unexpected"], neverCall);
  assert.equal(write.exitCode, 2);
  assert.equal(JSON.parse(write.output).write_state, "not_written");
});

test("inactive enrollment directs both callers to the operator with the binding and operation key", () => {
  const inactive: PilotCall = () => ({
    exitCode: 3, error_code: "access_denied", denial_reason: "enrollment_inactive", binding_id: "binding_42",
  });
  const cli = runPilotCli(["checkpoint", "list", "--idempotency-key", "op_42"], inactive);
  const mcp = callPilotTool("checkpoint_list", { idempotency_key: "op_42" }, inactive);
  assert.equal(cli.exitCode, 3);
  assert.equal(mcp.isError, true);
  assert.equal(mcp.structuredContent.binding_id, "binding_42");
  assert.equal(mcp.structuredContent.idempotency_key, "op_42");
  assert.equal(Object.hasOwn(mcp.structuredContent, "write_state"), false);
  for (const text of [cli.output, mcp.content[0]!.text]) {
    assert.match(text, /pilot answered and is reachable/);
    assert.match(text, /Give the operator/);
    assert.match(text, /Only the operator can enroll/);
    assert.match(text, /binding id: binding_42/);
    assert.match(text, /idempotency key: op_42/);
    assert.doesNotMatch(text, /session enroll/);
  }
});

test("pilot clients show permitted actions and guide checkpoint read failures", () => {
  const scope: PilotCall = () => ({
    exitCode: 3, error_code: "access_denied", denial_reason: "scope_insufficient", write_state: "not_written",
    allowed_actions: ["checkpoint.status.add"],
  });
  const cliScope = runPilotCli(["checkpoint", "add", "--kind", "decision", "--idempotency-key", "op_42"], scope);
  const mcpScope = callPilotTool("checkpoint_add", { kind: "decision", idempotency_key: "op_42" }, scope);
  assert.deepEqual(mcpScope.structuredContent.allowed_actions, ["checkpoint.status.add"]);
  for (const text of [cliScope.output, mcpScope.content[0]!.text]) {
    assert.match(text, /allowed actions: \["checkpoint\.status\.add"\]/);
  }

  const unavailable: PilotCall = () => ({
    exitCode: 3, error_code: "access_denied", denial_reason: "checkpoint_unavailable",
  });
  const cliUnavailable = runPilotCli(["checkpoint", "show", "cp_42"], unavailable);
  const mcpUnavailable = callPilotTool("checkpoint_show", { id: "cp_42" }, unavailable);
  assert.equal(cliUnavailable.exitCode, 3);
  assert.equal(mcpUnavailable.isError, true);
  assert.equal(Object.hasOwn(mcpUnavailable.structuredContent, "write_state"), false);
  for (const text of [cliUnavailable.output, mcpUnavailable.content[0]!.text]) {
    assert.match(text, /List checkpoints in your authorized lane/);
    assert.doesNotMatch(text, /cp_42/);
  }
});

test("pilot CLI recovers a generated operation key after a lost reply without retrying", () => {
  let submittedKey: unknown;
  let writes = 0;
  const call: PilotCall = (name, args) => {
    if (name === "checkpoint_add") {
      writes++;
      submittedKey = args.idempotency_key;
      throw new Error("synthetic lost reply");
    }
    assert.equal(name, "checkpoint_list");
    assert.deepEqual(args, { idempotency_key: submittedKey, limit: 1 });
    return { exitCode: 0, checkpoints: [{ checkpoint_id: "cp_42", original_author: "manager-a" }] };
  };
  const failure = runPilotCli(["checkpoint", "add", "--kind", "status", "--summary", "Making progress"], call);
  assert.equal(failure.exitCode, 5);
  assert.equal(typeof submittedKey, "string");
  assert.match(failure.output, /write state: unknown/);
  assert.doesNotMatch(failure.output, /synthetic lost reply/);
  const command = `ostrom checkpoint list --idempotency-key ${submittedKey} --limit 1`;
  assert.ok(failure.output.includes(command));
  assert.match(runPilotCli(command.split(" ").slice(1), call).output, /cp_42/);
  assert.equal(writes, 1);
});

test("pilot MCP requires a caller key and returns structured reconciliation on a lost reply", () => {
  for (const args of [{}, { idempotency_key: " " }, { idempotency_key: 42 }]) {
    const missing = callPilotTool("checkpoint_add", args, () => assert.fail("missing key reached the service"));
    assert.equal(missing.structuredContent.exitCode, 2);
    assert.equal(missing.structuredContent.error_code, "validation_error");
    assert.equal(missing.structuredContent.write_state, "not_written");
  }
  let attempts = 0;
  const args = { idempotency_key: "op_42", kind: "status", summary: "Making progress" };
  const failure = callPilotTool("checkpoint_add", args, (name, input) => {
    assert.equal(name, "checkpoint_add");
    assert.deepEqual(input, args);
    attempts++;
    throw new Error("synthetic lost reply");
  });
  assert.equal(attempts, 1);
  assert.equal(failure.isError, true);
  assert.match(failure.content[0]!.text, /checkpoint_list/);
  assert.doesNotMatch(failure.content[0]!.text, /ostrom checkpoint list/);
  assert.deepEqual(failure.structuredContent, {
    exitCode: 5, write_state: "unknown", error_code: "unconfirmed", idempotency_key: "op_42",
    reconcile_action: { tool: "checkpoint_list", args: { idempotency_key: "op_42", limit: 1 } },
  });
  const cli = runPilotCli(["--json", "checkpoint", "add", "--idempotency-key", "op_42",
    "--kind", "status", "--summary", "Making progress"], () => { throw new Error("synthetic lost reply"); });
  assert.deepEqual(JSON.parse(cli.output), failure.structuredContent);
});

test("pilot clients distinguish conflict from confirmed pre-send unavailability", () => {
  const argv = ["checkpoint", "add", "--kind", "status", "--summary", "Changed", "--idempotency-key", "op_42"];
  const args = { kind: "status", summary: "Changed", idempotency_key: "op_42" };
  const conflict: PilotCall = () => ({ exitCode: 6, write_state: "not_written", error_code: "idempotency_conflict" });
  const cli = runPilotCli(argv, conflict);
  assert.equal(cli.exitCode, 6);
  assert.match(cli.output, /ostrom checkpoint list --idempotency-key op_42 --limit 1/);
  const json = JSON.parse(runPilotCli([...argv, "--json"], conflict).output);
  assert.equal(json.write_state, "not_written");
  assert.equal(json.error_code, "idempotency_conflict");
  assert.deepEqual(json.reconcile_action, { tool: "checkpoint_list", args: { idempotency_key: "op_42", limit: 1 } });
  assert.deepEqual(callPilotTool("checkpoint_add", args, conflict).structuredContent, json);

  const unavailable: PilotCall = () => ({ exitCode: 4, write_state: "not_written", error_code: "unavailable_not_sent" });
  assert.equal(runPilotCli(argv, unavailable).exitCode, 4);
  const beforeSend = callPilotTool("checkpoint_add", args, unavailable).structuredContent;
  assert.equal(beforeSend.exitCode, 4);
  assert.equal(beforeSend.error_code, "unavailable_not_sent");
  assert.equal(beforeSend.reconcile_action, undefined);
});
