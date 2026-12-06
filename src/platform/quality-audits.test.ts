import assert from "node:assert/strict";
import { mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { datedAuditFixture } from "./quality-audits.fixture.ts";
import { parseQualityAuditAsOf, qualityAuditsReader } from "./quality-audits.ts";

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-audits-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "audits.json");
  return { path, read: qualityAuditsReader({ OSTROM_QUALITY_AUDITS_PATH: `  ${path}  ` }) };
}

test("audit timestamps accept ISO, human UTC and calendar dates", () => {
  for (const value of ["2026-12-04 00:01 UTC", "2026-12-04 00:01:00 UTC", "2026-12-04T00:01:00Z", "2026-12-03T19:01:00-05:00"]) {
    assert.equal(parseQualityAuditAsOf(value), "2026-12-04T00:01:00.000Z");
  }
  assert.equal(parseQualityAuditAsOf("2026-12-04"), "2026-12-04T00:00:00.000Z");
  for (const value of ["2026-02-30", "2026-02-30 00:01 UTC", "2026-02-30T00:01:00Z", "2026-12-04 24:00 UTC", "yesterday"]) {
    assert.equal(parseQualityAuditAsOf(value), null);
  }
});

test("quality audits are disabled when the path is unset or blank", async () => {
  assert.deepEqual(await qualityAuditsReader({})(), { status: "unconfigured", audits: [] });
  assert.deepEqual(await qualityAuditsReader({ OSTROM_QUALITY_AUDITS_PATH: " \t " })(), { status: "unconfigured", audits: [] });
});

test("missing, malformed and oversized quality audit files return no audits", async (t) => {
  const { path, read } = fixture(t);
  assert.equal((await read()).status, "unavailable");
  writeFileSync(path, JSON.stringify([datedAuditFixture]));
  assert.deepEqual(await read(), { status: "observed", audits: [datedAuditFixture] });
  writeFileSync(path, "[]");
  assert.deepEqual(await read(), { status: "observed", audits: [] });
  writeFileSync(path, "{}");
  assert.equal((await read()).status, "unavailable");
  writeFileSync(path, "{malformed");
  assert.equal((await read()).status, "unavailable");
  writeFileSync(path, JSON.stringify([datedAuditFixture]));
  truncateSync(path, 256 * 1024 + 1);
  assert.equal((await read()).status, "unavailable");
});

test("normalizes audits and caps each list after dropping invalid entries", async (t) => {
  const { path, read } = fixture(t);
  const entry = {
    ...datedAuditFixture,
    id: " example-audit ", title: " Example delivery audit ", asOf: " 2026-01-08 12:00 UTC ",
    windowLabel: " Jan 1–8, 2026 UTC ", summary: " Most pull requests passed their first check. ",
    metrics: [{ label: "", value: "invalid" }, { label: " First-pass CI ", value: " 90% ", detail: " 9 of 10 pull requests " },
      ...Array.from({ length: 8 }, (_, i) => ({ label: ` Metric ${i} `, value: " 100% ", detail: " " }))],
    breakdown: [{ label: "example/invalid", value: 0 }, { label: " example/repo-a ", value: " 9 of 10 passed ", note: " One retry " },
      ...Array.from({ length: 32 }, (_, i) => ({ label: ` example/repo-${i} `, value: " 0 failures ", note: null }))],
    notes: [null, " ", " Counts cover pull requests with recorded checks. ", ...Array(8).fill(" Fixture note ")],
  };
  writeFileSync(path, JSON.stringify([
    null, { ...entry, title: " " }, { ...entry, metrics: null }, entry,
    ...Array.from({ length: 10 }, (_, i) => ({ ...datedAuditFixture, id: `example-audit-${i}` })),
  ]));
  const { audits } = await read();
  assert.deepEqual(audits.map(({ id }) => id), [datedAuditFixture.id, ...Array.from({ length: 9 }, (_, i) => `example-audit-${i}`)]);
  assert.deepEqual(audits[0], {
    ...datedAuditFixture,
    metrics: [...datedAuditFixture.metrics, ...Array.from({ length: 7 }, (_, i) => ({ label: `Metric ${i}`, value: "100%" }))],
    breakdown: [datedAuditFixture.breakdown[0], ...Array.from({ length: 31 }, (_, i) => ({ label: `example/repo-${i}`, value: "0 failures" }))],
    notes: [...datedAuditFixture.notes, ...Array(7).fill("Fixture note")],
  });
});

test("quality audit cache reuses parsed entries until the file contents change", async (t) => {
  const { path, read } = fixture(t);
  const before = 1_800_000_000;
  const contents = JSON.stringify([datedAuditFixture]);
  writeFileSync(path, contents);
  utimesSync(path, before, before);
  const first = await read();
  assert.strictEqual((await read()).audits, first.audits);

  const updated = { ...datedAuditFixture, summary: datedAuditFixture.summary.replace("Most", "Some") };
  const sameSize = JSON.stringify([updated]);
  assert.equal(sameSize.length, contents.length);
  writeFileSync(path, sameSize);
  utimesSync(path, before, before);
  const second = await read();
  assert.deepEqual(second, { status: "observed", audits: [updated] });

  const resized = { ...updated, summary: "More data arrived." };
  writeFileSync(path, JSON.stringify([resized]));
  utimesSync(path, before + 1, before + 1);
  assert.deepEqual(await read(), { status: "observed", audits: [resized] });
  rmSync(path);
  assert.equal((await read()).status, "unavailable");
});
