import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  recordedResponse, sanitizeFixture, validateSanitizedFixture,
} from "../../scripts/pwa-gate/sanitize-fixture.mjs";

const fixture = validateSanitizedFixture(JSON.parse(readFileSync(
  new URL("../../qa/fixtures/recorded-live-v1.json", import.meta.url), "utf8",
)));

test("every recorded API response is under the polling payload limit", () => {
  const MAX_POLLING_PAYLOAD_BYTES = 500_000;
  for (const [path, response] of Object.entries(fixture.responses)) {
    if (!path.startsWith("/v1/")) continue;
    const bytes = Buffer.byteLength(JSON.stringify(response), "utf8");
    assert(bytes < MAX_POLLING_PAYLOAD_BYTES,
      `${path} serializes to ${bytes} bytes (must be under ${MAX_POLLING_PAYLOAD_BYTES} bytes)`);
  }
});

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

test("the recording replays lane checkpoints and capped announcements", () => {
  const checkpoints = fixture.responses["/v1/checkpoints"] as Array<{ laneSlug: string }>;
  assert.deepEqual(recordedResponse(fixture, "/v1/checkpoints?lane=release-engineering&limit=20"), [checkpoints[0], checkpoints[1], checkpoints[3]]);
  assert.deepEqual(recordedResponse(fixture, "/v1/checkpoints?lane=documentation"), [checkpoints[2]]);
  assert.deepEqual(recordedResponse(fixture, "/v1/checkpoints?lane=maintenance"), []);
  assert.deepEqual(recordedResponse(fixture, "/v1/checkpoints?lane=release-engineering&limit=1"), checkpoints.slice(0, 1));
  const announcements = fixture.responses["/v1/announcements"] as unknown[];
  assert.deepEqual(recordedResponse(fixture, "/v1/announcements?limit=20"), announcements);
  assert.deepEqual(recordedResponse(fixture, "/v1/announcements?limit=1"), announcements.slice(0, 1));
});

test("the recording replays the same Recent shipment once and serves its original context", () => {
  const pastDay = recordedResponse(fixture, "/v1/dashboard/recent?range=24h") as { items: { category: string; href: string }[] };
  const pastWeek = recordedResponse(fixture, "/v1/dashboard/recent?range=7d") as typeof pastDay;
  assert.equal(pastDay.items.filter(({ category }) => category === "Shipped").length, 1);
  assert.equal(pastDay.items.length, 3);
  assert.equal(pastWeek.items.length, 4);
  const detail = recordedResponse(fixture, "/v1/checkpoints?id=checkpoint-1&lane=release-engineering") as { summary: string };
  assert.equal(detail.summary, "Complete mobile QA");
  assert.equal(pastDay.items[0]?.href, "#lane/release-engineering?target=checkpoint%3Acheckpoint-1");
});

test("the recording replays bounded open and recent PRs", () => {
  const path = "/v1/prs";
  const [open] = fixture.responses[path] as Array<{ number: number; state: string }>;
  const closed = { ...open, number: 20, state: "closed", lastWakeAt: "2026-12-03T12:00:00Z" };
  const merged = { ...open, number: 21, state: "merged", mergedAt: "2026-11-01T12:00:00Z" };
  const replay = { ...fixture, responses: { ...fixture.responses, [path]: [closed, merged, open] } };
  assert.deepEqual(recordedResponse(replay, path + "?state=open&limit=200"), [open]);
  const recent = path + "?openOrSince=2026-11-27T14%3A00%3A00.000Z";
  assert.deepEqual(recordedResponse(replay, recent + "&limit=200"), [open, closed]);
  assert.deepEqual(recordedResponse(replay, recent + "&offset=1&limit=1"), [closed]);
  const firstPage = Array.from({ length: 200 }, (_, index) => ({ ...open, number: index + 101 }));
  const paged = { ...fixture, responses: { ...fixture.responses, [path]: [closed, merged, ...firstPage] } };
  assert.deepEqual(recordedResponse(paged, recent + "&limit=200"), firstPage);
  assert.deepEqual(recordedResponse(paged, recent + "&limit=200&offset=200"), [closed]);
});

test("Semon analytics replays task pricing, spend and checkpoint summaries", () => {
  const path = "/v1/semon/analytics";
  const report = recordedResponse(fixture, path) as ReturnType<typeof import("./semon-api.ts").readSemonAnalytics>;
  assert.deepEqual(report, fixture.responses[path]);
  assert.deepEqual(recordedResponse(fixture, `${path}?tz=${encodeURIComponent(fixture.timeZone)}`), report);
  assert.deepEqual(report.tasks?.tasks.map(({ pricingStatus }) => pricingStatus), ["partly_priced", "not_priced", "exact"]);
  assert.equal(report.spend?.pricingCoverage.today.unpriced_pct, 3.6);
  assert.equal(report.checkpoints?.sources.length, 4);
});

test("Semon fixture projection aliases identities and strips arbitrary text and unexpected fields", () => {
  const path = "/v1/semon/analytics";
  const report = recordedResponse(fixture, path) as ReturnType<typeof import("./semon-api.ts").readSemonAnalytics>;
  assert(report.tasks && report.checkpoints);
  const responses = { ...fixture.responses, [path]: {
    ...report, tasks: { ...report.tasks, tasks: [{
      ...report.tasks.tasks[0], threadId: "raw-thread-ref", taskId: "raw-task-ref", host: "machine.invalid",
      lane: "raw-lane-slug", laneName: "Private Lane", replies: [{ text: "Unapproved private text" }],
    }] },
    checkpoints: { ...report.checkpoints, sources: [{
      ...report.checkpoints.sources[0], host: "machine.invalid", cause: "Unapproved private cause",
    }], alerts: { anyPendingOlderThan120s: false, missingHeartbeatSources: ["machine.invalid/claude"] } },
  } };
  const sanitized = sanitizeFixture({ capturedAt: fixture.capturedAt, responses });
  const projected = sanitized.responses[path] as typeof report;
  const task = projected.tasks?.tasks[0];
  const checkpoint = projected.checkpoints?.sources[0];
  assert(task && checkpoint);
  assert.match(task.threadId, /^thread-\d+$/);
  assert.match(task.taskId, /^task-\d+$/);
  assert.match(task.lane, /^lane-\d+$/);
  assert.match(task.laneName ?? "", /^Lane \d+$/);
  assert.match(task.host, /^host-(?:alpha|beta|control|\d+)$/);
  assert.equal(checkpoint.host, task.host);
  assert.equal(checkpoint.cause, "cause unknown");
  assert.deepEqual(projected.checkpoints?.alerts.missingHeartbeatSources, [`${checkpoint.host}/claude`]);
  assert.doesNotMatch(JSON.stringify(projected), /raw-|Private|private|machine\.invalid|Unapproved|replies/);
  assert.throws(() => validateSanitizedFixture({
    ...sanitized, responses: { ...sanitized.responses, [path]: {
      ...projected, tasks: { ...projected.tasks, tasks: [{ ...task, privateNote: "extra" }] },
    } },
  }), /Unexpected field/);
});

test("feed projection strips thread IDs and replaces raw text, evidence, identities and timestamps", () => {
  const responses = {
    ...fixture.responses,
    "/v1/lanes": [{ id: "raw-lane", slug: "raw-slug", name: "Private Lane" }],
    "/v1/checkpoints": [{
      id: "raw-checkpoint", laneId: "raw-lane", laneSlug: "raw-slug", laneName: "Private Lane",
      kind: "shipped", summary: "Private summary", evidence: { url: "Private evidence" }, refId: "raw-ref",
      actorThread: "raw-thread", createdAt: "2026-12-05T14:00:00.000Z",
    }],
    "/v1/announcements": [{
      id: "raw-announcement", authorLaneId: "raw-lane", authorLaneSlug: "raw-slug", authorLaneName: "Private Lane",
      priority: "action", title: "Private title", body: "Private body", scopeLanes: ["raw-slug"],
      evidence: "Private evidence", authorThread: "raw-thread", createdAt: "2026-12-05T13:59:00.000Z",
      expiresAt: "2026-12-06T14:20:00.000Z", readCount: 1, targetLaneCount: 1, readByLaneSlugs: ["raw-slug"],
    }],
  };
  const sanitized = sanitizeFixture({ capturedAt: "2026-12-05T14:20:00.000Z", responses });
  assert.deepEqual(sanitized.responses["/v1/checkpoints"], [{
    id: "checkpoint-1", laneId: "lane-1", laneSlug: "release-engineering", laneName: "Release Engineering",
    kind: "shipped", summary: "Complete mobile QA", evidence: "The browser checks are ready for review.",
    refId: "ref-1", createdAt: "2026-12-04T14:00:00.000Z",
  }]);
  assert.deepEqual(sanitized.responses["/v1/announcements"], [{
    id: "announcement-1", authorLaneId: "lane-1", authorLaneSlug: "release-engineering", authorLaneName: "Release Engineering",
    priority: "action", title: "Approve the mobile release", body: "Roll out the mobile candidate after the browser checks pass.",
    scopeLanes: ["release-engineering"], evidence: "The browser checks are ready for review.",
    createdAt: "2026-12-04T13:59:00.000Z", expiresAt: "2026-12-05T14:20:00.000Z",
    readCount: 1, targetLaneCount: 1, readByLaneSlugs: ["release-engineering"],
  }]);
  assert.doesNotMatch(JSON.stringify(sanitized), /raw-|Private|actorThread|authorThread/);

  for (const [path, field] of [["/v1/checkpoints", "actorThread"], ["/v1/announcements", "authorThread"]] as const) {
    const [entry] = sanitized.responses[path] as Array<Record<string, unknown>>;
    assert.throws(() => validateSanitizedFixture({
      ...sanitized, responses: { ...sanitized.responses, [path]: [{ ...entry, [field]: "thread-1" }] },
    }), /Unexpected field/);
    assert.throws(() => validateSanitizedFixture({
      ...sanitized, responses: { ...sanitized.responses, [path]: [{ ...entry, evidence: { text: "private" } }] },
    }), /Invalid value/);
  }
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
