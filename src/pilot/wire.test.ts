import assert from "node:assert/strict";
import { test } from "node:test";

import { parsePilotHandbacks, parsePilotRecord } from "./wire.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";
const handback = (id: string, verdict: string, head: string) =>
  `Pilot-Handback: schema=awb-handback/v1 · attempt_id=${id} · job_kind=repo-change · tier=sol · attempt_n=1` +
  ` · attempt_outcome=accepted · failure_reason=null · verdict=${verdict} · head_sha=${head}`;
const id1 = "123e4567-e89b-42d3-a456-000000000001";
const id2 = "123e4567-e89b-42d3-a456-000000000002";

test("handback verdict and head SHA are independently nullable", () => {
  assert.equal((parsePilotHandbacks(handback(id1, "null", sha)) as { fields: { headSha: string } }[])[0]?.fields.headSha, sha);
  assert.equal((parsePilotHandbacks(handback(id1, "pass", "null")) as { fields: { verdict: string } }[])[0]?.fields.verdict, "pass");
});

test("multiple distinct handbacks parse with and without a trailing Outcome", () => {
  const pair = `${handback(id1, "null", sha)}\n${handback(id2, "pass", "null")}`;
  assert.equal((parsePilotHandbacks(pair) as unknown[]).length, 2);
  assert.equal((parsePilotHandbacks(`${pair}\nOutcome: completed`) as unknown[]).length, 2);
  assert.deepEqual(parsePilotHandbacks(`${handback(id1, "pass", sha)}\n${handback(id1, "pass", sha)}`), {
    kind: "handback", invalid: "malformed",
  });
});

test("canonical and short review verdict forms have identical fields", () => {
  assert.deepEqual(parsePilotRecord(`Review-Verdict: verdict=pass · head_sha=${sha}`, "review"),
    parsePilotRecord(`Review-Verdict: pass head=${sha}`, "review"));
});
