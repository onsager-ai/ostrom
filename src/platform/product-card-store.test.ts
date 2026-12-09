import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { PlatformStore } from "./store.ts";
import { ProductCardStore } from "./product-card-store.ts";
import type { SetProductCardInput } from "./product-card-types.ts";

test("product cards validate lane users and links, normalize repositories, and read back", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-product-card-"));
  const path = join(directory, "platform.sqlite");
  const platform = PlatformStore.open(path);
  const owner = platform.createLane({ slug: "fixture-owner", name: "Fixture owner" });
  const reader = platform.createLane({ slug: "fixture-reader", name: "Fixture reader" });
  platform.close();
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const now = "2026-12-09T00:00:00.000Z";
  const cards = new ProductCardStore(db, () => now);
  const input: SetProductCardInput = {
    id: "fixture-product", summary: "Synthetic product card",
    interfaces: [{ kind: "web", where: "hosted", url: "https://example.test/app", login: "access", visibility: "private" }],
    ownerLaneId: owner.id, users: ["owner", "external", reader.id],
    links: { repo: "https://github.com/Onsager-AI/Ostrom.git", docs: ["https://docs.example.test/guide"] },
    updatedBy: "fixture-writer",
  };
  const created = cards.set(input);
  assert.deepEqual(created, {
    ...input, links: { repo: "onsager-ai/ostrom", docs: ["https://docs.example.test/guide"] },
    updatedAt: now, reviewedAtRef: null,
  });
  assert.deepEqual(cards.get(input.id), created);
  assert.deepEqual(cards.list(), [created]);
  const [productInterface] = input.interfaces;
  assert.ok(productInterface);
  const interfaceWithExtraKey = { ...productInterface, runtimeSecret: "must not persist" };
  const sanitized = cards.set({ ...input, interfaces: [interfaceWithExtraKey] });
  assert.deepEqual(sanitized.interfaces[0], productInterface);
  assert.throws(() => db.prepare("DELETE FROM lane WHERE id = ?").run(owner.id), /FOREIGN KEY constraint failed/);

  for (const invalid of [
    { ...input, ownerLaneId: "missing-lane" },
    { ...input, users: ["missing-lane"] },
    { ...input, interfaces: Array(9).fill(input.interfaces[0]) },
    { ...input, links: { ...input.links, repo: "https://user:pass@github.com/owner/repo" } },
    { ...input, links: { ...input.links, repo: "https://github.com/owner/repo?token=x" } },
    { ...input, links: { ...input.links, repo: "https://github.com/owner/repo?" } },
    { ...input, links: { ...input.links, docs: ["https://user:pass@docs.example.test/guide"] } },
    { ...input, links: { ...input.links, docs: ["https://docs.example.test/guide?token=x"] } },
    { ...input, links: { ...input.links, docs: ["https://docs.example.test/guide?"] } },
    { ...input, interfaces: [{ ...input.interfaces[0]!, url: "http://example.test/internal" }] },
  ] as SetProductCardInput[]) assert.throws(() => cards.set(invalid));

  const refreshed = cards.set({ ...input, summary: "Updated synthetic card", updatedBy: "fixture-reviewer" });
  assert.equal(refreshed.updatedAt, now);
  assert.equal(refreshed.updatedBy, "fixture-reviewer");
  assert.equal(refreshed.reviewedAtRef, null);
});
