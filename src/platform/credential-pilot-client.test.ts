import assert from "node:assert/strict";
import test from "node:test";

import type { PilotCall } from "./credential-pilot.ts";
import { callPilotTool, runPilotCli } from "./credential-pilot-client.ts";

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
    const receipt = name === "checkpoint_add"
      ? { write_state: "committed", checkpoint_id: "cp_42", original_author: "manager-a", replayed: false, idempotency_key: args.idempotency_key }
      : {};
    const reply = { exitCode: 0, lane: "quiet", identity_assurance: "enrolled_key_only", ...receipt };
    const call: PilotCall = (tool, passed) => {
      assert.equal(tool, name);
      assert.deepEqual(passed, args);
      return reply;
    };
    const cli = runPilotCli(["--json", ...argv], call);
    assert.equal(cli.exitCode, 0);
    assert.deepEqual(JSON.parse(cli.output), reply);
    assert.match(runPilotCli([...argv], call).output, /lane: quiet/);
    assert.deepEqual(callPilotTool(name, args, call).structuredContent, reply);
  }
});

test("pilot clients explicitly deny unknown operations and preserve authorization inputs", () => {
  const neverCall: PilotCall = () => assert.fail("request reached the service");
  const unknown = runPilotCli(["checkpoint", "delete", "cp_42"], neverCall);
  assert.equal(unknown.exitCode, 3);
  assert.match(unknown.output, /Unknown pilot request/);
  const unknownTool = callPilotTool("checkpoint.add", {}, neverCall);
  assert.equal(unknownTool.isError, true);
  assert.equal(unknownTool.structuredContent.exitCode, 3);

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
