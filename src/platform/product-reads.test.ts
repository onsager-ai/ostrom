import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { defaultPlatformSocketPath, startPlatformApiServer } from "./api.ts";
import { startPlatformDashboard } from "./dashboard.ts";
import { createGitHubReader } from "./github-observer.ts";
import { createHttpToken } from "./http-tokens.ts";
import { loopbackAccess } from "./http-routes.ts";
import { createOperatorMcpHandler } from "./mcp.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { ProductCardStore } from "./product-card-store.ts";
import type { ProductCard } from "./product-card-types.ts";
import { projectProductCard } from "./product-reads.ts";
import { PlatformStore } from "./store.ts";

const reviewed = "1".repeat(40);
const firstCommit = "2".repeat(40);
const latestCommit = "3".repeat(40);
const nextCommit = "4".repeat(40);
const tagObject = "5".repeat(40);
const beforeGrace = Date.parse("2026-12-09T23:59:59Z");
const atGrace = Date.parse("2026-12-10T00:00:00Z");
const firstRelease = published("train/v2", "2026-12-03T00:00:00Z");
const latestRelease = published("v3", "2026-12-08T00:00:00Z");
const priorRelease = published("v1", "2026-12-01T00:00:00Z");
const card: ProductCard = {
  id: "fixture-product", summary: "Synthetic product card – versioned",
  interfaces: [{ kind: "web", where: "fixture-host", url: "https://private.example.test/app", login: "access", visibility: "private" }],
  ownerLaneId: "fixture-lane", users: ["owner"], links: { repo: "example/product", docs: [] },
  updatedAt: "2026-12-09T00:00:00Z", updatedBy: "fixture-writer", reviewedAtRef: reviewed,
};

function published(tag_name: string, published_at: string) {
  return { tag_name, published_at, draft: false, prerelease: false };
}

function gitRef(name: string, target: string, type = "commit") {
  return { ref: `refs/${name}`, object: { sha: target, type } };
}

function comparison(status = "ahead") {
  return { status, merge_base_commit: { sha: reviewed } };
}

function comparedCommit(sha: string, ...parents: string[]) {
  return { sha, parents: parents.map((sha) => ({ sha })) };
}

function mainComparison(commits: ReturnType<typeof comparedCommit>[]) {
  return { ...comparison(), ahead_by: commits.length, behind_by: 0, total_commits: commits.length, commits };
}

const mainComparePath = `compare/${reviewed}...${latestCommit}?per_page=100`;
const mainHistory = mainComparison([
  comparedCommit(nextCommit, reviewed),
  comparedCommit(firstCommit, reviewed),
  comparedCommit(latestCommit, firstCommit, nextCommit),
]);
const firstLandedAt = "2026-12-03T00:00:00.000Z";
const latestLandedAt = "2026-12-08T00:00:00.000Z";

function useUntaggedMain(rows: Record<string, unknown>, main = latestCommit) {
  rows["releases/latest"] = 404;
  rows["git/ref/heads/main"] = gitRef("heads/main", main);
  rows["tags?per_page=1"] = [];
  rows[mainComparePath] = mainHistory;
}

function mockGitHub() {
  const history = "releases?per_page=31";
  const rows: Record<string, unknown> = {
    "releases/latest": latestRelease,
    [history]: [latestRelease, firstRelease, priorRelease],
    "git/ref/tags/v3": gitRef("tags/v3", tagObject, "tag"),
    [`git/tags/${tagObject}`]: { sha: tagObject, object: { type: "commit", sha: latestCommit } },
    "git/ref/tags/train/v2": gitRef("tags/train/v2", firstCommit),
    "git/ref/tags/v1": gitRef("tags/v1", reviewed),
    [`compare/${reviewed}...${firstCommit}?per_page=1`]: comparison(),
    [`compare/${reviewed}...${latestCommit}?per_page=1`]: comparison(),
  };
  const calls: string[] = [];
  const read = createGitHubReader({ getToken: () => "fixture-github-token", fetcher: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-github-token");
    assert(url.pathname.startsWith("/repos/example/product/"));
    const route = url.pathname.slice("/repos/example/product/".length) + url.search;
    calls.push(route);
    assert(Object.hasOwn(rows, route), `Unexpected GitHub route ${route}`);
    const row = rows[route];
    return typeof row === "number" ? new Response(null, { status: row }) : Response.json(row);
  } });
  return { rows, calls, read, history };
}

test("release freshness uses the first newer full release in publication order", async () => {
  const { rows, read, history } = mockGitHub();
  rows[history] = [latestRelease, { ...firstRelease, draft: true }, priorRelease,
    { ...firstRelease, prerelease: true }, firstRelease];
  const before = await projectProductCard(card, beforeGrace, read);
  assert.deepEqual(before.version, { kind: "release", tag: "v3", sha: latestCommit });
  assert.equal(before.stale, false);
  assert.equal(before.staleReason, null);
  const after = await projectProductCard(card, atGrace, read);
  assert.equal(after.stale, true);
  assert.match(after.staleReason!, /seven days/);

  rows[`compare/${reviewed}...${firstCommit}?per_page=1`] = comparison("diverged");
  assert.equal((await projectProductCard(card, atGrace, read)).stale, false);
});

test("equal SHAs are current and unknown release evidence stays stale", async () => {
  const { rows, calls, read, history } = mockGitHub();
  const equal = await projectProductCard({ ...card, reviewedAtRef: latestCommit }, atGrace, read);
  assert.equal(equal.stale, false);
  assert.deepEqual(calls, ["releases/latest", "git/ref/tags/v3", `git/tags/${tagObject}`]);
  const unreviewed = await projectProductCard({ ...card, reviewedAtRef: null }, atGrace, read);
  assert.equal(unreviewed.stale, true);
  assert.match(unreviewed.staleReason!, /never been reviewed/);

  for (const evidence of [[], 403, Array(31).fill(priorRelease), [latestRelease, { ...firstRelease, published_at: null }]]) {
    rows[history] = evidence;
    const unknown = await projectProductCard(card, atGrace, read);
    assert.equal(unknown.stale, true);
    assert.match(unknown.staleReason!, /could not be verified/);
    assert.deepEqual(unknown.version, equal.version);
  }
  rows[`compare/${reviewed}...${latestCommit}?per_page=1`] = comparison("diverged");
  assert.match((await projectProductCard(card, atGrace, read)).staleReason!, /descendant/);
  rows[`git/tags/${tagObject}`] = { sha: tagObject, object: { type: "tag", sha: tagObject } };
  calls.length = 0;
  assert.equal((await projectProductCard(card, atGrace, read)).version, null);
  assert.equal(calls.filter((path) => path === `git/tags/${tagObject}`).length, 5);

  calls.length = 0;
  rows["releases/latest"] = { ...latestRelease, tag_name: "../heads/main" };
  assert.equal((await projectProductCard(card, atGrace, read)).version, null);
  assert.deepEqual(calls, ["releases/latest"]);
  calls.length = 0;
  assert.equal((await projectProductCard({ ...card, links: { repo: "example/../product", docs: [] } }, atGrace, read)).version, null);
  assert.deepEqual(calls, []);
});

test("only a readable untagged repository resolves to main", async () => {
  const { rows, calls, read } = mockGitHub();
  useUntaggedMain(rows, reviewed);
  const equal = await projectProductCard(card, atGrace, read);
  assert.deepEqual(equal.version, { kind: "main", sha: reviewed });
  assert.equal(equal.stale, false);
  assert.deepEqual(calls, ["releases/latest", "git/ref/heads/main", "tags?per_page=1"]);
  calls.length = 0;
  const unreviewed = await projectProductCard({ ...card, reviewedAtRef: null }, atGrace, read);
  assert.equal(unreviewed.stale, true);
  assert.match(unreviewed.staleReason!, /never been reviewed/);
  assert.deepEqual(calls, ["releases/latest", "git/ref/heads/main", "tags?per_page=1"]);
  rows["tags?per_page=1"] = [{ name: "bare-tag" }];
  const bareTag = await projectProductCard(card, atGrace, read);
  assert.equal(bareTag.version, null);
  assert.equal(bareTag.stale, true);
  assert.match(bareTag.staleReason!, /No published full release/);

  for (const failure of [403, 404, 503]) {
    rows["git/ref/heads/main"] = failure;
    const unknown = await projectProductCard(card, atGrace, read);
    assert.equal(unknown.version, null);
    assert.equal(unknown.stale, true);
  }
  rows["releases/latest"] = 403;
  calls.length = 0;
  assert.equal((await projectProductCard(card, atGrace, read)).version, null);
  assert.deepEqual(calls, ["releases/latest"]);
});

test("unproven main ancestry or merge timestamps leave freshness unknown", async () => {
  const { rows, read } = mockGitHub();
  useUntaggedMain(rows);
  const assertUnknown = (result: Awaited<ReturnType<typeof projectProductCard>>) => {
    assert.deepEqual(result.version, { kind: "main", sha: latestCommit });
    assert.equal(result.stale, true);
    assert.match(result.staleReason!, /landing time.*unknown/);
  };
  for (const evidence of [
    { ...mainHistory, total_commits: 101, ahead_by: 101 },
    { ...mainHistory, commits: mainHistory.commits.slice(1) },
    { ...mainHistory, status: "diverged", behind_by: 1 },
    mainComparison([comparedCommit(latestCommit, firstCommit, reviewed)]),
    mainComparison([comparedCommit(latestCommit, reviewed), comparedCommit(latestCommit, firstCommit)]),
    403, 404, 503,
  ]) {
    rows[mainComparePath] = evidence;
    let mergeTimeQueried = false;
    assertUnknown(await projectProductCard(card, beforeGrace, read, () => {
      mergeTimeQueried = true;
      return firstLandedAt;
    }));
    assert.equal(mergeTimeQueried, false);
  }
  rows[mainComparePath] = mainHistory;
  for (const mergedAt of [null, "unparseable", "2026-11-31T00:00:00.000Z", "2026-12-11T00:00:00.000Z"]) {
    const lookups: string[][] = [];
    const result = await projectProductCard(card, beforeGrace, read, (repository, commit) => {
      lookups.push([repository, commit]);
      return mergedAt;
    });
    assertUnknown(result);
    assert.deepEqual(lookups, [[card.links.repo, firstCommit]]);
  }
});

async function platformFixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-product-reads-"));
  const dbPath = join(directory, "platform.db");
  const env = { XDG_STATE_HOME: directory, XDG_RUNTIME_DIR: directory };
  const socketPath = defaultPlatformSocketPath(env);
  const tokens = join(directory, "tokens.json");
  const tokenFile = join(directory, "read.token");
  const readToken = createHttpToken(tokens, "fixture-reader", "read").token;
  const wrongScope = createHttpToken(tokens, "fixture-writer", "lane-write").token;
  writeFileSync(tokenFile, readToken, { mode: 0o600 });
  const store = PlatformStore.open(dbPath);
  const owner = store.createLane({ slug: "fixture-owner", name: "Fixture owner" });
  const db = new DatabaseSync(dbPath);
  const saved = new ProductCardStore(db, () => card.updatedAt).set({ ...card, ownerLaneId: owner.id });
  db.prepare("UPDATE product SET reviewed_at_ref = ? WHERE id = ?").run(reviewed, saved.id);
  db.close();
  const github = mockGitHub();
  let now = beforeGrace;
  const server = await startPlatformApiServer({ store, socketPath, env, httpListen: "127.0.0.1:0", httpTokensFile: tokens,
    readProductGitHub: github.read, now: () => now });
  t.after(async () => {
    await server.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  assert(server.httpUrl);
  return { ...github, store, env, directory, socketPath, httpUrl: server.httpUrl, tokenFile, readToken, wrongScope,
    setClock: (time: number) => { now = time; }, storedCard: { ...saved, reviewedAtRef: reviewed } };
}

test("internal CLI, operator MCP and HTTP return the same product records", async (t) => {
  const { env, directory, socketPath, httpUrl, tokenFile, readToken, storedCard } = await platformFixture(t);
  const config = join(directory, "remote.json");
  writeFileSync(config, JSON.stringify({ apiUrl: httpUrl, tokenFile }));
  const remoteEnv = { ...env, XDG_RUNTIME_DIR: join(directory, "remote-runtime"), OSTROM_GOAL_CONFIG: config };
  const projected = { ...storedCard, version: { kind: "release", tag: "v3", sha: latestCommit }, stale: false, staleReason: null };
  for (const { command, operands, path, expected } of [
    { command: "list", operands: [], path: "/v1/products", expected: [projected] },
    { command: "show", operands: [card.id], path: `/v1/products/${card.id}`, expected: projected },
  ]) {
    assert.equal(loopbackAccess("GET", path), "read");
    assert.equal(loopbackAccess("POST", path), "socket-only");
    const response = await fetch(new URL(path, httpUrl), { headers: { authorization: `Bearer ${readToken}` } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), expected);

    for (const cliEnv of [env, remoteEnv]) {
      let output = "";
      let errors = "";
      assert.equal(await runOstromCli(["--json", "product", command, ...operands], {
        env: cliEnv, stdout: { write: (text) => { output += text; } }, stderr: { write: (text) => { errors += text; } },
        ssh: () => assert.fail("configured HTTP and existing socket select their own transport"),
      }), 0, errors);
      assert.deepEqual(JSON.parse(output), expected);
    }

    for (const transport of [{ socketPath }, { apiUrl: httpUrl, tokenFile }]) {
      const handle = createOperatorMcpHandler({ env, ...transport });
      const reply = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: `product_${command}`, arguments: command === "show" ? { id: card.id } : {},
      } }) as { result: { content: { text: string }[]; isError?: boolean } };
      assert.equal(reply.result.isError, undefined);
      assert.deepEqual(JSON.parse(reply.result.content[0]!.text), expected);
    }
  }
});

test("main freshness and HTTP validators use the first observed landing at the seven-day boundary", async (t) => {
  const { httpUrl, readToken, rows, store, setClock, storedCard } = await platformFixture(t);
  useUntaggedMain(rows);
  const merge = { repository: "Example/Product", baseRef: "main", mergedAt: firstLandedAt, mergeSha: firstCommit };
  store.upsertGitHubMergedPrs([
    { ...merge, number: 1, mergedAt: latestLandedAt, mergeSha: latestCommit },
    { ...merge, number: 2, repository: "Example/Other" },
    { ...merge, number: 3, baseRef: "other" },
    { ...merge, number: 4, prHost: "github.example.test" },
    { ...merge, number: 5, headSha: firstCommit, mergeSha: null },
  ]);
  const headers = { authorization: `Bearer ${readToken}` };
  const detail = new URL(`/v1/products/${card.id}`, httpUrl);
  const unknown = await fetch(detail, { headers });
  assert.equal(unknown.status, 200);
  const version = { kind: "main" as const, sha: latestCommit };
  assert.deepEqual(await unknown.json(), {
    ...storedCard,
    version,
    stale: true,
    staleReason: "The landing time for the first newer main commit is unknown.",
  });

  store.upsertGitHubMergedPrs([{ ...merge, number: 6 }]);
  const expected = { ...storedCard, version, stale: false, staleReason: null };
  const validators = new Map<URL, string>();
  for (const [url, body] of [[detail, expected], [new URL("/v1/products", httpUrl), [expected]]] as const) {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), body);
    const etag = response.headers.get("etag");
    assert(etag);
    validators.set(url, etag);
  }
  setClock(atGrace);
  for (const [url, etag] of validators) {
    const response = await fetch(url, { headers: { ...headers, "if-none-match": etag } });
    assert.equal(response.status, 200);
    assert.notEqual(response.headers.get("etag"), etag);
    const body = await response.json();
    const result = Array.isArray(body) ? body[0] : body;
    assert.deepEqual(result, { ...expected, stale: true, staleReason: "A newer main commit landed at least seven days ago." });
  }
});

test("product validators require read authorization and cover exact version and freshness bytes", async (t) => {
  const { httpUrl, readToken, wrongScope, calls, rows, history, setClock } = await platformFixture(t);
  const headers = { authorization: `Bearer ${readToken}` };
  const paths = ["/v1/products", `/v1/products/${card.id}`];
  const initialTags = new Map<string, string>();
  for (const path of paths) {
    const url = new URL(path, httpUrl);
    const response = await fetch(url, { headers });
    const etag = response.headers.get("etag");
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-cache");
    assert.equal(etag, `"${createHash("sha256").update(bytes).digest("hex")}"`);
    assert(etag);
    initialTags.set(path, etag);
    const callsBeforeDenial = calls.length;
    for (const condition of [undefined, etag, "*"]) {
      for (const [credential, status] of [[undefined, 401], ["invalid-token", 401], [wrongScope, 403]] as const) {
        const deniedHeaders = new Headers();
        if (condition !== undefined) deniedHeaders.set("if-none-match", condition);
        if (credential !== undefined) deniedHeaders.set("authorization", `Bearer ${credential}`);
        const denied = await fetch(url, { headers: deniedHeaders });
        assert.equal(denied.status, status);
        assert.equal(denied.headers.get("etag"), null);
        assert.doesNotMatch(await denied.text(), /private\.example\.test/);
      }
    }
    assert.equal(calls.length, callsBeforeDenial);
    for (const condition of [etag, `"other", W/${etag}`, "*"]) {
      const revalidated = await fetch(url, { headers: { ...headers, "if-none-match": condition } });
      assert.equal(revalidated.status, 304);
      assert.equal(revalidated.headers.get("etag"), etag);
      assert.equal(revalidated.headers.get("cache-control"), "private, no-cache");
      assert.equal((await revalidated.arrayBuffer()).byteLength, 0);
    }
  }
  const missing = await fetch(new URL("/v1/products/unknown", httpUrl), { headers: { ...headers, "if-none-match": "*" } });
  assert.equal(missing.status, 404);
  await missing.arrayBuffer();

  setClock(atGrace);
  const staleTags = new Map<string, string>();
  for (const path of paths) {
    const updated = await fetch(new URL(path, httpUrl), { headers: { ...headers, "if-none-match": initialTags.get(path)! } });
    assert.equal(updated.status, 200);
    const etag = updated.headers.get("etag");
    assert(etag && etag !== initialTags.get(path));
    staleTags.set(path, etag);
    const result = await updated.json() as { stale: boolean } | { stale: boolean }[];
    assert.equal((Array.isArray(result) ? result[0] : result)?.stale, true);
  }

  const next = published("v4", "2026-12-09T00:00:00Z");
  rows["releases/latest"] = next;
  rows[history] = [next, latestRelease, firstRelease, priorRelease];
  rows["git/ref/tags/v4"] = gitRef("tags/v4", nextCommit);
  rows[`compare/${reviewed}...${nextCommit}?per_page=1`] = comparison();
  for (const path of paths) {
    const updated = await fetch(new URL(path, httpUrl), { headers: { ...headers, "if-none-match": staleTags.get(path)! } });
    assert.equal(updated.status, 200);
    assert.notEqual(updated.headers.get("etag"), staleTags.get(path));
    assert.match(await updated.text(), new RegExp(nextCommit));
  }
});

test("dashboard socket proxy rejects product routes including preview and encoded IDs", async (t) => {
  const { socketPath, calls } = await platformFixture(t);
  for (const readOnly of [false, true]) {
    const dashboard = await startPlatformDashboard({ socketPath, readOnly });
    try {
      const url = new URL(dashboard.url);
      const headers = { authorization: `Bearer ${new URLSearchParams(url.hash.slice(1)).get("token")}`, "if-none-match": "*" };
      for (const prefix of ["", "/preview"]) {
        for (const path of ["/v1/products", `/v1/products/${card.id}?limit=1`, "/v1/products/%66ixture-product"]) {
          for (const method of ["GET", "HEAD"]) {
            const response = await fetch(new URL(prefix + path, url), { headers, method });
            const expected = !readOnly && prefix === "/preview" && method === "HEAD" ? 405 : 404;
            assert.equal(response.status, expected, `${method} ${prefix}${path}`);
            await response.arrayBuffer();
          }
        }
      }
    } finally {
      await dashboard.close();
    }
  }
  assert.deepEqual(calls, []);
});
