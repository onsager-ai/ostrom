import assert from "node:assert/strict";
import { test } from "node:test";

import { parsePilotHandbacks, parsePilotRecord } from "./wire.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";
const handback = (id: string, verdict: string, head: string) =>
  `Pilot-Handback: schema=awb-handback/v1 · attempt_id=${id} · job_kind=repo-change · tier=sol · attempt_n=1` +
  ` · attempt_outcome=accepted · failure_reason=null · verdict=${verdict} · head_sha=${head}`;
const id1 = "123e4567-e89b-42d3-a456-000000000001";
const id2 = "123e4567-e89b-42d3-a456-000000000002";
const malformed = [{ kind: "handback", invalid: "malformed" }];

test("handback verdict and head SHA are independently nullable", () => {
  const fields = { attemptId: id1, jobKind: "repo-change", tier: "sol", attemptN: 1, outcome: "accepted", failureReason: null };
  assert.deepEqual(parsePilotHandbacks(handback(id1, "null", sha)), [
    { kind: "handback", fields: { ...fields, verdict: null, headSha: sha } },
  ]);
  assert.deepEqual(parsePilotHandbacks(handback(id1, "pass", "null")), [
    { kind: "handback", fields: { ...fields, verdict: "pass", headSha: null } },
  ]);
  assert.deepEqual(parsePilotHandbacks(handback(id1, "null", sha.slice(1))), malformed);
  assert.deepEqual(parsePilotHandbacks(handback(id1, "unknown", "null")), malformed);
});

test("multiple distinct handbacks parse with and without a trailing Outcome", () => {
  const pair = `${handback(id1, "null", sha)}\n${handback(id2, "pass", "null")}`;
  const records = parsePilotHandbacks(pair);
  assert.equal(records?.length, 2);
  assert.deepEqual(parsePilotHandbacks(`${pair}\nOutcome: completed`), records);
  assert.deepEqual(parsePilotHandbacks(
    `${handback(id1, "null", sha)}\n\n${handback(id2, "pass", "null")}\nOutcome: completed`,
  ), malformed);
});

test("duplicate handback IDs reject the turn even when their case differs", () => {
  for (const duplicate of [id1, id1.toUpperCase()]) {
    assert.deepEqual(parsePilotHandbacks(`${handback(id1, "pass", sha)}\n${handback(duplicate, "pass", sha)}`), malformed);
  }
});

test("unsupported handback schemas without IDs remain unsupported", () => {
  const line = "Pilot-Handback: schema=awb-handback/v2";
  const unsupported = { kind: "handback", invalid: "unsupported_schema" };
  assert.deepEqual(parsePilotHandbacks(`${line}\n${line}\nOutcome: completed`), [unsupported, unsupported]);
});

test("canonical and short review verdict forms have identical fields", () => {
  for (const verdict of ["pass", "fail", "blocked"]) {
    const expected = { kind: "review", fields: { verdict, headSha: sha } };
    assert.deepEqual(parsePilotRecord(`Review-Verdict: verdict=${verdict} · head_sha=${sha}`, "review"), expected);
    assert.deepEqual(parsePilotRecord(`Review-Verdict: ${verdict} head=${sha}`, "review"), expected);
  }
  for (const line of [`unknown head=${sha}`, `pass head=${sha.slice(1)}`]) {
    assert.deepEqual(parsePilotRecord(`Review-Verdict: ${line}`, "review"), { kind: "review", invalid: "malformed" });
  }
});
