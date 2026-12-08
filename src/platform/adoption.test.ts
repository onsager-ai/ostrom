import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { adoptionSnapshot, adoptionTraffic, blueskyDid, blueskyHandle, blueskyPost, blueskyProfile, blueskyUri, publicationEvent, vercelPageView } from "./adoption.fixture.ts";
import { collectAdoptionProduct, collectKirznerAdoption, loadAdoptionFeedsConfig, offsetDay,
  parseBlueskyFeedPublications, parseFeedPublications, syncFeedPublications } from "./adoption.ts";
import { collectKirznerSocketPath, PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { runPlatformCli } from "./cli.ts";
import { loadAdoptionKirznerConfig, loadAdoptionKirznerToken, loadAdoptionProducts, loadAdoptionTokens } from "./config.ts";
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
    .map(({ strict }) => strict), [1, 1, 1, 1, 1, 1]);
});

test("CLI refuses private or unverified repositories and syncs Kirzner posts and publications over the private socket", async (t) => {
  const root = await directory(t);
  const config = join(root, "products.json");
  const firstPartyFile = join(root, "first-party.json");
  const socketPath = join(root, "platform.sock");
  const store = PlatformStore.open(":memory:");
  const env = { XDG_CONFIG_HOME: root, OSTROM_KIRZNER_MONITORING_TOKEN: kirznerToken };
  let kirznerRequests = 0;
  let publications: unknown = [kirznerPublication()];
  let pageViews = [kirznerPage("/blog/current")];
  const server = await startPlatformApiServer({ store, socketPath, env, kirznerFetch: async (input, init) => {
    kirznerRequests++;
    assert.equal(String(input), `${kirznerConfig.baseUrl}/api/monitoring/summary`);
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${kirznerToken}`);
    return Response.json({ ...emptyKirznerSummary, collected_at: capturedAt,
      posts: [kirznerPost({ likes: null, published_at: null })], page_views: pageViews, publications });
  } });
  t.after(async () => { await server.close(); store.close(); });
  await writeFile(config, JSON.stringify({ firstPartyLogins: ["Shared-Author"], products: [
    { ...product, slug: "denied", repository: "example-org/denied", npmPackage: null },
    { ...product, slug: "missing", repository: "another-org/sdk", npmPackage: null },
    { ...product, slug: "private", repository: "example-org/private" },
    { ...product, slug: "unverified", repository: "example-org/unverified" },
    product,
  ] }));
  await writeFile(firstPartyFile, JSON.stringify(["Host-Author"]));
  await mkdir(join(root, "ostrom"));
  const uri = blueskyUri("launch");
  await writeFile(join(root, "ostrom", "adoption-kirzner.json"), JSON.stringify({
    baseUrl: kirznerConfig.baseUrl, uris: [{ uri, label: "Launch post" }],
    projects: [{ ...kirznerConfig.projects[0], pathPrefixes: ["/blog/", "/zh/blog/"], trackedPaths: ["/blog/"] }],
  }));
  const { fetcher } = githubFixtures({
    issuePage: () => ["shared-author", "HOST-AUTHOR", "configured-author", "outside-author"].map((login) => issue(login)),
  });
  const calls: string[] = [];
  const output: string[] = [];
  const cmd = ["adoption", "collect", "--socket", socketPath, "--products-config", config,
    "--first-party-file", firstPartyFile, "--now", capturedAt];
  const status = await runPlatformCli(cmd, {
    stdout: { write: (line) => output.push(String(line)) },
    stderr: { write: (line) => output.push(line) },
    env: { ...env, OSTROM_ADOPTION_TOKENS_JSON: encTokens, GH_TOKEN: fineGrained },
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
  assert.match(output.join(""), /Recorded 0 Bluesky profiles and 1 published posts/);
  assert.match(output.join(""), /Synced 1 publication event from Kirzner/);
  assert.doesNotMatch(output.join(""), /pat_fixture/);
  assert.deepEqual(calls.filter((path) => /^\/repos\/example-org\//.test(path)),
    ["/repos/example-org/denied", "/repos/example-org/private", "/repos/example-org/unverified"]);
  assert.equal(calls.filter((path) => path.startsWith("/downloads/")).length, 2);
  const client = new PlatformApiClient(socketPath);
  const summary = await client.request<AdoptionSummary>("GET", "/v1/adoption");
  assert.equal(kirznerRequests, 1);
  assert.deepEqual(summary.publications, [publicationEvent()]);
  assert.deepEqual(summary.pageViews.map(({ latest }) => latest.requestPath), ["/blog/current"]);
  const options = { capturedAt, mode: "full" };
  await assert.rejects(client.request("POST", collectKirznerSocketPath, { ...options, publications: [] }), /invalid Kirzner collection options/);
  await assert.rejects(client.request("POST", "/v1/adoption/publications", { publications: [] }), /not found/);
  assert.equal(kirznerRequests, 1);

  pageViews = sitePaths.map((path) => kirznerPage(path));
  publications = [];
  const runSelective = (flag: string) => runPlatformCli(["adoption", "collect", "--socket", socketPath, flag], {
    env: {}, fetcher: async () => assert.fail("the daemon should pull from Kirzner"),
    stdout: { write: (line) => output.push(String(line)) },
  });
  assert.equal(await runSelective("--pages-only"), 0);
  assert.equal(kirznerRequests, 2);
  const pagesOnly = await client.request<AdoptionSummary>("GET", "/v1/adoption");
  assert.deepEqual(pagesOnly.pageViews.map(({ latest }) => latest.requestPath).sort(), [...sitePaths, "/blog/current"].sort());
  assert.deepEqual(pagesOnly.publishedPosts, summary.publishedPosts);
  assert.deepEqual(pagesOnly.publications, summary.publications);

  pageViews = [kirznerPage("/posts-only-ignored")];
  assert.equal(await runSelective("--posts-only"), 0);
  assert.equal(kirznerRequests, 3);
  const postsOnly = await client.request<AdoptionSummary>("GET", "/v1/adoption");
  assert.deepEqual(postsOnly.pageViews, pagesOnly.pageViews);
  assert.deepEqual(postsOnly.publications, summary.publications);

  publications = undefined;
  await client.request("POST", collectKirznerSocketPath, options);
  assert.deepEqual((await client.request<AdoptionSummary>("GET", "/v1/adoption")).publications, [publicationEvent()]);
  publications = [];
  await client.request("POST", collectKirznerSocketPath, options);
  assert.deepEqual((await client.request<AdoptionSummary>("GET", "/v1/adoption")).publications, []);
  assert.deepEqual(summary.products.map(({ latest }) => latest.slug), ["example"]);
  assert.equal(summary.products[0]?.latest.outsideIssues7d, 1);
  assert.equal(summary.publishedPosts.posts[0]?.latest.uri, uri);
  assert.equal(summary.publishedPosts.posts[0]?.latest.likeCount, null);
  for (const json of [false, true]) {
    const lines: string[] = [];
    assert.equal(await runPlatformCli(["adoption", "summary", "--socket", socketPath, ...(json ? ["--json"] : [])],
      { stdout: { write: (line) => lines.push(String(line)) } }), 0);
    if (json) {
      assert.deepEqual(JSON.parse(lines.join("")).products, summary.products);
      assert.deepEqual(JSON.parse(lines.join("")).publishedPosts, summary.publishedPosts);
    } else {
      assert.match(lines.join(""), /Product\tRepository.*\nExample SDK\tExample-Org\/sdk\t2026-11-30\t42/);
      assert.match(lines.join(""), /Published posts\nLaunch post · — · — likes/);
    }
  }
});

const kirznerToken = "fixture-monitoring-token";
const kirznerConfig = {
  baseUrl: "https://monitoring.example.test",
  actors: [{ actor: blueskyHandle, label: "Fixture team" }],
  uris: [],
  projects: [{ projectSlug: "fixture.example.test", slug: "blog" }],
};
const sitePaths = ["/", "/blog", "/zh/blog", "/about", "/zh/about", "/projects", "/zh/projects"];
const emptyKirznerSummary = { collected_at: null, accounts: [], posts: [], page_views: [] };

function kirznerPublication(overrides: Record<string, unknown> = {}) {
  const event = publicationEvent();
  return {
    id: event.externalId, campaign_id: event.campaignId, campaign_slug: event.campaignSlug, post_id: event.postId,
    post_slug: event.postSlug, title: event.title, channel: event.channel, lang: event.lang, mode: event.mode,
    status: event.status, target_url: event.targetUrl, posted_url: event.postedUrl, posted_at: event.postedAt, ...overrides,
  };
}

function kirznerAccount(overrides: Record<string, unknown> = {}) {
  return {
    platform: "bluesky", actor_id: blueskyDid, handle: blueskyHandle, label: "Fixture account",
    snapshot_date: "2026-11-30", collected_at: capturedAt, followers: 5, posts_count: 7, wow: null, ...overrides,
  };
}

function kirznerPost(overrides: Record<string, unknown> = {}) {
  return {
    platform: "bluesky", uri: blueskyUri("launch"), actor_id: blueskyDid, handle: blueskyHandle,
    label: null, title: "Fixture launch", text_excerpt: null, product_slug: null, published_at: "2026-11-20T10:00:00Z",
    snapshot_date: "2026-11-30", collected_at: capturedAt,
    likes: 12, replies: 0, reposts: null, quotes: null, views: null, wow: null, ...overrides,
  };
}

function kirznerPage(requestPath: string, day = "2026-11-30", overrides: Record<string, unknown> = {}) {
  return {
    platform: "vercel", project_slug: "fixture.example.test", project_name: "Example blog", request_path: requestPath,
    snapshot_date: day, collected_at: `${day}T04:10:00Z`, window_day: offsetDay(day, -1),
    window_7d_start: offsetDay(day, -7), window_7d_end: offsetDay(day, -1),
    pageviews_day: 12, visitors_day: 9, pageviews_7d: 100, visitors_7d: 80, wow: null, ...overrides,
  };
}

test("loads Kirzner config and a private JSON token from XDG config or the environment", async (t) => {
  const root = await directory(t);
  const env = { XDG_CONFIG_HOME: root };
  const configDir = join(root, "ostrom");
  const configFile = join(configDir, "adoption-kirzner.json");
  const tokenFile = join(configDir, "kirzner-monitoring-token.json");
  await mkdir(configDir);
  assert.equal(await loadAdoptionKirznerConfig(undefined, env), null);
  await assert.rejects(loadAdoptionKirznerConfig(configFile, env), /cannot read adoption Kirzner config/);
  await assert.rejects(loadAdoptionKirznerToken(undefined, env), /cannot open Kirzner monitoring token file/);
  for (const invalid of [
    "{",
    JSON.stringify({ ...kirznerConfig, baseUrl: "http://monitoring.example.test" }),
    JSON.stringify({ ...kirznerConfig, baseUrl: "https://fixture-user@monitoring.example.test" }),
    JSON.stringify({ ...kirznerConfig, actors: [{ actor: "invalid actor" }] }),
    JSON.stringify({ ...kirznerConfig, projects: [{ projectSlug: "invalid slug" }] }),
    JSON.stringify({ ...kirznerConfig, projects: [...kirznerConfig.projects, ...kirznerConfig.projects] }),
  ]) {
    await writeFile(configFile, invalid);
    await assert.rejects(loadAdoptionKirznerConfig(undefined, env), /invalid|unique/);
  }
  await writeFile(configFile, JSON.stringify(kirznerConfig));
  assert.deepEqual(await loadAdoptionKirznerConfig(undefined, env), kirznerConfig);
  assert.deepEqual(await loadAdoptionKirznerConfig(configFile, { ...env, OSTROM_KIRZNER_BASE_URL: "http://localhost:4321" }),
    { ...kirznerConfig, baseUrl: "http://localhost:4321" });
  await writeFile(tokenFile, JSON.stringify({ token: kirznerToken }), { mode: 0o600 });
  assert.equal(await loadAdoptionKirznerToken(undefined, env), kirznerToken);
  const envToken = { ...env, OSTROM_KIRZNER_MONITORING_TOKEN: "fixture-env-token" };
  assert.equal(await loadAdoptionKirznerToken(undefined, envToken), "fixture-env-token");
  assert.equal(await loadAdoptionKirznerToken(tokenFile, envToken), kirznerToken);
  if (process.platform !== "win32") {
    await chmod(tokenFile, 0o644);
    await assert.rejects(loadAdoptionKirznerToken(undefined, env), /mode 0600/);
    await chmod(tokenFile, 0o600);
  }
  await writeFile(tokenFile, '{"token":');
  await assert.rejects(loadAdoptionKirznerToken(undefined, env), /invalid JSON/);
});

test("pulls a single authenticated summary and keeps every path from each configured project's newest Vercel snapshot", async () => {
  const otherHandle = "fixture-other.example.test";
  const oldDate = "2026-11-29";
  const config = { ...kirznerConfig, uris: [{ uri: blueskyUri("launch"), label: "Launch", productSlug: "fixture-app" }],
    projects: [...kirznerConfig.projects, { projectSlug: "fixture-second", slug: "second" }] };
  let requests = 0;
  const result = await collectKirznerAdoption(config, kirznerToken, async (input, init) => {
    requests++;
    assert.equal(String(input), "https://monitoring.example.test/api/monitoring/summary");
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal instanceof AbortSignal);
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${kirznerToken}`);
    return Response.json({
      collected_at: capturedAt,
      accounts: [kirznerAccount(), kirznerAccount({ platform: "x", followers: 999 }),
        kirznerAccount({ actor_id: otherHandle, handle: otherHandle })],
      posts: [kirznerPost(), kirznerPost({ platform: "x", likes: 999 }),
        kirznerPost({ uri: blueskyUri("unlisted"), actor_id: otherHandle, handle: otherHandle })],
      page_views: [kirznerPage("/blog/stale", oldDate), kirznerPage("/blog/current"), kirznerPage("/zh/blog/current"),
        ...sitePaths.map((path) => kirznerPage(path, undefined, { pageviews_day: 0, visitors_day: null })),
        kirznerPage("/blog/wrong-platform", undefined, { platform: "x" }),
        kirznerPage("/blog/wrong-project", undefined, { project_slug: "fixture-unlisted" }),
        kirznerPage("/second-current", oldDate, { project_slug: "fixture-second" })],
    });
  });
  assert.equal(requests, 1);
  assert.deepEqual(result.profiles, [blueskyProfile(undefined, {
    actor: blueskyHandle, label: "Fixture team", followersCount: 5, postsCount: 7,
  })]);
  assert.deepEqual(result.posts, [blueskyPost(undefined, { label: "Launch", productSlug: "fixture-app", postText: null })]);
  const counts = { pageviewsDay: 12, visitorsDay: 9, pageviews7d: 100, visitors7d: 80 };
  assert.deepEqual(result.pageViews, [
    vercelPageView(undefined, { ...counts, requestPath: "/blog/current" }),
    vercelPageView(undefined, { ...counts, requestPath: "/zh/blog/current" }),
    ...sitePaths.map((requestPath) => vercelPageView(undefined, { ...counts, requestPath, pageviewsDay: 0, visitorsDay: null })),
    vercelPageView(oldDate, { ...counts, requestPath: "/second-current", projectSlug: "second" }),
  ]);
});

test("pins Kirzner publication fields, ignores invalid or unsafe rows, and distinguishes absence from empty", async () => {
  const pull = (summary: unknown) => collectKirznerAdoption(kirznerConfig, kirznerToken,
    async () => Response.json(summary), { capturedAt });
  const valid = kirznerPublication();
  const nullable = kirznerPublication({ id: "release-linkedin", channel: "linkedin", target_url: undefined,
    posted_url: null, posted_at: null });
  const http = kirznerPublication({ id: "release-x", channel: "x", posted_url: "http://social.example.test/release" });
  const result = await pull({ ...emptyKirznerSummary, publications: [valid, nullable, http, null,
    kirznerPublication({ status: "approved" }), kirznerPublication({ posted_url: "javascript:alert(1)" }),
    kirznerPublication({ target_url: "JaVaScRiPt:alert(1)" }), kirznerPublication({ posted_url: "//social.example.test/release" }),
    kirznerPublication({ target_url: "https:\\example.test" }), kirznerPublication({ posted_at: "yesterday" }),
    kirznerPublication({ campaign_id: 11 }), kirznerPublication({ title: " " })] });
  assert.deepEqual(result.publications, [publicationEvent(),
    publicationEvent({ externalId: "release-linkedin", channel: "linkedin", targetUrl: null, postedUrl: null, postedAt: null }),
    publicationEvent({ externalId: "release-x", channel: "x", postedUrl: "http://social.example.test/release" })]);
  assert.equal((await pull(emptyKirznerSummary)).publications, undefined);
  assert.deepEqual((await pull({ ...emptyKirznerSummary, publications: [] })).publications, []);
  await assert.rejects(pull({ ...emptyKirznerSummary, publications: null }), /returned invalid data/);
});

test("pages-only and posts-only collection preserve the SQLite cache on a failed Kirzner pull", async (t) => {
  const root = await directory(t);
  const db = join(root, "platform.sqlite");
  const config = join(root, "kirzner.json");
  const env = { XDG_CONFIG_HOME: root, OSTROM_KIRZNER_MONITORING_TOKEN: kirznerToken };
  const output: string[] = [];
  const store = PlatformStore.open(db);
  t.after(() => store.close());
  const writer = { write: (line: string) => output.push(line) };
  const command = ["adoption", "collect", "--db", db, "--now", "2026-12-02T04:15:00Z"];
  const run = (mode: string, fetcher: typeof fetch, extra: string[] = []) =>
    runPlatformCli([...command, mode, ...extra], { env, stdout: writer, stderr: writer, fetcher });

  const noFetch: typeof fetch = async () => assert.fail("missing configuration must skip fetch");
  assert.equal(await run("--posts-only", noFetch), 1);
  assert.match(output.pop() ?? "", /unconfigured/);
  assert.equal(await run("--pages-only", noFetch, ["--kirzner-config", config]), 1);
  assert.match(output.pop() ?? "", /cannot read adoption Kirzner config/);

  await writeFile(config, JSON.stringify(kirznerConfig));
  const flags = ["--kirzner-config", config];
  const good: typeof fetch = async () => Response.json({ collected_at: capturedAt,
    accounts: [kirznerAccount()], posts: [kirznerPost()], page_views: [kirznerPage("/blog/current"), kirznerPage("/blog/stale", "2026-11-29")] });
  const old = vercelPageView("2026-11-29", { requestPath: "/blog/old-cache", pageviews7d: 900 });
  store.recordPageViewSnapshots([old]);
  store.recordPublicationEvents([publicationEvent()]);
  assert.equal(await run("--pages-only", good, flags), 0);
  assert.deepEqual(store.readAdoptionSummary(capturedAt).publishedPosts, { profiles: [], posts: [] });
  assert.equal(await run("--posts-only", good, flags), 0);
  const before = store.readAdoptionSummary(capturedAt);
  assert.deepEqual(before.publications, [publicationEvent()]);
  assert.deepEqual(before.pageViews.map(({ latest }) => [latest.requestPath, latest.snapshotDate]), [["/blog/current", "2026-11-30"]]);
  assert.deepEqual(store.readAdoptionDetail("page", "blog:/blog/old-cache"), {
    kind: "page", key: "blog:/blog/old-cache", snapshots: [old],
  });
  assert.equal(before.publishedPosts.posts[0]?.latest.label, "Fixture launch");
  assert.equal(before.publishedPosts.profiles[0]?.latest.followersCount, 5);
  const failures: Array<[typeof fetch, RegExp]> = [
    [async () => new Response(kirznerToken, { status: 401 }), /returned HTTP 401/],
    [async () => new Response(kirznerToken, { status: 403 }), /returned HTTP 403/],
    [async () => new Response("{"), /returned invalid data/],
    [async () => { throw new Error(kirznerToken); }, /request failed/],
    [async () => Response.json({ ...emptyKirznerSummary, page_views: [kirznerPage("/blog/current", undefined, { visitors_day: "9" })] }),
      /returned invalid data/],
    [async () => Response.json({ ...emptyKirznerSummary, page_views: null }), /returned invalid data/],
  ];
  for (const [fetcher, error] of failures) {
    assert.equal(await run("--pages-only", fetcher, flags), 1);
    const log = output.pop() ?? "";
    assert.match(log, error);
    assert.doesNotMatch(log, /fixture-monitoring-token/);
    assert.deepEqual(store.readAdoptionSummary(capturedAt), before);
  }
  assert.equal(await run("--posts-only", async () => Response.json({
    ...emptyKirznerSummary, accounts: [kirznerAccount({ posts_count: -1 })],
    posts: [kirznerPost({ likes: 99 })],
  }), flags), 1);
  assert.match(output.pop() ?? "", /returned invalid data/);
  assert.deepEqual(store.readAdoptionSummary(capturedAt), before);
  assert.equal(await run("--posts-only", async () => Response.json({ ...emptyKirznerSummary, publications: [] }), flags), 0);
  assert.deepEqual(store.readAdoptionSummary(capturedAt), before);
  assert.doesNotMatch(output.join(""), /fixture-monitoring-token/);
});

const rssFeed = { slug: "blog", label: "Engineering Blog", url: "https://example.test/rss.xml", lang: "en" };
const blueskyFeed = { actor: "example.bsky.social", label: "Official Bluesky", limit: 20 };
const rssXml = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <item><title><![CDATA[Release <one> & two]]>
    &amp; &#51;&#127;</title>
    <link>https://example.test/post?a=1&amp;b=2</link><guid>stable-id</guid>
    <pubDate>Mon, 30 Nov 2026 04:05:00 GMT</pubDate>
  </item>
  <item><title>Unsafe link</title><link>javascript:alert(1)</link></item>
  <item><title>Credentials</title><link>https://fixture-user@example.test/post</link></item>
</channel></rss>`;

test("RSS publications decode XML text, validate links, and keep stable GUID identities", () => {
  const events = parseFeedPublications(rssXml, rssFeed, capturedAt);
  assert.equal(events.length, 1);
  const [post] = events;
  assert.equal(post?.title, "Release <one> & two & 3");
  assert.equal(post?.postedUrl, "https://example.test/post?a=1&b=2");
  assert.equal(post?.postedAt, "2026-11-30T04:05:00.000Z");
  assert.equal(post?.campaignId, "feed:rss:blog");
  assert.equal(post?.channel, "blog");
  assert.equal(post?.mode, "rss");
  assert.equal(parseFeedPublications(rssXml.replace("/post?", "/moved?"), rssFeed, capturedAt)[0]?.postId, post?.postId);
  assert.throws(() => parseFeedPublications('<!DOCTYPE rss [<!ENTITY custom "value">]>' + rssXml, rssFeed, capturedAt),
    /invalid RSS or Atom XML/);
});

test("Atom publications use the alternate link and fall back to the updated timestamp", () => {
  const atom = `<a:feed xmlns:a="http://www.w3.org/2005/Atom">
    <a:entry><a:title>Keeping &quot;names&quot; &#x1F680;</a:title><a:id>urn:example:entry</a:id>
      <a:link rel="self" href="https://example.test/entry.xml" />
      <a:link href='https://example.test/entry?x=1&amp;y=2' rel='alternate' />
      <a:updated>2026-11-30T06:05:00+02:00</a:updated>
    </a:entry>
  </a:feed>`;
  const [entry] = parseFeedPublications(atom, rssFeed, capturedAt);
  assert.equal(entry?.title, 'Keeping "names" 🚀');
  assert.equal(entry?.postedUrl, "https://example.test/entry?x=1&y=2");
  assert.equal(entry?.postedAt, "2026-11-30T04:05:00.000Z");
  assert.deepEqual(parseFeedPublications("<feed/>", rssFeed, capturedAt), []);
  const items = Array.from({ length: 101 }, (_, index) =>
    `<item><title>Post ${index}</title><link>https://example.test/${index}</link></item>`).join("");
  assert.equal(parseFeedPublications(`<rss><channel>${items}</channel></rss>`, rssFeed, capturedAt).length, 100);
});

const authorPost = {
  uri: "at://did:plc:example/app.bsky.feed.post/post-key",
  author: { handle: blueskyFeed.actor, did: "did:plc:example" },
  record: { text: " An original post ", langs: ["en"], createdAt: capturedAt },
};

test("Bluesky author publications exclude reposts, replies and other authors", () => {
  const original = { post: authorPost };
  const repost = { post: { ...authorPost, uri: authorPost.uri + "-repost" },
    reason: { $type: "app.bsky.feed.defs#reasonRepost" } };
  const reply = { post: { ...authorPost, record: { ...authorPost.record, reply: {} } } };
  const other = { post: { ...authorPost, author: { ...authorPost.author, handle: "other.bsky.social" } } };
  const malformed = { post: { ...authorPost, uri: authorPost.uri + "?" } };
  const events = parseBlueskyFeedPublications({ feed: [repost, reply, other, malformed, original] }, blueskyFeed, capturedAt);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.campaignId, "feed:bluesky:example.bsky.social");
  assert.equal(events[0]?.mode, "bluesky_feed");
  assert.equal(events[0]?.title, "An original post");
  assert.equal(events[0]?.postedUrl, "https://bsky.app/profile/example.bsky.social/post/post-key");
});

test("direct feed configuration is optional and enforces source URL and size limits", async (t) => {
  const path = join(await directory(t), "feeds.json");
  assert.equal(await loadAdoptionFeedsConfig(undefined, {}), null);
  const env = { OSTROM_ADOPTION_FEEDS_PATH: path };
  const save = (config: unknown) => writeFile(path, JSON.stringify(config));
  await save({ rss: [rssFeed], bluesky: [blueskyFeed] });
  assert.deepEqual(await loadAdoptionFeedsConfig(undefined, env), { rss: [rssFeed], bluesky: [blueskyFeed] });
  for (const url of ["http://example.test/feed", "https://fixture-user@example.test/feed", "javascript:alert(1)"]) {
    await save({ rss: [{ ...rssFeed, url }] });
    await assert.rejects(loadAdoptionFeedsConfig(path, {}), /invalid RSS feed URL/);
  }
  await save({ rss: Array(21).fill(rssFeed) });
  await assert.rejects(loadAdoptionFeedsConfig(path, {}), /at most 20/);
  for (const limit of [0, 1.5, 101]) {
    await save({ bluesky: [{ ...blueskyFeed, limit }] });
    await assert.rejects(loadAdoptionFeedsConfig(path, {}), /invalid Bluesky feed limit/);
  }
});

test("direct feed sync preserves failed sources and still refreshes other sources", async (t) => {
  const path = join(await directory(t), "feeds.json");
  await writeFile(path, JSON.stringify({ rss: [rssFeed], bluesky: [blueskyFeed] }));
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  store.recordPublicationEvents([publicationEvent()]);
  let oversized = false;
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    const url = new URL(String(input));
    if (url.href === rssFeed.url) return new Response(oversized ? new Uint8Array(2 * 1024 * 1024 + 1) : rssXml);
    assert.equal(url.origin, "https://public.api.bsky.app");
    assert.equal(url.pathname, "/xrpc/app.bsky.feed.getAuthorFeed");
    assert.equal(url.searchParams.get("actor"), blueskyFeed.actor);
    assert.equal(url.searchParams.get("limit"), "20");
    assert.equal(url.searchParams.get("filter"), "posts_no_replies");
    return Response.json({ feed: oversized ? [] : [{ post: authorPost }] });
  };
  assert.deepEqual(await syncFeedPublications(store, path, capturedAt, {}, fetcher), { publications: 2, failed: [] });
  oversized = true;
  assert.deepEqual(await syncFeedPublications(store, path, capturedAt, {}, fetcher), {
    publications: 0, failed: [{ slug: "feed:rss:blog", reason: "feed response exceeds 2 MiB" }],
  });
  assert.deepEqual(store.readAdoptionSummary().publications.map(({ campaignId }) => campaignId), ["launch", "feed:rss:blog"]);
});
