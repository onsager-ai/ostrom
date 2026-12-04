import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  recordedResponse, sanitizeFixture, validateSanitizedFixture,
} from "../../scripts/pwa-gate/sanitize-fixture.mjs";

const fixture = validateSanitizedFixture(JSON.parse(readFileSync(
  new URL("../../qa/fixtures/recorded-live-v1.json", import.meta.url), "utf8",
)));

test("the dashboard recording replays stable owner decisions and ranges", () => {
  assert.equal(fixture.capturedAt, "2026-12-04T14:20:00.000Z");
  assert.equal(fixture.timeZone, "Asia/Shanghai");

  const decisions = recordedResponse(fixture, "/v1/decisions?status=pending&authority=owner") as Array<{
    id: string;
    evidence: { actionUrl?: string; actionLabel?: string };
  }>;
  assert.equal(decisions.length, 2);
  assert.equal(decisions.find(({ id }) => id === "decision-1")?.evidence.actionUrl, undefined);
  assert.deepEqual(decisions.find(({ id }) => id === "decision-2")?.evidence, {
    actionLabel: "Sign in", actionUrl: "https://example.test/sign-in",
  });

  assert.deepEqual(recordedResponse(fixture, "/v1/decisions?status=resolved&authority=owner"), []);
  assert.deepEqual(recordedResponse(fixture, "/v1/factory?tz=Asia%2FShanghai&range=today"),
    fixture.responses["/v1/factory?range=today"]);
  assert.deepEqual(recordedResponse(fixture, "/v1/analytics/summary?tz=Asia%2FShanghai"),
    fixture.responses["/v1/analytics/summary"]);
  assert.equal(recordedResponse(fixture, "/v1/factory?range=unknown"), undefined);
  assert.equal(recordedResponse(fixture, "/v1/unrecorded"), undefined);
});

test("validation rejects unknown paths and fields at any depth", () => {
  assert.throws(() => validateSanitizedFixture({ ...fixture, extras: {} }), /Invalid fixture metadata/);
  const responses = { ...fixture.responses, "/v1/unrecorded": {} };
  assert.throws(() => validateSanitizedFixture({ ...fixture, responses }), /Unexpected recorded response path/);
  assert.throws(() => validateSanitizedFixture({
    ...fixture, responses: { ...fixture.responses, "/v1/health": { ok: true, extras: {} } },
  }), /Unexpected field/);
  assert.throws(() => validateSanitizedFixture({
    ...fixture, responses: { ...fixture.responses, "/v1/goals": [{ weeklyPlan: { krs: [{ score: 1, privateNote: "private" }] } }] },
  }), /Unexpected field/);
  assert.throws(() => validateSanitizedFixture({
    ...fixture, responses: { ...fixture.responses, "/v1/goals": [{ statement: "An arbitrary internal project name" }] },
  }), /Invalid value/);
});

test("validation refuses forbidden values and keys throughout the recording", () => {
  const forbidden = [
    ["fixture", "ts", "net"].join("."),
    [100, 64, 0, 1].join("."),
    ["fixture", "example.test"].join("@"),
    "Bearer fake", "token test", "secret test", "password test", "machine.invalid",
  ];
  for (const value of forbidden) {
    assert.throws(() => validateSanitizedFixture({
      ...fixture, responses: { ...fixture.responses, "/v1/goals": [{ statement: value }] },
    }), /Forbidden data/);
  }
  assert.throws(() => validateSanitizedFixture({
    ...fixture, responses: { ...fixture.responses, "/v1/health": { ok: true, headers: {} } },
  }), /Forbidden data/);
});

test("projection substitutes identities and URLs and drops raw capture fields", () => {
  const responses = structuredClone(fixture.responses);
  delete responses["/v1/dashboard"];
  responses["/v1/dashboard?tz=Asia%2FShanghai"] = fixture.responses["/v1/dashboard"];
  responses["/v1/lanes"] = [{ id: "original-lane", slug: "original-slug", name: "Private Lane" }];
  responses["/v1/hosts"] = [{ hostId: "original-host", label: "machine.invalid" }];
  responses["/v1/agents"] = [{
    id: "original-agent", externalRef: "original-environment/original-thread", hostId: "original-host",
    laneId: "original-lane", label: "Private Session", extra: "private notes",
  }];
  responses["/v1/decisions"] = [{
    id: "original-decision", title: "Private Decision",
    evidence: { actionUrl: "https://machine.invalid/private", actionLabel: "Private action", responseHeaders: {} },
  }];
  responses["/v1/m4/connector-pairings"] = { pairings: [{ userCode: "internal value" }] };
  responses["/v1/unrecorded"] = { text: "private" };
  const raw = { capturedAt: "2026-12-05T14:20:00.000Z", responses, headers: { authorization: "Bearer fixture" } };
  const sanitized = sanitizeFixture(raw);
  assert.deepEqual(sanitized, sanitizeFixture(raw));
  assert.equal(sanitized.capturedAt, fixture.capturedAt);
  assert.ok(sanitized.responses["/v1/dashboard"]);
  assert.equal(sanitized.responses["/v1/unrecorded"], undefined);
  assert.deepEqual(sanitized.responses["/v1/lanes"], [{
    id: "lane-1", slug: "release-engineering", name: "Release Engineering",
  }]);
  assert.deepEqual(sanitized.responses["/v1/hosts"], [{ hostId: "host-alpha", label: "host-alpha" }]);
  const [projectedAgent] = sanitized.responses["/v1/agents"] as Array<Record<string, unknown>>;
  assert.ok(projectedAgent);
  assert.deepEqual(projectedAgent, {
    id: "agent-1", laneId: "lane-1", hostId: "host-alpha", externalRef: "fixture/thread-1", label: "Session 1",
  });
  const [firstDecision] = sanitized.responses["/v1/decisions"] as Array<{ id: string } & Record<string, unknown>>;
  assert.ok(firstDecision);
  const { id, ...projectedDecision } = firstDecision;
  assert.match(id, /^decision-\d+$/);
  assert.deepEqual(projectedDecision, {
    title: "Approve the mobile release", evidence: { actionUrl: "https://example.test/sign-in", actionLabel: "Sign in" },
  });
  assert.deepEqual(sanitized.responses["/v1/m4/connector-pairings"], { pairings: [] });
  assert.doesNotMatch(JSON.stringify(sanitized), /original-|Private|machine\.invalid|responseHeaders|internal value/);
});
