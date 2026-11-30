import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { adoptionSnapshot, adoptionTraffic, blueskyDid, blueskyHandle, blueskyUri, vercelPageView } from "./adoption.fixture.ts";
import { collectAdoptionProduct, collectPublishedPosts, collectVercelPageViews, offsetDay } from "./adoption.ts";
import { PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { runPlatformCli } from "./cli.ts";
import { loadAdoptionBlueskyConfig, loadAdoptionProducts, loadAdoptionTokens, loadAdoptionVercelConfig } from "./config.ts";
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
    .map(({ strict }) => strict), [1, 1, 1, 1, 1]);
});

test("CLI refuses private or unverified repositories and also collects configured Bluesky posts", async (t) => {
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
  await mkdir(join(root, "ostrom"));
  const uri = blueskyUri("launch");
  await writeFile(join(root, "ostrom", "adoption-bluesky.json"), JSON.stringify({
    actors: [], uris: [{ uri, label: "Launch post" }],
  }));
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
    env: { XDG_CONFIG_HOME: root, OSTROM_ADOPTION_TOKENS_JSON: encTokens, GH_TOKEN: fineGrained },
    fetcher: async (...args) => {
      const { pathname, origin, searchParams } = new URL(String(args[0]));
      calls.push(pathname);
      if (origin === "https://public.api.bsky.app") {
        assert.equal(pathname, "/xrpc/app.bsky.feed.getPosts");
        assert.deepEqual(searchParams.getAll("uris"), [uri]);
        assert.equal(args[1]?.headers, undefined);
        return Response.json({ posts: [] });
      }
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
  assert.doesNotMatch(output.join(""), /pat_fixture/);
  assert.deepEqual(calls.filter((path) => /^\/repos\/example-org\//.test(path)),
    ["/repos/example-org/denied", "/repos/example-org/private", "/repos/example-org/unverified"]);
  assert.equal(calls.filter((path) => path.startsWith("/downloads/")).length, 2);
  const summary = await new PlatformApiClient(socketPath).request<AdoptionSummary>("GET", "/v1/adoption");
  assert.deepEqual(summary.products.map(({ latest }) => latest.slug), ["example"]);
  assert.equal(summary.products[0]?.latest.outsideIssues7d, 1);
  assert.equal(summary.publishedPosts.posts[0]?.latest.uri, uri);
  assert.equal(summary.publishedPosts.posts[0]?.latest.likeCount, null);
  for (const json of [false, true]) {
    const lines: string[] = [];
    assert.equal(await runPlatformCli(["adoption", "summary", "--socket", socketPath, ...(json ? ["--json"] : [])],
      { stdout: { write: (line) => lines.push(line) } }), 0);
    if (json) {
      assert.deepEqual(JSON.parse(lines.join("")).products, summary.products);
      assert.deepEqual(JSON.parse(lines.join("")).publishedPosts, summary.publishedPosts);
    } else {
      assert.match(lines.join(""), /Product\tRepository.*\nExample SDK\tExample-Org\/sdk\t2026-11-30\t42/);
      assert.match(lines.join(""), /Published posts\nLaunch post · — · — likes/);
    }
  }
});

test("Bluesky config is optional by default and validates explicit sources", async (t) => {
  const root = await directory(t);
  const env = { XDG_CONFIG_HOME: root };
  const configDir = join(root, "ostrom");
  const file = join(configDir, "adoption-bluesky.json");
  await mkdir(configDir);
  assert.equal(await loadAdoptionBlueskyConfig(undefined, env), null);
  await assert.rejects(loadAdoptionBlueskyConfig(file, env), /cannot read adoption Bluesky config/);
  const good = {
    actors: [{ actor: blueskyHandle, discoverAuthorFeed: true }, { actor: blueskyDid, label: " Example team " }],
    uris: [{ uri: blueskyUri("launch"), productSlug: "kirzner" }],
  };
  for (const bad of [
    "{", "null", JSON.stringify({ ...good, actors: [{ actor: "not a handle" }] }),
    JSON.stringify({ ...good, actors: [{ actor: blueskyHandle, discoverAuthorFeed: 1 }] }),
    JSON.stringify({ ...good, uris: [{ uri: "at://example.bsky.social/app.bsky.feed.post/a/b" }] }),
    JSON.stringify({ ...good, uris: [{ uri: blueskyUri("launch"), label: true }] }),
    JSON.stringify({ ...good, uris: [{ uri: blueskyUri("launch"), productSlug: "/" }] }),
    JSON.stringify({ ...good, kirznerCampaignFiles: null }),
    ...["http://publisher.example/api/publish/status", "https://publisher.example/other",
      "https://user@publisher.example/api/publish/status"].map((url) => JSON.stringify({ ...good, kirznerPublishStatusUrls: [url] })),
  ]) {
    await writeFile(file, bad);
    await assert.rejects(loadAdoptionBlueskyConfig(file, env), /invalid/);
  }
  const status = "http://localhost/api/publish/status?platform=bluesky";
  await writeFile(file, JSON.stringify({ ...good, kirznerCampaignFiles: ["campaign.json"], kirznerPublishStatusUrls: [status] }));
  assert.deepEqual(await loadAdoptionBlueskyConfig(undefined, env), {
    ...good, actors: [{ actor: blueskyHandle, discoverAuthorFeed: true }, { actor: blueskyDid, label: "Example team" }],
    kirznerCampaignFiles: [join(configDir, "campaign.json")], kirznerPublishStatusUrls: [status],
  });
});

test("collects token-free Bluesky profiles and batches deduplicated post references from every source", async (t) => {
  const campaign = join(await directory(t), "campaign.json");
  const status = "https://publisher.example/api/publish/status";
  const explicit = Array.from({ length: 20 }, (_, index) => ({ uri: blueskyUri(`post-${index}`) }));
  const launch = explicit[0]!.uri;
  const deleted = explicit[1]!.uri;
  const author = { did: blueskyDid, handle: blueskyHandle };
  const otherDid = "did:plc:otherexampleactor123456";
  await writeFile(campaign, JSON.stringify({
    campaign: "example", items: [], records: [
      { uri: launch, label: "Duplicate" }, { uri: blueskyUri("file-uri") },
      { post_uri: blueskyUri("file-post-uri") }, { reference: blueskyUri("file-reference") },
      { url: blueskyUri("file-url") }, { native_id: blueskyUri("file-native-id"), item: "Campaign item" },
      { uri: "at://example.bsky.social/app.bsky.feed.like/not-a-post" },
    ],
  }));
  const routes: string[] = [];
  const batches: string[][] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    routes.push(url.pathname);
    assert.ok(init);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers, undefined);
    if (url.href === status) return Response.json({ items: [
      { platform: "bluesky", state: "confirmed_public", public_url: blueskyUri("status-uri") },
      { platform: "bluesky", state: "confirmed_public", public_url: `https://bsky.app/profile/${blueskyHandle}/post/status-handle` },
      { platform: "bluesky", state: "confirmed_public", public_url: `https://bsky.app/profile/${blueskyDid}/post/status-did` },
      { platform: "bluesky", state: "verified_draft", public_url: blueskyUri("draft") },
      { platform: "other", state: "confirmed_public", public_url: blueskyUri("wrong-platform") },
      { platform: "bluesky", state: "confirmed_public", public_url: "https://other.example/profile/example.bsky.social/post/wrong-host" },
    ] });
    assert.equal(url.origin, "https://public.api.bsky.app");
    if (url.pathname.endsWith(".getProfile")) {
      assert.equal(url.searchParams.get("actor"), blueskyDid);
      return Response.json({ ...author, followersCount: 123, postsCount: "invalid" });
    }
    if (url.pathname.endsWith(".getAuthorFeed")) {
      assert.deepEqual(Object.fromEntries(url.searchParams), { actor: blueskyDid, filter: "posts_no_replies", limit: "50" });
      return Response.json({ feed: [
        { post: { author, uri: launch } },
        { post: { author, uri: blueskyUri("feed-post") } },
        { post: { author: { did: otherDid }, uri: `at://${otherDid}/app.bsky.feed.post/repost` } },
      ] });
    }
    assert.ok(url.pathname.endsWith(".getPosts"));
    const uris = url.searchParams.getAll("uris");
    batches.push(uris);
    return Response.json({ posts: uris.filter((uri) => uri !== deleted).map((uri) => uri === launch
      ? { uri, author, likeCount: 0, repostCount: false, quoteCount: -1, viewsCount: 999,
        record: { text: `  Example\n launch   ${"x".repeat(150)}`, createdAt: "2026-11-20T10:00:00Z" } }
      : { uri, indexedAt: "2026-11-22T10:00:00Z" }) });
  };
  const result = await collectPublishedPosts({
    actors: [{ actor: blueskyDid, label: "Example team", discoverAuthorFeed: true }],
    uris: [{ uri: launch, label: "Explicit launch", productSlug: "kirzner" }, ...explicit],
    kirznerCampaignFiles: [campaign], kirznerPublishStatusUrls: [status],
  }, capturedAt, fetcher);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(routes, ["/xrpc/app.bsky.actor.getProfile", "/api/publish/status",
    "/xrpc/app.bsky.feed.getAuthorFeed", "/xrpc/app.bsky.feed.getPosts", "/xrpc/app.bsky.feed.getPosts"]);
  assert.deepEqual(result.profiles, [{
    platform: "bluesky", actor: blueskyDid, handle: blueskyHandle, label: "Example team", snapshotDate: "2026-11-30",
    capturedAt, followersCount: 123, postsCount: null,
  }]);
  assert.deepEqual(batches.map((batch) => batch.length), [25, 4]);
  assert.deepEqual(batches.flat(), [...explicit.map(({ uri }) => uri),
    ...["file-uri", "file-post-uri", "file-reference", "file-url", "file-native-id",
      "status-uri", "status-handle", "status-did", "feed-post"].map(blueskyUri)]);
  assert.equal(result.posts.length, 29);
  assert.deepEqual(result.posts[0], {
    platform: "bluesky", uri: launch, actor: blueskyDid, handle: blueskyHandle, label: "Explicit launch", productSlug: "kirzner",
    snapshotDate: "2026-11-30", capturedAt, postText: `Example launch ${"x".repeat(105)}`, publishedAt: "2026-11-20T10:00:00.000Z",
    likeCount: 0, repostCount: null, replyCount: null, quoteCount: null, viewsCount: null,
  });
  assert.deepEqual(result.posts[1], {
    platform: "bluesky", uri: deleted, actor: blueskyDid, handle: null, label: null, productSlug: null,
    snapshotDate: "2026-11-30", capturedAt, postText: null, publishedAt: null,
    likeCount: null, repostCount: null, replyCount: null, quoteCount: null, viewsCount: null,
  });
  assert.equal(result.posts.find(({ uri }) => uri === blueskyUri("file-native-id"))?.label, "Campaign item");
  assert.equal(result.posts.at(-1)?.publishedAt, null);
});

test("normalizes handle AT-URIs to DIDs and matches unprofiled handle references", async () => {
  const handleUri = `at://${blueskyHandle}/app.bsky.feed.post/post1`;
  const didUri = blueskyUri("post1");
  const calls: string[][] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith(".getProfile")) return Response.json({ did: blueskyDid, handle: blueskyHandle });
    assert.ok(url.pathname.endsWith(".getPosts"));
    const uris = url.searchParams.getAll("uris");
    calls.push(uris);
    return Response.json({ posts: uris.map((uri) => ({ uri, author: { did: blueskyDid, handle: blueskyHandle },
      likeCount: 7, repostCount: 3, record: { createdAt: "2026-11-20T10:00:00Z" } })) });
  };
  const profiled = await collectPublishedPosts({ actors: [{ actor: blueskyDid }],
    uris: [{ uri: handleUri }, { uri: didUri }], kirznerCampaignFiles: [], kirznerPublishStatusUrls: [] }, capturedAt, fetcher);
  assert.deepEqual(calls, [[didUri]]);
  assert.equal(profiled.posts.length, 1);
  assert.equal(profiled.posts[0]?.uri, didUri);
  assert.equal(profiled.posts[0]?.likeCount, 7);
  assert.equal(profiled.posts[0]?.repostCount, 3);

  const unprofiledHandle = "unlisted.bsky.social";
  const unprofiledUri = `at://${unprofiledHandle}/app.bsky.feed.post/post2`;
  const unprofiledDidUri = blueskyUri("post2");
  const unprofiled = await collectPublishedPosts({ actors: [], uris: [
    { uri: unprofiledUri, label: "Unprofiled reference" },
    { uri: unprofiledDidUri, productSlug: "kirzner" },
  ],
    kirznerCampaignFiles: [], kirznerPublishStatusUrls: [] }, capturedAt, async (input) => {
    const url = new URL(String(input));
    assert.ok(url.pathname.endsWith(".getPosts"));
    return Response.json({ posts: [{ uri: unprofiledDidUri, author: { did: blueskyDid, handle: unprofiledHandle },
      likeCount: 11, repostCount: 4, record: {} }] });
  });
  assert.equal(unprofiled.posts.length, 1);
  assert.equal(unprofiled.posts[0]?.uri, unprofiledDidUri);
  assert.equal(unprofiled.posts[0]?.likeCount, 11);
  assert.equal(unprofiled.posts[0]?.repostCount, 4);
  assert.equal(unprofiled.posts[0]?.label, "Unprofiled reference");
  assert.equal(unprofiled.posts[0]?.productSlug, "kirzner");
  assert.equal(unprofiled.posts[0]?.publishedAt, null);
});

test("posts-only collection needs no GitHub configuration and persists healthy rows on partial failure", async (t) => {
  const root = await directory(t);
  const file = join(root, "bluesky.json");
  const db = join(root, "platform.sqlite");
  const env = { XDG_CONFIG_HOME: root };
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io = { env, stdout: { write: (line: string) => stdout.push(line) }, stderr: { write: (line: string) => stderr.push(line) } };
  const collect = ["adoption", "collect", "--posts-only", "--db", db, "--now", capturedAt];
  assert.equal(await runPlatformCli(collect, io), 1);
  assert.match(stdout.pop() ?? "", /unconfigured/);
  assert.equal(await runPlatformCli([...collect, "--bluesky-config", file], io), 1);
  assert.match(stderr.pop() ?? "", /cannot read adoption Bluesky config/);
  const denied = "denied.bsky.social";
  const uris = Array.from({ length: 26 }, (_, index) => ({ uri: blueskyUri(`post-${index}`), label: `Post ${index}` }));
  await writeFile(file, JSON.stringify({ actors: [{ actor: denied }, { actor: blueskyDid }], uris }));
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://public.api.bsky.app");
    if (url.pathname.endsWith(".getProfile")) return url.searchParams.get("actor") === denied
      ? new Response(null, { status: 503 }) : Response.json({ handle: blueskyHandle });
    assert.ok(url.pathname.endsWith(".getPosts"));
    return url.searchParams.getAll("uris").length === 25 ? new Response(null, { status: 503 }) : Response.json({ posts: [] });
  };
  assert.equal(await runPlatformCli([...collect, "--bluesky-config", file, "--json"], { ...io, fetcher }), 1);
  assert.deepEqual(JSON.parse(stdout.pop() ?? ""), {
    capturedAt, recorded: [], failed: [], publishedPosts: {
      profiles: 1, posts: 1, errors: [`${denied}: Bluesky getProfile returned HTTP 503`, "Bluesky getPosts batch 1 returned HTTP 503"],
    },
  });
  assert.equal(await runPlatformCli(["adoption", "summary", "--db", db], io), 0);
  assert.match(stdout.pop() ?? "", /Published posts\nBluesky .* — followers\nPost 25 · — · — likes · — reposts · — replies · — quotes/);
});

const vercelProject = {
  projectId: "prj_example123", teamId: "team_example123", slug: "blog", name: "Example blog",
  pathPrefixes: ["/blog/"], trackedPaths: ["/about", "/unreturned"],
};
const vercelToken = "fixture-analytics-token";

test("Vercel queries both complete UTC windows and preserves unreturned counts", async () => {
  const seen: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const since = url.searchParams.get("since")!;
    seen.push(since);
    assert.equal(url.origin + url.pathname, "https://api.vercel.com/v1/query/web-analytics/visits/aggregate");
    assert.deepEqual(Object.fromEntries(url.searchParams), { projectId: "prj_example123", teamId: "team_example123",
      since, until: "2026-11-30T00:00:00.000Z", by: "requestPath", limit: "100" });
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal instanceof AbortSignal);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${vercelToken}`);
    assert.equal(headers.get("accept"), "application/json");
    return Response.json({ data: since.startsWith("2026-11-29") ? [
      { requestPath: "/blog/day", pageviews: 0, visitors: 0 }, { requestPath: "Others", pageviews: 90, visitors: 80 },
      { requestPath: "/excluded", pageviews: 9, visitors: 8 }, { requestPath: "/about", pageviews: "1", visitors: 1 },
    ] : [
      { requestPath: "/blog/week", pageviews: 19, visitors: 9 }, { requestPath: "referrer", pageviews: 1, visitors: 1 },
      { requestPath: "/about", pageviews: 7 },
    ] });
  };
  const rows = await collectVercelPageViews(vercelProject, new Map([["team_example123", vercelToken]]), capturedAt, fetcher);
  assert.deepEqual(seen, ["2026-11-29T00:00:00.000Z", "2026-11-23T00:00:00.000Z"]);
  assert.deepEqual(rows, [
    vercelPageView(undefined, { requestPath: "/about", visitorsDay: 1, pageviews7d: 7 }),
    vercelPageView(undefined, { requestPath: "/unreturned" }),
    vercelPageView(undefined, { requestPath: "/blog/day", pageviewsDay: 0, visitorsDay: 0 }),
    vercelPageView(undefined, { requestPath: "/blog/week", pageviews7d: 19, visitors7d: 9 }),
  ]);
});

test("pages-only collection records nulls for missing credentials and refuses unsafe token files", async (t) => {
  const root = await directory(t);
  const configDir = join(root, "ostrom");
  const config = join(configDir, "adoption-vercel.json");
  const tokenFile = join(configDir, "adoption-vercel-token.json");
  const db = join(root, "platform.sqlite");
  const env = { XDG_CONFIG_HOME: root, VERCEL_TOKEN: vercelToken };
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io = { env, stdout: { write: (line: string) => stdout.push(line) }, stderr: { write: (line: string) => stderr.push(line) },
    fetcher: (async () => assert.fail("missing token must skip fetch")) satisfies typeof fetch };
  const command = ["adoption", "collect", "--pages-only", "--db", db, "--now", capturedAt];
  assert.equal(await runPlatformCli(command, io), 1);
  assert.match(stdout.pop() ?? "", /unconfigured/);
  assert.equal(await runPlatformCli([...command, "--vercel-config", config], io), 1);
  assert.match(stderr.pop() ?? "", /cannot read adoption Vercel config/);
  await mkdir(configDir);
  for (const projects of [[vercelProject, vercelProject], [{ ...vercelProject, trackedPaths: ["invalid"] }]]) {
    await writeFile(config, JSON.stringify({ projects }));
    await assert.rejects(loadAdoptionVercelConfig(undefined, env), /unique|expected paths/);
  }
  await writeFile(config, JSON.stringify({ projects: [
    { ...vercelProject, trackedPaths: ["/blog/", "/blog/", "/blog/article"] },
    { ...vercelProject, slug: "prefix", pathPrefixes: ["/articles/"], trackedPaths: [] },
    { slug: "root", name: "Example blog", projectId: "prj_example456" },
  ] }));
  assert.equal(await runPlatformCli(command, io), 0);
  assert.equal(await runPlatformCli([...command, "--vercel-token-file", tokenFile], io), 1);
  assert.match(stderr.pop() ?? "", /cannot open adoption Vercel token file/);
  await writeFile(tokenFile, JSON.stringify({ other: vercelToken }), { mode: 0o600 });
  assert.equal(await runPlatformCli(command, io), 0);
  if (process.platform !== "win32") {
    await chmod(tokenFile, 0o644);
    assert.equal(await runPlatformCli(command, io), 1);
    assert.match(stderr.pop() ?? "", /mode 0600/);
    await chmod(tokenFile, 0o600);
  }
  await writeFile(tokenFile, `{"token":"${vercelToken}"`);
  assert.equal(await runPlatformCli(command, io), 1);
  assert.match(stderr.pop() ?? "", /invalid JSON/);
  const store = PlatformStore.open(db);
  t.after(() => store.close());
  assert.deepEqual(store.readAdoptionSummary().pageViews.map(({ latest }) => latest), [
    vercelPageView(), vercelPageView(undefined, { requestPath: "/blog/article" }),
    vercelPageView(undefined, { projectSlug: "prefix", requestPath: "/articles/" }),
    vercelPageView(undefined, { projectSlug: "root", requestPath: "/" }),
  ]);
  assert.equal(await runPlatformCli(["adoption", "summary", "--db", db], io), 0);
  assert.match(stdout.pop() ?? "", /Blog page views\nPath\tViews 7d\tVisitors 7d\tViews \(day\)\nExample blog · \/blog\/\t—\t—\t—/);
  assert.doesNotMatch([...stdout, ...stderr].join(""), /fixture-analytics-token/);
});

test("Vercel HTTP failures exit non-zero and preserve healthy projects", async (t) => {
  const root = await directory(t);
  const config = join(root, "vercel.json");
  const tokenFile = join(root, "token.json");
  const db = join(root, "platform.sqlite");
  await writeFile(config, JSON.stringify({ projects: [
    vercelProject, { ...vercelProject, slug: "denied", projectId: "prj_denied456" },
  ] }));
  await writeFile(tokenFile, JSON.stringify({ token: vercelToken }), { mode: 0o600 });
  const stdout: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${vercelToken}`);
    const denied = new URL(String(input)).searchParams.get("projectId") === "prj_denied456";
    return denied ? new Response(vercelToken, { status: 403 }) : Response.json({ data: [] });
  };
  assert.equal(await runPlatformCli(["adoption", "collect", "--pages-only", "--db", db, "--now", capturedAt,
    "--vercel-config", config, "--vercel-token-file", tokenFile], { stdout: { write: (line) => stdout.push(line) }, fetcher }), 1);
  assert.match(stdout.join(""), /Vercel denied: Vercel Web Analytics 1d returned HTTP 403/);
  assert.doesNotMatch(stdout.join(""), /fixture-analytics-token/);
  const store = PlatformStore.open(db);
  t.after(() => store.close());
  assert.deepEqual(store.readAdoptionSummary().pageViews.map(({ latest }) => latest.projectSlug), ["blog", "blog"]);
});
