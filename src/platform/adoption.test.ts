import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { adoptionSnapshot, adoptionTraffic } from "./adoption.fixture.ts";
import { collectAdoptionProduct, offsetDay } from "./adoption.ts";
import { PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { runPlatformCli } from "./cli.ts";
import { loadAdoptionProducts, loadAdoptionTokens } from "./config.ts";
import { PlatformStore, PlatformValidationError } from "./store.ts";
import type { AdoptionSummary } from "./types.ts";

const capturedAt = "2026-11-30T04:10:00.000Z";
const product = {
  slug: "example", name: "Example SDK", laneSlug: "sdk", repository: "Example-Org/sdk",
  npmPackage: "@example/sdk", firstPartyLogins: ["Configured-Author", "Product-Member"],
};
const fineGrained = "github_" + "pat_fixtureABC";
const classicOAuth = "gh" + "o_fixture";
const tokens = new Map([["example-org", fineGrained]]);
const encTokens = JSON.stringify({ "Example-Org": fineGrained });

async function directory(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "ostrom-adoption-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("validates product metadata and normalizes first-party logins", async (t) => {
  const root = await directory(t);
  const config = join(root, "products.json");
  const write = (products: unknown[]) => writeFile(config, JSON.stringify({ firstPartyLogins: ["Team-Maintainer"], products }));
  const noPackage = { slug: "website", name: "Website", repository: "example-org/website" };
  await write([product, noPackage]);
  const env = { XDG_CONFIG_HOME: root };
  assert.deepEqual(await loadAdoptionProducts(config, env), [
    { ...product, firstPartyLogins: ["team-maintainer", "configured-author", "product-member"] },
    { ...noPackage, npmPackage: null, laneSlug: null, firstPartyLogins: ["team-maintainer"] },
  ]);
  for (const invalid of [
    [product, product], [{ ...product, slug: "Invalid" }], [{ ...product, laneSlug: "../lane" }],
    [{ ...product, repository: "example-org/.." }], [{ ...product, npmPackage: "@scope/rest/other" }],
    [{ ...product, firstPartyLogins: [42] }],
  ]) {
    await write(invalid);
    await assert.rejects(loadAdoptionProducts(config, env));
  }
});

test("the committed config contains exactly the six confirmed public products", async (t) => {
  const products = await loadAdoptionProducts(
    join(import.meta.dirname, "../../contrib/adoption/products.json"), { XDG_CONFIG_HOME: await directory(t) },
  );
  assert.deepEqual(products.map(({ slug, name, laneSlug, repository, npmPackage, firstPartyLogins }) =>
    [slug, name, laneSlug, repository, npmPackage, firstPartyLogins]), [
    ["duhem", "Duhem", "duhem", "onsager-ai/duhem", "duhem", []],
    ["tolmap", "Tolmap", "tolmap", "onsager-ai/tolmap", "tolmap", []],
    ["agent-workbench", "Agent Workbench", "agent-workbench", "onsager-ai/agent-workbench", "@onsager/awb", []],
    ["kirzner", "Kirzner", "kirzner", "onsager-ai/kirzner", null, []],
    ["semon", "Semon", "semon", "onsager-ai/semon", null, []],
    ["crawlab", "Crawlab", "crawlab", "crawlab-team/crawlab", "crawlab-sdk", []],
  ]);
});

test("loads optional host-local first-party logins and rejects invalid files", async (t) => {
  const root = await directory(t);
  const config = join(root, "products.json");
  const env = { XDG_CONFIG_HOME: root };
  const explicit = join(root, "first-party.json");
  const hostConfig = join(root, "ostrom");
  await mkdir(hostConfig);
  await writeFile(config, JSON.stringify({ products: [product], firstPartyLogins: ["Shared-Author"] }));
  await assert.rejects(loadAdoptionProducts(config, env, explicit), /cannot read adoption first-party file/);
  await writeFile(join(hostConfig, "adoption-first-party.json"), JSON.stringify({ firstPartyLogins: [" Host-Author "] }));
  assert.deepEqual((await loadAdoptionProducts(config, env))[0]?.firstPartyLogins,
    ["shared-author", "host-author", "configured-author", "product-member"]);
  await writeFile(explicit, JSON.stringify([" An-Override "]));
  assert.deepEqual((await loadAdoptionProducts(config, env, explicit))[0]?.firstPartyLogins,
    ["shared-author", "an-override", "configured-author", "product-member"]);
  for (const invalid of ["{", "{}", '{"firstPartyLogins":null}', "[42]"]) {
    await writeFile(explicit, invalid);
    await assert.rejects(loadAdoptionProducts(config, env, explicit), /first-party file|firstPartyLogins/);
  }
});

test("loads only private fine-grained owner tokens without leaking invalid input", async (t) => {
  const config = join(await directory(t), "tokens.json");
  const env = { OSTROM_ADOPTION_TOKENS_JSON: encTokens };
  await writeFile(config, encTokens, { mode: 0o600 });
  assert.deepEqual(await loadAdoptionTokens(config, {}), tokens);
  assert.deepEqual(await loadAdoptionTokens(undefined, env), tokens);
  if (process.platform !== "win32") {
    for (const mode of [0o640, 0o604]) {
      await chmod(config, mode);
      await assert.rejects(loadAdoptionTokens(config, env), /mode 0600/);
    }
  }
  for (const encoded of [JSON.stringify({ "example-org": classicOAuth }), classicOAuth + ":",
    JSON.stringify({ "example-org": "" }), JSON.stringify({ "example-org": "ghp_fixture" })]) {
    await assert.rejects(loadAdoptionTokens(undefined, { OSTROM_ADOPTION_TOKENS_JSON: encoded }), (error: Error) => {
      assert.doesNotMatch(error.message, /fixture/);
      if (encoded.includes('"') && encoded.includes(classicOAuth)) assert.match(error.message, /refusing broad OAuth token/);
      return true;
    });
  }
  await assert.rejects(loadAdoptionTokens(undefined, {
    XDG_CONFIG_HOME: await directory(t), GH_TOKEN: fineGrained, GITHUB_TOKEN: fineGrained,
  }), /ENOENT/);
  const empty = await loadAdoptionTokens(undefined, { OSTROM_ADOPTION_TOKENS_JSON: "{}", GITHUB_TOKEN: fineGrained });
  const unused: typeof fetch = async () => { assert.fail("called fetch without an owner token"); };
  await assert.rejects(collectAdoptionProduct(product, empty, capturedAt, unused), /missing adoption token for repository owner example-org/);
});

const bucket = (day: string, count: number, uniques: number) => ({ timestamp: `${day}T00:00:00Z`, count, uniques });
const issue = (login: string, options: Record<string, unknown> = {}) => ({
  created_at: "2026-11-23T00:00:00Z", user: { login, type: "User" }, author_association: "NONE", ...options,
});

function githubFixtures({ partial = false, archived = false, issuePage }: {
  partial?: boolean; archived?: boolean; issuePage?: (page: number) => unknown[];
} = {}) {
  const calls: URL[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url);
    const headers = new Headers(init?.headers);
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal instanceof AbortSignal);
    if (url.hostname === "api.npmjs.org") {
      assert.equal(headers.has("authorization"), false);
      assert.equal(headers.has("x-github-api-version"), false);
      if (url.pathname === "/downloads/point/2026-11-29/%40example%2Fsdk") return Response.json({ downloads: 12 });
      if (url.pathname === "/downloads/point/2026-11-23:2026-11-29/%40example%2Fsdk") return Response.json({ downloads: 87 });
      assert.fail(`unexpected registry path ${url.pathname}`);
    }
    assert.equal(url.hostname, "api.github.com");
    assert.equal(headers.get("authorization"), `Bearer ${fineGrained}`);
    assert.equal(headers.get("accept"), "application/vnd.github+json");
    assert.equal(headers.get("x-github-api-version"), "2022-11-28");
    assert.equal(headers.get("user-agent"), "ostrom-adoption-collector");
    const prefix = "/repos/Example-Org/sdk";
    assert.ok(url.pathname.startsWith(prefix));
    const route = url.pathname.slice(prefix.length);
    switch (route) {
      case "":
        return Response.json({ private: false, archived, stargazers_count: 42, forks_count: 8 });
      case "/traffic/views":
      case "/traffic/clones": {
        const views = route.endsWith("views");
        const weekly = url.searchParams.get("per") === "week";
        const complete = [bucket("2026-11-23", views ? 31 : 9, views ? 19 : 6),
          bucket("2026-11-16", 4, 2)];
        const buckets = weekly
          ? [bucket("2026-11-30", 2, 1), ...(partial ? [] : complete)]
          : views
            ? [bucket("2026-11-28", 5, 4), bucket("2026-11-29", 10, 6)]
            : [bucket("2026-11-27", 1, 1), bucket("2026-11-29", 3, 2)];
        return Response.json({ count: views ? 60 : 17, uniques: views ? 32 : 12, [views ? "views" : "clones"]: buckets });
      }
      case "/traffic/popular/referrers":
        return Response.json(Array.from({ length: 11 }, (_, i) => ({
          referrer: `Example referrer ${i + 1}`, count: 12 - i, uniques: 11 - i,
        })));
      case "/issues":
        assert.equal(url.searchParams.get("since"), "2026-11-23T00:00:00.000Z");
        assert.equal(url.searchParams.get("state"), "all");
        assert.equal(url.searchParams.get("per_page"), "100");
        return Response.json(issuePage?.(Number(url.searchParams.get("page"))) ?? []);
      default:
        assert.fail(`unexpected repository route ${route}`);
    }
  };
  return { calls, fetcher };
}

test("collects typed counts, complete GitHub weeks, UTC npm ranges, and outside counts only", async (t) => {
  const excluded = [
    issue("excluded-old", { created_at: "2026-11-22T23:59:59Z" }),
    issue("excluded-new", { created_at: "2026-11-30T00:00:00Z" }),
    issue("excluded-bot[bot]"),
    issue("unused", { user: { login: "excluded-machine", type: "Bot" }, pull_request: {} }),
    ...["OWNER", "MEMBER", "COLLABORATOR"].map((association) => issue(`excluded-${association}`, { author_association: association })),
    issue("CONFIGURED-AUTHOR", { pull_request: {} }),
    issue("product-member"),
  ];
  const { calls, fetcher } = githubFixtures({
    archived: true,
    issuePage: (page) => page === 1 ? [
      issue("fixture-contributor-one"), ...excluded, ...Array.from({ length: 90 }, () => excluded[0]),
    ] : [
      issue("fixture-contributor-two", { created_at: "2026-11-29T23:59:59.999Z", pull_request: { ignored: "private metadata" } }),
      issue("fixture-contributor-three", { author_association: "CONTRIBUTOR" }),
    ],
  });
  const capture = await collectAdoptionProduct(product, tokens, "2026-11-30T12:10:00+08:00", fetcher);
  assert.equal(calls.filter(({ pathname }) => pathname.endsWith("/issues")).length, 2);
  assert.equal(calls.filter(({ hostname }) => hostname === "api.npmjs.org").length, 2);
  assert.deepEqual(capture.snapshot, adoptionSnapshot("2026-11-30", {
    archived: true, repository: product.repository, laneSlug: product.laneSlug,
    outsideIssues7d: 2, outsidePrs7d: 1,
    topReferrers: Array.from({ length: 10 }, (_, i) => ({ referrer: `Example referrer ${i + 1}`, count: 12 - i, uniques: 11 - i })),
  }));
  assert.deepEqual(capture.dailyTraffic, [
    { day: "2026-11-27", views: 0, uniqueVisitors: 0, clones: 1, uniqueCloners: 1 },
    { day: "2026-11-28", views: 5, uniqueVisitors: 4, clones: 0, uniqueCloners: 0 },
    { day: "2026-11-29", views: 10, uniqueVisitors: 6, clones: 3, uniqueCloners: 2 },
  ]);

  const path = join(await directory(t), "platform.sqlite");
  const store = PlatformStore.open(path);
  t.after(() => store.close());
  store.recordAdoptionSnapshot(capture.snapshot, capture.dailyTraffic);
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => db.close());
  const payload = JSON.stringify(db.prepare("SELECT * FROM adoption_snapshot").all());
  assert.doesNotMatch(payload, /fixture-contributor|excluded-|configured-author|product-member|firstPartyLogins|private metadata/);
});

test("handles partial weeks and skips npm for an unregistered package", async () => {
  const { calls, fetcher } = githubFixtures({
    partial: true,
  });
  const { snapshot } = await collectAdoptionProduct({ ...product, npmPackage: null }, tokens, capturedAt, fetcher);
  assert.equal(snapshot.trafficWeekComplete, false);
  assert.equal(snapshot.trafficWeekStart, "2026-11-30");
  assert.equal(snapshot.viewsWeek, 2);
  assert.equal(snapshot.uniqueVisitorsWeek, 1);
  assert.equal(snapshot.clonesWeek, 2);
  assert.equal(snapshot.npmDayDate, null);
  assert.equal(snapshot.npmDownloadsDay, null);
  assert.equal(snapshot.npmDownloads7d, null);
  assert.equal(calls.filter(({ hostname }) => hostname === "api.npmjs.org").length, 0);
});

test("refuses to record an outside count when all five issue pages are full", async () => {
  const { calls, fetcher } = githubFixtures({
    issuePage: () => Array.from({ length: 100 }, () => issue("anyone", { updated_at: "2026-11-29T00:00:00Z" })),
  });
  await assert.rejects(collectAdoptionProduct(product, tokens, capturedAt, fetcher),
    /outside issues\/PRs exceeded 5-page cap for Example-Org\/sdk/);
  assert.deepEqual(calls.filter(({ pathname }) => pathname.endsWith("/issues")).map(({ searchParams }) => searchParams.get("page")),
    ["1", "2", "3", "4", "5"]);
});

test("keeps history, rejects invalid captures atomically, and uses the closest baseline within 7–10 days", async (t) => {
  const path = join(await directory(t), "platform.sqlite");
  const store = PlatformStore.open(path);
  t.after(() => store.close());
  const latest = adoptionSnapshot();
  const tooOld = adoptionSnapshot("2026-11-19");
  const sixDays = adoptionSnapshot("2026-11-24");
  const nineDays = adoptionSnapshot("2026-11-21", { stars: 35 });
  const sevenDays = adoptionSnapshot("2026-11-23", { stars: 40, forks: 7, uniqueVisitorsWeek: 14, viewsWeek: 22, uniqueClonersWeek: 3,
    npmDownloadsDay: 14, npmDownloads7d: 80, outsideIssues7d: 4, outsidePrs7d: 1 });
  const traffic = Array.from({ length: 14 }, (_, index) => adoptionTraffic(offsetDay(latest.snapshotDate, index - 14),
    index < 7 ? 5 : 10, index < 7 ? 1 : 3));
  store.recordAdoptionSnapshot(tooOld, [adoptionTraffic("2026-11-15")]);
  store.recordAdoptionSnapshot(sixDays, []);
  store.recordAdoptionSnapshot(latest, traffic.slice(0, 13));
  assert.equal(store.readAdoptionSummary().products[0]?.wow, null);
  assert.equal(store.readAdoptionSummary().products[0]?.views7d, null);
  const duplicate = traffic[0]!;
  assert.throws(() => store.recordAdoptionSnapshot({ ...latest, stars: 55 }, [duplicate, duplicate]), PlatformValidationError);
  assert.equal(store.readAdoptionSummary().products[0]?.latest.stars, 42);
  store.recordAdoptionSnapshot(nineDays, []);
  assert.equal(store.readAdoptionSummary().products[0]?.wow?.baselineDate, nineDays.snapshotDate);
  store.recordAdoptionSnapshot(sevenDays, [adoptionTraffic("2026-11-22", 999, 999)]);
  store.recordAdoptionSnapshot(latest, traffic);
  store.recordAdoptionSnapshot(latest, traffic);
  const connection = new DatabaseSync(path);
  try {
    connection.exec(`CREATE TRIGGER reject_daily_write BEFORE INSERT ON adoption_traffic_daily
      WHEN NEW.day = '2026-11-30' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
    assert.throws(() => store.recordAdoptionSnapshot({ ...latest, stars: 100 },
      [adoptionTraffic("2026-11-29", 999), adoptionTraffic("2026-11-30")]), /fixture write failure/);
  } finally {
    connection.close();
  }
  const reopened = PlatformStore.open(path);
  t.after(() => reopened.close());
  const summary = reopened.readAdoptionSummary("2026-11-30T09:00:00Z");
  assert.equal(summary.observedAt, "2026-11-30T09:00:00.000Z");
  assert.deepEqual(summary.products, [{
    latest: { ...latest, historyDays: 15 },
    wow: { baselineDate: sevenDays.snapshotDate, stars: 2, forks: 1, uniqueVisitorsWeek: 5, viewsWeek: 9,
      uniqueClonersWeek: 3, npmDownloadsDay: -2, npmDownloads7d: 7, outsideIssues7d: -1, outsidePrs7d: 1 },
    views7d: 70, views7dDelta: 35, clones7d: 21, clones7dDelta: 14,
  }]);
  const stored = new DatabaseSync(path, { readOnly: true });
  t.after(() => stored.close());
  assert.equal(stored.prepare("SELECT views FROM adoption_traffic_daily WHERE day = '2026-11-15'").get()?.["views"], 10);
  assert.deepEqual(stored.prepare("SELECT strict FROM pragma_table_list WHERE name LIKE 'adoption_%'").all()
    .map(({ strict }) => strict), [1, 1]);
});

test("CLI refuses private or unverified repositories and records only the healthy product", async (t) => {
  const root = await directory(t);
  const config = join(root, "products.json");
  const firstPartyFile = join(root, "first-party.json");
  const socketPath = join(root, "platform.sock");
  const store = PlatformStore.open(":memory:");
  const server = await startPlatformApiServer({ store, socketPath });
  t.after(async () => { await server.close(); store.close(); });
  await writeFile(config, JSON.stringify({ firstPartyLogins: ["Shared-Author"], products: [
    { ...product, slug: "denied", repository: "example-org/denied", npmPackage: null },
    { ...product, slug: "missing", repository: "another-org/sdk", npmPackage: null },
    { ...product, slug: "private", repository: "example-org/private" },
    { ...product, slug: "unverified", repository: "example-org/unverified" },
    product,
  ] }));
  await writeFile(firstPartyFile, JSON.stringify(["Host-Author"]));
  const { fetcher } = githubFixtures({
    issuePage: () => ["shared-author", "HOST-AUTHOR", "configured-author", "outside-author"].map((login) => issue(login)),
  });
  const calls: string[] = [];
  const output: string[] = [];
  const cmd = ["adoption", "collect", "--socket", socketPath, "--products-config", config,
    "--first-party-file", firstPartyFile, "--now", capturedAt];
  const status = await runPlatformCli(cmd, {
    stdout: { write: (line) => output.push(line) },
    stderr: { write: (line) => output.push(line) },
    env: { OSTROM_ADOPTION_TOKENS_JSON: encTokens, GH_TOKEN: fineGrained },
    fetcher: async (...args) => {
      const { pathname } = new URL(String(args[0]));
      calls.push(pathname);
      if (pathname.endsWith("/denied")) return new Response(fineGrained, { status: 403 });
      const counts = { archived: false, stargazers_count: 42, forks_count: 8 };
      if (pathname.endsWith("/private")) return Response.json({ ...counts, private: true });
      if (pathname.endsWith("/unverified")) return Response.json(counts);
      return fetcher(...args);
    },
  });
  assert.equal(status, 1);
  assert.match(output.join(""), /Recorded 1 of 5.*\ndenied: GitHub repository returned HTTP 403\nmissing: missing adoption token/);
  assert.match(output.join(""), /private: refusing non-public repository example-org\/private/);
  assert.match(output.join(""), /unverified: refusing non-public repository example-org\/unverified/);
  assert.doesNotMatch(output.join(""), /pat_fixture/);
  assert.deepEqual(calls.filter((path) => /^\/repos\/example-org\//.test(path)),
    ["/repos/example-org/denied", "/repos/example-org/private", "/repos/example-org/unverified"]);
  assert.equal(calls.filter((path) => path.startsWith("/downloads/")).length, 2);
  const summary = await new PlatformApiClient(socketPath).request<AdoptionSummary>("GET", "/v1/adoption");
  assert.deepEqual(summary.products.map(({ latest }) => latest.slug), ["example"]);
  assert.equal(summary.products[0]?.latest.outsideIssues7d, 1);
  for (const json of [false, true]) {
    const lines: string[] = [];
    assert.equal(await runPlatformCli(["adoption", "summary", "--socket", socketPath, ...(json ? ["--json"] : [])],
      { stdout: { write: (line) => lines.push(line) } }), 0);
    if (json) assert.deepEqual(JSON.parse(lines.join("")).products, summary.products);
    else assert.match(lines.join(""), /Product\tRepository.*\nExample SDK\tExample-Org\/sdk\t2026-11-30\t42/);
  }
});
