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
const dispatch = `Pilot-Dispatch: schema=awb-dispatch/v1 · attempt_id=${id1} · job_kind=repo-change · tier=sol · attempt_n=1`;
const review = `Review-Verdict: verdict=pass · head_sha=${sha}`;
const prStatus = `PR https://github.com/fixture/repo/pull/42, head ${sha}, checks and reviews pending`;

test("canonical tags accept trailing whitespace and CRLF", () => {
  const handbackLine = handback(id1, "pass", sha);
  assert.deepEqual(parsePilotRecord(`${dispatch}  \r\nRest of the brief`), {
    kind: "dispatch", fields: { attemptId: id1, jobKind: "repo-change", tier: "sol", attemptN: 1 },
  });
  assert.deepEqual(parsePilotRecord(`${review}\t \r`), { kind: "review", fields: { verdict: "pass", headSha: sha } });
  assert.deepEqual(parsePilotRecord(`${handbackLine}  \r\nOutcome: completed`), parsePilotRecord(handbackLine));
  assert.deepEqual(parsePilotHandbacks(`${handbackLine} \t\r\nOutcome: completed`), parsePilotHandbacks(handbackLine));
});

test("closing blocks accept PR status, Workbench footers and blank lines after Outcome", () => {
  const handbackLine = handback(id1, "pass", sha);
  const pair = `${handbackLine}\n${handback(id2, "null", "null")}`;
  const closing = `\nOutcome: completed\r\n\r\n${prStatus} \r\n-- WB_MSG kind=result re=none\r\n \t\r\n`;
  assert.deepEqual(parsePilotRecord(`${review}${closing}`), parsePilotRecord(review));
  assert.deepEqual(parsePilotRecord(`${handbackLine}${closing}`), parsePilotRecord(handbackLine));
  assert.deepEqual(parsePilotHandbacks(`${pair}${closing}`), parsePilotHandbacks(pair));
});

test("footers require an adjacent closing block and allow only recognized trailing lines", () => {
  const handbackLine = handback(id1, "pass", sha);
  for (const closing of [
    `\nIntervening prose\nOutcome: completed\n${prStatus}`,
    `\n\nOutcome: completed\n${prStatus}`,
    `\nOutcome: completed\n${prStatus}\nUnexpected prose`,
    "\nOutcome: completed\n-- WB_MSG_extra",
  ]) {
    assert.deepEqual(parsePilotRecord(`${review}${closing}`), { kind: "review", invalid: "malformed" });
    assert.deepEqual(parsePilotRecord(`${handbackLine}${closing}`), malformed[0]);
    assert.deepEqual(parsePilotHandbacks(`${handbackLine}${closing}`), malformed);
  }
});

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
