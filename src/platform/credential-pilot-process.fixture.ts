// Synthetic operator process for the crash test. No agent traffic, keys or
// checkpoint contents cross the test channel.
import assert from "node:assert/strict";
import { CredentialPilot } from "./credential-pilot.ts";

if (!process.send) throw new Error("Expected a forked pilot fixture");
const pilot = new CredentialPilot(process.argv[2]!);
assert.deepEqual(pilot.list(), []);
const enroll = (threadId: string) => pilot.enroll(threadId, {
  host: "fixture-host", environmentId: "fixture-env", threadId,
});
const a = enroll("fixture-a");
const b = enroll("fixture-b");
pilot.revoke(a.session.binding_id);
assert.equal(a.call("whoami", {}).denial_reason, "enrollment_inactive");
assert.equal(b.call("whoami", {}).can_write, true);
process.send({ binding: b.session.binding_id, credential: b.session.credential_id });
process.on("disconnect", () => process.exit(1));
process.on("message", (command) => {
  if (command === "pause" || command === "move") {
    const result = b.call("checkpoint_add", {
      kind: "status", summary: "Attempt during roster change", idempotency_key: command,
    });
    process.send!({ exitCode: result.exitCode, reason: result.denial_reason, state: result.write_state });
    return;
  }
  assert.ok(command === "commit" || command === "retry");
  const reply = b.call("checkpoint_add", {
    kind: "status", summary: "Updated the synthetic fixture", idempotency_key: "op_42",
  });
  assert.equal(reply.exitCode, 0);
  if (command === "commit") {
    assert.equal(reply.replayed, false);
    // Terminate after the commit, before a client receives its reply.
    process.kill(process.pid, "SIGKILL");
    return;
  }
  process.send!({ checkpoint: reply.checkpoint_id, replayed: reply.replayed, author: reply.original_author });
});
