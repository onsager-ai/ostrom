import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { createGunzip } from "node:zlib";

import { adoptionSnapshot, publicationEvent } from "./adoption.fixture.ts";
import { dispatchPlatformRequest, startPlatformApiServer } from "./api.ts";
import { renderServiceWorker, startPlatformDashboard } from "./dashboard.ts";
import { composeDashboardV2, loadDashboardV2 } from "./dashboard-v2-source.ts";
import { dashboardSpendWindows } from "./types.ts";
import type { SourceFreshness } from "./freshness.ts";
import { fixtureAccess, fixturePairCode, fixtureThread, mockT3 } from "./m4-adapter.fixture.ts";
import { exampleDuties } from "./managed-duties.fixture.ts";
import type { DutyGrant } from "./managed-duties.ts";
import { datedAuditFixture } from "./quality-audits.fixture.ts";
import type { DatedQualityAudit } from "./quality-audits.ts";
import { markRecent, recentPath, recentSeenPath } from "./recent.ts";
import { controlModelSpendFixture } from "./control-model-health.fixture.ts";
import { readControlModelHealth, recordControlModelEvaluation } from "./control-model-health.ts";
import { parseSemonSpendV2, readSemonAnalytics } from "./semon-api.ts";
import { semonCompletenessFixture, semonSpendCacheCohortFixture, semonSpendV2Fixture, semonTasksFixture, semonTasksV2Fixture } from "./semon-api.fixture.ts";
import { projectFactorySpend } from "./semon-spend-view.ts";
import { seedSpendObservation, spendObservationFixture } from "./spend-observation.fixture.ts";
import { semonDigestCost } from "./spend-digest-cost.fixture.ts";
import { PlatformStore } from "./store.ts";
import type { AnalyticsSummary, AnalyticsSummaryResponse, FactoryResponse, SpendBucketRollup } from "./types.ts";

const pwaManifest = {
  name: "Ostrom",
  short_name: "Ostrom",
  display: "standalone",
  start_url: "/",
  scope: "/",
  theme_color: "#000000",
  background_color: "#000000",
  icons: [
    { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icons/icon-512-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};
const pwaIcons = [
  ...pwaManifest.icons.map(({ src, sizes }) => [src, Number(sizes.split("x")[0])] as const),
  ["/icons/apple-touch-icon.png", 180],
  ["/apple-touch-icon.png", 180],
] as const;
const pwaPaths = ["/manifest.webmanifest", "/sw.js", ...pwaIcons.map(([path]) => path)];
const pwaCsp = "; manifest-src 'self'; img-src 'self' data:; worker-src 'self'";

function read(base: URL, path: string, headers: OutgoingHttpHeaders = {}, method = "GET", payload?: string) {
  return new Promise<{ status: number | undefined; headers: OutgoingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request(base, { path, headers, method }, (response) => {
      let body = "";
      response.on("error", reject);
      const stream = response.headers["content-encoding"] === "gzip" ? response.pipe(createGunzip()) : response;
      stream.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; });
      stream.on("error", reject);
      stream.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    req.on("connect", (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode, headers: response.headers, body: "" });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("serves the loopback pages and proxies authenticated reads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ostrom-platform-dashboard-"));
  const socketPath = join(directory, "platform.sock");
  const store = PlatformStore.open(":memory:");
  const api = await startPlatformApiServer({ store, socketPath });
  try {
    const lane = store.createLane({ slug: "platform", name: "Platform" });
    store.upsertT3HostState({ hostId: "east", label: "<script>invalid()</script>", mcpUrl: "https://t3.example/mcp",
      originNamespace: null, connectionState: "connected" });
    const dashboard = await startPlatformDashboard({ socketPath, port: 0 });
    try {
      const url = new URL(dashboard.url);
      assert.equal(url.hostname, "127.0.0.1");
      const token = new URLSearchParams(url.hash.slice(1)).get("token");
      assert.match(token ?? "", /^[0-9a-f]{64}$/);
      const headers = { authorization: "Bearer " + token };
      assert.equal((await read(url, "/v1/control-model/advisories")).status, 401);
      assert.equal((await read(url, "/v1/control-model/advisories", headers)).status, 200);
      assert.equal((await read(url, "/v1/control-model/evaluate", headers, "POST")).status, 405);
      const page = await read(url, "/legacy");
      assert.equal(page.status, 200);
      assert.equal(page.body, await readFile(new URL("./dashboard.html", import.meta.url), "utf8"));
      for (const path of ["/legacy", "/legacy/", "/dashboard.html"]) {
        assert.equal((await read(url, path)).body, page.body);
        assert.equal((await read(url, path, { origin: "https://foreign.example" })).status, 403);
        assert.equal((await read(url, path, {}, "POST")).status, 405);
      }
      assert.equal(page.headers["cache-control"], "no-store");
      assert.equal(page.headers["referrer-policy"], "no-referrer");
      assert.equal(page.headers["content-security-policy"],
        "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
      assert.doesNotMatch(page.body, /<(?:link|img)\b|<script\b[^>]*\bsrc\s*=/i);
      assert.doesNotMatch(page.body, /\binnerHTML\b/);
      assert.doesNotMatch(page.body, /https?:\/\/[\w.-]+\.[a-z]{2,}|\/home\//i);
      const fontSizes = [...page.body.matchAll(/\bfont-size:\s*([^;}]*)/g)];
      assert(fontSizes.length > 0);
      for (const [, size] of fontSizes) {
        assert.match(size ?? "", /^\d+px\s*$/);
        assert(Number.parseInt(size!, 10) >= 15, `text size ${size} is too small`);
      }
      assert.match(page.body, /aria-label="Theme"/);
      for (const theme of ["auto", "light", "dark"]) assert(page.body.includes(`data-theme="${theme}"`));
      assert(!page.body.includes("<script>invalid()</script>"));

      const previewHtml = await loadDashboardV2();
      assert.match(previewHtml, /function decisionsView\(target, \{ itemId, itemKind, entry \} = \{\}\)/);
      assert.match(previewHtml, /function controlView\(target, \{ tab, entry \}\)/);
      for (const path of ["/", "/preview", "/preview/", "/preview?style=a", "/preview?style=b"]) {
        const preview = await read(url, path);
        assert.equal(preview.status, 200);
        assert.equal(preview.body, previewHtml);
        assert.equal(preview.headers["content-security-policy"], page.headers["content-security-policy"] + pwaCsp);
        for (const header of ["content-type", "cache-control", "referrer-policy", "x-content-type-options"]) {
          assert.equal(preview.headers[header], page.headers[header]);
        }
        assert.equal((await read(url, path, { origin: "https://foreign.example" })).status, 403);
        assert.equal((await read(url, path, {}, "POST")).status, 405);
      }

      assert.equal((await read(url, "/?style=b")).status, 404);
      for (const [path, expected] of [["/", previewHtml], ["/v1/health", '{"ok":true}\n']] as const) {
        const compressed = await read(url, path, { ...headers, "accept-encoding": "br, gzip" });
        assert.equal(compressed.status, 200);
        assert.equal(compressed.headers["content-encoding"], "gzip");
        assert.equal(compressed.headers.vary, "Accept-Encoding");
        assert.equal(compressed.body, expected);
        const plain = await read(url, path, { ...headers, "accept-encoding": "gzip;q=0" });
        assert.equal(plain.headers["content-encoding"], undefined);
        assert.equal(plain.headers.vary, "Accept-Encoding");
        assert.equal(plain.body, expected);
      }
      assert.equal((await read(url, "/previews?style=b")).status, 404);
      assert.equal((await read(url, "/v1/hosts")).status, 401);
      assert.equal((await read(url, "/v1/unknown")).status, 401);
      assert.equal((await read(url, "/v1/hosts", { authorization: "Bearer " + "0".repeat(64) })).status, 401);
      assert.equal((await read(url, "/v1/hosts", { ...headers, host: "localhost:" + url.port })).status, 403);
      assert.equal((await read(url, "/v1/hosts", { ...headers, origin: "https://foreign.example" })).status, 403);
      assert.equal((await read(url, "/v1/decisions", headers, "POST")).status, 405);
      assert.equal((await read(url, "/v1/spend/rollups", headers, "POST")).status, 405);
      assert.equal((await read(url, "/v1/spend/digest-cost", headers, "POST")).status, 405);
      for (const [path, status] of [["/v1/m4/hosts", 200], ["/v1/m4/audit", 403]] as const) {
        assert.equal((await read(url, path)).status, 401);
        assert.equal((await read(url, path, headers)).status, status);
        assert.equal((await read(url, path, headers, "POST")).status, 405);
      }
      const pilotPath = "/v1/pilot-attempts";
      assert.equal((await read(url, pilotPath, headers, "POST")).status, 405);
      assert.equal((await read(url, pilotPath)).status, 401);
      const pilot = await read(url, pilotPath + "?days=1", headers);
      assert.equal(pilot.status, 200);
      assert.equal(JSON.parse(pilot.body).windowDays, 1);
      assert.equal((await read(url, "/v1/adoption/snapshots", headers, "POST")).status, 405);
      assert.equal((await read(url, "/v1/adoption/published-posts", headers, "POST")).status, 405);
      assert.equal((await read(url, "/v1/adoption/page-views", headers, "POST")).status, 405);
      assert.equal((await read(url, "/v1/adoption/publications", headers, "POST")).status, 405);
      assert.equal((await read(url, "/internal/adoption/collect-kirzner", headers, "POST")).status, 405);
      const snapshot = adoptionSnapshot();
      store.recordAdoptionSnapshot(snapshot, []);
      store.recordPublicationEvents([publicationEvent()]);
      const adoption = await read(url, "/v1/adoption", headers);
      assert.equal(adoption.status, 200);
      assert.deepEqual(JSON.parse(adoption.body).products[0].latest, { ...snapshot, historyDays: 0 });
      assert.deepEqual(JSON.parse(adoption.body).publications, [publicationEvent()]);
      assert.equal((await read(url, "/v1/lanes/platform/goal/self", headers, "POST")).status, 405);
      const detail = await read(url, "/v1/lanes/platform/detail", headers);
      assert.equal(detail.status, 200);
      assert.deepEqual(JSON.parse(detail.body).lane, lane);
      assert.equal((await read(url, "/v1/lanes/platform/detail")).status, 401);
      assert.equal((await read(url, "/v1/lanes/platform/detail", headers, "PUT")).status, 405);
      assert.equal((await read(url, "/v1/goals/audit?lane=platform", headers)).status, 404);
      assert.equal((await read(url, "/v1/operator/telegram/deliveries", headers)).status, 404);
      assert.equal((await read(url, "/", {}, "HEAD")).status, 405);
      assert.equal((await read(url, "/v1/budgets", headers, "PUT")).status, 405);
      assert.equal((await read(url, "/v1/lanes/platform", headers, "PUT")).status, 405);
      for (const path of ["/v1/budgets", "/v1/github/prs", "/v1/spend/summary", "/v1/goals", "/v1/factory?range=24h",
        "/v1/decisions?status=all", "/v1/adoption/detail?kind=product&key=example"]) {
        assert.equal((await read(url, path, headers)).status, 200);
      }
      for (const path of ["/v1/dashboard", "/v1/factory", "/v1/analytics/summary"]) {
        const zoned = await read(url, `${path}?tz=America%2FNew_York`, headers);
        assert.equal(zoned.status, 200);
        assert.equal(JSON.parse(zoned.body).timeZone, "America/New_York");
        assert.equal((await read(url, `${path}?tz=Bad%2FZone`, headers)).status, 400);
      }
      const hosts = await read(url, "/v1/hosts", { ...headers, origin: url.origin });
      assert.equal(hosts.status, 200);
      assert.equal(hosts.headers["cache-control"], "no-store");
      assert.deepEqual(JSON.parse(hosts.body), store.listT3HostStates());
      const digest = await read(url, "/v1/digest?window=13:00Z", headers);
      assert.equal(digest.status, 200);
      assert.equal(JSON.parse(digest.body).window, "13:00Z");
      assert.match(JSON.parse(digest.body).markdown, /Spend: unavailable/);
      assert.equal((await read(url, "/v1/digest?window=bad", headers)).status, 400);
      const decision = store.createDecision(decisionInput);
      const path = `/v1/decisions/${decision.id}/resolve`;
      const body = JSON.stringify({ action: "defer" });
      const json = { origin: url.origin, "content-type": "application/json" };
      assert.equal((await read(url, path, json, "POST", body)).status, 404);
      assert.equal((await read(url, path, { ...json, ...headers }, "POST", body)).status, 404);
      const refreshed = JSON.parse((await read(url, "/v1/decisions?status=all&authority=owner", headers)).body);
      assert.equal(refreshed.find(({ id }: { id: string }) => id === decision.id)?.status, "pending");
      assert.equal(store.listDecisionEvents(decision.id).length, 1);
    } finally {
      await dashboard.close();
    }
  } finally {
    await api.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("serves owner review files with containment and private response headers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ostrom-review-route-"));
  const reviews = join(root, "reviews");
  const lane = join(reviews, "lanes-home");
  const socketPath = join(root, "platform.sock");
  await mkdir(lane, { recursive: true });
  await writeFile(join(lane, "index.html"), "<h1>Review</h1>");
  await writeFile(join(lane, "shot.png"), Buffer.from([1, 2, 3]));
  await writeFile(join(lane, "bad.json"), "{}");
  await symlink(join(root, "outside.html"), join(lane, "escape.html"));
  const dashboard = await startPlatformDashboard({ socketPath, reviewDir: reviews });
  t.after(async () => { await dashboard.close(); await rm(root, { recursive: true, force: true }); });
  const url = new URL(dashboard.url);
  const page = await read(url, "/review/lanes-home/");
  assert.equal(page.status, 200);
  assert.equal(page.body, "<h1>Review</h1>");
  assert.equal(page.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(page.headers["x-robots-tag"], "noindex, nofollow");
  assert.equal(page.headers["cache-control"], "no-store");
  assert.equal(page.headers["content-security-policy"], "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; font-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  assert.equal((await read(url, "/review/lanes-home")).headers.location, "/review/lanes-home/");
  assert.equal((await read(url, "/review/missing")).status, 404);
  assert.equal((await read(url, "/review/lanes-home/shot.png")).headers["content-type"], "image/png");
  for (const path of ["/review/../secret", "/review/lanes-home/../../etc/passwd", "/review/lanes-home/bad.json", "/review/lanes-home/no.txt", "/review/lanes-home/escape.html", "/review/unknown/"]) {
    assert.equal((await read(url, path)).status, 404, path);
  }
});

const publicUrl = "https://dashboard.example";
const teamDomain = "https://team.cloudflareaccess.com";
const aud = "dashboard-audience";
const dashboardToken = "a1".repeat(32);
const proxyHeaders = { host: "dashboard.example", authorization: `Bearer ${dashboardToken}` };
const decisionInput = { title: "Review release", authority: "owner", category: "release", urgency: "digest",
  recommendation: "Ship after review", requestedBy: "release-manager" } as const;

async function publicOptions(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "ostrom-public-dashboard-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, "dashboard.token");
  await writeFile(tokenFile, `${dashboardToken}\n`, { mode: 0o600 });
  return { publicUrl, tokenFile, socketPath: join(directory, "api.sock") };
}

test("managed duties separate browser review from target delivery with signed Access identities", async t => {
  const { socketPath } = await publicOptions(t);
  const access = fixtureAccess();
  const app = exampleDuties(() => []);
  t.after(app.close);
  app.context.targets = app.context.targets.slice(0, 1);
  const now = Date.now();
  let targetNow = now;
  const targetAccess = { ...access.options, aud: "duty-consumer", now: () => targetNow };
  const valid = { scope: "example", validFrom: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 7_200_000).toISOString(), revoked: false };
  const enrolled = { ...valid, actor: "client-north", role: "coordinator", target: "north", binding: "desk" } as const;
  const grants = new Map<string, DutyGrant>([
    ["editor-id", { ...valid, role: "editor", actor: "editor-id", email: "edit@example.invalid" }],
    ["approver-id", { ...valid, role: "approver", actor: "approver-id", email: "review@example.invalid" }],
    ["client-north", enrolled],
  ]);
  let beforeLookup: (() => void) | undefined;
  const duties = {
    scope: "example", service: app.service,
    currentGrant(actor: string) {
      beforeLookup?.();
      return grants.get(actor) ?? null;
    },
    reviewers: [
      { role: "editor", sub: "editor-id", email: "edit@example.invalid" },
      { role: "approver", sub: "approver-id", email: "review@example.invalid" },
    ],
    target: { access: targetAccess, commonName: "client-north", id: "north" },
  } as const;
  const settings = { socketPath, publicUrl, cfAccess: access.options, duties };
  await assert.rejects(startPlatformDashboard({ ...settings, readOnly: true }), /Managed duties/);
  await assert.rejects(startPlatformDashboard({ ...settings,
    duties: { ...duties, target: { ...duties.target, access: access.options } } }), /separate target audience/);
  const dashboard = await startPlatformDashboard(settings);
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const host = new URL(publicUrl).host;
  const credentials = (email: string, claims: Record<string, unknown>) =>
    ({ host, "cf-access-jwt-assertion": access.assertion(email, claims) });
  const editor = credentials("edit@example.invalid", { sub: "editor-id" });
  const approver = credentials("review@example.invalid", { sub: "approver-id" });
  const machine = credentials("", { aud: targetAccess.aud, common_name: "client-north" });
  const post = (action: string, headers: OutgoingHttpHeaders, input: unknown) =>
    read(url, "/v1/duties/" + action, { ...headers, "content-type": "application/json" }, "POST", JSON.stringify(input));
  const origin = publicUrl;
  const draft = { enabled: false, effectiveAt: app.clock.now, base: 0 };
  for (const headers of [{ host }, machine, credentials("edit@example.invalid", { sub: "another" }),
    credentials("other@example.invalid", { sub: "editor-id" })]) {
    assert.equal((await read(url, "/duties", headers)).status, 403);
  }
  assert.equal((await read(url, "/duties", editor)).status, 200);
  assert.equal((await post("draft", editor, draft)).status, 403);
  assert.equal((await post("draft", { ...editor, origin: "https://other.invalid" }, draft)).status, 403);
  let checks = 0;
  const editorGrant = grants.get("editor-id")!;
  beforeLookup = () => {
    if (++checks === 2) grants.set("editor-id", { ...editorGrant, revoked: true });
  };
  assert.equal((await post("draft", { ...editor, origin }, draft)).status, 403);
  beforeLookup = undefined;
  assert.equal((await read(url, "/duties", editor)).status, 403);
  grants.set("editor-id", editorGrant);
  assert.deepEqual(JSON.parse((await read(url, "/v1/duties/status", editor)).body).history, []);
  assert.equal((await post("draft", { ...editor, origin }, draft)).status, 200);
  assert.equal((await post("approve", { ...editor, origin }, { revision: 1 })).status, 403);
  for (const action of ["approve", "publish"]) {
    assert.equal((await post(action, { ...approver, origin }, { revision: 1 })).status, 200);
  }
  for (const headers of [approver, credentials("", { common_name: "client-north" }),
    credentials("", { aud: targetAccess.aud, common_name: "client-south" })]) {
    assert.equal((await read(url, "/v1/duties/pull", headers)).status, 403);
  }
  const pull = await read(url, "/v1/duties/pull", machine);
  assert.equal(pull.status, 200);
  assert.equal((await read(url, "/v1/duties/context", editor)).status, 403);
  const context = await read(url, "/v1/duties/context", machine);
  assert.equal(context.status, 200);
  assert.deepEqual(JSON.parse(context.body), app.input(JSON.parse(pull.body)));
  const receipt = { revision: 1, scope: "example", appliedAt: app.clock.now, result: "applied" };
  assert.equal((await post("receipt", { ...machine, origin }, receipt)).status, 403);
  for (const change of [{ revoked: true }, { scope: "other" }, { target: "south" }, { binding: "previous" },
    { actor: "another" }, { validFrom: new Date(now + 1).toISOString() }, { expiresAt: new Date(now).toISOString() },
    { expiresAt: "invalid" }]) {
    grants.set(enrolled.actor, { ...enrolled, ...change });
    assert.equal((await read(url, "/v1/duties/context", machine)).status, 403);
    assert.equal((await post("receipt", machine, receipt)).status, 403);
  }
  grants.delete(enrolled.actor);
  assert.equal((await read(url, "/v1/duties/pull", machine)).status, 403);
  grants.set(enrolled.actor, enrolled);
  // The JWT expires after verification but before the parsed body is used.
  beforeLookup = () => { targetNow = now + 4_000_000; };
  assert.equal((await post("receipt", machine, receipt)).status, 403);
  beforeLookup = undefined;
  targetNow = now;
  assert.equal(JSON.parse((await read(url, "/v1/duties/status", editor)).body).targets[0].applied, null);
  app.clock.now = "2030-01-02T10:05:00Z";
  assert.equal((await post("receipt", machine, receipt)).status, 200);
  const status = JSON.parse((await read(url, "/v1/duties/status", editor)).body);
  assert.equal(status.history[0].approvedBy, "approver-id");
  assert.equal(status.targets[0].applied, 1);
  assert.equal(status.targets[0].appliedAt, receipt.appliedAt);
});

test("rejects invalid public dashboard configuration and token files", async (t) => {
  const options = await publicOptions(t);
  const { socketPath, tokenFile } = options;
  await assert.rejects(startPlatformDashboard({ socketPath, publicUrl }), /requires a token file or Cloudflare Access/);
  await assert.rejects(startPlatformDashboard({ socketPath, tokenFile }), /requires a public URL/);
  await assert.rejects(startPlatformDashboard({ socketPath, cfAccess: { teamDomain, aud } }), /requires a public URL/);
  for (const invalid of ["http://dashboard.example", `${publicUrl}/path`, `${publicUrl}/path/..`,
    `${publicUrl}?`, `${publicUrl}#`, "https://@dashboard.example"]) {
    await assert.rejects(startPlatformDashboard({ ...options, publicUrl: invalid }), /public URL must be an HTTPS origin/);
  }
  for (const invalid of [publicUrl, `${teamDomain}/path`, `${teamDomain}:443`, "https://TEAM.cloudflareaccess.com"]) {
    await assert.rejects(startPlatformDashboard({ ...options, cfAccess: { teamDomain: invalid, aud } }), /team domain/);
  }
  for (const invalid of ["", " ", ` ${aud}`]) {
    await assert.rejects(startPlatformDashboard({ ...options, cfAccess: { teamDomain, aud: invalid } }), /audience/);
  }
  const link = `${tokenFile}.link`;
  await symlink(tokenFile, link);
  await assert.rejects(startPlatformDashboard({ ...options, tokenFile: link }), /regular file.*0600/);
  await chmod(tokenFile, 0o644);
  await assert.rejects(startPlatformDashboard(options), /regular file.*0600/);
  await chmod(tokenFile, 0o600);
  for (const invalid of ["a".repeat(63), "A".repeat(64), "g".repeat(64)]) {
    await writeFile(tokenFile, invalid);
    await assert.rejects(startPlatformDashboard(options), { message: "Dashboard token file must contain 64 lowercase hexadecimal characters" });
  }
});

test("public dashboard accepts Cloudflare Access alone without a bearer token", async (t) => {
  const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...keyPair.publicKey.export({ format: "jwk" }), kid: "dashboard" };
  const nowSec = Date.now() / 1000;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const email = "owner@example.test";
  const signAssertion = (claims: { email: string; sub?: string }) => {
    const input = `${encode({ alg: "RS256", kid: "dashboard" })}.${encode({ iss: teamDomain, aud, ...claims, exp: nowSec + 3600 })}`;
    return `${input}.${sign("RSA-SHA256", Buffer.from(input), keyPair.privateKey).toString("base64url")}`;
  };
  const subject = "access-account-1";
  const scopeHeader = "x-ostrom-cache-scope";
  const scope = createHash("sha256").update(`ostrom-cache-scope-v1:${subject}`).digest("hex").slice(0, 24);
  const options = await publicOptions(t);
  const reviewDir = join(dirname(options.socketPath), "reviews");
  await mkdir(join(reviewDir, "lanes-home"), { recursive: true });
  await writeFile(join(reviewDir, "lanes-home", "index.html"), "private review");
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const api = await startPlatformApiServer({ store, socketPath: options.socketPath });
  t.after(() => api.close());
  const dashboard = await startPlatformDashboard({
    socketPath: options.socketPath,
    publicUrl: options.publicUrl,
    reviewDir,
    cfAccess: { teamDomain, aud, async fetchJwks() { return { keys: [jwk] }; } },
  });
  t.after(() => dashboard.close());
  assert.match(dashboard.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const url = new URL(dashboard.url);
  const headers = { host: "dashboard.example", "cf-access-jwt-assertion": signAssertion({ email, sub: subject }) };
  assert.equal((await read(url, "/review/lanes-home/", { host: headers.host })).status, 403);
  assert.equal((await read(url, "/review/lanes-home/", { ...headers, "cf-access-jwt-assertion": "invalid" })).status, 403);
  assert.equal((await read(url, "/review/lanes-home/", headers)).status, 200);
  for (const path of ["/", "/preview", "/preview/", "/preview?style=a", "/preview?style=b", "/legacy", "/legacy/", "/dashboard.html", ...pwaPaths,
    "/v1/hosts", "/v1/m4/hosts", "/v1/m4/audit"]) {
    assert.equal((await read(url, path, { host: headers.host })).status, 403);
    const invalid = await read(url, path, { ...headers, "cf-access-jwt-assertion": "invalid", [scopeHeader]: scope });
    assert.equal(invalid.status, 403);
    assert.equal(invalid.headers[scopeHeader], undefined);
  }
  const page = await read(url, "/", headers);
  assert.equal(page.status, 200);
  assert.match(page.body, /<html lang="en" data-auth="proxy">/);
  assert.equal(page.headers[scopeHeader], scope);
  for (const path of pwaPaths) {
    assert.equal((await read(url, path, { ...headers, origin: publicUrl })).status, 200, path);
  }
  for (const path of ["/", "/preview", "/preview/", "/preview?style=a", "/preview?style=b"]) {
    const preview = await read(url, path, headers);
    assert.equal(preview.status, 200);
    assert.match(preview.body, /<html lang="en" data-auth="proxy">/);
    assert.match(preview.body, /<title>Ostrom<\/title>/);
    assert.equal(preview.body, page.body);
    assert(String(preview.headers["content-security-policy"]).endsWith(pwaCsp));
    assert.equal((await read(url, path, { ...headers, host: url.host })).status, 403);
    assert.equal((await read(url, path, headers, "POST")).status, 405);
  }
  for (const path of ["/legacy", "/legacy/", "/dashboard.html"]) {
    const legacy = await read(url, path, headers);
    assert.equal(legacy.status, 200);
    assert.match(legacy.body, /<html lang="en" data-auth="proxy">/);
    assert.match(legacy.body, /id="live"/);
    assert.doesNotMatch(String(legacy.headers["content-security-policy"]), /img-src/);
    assert.equal((await read(url, path, { ...headers, origin: "https://foreign.example" })).status, 403);
  }
  const hosts = await read(url, "/v1/hosts", headers);
  assert.equal(hosts.status, 200);
  assert.deepEqual(JSON.parse(hosts.body), []);
  assert.equal(hosts.headers[scopeHeader], scope);
  const scopedHosts = (claims: Parameters<typeof signAssertion>[0]) => read(url, "/v1/hosts", {
    ...headers, "cf-access-jwt-assertion": signAssertion(claims),
  });
  assert.equal((await scopedHosts({ email: "renamed@example.test", sub: subject })).headers[scopeHeader], scope);
  const otherScope = (await scopedHosts({ email, sub: "access-account-2" })).headers[scopeHeader];
  assert.match(String(otherScope), /^[0-9a-f]{24}$/);
  assert.notEqual(otherScope, scope);
  const noSubject = await scopedHosts({ email });
  assert.equal(noSubject.status, 200);
  assert.equal(noSubject.headers[scopeHeader], undefined);
  assert.equal((await read(url, "/", { ...headers, host: url.host })).status, 403);
  assert.equal((await read(url, "/", { ...headers, origin: `${publicUrl}/` })).status, 403);
  assert.equal((await read(url, "/v1/hosts", headers, "POST")).status, 405);
  const decision = store.createDecision(decisionInput);
  const path = `/v1/decisions/${decision.id}/resolve`;
  const body = JSON.stringify({ action: "approve", actor: "forged", source: "forged" });
  const writeHeaders = { ...headers, origin: publicUrl, "content-type": "application/json", "sec-fetch-site": "same-origin" };
  assert.equal((await read(url, path, { ...writeHeaders, "cf-access-authenticated-user-email": email }, "POST", body)).status, 404);
  assert.equal(store.getDecision(decision.id)?.status, "pending");
  assert.equal(store.listDecisionEvents(decision.id).length, 1);
});

test("dashboard Recent receipts require verified same-origin viewers and stay private to each Access subject", async (t) => {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...keys.publicKey.export({ format: "jwk" }), kid: "fixture" };
  const fetchJwks = async () => ({ keys: [jwk] });
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = (sub: string, email = "reader@example.test", extra = {}) => {
    const claims = { iss: teamDomain, aud, sub, email, exp: Date.now() / 1000 + 3600, ...extra };
    const input = `${encode({ alg: "RS256", kid: "fixture" })}.${encode(claims)}`;
    return `${input}.${sign("RSA-SHA256", Buffer.from(input), keys.privateKey).toString("base64url")}`;
  };
  const { socketPath, publicUrl: origin } = await publicOptions(t);
  const database = join(dirname(socketPath), "platform.sqlite");
  const now = () => Date.parse("2026-12-04T14:20:00Z");
  let store = PlatformStore.open(database, { now: () => new Date(now() - 60_000) });
  store.recordPolicyEvent({ ruleCode: "two_failure_stop", summary: "Private technical evidence" });
  store.recordDedupedPolicyEvent({ ruleCode: "host_limits", summary: "Previous capacity warning" },
    "older-incident", "2026-12-04T13:00:00Z");
  const task = store.createDecision({ authority: "owner", category: "release", urgency: "blocking_today",
    title: "Review ref:123", recommendation: "Review the report", requestedBy: "fixture" });
  const startApi = () => startPlatformApiServer({ store, socketPath, now, fetchAccessJwks: fetchJwks,
    env: { OSTROM_CF_ACCESS_TEAM_DOMAIN: teamDomain, OSTROM_CF_ACCESS_AUD: aud, OSTROM_M4_OWNER_SUB: "fixture-owner" } });
  let api: Awaited<ReturnType<typeof startApi>> | undefined;
  t.after(async () => {
    try { await api?.close(); }
    finally { store.close(); }
  });
  api = await startApi();
  const dashboard = await startPlatformDashboard({ socketPath, publicUrl: origin, cfAccess: { teamDomain, aud, fetchJwks } });
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const credentials = (assertion: string) => ({ host: new URL(origin).host, "cf-access-jwt-assertion": assertion });
  const first = credentials(token("viewer-one"));
  const second = credentials(token("viewer-two"));
  const send = (headers: OutgoingHttpHeaders, body: unknown, extra: OutgoingHttpHeaders = {}) =>
    read(url, recentSeenPath, { ...headers, origin, "content-type": "application/json",
      "sec-fetch-site": "same-origin", "x-ostrom-decision": "1", ...extra }, "POST", JSON.stringify(body));
  const feed = async (headers: OutgoingHttpHeaders, limit: number) => {
    const response = await read(url, `${recentPath}?range=24h&limit=${limit}`, headers);
    assert.equal(response.status, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    return JSON.parse(response.body) as { canMarkSeen: boolean; hasMore: boolean; items: { key: string; seen: boolean }[] };
  };
  const snapshot = await feed(first, 2);
  assert.equal(snapshot.canMarkSeen, true);
  assert.equal(snapshot.hasMore, true);
  assert.equal(snapshot.items.length, 2);
  const payload = { keys: snapshot.items.map(({ key }) => key) };
  assert.equal((await send(first, payload, { origin: "https://foreign.example" })).status, 403);
  assert.equal((await send(first, payload, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await send({ host: new URL(origin).host }, payload)).status, 403);
  const service = credentials(token("service", "service@example.test", { common_name: "fixture-service" }));
  assert.equal((await feed(service, 2)).canMarkSeen, false);
  assert.equal((await send(service, payload)).status, 403);
  assert.equal((await send(first, { ...payload, viewer: "viewer-two" })).status, 400);
  const marked = await send(first, payload);
  assert.equal(marked.status, 200);
  assert.deepEqual(new Set<string>(JSON.parse(marked.body).seen), new Set(payload.keys));
  assert.equal((await send(first, payload)).status, 200);
  await api.close();
  api = undefined;
  store.close();
  store = PlatformStore.open(database);
  api = await startApi();
  const reloaded = await feed(credentials(token("viewer-one", "renamed@example.test")), 3);
  assert.deepEqual(reloaded.items.map(({ key, seen }) => seen === payload.keys.includes(key)), [true, true, true]);
  assert.deepEqual(reloaded.items.map(({ seen }) => seen), [true, true, false]);
  assert.deepEqual((await feed(second, 3)).items.map(({ seen }) => seen), [false, false, false]);
  const decisions = await read(url, "/v1/decisions?status=all&authority=owner&view=home", first);
  assert.equal(JSON.parse(decisions.body)[0]?.title, "Review this decision");
  const detail = await read(url, `/v1/decisions/${task.id}`, first);
  assert.equal(JSON.parse(detail.body).title, "Review ref:123");
});

test("public dashboard enforces proxy headers and keeps the bearer token out of the browser", async (t) => {
  const options = await publicOptions(t);
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const api = await startPlatformApiServer({ store, socketPath: options.socketPath });
  t.after(() => api.close());
  const dashboard = await startPlatformDashboard(options);
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  assert.match(dashboard.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal((await read(url, "/", { ...proxyHeaders, host: url.host })).status, 403);
  assert.equal((await read(url, "/", { ...proxyHeaders, host: "dashboard.example:443" })).status, 403);
  assert.equal((await read(url, "/", { ...proxyHeaders, origin: `${publicUrl}/` })).status, 403);
  const post = await read(url, "/v1/hosts", { host: proxyHeaders.host }, "POST");
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, "GET");
  const tunnel = await read(url, "dashboard.example:443", proxyHeaders, "CONNECT");
  assert.equal(tunnel.status, 405);
  assert.equal(tunnel.headers.allow, "GET");
  assert.equal((await read(url, "dashboard.example:443", { host: url.host }, "CONNECT")).status, 405);
  for (const path of ["/", "/legacy", "/legacy/", "/dashboard.html", "/preview", "/preview/", "/preview?style=a", "/preview?style=b", "/v1/hosts", "/unknown", ...pwaPaths]) {
    assert.equal((await read(url, path, { host: proxyHeaders.host })).status, 401);
    assert.equal((await read(url, path, { ...proxyHeaders, authorization: `Bearer ${"0".repeat(64)}` })).status, 401);
  }
  const hosts = await read(url, "/v1/hosts", { ...proxyHeaders, origin: publicUrl });
  assert.equal(hosts.status, 200);
  assert.deepEqual(JSON.parse(hosts.body), []);
  const page = await read(url, "/", proxyHeaders);
  assert.equal(page.status, 200);
  assert.match(page.body, /<html lang="en" data-auth="proxy">/);
  assert(!page.body.includes(dashboardToken));
  for (const path of pwaPaths) {
    assert.equal((await read(url, path, proxyHeaders)).status, 200, path);
  }
  const legacy = await read(url, "/legacy", proxyHeaders);
  assert.equal(legacy.status, 200);
  for (const path of ["/legacy/", "/dashboard.html"]) assert.equal((await read(url, path, proxyHeaders)).body, legacy.body);
  for (const path of ["/", "/preview", "/preview/", "/preview?style=a", "/preview?style=b"]) {
    const preview = await read(url, path, proxyHeaders);
    assert.equal(preview.status, 200);
    assert.match(preview.body, /<html lang="en" data-auth="proxy">/);
    assert.match(preview.body, /<title>Ostrom<\/title>/);
    assert.equal(preview.body, page.body);
    assert(!preview.body.includes(dashboardToken));
  }

  const script = /<script type="module">([\s\S]*?)<\/script>/.exec(legacy.body)?.[1];
  assert(script);
  const windowSelect: { value: string; onchange?: () => void } = { value: "13:00Z" };
  const calls: string[] = [];
  const prsPath = "/v1/prs?openOrSince=2026-12-01T00%3A00%3A00.000Z&limit=200";
  const authorizationError = runInNewContext(`Date.now = () => Date.parse("2026-12-08T00:00:00.000Z");
    ${script}\nread("/v1/hosts");`, {
    location: { hash: "#system", pathname: "/legacy", search: "" },
    history: { replaceState() { assert.fail("proxy navigation hash must survive startup"); } },
    localStorage: { getItem: () => null },
    document: {
      documentElement: { dataset: { auth: "proxy" } },
      getElementById: (id: string) => id === "window" ? windowSelect : {},
      querySelectorAll: () => [],
    },
    window: { addEventListener() {} },
    AbortSignal, clearTimeout() {}, setTimeout() {}, setInterval() {},
    async fetch(path: string, options: RequestInit) {
      assert.equal(new Headers(options.headers).has("authorization"), false);
      calls.push(path);
      return { ok: false, status: path === "/v1/hosts" ? 401 : 403 };
    },
  });
  await assert.rejects(authorizationError, { message: "Dashboard authorization failed." });
  assert.deepEqual(calls, ["/v1/digest?window=13%3A00Z", "/v1/health/summary", "/v1/friction?status=open", prsPath, "/v1/hosts"]);
  assert(windowSelect.onchange);
  windowSelect.value = "weekly";
  windowSelect.onchange();
  assert.deepEqual(calls.slice(5), ["/v1/digest?window=weekly", "/v1/health/summary", "/v1/friction?status=open", prsPath]);
});

test("dashboard decision writes enforce same-origin JSON, the body limit, and owner authentication", async (t) => {
  const options = await publicOptions(t);
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const api = await startPlatformApiServer({ store, socketPath: options.socketPath });
  t.after(() => api.close());
  const dashboard = await startPlatformDashboard(options);
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const decision = store.createDecision(decisionInput);
  const path = `/v1/m4/decisions/${decision.id}/resolve`;
  const body = JSON.stringify({ action: "approve" });
  const headers = { ...proxyHeaders, origin: publicUrl, "sec-fetch-site": "same-origin",
    "content-type": "application/json; charset=utf-8", "x-ostrom-decision": "1" };
  const post = (overrides: OutgoingHttpHeaders = {}, payload = body, target = path) => {
    const supplied = Object.fromEntries(Object.entries({ ...headers, ...overrides }).filter(([, value]) => value !== undefined));
    return read(url, target, supplied, "POST", payload);
  };
  assert.equal((await post({ authorization: undefined })).status, 401);
  assert.equal((await post({ authorization: `Bearer ${"0".repeat(64)}` })).status, 401);
  for (const [target, payload] of [
    ["/v1/m4/confirmations", JSON.stringify({ action: "decision_approve", decisionId: decision.id })],
    [path, body],
    [`/v1/m4/decisions/${decision.id}/retract`, JSON.stringify({ action: "retract" })],
  ] as const) {
    for (const overrides of [
      { origin: "https://other.example.test" }, { origin: "null" }, { origin: undefined }, { host: url.host },
      { "sec-fetch-site": "same-site" }, { "sec-fetch-site": undefined }, { "sec-fetch-site": "cross-site" },
      { "content-type": undefined }, { "content-type": "text/plain" },
      { "x-ostrom-decision": undefined }, { "x-ostrom-decision": "2" },
    ]) assert.equal((await post(overrides, payload, target)).status, 403);
    const result = await post({}, payload, target);
    assert.equal(result.status, 401);
    assert.equal(JSON.parse(result.body).code, "owner_identity_required");
  }
  assert.equal((await post({}, "[]")).status, 400);
  assert.equal((await post({}, "{")).status, 400);
  const large = JSON.stringify({ action: "approve", note: "x".repeat(16_384) });
  assert.equal((await post({ "content-length": Buffer.byteLength(large) }, large)).status, 403);
  assert.equal((await post({ "transfer-encoding": "chunked" }, large)).status, 403);
  for (const [method, otherPath] of [
    ["PUT", path], ["DELETE", path], ["OPTIONS", path], ["POST", path + "/"],
    ["POST", `/v1/decisions/${decision.id}/answer`], ["POST", `/v1/decisions/${decision.id}/decide`],
    ["POST", `/v1/decisions/${decision.id}/supersede`], ["POST", "/v1/factory"], ["POST", "/v1/adoption/detail"],
  ] as const) {
    const response = await read(url, otherPath, headers, method, body);
    assert.equal(response.status, 405);
    assert.equal(response.headers.allow, "GET");
  }
  assert.equal(store.getDecision(decision.id)?.status, "pending");
  assert.equal(store.listDecisionEvents(decision.id).length, 1);
  assert.deepEqual(store.listOperatorAudit(), []);
});

test("public dashboard verifies Access JWTs and refreshes its key cache at a bounded rate", async (t) => {
  const first = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const second = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const firstJwk = { ...first.publicKey.export({ format: "jwk" }), kid: "first" };
  const secondJwk = { ...second.publicKey.export({ format: "jwk" }), kid: "second" };
  let now = Date.parse("2026-11-27T13:00:00Z");
  const nowSec = now / 1000;
  let jwks: unknown = { keys: [null, { kid: "bad", kty: "RSA" }, firstJwk] };
  let fetchCount = 0;
  let failFetch = false;
  const dashboard = await startPlatformDashboard({
    ...await publicOptions(t),
    cfAccess: {
      teamDomain, aud, now: () => now,
      async fetchJwks(url) {
        fetchCount++;
        assert.equal(url, `${teamDomain}/cdn-cgi/access/certs`);
        if (failFetch) throw new Error("Network unavailable");
        return jwks;
      },
    },
  });
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwt = (claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key = first.privateKey) => {
    const input = `${encode({ alg: "RS256", kid: "first", ...header })}.${encode({ iss: teamDomain, aud, exp: nowSec + 3600, ...claims })}`;
    return `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`;
  };
  const withJwt = (assertion: string | string[], path = "/") =>
    read(url, path, { ...proxyHeaders, "cf-access-jwt-assertion": assertion });

  for (const path of ["/", "/preview", "/preview/", "/legacy", "/legacy/", "/dashboard.html", "/v1/hosts", "/unknown"]) {
    assert.equal((await read(url, path, proxyHeaders)).status, 403);
  }
  const valid = jwt();
  const invalid = [
    valid + "=", "broken.jwt", "eA.eA.eA", jwt({}, { kid: "" }),
    ...["none", "HS256", "RS512"].map((alg) => jwt({}, { alg })),
    jwt({}, {}, second.privateKey), jwt({ iss: `${teamDomain}/` }), jwt({ aud: "other" }),
    jwt({ aud: [aud, 1] }), jwt({ exp: nowSec }), jwt({ exp: String(nowSec + 3600) }), jwt({ nbf: nowSec + 61 }),
  ];
  for (const assertion of invalid) assert.equal((await withJwt(assertion)).status, 403);
  assert.equal((await withJwt([valid, valid])).status, 403);
  assert.equal((await withJwt(valid)).status, 200);
  assert.equal((await withJwt(jwt({ aud: ["other", aud], nbf: nowSec + 60 }), "/dashboard.html")).status, 200);
  assert.equal((await withJwt(valid, "/unknown")).status, 404);
  assert.equal(fetchCount, 1);

  const rotated = jwt({}, { kid: "second" }, second.privateKey);
  jwks = { keys: [secondJwk] };
  assert.equal((await withJwt(rotated)).status, 403);
  assert.equal(fetchCount, 1);
  now += 60_000;
  const responses = await Promise.all([withJwt(rotated), withJwt(rotated)]);
  assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
  assert.equal((await withJwt(valid)).status, 403);
  assert.equal(fetchCount, 2);
  now += 599_999;
  assert.equal((await withJwt(rotated)).status, 200);
  assert.equal(fetchCount, 2);
  now += 1;
  failFetch = true;
  assert.equal((await withJwt(rotated)).status, 403);
  assert.equal((await withJwt(rotated)).status, 403);
  assert.equal(fetchCount, 3);
  now += 60_000;
  failFetch = false;
  jwks = { keys: null };
  assert.equal((await withJwt(rotated)).status, 403);
  assert.equal(fetchCount, 4);
});

async function dashboardScript(file = "./dashboard.html"): Promise<string> {
  const html = file === "./dashboard-v2.html" ? await loadDashboardV2() : await readFile(new URL(file, import.meta.url), "utf8");
  const script = /<script type="module">([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert(script);
  return script;
}

test("dashboard source composer replaces one fixed slot literally", () => {
  const source = "<script>\n/* @dashboard-panel:decisions */\n/* @dashboard-panel:control */\n</script>";
  const composed = composeDashboardV2(source, { decisions: "const marker = '$&';", control: "function controlView() {}" });
  assert.equal(composed, "<script>\nconst marker = '$&';\nfunction controlView() {}\n</script>");
  assert.throws(() => composeDashboardV2(source.replace("@dashboard-panel:decisions", "missing"), {
    decisions: "", control: "",
  }), /exactly one decisions panel slot/);
  assert.throws(() => composeDashboardV2(source + "\n/* @dashboard-panel:control */", {
    decisions: "", control: "",
  }), /exactly one control panel slot/);
});

test("legacy dashboard reads linked PRs beyond the first page", async () => {
  const script = await dashboardScript();
  const prs = Array.from({ length: 201 }, (_, index) => ({ number: index + 1 }));
  const calls: string[] = [];
  const rows = await runInNewContext(`Date.now = () => Date.parse("2026-12-08T00:00:00.000Z");
    ${script}\nreadLinkedPrs();`, {
    location: { hash: "" }, localStorage: { getItem: () => null },
    document: { documentElement: { dataset: {} }, querySelectorAll: () => [], getElementById: () => ({}) },
    window: { addEventListener() {} }, AbortSignal,
    async fetch(path: string) {
      calls.push(path);
      return { ok: true, json: () => path.endsWith("&offset=200") ? prs.slice(200) : prs.slice(0, 200) };
    },
  });
  const first = "/v1/prs?openOrSince=2026-12-01T00%3A00%3A00.000Z&limit=200";
  assert.deepEqual(calls, [first, `${first}&offset=200`]);
  assert.deepEqual(Array.from(rows), prs);
});

test("Lane Board caps exceptions, keeps lane summaries current, and preserves drill-down state", async () => {
  const script = await dashboardScript();
  runInNewContext(String.raw`
    function mockElement(tag) {
      return {
        tag, dataset: {}, children: [], open: false,
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) { this.children = nodes; },
        querySelector() { return descendants(this).find((node) => node.tag === "details"); },
        get firstChild() { return this.children[0]; },
        setAttribute(name, value) { this[name] = value; },
      };
    }
    function descendants(node) {
      return node.children.flatMap((child) => [child, ...descendants(child)]);
    }
    function textIn(node) {
      return [node, ...descendants(node)].map((child) => child.textContent).filter(Boolean).join(" ");
    }
    const ids = new Map();
    const document = {
      documentElement: { dataset: {} }, createElement: mockElement, querySelectorAll: () => [],
      getElementById(id) {
        if (!ids.has(id)) ids.set(id, mockElement("div"));
        return ids.get(id);
      },
    };
    let navigate;
    const window = { addEventListener: (event, handler) => { navigate = handler; }, scrollTo() {} };
    ${script}
    Date.now = () => Date.parse("2026-11-27T13:00:00.000Z");
    assert.equal(relativeTime("2026-11-27T12:59:42.000Z"), "18s ago");
    assert.equal(relativeTime("2026-11-27T12:57:00.000Z"), "3 min ago");
    assert.equal(relativeExpiry("2026-12-27T13:00:00.000Z"), "expires in 30d");
    assert.equal(relativeExpiry("2026-11-25T13:00:00.000Z"), "expired 2d ago");
    assert.equal(relativeTime("invalid date"), "unknown time");
    assert.equal(relativeExpiry("invalid date"), "expiry unknown");

    const goal = { statement: "Ship the release", weekStart: "2026-11-23", metricName: "Releases",
      metricTarget: 1, approvedDecisionId: "approval", completedAt: "2026-11-27T12:00:00.000Z", weeklyPlan: {
        nextStep: "Review patch", next: "Alternative", blockers: ["Get test data"], items: ["Review patch", "Ship patch"],
      } };
    const lane = { id: "release", slug: "crawlab", name: "Release", status: "active", ownerAgentId: "release-manager", priorityRank: 1, goal };
    const staleLane = { id: "stale", slug: "stale", name: "Stale Lane", status: "active", ownerAgentId: "stale-manager", priorityRank: 2 };
    const idleLane = { id: "idle", slug: "idle", name: "Quiet Lane", status: "active", ownerAgentId: "idle-manager", priorityRank: 5 };
    const pausedLane = { id: "paused", slug: "paused", name: "Paused Lane", status: "paused",
      ownerAgentId: "paused-manager", priorityRank: 6 };
    const decision = (title, urgency, day, laneId) => ({
      title, urgency, createdAt: "2026-11-" + day + "T00:00:00Z", laneId, recommendation: "Proceed",
    });
    const alert = (summary, ruleCode, day, detail = {}) => ({
      summary, ruleCode, createdAt: "2026-11-" + day + "T00:00:00Z", detail,
    });
    const decisions = [
      decision("Digest request", "digest", 28), decision("Incident older", "incident", 23, lane.id),
      decision("Block today", "blocking_today", 26), decision("Incident newest", "incident", 24),
    ];
    const laneAlert = alert("CI failed twice", "two_failure_stop", 24, { repository: "org/crawlab-pro" });
    const alerts = [
      alert("CI warning", "pr_green_ci", 29), laneAlert,
      { ...alert("Stale Lane goal stale (no progress for 24h+)", "goal_stale", 28), laneId: staleLane.id },
      alert("Routing exception", "authority_routing", 25), alert("Budget exceeded", "budget_cap", 23, { level: "cap" }),
      alert("Budget warning", "budget_cap", 30, { level: "warning" }),
      alert("Draft CI failed", "pr_green_ci", 29, { repository: "Org/Idle", number: 6, isDraft: false }),
    ];
    const pr = (number, rollupState) => ({ repository: "org/crawlab-pro", number, rollupState });
    const prChecks = [pr(1, "success"), pr(2, "pending"), pr(3, "error"), pr(4, "closed"),
      { repository: "org/idle", number: 6, isDraft: true, rollupState: "failure" },
      { ...pr(7, "failure"), isDraft: true }];
    const linkedPrs = [
      { repository: "org/crawlab-pro", number: 5, prHost: "github.com", state: "merged", title: "Merged work" },
      { repository: "org/idle", number: 6, prHost: "github.com", state: "open", isDraft: false, title: "New work" },
    ];
    const host = { hostId: "east", webUrl: "https://t3.example", environmentId: "env" };
    const manager = { id: lane.ownerAgentId, label: "Release Manager", hostId: host.hostId, externalRef: "env/thread", status: "active" };
    const staleManager = { ...manager, id: staleLane.ownerAgentId, status: "idle" };
    const idleManager = { ...manager, id: idleLane.ownerAgentId, status: "idle" };
    const health = { pendingOwnerDecisions: decisions, policyAlerts: alerts, hosts: [host], agents: [manager, staleManager, idleManager],
      activeRuns: [], stalledRuns: [], waits: [], githubPrs: prChecks, budgets: [], spend: { status: "unavailable" } };
    const boardData = { digest: { sections: { lanes: [idleLane, lane, staleLane, pausedLane] } }, health, friction: [], linkedPrs };
    currentContext = context(boardData);
    const view = byId("view");
    renderView();
    const [waiting, flagged, lanes, spend] = view.children;
    const titles = (panel) => panel.children[1].children.filter((node) => node.className?.split(" ").includes("row"))
      .map((node) => node.firstChild.firstChild.firstChild.textContent);
    const laneRows = (panel) => panel.children[1].children.filter((node) => node.className === "lane-row");
    const laneNames = (panel) => laneRows(panel).map((node) => node.firstChild.firstChild.firstChild.firstChild.textContent);
    assert.deepEqual(titles(waiting), ["Incident newest", "Incident older", "Block today"]);
    assert.equal(waiting.children[1].children[3].textContent, "View all 4 waiting on you →");
    assert.equal(waiting.children[1].children[3].href, "#system");
    assert.deepEqual(titles(flagged), ["Budget exceeded", "Budget warning", "CI warning"]);
    assert.equal(flagged.children[1].children[3].textContent, "View all 6 alerts →");
    assert.deepEqual(laneNames(lanes), ["Release", "Stale Lane"]);
    assert.match(textIn(lanes), /Release blocked Ship the release Next: Review patch · Blocker: Get test data/);
    assert.match(textIn(lanes), /Stale Lane blocked Blocker: Stale Lane goal stale \(no progress for 24h\+\)/);
    assert.match(textIn(lanes), /Show all lanes \(2 hidden\)/);
    assert.doesNotMatch(textIn(view), /Open in T3|Draft CI failed/);
    for (const link of [waiting.children[1].children[1], laneRows(lanes)[0].firstChild]) {
      assert.equal(link.tag, "a");
      assert.match(link.className, /\brow-link\b/);
      assert.equal(link.href, "https://t3.example/threads/env/thread");
      assert.equal(link.target, "_blank");
      assert.equal(link.rel, "noopener noreferrer");
      assert.equal(link.children[1].textContent, "↗");
    }
    location.hash = "#system";
    renderView();
    const systemAlertRows = view.children[3].children[1].children;
    const alertByTitle = (title) => systemAlertRows.find((node) => node.firstChild?.firstChild?.firstChild?.textContent === title);
    for (const [title, severity] of [["Budget exceeded", "Critical"], ["Budget warning", "Warning"],
      ["Routing exception", "Warning"], ["CI failed twice", "Warning"]]) {
      assert.equal(alertByTitle(title)?.firstChild.firstChild.children[1].textContent, severity);
    }
    assert.equal(alertByTitle("CI failed twice").children[1].children[0].href, "https://t3.example/threads/env/thread");
    const goalAlertRow = systemAlertRows.find((node) => textIn(node).includes("Stale Lane goal stale"));
    assert.ok(goalAlertRow);
    const goalAlertLink = goalAlertRow.children[1].children[0];
    assert.equal(goalAlertLink.tag, "a");
    assert.equal(goalAlertLink.href, "https://t3.example/threads/env/thread");
    assert.equal(goalAlertRow.children[0].children[0].children[1].textContent, "Warning");
    location.hash = "";
    renderView();
    const toggle = (panel) => panel.children[1].children.at(-1).firstChild;
    toggle(lanes).onclick();
    currentContext = context(boardData);
    renderView();
    const expanded = view.children[2];
    assert.deepEqual(laneNames(expanded), ["Release", "Stale Lane", "Quiet Lane", "Paused Lane"]);
    assert.equal(toggle(expanded).textContent, "Hide idle lanes");
    assert.equal(toggle(expanded)["aria-expanded"], "true");
    assert.match(textIn(expanded), /Quiet Lane idle.*Paused Lane paused/);
    assert.equal(laneRows(expanded)[2].firstChild.firstChild.children.length, 1);
    toggle(expanded).onclick();
    assert.deepEqual(laneNames(view.children[2]), ["Release", "Stale Lane"]);
    assert.match(textIn(spend), /Unavailable · Semon not enabled on this host/);
    const estimate = { status: "available", preferredUsd: 4496.166422454997, sessionCount: 1672, coverage: "partial",
      source: "semon", observedAt: "2026-11-27T13:00:00Z", unpricedCount: 1700 };
    assert.match(textIn(spendMeter({ spend: estimate, budgets: [] })), /USD 4,496[.]17 est[.] monthly · 1,672 sessions · partial/);
    assert.match(textIn(spendRow("Team monthly", estimate)), /1700 unpriced steps across 1672 sessions/);
    assert.match(textIn(spendMeter({ spend: { ...estimate, preferredUsd: null }, budgets: [] })), /No priced steps/);
    const capped = spendMeter({ spend: health.spend, budgets: [{ enabled: true, scopeKind: "team",
      period: "monthly", capUsd: 12, spend: { ...estimate, preferredUsd: 4.5 } }] });
    assert(textIn(capped).includes("USD 4.50 / 12 monthly · est. · partial"));
    assert.equal(byId("owner-digest").hidden, true);
    assert.equal(descendants(view).some((node) => node.textContent === "Hosts"), false);
    const withoutPlan = { ...lane, goal: null };
    assert.equal(summarizeLaneLine2(laneSummary(withoutPlan, currentContext)), "Blocker: Incident older");
    assert.equal(summarizeLaneLine2(laneSummary(idleLane, currentContext)), "");
    assert.equal(summarizeLaneLine2(laneSummary(pausedLane, currentContext)), "");
    const cleanContext = { ...currentContext, decisionsByLane: new Map(), alertsByLane: new Map() };
    const planSummary = (weeklyPlan) => summarizeLaneLine2(laneSummary({ ...lane, goal: { weeklyPlan } }, cleanContext));
    assert.equal(planSummary([{ next: "Test", blocker: "Fixtures" }]), "Next: Test · Blocker: Fixtures");
    assert.equal(planSummary(["Test"]), "Next: Test");
    assert.equal(planSummary(null), "");

    const waitingLane = { ...idleLane, id: "waiting", slug: "waiting", ownerAgentId: "waiting-manager" };
    const stalledLane = { ...idleLane, id: "stalled", slug: "stalled", ownerAgentId: null };
    const unownedLane = { id: "unowned", slug: "unowned", status: "active", priorityRank: 7 };
    const blockedLane = { ...idleLane, id: "blocked", slug: "blocked", ownerAgentId: "blocked-manager" };
    const planLane = { ...pausedLane, id: "plan", slug: "plan", goal: { weeklyPlan: { blocker: "Need a fixture" } } };
    const listing = [withoutPlan, idleLane, pausedLane, waitingLane, stalledLane, blockedLane, planLane, unownedLane];
    const partitionContext = context({ ...boardData, digest: { sections: { lanes: listing } }, health: {
      ...health, pendingOwnerDecisions: [],
      policyAlerts: [alert("Manager failed twice", "two_failure_stop", 29, { agentId: "blocked-manager" })],
      agents: [...health.agents, { ...manager, id: "waiting-manager", status: "waiting" },
        { ...idleManager, id: "blocked-manager" }, { ...manager, id: pausedLane.ownerAgentId }],
      activeRuns: [{ id: "paused-run", agentId: pausedLane.ownerAgentId, laneId: pausedLane.id }],
      stalledRuns: [{ id: "stalled-run", laneId: stalledLane.id }],
    } });
    const partitioned = partitionBoardLanes(listing, partitionContext);
    assert.deepEqual(partitioned.visible.map((item) => item.id), [lane.id, waitingLane.id, stalledLane.id, blockedLane.id, planLane.id]);
    assert.deepEqual(partitioned.hidden.map((item) => item.id), [idleLane.id, pausedLane.id, unownedLane.id]);
    assert.equal(laneSummary(waitingLane, partitionContext).status, "waiting");
    assert.equal(laneSummary(blockedLane, partitionContext).status, "blocked");
    assert.equal(summarizeLaneLine2(laneSummary(blockedLane, partitionContext)), "Blocker: Manager failed twice");

    const laneButton = laneRows(view.children[2])[0].children[1];
    assert.equal(laneButton.textContent, "Details");
    assert.equal(laneButton["aria-label"], "Details for Release");
    let prevented = false;
    let stopped = false;
    laneButton.onclick({ preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
    assert(prevented && stopped);
    assert.equal(location.hash, "#lane/crawlab");
    navigate();
    assert.match(textIn(view), /Goal & Weekly Plan Ship the release Releases · unknown\/1 Week of 2026-11-23 · Approved · Completed/);
    assert.match(textIn(view), /Ship patch/);
    assert.match(textIn(view), /CI failed twice/);
    assert.doesNotMatch(textIn(view), /org\/idle/);
    assert.match(textIn(view), /#3.*#2.*#1.*Closed and draft PRs \(3\).*#7 draft failure/);
    const laneDisclosure = view.querySelector();
    laneDisclosure.open = true;
    renderView();
    assert.equal(view.querySelector().open, true);
    location.hash = "#system";
    navigate();
    assert.equal(view.querySelector().open, false);
    assert.equal(byId("owner-digest").hidden, false);
    assert.match(textIn(view), /Incident newest.*Incident older.*Block today.*Digest request/);
    assert.match(textIn(view), /CI warning/);
    assert.match(textIn(view), /Closed and draft PRs \(4\).*org\/idle #6 · New work draft failure/);
    location.hash = "#lane/crawlab";
    navigate();
    assert.equal(view.querySelector().open, true);
    location.hash = "";
    navigate();
    assert.equal(byId("owner-digest").hidden, true);
    currentContext = context({ ...boardData, digest: { sections: { lanes: [idleLane, pausedLane] } } });
    renderView();
    assert.match(textIn(view.children[2]), /All lanes are idle with no blockers Show all lanes \(2\)/);
    currentContext = context({ digest: { sections: { lanes: [] } }, health: {
      ...health, pendingOwnerDecisions: [], policyAlerts: [],
    }, friction: [], linkedPrs });
    renderView();
    assert.match(textIn(view), /Nothing waiting on you Alerts No active alerts/);
  `, {
    assert, URL,
    location: {
      fragment: "",
      get hash() { return this.fragment; },
      set hash(value: string) { this.fragment = value && !value.startsWith("#") ? "#" + value : value; },
    },
    localStorage: { getItem: () => null },
  });
});

test("T3 deep links encode both segments and follow evidence, lane, requester, or repository", async () => {
  const script = await dashboardScript();
  runInNewContext(`${script}
    const east = { hostId: "east", webUrl: "https://t3-east.example/", mcpUrl: "http://127.0.0.1:8000/mcp", environmentId: "env-east" };
    const west = { hostId: "west", webUrl: "https://t3-west.example/threads", mcpUrl: "https://t3-west.example/mcp", environmentId: "env-west" };
    const eastAgent = { id: "east-manager", hostId: "east", externalRef: "env-east/mcp:launch:one/two", label: "Manager" };
    const westAgent = { id: "chief-pm", hostId: "west", externalRef: "env-west/mcp:launch:three", label: "Chief PM" };
    const lane = { id: "lane1", slug: "awb", ownerAgentId: eastAgent.id };
    const ctx = {
      agentsById: new Map([[eastAgent.id, eastAgent], [westAgent.id, westAgent]]),
      hostsById: new Map([[east.hostId, east], [west.hostId, west]]),
      lanesById: new Map([[lane.id, lane]]), lanesBySlug: new Map([[lane.slug, lane]]),
    };
    const eastLink = "https://t3-east.example/threads/env-east/mcp%3Alaunch%3Aone%2Ftwo";
    const westLink = "https://t3-west.example/threads/env-west/mcp%3Alaunch%3Athree";
    assert.equal(encodeT3Segment(".!~*'() /:"), "%2E%21%7E%2A%27%28%29%20%2F%3A");
    assert.equal(t3ThreadUrl(east, "env.one", "thread!"), "https://t3-east.example/threads/env%2Eone/thread%21");
    assert.equal(hostWebOrigin({ ...east, mcpUrl: west.mcpUrl }), "https://t3-east.example");
    assert.equal(hostWebOrigin(west), "https://t3-west.example");
    for (const webUrl of [null, "http://t3-east.example", "https://t3-east.example/?", "https://t3-east.example/.", "https://@t3-east.example"]) {
      assert.equal(hostWebOrigin({ ...east, webUrl }), null);
    }
    assert.equal(t3ThreadUrl(east, "", "thread"), null);
    assert.equal(t3ThreadUrl(east, "env", ""), null);
    assert.equal(laneThreadUrl(lane, ctx.agentsById, ctx.hostsById), eastLink);
    assert.equal(agentThreadUrl({ ...eastAgent, externalRef: "thread-only" }, ctx.hostsById), null);
    assert.equal(decisionThreadUrl({ evidence: { hostId: "west", environmentId: "env-west", threadId: "mcp:launch:three" }, laneId: lane.id }, ctx), westLink);
    assert.equal(decisionThreadUrl({ evidence: [{ nested: { agentId: westAgent.id } }] }, ctx), westLink);
    assert.equal(decisionThreadUrl({ evidence: ["t3-thread://v2/env-west/mcp:launch:three"] }, ctx), westLink);
    assert.equal(decisionThreadUrl({ laneId: lane.id, requestedBy: westAgent.id }, ctx), eastLink);
    assert.equal(decisionThreadUrl({ requestedBy: "chief pm" }, ctx), westLink);
    assert.equal(decisionThreadUrl({ requestedBy: westAgent.id }, ctx), westLink);
    assert.equal(decisionThreadUrl({}, ctx), null);
    assert.equal(alertThreadUrl({ detail: { agentId: westAgent.id }, laneId: lane.id }, ctx), westLink);
    assert.equal(alertThreadUrl({ detail: { environmentId: "env-west", threadId: "mcp:launch:three" }, laneId: lane.id }, ctx), westLink);
    assert.equal(alertThreadUrl({ laneId: lane.id }, ctx), eastLink);
    assert.equal(alertThreadUrl({ detail: { repository: "org/agent-workbench" } }, ctx), eastLink);
    assert.equal(alertThreadUrl({ detail: { repository: "org/other" } }, ctx), null);
    const link = t3Link(eastLink);
    assert.equal(link.href, eastLink);
    assert.equal(link.target, "_blank");
    assert.equal(link.rel, "noopener noreferrer");
    let stopped = false;
    link.onclick({ stopPropagation() { stopped = true; } });
    assert(stopped);
    assert.equal(t3Link("http://127.0.0.1:8000"), null);
  `, {
    assert, URL, location: { hash: "" }, window: { addEventListener() {} },
    localStorage: { getItem: () => null },
    document: {
      documentElement: { dataset: {} }, getElementById: () => ({}),
      querySelectorAll: () => [], createElement: () => ({}),
    },
  });
});

test("the loopback page removes the token fragment and retains authorization during hash navigation", async () => {
  const script = await dashboardScript();
  const token = "a".repeat(64);
  const location = { hash: `#token=${token}`, pathname: "/legacy", search: "" };
  const browser: { navigate?: () => void } = {};
  const calls: string[] = [];
  const authorization = runInNewContext(`${script}\nread("/v1/hosts");`, {
    location, URLSearchParams,
    history: { replaceState(_state: null, _title: string, path: string) {
      assert.equal(path, "/legacy");
      location.hash = "";
    } },
    window: { addEventListener(_event: string, callback: () => void) { browser.navigate = callback; }, scrollTo() {} },
    localStorage: { getItem: () => null },
    document: { documentElement: { dataset: {} }, querySelectorAll: () => [], getElementById: () => ({ value: "01:00Z" }) },
    AbortSignal, clearTimeout() {}, setTimeout() {}, setInterval() {},
    async fetch(path: string, options: RequestInit) {
      assert.equal(new Headers(options.headers).get("authorization"), `Bearer ${token}`);
      calls.push(path);
      return { ok: false, status: 401 };
    },
  });
  await assert.rejects(authorization, { message: "Open the dashboard URL printed by the CLI." });
  assert.equal(location.hash, "");
  assert(calls.includes("/v1/hosts"));
  assert(browser.navigate);
  location.hash = "#lane/crawlab";
  browser.navigate();
  assert.equal(location.hash, "#lane/crawlab");
});

test("serves installable dashboard assets before loopback bearer authorization", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ostrom-dashboard-pwa-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dashboard = await startPlatformDashboard({ socketPath: join(directory, "api.sock") });
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);

  const manifest = await read(url, "/manifest.webmanifest");
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers["content-type"], "application/manifest+json; charset=utf-8");
  assert.equal(manifest.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(manifest.body), pwaManifest);

  for (const [path, size] of pwaIcons) {
    const icon = await fetch(new URL(path, url));
    assert.equal(icon.status, 200, path);
    assert.equal(icon.headers.get("content-type"), "image/png", path);
    assert.equal(icon.headers.get("cache-control"), "no-store", path);
    const png = Buffer.from(await icon.arrayBuffer());
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", path);
    assert.equal(png.toString("ascii", 12, 16), "IHDR", path);
    assert.equal(png.readUInt32BE(16), size, path);
    assert.equal(png.readUInt32BE(20), size, path);
    assert.equal(png[25], 2, `${path} should be opaque RGB`);
  }

  const worker = await read(url, "/sw.js");
  assert.equal(worker.status, 200);
  assert.equal(worker.headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal(worker.headers["cache-control"], "no-cache, no-store, must-revalidate");
  assert.equal(worker.headers["service-worker-allowed"], "/");
  assert.match(worker.body, /const shellCache = "ostrom-shell-[0-9a-f]{12}";/);

  const page = await read(url, "/");
  assert.equal(page.status, 200);
  assert.match(page.body, /<a id="snapshot-age" aria-live="polite" href="#system\?tab=hosts&target=freshness"><\/a>/);
  assert.match(page.body, /#snapshot-age \{[^}]*min-width: 44px;[^}]*min-height: 44px;[^}]*font-size: 13px/);
  assert.match(page.body, /<dialog id="freshness-sheet"/);
  assert.doesNotMatch(page.body, /\.chip\[data-age=/);
  for (const tag of [
    '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">',
    '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">',
    '<meta id="theme-color-light" name="theme-color" media="(prefers-color-scheme: light)" content="#F2F2F7">',
    '<meta id="theme-color-dark" name="theme-color" media="(prefers-color-scheme: dark)" content="#000000">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
    '<meta name="apple-mobile-web-app-title" content="Ostrom">',
    '<meta name="mobile-web-app-capable" content="yes">',
  ]) assert(page.body.includes(tag), tag);
  assert(page.body.includes('navigator.serviceWorker.register("/sw.js")'));
  assert.match(page.body, /\.shell-reload \{[^}]*min-height: 44px[^}]*color: var\(--ink\); background: var\(--raised\)/);
  assert.match(page.body, /<button id="shell-reload"[^>]*hidden>Updated · reload<\/button>/);
  const legacy = await read(url, "/legacy");
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body, await readFile(new URL("./dashboard.html", import.meta.url), "utf8"));
  assert.match(legacy.body, /select \{\s*font-size: 16px;\s*\}/);
  assert.doesNotMatch(legacy.body, /manifest\.webmanifest|apple-touch-icon|serviceWorker/);
  for (const path of pwaPaths) {
    assert.equal((await read(url, path, {}, "POST")).status, 405, path);
  }
  assert.equal((await read(url, "/v1/hosts")).status, 401);
});

test("changing a dashboard panel source changes the served service worker's shell cache version", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ostrom-shell-version-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dashboard = await startPlatformDashboard({ socketPath: join(directory, "api.sock") });
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const [served, html, template, decisions, control, ...assets] = await Promise.all([
    read(url, "/sw.js"),
    loadDashboardV2().then((html) => Buffer.from(html)),
    readFile(new URL("./pwa/sw.js", import.meta.url)),
    readFile(new URL("./dashboard-panels/decisions.js", import.meta.url), "utf8"),
    readFile(new URL("./dashboard-panels/control.js", import.meta.url), "utf8"),
    ...["manifest.webmanifest", ...pwaIcons.slice(0, -1).map(([path]) => path.split("/").at(-1))]
      .map((file) => readFile(new URL("./pwa/" + file, import.meta.url))),
  ]);
  const original = renderServiceWorker(template, [html, ...assets]);
  const panelChange = composeDashboardV2(
    await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8"),
    { decisions: decisions + "\n// panel-only cache fixture\n", control },
  );
  const changed = renderServiceWorker(template, [Buffer.from(panelChange), ...assets]);
  assert.equal(served.body, original.body.toString());
  assert.equal(served.headers["cache-control"], "no-cache, no-store, must-revalidate");
  assert.notEqual(changed.version, original.version);
  assert.notDeepEqual(changed.body, original.body);
  assert(changed.body.includes('const shellCache = "' + changed.version + '";'));
  assert.throws(() => renderServiceWorker("missing declaration", [html]), /missing its shell cache declaration/);
});

test("preview uses the calm shell and the official monochrome mark with no unsafe DOM sinks", async () => {
  const html = await loadDashboardV2();
  assert.match(html, /\.rec-strip p \{[^}]*overflow-wrap: anywhere/);
  assert.match(html, /\.topbar\s*\{[^}]*padding: max\(env\(safe-area-inset-top, 0px\), 10px\)/);
  assert.match(html, /color-scheme:\s*light dark/);
  assert.match(html, /grid-template-columns: 210px minmax\(0, 1fr\)/);
  assert.match(html, /\.app\.collapsed[^}]*50px minmax\(0, 1fr\)/);
  assert.match(html, /\.mobile-bar \{[^}]*position: fixed[^}]*repeat\(4, minmax\(0, 1fr\)\)/);
  assert.match(html, /\.topbar \{[^}]*position: sticky/);
  // The theme lives in Settings.
  assert.doesNotMatch(html, /more-sheet|theme-toggle|control-shortcut|id="crumbs"/);
  assert.match(html, /<h1 id="page-title" class="page-title">/);
  // Secondary text never drops below 13px.
  for (const [, size] of html.matchAll(/font-size: (\d+(?:\.\d+)?)px/g)) assert(Number(size) >= 13, `font-size ${size}px`);
  for (const label of ["Command palette", "Copy Digest MD", "Host status", "Refresh dashboard"]) {
    assert.ok(html.includes(`aria-label="${label}"`));
  }
  for (const label of ["Pending", "Recent", "All", "Nothing waiting for you", "Approve", "Reject", "Reply…", "Defer", "Nothing needs you", "Appearance",
    "PRs & Merges", "Workers & Runs", "Activity & Spend", "Open-Source", "Published Posts", "Publications", "Blog Views", "7-Day Trend"]) {
    assert.ok(html.includes(label));
  }
  assert.doesNotMatch(/function decisionControls[\s\S]*?\/\/ Below 1024px/.exec(html)?.[0] ?? "", /Retract/);
  assert.doesNotMatch(html, /Needs Attention|Priority Lanes|data-style|\?style=/);
  // Touch screens keep :hover on the last tapped spot, which highlighted a second tab, so hover styles need a hover device.
  const hoverRules = html.match(/^[^@\n]*:hover[^{]*\{/gm) ?? [];
  assert(hoverRules.length > 0);
  const hoverBlock = /@media \(hover: hover\) \{\n((?:  .*\n)+)\}/.exec(html)?.[1] ?? "";
  for (const rule of hoverRules) assert(hoverBlock.includes(rule), rule);
  // The fixed tab bar, the home indicator and breathing room are reserved below every view.
  assert.match(html, /\.view, \.view\.flush \{ padding-bottom: calc\(var\(--tabbar\) \+ var\(--tabbar-inset\) \+ 40px\) \}/);
  assert.match(html, /html \{\s*scroll-padding-top: calc\(env\(safe-area-inset-top, 0px\) \+ 116px\);\s*scroll-padding-bottom: calc\(var\(--tabbar\) \+ var\(--tabbar-inset\) \+ 24px\);/);
  assert.doesNotMatch(html, /t3-thread:\/\/|\.ts\.net|Open in T3/i);
  assert.doesNotMatch(html, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|\bdocument\s*\.\s*write(?:ln)?\b|<[^>]+\son[a-z]+\s*=/i);
  const brand = await readFile(new URL("../../docs/brand/ostrom-mark.svg", import.meta.url), "utf8");
  const mark = /<svg class="brand-mark" viewBox="0 0 32 32" fill="currentColor"[^>]*>([\s\S]*?)<\/svg>/.exec(html)?.[1];
  assert.deepEqual(mark?.match(/<rect[^>]*\/>/g), brand.match(/<rect[^>]*\/>/g));
  const favicon = /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml;base64,([^"]+)">/.exec(html)?.[1];
  assert(favicon);
  assert.equal(Buffer.from(favicon, "base64").toString("utf8"),
    await readFile(new URL("../../docs/brand/favicon.svg", import.meta.url), "utf8"));
});

test("preview keeps the approved contrast tokens and chart and evidence touch targets", async () => {
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  for (const token of [
    "--canvas: light-dark(#F2F2F7, #000000)", "--surface: light-dark(#FFFFFF, #1C1C1E)",
    "--muted: light-dark(#5A5A5F, #8E8E93)", "--ok: light-dark(#15682D, #34C759)",
    "--contrast: light-dark(#000000, #FFFFFF)", "--on-contrast: light-dark(#FFFFFF, #000000)",
    "--segment-track: light-dark(rgba(0, 0, 0, .045), rgba(255, 255, 255, .06))", "--nav-selection: light-dark(#E5E5EA, #2C2C2E)",
    "--amber: light-dark(#845012, #f3bd73)", "--risk: light-dark(#a02d2c, #ffaaa2)",
  ]) assert(html.includes(token), token);
  assert.doesNotMatch(html, /--(?:on-)?accent\b|#(?:08666f|75d3d9|08262a)\b/i);
  assert.match(html, /\.seg, \.subtabs, \.analytics-switch \{[^}]*background: var\(--segment-track\)/);
  assert.match(html, /:is\(\.seg, \.subtabs, \.analytics-switch\) > :is\(\[aria-pressed="true"\], \[aria-selected="true"\], \[aria-current\]\) \{\s*background-color: light-dark\(#FFFFFF, #2C2C2E\); color: var\(--ink\)/);
  assert.match(html, /\.mobile-bar \.nav-btn\[aria-current="page"\] \{ background: var\(--nav-selection\); color: var\(--contrast\)/);
  assert.match(html, /\.btn-primary \{ background-color: var\(--contrast\); color: var\(--on-contrast\)/);
  assert.match(html, /\.pill\.good \{ color: var\(--ok\); background: color-mix\(in srgb, var\(--ok\) 8%, transparent\)/);
  assert.match(html, /\.legend-btn \{[^}]*min-height: 44px/);
  assert.doesNotMatch(html, /\.legend-btn[^{}]*\{[^}]*(?:opacity|margin-block):/);
  assert.match(html, /\.chart-step button \{ width: 44px; height: 44px/);
  assert.match(html, /\.ops-row a \{[^}]*min-height: 44px/);
  assert.match(html, /\.publication-list a, \.metadata a \{[^}]*min-height: 44px/);
  assert.match(html, /\.description \{ font-size: 14px/);
});

test("preview gives controls and their groups pill corners and keeps row corners", async () => {
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1]?.replace(/\/\*[\s\S]*?\*\//g, "") ?? "";
  assert.equal([...css.matchAll(/--radius-button\s*:/g)].length, 1);
  assert.match(css, /--radius-button: var\(--pill\)/);
  assert.match(css, /--pill: 9999px/);
  assert.match(css, /--radius-row: 10px/);
  for (const [radius, expected] of [
    ["--radius-button", ["button", ".brand", ".nav-btn", ".circle-btn", ".chip", ".link-more", ".back-link", ".subtabs a",
      ".info-btn > span", ".skel-bar.skel-btn", ".stale-dot-btn::before"]],
    ["--radius-row", ["summary", ".ops-row a", "a.row", "a.data-row", "a.kpi-cell", ".mrow", ".inbox-item",
      ".cmd-item", ".fleet-item", ".fleet-lane-title", ".fleet-worker", ".fleet-idle-row", ".orchestration-session", ".control-list button",
      ".pulse-row", ".pulse-problems-btn", ".pulse-decision-action", ".pulse-stat-tile", ".pulse-lane-row", ".analytics-menu button", ".settings-nav-item",
      ".owner-log-search button", ".owner-log-filters button"]],
  ] as const) {
    const shared = css.match(new RegExp(`([^{}]+)\\{\\s*border-radius: var\\(${radius}\\);\\s*\\}`))?.[1];
    assert.ok(shared);
    const selectors = new Set(shared.split(",").map((selector) => selector.trim()));
    for (const selector of expected) assert.ok(selectors.has(selector), selector);
  }
  assert.match(css, /\.seg, \.subtabs, \.analytics-switch \{[^}]*border-radius: 12px/);
  assert.match(css, /\.mobile-bar \{[^}]*border-radius: 0; border: 0; border-top: 1px solid var\(--glass-line\)/);
  for (const [, selector = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/^\s*border-radius: var\(--radius-(?:button|row)\);\s*$/.test(body)) continue;
    if (/\b(?:button|summary)\b|-(?:btn|link)\b|\.(?:btn-[\w-]+|brand|chip|mrow|inbox-item|cmd-item|fleet-item|fleet-action|fleet-worker|fleet-idle-row|orchestration-session|inspector-close|cmd-close)\b|a\.(?:row|data-row|kpi-cell)\b|\.(?:subtabs|ops-row)\s+a\b|\.(?:adoption-tabs|fleet-filter|fleet-sheet-tabs)\b/.test(selector)) {
      assert.doesNotMatch(body, /border-(?:[\w-]+-)?radius\s*:/, selector);
    }
  }
});

test("preview sets the app viewport and keeps form fields above the iOS focus-zoom threshold", async () => {
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/);
  const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1]?.replace(/\/\*[\s\S]*?\*\//g, "") ?? "";
  const size = css.match(/\ninput, textarea, select \{ font-size: (\d+)px \}/)?.[1];
  assert(Number(size) >= 16);
  const formControl = /(?:^|[\s,(>+~])(?:input|textarea|select)(?![\w-])|\.(?:reply-input|search|cmd-input|custom-bar)(?![\w-])/i;
  for (const [, selector = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!formControl.test(selector)) continue;
    for (const [, value = ""] of body.matchAll(/(?:^|;)\s*font-size\s*:\s*([^;]+)/gi)) {
      const [, amount, unit] = /^(\d*\.?\d+)(px|rem)(?:\s*!important)?$/i.exec(value.trim()) ?? [];
      assert(Number(amount) >= (unit?.toLowerCase() === "rem" ? 1 : 16), `${selector.trim()}: font-size: ${value.trim()}`);
    }
  }
  assert.doesNotMatch(html, /maximum-scale|user-scalable|gesturestart/);
  for (const [, selector = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/\btouch-action\s*:/.test(body)) assert.equal(selector.trim(), ".sheet-handle");
  }
});

test("each inspector has a grab handle and its own scroll body below the desktop drawer breakpoint", async () => {
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  for (const id of ["freshness-sheet", "pulse-alert-sheet", "fleet-lane-sheet", "session-inspector"]) {
    const markup = html.match(new RegExp(`<dialog id="${id}"[^>]*>([\\s\\S]*?)</dialog>`))?.[1];
    assert(markup, id);
    assert.match(markup, /^\s*<div class="sheet-handle" data-ui-sheet-handle aria-hidden="true"><span class="sheet-handle-pill"><\/span><\/div>\s*<div class="inspector-content">/);
  }
  assert.match(html, /\.sheet-handle \{ display: none \}/);
  assert.match(html, /@media \(width < 1024px\) \{\s*dialog\.fleet-inspector\[open\] \{ display: flex; flex-direction: column; overflow: hidden \}/);
  assert.match(html, /\.inspector-content \{\s*flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior-y: contain/);
  assert.match(html, /@media \(min-width: 1024px\) \{\s*dialog\.fleet-inspector \{ inset: 0 0 0 auto; width: min\(480px, 100%\)/);
  assert.match(html, /@media \(width < 1024px\) and \(prefers-reduced-motion: no-preference\) \{\s*dialog\.fleet-inspector \{ transition: transform/);
});

const accessCacheScope = "a".repeat(24);

async function previewFunctions(proxy: boolean, responseFor: (path: string, options: RequestInit) => unknown = () => ({ status: "approved" }),
  { hash, pathname = "/preview", readOnlyPreview = false, blockedStorage = false, mobile = false, finePointer = false,
    timeZone = "UTC", globals = {}, respond, storage = new Map<string, string>(), trackConnections = false }: {
    hash?: string; blockedStorage?: boolean; mobile?: boolean; finePointer?: boolean; timeZone?: string; globals?: Record<string, unknown>;
    pathname?: string; readOnlyPreview?: boolean;
    respond?: (path: string, options: RequestInit) => object | undefined;
    storage?: Map<string, string>;
    trackConnections?: boolean;
  } = {}) {
  const script = await dashboardScript("./dashboard-v2.html");
  const calls: { path: string; options: RequestInit }[] = [];
  const routes: string[] = [];
  const token = "b".repeat(64);
  let reloads = 0;
  const location = { hash: hash ?? (proxy ? "#factory" : `#token=${token}`), pathname, search: "", origin: "https://dashboard.example.test",
    reload() { reloads++; } };
  const ids = new Map<string, PreviewTestElement>();
  const events = new Map<string, () => void>();
  const timers = new Map<number, () => void>();
  const documentEvents = new Map<string, (() => void)[]>();
  let visibilityState = "visible";
  const clipboard: string[] = [];
  const body = mockPreviewElement("body");
  const documentElement = {
    dataset: { ...(proxy ? { auth: "proxy" } : {}), ...(readOnlyPreview ? { previewReadonly: "1" } : {}) },
    style: { overflow: "", overscrollBehaviorY: "" },
  };
  let focused = body;
  let y = 0;
  const createElement = (tag: string) => {
    const node = mockPreviewElement(tag);
    if (trackConnections) Object.defineProperty(node, "isConnected", { get: () => previewParents.get(node)?.isConnected ?? false });
    node.focus = () => { focused = node; };
    node.blur = () => { if (focused === node) focused = body; };
    return node;
  };
  const element = (id: string) => {
    if (!ids.has(id)) {
      const node = createElement("div");
      node.id = id;
      if (trackConnections) body.append(node);
      ids.set(id, node);
    }
    return ids.get(id)!;
  };
  const entries = [{ hash: location.hash, state: null as unknown }];
  let cursor = 0;
  const applyPath = (path: string) => {
    location.hash = path.includes("#") ? path.slice(path.indexOf("#")) : "";
    return location.hash;
  };
  const fire = (event: string, input: object) => {
    const handler = events.get(event);
    if (handler) Reflect.apply(handler, null, [input]);
  };
  const traverse = (target: number) => {
    const entry = entries[target];
    if (!entry) return;
    const oldHash = location.hash;
    cursor = target;
    location.hash = entry.hash;
    fire("popstate", { state: entry.state });
    if (oldHash !== location.hash) fire("hashchange", {});
  };
  const history = {
    get state() { return entries[cursor]?.state; },
    replaceState(state: unknown, _title: string, path: string) {
      routes.push(path);
      entries[cursor] = { hash: applyPath(path), state };
    },
    pushState(state: unknown, _title: string, path: string) {
      routes.push(path);
      entries.splice(++cursor, Infinity, { hash: applyPath(path), state });
    },
    back() { traverse(cursor - 1); },
    forward() { traverse(cursor + 1); },
  };
  element("host-count").textContent = "Connecting…";
  element("shell-reload").hidden = true;
  const source = hash === undefined ? script.slice(0, script.indexOf('  window.addEventListener("hashchange"')) : script;
  const functions = runInNewContext(`${source}
    ({ read, isUpdateBusy, busyFlows, decisionsView, decisionContent, decisionChoices, decisionEvidence, decisionControls, factoryPath, route, titleFor, routeLink, githubPr, factoryKpis, flexibleFactoryChart, adoptionView, rangeArea, pageCommands, requestControlConfirmation,
      number, percent, hoursText, goalMetric, laneGoalContent, fleetCard, pulseLaneSummary, pulseTile, chart, analyticsMultiples, freshnessAge,
      cardFreshness, showCardFreshness, openDialog,
      viewRequest: (className) => activeView?.loads.find(({ target }) => target?.className === className)?.request })`, {
    document: {
      documentElement,
      body, get activeElement() { return focused; },
      get visibilityState() { return visibilityState; },
      addEventListener(name: string, handler: () => void) {
        documentEvents.set(name, [...(documentEvents.get(name) ?? []), handler]);
      },
      querySelector(selector: string) {
        if (selector === "dialog[open]") {
          return ["palette", "freshness-sheet", "pulse-alert-sheet", "fleet-lane-sheet", "session-inspector"].map(element).find((node) => node.open);
        }
        return undefined;
      },
      createElement,
      createElementNS: (_namespace: string, tag: string) => createElement(tag),
      getElementById: element,
    },
    navigator: { platform: "", clipboard: { async writeText(text: string) { clipboard.push(text); } } },
    window: {
      addEventListener(name: string, handler: () => void) { events.set(name, handler); },
      get scrollY() { return y; },
      scrollTo(_x: number, position: number) { y = position; },
      matchMedia: (query: string) => ({ matches: query.includes("hover: hover") ? finePointer : mobile, addEventListener() {} }),
    },
    setInterval(handler: () => void, delay: number) { timers.set(delay, handler); },
    setTimeout(handler: () => void, delay: number) {
      const fire = () => { timers.delete(delay); handler(); };
      timers.set(delay, fire);
      return { delay, fire };
    },
    clearTimeout(timer?: { delay: number; fire: () => void }) {
      if (timer && timers.get(timer.delay) === timer.fire) timers.delete(timer.delay);
    },
    localStorage: {
      getItem(key: string) { if (blockedStorage) throw new Error("Storage blocked"); return storage.get(key) ?? null; },
      setItem(key: string, value: string) { if (blockedStorage) throw new Error("Storage blocked"); storage.set(key, value); },
      removeItem(key: string) { if (blockedStorage) throw new Error("Storage blocked"); storage.delete(key); },
    },
    history,
    Intl: { NumberFormat: Intl.NumberFormat, DateTimeFormat: class extends Intl.DateTimeFormat {
      private readonly missingBrowserZone: boolean;
      constructor(locales?: string | string[], options?: Intl.DateTimeFormatOptions) {
        super(locales, { timeZone: timeZone || "UTC", ...options });
        this.missingBrowserZone = timeZone === "" && options?.timeZone === undefined;
      }
      override resolvedOptions() {
        const options = super.resolvedOptions();
        return this.missingBrowserZone ? { ...options, timeZone: "" } : options;
      }
    } },
    location, URL, URLSearchParams, AbortController, AbortSignal,
    Element: class { static [Symbol.hasInstance](node: PreviewTestElement) { return node?.nodeType === 1; } },
    async fetch(path: string, options: RequestInit) {
      calls.push({ path, options });
      const response = respond?.(path, options);
      if (response) return response;
      if (path.includes("conflict")) return { ok: false, status: 409 };
      if (path === "/v1/lanes/missing/detail") return { ok: false, status: 404 };
      const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
      if (proxy) headers.set("x-ostrom-cache-scope", accessCacheScope);
      return { ok: true, status: 200, type: "basic", headers,
        json: () => responseFor(path, options) };
    },
    ...globals,
  });
  const click = (trigger: PreviewTestElement, detail = 0) => {
    trigger.focus();
    fire("click", { button: 0, detail, target: { closest: () => trigger }, preventDefault() {} });
  };
  return { functions, calls, routes, token, element, timers, clipboard, body, documentElement,
    click, back: history.back, forward: history.forward, fireWindow: fire,
    get reloads() { return reloads; },
    fireDocument(name: string, input: object) {
      for (const handler of documentEvents.get(name) ?? []) Reflect.apply(handler, null, [input]);
    },
    setVisibility(state: "hidden" | "visible") {
      visibilityState = state;
      for (const handler of documentEvents.get("visibilitychange") ?? []) handler();
    },
    get historyLength() { return entries.length; },
    get hash() { return location.hash; },
    get focused() { return focused; },
    get scrollY() { return y; },
    scrollTo(position: number) { y = position; },
    navigate(hash: string) {
      const link = createElement("a");
      link.href = hash;
      click(link);
    } };
}

test("the read-only preview client prefixes API calls and skips service worker registration", async (t) => {
  const register = t.mock.fn(async () => ({ update: async () => {} }));
  const fixture = operationsFixture();
  const browser = await previewFunctions(true, (path) => fixture.responseFor(path.slice("/preview".length)), {
    hash: "#home", pathname: "/preview/", readOnlyPreview: true,
    globals: { navigator: { serviceWorker: { register, addEventListener() {} } } },
  });
  await browserTurn();
  assert(browser.calls.some(({ path }) => path === "/preview/v1/dashboard"));
  assert(browser.calls.every(({ path }) => path.startsWith("/preview/v1/")));
  assert.equal(register.mock.callCount(), 0);
});

test("Browser Back restores the source of a decision, including its scroll and keyboard focus", async () => {
  const fixture = operationsFixture();
  for (const origin of ["#home", "#decisions"]) {
    const browser = await previewFunctions(true, fixture.responseFor, { hash: origin, mobile: true });
    await browserTurn();
    const view = browser.element("view");
    const back = browser.element("back-btn");
    const trigger = view.querySelector(origin === "#home" ? ".pulse-decision-title" : ".inbox-item");
    assert(trigger);
    assert.equal(back.hidden, true);
    browser.scrollTo(240);
    browser.click(trigger);
    await browserTurn();
    assert.equal(browser.hash, trigger.href);
    assert.equal(back.hidden, false);
    assert.equal(back.attrs.get("aria-label"), origin === "#home" ? "Back to Home" : "Back to Decisions");
    browser.back();
    await browserTurn();
    assert.equal(browser.hash, origin);
    assert.equal(browser.scrollY, 240);
    assert.equal(browser.focused.href, trigger.href);
    assert.equal(back.hidden, true);
    browser.forward();
    await browserTurn();
    assert.equal(browser.element("page-title").textContent, "Approve cutover");
  }
});

const navigationDrills = [
  ["#decisions/decision/decision", "#decisions", "Decisions"],
  ["#decisions/reminder/reminder", "#decisions", "Decisions"],
  ["#lane/platform", "#lanes", "Lanes"],
  ["#lane/platform/workers", "#lanes", "Lanes"],
  ["#lane/platform/session/worker", "#lanes", "Lanes"],
  ["#lanes/topology/platform", "#lanes", "Lanes"],
  ["#analytics/cost", "#analytics", "Analytics"],
  ["#analytics/quality", "#analytics", "Analytics"],
  ["#analytics/health", "#analytics", "Analytics"],
  ["#factory", "#analytics", "Analytics"],
  ["#adoption", "#analytics", "Analytics"],
  ["#adoption/product", "#analytics", "Analytics"],
  ["#adoption/post", "#analytics", "Analytics"],
  ["#adoption/page", "#analytics", "Analytics"],
  ["#adoption/publication", "#analytics", "Analytics"],
  ["#adoption/product/sample", "#adoption/product", "Open-Source"],
  ["#adoption/post/sample", "#adoption/post", "Published Posts"],
  ["#adoption/page/sample", "#adoption/page", "Blog Views"],
  ["#settings/appearance", "#settings", "Settings"],
  ["#settings/health", "#settings", "Settings"],
  ["#settings/session", "#settings", "Settings"],
] as const;

function navigationFixture() {
  const fixture = operationsFixture();
  return (path: string) => {
    if (path.split("?")[0] === "/v1/dashboard") return {
      ...Object(fixture.responseFor(path)), availability: { window24h: { uptimePct: 100 } },
    };
    if (path === "/v1/m4/hosts") return { hosts: [] };
    if (path === "/v1/m4/audit") return { entries: [] };
    if (path === "/v1/m4/connector-pairings") return { pairings: [] };
    if (path === "/v1/m4/settings") return { credentialTtlDays: 30, minDays: 1, maxDays: 90 };
    if (path.startsWith("/v1/adoption/detail?")) return { snapshots: [], dailyTraffic: [] };
    return fixture.responseFor(path);
  };
}

test("Top-level navigation hides Back and Home drill-ins return to Home", async () => {
  const browser = await previewFunctions(true, navigationFixture(), { hash: "#home", mobile: true });
  await browserTurn();
  for (const hash of [
    "#lanes", "#analytics?range=today", "#analytics", "#system", "#decisions",
    "#lanes/orchestration", "#orchestration", "#control", "#control/pairing", "#control/audit", "#settings", "#overview", "#home",
  ]) {
    browser.navigate(hash);
    await browserTurn();
    assert.equal(browser.element("back-btn").hidden, true, hash);
  }
  const view = browser.element("view");
  for (const hash of ["#analytics?range=today&target=goals-done", "#analytics/cost?range=today&target=spend", "#system?target=uptime"]) {
    const trigger = view.querySelectorAll("a").find(({ href }) => href === hash);
    assert(trigger, hash);
    browser.scrollTo(160);
    browser.click(trigger, 1);
    await browserTurn();
    assert.equal(browser.hash, hash);
    assert.equal(browser.element("back-btn").attrs.get("aria-label"), "Back to Home");
    browser.back();
    await browserTurn();
    assert.equal(browser.hash, "#home");
    assert.equal(browser.scrollY, 160);
  }
});

test("A keyboard drill focuses the Goals done today KPI and Back restores its opener", async () => {
  const hash = "#analytics?range=today&target=goals-done";
  for (const mobile of [false, true]) {
    const browser = await previewFunctions(true, navigationFixture(), { hash: "#home", mobile });
    await browserTurn();
    const view = browser.element("view");
    const opener = () => view.querySelectorAll("a").find(({ href }) => href === hash);
    const destination = () => view.querySelectorAll("[data-drill-target]").find(({ dataset }) => dataset.drillTarget === "goals-done");
    const tile = opener();
    assert(tile);
    browser.click(tile);
    await browserTurn();
    assert.equal(browser.hash, hash);
    const target = destination();
    assert(target);
    assert.equal(target.dataset.drillHighlight, "true");
    assert.equal(target.getAttribute("tabindex"), "-1");
    assert.equal(browser.focused, target);

    if (mobile) browser.element("back-btn").events.get("click")?.();
    else browser.back();
    await browserTurn();
    assert.equal(browser.hash, "#home");
    assert.equal(browser.focused, opener());

    browser.click(browser.focused, 1);
    await browserTurn();
    const pointerTarget = destination();
    assert(pointerTarget);
    assert.equal(pointerTarget.dataset.drillHighlight, "true");
    assert.equal(pointerTarget.getAttribute("tabindex"), null);
    assert.notEqual(browser.focused, pointerTarget);
  }
});

test("A keyboard drill keeps focus on a control the user moves to while it loads", async () => {
  const browser = await previewFunctions(true, navigationFixture(), { hash: "#home" });
  await browserTurn();
  browser.navigate("#analytics?range=today&target=goals-done");
  const refresh = browser.element("refresh-view");
  refresh.focus();
  await browserTurn();
  const target = browser.element("view").querySelectorAll("[data-drill-target]").find(({ dataset }) => dataset.drillTarget === "goals-done");
  assert.equal(target?.dataset.drillHighlight, "true");
  assert.equal(browser.focused, refresh);
});

test("Phone details always lead to their parent from direct or alternate entry", async () => {
  const respond = navigationFixture();
  const home = await previewFunctions(true, respond, { hash: "#home", mobile: true });
  await browserTurn();
  for (const [hash, parent, label] of navigationDrills) {
    const direct = await previewFunctions(true, respond, { hash, mobile: true });
    home.navigate(hash);
    for (const browser of [direct, home]) {
      await browserTurn();
      const back = browser.element("back-btn");
      assert.equal(back.hidden, false, hash);
      assert.equal(back.attrs.get("aria-label"), `Back to ${label}`);
      assert.equal(back.textContent, `‹ ${label}`);
      back.events.get("click")?.();
      await browserTurn();
      assert.equal(browser.hash.split("?")[0], parent);
    }
    home.navigate("#home");
    await browserTurn();
  }
});

test("Desktop breadcrumb ancestors link to parents and current labels follow loaded titles", async () => {
  const browser = await previewFunctions(true, navigationFixture(), { hash: "#home" });
  await browserTurn();
  for (const [hash, parent, label] of navigationDrills) {
    browser.navigate(hash);
    await browserTurn();
    const trail = browser.element("breadcrumbs");
    const ancestors = trail.querySelectorAll("a");
    assert.equal(browser.element("back-btn").hidden, true, hash);
    const link = ancestors.at(-1);
    assert(link);
    assert.equal(link.href, parent);
    assert.equal(link.textContent, label);
    if (parent.startsWith("#adoption/")) assert.equal(ancestors[0]?.href, "#analytics");
    const current = trail.children.at(-1)?.textContent;
    assert.equal(current, browser.element("page-title").textContent);
    assert.notEqual(current, label);
    if (hash === "#lane/platform") assert.equal(current, "Platform");
    if (hash === "#decisions/decision/decision") assert.equal(current, "Approve cutover");
    browser.click(link);
    await browserTurn();
    assert.equal(browser.hash.split("?")[0], parent);
    assert.equal(browser.element("back-btn").hidden, true);
  }
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /<nav id="breadcrumbs" class="breadcrumbs" aria-label="Breadcrumb">/);
  assert.match(html, /id="crumb-current" class="crumb-current" aria-current="page"/);
  assert.match(html, /@media \(min-width: 721px\) \{\s*#back-btn, #inspector-back/s);
  assert.match(html, /\.topbar:has\(#back-btn:not\(\[hidden\]\)\) \.topbar-left \{[^}]*flex-direction: column/);
  assert.match(html, /\.topbar:has\(#back-btn:not\(\[hidden\]\)\) #page-title \{[^}]*white-space: normal/);
});

test("Control tab switches and desktop Settings sections replace history", async () => {
  const browser = await previewFunctions(true, navigationFixture(), { hash: "#home" });
  for (const [root, ...tabs] of [["#control", "#control/pairing", "#control/audit"],
    ["#settings", "#settings/appearance", "#settings/session"]]) {
    browser.navigate(root!);
    for (const tab of tabs) browser.navigate(tab);
    assert.equal(browser.historyLength, 2);
    browser.back();
    assert.equal(browser.hash, "#home");
  }
});

function pickPhoneMenu(root: PreviewTestElement, label: string, option: string) {
  const trigger = root.querySelectorAll("button").find((node) => node.getAttribute("aria-label") === label);
  assert(trigger, label);
  const menu = previewNodes(root).find(({ id }) => id === trigger.getAttribute("aria-controls"));
  assert(menu, label);
  assert.equal(menu.hidden, true);
  trigger.events.get("click")?.();
  assert.equal(menu.hidden, false);
  controlTestButton(menu, option).events.get("click")?.();
  assert.equal(menu.hidden, true);
  return trigger;
}

test("Phone headings fold the remaining route controls and selecting an option changes its view", async () => {
  const fixture = operationsFixture();
  const respond = navigationFixture();
  const { responses } = await v32Recording();
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/lanes") return [fixture.lane, { id: "qa-id", slug: "qa", name: "QA", status: "active" }];
    if (path === "/v1/semon/analytics") return responses["/v1/semon/analytics"];
    if (path.startsWith("/v1/checkpoints?")) return [{ id: "cp", kind: "status", summary: "Check preview", createdAt: fixture.occurredAt }];
    return respond(path);
  }, { hash: "#decisions", mobile: true });
  const view = browser.element("view");
  const title = browser.element("analytics-topbar-view");
  const actions = browser.element("analytics-topbar-controls");
  const go = async (hash: string) => { browser.navigate(hash); await browserTurn(); };
  await browserTurn();
  const folders = view.querySelector(".inbox-head")!;
  assert.deepEqual(folders.querySelectorAll("button").map(({ textContent }) => textContent), ["Pending", "Recent", "All"]);
  controlTestButton(folders, "Recent").events.get("click")?.();
  assert.equal(browser.hash, "#decisions?status=recent");
  assert.equal(controlTestButton(folders, "Recent").attrs.get("aria-pressed"), "true");

  await go("#lanes");
  assert.match(previewText(pickPhoneMenu(actions, "Lane filter", "All lanes")), /All lanes ▾/);
  const tasks = view.querySelector(".task-board")!;
  assert.equal(tasks.querySelector(".inline-header")?.children[0]?.textContent, "Tasks");
  assert.match(previewText(pickPhoneMenu(tasks, "Task filter", "Past ETA")), /Past ETA ▾/);

  await go("#lane/platform");
  pickPhoneMenu(view.querySelector(".lane-detail-tabs")!, "Lane detail", "Workers & Runs");
  assert.match(previewText(view), /Assigned Agents/);
  assert.equal(view.querySelector(".lane-detail-head")?.querySelector("button"), undefined);
  assert.equal(view.querySelector(".fleet-worker")?.disabled, false);
  const checkpoint = view.querySelector(".lane-feed")!;
  pickPhoneMenu(checkpoint, "Checkpoint filter", "Shipped");
  assert.match(previewText(checkpoint), /No checkpoints match this filter/);

  await go("#system");
  const sectionPicker = title.querySelector(".analytics-picker-btn")!;
  sectionPicker.events.get("click")?.();
  const section = title.querySelectorAll("button").find((item) => item.children[0]?.textContent === "Digest");
  assert(section);
  section.events.get("click")?.();
  const digest = view.querySelectorAll(".system-panel")[3]!;
  assert.equal(digest.hidden, false);
  pickPhoneMenu(digest, "Digest window", "weekly");
  await browserTurn();
  assert.match(previewText(digest), /Weekly digest/);
  await controlTestButton(digest, "Copy").events.get("click")?.();
  assert.match(browser.clipboard.at(-1) ?? "", /^# Digest weekly/);

  await go("#orchestration");
  assert.equal(controlTestButton(view, "Start work").disabled, false);
  const filters = view.querySelector(".filter-header")!;
  const filter = controlTestButton(filters, "Filter ▾");
  assert.equal(filter.getAttribute("aria-expanded"), "false");
  filter.events.get("click")?.();
  assert.equal(filter.getAttribute("aria-expanded"), "true");
  controlTestButton(filters, "Orca").events.get("click")?.();
  assert.match(previewText(view), /No Orca sessions connected/);

  await go("#control");
  const live = view.querySelector(".control-live")!;
  const liveFilter = controlTestButton(live, "Filter ▾");
  liveFilter.events.get("click")?.();
  assert.equal(liveFilter.getAttribute("aria-expanded"), "true");
  const orca = controlTestButton(live, "Orca");
  orca.events.get("click")?.();
  assert.equal(orca.getAttribute("aria-pressed"), "true");
  pickPhoneMenu(title, "Control views", "Audit Trail");
  assert.equal(browser.hash, "#control/audit");

  await go("#lanes/topology/platform");
  assert.equal(actions.querySelector(".topology-phone-select"), undefined);
  assert.equal(actions.querySelector("select"), undefined);
  const topology = view.querySelector(".fleet-topology");
  assert(topology);
  const picker = topology.querySelector(".fleet-picker");
  assert(picker);
  const lane = picker.querySelector("select");
  assert(lane);
  assert.equal(topology.querySelectorAll("select").length, 1);
  assert.equal(lane.getAttribute("aria-label"), "Lane");
  assert.equal(browser.element("page-title").textContent, "Lane Topology");
  assert.equal(lane.value, "platform");
  lane.value = "qa";
  lane.events.get("change")?.();
  assert.equal(browser.hash, "#lanes/topology?lane=qa");

  await go("#factory");
  pickPhoneMenu(actions, "Factory time range", "14d");
  await browserTurn();
  assert(browser.calls.some(({ path }) => path.startsWith("/v1/factory?range=14d")));
  assert(view.querySelector(".factory-activity-head"));

  await go("#adoption/product");
  pickPhoneMenu(title, "Adoption data", "Blog Views");
  assert.equal(browser.hash, "#adoption/page");
});

test("Duhem #6 keeps the lane filter, detail tab and scroll on Back and reopen", async () => {
  const browser = await previewFunctions(true, operationsFixture().responseFor, { hash: "#lanes", mobile: true });
  await browserTurn();
  const view = browser.element("view");
  const back = browser.element("back-btn");
  pickPhoneMenu(browser.element("analytics-topbar-controls"), "Lane filter", "All lanes");
  const card = () => view.querySelector(".fleet-card")!;
  browser.scrollTo(275);
  browser.click(card());
  await browserTurn();
  pickPhoneMenu(view.querySelector(".lane-detail-tabs")!, "Lane detail", "Workers & Runs");
  browser.scrollTo(108);
  browser.back();
  await browserTurn();
  assert.equal(browser.hash, "#lanes?filter=all");
  assert.equal(browser.scrollY, 275);
  assert.match(previewText(browser.element("analytics-topbar-controls")), /All lanes ▾/);
  browser.click(card());
  await browserTurn();
  assert.equal(browser.scrollY, 108);
  assert.match(previewText(view.querySelector(".lane-detail-tabs")!), /Workers & Runs ▾/);
  back.events.get("click")?.();
  await browserTurn();
  assert.equal(browser.hash, "#lanes?filter=all");
  assert.equal(browser.scrollY, 275);
  assert.match(previewText(browser.element("analytics-topbar-controls")), /All lanes ▾/);
});

test("Surface filters restore from storage, honor the URL, and reset without adding history", async () => {
  const storage = new Map([["ostrom-filter-v1:lanes", "filter=blocked&tasks=late"]]);
  const { responseFor } = operationsFixture();
  const fromStorage = await previewFunctions(true, responseFor, { hash: "#lanes", mobile: true, storage });
  await browserTurn();
  assert.equal(fromStorage.hash, "#lanes?filter=blocked&tasks=late");
  const browser = await previewFunctions(true, responseFor, { hash: "#lanes?filter=all", mobile: true, storage });
  await browserTurn();
  const controls = browser.element("analytics-topbar-controls");
  assert.equal(storage.get("ostrom-filter-v1:lanes"), "filter=all");
  assert.match(previewText(controls), /All lanes/);
  const reset = controls.querySelectorAll("button").find((node) =>
    node.textContent === "Clear" && node.getAttribute("role") === "menuitem" && !node.hidden);
  assert(reset);
  const historyLength = browser.historyLength;
  reset.events.get("click")?.();
  await browserTurn();
  assert.equal(browser.hash, "#lanes");
  assert.equal(storage.has("ostrom-filter-v1:lanes"), false);
  assert.equal(browser.historyLength, historyLength);
  assert.equal(reset.hidden, true);
  assert.equal(controls.querySelector(".clear-filters")?.hidden, true);
  browser.navigate("#decisions?status=recent&lane=platform");
  await browserTurn();
  assert.equal(storage.get("ostrom-filter-v1:decisions"), "status=recent&lane=platform");
  browser.navigate("#lanes");
  browser.navigate("#decisions");
  await browserTurn();
  assert.equal(browser.hash, "#decisions?status=recent&lane=platform");
});

test("Filter edits keep path tabs out of the query and restore their titles", async () => {
  const { responseFor } = operationsFixture();
  const browser = await previewFunctions(true, responseFor, { hash: "#analytics/cost?range=today&tab=cost" });
  await browserTurn();
  controlTestButton(browser.element("view"), "30d").events.get("click")?.();
  assert.equal(browser.hash, "#analytics/cost?range=30d");
  assert.equal(browser.functions.titleFor("#adoption?tab=post"), "Published Posts");
});

test("An absent drill target reports resolution until the next navigation", async () => {
  const hash = "#system?target=source:resolved-example";
  const browser = await previewFunctions(true, operationsFixture().responseFor, { hash });
  await browserTurn();
  const view = browser.element("view");
  assert.equal(view.querySelector(".drill-notice")?.textContent, "This item was resolved");
  browser.navigate("#home");
  await browserTurn();
  assert.equal(view.querySelector(".drill-notice"), undefined);
  browser.navigate(hash);
  await browserTurn();
  const notice = view.querySelector(".drill-notice");
  assert.equal(notice?.getAttribute("role"), "status");
  assert.equal(notice?.getAttribute("tabindex"), "-1");
  assert.equal(browser.focused, notice);
});

test("Duhem #7 browser Back and Close dismiss the alert sheet before leaving Home", async () => {
  const browser = await previewFunctions(true, operationsFixture().responseFor, { hash: "#home", mobile: true });
  await browserTurn();
  const view = browser.element("view");
  const back = browser.element("back-btn");
  const disclosure = () => view.querySelector(".pulse-problems-btn")!;
  const sheet = browser.element("pulse-alert-sheet");
  disclosure().events.get("click")?.();
  const scroll = 210;
  const title = view.querySelector(".pulse-decision-title")!;
  browser.scrollTo(scroll);
  browser.click(title);
  await browserTurn();
  browser.back();
  await browserTurn();
  assert.equal(browser.scrollY, scroll);
  assert.equal(disclosure().attrs.get("aria-expanded"), "true");

  for (const close of [browser.back, browser.element("pulse-alert-close").events.get("click")!]) {
    view.querySelector(".pulse-row")?.events.get("click")?.();
    assert.equal(sheet.open, true);
    assert.equal(browser.historyLength, 2);
    close();
    assert.equal(sheet.open, false);
    assert.equal(browser.hash, "#home");
    assert.equal(disclosure().attrs.get("aria-expanded"), "true");
    assert.equal(browser.scrollY, scroll);
    assert.equal(back.hidden, true);
  }
  browser.forward();
  assert.equal(sheet.open, true);
  browser.element("pulse-alert-close").events.get("click")?.();
  const decision = view.querySelector(".pulse-decision-title")!;
  browser.click(decision);
  await browserTurn();
  browser.back();
  await browserTurn();
  assert.equal(browser.hash, "#home");
  assert.equal(sheet.open, false);
});

test("Duhem #9 preview pins opaque mobile chrome and reserves the iOS safe areas", async () => {
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1]?.replace(/\/\*[\s\S]*?\*\//g, "") ?? "";
  assert.match(css, /\.mobile-bar \.nav-btn \{[^}]*display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;[^}]*height: 48px; min-height: 48px; padding: 4px 2px/);
  assert.match(css, /\.mobile-bar \.icon \{ width: 20px; height: 20px \}/);
  assert.match(css, /\.mobile-bar \.mobile-tab-label \{ font-size: 13px;/);
  assert.match(html, /<main id="view"[^>]*><\/main>\s*<\/div>\s*<\/div>\s*<nav id="mobile-nav"[^>]*><\/nav>\s*<div id="more-popover"[^>]*><\/div>\s*<dialog id="palette"/);
  assert.match(css, /html, body \{ min-height: 100dvh \}/);
  assert.match(css, /\.mobile-bar \{[^}]*bottom: 0; z-index: 6; width: 100%[^}]*height: auto; min-height: 0;\s*padding: 4px max\(12px, env\(safe-area-inset-right, 0px\)\) calc\(4px \+ var\(--tabbar-inset\)\) max\(12px, env\(safe-area-inset-left, 0px\)\);/);
  assert.doesNotMatch(css, /\.mobile-bar \{[^}]*transform:/);
  assert.match(css, /--tabbar: 56px/);
  assert.match(css, /@media \(width < 1024px\) \{\s*:root \{ --tabbar-inset: env\(safe-area-inset-bottom, 0px\) \}\s*:root\[data-qa-tabbar-cap="14"\] \{ --tabbar-inset: min\(env\(safe-area-inset-bottom, 0px\), 14px\) \}/);
  assert.match(css, /\.view \{ padding: 16px calc\(14px \+ env\(safe-area-inset-right\)\)/);
  assert.match(css, /#more-popover:not\(\[hidden\]\) \{[^}]*bottom: calc\(var\(--tabbar\) \+ var\(--tabbar-inset\) \+ 8px\)/);
  assert.match(css, /\.toast \{[^}]*bottom: calc\(var\(--tabbar\) \+ var\(--tabbar-inset\) \+ 12px\)/);
  assert.match(css, /\.sync-line \{[^}]*position: absolute; left: 0; right: 0; bottom: 0; height: 2px/);
  assert.match(css, /transition: opacity 200ms ease-out/);
  assert.match(css, /@keyframes sync-sweep \{\s*from \{ transform: translateX\(-100%\) \}\s*to \{ transform: translateX\(350%\) \}/);
  assert.match(css, /\.sync-line\[hidden\] \{ display: none \}/);
  assert.doesNotMatch(css, /\.sync-line \{[^}]*display: none/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.sync-line \{[^}]*background:[^}]*\}\s*\.sync-line::before \{ display: none/);
  assert.match(css, /\.circle-btn, \.icon-btn \{[^}]*width: 44px; height: 44px/);
  assert.match(css, /\.circle-btn::before, \.icon-btn::before \{[^}]*inset: 5px[^}]*border: 1px solid var\(--glass-line\); background-color: var\(--control-glass\)/);
  assert.match(css, /--control-glass: light-dark\(rgba\(120, 120, 128, \.16\), rgba\(120, 120, 128, \.24\)\)/);
  assert.match(css, /--glass-line: light-dark\(rgba\(0, 0, 0, \.08\), rgba\(255, 255, 255, \.14\)\)/);
  assert.match(css, /\.topbar \{[^}]*background: var\(--canvas\); border-bottom: none/);
  assert.match(css, /\.mobile-bar \{[^}]*background: var\(--surface\)/);
  assert.match(css, /\.topbar \{[^}]*position: fixed; top: 0; left: 0; right: 0; z-index: 10; background: var\(--canvas\);[^}]*transform: translate3d\(0, 0, 0\)/);
  assert.doesNotMatch(css, /\.(?:topbar|mobile-bar) \{[^}]*backdrop-filter/);
  assert.match(html, /"stroke-width": name === "back" \? "1\.5"/);
  assert.doesNotMatch(css, /(?:^|\n)\s*(?:html|body|#app)\s*\{[^}]*backdrop-filter/);
  assert.match(css, /\.app > div \{[^}]*--topbar-height: calc\(env\(safe-area-inset-top, 0px\) \+ var\(--topbar-content-height\) \+ 12px\);\s*padding-top: var\(--topbar-height\)/);
  assert.match(css, /#page-title \{ font-size: 18px; line-height: 1\.15; font-weight: 700 \}/);
  assert.match(css, /\.topbar:has\(#back-btn:not\(\[hidden\]\)\) #page-title \{[^}]*overflow: visible; white-space: normal/);
  assert.match(css, /\.page-title \{[^}]*text-overflow: ellipsis; white-space: nowrap/);
  assert.match(css, /\.brand-mark \{ width: 22px; height: 22px/);
  assert.match(html, /<div class="topbar-left">[\s\S]*?<svg class="brand-mark"[\s\S]*?<h1 id="page-title"/);
  const header = html.match(/<header class="topbar">([\s\S]*?)<\/header>/)?.[1] ?? "";
  assert.match(header, /class="topbar-title-group"[^]*?id="page-title"[^]*?id="snapshot-age"[^>]+href="#system\?tab=hosts&target=freshness"/);
  assert.match(css, /\.topbar-title-group \{[^}]*flex-direction: row;[^}]*gap: 8px/);
  assert.match(css, /\.topbar:has\(\.system-picker\) #snapshot-age \{ flex: 0 0 auto \}[^]*?\.topbar:has\(\.system-picker\) \.analytics-topbar-controls:not\(:has\(> :not\(\[hidden\]\)\)\) \{ display: none \}/);
  assert.match(header, /class="snapshot-actions"[^]*?id="rail-toggle"[^]*?id="refresh-view"[^]*?id="hosts"[^]*?id="cmd-open"/);
  assert.match(header, /id="sync-line"[^>]+data-active="false" aria-hidden="true" hidden>/);
  assert.doesNotMatch(html, /class="snapshot-tools"/);
  // Segmented labels such as Reminders break between words, never mid-word.
  assert.match(css, /\.seg button, \.subtabs a, \.subtabs button \{[^}]*overflow-wrap: normal/);
  assert.match(css, /\.fleet-sheet-tabs\.seg \{ flex-wrap: nowrap \}/);
  assert.match(css, /\.fleet-sheet-tabs\.seg > button \{ white-space: nowrap \}/);
  assert.match(css, /@media \(width <= 390px\) \{[^}]*\.fleet-sheet-tabs\.seg > button \{ padding-inline: 6px/);
  assert.match(css, /:focus \{ outline: none \}/);
  assert.match(css, /html\[data-input-modality="keyboard"\] :focus-visible \{ outline: 2px solid var\(--contrast\); outline-offset: 2px \}/);
  assert.match(css, /\.fleet-sheet \.close-btn:focus-visible::before \{ border-color: transparent \}/);
  assert.match(html, /id="fleet-sheet-heading" tabindex="-1" autofocus/);
  assert.doesNotMatch(html, /id="fleet-sheet-close"[^>]*autofocus/);
  // The palette can be closed by touch, where there is no Esc key.
  assert.match(html, /<button id="cmd-close" class="circle-btn close-btn cmd-close" type="button" aria-label="Close command palette">×<\/button>/);
  assert.match(html, /byId\("cmd-close"\)\.addEventListener\("click", \(\) => palette\.close\(\)\)/);
});

interface PreviewTestElement {
  tag: string;
  tagName: string;
  nodeType: 1;
  readonly parentElement: PreviewTestElement | undefined;
  attrs: Map<string, string>;
  children: PreviewTestElement[];
  events: Map<string, () => void>;
  dataset: Record<string, string>;
  style: { setProperty(): void; position?: string; top?: string; transform?: string; transition?: string };
  classList: { toggle(name: string, force?: boolean): boolean; contains(name: string): boolean; add(...names: string[]): void; remove(): void };
  textContent: string;
  title?: string;
  id?: string;
  tabIndex?: number;
  href?: string;
  rel?: string;
  target?: string;
  value: string | number;
  defaultValue?: string | number;
  type?: string;
  min?: number | string;
  max?: number | string;
  step?: string;
  open?: boolean;
  onclose?: () => void;
  disabled?: boolean;
  className: string;
  hidden: boolean;
  isConnected: boolean;
  append(...nodes: PreviewTestElement[]): void;
  prepend(...nodes: PreviewTestElement[]): void;
  replaceChildren(...nodes: PreviewTestElement[]): void;
  before(node: PreviewTestElement): void;
  remove(): void;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { left: number; width: number };
  contains(node: PreviewTestElement): boolean;
  closest(selector: string): PreviewTestElement | undefined;
  querySelector(tag: string): PreviewTestElement | undefined;
  querySelectorAll(tag: string): PreviewTestElement[];
  focus(): void;
  blur(): void;
  showModal(): void;
  close(): void;
  addEventListener(event: string, handler: () => void): void;
}

const previewParents = new WeakMap<PreviewTestElement, PreviewTestElement>();

function mockPreviewElement(tag: string): PreviewTestElement {
  const attrs = new Map<string, string>();
  const children: PreviewTestElement[] = [];
  const events = new Map<string, () => void>();
  const element: PreviewTestElement = {
    tag, tagName: tag.toUpperCase(), nodeType: 1, attrs, children, events, dataset: {}, style: { setProperty() {} },
    get parentElement() { return previewParents.get(this); },
    classList: {
      toggle(name, force): boolean {
        const classes = new Set(element.className.split(/\s+/).filter(Boolean));
        const enabled = force ?? !classes.has(name);
        if (enabled) classes.add(name);
        else classes.delete(name);
        element.className = [...classes].join(" ");
        return enabled;
      },
      contains(name): boolean { return element.className.split(/\s+/).includes(name); },
      add(...names) {
        for (const name of names) element.classList.toggle(name, true);
      },
      remove() {},
    },
    textContent: "", value: "", className: "", hidden: false, isConnected: true,
    get tabIndex() {
      if (attrs.has("tabindex")) return Number(attrs.get("tabindex"));
      const focusable = ["button", "input", "select", "textarea"].includes(tag) || (tag === "a" && this.getAttribute("href") !== null);
      return focusable ? 0 : -1;
    },
    set tabIndex(value) { attrs.set("tabindex", String(value)); },
    ...(["input", "textarea"].includes(tag) ? { defaultValue: "" } : {}),
    ...(tag === "button" ? { disabled: false } : {}),
    append(...nodes) {
      for (const node of nodes) {
        node.remove();
        previewParents.set(node, this);
      }
      children.push(...nodes);
    },
    prepend(...nodes) {
      for (const node of nodes) {
        node.remove();
        previewParents.set(node, this);
      }
      children.unshift(...nodes);
    },
    replaceChildren(...nodes) {
      for (const child of children) previewParents.delete(child);
      children.length = 0;
      this.append(...nodes);
    },
    before(node) {
      const parent = previewParents.get(this);
      if (!parent) return;
      node.remove();
      parent.children.splice(parent.children.indexOf(this), 0, node);
      previewParents.set(node, parent);
    },
    remove() {
      const parent = previewParents.get(this);
      if (!parent) return;
      parent.children.splice(parent.children.indexOf(this), 1);
      previewParents.delete(this);
    },
    setAttribute(name: string, value: string) { attrs.set(name, value); },
    removeAttribute(name: string) { attrs.delete(name); },
    getAttribute(name) { return attrs.get(name) ?? (name === "href" ? this.href ?? null : null); },
    getBoundingClientRect() { return { left: 0, width: 360 }; },
    contains(node) { return previewNodes(this).includes(node); },
    closest(selector) {
      const matches = selector === "[hidden]" ? this.hidden : selector.split(", ").includes(tag);
      return matches ? this : this.parentElement?.closest(selector);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0]; },
    querySelectorAll(selector) {
      const selectors = selector.split(", ");
      return children.flatMap(previewNodes).filter((node) => selectors.some((selector) => selector === ".card-freshness[data-observed-at]"
        ? node.className.split(" ").includes("card-freshness") && "observedAt" in node.dataset
        : selector === "[data-drill-target]" ? "drillTarget" in node.dataset
        : selector === "time[data-at]" ? node.tag === "time" && "at" in node.dataset
        : selector.startsWith(".") ? (node.attrs.get("class") ?? node.className).split(" ").includes(selector.slice(1)) : node.tag === selector));
    },
    focus() {},
    blur() {},
    showModal() { this.open = true; },
    close() {
      if (!this.open) return;
      this.open = false;
      this.onclose?.();
    },
    addEventListener(event: string, handler: () => void) { events.set(event, handler); },
  };
  return element;
}

test("owner cards show full recommendations, safe evidence, options and reply controls", async () => {
  const { functions } = await previewFunctions(true);
  const decision = { ...decisionInput, id: "decision-options", status: "pending", createdAt: new Date().toISOString(),
    recommendation: "Approve all 4 pairs after the completed review, with the detailed release conditions attached.",
    options: ["Request revisions", { label: "Approve all 4 pairs", recommended: true, description: "Ship now" }, "Defer deadline"],
    evidence: { Due: "Friday", PR: "https://github.com/example/repo/pull/1", unsafe: "javascript:alert(1)" },
  };
  const choices: { label: string; recommended: boolean }[] = functions.decisionChoices(decision);
  assert.deepEqual(Array.from(choices, ({ label }) => label), ["Approve all 4 pairs", "Request revisions", "Defer deadline"]);
  assert.equal(choices[0]?.recommended, true);
  const [, recommendation, details]: PreviewTestElement[] = functions.decisionContent(decision, "Release");
  const card = mockPreviewElement("article");
  card.append(recommendation!, details!, functions.decisionControls(decision, () => {}));
  assert.match(previewText(card), /detailed release conditions attached/);
  assert.match(previewText(card), /Due:\s+Friday/);
  const links = card.querySelectorAll("a");
  assert(links.some(({ href, attrs }) => href === decision.evidence.PR && attrs.get("rel") === "noopener noreferrer"));
  assert(!links.some(({ href }) => href?.startsWith("javascript:")));
  const labels = card.querySelectorAll("button").map(({ textContent }) => textContent);
  assert.deepEqual(labels, ["Approve all 4 pairs", "Request revisions", "Defer deadline", "Reply…", "Defer"]);
  assert.doesNotMatch(labels.join(" "), /Retract|Reject/);
  const fallback: PreviewTestElement = functions.decisionControls({ ...decision, options: [] }, () => {});
  assert.deepEqual(fallback.querySelectorAll("button").map(({ textContent }) => textContent),
    ["Approve", "Reject", "Reply…", "Defer"]);
  const delivered = { ...decision, status: "approved", ownerDeliveryStatus: "delivered" };
  assert.equal(previewText(functions.decisionControls(delivered, () => {})), "Approved · Delivered");
  assert.equal(previewText(functions.decisionControls(delivered, () => {}, "Chief of Staff")), "Approved · Delivered to Chief of Staff");
  for (const evidence of [undefined, null, {}, []]) {
    assert.equal(functions.decisionEvidence(evidence), null);
    const empty = { ...decision, evidence };
    const [, , details]: PreviewTestElement[] = functions.decisionContent(empty, "Release");
    assert(details);
    assert.equal(details.querySelector(".decision-evidence"), undefined);
    assert.match(previewText(details), /Options/);
  }
});

test("Duhem #8 decisions disclose evidence separately from Opened and Due timestamps", async () => {
  class FixtureDate extends Date {
    static override now() { return Date.parse("2026-12-02T04:36:00Z"); }
  }
  const { functions } = await previewFunctions(true, undefined, { globals: { Date: FixtureDate } });
  const decision = {
    ...decisionInput, status: "pending", requestedBy: "rOuTeR Lane",
    createdAt: "2026-12-02T09:36:00+08:00",
    evidence: JSON.stringify([
      "CI passed on three runs",
      { changeId: 812, review: "https://github.com/example/router/pull/812", trace: "javascript:alert(1)" },
      { ok: true },
    ]),
    options: JSON.stringify([
      { label: "Merge now", value: "approve", description: "Ship the validated patch", recommended: true },
      { title: "Defer", tradeoff: "Keeps the flaky check in place" },
      "Ask for a follow-up",
      { value: "Hold" },
    ]),
  };
  decision.evidence = JSON.stringify({ source: "fixture-thread:12", note: "CI passed on three runs",
    review: "https://github.com/example/router/pull/812", trace: "javascript:alert(1)" });
  const [heading, , details]: PreviewTestElement[] = functions.decisionContent({
    ...decision, expiresAt: "2026-12-03T01:36:00Z",
  }, "Router");
  assert(heading && details);
  const metadata = details.querySelector("dl")!;
  const labels = metadata.children.filter(({ tag }) => tag === "dt").map(({ textContent }) => textContent);
  assert.deepEqual(Array.from(labels), ["Lane", "Category", "Options"]);
  const times = heading.querySelector("details");
  assert(times);
  assert.match(previewText(times.querySelector("summary")!), /Opened 3h ago · Due 2026-12-03 01:36 UTC/);
  assert.equal(previewText(times.children[1]!), "Opened 2026-12-02 01:36 UTC");
  const evidence = details.querySelector(".decision-evidence");
  assert(evidence && !evidence.open);
  assert.equal(evidence.querySelector("summary")?.textContent, "Evidence & references");
  assert.match(previewText(evidence), /Source:.*fixture-thread:12.*CI passed on three runs/);
  assert.doesNotMatch(previewText(metadata), /fixture-thread|CI passed/);
  const text = previewText(metadata).replace(/\s+/g, " ");
  for (const value of ["Merge now", "Recommended", "Ship the validated patch", "Defer", "Keeps the flaky check in place",
    "Ask for a follow-up", "Hold"]) assert(text.includes(value), value);
  const links = evidence.querySelectorAll("a");
  assert.equal(links.length, 1);
  assert.equal(links[0]?.href, "https://github.com/example/router/pull/812");
  assert.equal(links[0]?.getAttribute("rel"), "noopener noreferrer");

  const [, , other]: PreviewTestElement[] = functions.decisionContent({
    ...decision, requestedBy: "Release manager", authority: "chief_pm", createdAt: "2026-12-01T04:36:00Z",
    evidence: { note: "Reviewed" }, options: ["Approve", "Defer"],
  }, "Router");
  assert.ok(other);
  const otherText = previewText(other).replace(/\s+/g, " ");
  assert.match(otherText, /Requested by Release manager.*Authority chief pm.*Options Approve Defer.*Evidence & references Note: Reviewed/);
  assert.doesNotMatch(otherText, /[{}\[\]"]/);
});

test("Lane goal renders plan steps with arbitrary fields as readable text", async () => {
  const { functions } = await previewFunctions(true);
  const [goal, next]: PreviewTestElement[] = functions.laneGoalContent({
    statement: "Ship the follow-up", weekStart: "2026-11-30", weeklyPlan: { steps: [{ expectedChecks: 4 }, "Confirm with release"] },
  }, {});
  assert(goal && next);
  const evidence = next.querySelector("details");
  assert(evidence);
  assert(!evidence.open);
  assert.match(previewText(evidence), /Expected Checks: 4/);
  const text = previewText(goal);
  assert.match(text, /Confirm with release/);
  assert.doesNotMatch(text, /[{}\[\]"]/);
});

test("Decisions and Decision detail require two steps for approve and defer without owner retract", async () => {
  for (const view of ["#decisions", "#decisions/decision/fixture-decision"]) {
    for (const [action, label, confirmLabel, outcome] of [
      ["approve", "Approve", "Confirm answer", "approved"], ["defer", "Defer", "Confirm defer", "deferred"],
    ] as const) {
      const fixture = operationsFixture();
      let decision = { ...decisionInput, id: "fixture-decision", status: "pending",
        createdAt: fixture.occurredAt, decidedAt: null as string | null, ownerDeliveryStatus: undefined as string | undefined };
      const resolve = `/v1/m4/decisions/${decision.id}/resolve`;
      const browser = await previewFunctions(true, (path) => {
        if (path.startsWith("/v1/decisions?")) return [decision];
        if (path === "/v1/m4/confirmations") return { confirmationToken: "fixture-confirmation" };
        if (path === resolve) return decision = { ...decision, status: outcome,
          decidedAt: fixture.occurredAt, ownerDeliveryStatus: "pending_retry" };
        return fixture.responseFor(path);
      }, { hash: view });
      await browserTurn();
      const target = browser.element("view");
      const click = async (name: string) => {
        const handler = previewNodes(target).find((node) => node.tag === "button" && node.textContent === name)?.events.get("click");
        assert(handler, name);
        await handler();
        await browserTurn();
      };
      const writes = () => browser.calls.filter(({ options }) => options.method === "POST");
      assert.equal(target.querySelector("textarea"), undefined);
      assert(controlTestButton(target, "Reply…"));
      await click(label);
      assert.deepEqual(writes().map(({ path }) => path), ["/v1/m4/confirmations"]);
      assert.match(previewText(target), /Confirm within 2 minutes/);
      await click("Cancel");
      assert.equal(writes().length, 1);
      await click(label);
      const note = target.querySelector("textarea");
      assert(note);
      note.value = "Reviewed the fixture";
      await click(confirmLabel);
      assert.match(previewText(target), /Delivery pending retry/);
      assert.deepEqual(writes().map(({ path }) => path), ["/v1/m4/confirmations", "/v1/m4/confirmations", resolve]);
      assert(!previewNodes(target).some(({ tag, textContent }) => tag === "button" && textContent === "Retract"));
      const issue = ["/v1/m4/confirmations", { action: `decision_${action}`, decisionId: decision.id }];
      assert.deepEqual(writes().map(({ path, options }) => [path, JSON.parse(String(options.body))]), [
        issue, issue, [resolve, { action, confirmationToken: "fixture-confirmation", note: note.value }],
      ]);
      for (const { options } of writes()) {
        assert.equal(options.redirect, "manual");
        assert.equal(options.referrerPolicy, "same-origin");
        const headers = new Headers(options.headers);
        assert.equal(headers.get("content-type"), "application/json");
        assert.equal(headers.get("x-ostrom-decision"), "1");
        assert.equal(headers.get("authorization"), null);
      }
    }
  }
});

test("decision options, typed replies, and fallback rejection send the expected resolution", async () => {
  for (const [label, action, answer, confirmLabel] of [
    ["Ship now", "approve", "Ship now (Recommended)", "Confirm answer"],
    ["Send reply", "approve", "Please send the details.", "Confirm answer"],
    ["Reject", "reject", null, "Confirm rejection"],
  ] as const) {
    const fixture = operationsFixture();
    let decision = { ...decisionInput, id: "fixture-decision", status: "pending", createdAt: fixture.occurredAt,
      recommendation: decisionInput.recommendation as string, options: label === "Reject" ? [] : ["Wait", "Ship now (Recommended)"] };
    const resolve = `/v1/m4/decisions/${decision.id}/resolve`;
    const browser = await previewFunctions(true, (path) => {
      if (path.startsWith("/v1/decisions?")) return [decision];
      if (path === "/v1/m4/confirmations") return { confirmationToken: "fixture-confirmation" };
      if (path === resolve) return { ...decision, status: action === "reject" ? "rejected" : "approved" };
      return fixture.responseFor(path);
    }, { hash: "#decisions/decision/fixture-decision" });
    await browserTurn();

    const view = browser.element("view");
    const click = async (name: string) => {
      const button = controlTestButton(view, name);
      assert(!button.disabled, name);
      const handler = button.events.get("click");
      assert(handler, name);
      await handler();
      await browserTurn();
    };
    if (label === "Ship now") assert.equal(previewText(controlTestButton(view, label)), "Ship now Recommended");
    await click("Reply…");
    const form = view.querySelector(".decision-reply");
    const input = form?.querySelector("textarea");
    assert(input);
    const send = controlTestButton(view, "Send reply");
    const onInput = input.events.get("input");
    assert(onInput);
    assert.equal(send.disabled, true);
    input.value = "  \n ";
    onInput();
    assert.equal(send.disabled, true);
    input.value = label === "Send reply" ? `  ${answer}  ` : "Unsent draft";
    onInput();
    assert.equal(send.disabled, false);
    if (label === "Send reply") {
      decision = { ...decision, recommendation: "Updated by polling" };
      const poll = browser.timers.get(30_000);
      assert(poll);
      const reads = browser.calls.filter(({ path }) => path.startsWith("/v1/decisions?")).length;
      poll();
      await browserTurn();
      assert(browser.calls.filter(({ path }) => path.startsWith("/v1/decisions?")).length > reads);
      assert.equal(view.querySelector(".decision-reply")?.querySelector("textarea"), input);
      assert.equal(input.value, `  ${answer}  `);
    }
    assert.deepEqual(controlTestPosts(browser), []);
    await click(label);
    assert.equal(view.querySelector(".decision-reply"), undefined);
    const panel = view.querySelector(".confirm-strip");
    const note = panel?.querySelector("textarea");
    assert(panel && note);
    assert.equal(note.attrs.get("aria-label"), "Optional note");
    assert.equal(note.value, "");
    if (answer) assert(panel.children.some(({ textContent }) => textContent === `Answer: ${answer}`));
    const challenge = ["/v1/m4/confirmations", { action: `decision_${action}`, decisionId: decision.id }];
    assert.deepEqual(controlTestPosts(browser), [challenge]);
    await click(confirmLabel);
    assert.deepEqual(controlTestPosts(browser), [
      challenge, [resolve, { action, confirmationToken: "fixture-confirmation", ...(answer ? { answer } : {}) }],
    ]);
  }
});

async function clickDecisionButton(root: PreviewTestElement, label: string): Promise<void> {
  const button = controlTestButton(root, label);
  assert(!button.disabled, label);
  const click = button.events.get("click");
  assert(click, label);
  await click();
}

function assertDecisionControlsRestored(controls: PreviewTestElement, panel: PreviewTestElement): void {
  assert.equal(panel.hidden, true);
  assert.equal(controls.hidden, false);
  for (const button of controls.querySelectorAll("button")) assert.equal(button.disabled, false, button.textContent);
}

test("Decision confirmation replaces its options in place and restores them on cancel or expiry", async () => {
  const fixture = operationsFixture();
  const decision = { ...decisionInput, id: "decision", status: "pending", createdAt: fixture.occurredAt,
    options: ["Ship now", "Wait"] };
  const browser = await previewFunctions(true, (path) => {
    if (path.startsWith("/v1/decisions?")) return [decision];
    if (path === "/v1/m4/confirmations") return { confirmationToken: "fixture-confirmation" };
    return fixture.responseFor(path);
  }, { hash: "#decisions/decision/decision", mobile: true });
  await browserTurn();

  const card = browser.element("view").querySelector(".decision-controls");
  assert(card);
  const controls = card.querySelector(".acts");
  const panel = card.querySelector(".confirm-strip");
  assert(controls && panel);
  await clickDecisionButton(card, "Ship now");
  assert.equal(controls.hidden, true);
  assert.equal(panel.hidden, false);
  assert(!previewText(panel).includes(decision.title));
  assert(!previewText(panel).includes(decision.recommendation));
  assert(panel.children.some(({ textContent }) => textContent === "Answer: Ship now"));
  assert.equal(browser.focused, controlTestButton(panel, "Confirm answer"));
  assert(browser.timers.has(120_000));

  await clickDecisionButton(panel, "Cancel");
  assertDecisionControlsRestored(controls, panel);
  assert.equal(browser.focused, controlTestButton(controls, "Ship now"));
  assert(!browser.timers.has(120_000));

  await clickDecisionButton(card, "Wait");
  const expire = browser.timers.get(120_000);
  assert(expire);
  expire();
  assertDecisionControlsRestored(controls, panel);
  const alert = card.querySelector(".decision-error");
  assert.equal(alert?.getAttribute("role"), "alert");
  assert.equal(alert?.textContent, "Confirmation expired. Tap an option to try again.");
});

test("decision write failures surface actionable errors and allow retry", async (t) => {
  const challenge = "/v1/m4/confirmations";
  const resolve = "/v1/m4/decisions/decision/resolve";
  const timeoutMessage = "Request timed out. Check your connection and try again.";
  const networkMessage = "Could not reach the platform. Try again.";
  for (const [path, failure, message] of [
    [challenge, "network", networkMessage],
    [challenge, "TimeoutError", timeoutMessage],
    [challenge, 500, "Platform returned HTTP 500."],
    [resolve, "network", networkMessage],
    [resolve, "TimeoutError", timeoutMessage],
    [resolve, 409, "This decision changed. Refresh to see its current status."],
    [resolve, 410, "Confirmation expired on the platform."],
  ] as const) {
    await t.test(`${path} (${failure})`, async () => {
      const fixture = operationsFixture();
      const decision = { ...decisionInput, id: "decision", status: "pending", createdAt: fixture.occurredAt,
        options: ["Ship now", "Wait"] };
      let failOnce: boolean = true;
      const timeouts = new Map<AbortSignal, number>();
      const browser = await previewFunctions(true, (requestPath) => {
        if (requestPath.startsWith("/v1/decisions?")) return [decision];
        if (requestPath === challenge) return { confirmationToken: "fixture-confirmation" };
        if (requestPath === resolve) return { ...decision, status: "approved", ownerDeliveryStatus: "pending" };
        return fixture.responseFor(requestPath);
      }, {
        hash: "#decisions/decision/decision", mobile: true,
        globals: { AbortSignal: { timeout(ms: number): AbortSignal {
          const signal = AbortSignal.timeout(ms);
          timeouts.set(signal, ms);
          return signal;
        } } },
        respond(requestPath): object | undefined {
          if (requestPath !== path || !failOnce) return undefined;
          failOnce = false;
          if (failure === "network") throw new TypeError("Failed to fetch");
          if (failure === "TimeoutError") throw Object.assign(new Error("Aborted"), { name: failure });
          return { ok: false, status: failure,
            json: async (): Promise<{ error?: string }> => failure === 410 ? { error: message } : {} };
        },
      });
      await browserTurn();

      const view = browser.element("view");
      const section = view.querySelector(".decision-controls");
      assert(section);
      const [status, controls, panel] = section.children;
      assert(status && controls && panel);
      await clickDecisionButton(section, "Ship now");
      if (path === resolve) await clickDecisionButton(panel, "Confirm answer");
      assertDecisionControlsRestored(controls, panel);
      assert(!browser.timers.has(120_000));
      assert.equal(section.querySelector(".decision-error"), status);
      assert.equal(status.hidden, false);
      assert.equal(status.getAttribute("role"), "alert");
      assert.equal(status.textContent, message);

      await clickDecisionButton(section, "Ship now");
      assert.equal(status.getAttribute("role"), "status");
      assert.equal(section.querySelector(".decision-error"), undefined);
      await clickDecisionButton(panel, "Confirm answer");
      assert.match(previewText(view), /Approved · Delivery pending/);
      assert(!browser.timers.has(120_000));
      for (const { options } of browser.calls.filter(({ options }) => options.method === "POST")) {
        assert(options.signal);
        assert.equal(timeouts.get(options.signal), 15_000);
      }
    });
  }
});

test("Duhem #2 Home links every decision title and keeps external shortcuts and the queue distinct", async () => {
  const fixture = operationsFixture();
  const pending = { ...decisionInput, id: "pending", status: "pending", title: "Priority decision",
    urgency: "incident", createdAt: fixture.occurredAt, ownerDeliveryStatus: "pending" };
  const updated = { ...pending, id: "updated", title: "Latest delivery state", status: "approved", decidedAt: fixture.expiry };
  const decisions = [
    { ...pending, title: "Lower priority duplicate", urgency: "digest", createdAt: fixture.expiry },
    pending,
    { ...updated, id: pending.id, title: "Resolved copy of pending decision" },
    { ...pending, id: "chief-only", title: "Chief of Staff decision", authority: "chief_pm" },
    { ...updated, title: "Older delivery state", decidedAt: fixture.occurredAt },
    updated,
  ];
  const browser = await previewFunctions(true, (path) => path.startsWith("/v1/decisions?")
    ? structuredClone(decisions) : fixture.responseFor(path), { hash: "#home" });
  await browserTurn();

  const view = browser.element("view");
  const hero = () => view.querySelector(".pulse-hero")!;
  const actions = () => hero().querySelectorAll(".pulse-decision-action");
  const titles = () => hero().querySelectorAll(".pulse-decision-title");
  assert.equal(hero().dataset.tone, "watch");
  assert.equal(hero().querySelector("h2")?.textContent, "1 thing needs you");
  assert.equal(actions().length, 0);
  assert.deepEqual(titles().map(({ href }) => href), ["#decisions/decision/pending"]);
  assert.equal(previewText(titles()[0]!), "Priority decision");
  const all = hero().querySelector(".pulse-decisions-link");
  assert.equal(all?.href, "#decisions?status=all");
  assert.equal(all?.textContent, "All decisions ›");
  assert.doesNotMatch(previewText(hero()), /Lower priority duplicate|Latest delivery state|Chief of Staff decision/);

  const url = "https://example.test/release";
  const title = "Approve the release after the validation steps from today's rollout review have passed";
  const unsafeId = "review/next?#";
  Object.assign(pending, { title, evidence: { actionUrl: url, actionLabel: "Review" } });
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(titles()[0]?.title, title);
  assert.equal(titles()[0]?.tag, "a");
  assert.equal(titles()[0]?.href, "#decisions/decision/pending");
  assert.equal(actions()[0]?.getAttribute("aria-label"), `Review · ${title}`);
  assert.deepEqual(actions().map(({ href, textContent, target, rel }) => [href, textContent, target, rel]),
    [[url, "→ Review", "_blank", "noopener noreferrer"]]);

  const unsafe = Object.assign(decisions[0]!, { id: unsafeId, title: "Review follow-up",
    evidence: { actionUrl: "javascript:alert(1)", actionLabel: "Ignore this label" } });
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(hero().querySelector("h2")?.textContent, "2 things need you");
  const local = titles().find(({ href }) => href === `#decisions/decision/${encodeURIComponent(unsafeId)}`);
  assert(local);
  assert.equal(previewText(local), "Review follow-up");
  assert.equal(local.target, undefined);
  browser.click(local);
  await browserTurn();
  assert.equal(browser.hash, local.href);
  assert.match(previewText(view), /Review follow-up/);
  browser.back();
  await browserTurn();
  assert.equal(browser.hash, "#home");
  assert.equal(browser.focused.href, local.href);
  for (const actionUrl of ["data:text/html,unsafe", "http://example.test/release", "https://"]) {
    unsafe.evidence.actionUrl = actionUrl;
    browser.element("refresh-view").events.get("click")?.();
    await browserTurn();
    assert(titles().some(({ href }) => href === local.href));
    assert.deepEqual(actions().map(({ href }) => href), [url]);
  }

  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /\.pulse-decision-action \{[^}]*min-height: 44px/);
  assert.match(html, /\.pulse-decision-title > span \{[^}]*-webkit-line-clamp: 2/);
});

test("preview routes preserve adoption keys and legacy bookmarks and only accept GitHub PR links", async () => {
  const { functions } = await previewFunctions(true);
  const key = "example:/path/<img>?two=2";
  assert.equal(functions.route(functions.routeLink("page", key)).key, key);
  assert.equal(functions.route("#adoption/page").kind, "page");
  assert.equal(functions.route("#adoption/post/%invalid").key, undefined);
  assert.equal(functions.route("#system").page, "system");
  assert.equal(functions.route("#lane/example").slug, "example");
  assert.equal(functions.route("#lane/..").slug, undefined);
  assert.equal(functions.route("#report").page, "home");
  assert.equal(functions.route("#digests").page, "home");
  assert.equal(functions.route("#blog-views").kind, "page");
  assert.equal(functions.factoryPath({ range: "24h" }), "/v1/factory?range=24h");
  assert.equal(functions.factoryPath({ from: "2026-11-28", to: "2026-12-01", granularity: "hour" }),
    "/v1/factory?from=2026-11-28&to=2026-12-01&granularity=hour");
  assert.equal(functions.githubPr("https://github.com/example/app/pull/1"), "https://github.com/example/app/pull/1");
  assert.equal(functions.githubPr("https://foreign.example/threads/example"), undefined);
  assert.equal(functions.githubPr("javascript:alert(1)"), undefined);
});

test("preview Adoption renders missing counts as a dash and preserves zero", async () => {
  const summary = {
    products: [{ latest: { name: "Example", slug: "example", stars: null }, views7d: 0 }],
    publishedPosts: { posts: [{ latest: { label: "Example post", uri: "at://example", likeCount: null, repostCount: 0 } }] },
    pageViews: [{ latest: { projectSlug: "example", requestPath: "/example", pageviews7d: null, visitors7d: 0 } }],
  };
  const { functions, calls } = await previewFunctions(true, () => summary);
  for (const kind of ["product", "post", "page"]) {
    const target = mockPreviewElement("div");
    functions.adoptionView(target, { kind });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const row = target.children[0]?.children[1]?.children[0]?.children[1];
    assert.deepEqual(row?.children.slice(1).map(({ textContent }) => textContent), ["—", "0"]);
  }
  assert.deepEqual(calls.map(({ path }) => path), Array(3).fill("/v1/adoption"));
});

test("preview Adoption hides Views 7d until any product has traffic data", async () => {
  const product = (name: string, views7d: number | null) => ({ latest: { name, slug: name.toLowerCase(), stars: 3 }, views7d });
  for (const [products, expected] of [
    [[product("Alpha", null), product("Bravo", null)], ["Product", "Stars"]],
    [[product("Alpha", null), product("Bravo", 4)], ["Product", "Stars", "Views 7d"]],
  ] as const) {
    const { functions } = await previewFunctions(true, () => ({ products, publishedPosts: { posts: [] }, pageViews: [] }));
    const target = mockPreviewElement("div");
    functions.adoptionView(target, { kind: "product" });
    await browserTurn();
    const panel = target.children[0]!.children[1]!;
    const [head, first] = panel.children[0]!.children;
    assert.deepEqual(head?.children.map(({ textContent }) => textContent), expected);
    assert.equal(first?.children.length, expected.length);
    assert.equal(/appears once GitHub traffic analytics sync/.test(previewText(panel)), expected.length === 2);
  }
});

test("preview Adoption renders publication data as text and only links absolute HTTP or HTTPS URLs", async () => {
  const unsafeTitle = "<img src=x onerror=alert(1)>";
  const safe = publicationEvent({ targetUrl: "http://example.test/release" });
  const unsafe = publicationEvent({ title: unsafeTitle, postedUrl: "java\tscript:alert(1)", targetUrl: "//example.test/release",
    postedAt: null });
  const { functions, calls } = await previewFunctions(true, () => ({ publications: [safe, unsafe] }));
  const target = mockPreviewElement("div");
  const selected = functions.route("#adoption/publication/ignored");
  assert.equal(selected.page, "adoption");
  assert.equal(selected.kind, "publication");
  assert.equal(selected.key, undefined);
  functions.adoptionView(target, selected);
  await browserTurn();
  const tabs = target.querySelector("nav");
  assert.deepEqual(tabs?.children.map(({ textContent }) => textContent), ["Open-Source", "Published Posts", "Publications", "Blog Views"]);
  assert.equal(tabs?.children[2]?.attrs.get("aria-current"), "page");
  const articles = target.querySelectorAll("article");
  assert.equal(articles.length, 2);
  const [first, second] = articles;
  assert.match(previewText(first!), /Release notes.*bluesky.*winter-launch.*2026-11-30 04:05 UTC/s);
  assert.deepEqual(first?.querySelectorAll("time").map((node) => node.attrs.get("datetime")),
    [safe.capturedAt, safe.postedAt]);
  assert.deepEqual(first?.querySelectorAll("a").map(({ href, attrs }) => [href, attrs.get("target"), attrs.get("rel")]),
    [[safe.postedUrl, "_blank", "noopener noreferrer"], [safe.targetUrl, "_blank", "noopener noreferrer"]]);
  assert.equal(second?.querySelectorAll("a").length, 0);
  assert.equal(second?.querySelectorAll("img").length, 0);
  assert.ok(previewText(second!).includes(unsafeTitle));
  assert.ok(previewText(second!).includes("—"));
  assert.deepEqual(calls.map(({ path }) => path), ["/v1/adoption"]);
});

test("preview Adoption shows the publication empty state with an old or empty cache", async () => {
  for (const summary of [{}, { publications: [] }]) {
    const { functions } = await previewFunctions(true, () => summary);
    const target = mockPreviewElement("div");
    functions.adoptionView(target, { kind: "publication" });
    await browserTurn();
    assert.equal(target.querySelector("section")?.querySelector("p")?.textContent, "No publications recorded yet");
    assert.equal(target.querySelectorAll("article").length, 0);
  }
});

test("Decisions Pending leaves deferred records in All and every open item shows its age", async () => {
  const day = 86_400_000;
  const pending = { ...decisionInput, id: "fixture-pending", title: "Pending fixture", status: "pending",
    createdAt: new Date(Date.now() - 14 * 3_600_000).toISOString() };
  const deferred = { ...decisionInput, id: "fixture-deferred", title: "Deferred fixture", status: "deferred",
    createdAt: new Date(Date.now() - 3 * day).toISOString(), decidedAt: new Date(Date.now() - day).toISOString() };
  const { functions } = await previewFunctions(true, (path) => path.startsWith("/v1/decisions?") ? [pending, deferred] : []);
  const target = mockPreviewElement("div");
  functions.decisionsView(target);
  await browserTurn();
  const list = () => previewNodes(target).filter(({ className }) => className === "inbox-item");
  assert.deepEqual(list().map((item) => item.children[0]?.textContent), ["Pending fixture"]);
  assert.match(previewText(list()[0]!), /opened 14h ago/);
  await clickDecisionButton(target, "All");
  assert.deepEqual(list().map((item) => item.children[0]?.textContent), ["Pending fixture", "Deferred fixture"]);
  assert.match(previewText(list()[1]!), /Deferred opened 3d ago deferred 1d ago/);
});

test("preview formats rates and durations for reading at a glance", async () => {
  const { functions } = await previewFunctions(true);
  const { number, percent, hoursText } = functions;
  assert.deepEqual([0.81633, 0.02131, 0.67481, 1, 0].map(percent), ["81.6%", "2.1%", "67.5%", "100%", "0%"]);
  assert.equal(percent(null), "—");
  assert.deepEqual([2.367, 0.75, 27, 48, 1].map(hoursText), ["2h 22m", "45m", "1d 3h", "2d", "1h"]);
  assert.equal(hoursText(null), "—");
  assert.deepEqual([21.4286, 1665, 0.04, 2.2].map(number), ["21.4", "1,665", "0.04", "2.2"]);

  const store = PlatformStore.open(":memory:");
  try {
    const data = store.readFactoryMetricsForRange({ range: "7d" }, "2026-11-28T13:00:00Z");
    const kpis = previewText(functions.factoryKpis({ ...data,
      weeklyGoalsHit: { completed: 40, total: 49, rate: 40 / 49 }, goalCycleTime: { ...data.goalCycleTime, medianHours: 2.367 },
      ciFailureRate: { ...data.ciFailureRate, rate: 0.02131 }, ciVerifiedMergeRate: { ...data.ciVerifiedMergeRate, rate: 0.67481 } }));
    for (const expected of ["81.6%", "2h 22m", "median", "2.1%", "67.5%"]) assert(kpis.includes(expected), expected);
    assert.doesNotMatch(kpis, /81\.633|2\.367|hours · median/);
  } finally {
    store.close();
  }
});

const analyticsTabsOf = (view: PreviewTestElement) =>
  view.querySelectorAll("button").filter(({ attrs }) => attrs.get("role") === "tab");
const analyticsPanelsOf = (view: PreviewTestElement) =>
  previewNodes(view).filter(({ attrs }) => attrs.get("role") === "tabpanel");

test("Analytics switches between five accessible panels with shared range controls and no spend on Delivery", async () => {
  const browser = await previewFunctions(true, operationsFixture().responseFor, { hash: "#analytics" });
  await browserTurn();
  const view = browser.element("view");
  const wrapper = view.children[0];
  const switcher = wrapper?.children[0];
  assert.equal(wrapper?.className, "analytics-switch-sticky");
  assert.equal(switcher?.attrs.get("role"), "tablist");
  const tabs = analyticsTabsOf(view);
  const panels = analyticsPanelsOf(view);
  assert.deepEqual(tabs.map((tab) => tab.attrs.get("aria-label")), ["Delivery", "Cost", "Quality", "Adoption", "Health"]);
  const activate = (index: number) => {
    assert.deepEqual(tabs.map(({ attrs }) => attrs.get("aria-selected")), tabs.map((_, i) => String(i === index)));
    assert.deepEqual(panels.map(({ hidden }) => hidden), panels.map((_, i) => i !== index));
    assert.deepEqual(tabs.map(({ attrs }) => attrs.get("aria-current")), tabs.map((_, i) => i === index ? "location" : undefined));
    assert.deepEqual(tabs.map(({ tabIndex }) => tabIndex), tabs.map((_, i) => i === index ? 0 : -1));
  };
  for (const [index, tab] of tabs.entries()) {
    assert.equal(tab.attrs.get("aria-controls"), panels[index]?.id);
    assert.equal(panels[index]?.attrs.get("aria-labelledby"), tab.id);
    assert.equal(tab.children[0]?.tag, "svg");
    assert.equal(tab.children[0]?.attrs.get("aria-hidden"), "true");
    assert.equal(tab.children[1]?.textContent, tab.attrs.get("aria-label"));
  }
  activate(0);
  const [delivery, cost, quality, adoption] = panels;
  assert(delivery && cost && quality && adoption);
  const rangeControls = delivery.querySelector(".analytics-controls");
  assert(rangeControls);
  const rangeOptions = rangeControls.querySelector(".seg")?.querySelectorAll("button").map(({ textContent }) => textContent);
  assert.deepEqual(rangeOptions, ["Today", "24h", "7d", "30d", "Custom"]);
  const compare = rangeControls.querySelector(".analytics-toggle");
  assert.equal(compare?.attrs.get("aria-pressed"), "true");
  assert.equal(compare?.hidden, false);
  assert.doesNotMatch(previewText(delivery), /Spend|Cost per|Cost \/|Overview|Owner Load|Normalized/);
  assert.doesNotMatch(previewText(view), /More analytics sections|Series \(/);
  browser.scrollTo(600);
  Reflect.apply(switcher?.events.get("keydown")!, null, [{ key: "ArrowRight", target: tabs[0], preventDefault() {} }]);
  activate(1);
  assert.equal(browser.scrollY, 0);
  assert.equal(browser.focused, tabs[1]);
  assert.equal(cost.querySelector(".analytics-controls"), rangeControls);
  assert.deepEqual(cost.querySelectorAll(".analytics-multiple").map(({ dataset }) => dataset.metric), []);
  assert.match(previewText(cost), /Spend Unavailable.*Spend ratios unavailable — spend data hasn’t arrived/);
  assert.doesNotMatch(previewText(cost), /Drivers|Overview|Normalized/);
  for (const index of [2, 3, 4, 0]) {
    tabs[index]?.events.get("click")?.();
    activate(index);
    if (index === 4) assert.equal(browser.hash, "#analytics/health");
  }

  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /\.analytics-switch-sticky \{[^}]*position: sticky; top: var\(--analytics-top\); z-index: 4; background: var\(--canvas\)/);
  assert.match(html, /\.analytics-switch \{[^}]*grid-template-columns: repeat\(5, minmax\(44px, 1fr\)\)/);
  assert.match(html, /\.analytics-switch button \{[^}]*min-width: 44px; min-height: 44px; font-size: 15px/);
  assert.doesNotMatch(html, /analytics-mobile-bar/);
  assert.match(html, /<header class="topbar">[^]*?<div id="analytics-topbar-view"[^]*?<div id="analytics-topbar-controls"[^]*?<\/header>/);
  assert.match(html, /<\/header>\s*<p id="snapshot-banner"[^>]*><\/p>\s*<button id="shell-reload"[^>]*>[^<]*<\/button>\s*<main id="view"/);
  assert.match(html, /\.analytics-menu \{[^}]*max-height: min\(65vh, 420px\); overflow-y: auto; -webkit-overflow-scrolling: touch/);
  assert.match(html, /\.topbar \.analytics-picker-btn \{ font-size: 18px; font-weight: 700/);
});

function analyticsFixture(t: TestContext, now = "2026-12-03T09:00:00.000Z", {
  currentMerges = true, fixedPromptBaseline = true,
} = {}) {
  class FixedDate extends Date {
    static override now() { return Date.parse(now); }
  }
  const store = PlatformStore.open(":memory:", {
    now: () => now, promptBaseline: fixedPromptBaseline ? { perDay: 53, label: "Nov", source: null } : null,
  });
  t.after(() => store.close());
  const repository = "org/a-long-repository-name-for-the-mobile-layout";
  const mergeDays = ["2026-11-21", "2026-11-22"];
  if (currentMerges) mergeDays.push("2026-11-28", "2026-11-29", "2026-12-03");
  store.upsertGitHubMergedPrs(mergeDays
    .map((day, index) => ({ number: index + 1, repository, mergedAt: `${day}T03:00:00.000Z` })));
  store.upsertOwnerInteractionRollup({ hostId: "example", coverageStartAt: "2026-11-20T00:00:00.000Z",
    days: ([
      ["2026-11-21", 4, 4], ["2026-11-22", 2, 2], ["2026-11-27", 1, 1], ["2026-11-28", 1, 2],
      ["2026-11-29", 0, 1], ["2026-12-02", 1, 2], ["2026-12-03", 12, 12],
    ] as const).map(([day, typedMessages, cardAnswers]) => ({
      day, typedMessages, cardAnswers, secretPrompts: 0, secretSaved: 0,
    })),
  });
  const fixture = operationsFixture();
  const responseFor = (path: string) => {
    const url = new URL(path, "https://ostrom.invalid");
    const options = Object.fromEntries(url.searchParams);
    if (url.pathname === "/v1/analytics/summary") return store.readAnalyticsSummary(options);
    if (url.pathname === "/v1/factory") return store.readFactoryMetricsForRange(options);
    if (url.pathname === "/v1/dashboard") return { ...Object(fixture.responseFor(url.pathname)), generatedAt: now };
    if (url.pathname === "/v1/health/summary") return fixture.responseFor(url.pathname);
    return fixture.responseFor(path);
  };
  return { responseFor, globals: { Date: FixedDate }, store };
}

test("Delivery marks the 08 hour unavailable when one of three hosts last synced at 07:56", async (t) => {
  const now = "2026-12-04T08:23:00.000Z";
  const fixture = analyticsFixture(t, now);
  const zero = { cardAnswers: 1, secretPrompts: 0, secretSaved: 0 };
  for (const hostId of ["example", "east", "west"]) fixture.store.upsertOwnerInteractionRollup({ hostId,
    coverageStartAt: "2026-12-04T07:00:00Z", days: [], hours: [
      { hourUtc: "2026-12-04T07", typedMessages: 1, ...zero },
      ...(hostId === "example" ? [] : [{ hourUtc: "2026-12-04T08", typedMessages: 9, ...zero }]),
    ] });
  fixture.store.upsertGitHubMergedPrs([{ repository: "org/one", number: 40, mergedAt: "2026-12-04T07:10:00Z" }]);
  const data = fixture.store.readFactoryMetricsForRange({ range: "24h" });
  assert.equal(data.hourlyAvailable, false);
  assert.equal(data.ownerInteractionsPerUnit.ownerInteractions, 6);
  assert.equal(data.ownerInteractionsPerUnit.decisionPrompts, 3);
  assert.equal(data.ownerInteractionsPerUnit.observedThroughAt, "2026-12-04T08:00:00.000Z");
  const browser = await previewFunctions(true, fixture.responseFor, { hash: "#analytics", globals: fixture.globals, timeZone: "UTC" });
  await browserTurn();
  const range = browser.element("view").querySelector(".seg")?.querySelectorAll("button");
  range?.find(({ textContent }) => textContent === "24h")?.events.get("click")?.();
  await browserTurn();
  const cards = analyticsPanelsOf(browser.element("view"))[0]?.querySelectorAll(".kpi-cell") ?? [];
  assert.match(previewText(cards[2]!), /6 interactions · 1 PRs merged · through 2026-12-04 08:00 UTC/);
  assert.match(previewText(cards[3]!), /Fixed Nov baseline · 53\/day · through 2026-12-04 08:00 UTC/);
});

test("local seven-day Delivery shows the observed-through hour when hourly coverage is unavailable", async (t) => {
  const fixture = analyticsFixture(t);
  fixture.store.upsertOwnerInteractionRollup({ hostId: "example", coverageStartAt: "2026-11-20T00:00:00.000Z", days: [], hours: [
    { hourUtc: "2026-12-03T07", typedMessages: 1, cardAnswers: 1, secretPrompts: 0, secretSaved: 0 },
  ] });
  const browser = await previewFunctions(true, fixture.responseFor, {
    hash: "#analytics", timeZone: "Asia/Shanghai", globals: fixture.globals,
  });
  await browserTurn();
  const delivery = analyticsPanelsOf(browser.element("view"))[0]!;
  assert.match(previewText(delivery), /Fixed Nov baseline · 53\/day · through 2026-12-03 16:00 UTC\+8/);
});

test("phone Analytics shows a single title and shares range and comparison settings with desktop", async (t) => {
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  const fixture = analyticsFixture(t);
  const browser = await previewFunctions(true, (path) => {
    if (!path.startsWith("/v1/factory?")) return fixture.responseFor(path);
    return { ...Object(fixture.responseFor(path)), sourceFreshness: [{
      key: "t3:fixture", source: "T3 fixture", group: "t3", status: "fresh", lastSuccessAt: "2026-12-03T08:53:00.000Z",
    }] };
  }, { hash: "#analytics", mobile: true, globals: fixture.globals });
  await browserTurn();
  const view = browser.element("view");
  const topbarView = browser.element("analytics-topbar-view");
  const mobile = browser.element("analytics-topbar-controls");
  const picker = topbarView.querySelector(".analytics-picker-btn");
  const range = mobile.querySelector(".analytics-range-btn");
  const about = browser.element("analytics-topbar-view").querySelector(".analytics-info-btn");
  const info = browser.element("analytics-topbar-view").querySelector(".analytics-info-popover");
  const tabControl = topbarView.querySelector(".analytics-picker");
  const rangeControl = mobile.querySelector(".analytics-picker");
  const tabs = topbarView.querySelector(".analytics-menu");
  const ranges = mobile.querySelector(".analytics-menu");
  const [delivery, cost, quality, adoption] = analyticsPanelsOf(view);
  assert(picker && range && about && info && tabControl && rangeControl && tabs && ranges && delivery && cost && quality && adoption);
  const tabItems = tabs.querySelectorAll("button");
  const rangeItems = ranges.children.filter((item) => item.getAttribute("role") === "menuitem" && item.textContent !== "Clear range");
  const compare = ranges.children.find((item) => item.getAttribute("role") === "menuitemcheckbox");
  assert(compare);
  assert.deepEqual(rangeItems.map(({ textContent }) => textContent), ["Today", "24h", "7d", "30d", "Custom"]);
  assert.equal(browser.element("page-title").textContent, "Analytics");
  assert.equal(previewText(picker), "Delivery ▾");
  assert.match(html, /\.topbar:not\(:has\(#back-btn:not\(\[hidden\]\)\)\):has\(:is\(\.system-picker, \.analytics-page-picker\)\) #page-title \{\s*position: absolute/);
  assert.doesNotMatch(html, /analytics-compare-mobile/);
  assert.equal(previewText(range), "7d ▾");
  assert.equal(range.getAttribute("aria-label"), "7d, Compare prior period on");
  assert.equal(ranges.id, "analytics-mobile-ranges");
  assert.equal(previewText(compare), "Compare prior period");
  assert.equal(previewText(about), "");
  assert.equal(about.getAttribute("aria-label"), "About this tab");
  assert.equal(picker.attrs.get("aria-haspopup"), "menu");
  assert.equal(picker.attrs.get("aria-expanded"), "false");
  assert.equal(tabs.hidden, true);
  assert.equal(info.hidden, true);
  assert.equal(about.attrs.get("aria-expanded"), "false");
  about.events.get("click")?.();
  assert.equal(info.hidden, false);
  assert.equal(about.attrs.get("aria-expanded"), "true");
  assert.equal(browser.element("snapshot-age").textContent, "2 data sources are delayed");
  assert.equal(browser.element("snapshot-age").dataset.state, "stale");
  assert.match(previewText(info), /How much are we shipping, and how little does it interrupt me\?/);
  assert.doesNotMatch(previewText(info), /Updated/);
  about.events.get("click")?.();
  assert.equal(info.hidden, true);

  picker.events.get("click")?.();
  assert.equal(picker.attrs.get("aria-expanded"), "true");
  assert.equal(tabItems[0]?.attrs.get("aria-current"), "true");
  assert.equal(browser.focused, tabItems[0]);
  Reflect.apply(tabs.events.get("keydown")!, null,
    [{ key: "Escape", target: tabItems[0], preventDefault() {}, stopPropagation() {} }]);
  assert.equal(tabs.hidden, true);
  assert.equal(browser.focused, picker);
  picker.events.get("click")?.();
  tabItems[1]?.events.get("click")?.();
  assert.equal(tabs.hidden, true);
  assert.equal(cost.hidden, false);
  assert.equal(previewText(picker), "Cost ▾");
  assert.equal(previewText(range), "7d · UTC ▾");
  assert.equal(range.getAttribute("aria-label"), "7d · UTC, Compare prior period on");
  assert.equal(analyticsTabsOf(view)[1]?.attrs.get("aria-selected"), "true");
  assert.equal(tabItems[1]?.attrs.get("aria-current"), "true");
  assert.equal(compare.attrs.get("aria-checked"), "true");
  assert.equal(cost.querySelector(".analytics-toggle")?.attrs.get("aria-pressed"), "true");
  range.events.get("click")?.();
  Reflect.apply(ranges.events.get("keydown")!, null,
    [{ key: "End", target: browser.focused, preventDefault() {} }]);
  assert.equal(browser.focused, compare);
  compare.events.get("click")?.();
  assert.equal(compare.attrs.get("aria-checked"), "false");
  assert.equal(range.getAttribute("aria-label"), "7d · UTC, Compare prior period off");
  assert.equal(cost.querySelector(".analytics-toggle")?.attrs.get("aria-pressed"), "false");

  rangeItems[0]?.events.get("click")?.();
  await browserTurn();
  assert.equal(ranges.hidden, true);
  assert.equal(range.children[0]?.textContent, "Today · UTC");
  assert.equal(range.getAttribute("aria-label"), "Today · UTC, Compare prior period off");
  assert(browser.calls.some(({ path }) => path === "/v1/factory?range=today"));
  assert.equal(compare.hidden, false);
  assert.equal(cost.querySelector(".analytics-compare-note"), undefined);
  assert.match(previewText(delivery), /Partial day · \d+ complete hours so far \(vs same time yesterday\)/);
  range.events.get("click")?.();
  rangeItems[1]?.events.get("click")?.();
  await browserTurn();
  assert.equal(range.children[0]?.textContent, "24h · UTC");
  assert(browser.calls.some(({ path }) => path === "/v1/factory?range=24h"));
  range.events.get("click")?.();
  rangeItems[4]?.events.get("click")?.();
  assert.equal(range.children[0]?.textContent, "Custom · UTC");
  assert.equal(cost.querySelector(".custom-bar")?.hidden, false);
  picker.events.get("click")?.();
  tabItems[2]?.events.get("click")?.();
  assert.equal(quality.hidden, false);
  assert.equal(quality.querySelector(".custom-bar")?.hidden, false);
  assert.equal(compare.hidden, true);
  assert.equal(range.getAttribute("aria-label"), null);
  Reflect.apply(range.events.get("keydown")!, null, [{ key: "ArrowUp", target: range, preventDefault() {} }]);
  assert.equal(browser.focused?.textContent, "Clear range");
  picker.events.get("click")?.();
  tabItems[3]?.events.get("click")?.();
  assert.equal(adoption.hidden, false);
  assert.equal(rangeControl.hidden, true);
  browser.navigate("#home");
  assert.equal(topbarView.children.length, 0);
  assert.equal(mobile.children.length, 0);
});

test("Analytics range, tab, and Quality filter each own their Clear", async (t) => {
  const fixture = analyticsFixture(t);
  const browser = await previewFunctions(true, fixture.responseFor, {
    hash: "#analytics", mobile: true, globals: fixture.globals,
  });
  await browserTurn();
  const controls = browser.element("analytics-topbar-controls");
  const menu = controls.querySelector(".analytics-menu")!;
  const clear = controlTestButton(menu, "Clear range");
  const range = controls.querySelector(".analytics-range-btn")!;
  const quality = analyticsPanelsOf(browser.element("view"))[2]!;
  const qualityMenu = previewNodes(quality).find(({ id }) => id === "analytics-quality-filter-menu")!;
  const qualityClear = controlTestButton(qualityMenu, "Clear");
  const tabMenu = browser.element("analytics-topbar-view").querySelector(".analytics-menu")!;
  const tabClear = controlTestButton(tabMenu, "Clear");
  assert.equal(previewText(range), "7d ▾");
  assert.equal(clear.hidden, true);
  const historyLength = browser.historyLength;

  range.events.get("click")?.();
  controlTestButton(menu, "30d").events.get("click")?.();
  await browserTurn();
  assert.equal(clear.hidden, false);
  assert.equal(browser.hash, "#analytics?range=30d");
  assert.equal(tabClear.hidden, true);
  assert.equal(qualityClear.hidden, true);

  controlTestButton(tabMenu, "Quality").events.get("click")?.();
  assert.equal(tabClear.hidden, false);
  assert.equal(qualityClear.hidden, true);
  pickPhoneMenu(quality, "Quality filter", "Failing open PRs");
  assert.equal(qualityClear.hidden, false);

  range.events.get("click")?.();
  clear.events.get("click")?.();
  await browserTurn();
  assert.equal(browser.hash, "#analytics?tab=quality&filter=failing");
  assert.equal(analyticsPanelsOf(browser.element("view"))[2], quality);
  assert.equal(quality?.hidden, false);
  assert.equal(analyticsPanelsOf(browser.element("view"))[0]?.hidden, true);
  assert.equal(previewText(range), "7d ▾");
  assert.equal(clear.hidden, true);
  assert.equal(tabClear.hidden, false);
  assert.equal(qualityClear.hidden, false);
  pickPhoneMenu(quality, "Quality filter", "Clear");
  assert.equal(browser.hash, "#analytics?tab=quality");
  assert.equal(qualityClear.hidden, true);
  assert.equal(tabClear.hidden, false);
  controlTestButton(tabMenu, "Clear").events.get("click")?.();
  assert.equal(browser.hash, "#analytics");
  assert.equal(tabClear.hidden, true);
  assert.equal(browser.historyLength, historyLength);
});

test("System section and Digest window clear their own selections", async () => {
  const storage = new Map<string, string>();
  const browser = await previewFunctions(true, operationsFixture().responseFor, { hash: "#system", mobile: true, storage });
  await browserTurn();
  const topbar = browser.element("analytics-topbar-view");
  const view = browser.element("view");
  const sectionMenu = topbar.querySelector(".analytics-menu")!;
  const sectionClear = controlTestButton(sectionMenu, "Clear");
  const digestMenu = previewNodes(view).find(({ id }) => id === "digest-window-menu")!;
  const digestClear = controlTestButton(digestMenu, "Clear");
  assert.equal(sectionClear.hidden, true);
  assert.equal(digestClear.hidden, true);

  const sectionButton = topbar.querySelector(".analytics-picker-btn")!;
  const digestItem = sectionMenu.children.find((item) => item.children[0]?.textContent === "Digest")!;
  sectionButton.events.get("click")?.();
  digestItem.events.get("click")?.();
  assert.equal(sectionClear.hidden, false);
  assert.equal(digestClear.hidden, true);
  pickPhoneMenu(view, "Digest window", "weekly");
  assert.equal(digestClear.hidden, false);
  assert.equal(browser.hash, "#system?tab=digest&window=weekly");

  sectionButton.events.get("click")?.();
  sectionClear.events.get("click")?.();
  assert.equal(browser.hash, "#system?window=weekly");
  assert.equal(storage.get("ostrom-filter-v1:system"), "window=weekly");
  assert.equal(sectionClear.hidden, true);
  assert.equal(digestClear.hidden, false);

  sectionButton.events.get("click")?.();
  digestItem.events.get("click")?.();
  pickPhoneMenu(view, "Digest window", "Clear");
  assert.equal(browser.hash, "#system?tab=digest");
  assert.equal(storage.get("ostrom-filter-v1:system"), "tab=digest");
  assert.equal(sectionClear.hidden, false);
  assert.equal(digestClear.hidden, true);
});

test("Lane Detail and Checkpoint clear their own selections without remounting", async () => {
  const storage = new Map<string, string>();
  const fixture = operationsFixture();
  const browser = await previewFunctions(true, (path) => path.startsWith("/v1/checkpoints?")
    ? [{ id: "cp", kind: "shipped", summary: "Preview shipped", createdAt: fixture.occurredAt }]
    : fixture.responseFor(path), { hash: `#lane/${fixture.lane.slug}`, mobile: true, storage });
  await browserTurn();
  const view = browser.element("view");
  const lane = `#lane/${fixture.lane.slug}`;
  const tabMenu = previewNodes(view).find(({ id }) => id === "lane-detail-menu")!;
  const checkpointMenu = previewNodes(view).find(({ id }) => id === "checkpoint-filter-menu")!;
  const tabClear = controlTestButton(tabMenu, "Clear");
  const checkpointClear = controlTestButton(checkpointMenu, "Clear");
  assert.equal(tabClear.hidden, true);
  assert.equal(checkpointClear.hidden, true);

  pickPhoneMenu(view, "Checkpoint filter", "Shipped");
  assert.equal(browser.hash, lane + "?checkpoint=shipped");
  assert.equal(tabClear.hidden, true);
  assert.equal(checkpointClear.hidden, false);

  pickPhoneMenu(view, "Lane detail", "Workers & Runs");
  assert.equal(tabClear.hidden, false);
  assert.equal(checkpointClear.hidden, false);
  assert.equal(browser.hash, lane + "?checkpoint=shipped&tab=workers");
  const checkpoint = pickPhoneMenu(view, "Checkpoint filter", "Clear");
  assert.equal(browser.hash, lane + "?tab=workers");
  assert.equal(storage.get("ostrom-filter-v1:lane/" + fixture.lane.slug), "tab=workers");
  assert.equal(previewText(checkpoint), "All ▾");
  assert.equal(tabClear.hidden, false);
  assert.equal(checkpointClear.hidden, true);

  const tab = pickPhoneMenu(view, "Lane detail", "Clear");
  assert.equal(browser.hash, lane);
  assert.equal(previewText(tab), "PRs & Merges ▾");
  assert.equal(tabClear.hidden, true);
});

test("phone title menus contain only the views of their own page", async () => {
  const browser = await previewFunctions(true, operationsFixture().responseFor, { hash: "#home", mobile: true });
  for (const [hash, id, labels, tabs] of [
    ["#analytics", "analytics-mobile-tabs", ["Delivery", "Cost", "Quality", "Adoption", "Health"], ["", "cost", "quality", "adoption", "health"]],
    ["#system", "system-mobile-sections", ["Hosts", "Alerts", "Activity", "Digest", "Data Health"], ["", "alerts", "activity", "digest", "data-health"]],
  ] as const) {
    browser.navigate(hash);
    await browserTurn();
    const topbar = browser.element("analytics-topbar-view");
    const menu = topbar.querySelector(".analytics-menu");
    assert(menu);
    assert.equal(menu.id, id);
    const views = menu.children.filter(({ textContent }) => textContent !== "Clear");
    assert.deepEqual(views.map((item) => item.children[0]?.textContent ?? item.textContent), labels);
    assert(views.every((item) => item.tag === "button" && item.getAttribute("role") === "menuitem"));
    assert.deepEqual(menu.querySelectorAll("a"), []);
    assert.deepEqual(views.map(({ href }) => href), labels.map(() => undefined));
    for (const [index, item] of views.entries()) {
      topbar.querySelector(".analytics-picker-btn")!.events.get("click")?.();
      item.events.get("click")?.();
      const tab = tabs[index];
      assert.equal(browser.hash, tab === "health" ? "#analytics/health" : tab ? `${hash}?tab=${tab}` : hash);
    }
  }
});

test("Analytics KPI cards explain unavailable values", async (t) => {
  const fixture = analyticsFixture(t, undefined, { currentMerges: false });
  const browser = await previewFunctions(true, fixture.responseFor, { hash: "#analytics", globals: fixture.globals });
  await browserTurn();
  const panels = analyticsPanelsOf(browser.element("view"));
  const missing = panels.flatMap((panel) => panel.querySelectorAll(".kpi-cell"))
    .filter((card) => card.querySelector(".kpi-val")?.textContent?.includes("—"));
  assert(missing.length > 0);
  assert.match(previewText(panels[0]!), /Interactions \/ merged PR.*— No merged PRs in this range/);
  for (const card of missing) {
    const detail = card.querySelector(".kpi-foot")?.textContent ?? "";
    assert.match(detail, /Unavailable|No |not synced|Waiting for |has not synced/);
  }
});

test("viewer zone flows through Home, Analytics and the IndexedDB snapshot keys", async (t) => {
  const fixture = analyticsFixture(t);
  const timeZone = "Asia/Shanghai";
  const cache = fakeIndexedDb();
  const globals = { ...fixture.globals, indexedDB: cache.api };
  const browser = await previewFunctions(true, fixture.responseFor, { hash: "#home", timeZone, globals });
  await browserTurn();
  assert.equal(browser.element("view").dataset.viewReady, "home");
  assert(browser.calls.some(({ path }) => path === "/v1/factory?range=7d&tz=Asia%2FShanghai"));
  browser.navigate("#analytics");
  await browserTurn();
  const view = browser.element("view");
  const [delivery, cost, , adoption] = analyticsPanelsOf(view);
  assert(delivery && cost && adoption);
  assert.match(previewText(delivery), /Days in Asia\/Shanghai, UTC\+8/);
  assert.match(previewText(delivery), /Inspecting 2026-12-02.* · Asia\/Shanghai, UTC\+8/);
  assert.equal(cost.querySelector(".analytics-panel-head")?.querySelector(".cost-zone")?.textContent, "UTC");
  assert.doesNotMatch(previewText(cost.querySelector(".panel-body")!), /Days in UTC \(daily spend rollups\)/);
  assert.match(previewText(adoption), /Days in UTC \(GitHub Traffic API\)/);
  for (const path of ["/v1/factory?range=7d&tz=Asia%2FShanghai", "/v1/analytics/summary?tz=Asia%2FShanghai",
    "/v1/dashboard?tz=Asia%2FShanghai"]) {
    assert(browser.calls.some((call) => call.path === path), path);
    assert(cache.state.records.has(path), path);
  }
  assert(!cache.state.records.has("/v1/dashboard"));

  const ranges = delivery.querySelector(".seg")?.querySelectorAll("button");
  ranges?.find(({ textContent }) => textContent === "Custom")?.events.get("click")?.();
  const form = delivery.querySelector(".custom-bar");
  const [from, to] = form?.querySelectorAll("input") ?? [];
  assert(form && from && to);
  from.value = "2026-12-02";
  to.value = "2026-12-03";
  Reflect.apply(form.events.get("submit")!, null, [{ preventDefault() {} }]);
  await browserTurn();
  for (const path of ["/v1/factory", "/v1/analytics/summary"]) {
    assert(browser.calls.some((call) => call.path === `${path}?from=2026-12-02&to=2026-12-04&granularity=day&tz=Asia%2FShanghai`));
  }
  ranges?.find(({ textContent }) => textContent === "24h")?.events.get("click")?.();
  await browserTurn();
  assert.equal(cost.querySelector(".analytics-panel-head")?.querySelector(".cost-zone")?.textContent, timeZone);
  assert.doesNotMatch(previewText(cost.querySelector(".panel-body")!), /Hours in Asia\/Shanghai/);

  const css = (await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8")).split("<style>")[1]?.split("</style>")[0] ?? "";
  assert.match(css, /\.analytics-panel, \.analytics-body, \.analytics-controls \{[^}]*font-size: 15px/);
  assert.match(css, /\.analytics-panel :is\([^)]*\.unit[^)]*\) \{ font-size: 15px/);
  for (const [, , rule = ""] of css.matchAll(/([^{}]*\.analytics[^{}]*)\{([^{}]*)\}/g)) {
    assert.doesNotMatch(rule, /font-size:\s*(?:[0-9]|1[0-4])px\b/);
  }
});

test("phone Analytics shortens scrub dates and moves the active tab’s metadata into About", async (t) => {
  const fixture = analyticsFixture(t, "2026-12-03T17:00:00.000Z");
  const browser = await previewFunctions(true, fixture.responseFor, { hash: "#analytics", mobile: true,
    timeZone: "Asia/Shanghai", globals: fixture.globals });
  await browserTurn();
  const view = browser.element("view");
  const [delivery, cost] = analyticsPanelsOf(view);
  assert(delivery && cost);
  const short = () => delivery.querySelector(".analytics-scrub-short")?.textContent;
  const info = browser.element("analytics-topbar-view").querySelector(".analytics-info-popover");
  const about = browser.element("analytics-topbar-view").querySelector(".analytics-info-btn");
  assert(info && about);
  assert.equal(short(), "Dec 3 vs Nov 26");
  assert.equal(delivery.querySelector(".analytics-scrub-full")?.textContent,
    "Inspecting 2026-12-03 vs 2026-11-26 · Asia/Shanghai, UTC+8");
  assert.equal(info.hidden, true);
  about.events.get("click")?.();
  const meta = () => info.querySelectorAll(".analytics-meta-note").map(({ textContent }) => textContent);
  assert.deepEqual(meta(), ["Days in Asia/Shanghai, UTC+8"]);
  const comparison = delivery.querySelector(".analytics-compare-note");
  assert.match(comparison?.textContent ?? "", /Comparing 6 complete days vs prior 6 in Asia\/Shanghai, UTC\+8 · today excluded/);
  assert.equal(comparison?.hidden, false);
  assert.deepEqual(delivery.querySelectorAll(".analytics-meta-note").map(({ textContent }) => textContent), meta());
  browser.element("analytics-topbar-controls").querySelectorAll("button")
    .find((item) => item.getAttribute("role") === "menuitemcheckbox")?.events.get("click")?.();
  assert.equal(short(), "Dec 3");
  assert.deepEqual(meta(), ["Days in Asia/Shanghai, UTC+8"]);
  assert.equal(delivery.querySelector(".analytics-compare-note"), undefined);

  const tabs = analyticsTabsOf(view);
  tabs[1]?.events.get("click")?.();
  assert.equal(info.hidden, true);
  about.events.get("click")?.();
  assert.deepEqual(meta(), []);
  assert.deepEqual(cost.querySelectorAll(".analytics-meta-note"), []);
  assert.equal(browser.element("analytics-topbar-controls").querySelector(".analytics-range-btn")?.children[0]?.textContent, "7d · UTC");
  tabs[3]?.events.get("click")?.();
  about.events.get("click")?.();
  assert.deepEqual(meta(), ["Days in UTC (GitHub Traffic API)", "Includes CI clones"]);
});

test("Delivery renders all six measures once and scrubs every chart from any bucket or arrow", async (t) => {
  const fixture = analyticsFixture(t);
  const browser = await previewFunctions(true, fixture.responseFor, { hash: "#analytics", globals: fixture.globals });
  await browserTurn();
  const view = browser.element("view");
  const [delivery] = analyticsPanelsOf(view);
  assert(delivery);
  const cards = delivery.querySelectorAll(".analytics-multiple");
  assert.deepEqual(cards.map(({ dataset }) => dataset.metric),
    ["completedGoals", "mergedPrs", "interactionsPerMergedPr", "ownerInteractions", "typedMessages", "decisionPrompts"]);
  assert.deepEqual(cards.map((card) => card.querySelector("h2")?.textContent),
    ["Goals done", "PRs merged", "Interactions / merged PR", "Owner Interactions", "Typed Messages", "Decision Prompts"]);
  assert(cards.every((card) => card.querySelector(".analytics-y")?.tag === "div" && card.querySelector(".analytics-x")?.tag === "div"));
  assert(cards.every((card) => card.querySelector(".analytics-plot")?.querySelectorAll("text").length === 0));
  assert.match(previewText(cards[5]!), /Dotted line · Fixed Nov baseline 53 per bucket/);
  const scrub = delivery.querySelector(".analytics-scrub-full");
  assert.match(scrub?.textContent ?? "", /Inspecting 2026-12-02 vs 2026-11-25 · UTC/);
  const hits = cards[4]?.querySelectorAll("rect").filter(({ attrs }) => attrs.get("class") === "analytics-hit") ?? [];
  assert.equal(hits.length, 7);
  hits[1]?.events.get("click")?.();
  assert(cards.every(({ dataset }) => dataset.selected === "2026-11-28"));
  assert.match(scrub?.textContent ?? "", /Inspecting 2026-11-28 vs 2026-11-21 · UTC/);
  const previous = delivery.querySelectorAll("button").find(({ attrs }) => attrs.get("aria-label") === "Previous bucket");
  const next = delivery.querySelectorAll("button").find(({ attrs }) => attrs.get("aria-label") === "Next bucket");
  assert(previous && next);
  previous.events.get("click")?.();
  assert(cards.every(({ dataset }) => dataset.selected === "2026-11-27"));
  assert.equal(previous.disabled, true);
  next.events.get("click")?.();
  assert.equal(previous.disabled, false);

  const compare = delivery.querySelector(".analytics-toggle");
  compare?.events.get("click")?.();
  assert.equal(compare?.attrs.get("aria-pressed"), "false");
  assert.equal(delivery.querySelector(".analytics-scrub-full")?.textContent, "Inspecting 2026-11-28 · UTC");
  const ranges = delivery.querySelector(".seg")?.querySelectorAll("button") ?? [];
  ranges.find(({ textContent }) => textContent === "24h")?.events.get("click")?.();
  await browserTurn();
  assert(browser.calls.some(({ path }) => path === "/v1/analytics/summary?range=24h"));
  assert.equal(compare?.hidden, true);
  const cost = analyticsPanelsOf(view)[1];
  analyticsTabsOf(view)[1]?.events.get("click")?.();
  assert.equal(cost?.querySelector(".seg")?.querySelectorAll("button")[1]?.attrs.get("aria-pressed"), "true");
});

test("Analytics draws partial bars and lines and only compares complete days in the headlines", async (t) => {
  const fixture = analyticsFixture(t);
  const browser = await previewFunctions(true, fixture.responseFor, { hash: "#analytics", globals: fixture.globals });
  await browserTurn();
  const [delivery] = analyticsPanelsOf(browser.element("view"));
  assert(delivery);
  const cards = delivery.querySelectorAll(".analytics-multiple");
  assert.equal(cards.length, 6);
  const lastHit = cards[0]?.querySelectorAll("rect").filter(({ attrs }) => attrs.get("class") === "analytics-hit").at(-1);
  lastHit?.events.get("click")?.();
  for (const card of cards) {
    const text = previewText(card.querySelector(".analytics-readout")!);
    assert.match(text, /partial.*Today \(partial · excluded from delta\)/);
    assert.doesNotMatch(text, /%/);
  }
  const bars = cards[1]?.querySelectorAll("rect") ?? [];
  const partial = bars.find(({ attrs }) => attrs.get("stroke-dasharray") === "3 2");
  assert.equal(partial?.attrs.get("fill"), "transparent");
  assert.equal(String(partial?.attrs.get("stroke-width")), "1.8");
  const line = cards[3]?.querySelector(".analytics-plot");
  assert(line?.querySelectorAll("path").some(({ attrs }) => attrs.get("stroke") === "var(--trend-interactions)" && !attrs.has("stroke-dasharray")));
  assert(line?.querySelectorAll("path").some(({ attrs }) => attrs.get("stroke") === "var(--trend-interactions)" && attrs.get("stroke-dasharray") === "3 2"));
  assert(line?.querySelectorAll("circle").some(({ attrs }) => attrs.get("fill") === "var(--surface)"));
  const headlines = delivery.querySelectorAll(".kpi-cell").map(previewText);
  assert.equal(headlines[0], "Goals done 0");
  assert.match(headlines[1] ?? "", /PRs merged \+0% 3/);
  assert.match(headlines[2] ?? "", /Interactions \/ merged PR -25%/);
  assert.match(headlines[3] ?? "", /Decision Prompts \+0%.*\/ day.*Fixed Nov baseline · 53\/day/);
  assert.match(previewText(delivery), /Comparing 6 complete days vs prior 6 in UTC · today excluded/);
});

test("flexible Factory trends select seven series, retain exact values and persist only preferences", async () => {
  const storage = new Map<string, string>();
  const { functions } = await previewFunctions(true, undefined, { storage });
  const data = { granularity: "day", s5BaselinePerBucket: 2, spend: { unpricedShare: .2, partialBackfill: true },
    series: [
      { bucket: "2026-11-27", mergedPrs: 1, completedGoals: 1, typedMessages: 4,
        decisionPrompts: 2, ownerInteractions: 6, pricedUsd: 12.5, costPerGoalDone: 12.5 },
      { bucket: "2026-11-28", mergedPrs: 2, completedGoals: 1, typedMessages: 2,
        decisionPrompts: 1, ownerInteractions: 3, pricedUsd: null, costPerGoalDone: null },
    ] };
  const chart: PreviewTestElement = functions.flexibleFactoryChart(data);
  const pickerButton = previewNodes(chart).find((node) => node.tag === "button" && node.textContent === "Series (4)");
  assert(pickerButton);
  pickerButton.events.get("click")?.();
  const toggles = chart.children[1]?.children ?? [];
  assert.equal(toggles.length, 7);
  assert.deepEqual(toggles.filter((node) => node.attrs.get("aria-pressed") === "true").map((node) => node.attrs.get("aria-label")),
    ["Goals done", "PRs merged", "Decision prompts", "Total interactions"]);
  assert.match(previewText(chart), /20% of recorded steps unpriced/);
  assert.match(previewText(chart), /Partial spend history/);
  const ratioNote = chart.children.at(-1);
  assert(ratioNote?.hidden);
  toggles[5]?.events.get("click")?.();
  toggles[6]?.events.get("click")?.();
  assert.equal(ratioNote.hidden, false);
  assert.equal(ratioNote.textContent, "Window spend ÷ goals finished (not per-output cost).");
  const plot = chart.querySelector(".trend-plot");
  assert(plot);
  assert(plot.querySelectorAll("text").some(({ textContent }) => /^\$[\d.]+$/.test(textContent)),
    "the USD axis appears for dollar series");
  const normalized = previewNodes(chart).find((node) => node.tag === "button" && node.textContent === "Normalized");
  normalized?.events.get("click")?.();
  assert.equal(normalized?.attrs.get("aria-pressed"), "true");
  assert.match(previewText(chart), /100%/);
  const spendPoints = plot.querySelectorAll("circle").filter((node) => node.attrs.get("stroke") === "var(--trend-spend)");
  assert.equal(spendPoints.length, 1, "unavailable spend leaves a gap");
  chart.querySelector(".trend-inspect-nav")?.children[0]?.events.get("click")?.();
  assert.match(previewText(chart), /Spend: \$12\.50/);
  assert.match(previewText(chart), /Spend ÷ goals finished: \$12\.50/);
  assert.equal(storage.get("ostrom-preview-trends-normalized"), "true");
  assert.deepEqual(JSON.parse(storage.get("ostrom-preview-trends-series") ?? "[]"),
    ["completedGoals", "mergedPrs", "decisionPrompts", "ownerInteractions", "pricedUsd", "costPerGoalDone"]);
  assert(![...storage.keys()].some((key) => key.includes("snapshot") || key.includes("factory")));
  const rerender: PreviewTestElement = functions.flexibleFactoryChart(data);
  assert.match(previewText(rerender), /Series \(6\)/);
  assert.equal(previewNodes(rerender).find((node) => node.textContent === "Normalized")?.attrs.get("aria-pressed"), "true");
  const reloaded = await previewFunctions(true, undefined, { storage });
  const restored: PreviewTestElement = reloaded.functions.flexibleFactoryChart(data);
  assert.match(previewText(restored), /Series \(6\)/);
  assert.equal(previewNodes(restored).find((node) => node.textContent === "Normalized")?.attrs.get("aria-pressed"), "true");
});

test("flexible Factory trends scale the Nov baseline and sub-dollar USD without a Count axis", async () => {
  const data = { granularity: "day", s5BaselinePerBucket: 53, s5BaselineLabel: "Nov", series: [
    { bucket: "2026-11-27", label: "Nov 27", decisionPrompts: 1, pricedUsd: .25 },
    { bucket: "2026-11-28", label: "Nov 28", decisionPrompts: 2, pricedUsd: .5 },
  ] };
  const prompts = await previewFunctions(true, undefined, { storage: new Map([
    ["ostrom-preview-trends-series", '["decisionPrompts"]'],
  ]) });
  const promptChart: PreviewTestElement = prompts.functions.flexibleFactoryChart(data);
  const promptPlot = previewNodes(promptChart).find((node) => node.attrs.get("class") === "trend-plot");
  assert(promptPlot);
  assert.match(previewText(promptChart), /Nov baseline/);
  const baselineY = Number(previewNodes(promptPlot).find((node) => node.attrs.get("stroke-dasharray") === "4 3")?.attrs.get("y1"));
  assert.equal(baselineY, 181 - (181 - 12) * (53 / 80));
  assert(previewNodes(promptPlot).some((node) => node.tag === "text" && node.textContent === "80"));
  const usd = await previewFunctions(true, undefined, { storage: new Map([
    ["ostrom-preview-trends-series", '["pricedUsd"]'],
  ]) });
  const usdChart: PreviewTestElement = usd.functions.flexibleFactoryChart(data);
  const usdPlot = previewNodes(usdChart).find((node) => node.attrs.get("class") === "trend-plot");
  assert(usdPlot);
  const usdLabels = previewNodes(usdPlot).filter((node) => node.tag === "text" && String(node.attrs.get("y")) !== "207");
  assert.deepEqual(usdLabels.map((node) => node.textContent), ["$0", "$0.2", "$0.4", "$0.6", "$0.8"]);
  const hourly = await previewFunctions(true);
  const hourlyChart: PreviewTestElement = hourly.functions.flexibleFactoryChart({ granularity: "hour", series: [
    { bucket: "2026-11-28T09", label: "09:00", mergedPrs: 1 },
  ] });
  const hourlyReadout = previewNodes(hourlyChart).find((node) => node.className === "trend-readout");
  assert(hourlyReadout);
  assert.match(previewText(hourlyReadout), /09:00–10:00 · UTC/);
});

test("flexible Factory trends round count and USD axes up to readable ticks", async () => {
  const { functions } = await previewFunctions(true, undefined, { storage: new Map([
    ["ostrom-preview-trends-series", '["mergedPrs","pricedUsd"]'],
  ]) });
  const chart: PreviewTestElement = functions.flexibleFactoryChart({ granularity: "day", series: [
    { bucket: "2026-12-03", mergedPrs: 198, pricedUsd: 81.25 },
  ] });
  const plot = previewNodes(chart).find((node) => node.attrs.get("class") === "trend-plot");
  assert(plot);
  const ticks = previewNodes(plot).filter((node) => node.tag === "text" && String(node.attrs.get("y")) !== "207")
    .map((node) => node.textContent);
  assert.deepEqual(ticks, ["0", "$0", "50", "$25", "100", "$50", "150", "$75", "200", "$100"]);
});

test("chart plots follow a fine pointer and offer keyboard selection with a reset", async () => {
  const { functions } = await previewFunctions(true, undefined, { finePointer: true,
    storage: new Map([["ostrom-preview-trends-series", '["mergedPrs","pricedUsd"]']]) });
  const rows = [7, 13, 29].map((mergedPrs, index) => ({
    bucket: `2026-11-${20 + index}`, label: `Nov ${20 + index}`, mergedPrs, pricedUsd: mergedPrs,
    partial: index === 2,
  }));
  const metric = { key: "mergedPrs", label: "PRs merged", color: "--trend-prs", bars: true };
  const analytics: PreviewTestElement = functions.analyticsMultiples([metric], rows, [], {});
  const flexible: PreviewTestElement = functions.flexibleFactoryChart({ series: rows, granularity: "day" });
  const simple: PreviewTestElement = functions.chart(rows, [{ ...metric, field: metric.key, shape: "bar" }], "PRs merged");
  const spark: PreviewTestElement = functions.pulseTile("PRs merged", "29", [7, 13, 29], "#analytics");
  const fire = (node: PreviewTestElement, event: string, data: object = {}) => {
    const handler = node.events.get(event);
    assert(handler, event);
    Reflect.apply(handler, null, [{ preventDefault() {}, ...data }]);
  };
  const cases = [
    { plot: analytics.querySelector(".analytics-plot"), readout: analytics.querySelector(".analytics-readout"), first: 100 },
    { plot: flexible.querySelector(".trend-plot"), readout: flexible.querySelector(".trend-readout"), first: 156 },
    { plot: simple.querySelector(".chart-plot"), readout: simple.querySelector(".chart-readout"), first: 100 },
  ];
  for (const { plot, readout, first } of cases) {
    assert(plot && readout);
    plot.getBoundingClientRect = () => ({ width: 320, left: 40 });
    assert.equal(plot.tabIndex, 0);
    assert.match(previewText(readout), /Nov 21.*13/);
    fire(plot, "pointermove", { clientX: first, pointerType: "mouse" });
    assert.match(previewText(readout), /Nov 20.*7/);
    const inspected = readout.children[0];
    fire(plot, "pointermove", { clientX: first - 1, pointerType: "mouse" });
    assert.equal(readout.children[0], inspected);
    fire(plot, "pointermove", { clientX: 400, pointerType: "touch" });
    assert.match(previewText(readout), /Nov 20.*7/);
    fire(plot, "pointermove", { clientX: 400, pointerType: "mouse" });
    assert.match(previewText(readout), /Nov 22.*29/);
    fire(plot, "pointerleave", { pointerType: "mouse" });
    assert.match(previewText(readout), /Nov 21.*13/);
    for (const [key, label] of [["Home", "Nov 20"], ["ArrowRight", "Nov 21"], ["End", "Nov 22"],
      ["ArrowLeft", "Nov 21"], ["Home", "Nov 20"], ["Escape", "Nov 21"]] as const) {
      fire(plot, "keydown", { key });
      assert.match(previewText(readout), new RegExp(label));
    }
  }
  const trendPlot = flexible.querySelector(".trend-plot")!;
  const trendReadout = flexible.querySelector(".trend-readout")!;
  fire(trendPlot, "pointermove", { clientX: 165, pointerType: "mouse" });
  assert.match(previewText(trendReadout), /Nov 21/);
  flexible.querySelectorAll("button").find(({ textContent }) => textContent === "Normalized")?.events.get("click")?.();
  fire(trendPlot, "pointermove", { clientX: 165, pointerType: "mouse" });
  assert.match(previewText(trendReadout), /Nov 20/);

  const sparkPlot = spark.querySelector("svg")!;
  const range = spark.querySelector(".pulse-range")!;
  assert.equal(spark.tabIndex, 0);
  assert.equal(range.textContent, "7d 7–29");
  fire(sparkPlot, "pointermove", { clientX: 2, pointerType: "mouse" });
  assert.equal(range.textContent, "Day 1 of 3 · 7");
  fire(sparkPlot, "pointerleave", { pointerType: "mouse" });
  assert.equal(range.textContent, "7d 7–29");
  fire(spark, "focus");
  assert.equal(range.textContent, "Day 3 of 3 · 29");
  fire(spark, "keydown", { key: "ArrowLeft" });
  assert.equal(range.textContent, "Day 2 of 3 · 13");
  fire(spark, "keydown", { key: "Escape" });
  assert.equal(range.textContent, "7d 7–29");
  fire(spark, "keydown", { key: "Home" });
  assert.equal(range.textContent, "Day 1 of 3 · 7");
  fire(spark, "blur");
  assert.equal(range.textContent, "7d 7–29");
});

test("preview Factory ignores superseded and detached range responses", async () => {
  const initial = Promise.withResolvers<unknown>();
  const detached = Promise.withResolvers<unknown>();
  const store = PlatformStore.open(":memory:");
  const latest = store.readFactoryMetricsForRange({ range: "7d" }, "2026-11-28T13:00:00Z");
  store.close();
  const { functions, calls } = await previewFunctions(true, (path) => {
    if (path.endsWith("range=7d")) return initial.promise;
    if (path.endsWith("range=14d")) return detached.promise;
    return latest;
  });
  const target = mockPreviewElement("div");
  functions.rangeArea(target);
  const controls = target.children[0];
  const output = target.children[2];
  assert(controls && output);
  controls.children[0]?.events.get("click")?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.match(output.children[0]?.className ?? "", /kpi-grid/);
  const rendered = output.children[0];
  initial.resolve(latest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(output.children[0], rendered);

  controls.children[2]?.events.get("click")?.();
  const loading = output.children[0];
  assert.equal(loading?.textContent, "Loading Factory activity…");
  output.isConnected = false;
  detached.resolve(latest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(output.children[0], loading);
  assert.deepEqual(calls.map(({ path }) => path), ["7d", "24h", "14d"].map((range) => `/v1/factory?range=${range}`));
});

test("preview renders six Factory formulas and respects the observation baseline", async () => {
  const { functions } = await previewFunctions(true);
  const store = PlatformStore.open(":memory:");
  try {
    const data = store.readFactoryMetricsForRange({ range: "24h" }, "2026-11-28T13:00:00Z");
    const kpis: PreviewTestElement = functions.factoryKpis(data);
    const flatten = (node: PreviewTestElement): PreviewTestElement[] =>
      [node, ...node.children.flatMap(flatten)];
    assert.equal(kpis.children.length, 6);
    const buttons = flatten(kpis).filter((node) => node.tag === "button");
    assert.equal(buttons.length, 6);
    const formulas = flatten(kpis).filter((node) => node.className === "formula-pop");
    assert.equal(formulas.length, 6);
    assert(formulas.every(({ hidden }) => hidden));
    buttons[5]?.events.get("click")?.();
    assert.equal(buttons[5]?.attrs.get("aria-expanded"), "true");
    assert.equal(formulas[5]?.hidden, false);
    assert.match(formulas[5]?.textContent ?? "", /zero checks count as unverified/);
    const withoutBaseline = { ...data, ownerInteractionsPerUnit: { ...data.ownerInteractionsPerUnit, decisionPromptsPerDay: 20 } };
    assert.doesNotMatch(previewText(functions.factoryKpis(withoutBaseline)), /baseline|NaN%/);
    const unnamedBaseline = { ...withoutBaseline, s5BaselinePerDay: 40, s5BaselinePerBucket: 1.7 };
    assert.match(previewText(functions.factoryKpis(unnamedBaseline)), /-50% vs baseline/);
    const withBaselines = { ...unnamedBaseline, s5BaselineLabel: "Nov" };
    const promptKpi = flatten(functions.factoryKpis(withBaselines)).map(({ textContent }) => textContent).join(" ");
    assert.match(promptKpi, /-50% vs Nov/);
    assert.match(promptKpi, /Nov baseline 1\.7\/hr/);
    assert.match(promptKpi, /Nov baseline is 40\/day or 1\.7\/hr/);
  } finally {
    store.close();
  }
});

test("Factory tiles use concise summaries and matching weekly goal counts", async () => {
  const { functions } = await previewFunctions(true);
  const store = PlatformStore.open(":memory:");
  try {
    const data = store.readFactoryMetricsForRange({ range: "7d" }, "2026-11-28T13:00:00Z");
    const kpis: PreviewTestElement = functions.factoryKpis({ ...data, s5BaselinePerDay: 5.4, s5BaselinePerBucket: 5.4, s5BaselineLabel: "Nov",
      ownerInteractionsPerUnit: { ...data.ownerInteractionsPerUnit, ownerInteractions: 52, mergedPrs: 12, completedGoals: 2, decisionPrompts: 22, observedDays: 7 },
      weeklyGoalsHit: { completed: 4, total: 5, rate: 4 / 5 },
      goalCycleTime: { ...data.goalCycleTime, medianHours: 2.367, sampleSize: 6 },
      ciFailureRate: { ...data.ciFailureRate, failedPrs: 1, observedPrs: 47, totalPrs: 48, twoFailureStops: 0 },
      ciVerifiedMergeRate: { ...data.ciVerifiedMergeRate, verifiedMergedPrs: 30, observedMergedPrs: 31, totalMergedPrs: 32 },
    });
    const feet = previewNodes(kpis).filter(({ className }) => className === "kpi-foot");
    assert.deepEqual(Array.from(feet, ({ textContent }) => textContent), [
      "52 interactions · 12 PRs merged · 2 goals done", "Owner messages and prompts per merged PR. Lower means less owner involvement.",
      "22 prompts · 7d · Nov baseline 5.4/day", "Decision cards answered and secret prompts per day. Lower means fewer owner interruptions.", "4/5 goals done",
      "6 timed goals", "1/47 failed · 0 stops", "30/31 verified",
    ]);
    assert.equal(kpis.children[0]?.querySelector(".kpi-val")?.textContent, "4.3");
    assert.match(previewText(kpis.children[2]!), /80%/);
    assert.match(previewText(kpis.children[4]!), /47\/48 candidate PRs observed/);
    assert.match(previewText(kpis.children[5]!), /31\/32 merged PRs observed/);
  } finally {
    store.close();
  }
});

function previewNodes(node: PreviewTestElement): PreviewTestElement[] {
  return [node, ...node.children.flatMap(previewNodes)];
}
const previewText = (node: PreviewTestElement) => previewNodes(node).map(({ textContent }) => textContent)
  .filter(Boolean).join(" ").replace(/ {2,}/g, " ");
const costJargon = /\b(?:exact[\s\p{Pd}]*priced|source[\s\p{Pd}]*reported|coverage|metered|digest[\s\p{Pd}]*tokens)\b/iu;
function assertNoCostJargon(panel: PreviewTestElement) {
  assert.doesNotMatch(previewText(panel), costJargon);
  assert.equal(panel.querySelector(".data-health"), undefined);
  assert.equal(panel.querySelector(".live-semon-spend"), undefined);
}
const browserTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

function operationsFixture() {
  const occurredAt = "2026-11-20T09:00:00Z";
  const expiry = "2026-11-20T12:00:00Z";
  const lane = { id: "platform-id", slug: "platform", name: "Platform", status: "active", ownerAgentId: "manager" };
  const goal = {
    laneId: lane.id, weekStart: "2026-11-16", statement: "Ship the platform",
    metricName: "PRs merged", metricCurrent: 2, metricTarget: 4, metricUnit: "PRs", approvedDecisionId: "approval-1",
    weeklyPlan: { steps: [{ title: "Publish the spec" }, "Merge the follow-up"], nextStep: "Land the route swap" },
  };
  const decision = { id: "decision", laneId: lane.id, title: "Approve cutover", recommendation: "Approve the route swap",
    status: "pending", authority: "owner", urgency: "blocking_today", createdAt: occurredAt };
  const alerts = [
    { laneId: lane.id, ruleCode: "pr_green_ci", summary: "Draft CI alert", detail: { repository: "ORG/Platform", number: 2 }, createdAt: occurredAt },
    { laneId: lane.id, ruleCode: "two_failure_stop", summary: "Draft failure stop", detail: { repository: "org/platform", number: 2 }, createdAt: occurredAt },
    { laneId: lane.id, ruleCode: "budget_warning", summary: "Budget warning", createdAt: expiry },
    { laneId: null, ruleCode: "two_failure_stop", detail: { repository: "ORG/Platform", number: 1 }, summary: "Real failure stop", createdAt: occurredAt },
    { laneId: null, ruleCode: "two_failure_stop", detail: { repository: "org/platform", number: 1 }, summary: "Newer failure stop", createdAt: expiry },
  ];
  const check = { repository: "org/platform", number: 1, rollupState: "failure", failedChecks: 2, totalChecks: 5,
    isDraft: false, lastCheckedAt: occurredAt };
  const linked = [
    { prHost: "github.com", repository: "ORG/Platform", number: 1, state: "open", title: "Route swap", url: "https://github.com/ORG/Platform/pull/1" },
    { prHost: "github.com", repository: "org/platform", number: 2, state: "open", title: "Draft fix", isDraft: true },
    { prHost: "github.com", repository: "org/platform", number: 3, state: "merged", title: "Older merge" },
    { prHost: "github.com", repository: "org/platform", number: 4, state: "open", title: "Unchecked change", url: "https://foreign.example/threads/4" },
    { prHost: "gitlab.com", repository: "org/platform", number: 9, state: "open", title: "Foreign PR" },
  ];
  const friction = [
    { laneId: lane.id, kind: "gate_block", summary: "Missing CI signal", createdAt: occurredAt },
    { laneId: "other", kind: "correction", summary: "Other lane friction", createdAt: occurredAt },
  ];
  const spend = { status: "available", preferredUsd: 120, usdEst: 125, sourceReportedUsd: 119, billedUsd: 120,
    coverage: "partial", source: "semon", observedAt: occurredAt, unpricedCount: 3, sessionCount: 2,
    unlinkedRunCount: 4, missingSnapshotCount: 1, staleSnapshotCount: 0 };
  const budgets = [
    { id: "team-cap", scopeKind: "team", scopeId: null, period: "monthly", capUsd: 100, enabled: true, spend },
    { id: "lane-cap", scopeKind: "lane", scopeId: lane.id, period: "weekly", capUsd: 10, enabled: false,
      spend: { ...spend, observedAt: undefined, preferredUsd: null } },
    { id: "daily-cap", scopeKind: "team", scopeId: null, period: "daily", capUsd: 2, enabled: false,
      spend: { status: "unavailable" } },
  ];
  const stalled = { id: "stalled", agentId: "manager", laneId: lane.id, status: "running", model: "Sol", startedAt: occurredAt };
  const providerFreshness: SourceFreshness[] = [
    { key: "semon:claude", source: "Semon · Claude", group: "semon", lastSuccessAt: occurredAt, stale: true, error: null, status: "stale", cause: null },
  ];
  const sourceFreshness: SourceFreshness[] = [
    ...providerFreshness,
    { key: "github:prs", source: "GitHub PRs", group: "github", lastSuccessAt: expiry, stale: true, error: null, status: "stale", cause: null },
  ];
  const health = {
    sourceFreshness,
    hosts: [{ hostId: "east", label: "East", connectionState: "auth_expired", serverVersion: "1.2.3", tokenExpiresAt: expiry,
      partialCoverage: true, lastError: "OAuth refresh failed" }, { hostId: "west", label: "West", connectionState: "connected" }],
    agents: [
      { id: "worker", laneId: lane.id, label: "A Worker", role: "worker", status: "active", hostId: "east", externalRef: "env/worker-thread" },
      { id: "manager", laneId: null, label: "Z Manager", role: "lane_manager", status: "waiting", hostId: "east", externalRef: "env/manager-thread" },
      { id: "release-thread", laneId: null, label: "Release thread", role: "worker", status: "idle", hostId: "east", externalRef: "env/mcp:launch:one" },
    ],
    activeRuns: [stalled, { id: "active", agentId: "missing", status: "running", model: "Luna", startedAt: expiry, externalRunRef: "external-run" }],
    stalledRuns: [stalled],
    waits: [
      { hostId: "east", threadId: "mcp:launch:one", kind: "user_input", questions: [{ question: "Ship it?" }], occurredAt },
      { hostId: "east", threadId: "mcp:launch:two", kind: "approval", questions: [], occurredAt },
      { hostId: "east", threadId: "thread:delegated-task:command%3Amcp%3Alaunch%3Aone%3Achild", kind: "approval", questions: [], occurredAt },
    ],
    policyAlerts: alerts, pendingOwnerDecisions: [decision], githubPrs: [check,
      { ...check, number: 2, isDraft: true }, { ...check, number: 5, rollupState: "success" },
      { ...check, number: 6, rollupState: "pending" }],
    budgets, spend,
  };
  const store = PlatformStore.open(":memory:");
  const now = "2026-11-28T13:00:00Z";
  const factory = store.readFactoryMetricsForRange({ range: "7d" }, now);
  factory.spend.rollupPaused = false;
  const analytics = store.readAnalyticsSummary({ range: "7d" }, now);
  store.close();
  function responseFor(path: string): unknown {
    if (/^\/v1\/(dashboard|health\/summary|semon\/analytics|lanes\/[^/]+\/detail)\?tz=/.test(path)) path = path.split("?")[0]!;
    if (path === "/v1/hosts" || path === "/v1/reminders") return [];
    if (path === "/v1/semon/analytics") return null;
    if (path.startsWith("/v1/checkpoints?")) return [];
    if (path.startsWith(recentPath + "?")) return { items: [], canMarkSeen: false, hasMore: false };
    if (path === "/v1/adoption") return { products: [], publishedPosts: { posts: [] }, pageViews: [], publications: [] };
    if (path.startsWith("/v1/decisions?")) return [decision];
    if (path === "/v1/health/summary") return health;
    if (path === "/v1/dashboard" || path.startsWith("/v1/dashboard?")) return {
      generatedAt: new Date().toISOString(), spend: { windows: [], planSpend: null }, waits: [], sourceFreshness,
      hosts: health.hosts, agents: health.agents, activeRuns: health.activeRuns, stalledRuns: health.stalledRuns,
      pendingOwnerDecisions: health.pendingOwnerDecisions, githubPrs: health.githubPrs,
    };
    if (path === "/v1/prs?state=open&limit=200") return linked.filter(({ state }) => state === "open");
    if (path.startsWith("/v1/prs?openOrSince=")) return linked;
    if (path === "/v1/friction?status=open") return friction;
    if (path === "/v1/lanes") return [lane];
    if (path === "/v1/goals") return [goal];
    if (path === "/v1/lanes/platform/detail") return {
      lane, currentWeekGoal: null, prs: linked.slice(0, 1), timeline: [], spend, decisions: [decision],
    };
    if (path.startsWith("/v1/factory?")) return factory;
    if (path === "/v1/analytics/summary" || path.startsWith("/v1/analytics/summary?")) return analytics;
    if (path.startsWith("/v1/spend/summary?")) return { ...spend, providerFreshness };
    if (path.startsWith("/v1/digest?")) {
      const window = new URLSearchParams(path.split("?")[1]).get("window");
      return { window, markdown: `# Digest ${window}\n<script>text</script>`, sections: { lanes: [{ ...lane, goal }], policyAlerts: alerts } };
    }
    assert.fail(`Unexpected API read ${path}`);
  }
  return { responseFor, occurredAt, expiry, goal, alerts, lane, health };
}

async function v32Recording() {
  return JSON.parse(await readFile(new URL("../../qa/fixtures/recorded-live-v1.json", import.meta.url), "utf8")) as {
    capturedAt: string;
    responses: {
      "/v1/semon/analytics": ReturnType<typeof readSemonAnalytics>;
      "/v1/analytics/summary": AnalyticsSummaryResponse;
    };
  };
}

test("Lanes labels Semon task pricing, filters rows, and distinguishes failed refreshes from missing data", async () => {
  const fixture = operationsFixture();
  const { capturedAt, responses } = await v32Recording();
  const semon = responses["/v1/semon/analytics"];
  let now = Date.parse(capturedAt);
  class FixtureDate extends Date {
    static override now() { return now; }
  }
  let failure = 0;
  let data = semon;
  const start = () => previewFunctions(true, (path) =>
    path === "/v1/semon/analytics" ? data : fixture.responseFor(path), {
    hash: "#lanes", globals: { Date: FixtureDate },
    respond: (path) => path === "/v1/semon/analytics" && failure ? { ok: false, status: failure } : undefined,
  });
  const browser = await start();
  const view = browser.element("view");
  await browserTurn();
  const board = view.querySelector(".task-board")!;
  const rows = () => board.querySelectorAll(".task-row");
  const choose = (label: string) => controlTestButton(board.querySelector(".seg")!, label).events.get("click")?.();
  assert.equal(rows().length, 3);
  assert.match(previewText(board), /Planned work 66\.7% 2 planned · 1 unplanned.*Estimate accuracy 0\.93× Actual vs estimate across 1 completed task.*Past ETA 1 1 past target ETA, needs update/);
  assert.match(previewText(rows()[0]!), /\$0\.42 · partly priced/);
  assert.match(previewText(rows()[1]!), /not priced/);
  assert.doesNotMatch(previewText(rows()[1]!), /\$0/);
  assert.match(previewText(rows()[2]!), /\$1\.28 exact/);
  choose("Past ETA");
  assert.equal(rows().length, 1);
  assert.match(previewText(rows()[0]!), /Documentation/);
  choose("Done");
  assert.equal(rows().length, 1);
  assert.match(previewText(rows()[0]!), /Release Engineering/);
  choose("Open");
  assert.equal(rows().length, 2);
  choose("All");

  failure = 502;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(rows().length, 3);
  assert.match(previewText(board), /Showing saved task data · Updated\s+just now\s+· live update unavailable/);
  now += 61_000;
  browser.timers.get(1000)?.();
  assert.match(previewText(board), /Showing saved task data · Updated\s+1m ago/);
  const cold = await start();
  await browserTurn();
  const coldBoard = cold.element("view").querySelector(".task-board")!;
  assert.match(previewText(coldBoard), /Task summary unavailable right now\./);
  assert.equal(coldBoard.querySelectorAll(".kpi-cell").length, 0);
  failure = 0;
  data = { ...semon, tasks: null };
  cold.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(coldBoard), /No task snapshot synced yet\./);
  failure = 404;
  cold.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(coldBoard.hidden, true);
});

test("Tasks labels the synced report's schema version and window", async (t) => {
  const fixture = operationsFixture();
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  for (const [report, label] of [
    [semonTasksV2Fixture(false, 7), /Semon tasks v2 · 7d · Observed/],
    [semonTasksFixture(), /Semon tasks v1 · 30d · Observed/],
  ] as const) {
    store.upsertSemonAnalyticsSnapshot({
      endpoint: "tasks", schemaVersion: report.schema, asiSnapshot: report.asiSnapshot,
      generatedAt: report.generatedAt, fetchedAt: report.generatedAt, payloadJson: JSON.stringify(report),
    });
    const semon = readSemonAnalytics(store);
    const browser = await previewFunctions(true, (path) => path === "/v1/semon/analytics"
      ? semon : fixture.responseFor(path), { hash: "#lanes" });
    await browserTurn();
    assert.match(previewText(browser.element("view").querySelector(".task-board")!), label);
  }
});

test("Tasks reports insufficient estimate data when no completed task has both values", async () => {
  const fixture = operationsFixture();
  const { responses } = await v32Recording();
  const semon = responses["/v1/semon/analytics"];
  const tasks = semon.tasks!;
  const browser = await previewFunctions(true, (path) => path === "/v1/semon/analytics" ? {
    ...semon, tasks: { ...tasks, tasks: tasks.tasks.map((task) => task.status === "done" ? { ...task, estimateMinutes: 0 } : task) },
  } : fixture.responseFor(path), { hash: "#lanes" });
  await browserTurn();
  assert.match(previewText(browser.element("view").querySelector(".task-board")!),
    /Estimate accuracy — Insufficient data — no completed tasks with both actual and estimate/);
});

test("Tasks restores the Past ETA filter after returning from a lane", async () => {
  const fixture = operationsFixture();
  const { responses } = await v32Recording();
  const browser = await previewFunctions(true, (path) => path === "/v1/semon/analytics"
    ? responses[path] : fixture.responseFor(path), { hash: "#lanes", mobile: true });
  await browserTurn();
  const view = browser.element("view");
  const board = () => view.querySelector(".task-board")!;
  const header = () => board().querySelector(".inline-header")!;
  assert.equal(header().children[0]?.textContent, "Tasks");
  pickPhoneMenu(header(), "Task filter", "Past ETA");
  browser.click(view.querySelector(".fleet-card")!);
  await browserTurn();
  assert.equal(browser.element("back-btn").attrs.get("aria-label"), "Back to Lanes");
  browser.element("back-btn").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(header()), /Past ETA ▾/);
  assert.equal(board().querySelectorAll(".task-row").length, 1);
  assert.match(previewText(board().querySelector(".task-row")!), /Documentation/);
});

test("Analytics Quality explains feedback and audits, and System Data Health shows pricing diagnostics", async (t) => {
  const { capturedAt, responses } = await v32Recording();
  const fixture = analyticsFixture(t, capturedAt);
  const semon = responses["/v1/semon/analytics"];
  const summary = responses["/v1/analytics/summary"];
  let audit = { ...summary.quality.auditFreshness, lastSuccessAt: "2026-12-01T14:20:00.000Z",
    status: "fresh", stale: false, cause: "Latest audit (a1) within 7d limit" };
  let daemon = { restarts1h: 0 as number | null, alertThreshold1h: 3 as number | null, alertRule: "SemonMaterializeDaemonRestartLoop", alertActive: false,
    exceedsThreshold: false, cause: "0 restarts in 1h (alert fires above 3/1h)" };
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/semon/analytics") return semon;
    if (path.startsWith("/v1/analytics/summary")) return { ...summary, quality: { ...summary.quality, auditFreshness: audit } };
    if (path === "/v1/dashboard") return {
      ...Object(fixture.responseFor(path)), sourceFreshness: [], hostMetrics: { semonMaterializeDaemon: daemon },
    };
    return fixture.responseFor(path);
  }, { hash: "#analytics/quality", globals: fixture.globals });
  await browserTurn();
  const [, cost, quality] = analyticsPanelsOf(browser.element("view"));
  const detail = (title: string) => quality!.querySelectorAll(".analytics-detail-row")
    .find((row) => row.querySelector("strong")?.textContent === title)!;
  assert.match(previewText(detail("Worker session duration")), /-22% faster.*Median 5m 20s · p90 14m.*Semon pilot · 22% faster than prior window/);
  assert.match(previewText(detail("Owner decision wait")), /\+18% slower.*2 open.*Ostrom decisions · 18% slower/);
  assert.match(previewText(detail("Task turnaround")), /Median 1h 12m.*worker median 17m · 1 past ETA.*no prior baseline/);
  assert.match(previewText(detail("Dispatch → merge")), /Unchanged.*GitHub \+ pilot · Unchanged/);
  const daemonRow = () => detail("Semon materialize daemon");
  assert.match(previewText(daemonRow()), /0 restarts \/ 1h.*alert fires above 3\/1h.*SemonMaterializeDaemonRestartLoop \(>3\/1h\)/);
  assert.equal(daemonRow().querySelector(".pill")?.className, "pill good");
  assert.match(previewText(detail("Semon checkpoints lag")), /4\/4 active healthy.*0 pending backlog$/);
  assert.match(previewText(detail("Dated quality audit")), /Fresh · 3d ago Latest audit \(a1\) within 7d limit Alerts after 7 days/);

  daemon = { ...daemon, restarts1h: null, alertThreshold1h: null, alertActive: true, exceedsThreshold: true, cause: "Restart loop detected" };
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(daemonRow()), /Alert firing Restart loop detected Alert rule: SemonMaterializeDaemonRestartLoop$/);
  assert.equal(daemonRow().querySelector(".pill")?.className, "pill err");
  audit = { ...audit, lastSuccessAt: "2026-11-26T14:20:00.000Z" };
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  const staleAudit = previewText(detail("Dated quality audit"));
  assert.match(staleAudit, /Stale · 8d ago Latest audit is 8d old \(exceeds 7d limit\)/);
  assert.doesNotMatch(staleAudit, /within 7d limit/);
  assert(!cost!.querySelector(".live-semon-spend"));
  browser.navigate("#system?tab=data-health");
  await browserTurn();
  const liveSpend = browser.element("view").querySelector(".live-semon-spend")!;
  assert.match(previewText(liveSpend), /Semon API snapshot 2643 · as of 2026-12-04 14:16 UTC.*\$74\.12.*\$52\.65.*96\.4%.*3\.6% unpriced \(360 of 10,360 steps unpriced; below 5% alert cap\)/);
});

test("Analytics panels load independently and Cost retains only the current query's last good spend", async (t) => {
  const now = "2026-12-03T09:00:00.000Z";
  const fixture = analyticsFixture(t, now);
  const factoryGate = Promise.withResolvers<void>();
  const semonGate = Promise.withResolvers<void>();
  const oldRange = Promise.withResolvers<void>();
  const newRange = Promise.withResolvers<void>();
  let initial = true;
  let holdRanges = false;
  let mode: "priced" | "degraded" | "no goals" = "priced";
  let failSemon = false;
  let factoryAmount = 24;
  const browser = await previewFunctions(true, (path) => {
    const response = fixture.responseFor(path);
    if (path === "/v1/semon/analytics" && initial) return semonGate.promise.then(() => response);
    if (path.startsWith("/v1/factory?")) {
      const { spend, ownerInteractionsPerUnit, ...factory } = response as FactoryResponse;
      const pricedUsd = mode === "degraded" ? null : factoryAmount;
      const result = { ...factory, todayPricedUsd: 8, todayTimeZone: "UTC", todaySpendDate: now.slice(0, 10),
        ownerInteractionsPerUnit: { ...ownerInteractionsPerUnit, completedGoals: mode === "no goals" ? 0 : ownerInteractionsPerUnit.completedGoals },
        spend: { ...spend, todayObservedAt: now, observedAt: now, pricedUsd,
          completedGoals: mode === "no goals" ? 0 : 2, mergedPrs: 4,
          costPerGoalDone: mode === "priced" ? factoryAmount / 2 : null, costPerMergedPr: pricedUsd === null ? null : pricedUsd / 4,
          missingReason: mode === "degraded" ? "Unavailable" : mode === "no goals" ? "No goals done in this range" : undefined },
      };
      if (initial) return factoryGate.promise.then(() => result);
      if (holdRanges) return (path.includes("range=30d") ? newRange : oldRange).promise.then(() => result);
      return result;
    }
    if (path.startsWith("/v1/analytics/summary") && mode === "degraded") {
      const summary = response as AnalyticsSummary;
      return { ...summary, spend: { ...summary.spend, pricedUsd: null, missingReason: "Unavailable" } };
    }
    return response;
  }, { hash: "#analytics/cost?range=custom", globals: fixture.globals, trackConnections: true,
    respond: (path) => failSemon && path === "/v1/semon/analytics" ? { ok: false, status: 503 } : undefined });
  await browserTurn();

  const view = browser.element("view");
  const panels = mountedPanels(view);
  assert.deepEqual([...panels.keys()], ["delivery", "cost", "quality", "adoption", "health"]);
  const cost = panels.get("cost")!;
  const body = cost.querySelector(".panel-body")!;
  const date = cost.querySelector(".custom-bar")!.querySelector("input")!;
  const values = () => body.querySelectorAll(".kpi-val").slice(0, 4).map(({ textContent }) => textContent);
  const refresh = () => browser.element("refresh-view").events.get("click")?.();
  date.focus();
  editField(date, "2026-11-24");
  assert.equal(panelCounts(panels).adoption, 1);
  assert.equal(panelCounts(panels).delivery, 0);
  assert.equal(hasSkeleton(body), true);

  factoryGate.resolve();
  await browserTurn();
  assert.equal(panelCounts(panels).delivery, 1);
  assert.equal(panelCounts(panels).cost, 1);
  assert.equal(panelCounts(panels).quality, 0);
  semonGate.resolve();
  await browserTurn();
  initial = false;
  assert.deepEqual(values(), ["$24.00", "$8.00", "$12.00", "$6.00"]);
  assert.equal(body.querySelectorAll(".kpi-cell").find(({ dataset }) => dataset.drillTarget === "cost-per-goal")
    ?.querySelector(".kpi-foot")?.textContent, "2 goals");
  assert.equal(browser.focused, date);
  assert.equal(date.value, "2026-11-24");
  assert.equal(date.isConnected, true);
  const good = panelCounts(panels);
  const goodKpis = body.querySelector(".kpi-grid");

  mode = "degraded";
  browser.timers.get(30_000)?.();
  assert.match(previewText(cost), /Updating…/);
  await browserTurn();
  assert.equal(body.querySelector(".kpi-grid"), goodKpis);
  assert.deepEqual(values(), ["$24.00", "$8.00", "$12.00", "$6.00"]);
  assert.match(previewText(cost), /Spend is out of date/);
  assert.deepEqual(panelCounts(panels), good);

  mode = "priced";
  failSemon = true;
  refresh();
  await browserTurn();
  assert.equal(body.querySelector(".kpi-grid"), goodKpis);
  assert.equal(body.querySelector(".load-error"), undefined);
  assert.equal(panelCounts(panels).cost, good.cost);
  assert.equal(browser.focused, date);
  assert.equal(date.value, "2026-11-24");

  failSemon = false;
  mode = "no goals";
  refresh();
  await browserTurn();
  assert.deepEqual(values(), ["$24.00", "$8.00", "$6.00"]);
  assert.match(previewText(body), /Spend ÷ goals finished unavailable — no goals completed in this period/);
  assert.doesNotMatch(previewText(cost), /Spend is out of date/);
  assert.equal(panelCounts(panels).cost, good.cost! + 1);

  mode = "priced";
  holdRanges = true;
  factoryAmount = 48;
  refresh();
  const older = browser.calls.filter(({ path }) => path === "/v1/factory?range=7d").at(-1)!;
  factoryAmount = 36;
  controlTestButton(cost, "30d").events.get("click")?.();
  assert.equal(older.options.signal?.aborted, true);
  assert.equal(mountedPanels(view).get("cost"), cost);
  assert.equal(cost.querySelector(".panel-body"), body);
  assert.equal(cost.querySelector(".custom-bar")?.querySelector("input"), date);
  assert.equal(hasSkeleton(body), true);
  assert.deepEqual(values(), []);

  newRange.resolve();
  await browserTurn();
  assert.deepEqual(values(), ["$36.00", "$8.00", "$18.00", "$9.00"]);
  const settled = panelCounts(panels);
  oldRange.resolve();
  await browserTurn();
  assert.deepEqual(panelCounts(panels), settled);
  assert.deepEqual(values(), ["$36.00", "$8.00", "$18.00", "$9.00"]);
});

test("Cost names a failed spend refresh and keeps the previous total when available", async (t) => {
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /#analytics-cost:has\(\.load-error:not\(:empty\)\) \.card-freshness \{ display: none \}/);
  const fixture = analyticsFixture(t);
  let mode: "degraded" | "healthy" = "degraded";
  const browser = await previewFunctions(true, (path) => {
    const response = fixture.responseFor(path);
    if (path.startsWith("/v1/factory?")) {
      const { spend, ...factory } = response as FactoryResponse;
      return { ...factory, spend: { ...spend, pricedUsd: mode === "degraded" ? null : 24,
        stale: mode === "degraded", missingReason: mode === "degraded" ? "Unavailable" : undefined } };
    }
    return response;
  }, { hash: "#analytics/cost", globals: fixture.globals, trackConnections: true });
  await browserTurn();

  const cost = mountedPanels(browser.element("view")).get("cost")!;
  const marker = cost.querySelector(".panel-updating")!;
  assert.match(previewText(cost), /Spend Unavailable/);
  assert.equal(cost.querySelector(".load-error")?.textContent, "Spend unavailable — the latest data couldn’t be loaded.");
  assert.equal(marker.textContent, "");

  mode = "healthy";
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(cost), /Spend \$24\.00/);
  assert.doesNotMatch(previewText(cost), /Spend is out of date/);
  assert.equal(marker.textContent, "");

  mode = "degraded";
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(cost), /Spend is out of date/);
  assert.equal(marker.textContent, "");
  assert.equal(cost.querySelectorAll(".load-error").length, 1);
});

test("Cost shows cached spend while it updates in the background", async (t) => {
  const now = "2026-12-03T09:00:00.000Z";
  const observedAt = "2026-12-03T08:59:30.000Z";
  const fixture = analyticsFixture(t, now);
  for (const status of ["missing", "error"]) {
    await t.test(`dashboard spend source status is ${status}`, async () => {
      const browser = await previewFunctions(true, (path) => {
        const response = fixture.responseFor(path);
        if (path === "/v1/dashboard") return {
          ...Object(response), sourceFreshness: [{ key: "semon:spend", source: "Spend", status, lastSuccessAt: null,
            error: status === "error" ? "The last request timed out" : null }],
        };
        if (!path.startsWith("/v1/factory?")) return response;
        const factory = response as FactoryResponse;
        return { ...factory, spend: { ...factory.spend, pricedUsd: 24, observedAt, stale: true } };
      }, { hash: "#analytics/cost", globals: fixture.globals, trackConnections: true });
      await browserTurn();

      const cost = mountedPanels(browser.element("view")).get("cost")!;
      assert.match(previewText(cost), /Spend \$24\.00/);
      assert.equal(cost.querySelector(".load-error"), undefined);
      assert.equal(cost.dataset.freshnessSource, "semon:spend");
      assert.equal(cost.dataset.freshnessState, "stale");
      const freshness = cost.querySelector(".card-freshness");
      const trigger = freshness?.querySelector(".stale-dot-btn");
      const detail = freshness?.querySelector(".stale-dot-detail");
      assert(freshness && trigger && detail);
      assert.equal(cost.hidden, false);
      assert.equal(freshness.hidden, false);
      assert.equal(trigger.hidden, false);
      assert.equal(trigger.getAttribute("aria-label"), "Spend data is stale");
      trigger.events.get("click")?.();
      assert.equal(detail.hidden, false);
      assert.equal(detail.querySelector("p")?.textContent, "Spend data is stale — updating in background");
      assert.doesNotMatch(previewText(detail), /just now old/);
    });
  }
});

test("An optional diagnostics outage does not mark the Cost panel stale", async (t) => {
  const fixture = analyticsFixture(t);
  let degraded = true;
  const browser = await previewFunctions(true, (path) => {
    const response = fixture.responseFor(path);
    if (path.startsWith("/v1/factory?")) {
      const { spend, ...factory } = response as FactoryResponse;
      return { ...factory, spend: { ...spend, pricedUsd: degraded ? null : 24,
        stale: false, missingReason: degraded ? "Unavailable" : undefined } };
    }
    return response;
  }, { hash: "#analytics/cost", globals: fixture.globals, trackConnections: true,
    respond: (path) => degraded && path.startsWith("/v1/semon/analytics") ? { ok: false, status: 503 } : undefined });
  await browserTurn();

  const cost = mountedPanels(browser.element("view")).get("cost")!;
  const marker = cost.querySelector(".panel-updating")!;
  assert.match(previewText(cost), /Spend Unavailable/);
  assert.doesNotMatch(previewText(cost), /Spend is out of date/);
  assert.equal(marker.textContent, "");

  degraded = false;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(cost), /Spend \$24\.00/);
  assert.doesNotMatch(previewText(cost), /Spend is out of date/);
  assert.equal(marker.textContent, "");
});

test("System Data Health keeps saved pricing diagnostics during a feed outage and clears the notice on recovery", async (t) => {
  const { capturedAt, responses } = await v32Recording();
  const fixture = analyticsFixture(t, capturedAt);
  let data = responses["/v1/semon/analytics"];
  let unavailable = false;
  const browser = await previewFunctions(true, (path) =>
    path === "/v1/semon/analytics" ? data : fixture.responseFor(path), {
    hash: "#system?tab=data-health", globals: fixture.globals,
    respond: (path) => unavailable && path === "/v1/semon/analytics" ? { ok: false, status: 502 } : undefined,
  });
  await browserTurn();
  const spend = () => previewText(browser.element("view").querySelector(".live-semon-spend")!);
  const refresh = async () => { browser.element("refresh-view").events.get("click")?.(); await browserTurn(); };
  assert.match(spend(), /Semon API snapshot 2643/);
  unavailable = true;
  await refresh();
  assert.match(spend(), /Semon API snapshot 2643.*Showing saved Semon spend.*live update unavailable/);
  unavailable = false;
  data = { ...data, spend: { ...data.spend!, snapshot: "2644" } };
  await refresh();
  assert.match(spend(), /Semon API snapshot 2644/);
  assert.doesNotMatch(spend(), /live update unavailable/);
});

test("Analytics Quality preserves cached checkpoints during an isolated feed outage", async (t) => {
  const { capturedAt, responses } = await v32Recording();
  const fixture = analyticsFixture(t, capturedAt);
  let now = Date.parse(capturedAt);
  class FixtureDate extends Date { static override now() { return now; } }
  let data = responses["/v1/semon/analytics"];
  let unavailable = false;
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/semon/analytics") return data;
    if (path === "/v1/dashboard") return { ...Object(fixture.responseFor(path)), sourceFreshness: [] };
    return fixture.responseFor(path);
  }, {
    hash: "#analytics/quality", globals: { Date: FixtureDate },
    respond: (path) => unavailable && path === "/v1/semon/analytics" ? { ok: false, status: 502 } : undefined,
  });
  await browserTurn();
  const quality = analyticsPanelsOf(browser.element("view"))[2]!;
  const checkpoints = () => quality.querySelectorAll(".analytics-detail-row")
    .find((row) => row.querySelector("strong")?.textContent === "Semon checkpoints lag")!;
  const refresh = async () => { browser.element("refresh-view").events.get("click")?.(); await browserTurn(); };
  assert.match(previewText(checkpoints()), /4\/4 active healthy/);
  unavailable = true;
  await refresh();
  assert.match(previewText(checkpoints()), /4\/4 active healthy.*Showing saved Semon checkpoints.*live update unavailable/);
  assert.equal(checkpoints().querySelector(".pill")?.className, "pill warn");
  now += 61_000;
  browser.timers.get(1000)?.();
  assert.match(previewText(checkpoints()), /Showing saved Semon checkpoints · Updated\s+1m ago/);
  unavailable = false;
  const snapshot = data.checkpoints!;
  data = { ...data, checkpoints: { ...snapshot, sources: [{ ...snapshot.sources[0]!, status: "quiet", pendingBacklog: 0 }] } };
  await refresh();
  assert.match(previewText(checkpoints()), /Quiet · 1 source All 1 checkpoint source is quiet \(no recent activity\)/);
  assert.doesNotMatch(previewText(checkpoints()), /Showing saved Semon checkpoints/);
});

test("an unconfigured Semon integration shows optional states and generic plan allocation", async (t) => {
  const fixture = analyticsFixture(t, undefined, { fixedPromptBaseline: false });
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/semon/analytics") return { snapshots: [], spend: null, checkpoints: null, tasks: null };
    if (path === "/v1/dashboard" || path === "/v1/health/summary") {
      return { ...Object(fixture.responseFor(path)), hasSemonDigest: false, sourceFreshness: [] };
    }
    return fixture.responseFor(path);
  }, { hash: "#lanes", globals: fixture.globals });
  await browserTurn();
  const view = browser.element("view");
  const tasks = view.querySelector(".task-board")!;
  assert.equal(tasks.hidden, false);
  assert.match(previewText(tasks), /Not connected · optional Semon integration/);

  browser.navigate("#analytics/cost");
  await browserTurn();
  const [delivery, cost, quality] = analyticsPanelsOf(view);
  assert.match(previewText(delivery!), /Daily average/);
  assert.doesNotMatch(previewText(delivery!), /Dotted line/);
  assertNoCostJargon(cost!);
  assert(cost!.querySelectorAll("h2").some(({ textContent }) => textContent === "Plan allocation"));
  assert.match(previewText(quality!), /Semon: Not connected \(optional\)/);

  browser.navigate("#system?tab=data-health");
  await browserTurn();
  assert.match(previewText(view), /Semon · Not connected \(optional\)/);

  const connected = await previewFunctions(true, (path) => {
    if (path === "/v1/semon/analytics") return { snapshots: [], completeness: {}, spend: null, checkpoints: null, tasks: null };
    if (path === "/v1/dashboard" || path === "/v1/health/summary") {
      return { ...Object(fixture.responseFor(path)), hasSemonDigest: false, sourceFreshness: [{ group: "semon" }] };
    }
    return fixture.responseFor(path);
  }, { hash: "#system?tab=data-health", globals: fixture.globals });
  await browserTurn();
  const health = connected.element("view");
  assert.match(previewText(health), /Live Semon Spend & Pricing Coverage Unavailable/);
  assert.doesNotMatch(previewText(health), /\$52\.65/);
});

test("Analytics distinguishes an uncached Semon outage from a successful empty snapshot", async (t) => {
  const fixture = analyticsFixture(t);
  let failure = 502;
  const browser = await previewFunctions(true, (path) => path === "/v1/semon/analytics"
    ? { spend: null, checkpoints: null, tasks: null } : fixture.responseFor(path), {
    hash: "#analytics/quality", globals: fixture.globals,
    respond: (path) => failure && path === "/v1/semon/analytics" ? { ok: false, status: failure } : undefined,
  });
  await browserTurn();
  const [, cost, quality] = analyticsPanelsOf(browser.element("view"));
  assertNoCostJargon(cost!);
  assert.match(previewText(quality!), /Semon checkpoints lag Unavailable Live Semon analytics unavailable right now\./);
  assert.doesNotMatch(previewText(quality!), /checkpoints snapshot not synced/);

  failure = 0;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assertNoCostJargon(cost!);
  assert.match(previewText(quality!), /Semon checkpoints lag Not synced Semon checkpoints snapshot not synced yet\./);

  failure = 404;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assertNoCostJargon(cost!);
});

test("quality source freshness uses a seven-day threshold even with a cached stale flag", async () => {
  const { functions } = await previewFunctions(true);
  const lastSuccessAt = "2026-11-26T14:20:00.000Z";
  const entry = { group: "quality", lastSuccessAt, stale: true, status: "stale", cause: "Audit report" };
  const fresh = functions.freshnessAge(entry, Date.parse("2026-11-29T14:20:00.000Z"));
  const stale = functions.freshnessAge(entry, Date.parse("2026-12-04T14:20:00.000Z"));
  assert.equal(fresh.status, "fresh");
  assert.equal(stale.status, "stale");
  assert.equal(stale.cause, entry.cause);
});

test("System keeps partial Prometheus meters and explains when a tracked host has no telemetry", async () => {
  const fixture = operationsFixture();
  const browser = await previewFunctions(true, (path) => path === "/v1/health/summary" ? {
    ...fixture.health, hosts: [...fixture.health.hosts, { hostId: "south", label: "South", connectionState: "disconnected" }],
    hostMetrics: { alerts: [], hosts: [{ host: "east", diskPct: null, memPct: 34 }] },
  } : fixture.responseFor(path), { hash: "#system" });
  await browserTurn();
  const [east, west, south] = browser.element("view").querySelectorAll(".system-host");
  assert.match(previewText(east!), /East.*Disk — Memory 34%.*1 live run.*3 sessions tracked/);
  assert.equal(east!.querySelector(".notice"), undefined);
  assert.match(previewText(west!), /West.*Metrics not connected yet\..*Connected in T3, but Prometheus host telemetry is not reporting/);
  assert.equal(west!.querySelectorAll(".system-meter").length, 0);
  assert.match(previewText(west!), /0 live runs.*0 sessions tracked/);
  assert.match(previewText(south!), /Disconnected in T3, and Prometheus host telemetry.*once connected and enrolled/);
  assert.doesNotMatch(previewText(south!), /Online in T3/);
});

test("lane checkpoints are newest first, filter by kind, and keep evidence links safe", async () => {
  const fixture = operationsFixture();
  const path = "/v1/checkpoints?lane=platform&limit=20";
  const checkpoints = [
    { kind: "status", summary: "Review in progress", createdAt: fixture.occurredAt },
    { kind: "blocked", summary: "Waiting on review", createdAt: fixture.occurredAt },
    { kind: "shipped", summary: "<b>Candidate shipped</b>", createdAt: fixture.expiry, refId: "release-12",
      evidence: { Notes: "https://example.test/release", unsafe: "javascript:void(0)" } },
    { kind: "eta", summary: "Ready tomorrow", createdAt: fixture.occurredAt },
    { kind: "ack", summary: "Review received", createdAt: fixture.occurredAt },
  ];
  const browser = await previewFunctions(true, (url) => url === path ? checkpoints : fixture.responseFor(url), { hash: "#lane/platform" });
  await browserTurn();
  const feed = browser.element("view").querySelector(".lane-feed");
  assert.ok(feed);
  assert(browser.calls.some(({ path: url }) => url === path));
  assert.match(previewText(feed), /^Checkpoints\b.*Append-only log · 5/);
  const rows = previewNodes(feed).filter(({ tag }) => tag === "article");
  assert.match(previewText(rows[0]!), /Shipped .*<b>Candidate shipped<\/b> re=release-12/);
  assert.match(previewText(feed), /ETA .*Ready tomorrow Ack .*Review received/);
  const links = previewNodes(feed).filter(({ tag }) => tag === "a");
  assert.equal(links.length, 1);
  assert.equal(links[0]?.href, "https://example.test/release");
  assert.equal(links[0]?.rel, "noopener noreferrer");
  assert.equal(links[0]?.target, "_blank");
  assert.match(previewText(feed), /unsafe: javascript:void\(0\)/);
  const filters = feed.querySelector(".seg");
  assert.ok(filters);
  assert.deepEqual(filters.children.filter(({ tag }) => tag === "button").map(({ textContent }) => textContent),
    ["All", "Shipped", "Status", "Blocked"]);
  for (const [label, text] of [["Shipped", "Candidate shipped"], ["Status", "Review in progress"], ["Blocked", "Waiting on review"]] as const) {
    const button = controlTestButton(filters, label);
    button.events.get("click")?.();
    assert.equal(button.getAttribute("aria-pressed"), "true");
    const visible: PreviewTestElement[] = previewNodes(feed).filter(({ tag }) => tag === "article");
    assert.equal(visible.length, 1);
    assert.equal(previewText(visible[0]!).includes(text), true);
  }
  controlTestButton(filters, "All").events.get("click")?.();
  assert.equal(previewNodes(feed).filter(({ tag }) => tag === "article").length, 5);
});

test("Home and Lanes omit agent announcements even when an old link or cached feed exists", async () => {
  const fixture = operationsFixture();
  const path = "/v1/announcements?limit=20";
  const announcement = {
    title: "Update the release checklist", body: "# Agent instructions\n| File | Action |\n| readme.md:10 | Review |",
    priority: "action", authorLaneName: "Platform", createdAt: fixture.occurredAt,
    scopeLanes: ["platform"], readByLaneSlugs: [], readCount: 0, targetLaneCount: 1,
  };
  const data = [announcement];
  const cachedAt = Date.now();
  const storage = fakeIndexedDb(new Map([[path, { path, data, cachedAt, scope: accessCacheScope }]]));
  const browser = await previewFunctions(true, (url) => url === path ? data : fixture.responseFor(url),
    { hash: "#home", globals: { indexedDB: storage.api } });
  for (const [hash, viewKey] of [["#home", "home"], ["#lanes", "lanes"], ["#lanes?target=announcements", "lanes"]] as const) {
    browser.navigate(hash);
    await browserTurn();
    const view = browser.element("view");
    assert.equal(view.dataset.viewReady, viewKey);
    assert.equal(view.querySelector(".announcement-strip"), undefined);
    assert.doesNotMatch(previewText(view), /Announcements|Pulled by lanes on wake|Update the release checklist|# Agent instructions|readme\.md:10/);
  }
  assert.equal(browser.calls.some(({ path }) => path.startsWith("/v1/announcements")), false);
});

test("a failed checkpoint feed shows an unavailable message while Lane Detail stays usable", async () => {
  const fixture = operationsFixture();
  let unavailable = true;
  const browser = await previewFunctions(true, fixture.responseFor, {
    hash: "#lane/platform",
    respond: (path) => unavailable && path.startsWith("/v1/checkpoints?") ? { ok: false, status: 502 } : undefined,
  });
  const view = browser.element("view");
  await browserTurn();
  assert.equal(view.dataset.viewReady, "lane-detail");
  assert.match(previewText(view), /Checkpoints.*Checkpoints unavailable right now\./);
  assert.doesNotMatch(previewText(view), /No checkpoints logged yet\./);

  unavailable = false;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(view), /No checkpoints logged yet\./);
  assert.doesNotMatch(previewText(view), /Checkpoints unavailable right now\./);
});

function populatedCheckpointFixture() {
  const fixture = operationsFixture();
  const path = "/v1/checkpoints?lane=platform&limit=20";
  const items = [{ kind: "shipped", summary: "Candidate shipped", createdAt: fixture.occurredAt }];
  return { path, items, responseFor: (url: string) => url === path ? items : fixture.responseFor(url) };
}

const savedCheckpointWarning = /Showing saved checkpoints · Updated .+ · live update unavailable/;

for (const firstSettlesFirst of [false, true]) {
  test(`overlapping dashboard refreshes keep the sync line visible until both settle (${firstSettlesFirst ? "older" : "newer"} first)`, async () => {
    const held: Array<ReturnType<typeof Promise.withResolvers<object>>> = [];
    let holdRefreshes = false;
    const responseFor = navigationFixture();
    const browser = await previewFunctions(true, responseFor, {
      hash: "#home",
      respond: (path) => {
        if (!holdRefreshes || !/^\/v1\/dashboard(?:\?|$)/.test(path)) return undefined;
        const request = Promise.withResolvers<object>();
        held.push(request);
        return request.promise;
      },
    });
    await browserTurn();
    holdRefreshes = true;
    browser.element("refresh-view").events.get("click")?.();
    browser.element("refresh-view").events.get("click")?.();
    await browserTurn();
    assert.equal(held.length, 2);
    browser.timers.get(300)?.();
    assert.equal(browser.element("sync-line").hidden, false);

    const response = () => ({ ok: true, status: 200, type: "basic",
      headers: new Headers({ "content-type": "application/json; charset=utf-8", "x-ostrom-cache-scope": accessCacheScope }),
      json: () => responseFor("/v1/dashboard") });
    held[firstSettlesFirst ? 0 : 1]!.resolve(response());
    await browserTurn();
    browser.timers.get(300)?.();
    assert.equal(browser.element("sync-line").hidden, false);
    held[firstSettlesFirst ? 1 : 0]!.resolve(response());
    await browserTurn();
    browser.timers.get(200)?.();
    assert.equal(browser.element("sync-line").hidden, true);
  });
}

for (const homeSettlesFirst of [true, false]) {
  test(`cross-route refreshes keep the sync line visible until both settle (${homeSettlesFirst ? "Home" : "Lanes"} first)`, async () => {
    const held = new Map<string, ReturnType<typeof Promise.withResolvers<object>>>();
    let holdLanes = false;
    let holdHome = false;
    const responseFor = navigationFixture();
    const browser = await previewFunctions(true, responseFor, {
      hash: "#lanes",
      respond: (path) => {
        if (path.startsWith("/v1/lanes") && holdLanes || /^\/v1\/dashboard(?:\?|$)/.test(path) && holdHome) {
          const request = Promise.withResolvers<object>();
          held.set(path.startsWith("/v1/lanes") ? "lanes" : "home", request);
          return request.promise;
        }
        return undefined;
      },
    });
    await browserTurn();
    holdLanes = true;
    browser.element("refresh-view").events.get("click")?.();
    await browserTurn();
    assert.equal(held.has("lanes"), true);
    browser.timers.get(300)?.();
    assert.equal(browser.element("sync-line").hidden, false);

    holdLanes = false;
    holdHome = true;
    browser.navigate("#home");
    await browserTurn();
    holdHome = false;
    assert.equal(held.has("home"), true);
    browser.timers.get(300)?.();
    assert.equal(browser.element("sync-line").hidden, false);

    const response = (path: string) => ({ ok: true, status: 200, type: "basic",
      headers: new Headers({ "content-type": "application/json; charset=utf-8", "x-ostrom-cache-scope": accessCacheScope }),
      json: () => responseFor(path) });
    const first = homeSettlesFirst ? "home" : "lanes";
    const second = homeSettlesFirst ? "lanes" : "home";
    held.get(first)!.resolve(response(first === "home" ? "/v1/dashboard" : "/v1/lanes"));
    await browserTurn();
    browser.timers.get(300)?.();
    assert.equal(browser.element("sync-line").hidden, false);
    held.get(second)!.resolve(response(second === "home" ? "/v1/dashboard" : "/v1/lanes"));
    await browserTurn();
    browser.timers.get(200)?.();
    assert.equal(browser.element("sync-line").hidden, true);
  });
}

for (const populated of [false, true]) {
  test(`warm Lane Detail paints ${populated ? "populated" : "empty"} checkpoints while live reads are pending`, async () => {
    const { path, responseFor } = populatedCheckpointFixture();
    let pending: Promise<{ ok: false; status: number }> | undefined;
    const browser = await previewFunctions(true, (url) => !populated && url === path ? [] : responseFor(url), {
      hash: "#lane/platform",
      globals: { navigator: { platform: "", onLine: true } },
      respond: (url) => url === path ? pending : undefined,
    });
    const view = browser.element("view");
    await browserTurn();
    browser.navigate("#home");
    await browserTurn();

    const held = Promise.withResolvers<{ ok: false; status: number }>();
    pending = held.promise;
    browser.navigate("#lane/platform");
    await browserTurn();
    assert.equal(view.dataset.viewReady, "lane-detail");
    browser.timers.get(300)?.();
    assert.equal(browser.element("sync-line").hidden, false);
    assert.equal(hasSkeleton(view), false);
    const feed = view.querySelector(".lane-feed");
    assert(feed);
    assert.match(previewText(feed), populated ? /Candidate shipped/ : /No checkpoints logged yet\./);
    assert.doesNotMatch(previewText(feed), /unavailable/);

    held.resolve({ ok: false, status: 502 });
    await browserTurn();
    const saved = view.querySelector(".lane-feed");
    assert(saved);
    if (populated) {
      assert.match(previewText(saved), /Candidate shipped/);
      assert.match(previewText(saved), savedCheckpointWarning);
    } else {
      assert.match(previewText(saved), /unavailable right now/);
      assert.doesNotMatch(previewText(saved), /No checkpoints logged yet\./);
    }
    browser.timers.get(200)?.();
    assert.equal(browser.element("sync-line").hidden, true);
  });
}

test("warm Lane Detail shows saved checkpoint freshness when another endpoint fails before checkpoints respond", async () => {
  const { path, responseFor } = populatedCheckpointFixture();
  let now = Date.now();
  class FixtureDate extends Date {
    static override now() { return now; }
  }
  const held = Promise.withResolvers<{ ok: false; status: number }>();
  const feed = Promise.withResolvers<{ ok: false; status: number }>();
  let revalidating = false;
  const browser = await previewFunctions(true, responseFor, {
    hash: "#lane/platform",
    globals: { Date: FixtureDate, navigator: { platform: "", onLine: true } },
    respond: (url) => {
      if (!revalidating) return;
      if (url === "/v1/hosts") return held.promise;
      if (url === path) return feed.promise;
    },
  });
  await browserTurn();
  browser.navigate("#home");
  await browserTurn();

  const view = browser.element("view");
  revalidating = true;
  browser.navigate("#lane/platform");
  await browserTurn();
  const optimistic = view.querySelector(".lane-feed");
  assert(optimistic);
  assert.match(previewText(optimistic), /Candidate shipped/);
  assert.doesNotMatch(previewText(optimistic), /live update unavailable/);
  held.resolve({ ok: false, status: 500 });
  await browserTurn();
  browser.timers.get(300)?.();
  assert.equal(browser.element("sync-line").hidden, false);
  feed.resolve({ ok: false, status: 502 });
  await browserTurn();
  assert.match(previewText(browser.element("snapshot-banner")), /Some panels are unavailable/);
  const saved = view.querySelector(".lane-feed");
  assert(saved);
  assert.match(previewText(saved), savedCheckpointWarning);
  assert.match(previewText(saved), /Candidate shipped/);
  const time = saved.querySelector("time[data-at]");
  assert(time);
  assert.equal(time.textContent, "just now");
  now += 61_000;
  const tick = browser.timers.get(1000);
  assert(tick);
  tick();
  assert.equal(time.textContent, "1m ago");
});

test("a failed checkpoint refresh keeps the last successful checkpoints with a freshness warning", async () => {
  const { path, responseFor } = populatedCheckpointFixture();
  let down = false;
  const browser = await previewFunctions(true, responseFor, {
    hash: "#lane/platform", respond: (url) => down && url === path ? { ok: false, status: 502 } : undefined,
  });
  await browserTurn();
  const view = browser.element("view");
  const feed = () => previewText(view.querySelector(".lane-feed")!);
  assert.match(feed(), /Candidate shipped/);
  assert.doesNotMatch(feed(), savedCheckpointWarning);

  down = true;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(view.dataset.viewReady, "lane-detail");
  assert.match(feed(), /Candidate shipped/);
  assert.match(feed(), savedCheckpointWarning);

  down = false;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.match(feed(), /Candidate shipped/);
  assert.doesNotMatch(feed(), savedCheckpointWarning);
});

test("offline Lane Detail restores populated checkpoints and their freshness from IndexedDB", async () => {
  const { path, items, responseFor } = populatedCheckpointFixture();
  const storage = fakeIndexedDb();
  await previewFunctions(true, responseFor, { hash: "#lane/platform", globals: { indexedDB: storage.api } });
  await browserTurn();
  const record = storage.state.records.get(path);
  assert(record, path);
  const saved = record.data as { items: unknown; observedAt: number };
  assert.deepEqual(saved.items, items);
  assert(Number.isFinite(saved.observedAt) && saved.observedAt <= record.cachedAt, path);

  const browser = await previewFunctions(true, () => { throw new Error("Network unavailable"); }, {
    hash: "#lane/platform", globals: { indexedDB: storage.api, navigator: { platform: "", onLine: false } },
  });
  await browserTurn();
  const view = browser.element("view");
  const feed = view.querySelector(".lane-feed");
  assert(feed);
  assert.equal(view.dataset.viewReady, "lane-detail");
  assert.match(previewText(feed), /Candidate shipped/);
  assert.match(previewText(feed), savedCheckpointWarning);
  assert.doesNotMatch(previewText(feed), /No checkpoints logged yet\./);
});

test("view readiness follows navigation and clears when the session ends", async () => {
  let expired = false;
  const browser = await previewFunctions(true, operationsFixture().responseFor, {
    hash: "#home",
    respond: () => expired ? { ok: false, status: 401 } : undefined,
  });
  const { dataset } = browser.element("view");
  await browserTurn();
  assert.equal(dataset.viewReady, "home");

  for (const [hash, viewKey] of [["#lanes", "lanes"], ["#analytics", "analytics"], ["#lane/platform", "lane-detail"]] as const) {
    browser.navigate(hash);
    assert.equal(Object.hasOwn(dataset, "viewReady"), false);
    await browserTurn();
    assert.equal(dataset.viewReady, viewKey);
  }

  expired = true;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(browser.element("page-title").textContent, "Session ended");
  assert.equal(Object.hasOwn(dataset, "viewReady"), false);
});

test("the top loading line follows initial navigation and background refresh", async () => {
  const fixture = operationsFixture();
  const hosts = () => Promise.withResolvers<Response>();
  let pending = hosts();
  const browser = await previewFunctions(true, fixture.responseFor, {
    hash: "#home", respond: (path) => path === "/v1/hosts" ? pending.promise : undefined,
  });
  const loading = browser.element("sync-line");
  for (const [hash, viewKey] of [["#home", "home"], ["#analytics/cost", "analytics"], ["#system", "system"], ["#lane/platform", "lane-detail"]] as const) {
    browser.navigate(hash);
    assert.equal(loading.hidden, true, hash);
    assert(loading.dataset.active === "false");
    browser.timers.get(300)?.();
    assert.equal(loading.hidden, false, hash);
    assert.equal(loading.dataset.active, "true");
    pending.resolve(Response.json(fixture.responseFor("/v1/hosts"), { headers: { "X-Ostrom-Cache-Scope": accessCacheScope } }));
    await browserTurn();
    assert.equal(loading.dataset.active, "false");
    assert.equal(loading.hidden, false, "the fade is still visible");
    browser.timers.get(200)?.();
    assert.equal(loading.hidden, true, hash);
    assert.equal(browser.element("view").dataset.viewReady, viewKey);
    pending = hosts();
  }
  const refresh = browser.timers.get(30_000);
  assert(refresh);
  refresh();
  assert.equal(loading.hidden, true);
  pending.resolve(new Response(null, { status: 503 }));
  await browserTurn();
  assert.equal(loading.hidden, true);
  assert.equal(browser.timers.has(300), false, "a fast refresh never displays the bar");
});

test("a fast refresh during the loading line fade leaves the line hidden", async () => {
  const fixture = operationsFixture();
  const slow = Promise.withResolvers<Response>();
  let holdHosts = false;
  const browser = await previewFunctions(true, fixture.responseFor, {
    hash: "#home", respond: (path) => holdHosts && path === "/v1/hosts" ? slow.promise : undefined,
  });
  await browserTurn();
  const loading = browser.element("sync-line");
  const refresh = browser.element("refresh-view").events.get("click");
  assert(refresh);
  holdHosts = true;
  refresh();
  browser.timers.get(300)?.();
  assert.equal(loading.dataset.active, "true");
  assert.equal(loading.hidden, false);

  holdHosts = false;
  slow.resolve(Response.json(fixture.responseFor("/v1/hosts"), { headers: { "X-Ostrom-Cache-Scope": accessCacheScope } }));
  await browserTurn();
  assert.equal(loading.dataset.active, "false");
  assert.equal(loading.hidden, false);

  refresh();
  assert(browser.timers.has(300));
  await browserTurn();
  assert.equal(browser.timers.has(300), false);
  const hide = browser.timers.get(200);
  assert(hide);
  hide();
  assert.equal(loading.hidden, true);
  assert.equal(loading.dataset.active, "false");
});

test("Home shows the viewer's local day spend in a compact row", async (t) => {
  const cases = [
    { timeZone: "Asia/Shanghai", now: "2026-12-07T18:30:00Z", observedAt: "2026-12-07T18:25:00Z" },
    { timeZone: "America/Los_Angeles", now: "2026-12-08T04:30:00Z", observedAt: "2026-12-08T04:25:00Z" },
  ];
  for (const { timeZone, now, observedAt } of cases) {
    const { store, responseFor, globals } = analyticsFixture(t, now);
    store.upsertSpendRollup({ scopeKind: "team", scopeId: null, period: "daily", source: "semon",
      since: `${now.slice(0, 10)}T00:00:00Z`, until: now, observedAt,
      sessionCount: 1, unpricedCount: 0, incompleteCount: 0, usdEst: 4, sourceReportedUsd: null,
      billedUsd: null, preferredUsd: 4, coverage: "partial", snapshotId: null, asOf: null,
      buckets: [{ granularity: "hour", bucket: observedAt.slice(0, 13), source: "semon", pricedSteps: 1,
        unpricedSteps: 0, pricedUsd: 4, observedAt }],
    });
    const browser = await previewFunctions(true, responseFor, { hash: "#home", timeZone, globals });
    await browserTurn();
    const spend = browser.element("view").querySelector(".pulse-spend-row");
    assert(spend, timeZone);
    assert.equal(previewText(spend), "$4.00 today Detail ›");
    assert.equal(spend.querySelector("time"), undefined);
    assert(browser.calls.some(({ path }) => path === `/v1/factory?range=7d&tz=${encodeURIComponent(timeZone)}`));
  }
});

test("Home shows a visible reason when today's spend is unavailable", async () => {
  const { responseFor } = operationsFixture();
  for (const cause of ["The spend report is still being prepared", null]) {
    const browser = await previewFunctions(true, (path) => {
      if (path.startsWith("/v1/factory?")) return { ...Object(responseFor(path)), todayPricedUsd: null };
      if (path === "/v1/dashboard") return {
        ...Object(responseFor(path)),
        sourceFreshness: [{ key: "semon:spend", source: "Spend", group: "semon", lastSuccessAt: null,
          status: "missing", stale: true, error: null, cause }],
        spend: { windows: [{ key: "today", unpricedPct: 10 }] },
      };
      return responseFor(path);
    }, { hash: "#home" });
    await browserTurn();
    const spend = browser.element("view").querySelector(".pulse-spend-row");
    assert(spend);
    assert.equal(spend.querySelector("strong")?.textContent, "Today's spend unavailable");
    const reason = spend.querySelector(".pulse-spend-copy")?.querySelector(".muted");
    assert(reason);
    assert.equal(reason.textContent, cause ?? "Waiting for today's spend rollup");
    assert.equal(reason.closest("[hidden]"), undefined);
  }
});

test("Duhem #3 Home opens Delivery and Cost on Today in the viewer time zone", async (t) => {
  const now = "2026-12-03T17:00:00Z";
  const fixture = analyticsFixture(t, now);
  const ops = operationsFixture();
  let todayPricedUsd = 123.45;
  fixture.store.upsertGitHubMergedPrs([
    { repository: "org/product", number: 1, mergedAt: "2026-12-03T15:59:59.999Z" },
    { repository: "org/product", number: 2, mergedAt: "2026-12-03T16:00:00.000Z" },
    { repository: "org/product", number: 3, mergedAt: "2026-12-03T17:00:00.000Z" },
    { repository: "org/product", number: 4, mergedAt: "2026-12-03T17:05:00.000Z" },
  ]);
  const browser = await previewFunctions(true, (path) => {
    const resource = path.split("?")[0]!;
    if (resource === "/v1/factory") {
      const factory = Object(fixture.responseFor(path));
      return { ...factory, spend: { ...factory.spend, todayObservedAt: now, pricedUsd: 123.45, costPerGoalDone: null,
        missingReason: "No goals done in this range · not measured yet: Ostrom measuring by 2026-12-08" },
        todayPricedUsd, todayTimeZone: "Asia/Shanghai", todaySpendDate: "2026-12-04", spendSeries: [
        { bucket: "2026-12-03", pricedUsd: 250, costPerGoalDone: 125 },
      ] };
    }
    if (resource === "/v1/dashboard") {
      const dashboard = Object(ops.responseFor(resource));
      return { ...dashboard, spend: { ...dashboard.spend, observedAt: now } };
    }
    if (resource === "/v1/analytics/summary") return fixture.responseFor(path);
    return ops.responseFor(resource === "/v1/dashboard" || resource === "/v1/health/summary" ? resource : path);
  }, { hash: "#home", timeZone: "Asia/Shanghai", globals: fixture.globals });
  await browserTurn();
  const view = browser.element("view");
  const goals = view.querySelectorAll(".pulse-tile").find((tile) => previewText(tile).startsWith("Goals done today"));
  const prs = view.querySelectorAll(".pulse-tile").find((tile) => previewText(tile).startsWith("PRs merged today"));
  assert(goals && prs);
  assert.equal(goals.href, "#analytics?range=today&target=goals-done");
  assert.equal(goals.querySelector("strong")?.textContent, "0");
  assert.equal(prs.href, "#analytics?range=today&target=prs-merged");
  assert.equal(prs.querySelector("strong")?.textContent, "2");
  assert(view.querySelector(".pulse-spend-row"));
  assert.equal(view.querySelector(".pulse-tile-cost"), undefined);
  browser.click(goals);
  await browserTurn();
  const delivery = analyticsPanelsOf(view)[0]!;
  assert.equal(controlTestButton(view, "Today").attrs.get("aria-pressed"), "true");
  const deliveryValue = (target: string) => delivery.querySelectorAll("[data-drill-target]")
    .find(({ dataset }) => dataset.drillTarget === target)?.querySelector(".kpi-val")?.textContent;
  assert.equal(deliveryValue("goals-done"), "0");
  assert.equal(deliveryValue("prs-merged"), "2");
  assert(browser.calls.some(({ path }) => path === "/v1/factory?range=today&tz=Asia%2FShanghai"));
  browser.back();
  await browserTurn();
  const spendTile = view.querySelector(".pulse-spend-row");
  assert(spendTile);
  assert.equal(spendTile.href, "#analytics/cost?range=today&target=spend");
  assert.equal(previewText(spendTile), "$123.45 today Detail ›");
  browser.click(spendTile);
  await browserTurn();
  const spend = () => analyticsPanelsOf(view)[1]?.querySelector(".kpi-cell");
  assert.equal(controlTestButton(view, "Today").attrs.get("aria-pressed"), "true");
  assert.equal(analyticsPanelsOf(view)[1]?.hidden, false);
  assert.match(previewText(spend()!), /^Today's spend \$123\.45/);
  todayPricedUsd = 0;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(spend()!), /^Today's spend \$0\.00/);
  browser.click(browser.element("mobile-nav").children[2]!);
  await browserTurn();
  assert.equal(browser.hash, "#analytics?range=today&tab=cost");
  assert.equal(controlTestButton(view, "Today").attrs.get("aria-pressed"), "true");
});

test("Home Recent switches ranges, marks exactly what was loaded, and reopens incident detail", async (t) => {
  const fixture = operationsFixture();
  const captured = Date.parse("2026-12-04T14:20:00Z");
  const at = (minutes: number) => new Date(captured + minutes * 60_000).toISOString();
  const old = at(-25 * 60);
  const store = PlatformStore.open(":memory:", { now: () => at(-6) });
  t.after(() => store.close());
  const incident = store.recordDedupedPolicyEvent({ ruleCode: "two_failure_stop", summary: "Run ref:32 failed twice" },
    "fixture-incident", at(-3))!;
  store.recordDedupedPolicyEvent({ ruleCode: "host_limits", summary: "Historical resource details" }, "older-incident", old);
  for (let index = 0; index < 10; index++) {
    store.recordDedupedPolicyEvent({ ruleCode: "host_limits", summary: "Previous host warning" },
      `historical-incident-${index}`, at(-26 * 60 - index));
  }
  const decision = store.createDecision({ authority: "owner", category: "release", urgency: "blocking_today",
    title: "Review ref:42", recommendation: "Read the changes", requestedBy: "fixture" });
  const writes: string[][] = [];
  const browser = await previewFunctions(true, (path, options) => {
    if (path === recentSeenPath && options.method === "POST") {
      const { keys } = JSON.parse(String(options.body)) as { keys: string[] };
      writes.push(keys);
      if (keys.length > 1) store.recordDedupedPolicyEvent({ ruleCode: "host_limits", summary: "Late incident details" }, "late", at(-1));
      return markRecent(store, captured, "first", keys);
    }
    if (path.startsWith(recentPath + "?") || path.startsWith("/v1/policy/events?incident=")) {
      return dispatchPlatformRequest(store, "GET", path, async () => undefined, undefined, undefined, {
        now: () => captured, recentViewer: "first",
      }).then(({ body }) => body);
    }
    if (path === "/v1/decisions?status=all&authority=owner&view=home") return [];
    if (path === "/v1/decisions/" + decision.id) return decision;
    return fixture.responseFor(path);
  }, { hash: "#home", mobile: true });
  await browserTurn();
  const panel = () => browser.element("view").querySelector(".pulse-recent")!;
  const detail = () => previewNodes(browser.element("view")).find(({ dataset }) => dataset.panelId === "incident-detail")!;
  const rows = () => panel().querySelectorAll(".recent-row");
  assert.deepEqual(rows().map((row) => row.querySelector(".recent-line")?.textContent), [
    "Opened: Repeated failures detected", "Review this decision",
  ]);
  assert.equal(panel().querySelectorAll(".recent-new").length, 2);
  assert.doesNotMatch(previewText(panel()), /ref:32|ref:42|Since your last visit/);
  controlTestButton(panel(), "7d").events.get("click")?.();
  await browserTurn();
  assert.equal(rows().length, 12);
  const loaded = await dispatchPlatformRequest(store, "GET", `${recentPath}?range=7d&limit=12`,
    async () => undefined, undefined, undefined, { now: () => captured, recentViewer: "first" });
  controlTestButton(panel(), "Mark all seen").events.get("click")?.();
  await browserTurn();
  assert.deepEqual(writes[0], (loaded.body as { items: { key: string }[] }).items.map(({ key }) => key));
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(rows().length, 12);
  assert.equal(panel().querySelectorAll(".recent-new").length, 1);
  controlTestButton(panel(), "Show more").events.get("click")?.();
  await browserTurn();
  assert.equal(rows().length, 14);
  assert.equal(panel().querySelectorAll(".recent-new").length, 2);
  assert(rows().at(-1)?.querySelector(".recent-new"), "The row outside the loaded page must stay new");
  const latest = rows()[0]!;
  latest.events.get("click")?.();
  browser.click(latest);
  await browserTurn();
  assert.equal(writes[1]?.length, 1);
  assert.match(previewText(detail()), /Late incident details/);
  browser.back();
  await browserTurn();
  assert.equal(rows().length, 14);
  assert.equal(panel().querySelectorAll(".recent-new").length, 1);
  const recorded = rows().find((row) => row.href?.includes(incident.id));
  assert(recorded);
  browser.click(recorded);
  await browserTurn();
  assert.match(previewText(detail()), /Run ref:32 failed twice/);
});

test("Home uses observation age for spend and keeps the topbar quiet until a majority is delayed", async () => {
  const fixture = operationsFixture();
  const observed = "2026-12-04T09:00:00Z";
  let now = Date.parse(observed) + 60_000;
  let unpricedPct = 5;
  let githubFailed = false;
  class FixedDate extends Date { static override now() { return now; } }
  const browser = await previewFunctions(true, (path) => {
    if (path.startsWith("/v1/factory?")) return {
      ...Object(fixture.responseFor(path)), todayPricedUsd: 12, todaySpendDate: observed.slice(0, 10),
      spend: { todayObservedAt: observed, todayStale: true, pricedUsd: null, costPerGoalDone: null },
    };
    if (path === "/v1/dashboard") return {
      ...Object(fixture.responseFor(path)), sourceFreshness: [
        { key: "goals", source: "Goals", group: "goals", status: "fresh", lastSuccessAt: observed },
        { key: "github:prs", source: "GitHub PRs", group: "github", status: githubFailed ? "error" : "fresh", lastSuccessAt: observed },
        { key: "semon:spend", source: "Spend", group: "spend", status: "missing", lastSuccessAt: null },
      ],
      spend: { observedAt: observed, windows: [{ key: "today", unpricedPct, stale: true }] },
    };
    return fixture.responseFor(path);
  }, { hash: "#home", globals: { Date: FixedDate } });
  await browserTurn();
  const view = browser.element("view");
  const spend = () => previewNodes(view).find(({ dataset }) => dataset.freshnessSource === "semon:spend")!;
  const age = browser.element("snapshot-age");
  assert.equal(spend().dataset.freshnessState, "fresh");
  assert.equal(spend().querySelector(".card-freshness")?.hidden, true);
  assert.equal(age.textContent, "");
  assert.equal(age.dataset.state, "fresh");
  assert.match(previewText(spend()), /\$12\.00 today Detail/);
  assert.doesNotMatch(previewText(spend()), /not yet priced|Exact-priced/);
  now = Date.parse(observed) + 30 * 60_000;
  browser.timers.get(1_000)?.();
  assert.equal(spend().dataset.freshnessState, "fresh");
  now++;
  browser.timers.get(1_000)?.();
  assert.equal(spend().dataset.freshnessState, "stale");
  assert.equal(age.textContent, "", "one delayed source should stay local to its card");
  const dot = spend().querySelector(".stale-dot-btn");
  assert.equal(dot?.type, "button");
  assert.equal(dot?.getAttribute("aria-label"), "Spend data is 30m old");
  assert.equal(dot?.getAttribute("aria-expanded"), "false");
  dot?.events.get("click")?.();
  assert.equal(dot?.getAttribute("aria-expanded"), "true");
  assert.equal(spend().querySelector(".stale-dot-detail")?.querySelector("a")?.href, "#system?tab=hosts&target=source%3Asemon%3Aspend");
  githubFailed = true;
  unpricedPct = 6;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(age.textContent, "2 data sources are delayed");
  assert.match(previewText(spend()), /some usage not yet priced/);
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /\.stale-dot-btn \{[^}]*width: 44px; height: 44px/);
  assert.match(html, /card\.dataset\.freshnessSource = source\.key/);
  assert.match(html, /card\.dataset\.freshnessState =/);
});

test("a card freshness detail toggles on pointer clicks and opens on keyboard focus", async () => {
  const browser = await previewFunctions(true);
  const { cardFreshness, showCardFreshness } = browser.functions;
  const card = mockPreviewElement("section");
  const node: PreviewTestElement = cardFreshness();
  card.append(node);
  showCardFreshness(node, card, { key: "updates", source: "Updates", status: "missing" });
  const trigger = node.querySelector(".stale-dot-btn");
  const detail = node.querySelector(".stale-dot-detail");
  assert(trigger && detail);
  const assertExpanded = (open: boolean) => {
    assert.equal(trigger.getAttribute("aria-expanded"), String(open));
    assert.equal(detail.hidden, !open);
  };

  trigger.events.get("pointerdown")?.();
  trigger.events.get("focus")?.();
  assertExpanded(false);
  trigger.events.get("click")?.();
  assertExpanded(true);
  trigger.events.get("pointerdown")?.();
  trigger.events.get("click")?.();
  assertExpanded(false);

  trigger.events.get("pointerdown")?.();
  trigger.events.get("pointercancel")?.();
  trigger.events.get("focus")?.();
  assertExpanded(true);
  const detailsLink = detail.querySelector("a");
  const onFocusOut = node.events.get("focusout");
  const onKeyDown = node.events.get("keydown");
  assert(detailsLink && onFocusOut && onKeyDown);
  detailsLink.focus();
  Reflect.apply(onFocusOut, node, [{ relatedTarget: detailsLink }]);
  assertExpanded(true);
  Reflect.apply(onKeyDown, node, [{ key: "Escape" }]);
  assert.equal(browser.focused, trigger);
  assertExpanded(false);

  trigger.events.get("focus")?.();
  assertExpanded(true);
  trigger.events.get("pointerdown")?.();
  Reflect.apply(onFocusOut, node, [{ relatedTarget: browser.element("outside") }]);
  assertExpanded(false);
  trigger.events.get("focus")?.();
  assertExpanded(true);
});

test("rebinding card freshness updates the link without adding more listeners", async (t) => {
  const { functions: { cardFreshness, showCardFreshness } } = await previewFunctions(true);
  const card = mockPreviewElement("section");
  const node: PreviewTestElement = cardFreshness();
  card.append(node);
  const listeners = t.mock.method(node, "addEventListener");
  const source = { key: "first", source: "Updates", status: "missing" };
  showCardFreshness(node, card, source);
  const link = node.querySelector("a");
  assert(link);
  assert.equal(link.href, "#system?tab=hosts&target=source%3Afirst");

  showCardFreshness(node, card, { ...source, key: "second" });
  assert.equal(node.querySelector("a"), link);
  assert.equal(link.href, "#system?tab=hosts&target=source%3Asecond");
  assert.equal(card.dataset.freshnessSource, "second");
  assert.deepEqual(listeners.mock.calls.map(({ arguments: [event] }) => event), ["focusout", "keydown"]);
});

test("a failed source marks card freshness stale and keeps the error wording", async () => {
  const { functions: { cardFreshness, showCardFreshness } } = await previewFunctions(true);
  const card = mockPreviewElement("section");
  const node: PreviewTestElement = cardFreshness();
  card.append(node);
  showCardFreshness(node, card, { key: "updates", source: "Updates", status: "error", error: "The last request timed out" });
  assert.equal(card.dataset.freshnessState, "stale");
  const trigger = node.querySelector(".stale-dot-btn");
  assert(trigger);
  assert.equal(trigger.closest("[hidden]"), undefined);
  assert.equal(trigger.getAttribute("aria-label"), "Updates update failed");
  trigger.events.get("focus")?.();
  const detail = node.querySelector(".stale-dot-detail");
  assert(detail);
  assert.equal(detail.hidden, false);
  assert.equal(detail.querySelector("p")?.textContent, "Updates update failed — The last request timed out");
});

test("Home shows when nothing needs the owner and puts today's viewer-local interactions in a tile", async () => {
  const fixture = operationsFixture();
  const asOf = "2026-12-03T17:00:00Z";
  class FixedDate extends Date {
    static override now() { return Date.parse(asOf); }
  }
  let todayInteractions: number | null = 7;
  const browser = await previewFunctions(true, (path) => {
    if (path.startsWith("/v1/decisions?") || path === "/v1/lanes" || path === "/v1/goals") return [];
    if (path.startsWith("/v1/dashboard?")) return { ...Object(fixture.responseFor("/v1/dashboard")),
      generatedAt: asOf, hosts: [], githubPrs: [], sourceFreshness: [], budgets: [], policyAlerts: [],
      availability: { window24h: { uptimePct: 99.9 } } };
    if (path.startsWith("/v1/factory?")) return { series: [
      { bucket: "2026-12-02", ownerInteractions: 98, completedGoals: 1, mergedPrs: 3, costPerGoalDone: 2 },
      { bucket: "2026-12-03", ownerInteractions: 99, completedGoals: 2, mergedPrs: 6, costPerGoalDone: 5 },
      { bucket: "2026-12-04", ownerInteractions: todayInteractions, completedGoals: 3, mergedPrs: 9, costPerGoalDone: 4 },
    ], todayPricedUsd: 4.18,
    ciVerifiedMergeRate: { rate: 0.98 } };
    return fixture.responseFor(path);
  }, { hash: "#overview", timeZone: "Asia/Shanghai", mobile: true, finePointer: true, globals: { Date: FixedDate } });
  await browserTurn();

  const view = browser.element("view");
  assert.equal(view.dataset.viewReady, "home");
  const hero = view.querySelector(".pulse-hero");
  assert(hero);
  assert.equal(hero.dataset.tone, "all-clear");
  assert.equal(previewText(hero), "Nothing needs you All decisions ›");
  assert.doesNotMatch(previewText(hero), /interactions/i);
  assert.doesNotMatch(previewText(view), /corrections|of 6 clear|Area Status/);
  assert.equal(view.querySelector(".pulse-problems-wrap"), undefined);
  assert.equal(view.querySelector(".pulse-pending"), undefined);
  assert.equal(view.querySelector(".pulse-clear-btn"), undefined);
  assert.equal(view.querySelector(".pulse-areas"), undefined);
  const tiles = view.querySelector(".pulse-tiles");
  assert(tiles);
  assert.match(previewText(tiles), /Goals done today 3 .*PRs merged today 9 .*\$4\.18 today Detail ›/);
  assert.equal(tiles.querySelector(".pulse-tile-cost"), undefined);
  assert.deepEqual(tiles.querySelectorAll("a").filter(({ href }) => href?.startsWith("#analytics")).map(({ href }) => href), [
    "#analytics?range=today&target=goals-done", "#analytics?range=today&target=prs-merged",
    "#analytics/cost?range=today&target=spend",
  ]);
  for (const tile of tiles.querySelectorAll(".pulse-tile")) {
    assert.equal(tile.querySelector("svg")?.attrs.get("viewBox"), "0 0 88 28");
    assert.match(tile.querySelector("path")?.attrs.get("d") ?? "", /^M.*L.*L/);
  }
  const stats = () => view.querySelectorAll(".pulse-stat-tile");
  assert.deepEqual(stats().map(previewText),
    ["Owner interactions 7 today", "Active lanes 0 · 0 blocked", "Ostrom uptime 99.9% 24h"]);
  assert.equal(stats()[0]?.href, "#analytics?range=today&target=interactions");
  assert.equal(stats()[2]?.href, "#system?target=uptime");
  assert(browser.calls.some(({ path }) => path === "/v1/factory?range=7d&tz=Asia%2FShanghai"));
  todayInteractions = null;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(previewText(stats()[0]!), "Owner interactions — today");
  assert(view.querySelector(".pulse-spend-row"));
  assert.equal(view.querySelector(".pulse-tile-cost"), undefined);
});

test("Home fills compact metric tiles and removes the PR tile when checks clear", async () => {
  const fixture = operationsFixture();
  const now = "2026-12-03T17:00:00Z";
  class FixedDate extends Date { static override now() { return Date.parse(now); } }
  let failing = true;
  const browser = await previewFunctions(true, (path) => {
    const basePath = path.split("?")[0];
    if (basePath === "/v1/dashboard") return { ...Object(fixture.responseFor("/v1/dashboard")), generatedAt: now, githubPrs: [
      { isDraft: false, rollupState: failing ? "failure" : "success" }, { isDraft: false, rollupState: failing ? "error" : "closed" },
      { isDraft: false, rollupState: "failure", mergedCheckedAt: now },
      { isDraft: true, rollupState: "failure" }, { isDraft: false, rollupState: "closed" },
    ].map((pr, index) => ({ ...pr, repository: "org/platform", number: index + 1 })) };
    if (basePath === "/v1/factory") return {
      ...Object(fixture.responseFor(path)), timeZone: "Asia/Shanghai", spendTimeZone: "UTC",
      todayPricedUsd: 12.34, todayTimeZone: "UTC", todaySpendDate: "2026-12-03",
      series: [{ bucket: "2026-12-04", pricedUsd: null, ownerInteractions: 9, mergedPrs: 2 }],
      spendSeries: [{ bucket: "2026-12-02", pricedUsd: 100 }, { bucket: "2026-12-03", pricedUsd: 12.34 }],
      weeklyGoalsHit: { rate: 0.75, completed: 3, total: 4 },
    };
    if (basePath === "/v1/decisions") return [{ ...decisionInput, id: "blocking", laneId: fixture.lane.id,
      title: "Review CI", status: "pending", authority: "chief_pm", urgency: "blocking_today", createdAt: now }];
    return fixture.responseFor(path);
  }, { hash: "#home", mobile: true, timeZone: "Asia/Shanghai", globals: { Date: FixedDate } });
  await browserTurn();
  const view = browser.element("view");
  const pulse = view.querySelector(".pulse");
  assert(pulse);
  assert.deepEqual(pulse.children.map(({ className }) => className), ["pulse-hero", "pulse-desktop-grid"]);
  assert.equal(pulse.querySelector(".pulse-announcements"), undefined);
  assert.equal(pulse.querySelector(".pulse-hero")?.querySelector("h2")?.textContent, "Nothing needs you");
  const tiles = () => pulse.querySelectorAll(".pulse-stat-tile");
  assert.deepEqual(tiles().map((tile) => [tile.href, previewText(tile)]), [
    ["#analytics?range=today&target=interactions", "Owner interactions 9 today"],
    ["#lanes?filter=blocked", "Active lanes 1 · 1 blocked"],
    ["#analytics/quality?filter=failing&target=failing-prs", "Failing open PRs 2 open"],
  ]);
  assert.equal(previewText(pulse.querySelector(".pulse-spend-row")!), "$12.34 today Detail ›");
  assert(tiles().slice(1).every(({ className }) => className.includes("warn")));
  assert.doesNotMatch(previewText(pulse), /Owner prompts today/i);
  assert.equal(browser.calls.filter(({ path }) => path.startsWith("/v1/factory?")).length, 1);
  assert(!browser.calls.some(({ path }) => path.startsWith("/v1/analytics/")));
  failing = false;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(tiles().length, 2);

  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /\.pulse-stats \{[^}]*repeat\(2, minmax\(0, 1fr\)\); gap: 8px/);
  assert.match(html, /\.pulse-hero\[data-tone="all-clear"\] \{[^}]*min-height: 44px/);
  assert.match(html, /\.pulse-stat-tile \{[^}]*min-height: 60px; padding: 8px 12px;[^}]*font-size: 15px/);
});

test("Home and Analytics Cost keep recorded zero and its observation age separately", async (t) => {
  const now = "2026-12-06T17:00:00.000Z";
  for (const { name, observedAt, asOf, todayPricedUsd, missing, initialObservedAt, unpaused, homeFreshness = "stale" } of [
    { name: "aged recorded zero from paused rollup", observedAt: "2026-12-06T10:00:00.000Z",
      asOf: "2026-12-06T16:50:00.000Z", todayPricedUsd: 0 },
    { name: "aged recorded zero from unpaused source", observedAt: "2026-12-06T10:00:00.000Z",
      asOf: "2026-12-06T16:50:00.000Z", todayPricedUsd: 0, unpaused: true },
    { name: "fresh zero with stale completeness", observedAt: "2026-12-06T16:45:00.000Z",
      asOf: "2026-12-06T10:00:00.000Z", todayPricedUsd: 0, missing: null, homeFreshness: "fresh" },
    { name: "same-day replacement retains the estimate and advances the metered clock",
      initialObservedAt: "2026-12-06T10:00:00.000Z", observedAt: "2026-12-06T16:45:00.000Z",
      asOf: "2026-12-06T16:50:00.000Z", todayPricedUsd: 0, missing: null, homeFreshness: "fresh" },
    { name: "no metered rollup with fresh completeness", observedAt: undefined,
      asOf: "2026-12-06T16:50:00.000Z", todayPricedUsd: null, missing: true },
    { name: "current rollup without buckets or a dashboard estimate", observedAt: "2026-12-06T10:00:00.000Z",
      asOf: "2026-12-06T16:50:00.000Z", todayPricedUsd: null, missing: true },
    { name: "prior-day rollup without buckets or a dashboard estimate", observedAt: "2026-12-05T23:00:00.000Z",
      asOf: "2026-12-06T16:50:00.000Z", todayPricedUsd: null, missing: true },
  ]) {
    await t.test(name, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
      const directory = mkdtempSync(join(tmpdir(), "ostrom-metered-clock-"));
      subtest.after(() => rm(directory, { recursive: true, force: true }));
      const dbPath = join(directory, "platform.sqlite");
      const writer = PlatformStore.open(dbPath, { now: () => observedAt ?? now });
      const completeness = semonCompletenessFixture(now);
      completeness.sources.codex = { last_ingest_utc: asOf, lag_minutes: (Date.parse(now) - Date.parse(asOf)) / 60_000 };
      completeness.sources.antigravity = { ...completeness.sources.codex };
      completeness.sources.claude = { ...completeness.sources.codex };
      const publish = (observedAt: string, includeEstimate: boolean) => {
        writer.upsertSpendRollup({ scopeKind: "team", scopeId: null, period: "daily", source: "semon",
          since: `${observedAt.slice(0, 10)}T00:00:00.000Z`, until: observedAt, observedAt,
          sessionCount: todayPricedUsd === null ? 0 : 1, unpricedCount: 0, incompleteCount: 0, usdEst: todayPricedUsd,
          sourceReportedUsd: null, billedUsd: null, preferredUsd: todayPricedUsd, coverage: "complete", snapshotId: null, asOf: null,
          ...(includeEstimate ? { dashboardEstimate: { windows: dashboardSpendWindows(observedAt) } } : {}),
          buckets: todayPricedUsd === null ? [] : [{ granularity: "hour", bucket: observedAt.slice(0, 13),
            source: "semon", pricedSteps: 1, unpricedSteps: 0, pricedUsd: todayPricedUsd, observedAt }],
        });
      };
      try {
        if (initialObservedAt) {
          publish(initialObservedAt, true);
          for (const slug of ["first-goal", "second-goal"]) {
            const lane = writer.createLane({ slug, name: slug });
            writer.setGoal({ laneId: lane.id, weekStart: "2026-11-30", statement: slug, metricName: "Goals", metricTarget: 1 });
            writer.completeGoal(lane.id, { weekStart: "2026-11-30" });
          }
        }
        if (observedAt) publish(observedAt, !initialObservedAt && todayPricedUsd !== null);
        writer.upsertSemonAnalyticsSnapshot({ endpoint: "completeness", schemaVersion: completeness.schema,
          asiSnapshot: completeness.snapshot, generatedAt: now, fetchedAt: now, payloadJson: JSON.stringify(completeness) });
      } finally {
        writer.close();
      }
      const store = PlatformStore.open(dbPath, { now: () => now });
      subtest.after(() => store.close());
      const get = async (path: string) => {
        const response = await dispatchPlatformRequest(store, "GET", path, async () => undefined);
        assert.equal(response.status, 200, path);
        return response.body;
      };
      const dashboard = await get("/v1/dashboard") as {
        spend: { asOf?: string; observedAt?: string; windows: { key: string; until: string }[] };
      };
      assert.equal(dashboard.spend.asOf, asOf);
      const dailyObservedAt = observedAt?.slice(0, 10) === now.slice(0, 10) ? observedAt : undefined;
      assert.equal(dashboard.spend.observedAt, dailyObservedAt);
      assert.equal(Object.hasOwn(dashboard.spend, "observedAt"), dailyObservedAt !== undefined);
      const todayFactory = await get("/v1/factory?range=today") as FactoryResponse;
      assert.equal(todayFactory.todayPricedUsd, todayPricedUsd);
      if (initialObservedAt) {
        assert.equal(dashboard.spend.windows.find(({ key }) => key === "today")?.until, initialObservedAt);
        assert.equal(todayFactory.spend.pricedUsd, 0);
        assert.equal(todayFactory.ownerInteractionsPerUnit.completedGoals, 2);
      }
      const homeFactory = await get("/v1/factory?range=7d") as FactoryResponse;
      if (unpaused) {
        todayFactory.spend.rollupPaused = false;
        homeFactory.spend.rollupPaused = false;
        Object.assign(dashboard.spend, { rollupPaused: false });
      }
      const { responseFor } = operationsFixture();
      const browser = await previewFunctions(true, (path) => {
        if (path === "/v1/dashboard") return dashboard;
        if (path === "/v1/factory?range=today") return todayFactory;
        if (path === "/v1/factory?range=7d") return homeFactory;
        if (path.startsWith("/v1/analytics/summary?")) return get(path);
        return responseFor(path);
      }, { hash: "#home", globals: { Date }, timeZone: "UTC" });
      await browserTurn();
      const view = browser.element("view");
      const homeSpend = view.querySelector(".pulse-spend-row");
      assert(homeSpend);
      assert.equal(homeSpend.querySelector("strong")?.textContent, missing ? "Today's spend unavailable" : "$0.00 today");
      assert.equal(homeSpend.querySelector(".pulse-detail")?.textContent, "Detail ›");
      const spendCard = previewNodes(view).find(({ dataset }) => dataset.freshnessSource === "semon:spend");
      assert.equal(spendCard?.dataset.freshnessState, homeFreshness);
      browser.click(homeSpend);
      await browserTurn();
      assert(browser.calls.some(({ path }) => path === "/v1/factory?range=today"));
      const cost = analyticsPanelsOf(view)[1]!;
      const cards = cost.querySelectorAll(".kpi-cell");
      const totals = cards.filter((cell) => /spend$/i.test(cell.querySelector(".kpi-lbl")?.textContent ?? ""));
      assert.equal(totals.length, 1);
      assert.equal(totals[0]?.dataset.drillTarget, "spend");
      assert.equal(totals[0]?.querySelector(".kpi-val")?.textContent, missing ? "Unavailable" : "$0.00");
      assertNoCostJargon(cost);
    });
  }
});

test("desktop Home shows open alerts and a sorted Lane Summary from loaded entries", async () => {
  const fixture = operationsFixture();
  const now = "2026-12-04T08:23:00Z";
  class FixedDate extends Date { static override now() { return Date.parse(now); } }
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/dashboard") return { ...Object(fixture.responseFor(path)), hostMetrics: { observedAt: now,
      hosts: [{ host: "worker-a", diskPct: 88, memPct: 60, tempC: 50, failedUnits: 0 }], alerts: [] } };
    return fixture.responseFor(path);
  }, { hash: "#home", globals: { Date: FixedDate } });
  await browserTurn();
  const view = browser.element("view");
  assert(view.querySelector(".pulse-desktop-grid"));
  assert.equal(view.querySelector(".pulse-problems-btn")?.getAttribute("aria-expanded"), "true");
  assert.equal(view.querySelector(".pulse-problems")?.hidden, false);
  assert.equal(view.querySelectorAll(".pulse-stat-tile").length, 3);
  assert.equal(view.querySelectorAll(".pulse-tile").length, 2);
  assert(view.querySelector(".pulse-lanes"));
  assert.equal(browser.calls.filter(({ path }) => path.startsWith("/v1/factory?")).length, 1);

  const entries = ["Zulu", "Quiet", "Blocked", "Alpha", "Bravo", "Charlie", "Delta", "Echo", "Paused"].map((name) => ({
    lane: { id: name, slug: name.toLowerCase(), name, status: name === "Paused" ? "paused" : "active", createdAt: now },
    goal: { updatedAt: name === "Quiet" ? "2026-12-02T08:00:00Z" : now,
      statement: `[Portfolio Obj #12] ${name} statement (KR2 0.5: progress)`,
      weeklyPlan: name === "Alpha" ? {} : { nextStep: `[Portfolio Obj #12] ${name} next step (KR1 0.5: progress)` }, metricCurrent: 2, metricTarget: 4 },
    blocker: name === "Blocked" ? { label: "Waiting" } : null,
  }));
  const card: PreviewTestElement = browser.functions.pulseLaneSummary(entries, Date.parse(now));
  const rows = card.querySelectorAll(".pulse-lane-row");
  assert.deepEqual(rows.map(({ href }) => href), ["blocked", "quiet", "alpha", "bravo", "charlie", "delta", "echo"]
    .map((slug) => `#lane/${slug}?target=lane%3A${slug}`));
  assert.match(previewText(rows[0]!), /Blocked.*2\/4.*Blocked next step/);
  assert.match(previewText(rows[1]!), /Quiet >24h.*Quiet next step/);
  assert.match(previewText(rows[2]!), /Alpha statement/);
  assert.doesNotMatch(previewText(card), /Portfolio Obj|\(KR[12]/);
  assert.match(previewText(card), /8 active · 1 blocked · 1 quiet >24h.*\+1 more/);
  assert.equal(card.querySelector(".pulse-lanes-head")?.querySelector("a")?.href, "#lanes?filter=active");
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /@media \(min-width: 1024px\) \{[^]*?\.pulse-desktop-grid \{ grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1\.05fr\); gap: 16px; align-items: start \}/);
  assert.match(html, /\.pulse-lanes \{ display: none/);
});

test("Home shares its reads and keeps decisions and alerts usable when delivery or PRs fail", async () => {
  const fixture = operationsFixture();
  const cases = [
    ["/v1/factory?range=7d", ".pulse-tiles"],
    ["/v1/prs?state=open&limit=200", ".pulse-lane-panel"],
  ] as const;
  for (const [failedPath, selector] of cases) {
    let failing = true;
    const browser = await previewFunctions(true, (path) => path === "/v1/dashboard"
      ? { ...Object(fixture.responseFor(path)), hosts: fixture.health.hosts } : fixture.responseFor(path), {
      hash: "#home",
      respond: (path) => failing && path === failedPath ? { ok: false, status: 502 } : undefined,
    });
    await browserTurn();
    const paths = browser.calls.map(({ path }) => path);
    assert.equal(paths.filter((path) => /^\/v1\/dashboard(?:\?|$)/.test(path)).length, 1);
    assert.equal(paths.filter((path) => path.startsWith("/v1/health/summary")).length, 0);
    assert.deepEqual(paths.filter((path) => path.startsWith("/v1/decisions")), [
      "/v1/decisions?status=all&authority=owner", "/v1/decisions?status=all&authority=owner&view=home",
    ]);
    assert.deepEqual(paths.filter((path) => path.startsWith("/v1/prs")), ["/v1/prs?state=open&limit=200"]);

    const view = browser.element("view");
    const hero = view.querySelector(".pulse-hero");
    const panel = view.querySelector(selector);
    assert(hero && panel);
    assert.equal(view.dataset.viewReady, "home");
    assert.equal(hero.querySelector("h2")?.textContent, "1 thing needs you");
    assert.equal(hero.querySelector(".pulse-decision-title")?.href, "#decisions/decision/decision");
    const alerts = view.querySelector(".pulse-problems-btn");
    assert(alerts);
    assert.match(previewText(alerts), /East sign-in expired/);
    alerts.events.get("click")?.();
    assert.equal(view.querySelector(".pulse-problems")?.hidden, true);
    assert.match(previewText(panel), /unavailable/i);
    assert.doesNotMatch(previewText(hero), /unavailable/i);
    if (selector !== ".pulse-tiles") assert.equal(view.querySelectorAll(".pulse-tile").length, 2);
    if (selector !== ".pulse-lane-panel") assert(view.querySelector(".pulse-lanes"));
    const banner = browser.element("snapshot-banner");
    assert.equal(banner.hidden, false);
    assert.match(banner.textContent, /Some panels are unavailable · retrying in 2s/);
    assert(browser.timers.has(2000));

    failing = false;
    browser.timers.get(2000)?.();
    await browserTurn();
    assert.equal(banner.hidden, true);
    assert.equal(panel.querySelector(".load-error"), undefined);
    assert.equal(view.querySelector(".announcement-strip"), undefined);
  }
});

test("Home paints on mobile while Factory is pending and keeps those panels if Factory fails", async () => {
  const fixture = operationsFixture();
  const factory = Promise.withResolvers<{ ok: false; status: number }>();
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/dashboard") return { ...Object(fixture.responseFor(path)), hosts: fixture.health.hosts };
    return fixture.responseFor(path);
  }, { hash: "#home", mobile: true,
    respond: (path) => path === "/v1/factory?range=7d" ? factory.promise : undefined });
  await browserTurn();

  const view = browser.element("view");
  const hero = view.querySelector(".pulse-hero");
  const alerts = view.querySelector(".pulse-problems-btn");
  const lanes = view.querySelectorAll(".pulse-stat-tile").find((tile) => previewText(tile).includes("Active lanes"));
  const tiles = view.querySelector(".pulse-tiles");
  assert(hero && alerts && lanes && tiles);
  assert.equal(view.dataset.viewReady, "home");
  assert.match(previewText(hero), /1 thing needs you.*Approve cutover/);
  assert.match(previewText(alerts), /East sign-in expired/);
  assert.match(previewText(lanes), /Active lanes 1/);
  assert(hasSkeleton(tiles));
  browser.timers.get(300)?.();
  assert.equal(browser.element("sync-line").hidden, false);
  const decision = hero.querySelector(".pulse-decision-title");

  factory.resolve({ ok: false, status: 502 });
  await browserTurn();
  assert.deepEqual(view.querySelectorAll(".load-error"), [tiles.querySelector(".load-error")]);
  assert.match(previewText(tiles), /Unavailable/);
  assert.equal(hero.querySelector(".pulse-decision-title"), decision);
  assert.equal(view.querySelector(".pulse-problems-btn"), alerts);
  assert(view.querySelectorAll(".pulse-stat-tile").includes(lanes));
  assert.match(browser.element("snapshot-banner").textContent, /Some panels are unavailable · retrying in 2s/);
  browser.timers.get(200)?.();
  assert.equal(browser.element("sync-line").hidden, true);
});

test("Lanes stays usable during Semon outages", async () => {
  const fixture = operationsFixture();
  const browser = await previewFunctions(true, fixture.responseFor, {
    hash: "#lanes",
    respond: (path) => path === "/v1/semon/analytics" ? { ok: false, status: 502 } : undefined,
  });
  await browserTurn();
  const view = browser.element("view");
  assert.equal(view.dataset.viewReady, "lanes");
  assert(view.querySelector(".fleet-card"));
  assert.match(previewText(view), /Task summary unavailable right now/);
  assert.match(browser.element("snapshot-banner").textContent, /Some panels are unavailable/);
});

test("Home summarizes lane issues quietly and opens owner alert details in place", async () => {
  const fixture = operationsFixture();
  const asOf = "2026-12-04T09:15:00Z";
  class FixedDate extends Date {
    static override now() { return Date.parse(asOf); }
  }
  const sourceFreshness = [
    { key: "semon:codex", source: "Semon · Codex", group: "semon", cause: "Writer backlog", error: "Update timed out", lastSuccessAt: "2026-12-04T07:00:00Z", status: "stale", stale: true },
    { key: "github:prs", source: "GitHub PRs", group: "github", lastSuccessAt: "2026-12-04T07:00:00Z", status: "stale", stale: true },
    { key: "t3:host", source: "T3 · Host", group: "t3", lastSuccessAt: "2026-12-04T07:00:00Z", status: "stale", stale: true },
    { key: "interactions:rollup", source: "Interactions · Rollup", group: "interactions", lastSuccessAt: "2026-12-04T07:00:00Z", status: "stale", stale: true },
  ];
  const hostMetrics = { observedAt: asOf, hosts: [
    { host: "worker-a", diskPct: 87.8, memPct: 60, tempC: 51, failedUnits: 0 },
  ], alerts: [{ host: "worker-a", name: "DiskUsageWarning", severity: "warning", summary: "Disk close to full", startsAt: asOf,
    detail: { fixBy: "22:30" } }] };
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/dashboard") return { ...Object(fixture.responseFor(path)), hosts: [], hostMetrics, sourceFreshness,
      agents: [], stalledRuns: [], activeRuns: [], waits: [],
      displayConfig: { hostAlertOwner: "Deming" } };
    if (path === "/v1/health/summary") return { ...fixture.health, hostMetrics, sourceFreshness,
      agents: [], stalledRuns: [], activeRuns: [], waits: [] };
    if (path === "/v1/lanes") return [{ ...fixture.lane, ownerAgentId: null }];
    if (path === "/v1/goals") return [{ ...fixture.goal, updatedAt: "2026-12-02T08:00:00Z" }];
    if (path.startsWith("/v1/decisions?")) return [];
    if (path.startsWith("/v1/factory?")) return { ...Object(fixture.responseFor(path)),
      series: [{ bucket: "2026-12-04", mergedPrs: 153, completedGoals: 0 }] };
    return fixture.responseFor(path);
  }, { hash: "#home", mobile: true, globals: { Date: FixedDate } });
  await browserTurn();
  const view = browser.element("view");
  const hero = view.querySelector(".pulse-hero")!;
  assert.equal(hero.dataset.tone, "all-clear");
  assert.equal(hero.querySelector(".pulse-status")?.dataset.tone, "all-clear");
  assert.equal(hero.querySelector("h2")?.textContent, "Nothing needs you");
  assert.equal(hero.querySelector("p"), undefined);
  assert.deepEqual(view.querySelectorAll(".pulse-lane-issues").map(({ textContent, href }) => [textContent, href]),
    [["Lanes handling 1 issue ›", "#lanes?filter=attention"]]);
  assert.equal(browser.element("snapshot-age").textContent, "4 data sources are delayed");
  const disclosure = view.querySelector(".pulse-problems-btn");
  const list = view.querySelector(".pulse-problems");
  assert(disclosure && list);
  assert.equal(disclosure.getAttribute("aria-controls"), "pulse-problems-list");
  assert.equal(disclosure.getAttribute("aria-expanded"), "false");
  assert.equal(list.hidden, true);
  assert.equal(previewText(disclosure), "5 alerts · Low disk space on worker-a ›");
  assert.equal(disclosure.getAttribute("aria-label"), "5 alerts · Low disk space on worker-a");
  disclosure.events.get("click")?.();
  assert.equal(disclosure.getAttribute("aria-expanded"), "true");
  assert.equal(list.hidden, false);
  const rows = view.querySelectorAll(".pulse-row");
  assert.deepEqual(rows.map(previewText), [
    "worker-a disk 88% full Deming · by 22:30 ›",
    "Codex data 2h behind Semon ›",
    "GitHub PRs data 2h behind Ostrom ›",
    "T3 (Host) data 2h behind Ostrom ›",
    "Interactions (Rollup) data 2h behind Ostrom ›",
  ]);
  assert(rows.every((row) => row.dataset.tone === "warn" && row.tag === "button"));
  const [disk, stale] = rows;
  const dialog = browser.element("pulse-alert-sheet");
  const details = () => previewText(browser.element("pulse-alert-details"));
  const actions = () => browser.element("pulse-alert-actions").children;
  disk?.events.get("click")?.();
  assert.equal(dialog.open, true);
  assert.equal(browser.hash, "#home");
  assert.equal(browser.element("pulse-alert-heading").textContent, "worker-a disk 88% full");
  assert.equal(previewText(browser.element("pulse-alert-status")), "Watch");
  assert.match(details(), /Disk close to full Owner .+ Fix ETA by 22:30 Alert active 2026-12-04 09:15 UTC Context Disk 87.8% · Memory 60% · Temperature 51 °C · 0 failed units/);
  assert.equal(actions()[0]?.href, "#system?tab=hosts&target=host%3Aworker-a");
  browser.element("pulse-alert-close").events.get("click")?.();
  assert.equal(dialog.open, false);

  stale?.events.get("click")?.();
  assert.equal(dialog.open, true);
  assert.match(details(), /Writer backlog.*Last successful update 2026-12-04 07:00 UTC/);
  assert.doesNotMatch(details(), /Fix ETA|no ETA set/);
  assert.equal(actions()[0]?.textContent, "Source freshness ›");
  const sourceAction = actions()[0];
  assert(sourceAction);
  assert.equal(sourceAction.href, "#system?tab=hosts&target=source%3Asemon%3Acodex");
  browser.click(sourceAction);
  await browserTurn();
  assert.equal(dialog.open, false);
  assert.equal(browser.hash, sourceAction.href);
  const landed = previewNodes(view).find(({ dataset }) => dataset.drillTarget === "source:semon:codex");
  assert.equal(landed?.dataset.drillHighlight, "true");
  assert.match(previewText(landed!), /Semon · Codex/);
  browser.back();
  await browserTurn();
  assert.equal(browser.hash, "#home");

  disclosure.focus();
  hostMetrics.hosts[0]!.diskPct = 88.8;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(view.querySelector(".pulse-problems-btn"), disclosure);
  assert.equal(browser.focused, disclosure);
  assert.equal(disclosure.getAttribute("aria-expanded"), "true");
  assert.equal(list.hidden, false);
  assert.equal(previewText(disclosure), "5 alerts · Low disk space on worker-a ›");
  assert.match(previewText(list), /worker-a disk 89% full/);
  assert.equal(view.querySelector(".pulse-decision-action"), undefined);

  view.querySelector(".pulse-row")?.events.get("click")?.();
  const diskLink = actions().find(({ href }) => href === "#system?tab=hosts&target=host%3Aworker-a");
  assert(diskLink);
  browser.click(diskLink);
  await browserTurn();
  assert.equal(dialog.open, false);
  assert.match(previewText(view), /Hosts.*worker-a.*Disk 88\.8%.*Host Alerts.*Disk Usage Warning/);
  browser.navigate("#home");
  await browserTurn();
  const spend = view.querySelector(".pulse-spend-row");
  assert(spend);
  assert.equal(view.querySelector(".pulse-tile-cost"), undefined);
  browser.click(spend);
  await browserTurn();
  assert.equal(browser.hash, "#analytics/cost?range=today&target=spend");
  assert.equal(analyticsTabsOf(view)[1]?.attrs.get("aria-selected"), "true");
});

test("Home puts critical host and budget alerts ahead of watch rows", async () => {
  const fixture = operationsFixture();
  const browser = await previewFunctions(true, (path) => path === "/v1/dashboard" ? {
    ...Object(fixture.responseFor(path)), sourceFreshness: [],
    hosts: fixture.health.hosts,
    displayConfig: { hostAlertOwner: "Host operations", defaultPolicyOwner: "Chief of Staff" },
    hostMetrics: { hosts: [
      { host: "critical-host", diskPct: 92, failedUnits: 2 }, { host: "warning-host", diskPct: 85, failedUnits: 0 },
    ], alerts: [] },
    alerts: [
      { ruleCode: "budget_cap", detail: { budgetId: "team", level: "warning" }, createdAt: fixture.occurredAt },
      { ruleCode: "budget_cap", detail: { budgetId: "team", level: "cap" }, createdAt: fixture.expiry },
    ],
    availability: { window24h: { uptimePct: 99.3 } },
  } : fixture.responseFor(path), { hash: "#home" });
  await browserTurn();
  const view = browser.element("view");
  const hero = view.querySelector(".pulse-hero");
  assert(hero);
  assert.equal(hero.dataset.tone, "watch");
  assert.equal(hero.querySelector("h2")?.textContent, "1 thing needs you");
  const rows = view.querySelectorAll(".pulse-row");
  assert.equal(previewText(view.querySelector(".pulse-problems-btn")!), `${rows.length} alerts · East sign-in expired ›`);
  assert.deepEqual(rows.slice(0, 4).map(previewText), [
    "East sign-in expired Host operations ›",
    "2 failed services on critical-host Host operations ›",
    "critical-host disk 92% full Host operations ›",
    "Budget cap reached Chief of Staff ›",
  ]);
  assert(rows.slice(0, 4).every((row) => row.dataset.tone === "critical" && row.tag === "button"));
  assert(rows.slice(4).every((row) => row.dataset.tone === "warn"));
  assert(rows.some((row) => previewText(row) === "Ostrom uptime 99.3% (target 99.5%) ›"));
});

test("Home uptime alert shows the cause and reports last failure and target clearance when their times are valid", async (t) => {
  const { responseFor } = operationsFixture();
  const latest = "2026-12-04T09:15:00Z";
  const cause = "Dashboard returned HTTP 502 (3 failed checks in 24h)";
  for (const valid of [true, false]) {
    await t.test(valid ? "valid timestamps" : "invalid timestamps", async () => {
      const lastFailureAt = valid ? "2026-12-04T08:56:00Z" : "2026-13-04T08:56:00Z";
      const clearsAt = valid ? "2026-12-05T08:52:00Z" : "unavailable";
      const browser = await previewFunctions(true, (path) => path === "/v1/dashboard" ? {
        ...Object(responseFor(path)), hosts: [], sourceFreshness: [],
        policyAlerts: [
          { ruleCode: "two_failure_stop", createdAt: latest },
          { ruleCode: "budget_warning", createdAt: latest },
        ],
        availability: { window24h: { uptimePct: 99.3 }, latest: { ts: latest }, detail: { cause, lastFailureAt, clearsAt } },
      } : responseFor(path), { hash: "#home", mobile: true });
      await browserTurn();
      const view = browser.element("view");
      const disclosure = view.querySelector(".pulse-problems-btn");
      assert(disclosure);
      assert.equal(previewText(disclosure), "3 alerts · Ostrom uptime below target ›");
      disclosure.events.get("click")?.();
      const rows = view.querySelectorAll(".pulse-row");
      assert.equal(rows.length, 3);
      const [row] = rows;
      assert(row);
      assert.match(previewText(row), /Dashboard returned HTTP 502/);
      row.events.get("click")?.();
      const detail = browser.element("pulse-alert-details");
      assert.equal(detail.querySelector("p")?.textContent, cause);
      assert.deepEqual(detail.querySelectorAll("dt").map(({ textContent }) => textContent),
        ["Owner", "Latest uptime check", ...(valid ? ["Last failure", "Target clears"] : []), "Context"]);
      assert.deepEqual(detail.querySelectorAll("time").map((node) => [node.getAttribute("datetime"), node.textContent]), [
        [latest, "2026-12-04 09:15 UTC"],
        ...(valid ? [[lastFailureAt, "2026-12-04 08:56 UTC"], [clearsAt, "2026-12-05 08:52 UTC"]] : []),
      ]);
    });
  }
});

function mountTestSheet(sheet: PreviewTestElement) {
  sheet.getBoundingClientRect = () => ({ left: 0, width: 360, height: 400 });
  Object.assign(sheet, { scrollTop: 0, clientHeight: 400, scrollHeight: 400 });
  const handle = Object.assign(mockPreviewElement("div"), { className: "sheet-handle" });
  const content = Object.assign(mockPreviewElement("div"), {
    className: "inspector-content", scrollTop: 0, clientHeight: 400, scrollHeight: 400,
  });
  const head = Object.assign(mockPreviewElement("div"), { className: "inspector-head" });
  content.append(head);
  sheet.append(handle, content);
  return { handle, content, head };
}

type SheetEventTarget = PreviewTestElement | { nodeType: 3; parentElement: PreviewTestElement };
function sheetEvent(sheet: PreviewTestElement, type: string, target: SheetEventTarget, input: object) {
  const handler = sheet.events.get(type);
  assert(handler, type);
  let prevented = false;
  Reflect.apply(handler, sheet, [{ type, target, cancelable: true, preventDefault() { prevented = true; }, ...input }]);
  return prevented;
}

function sheetGesture(sheet: PreviewTestElement, target: SheetEventTarget, mode: "pointer" | "touch") {
  const phases = mode === "pointer" ? { start: "down", move: "move", end: "up", cancel: "cancel" }
    : { start: "start", move: "move", end: "end", cancel: "cancel" };
  return (phase: keyof typeof phases, clientY: number, timeStamp: number, cancelable = true) => {
    const point = { clientY, identifier: 1 };
    const input = mode === "pointer" ? { clientY, isPrimary: true, pointerId: 1, pointerType: "touch", button: 0 }
      : { touches: phase === "end" || phase === "cancel" ? [] : [point], changedTouches: [point] };
    return sheetEvent(sheet, mode + phases[phase], target, { ...input, timeStamp, cancelable });
  };
}

test("pointer and touch gestures on bottom-sheet controls leave the sheet in place", async () => {
  const browser = await previewFunctions(true, undefined, { mobile: true });
  const sheet = browser.element("session-inspector");
  const { head, content } = mountTestSheet(sheet);
  const button = mockPreviewElement("button");
  const glyph = mockPreviewElement("span");
  button.append(glyph);
  const link = mockPreviewElement("a");
  const textarea = mockPreviewElement("textarea");
  const select = mockPreviewElement("select");
  head.append(button, select);
  content.append(link, textarea);
  browser.functions.openDialog(sheet);

  const text = { nodeType: 3, parentElement: button } as const;
  for (const target of [button, glyph, link, textarea, select, text]) {
    for (const mode of ["pointer", "touch"] as const) {
      const gesture = sheetGesture(sheet, target, mode);
      const label = `${mode} on ${"tag" in target ? target.tag : "button text"}`;
      gesture("start", 100, 0);
      gesture("move", 350, 50);
      assert.equal(sheet.style.transform, "", label);
      gesture("end", 350, 60);
      assert.equal(sheet.open, true, label);
    }
  }
});

test("bottom-sheet header and body drags wait for 8 px while the handle tracks immediately", async () => {
  const browser = await previewFunctions(true, undefined, { mobile: true });
  const sheet = browser.element("session-inspector");
  const { handle, head, content } = mountTestSheet(sheet);
  browser.functions.openDialog(sheet);

  for (const mode of ["pointer", "touch"] as const) {
    for (const target of [head, content]) {
      const gesture = sheetGesture(sheet, target, mode);
      gesture("start", 100, 0);
      const prevented = gesture("move", 107, 20);
      assert.equal(sheet.style.transform, "");
      if (mode === "pointer") assert.equal(prevented, false);
      assert.equal(gesture("move", 108, 25), true);
      assert.equal(sheet.style.transform, "translate3d(0, 8px, 0)");
      gesture("end", 108, 30);
      assert.equal(sheet.open, true);
      assert.equal(sheet.style.transform, "");
    }
    const gesture = sheetGesture(sheet, handle, mode);
    gesture("start", 100, 0);
    assert.equal(gesture("move", 100.5, 15, false), false);
    assert.equal(sheet.style.transform, "translate3d(0, 0.5px, 0)");
    gesture("end", 100.5, 30);
    assert.equal(sheet.open, true);
    assert.equal(sheet.style.transform, "");
  }
});

test("session inspector allows scrolling inside a textarea until it reaches a boundary", async () => {
  for (const mobile of [true, false]) {
    const browser = await previewFunctions(true, undefined, { mobile });
    const sheet = browser.element("session-inspector");
    const { content } = mountTestSheet(sheet);
    const textarea = Object.assign(mockPreviewElement("textarea"), { scrollTop: 25, clientHeight: 50, scrollHeight: 100 });
    content.append(textarea);
    browser.functions.openDialog(sheet);

    textarea.scrollTop = 0;
    const fromTop = sheetGesture(sheet, textarea, "touch");
    fromTop("start", 100, 0);
    assert.equal(sheetEvent(sheet, "wheel", textarea, { deltaY: 30 }), false);
    assert.equal(fromTop("move", 70, 20), false);
    fromTop("end", 70, 40);
    textarea.scrollTop = 25;

    for (const delta of [-30, 30]) {
      const touch = sheetGesture(sheet, textarea, "touch");
      touch("start", 100, 0);
      assert.equal(sheetEvent(sheet, "wheel", textarea, { deltaY: delta }), false);
      assert.equal(touch("move", 100 - delta, 20), false);
      assert.equal(sheet.style.transform, "");
      touch("end", 100 - delta, 40);

      textarea.scrollTop = delta < 0 ? 0 : 50;
      touch("start", 100, 50);
      assert.equal(sheetEvent(sheet, "wheel", textarea, { deltaY: delta }), true);
      assert.equal(sheetEvent(sheet, "wheel", textarea, { deltaY: delta, cancelable: false }), false);
      assert.equal(touch("move", 100 - delta, 70), true);
      touch("end", 100 - delta, 90);
      textarea.scrollTop = 25;
    }
  }
});

test("a touch starting inside a scrollable sheet descendant lets it scroll first", async () => {
  const overflow = Object.assign(mockPreviewElement("div"), { scrollTop: 25, clientHeight: 50, scrollHeight: 100 });
  const text = mockPreviewElement("p");
  overflow.append(text);
  const browser = await previewFunctions(true, undefined, { mobile: true,
    globals: { getComputedStyle: (node: PreviewTestElement) => ({ overflowY: node === overflow ? "auto" : "visible" }) } });
  const sheet = browser.element("session-inspector");
  const { content } = mountTestSheet(sheet);
  content.append(overflow);
  browser.functions.openDialog(sheet);

  const touch = sheetGesture(sheet, text, "touch");
  touch("start", 100, 0);
  assert.equal(touch("move", 130, 20), false);
  assert.equal(sheet.style.transform, "");
  overflow.scrollTop = 0;
  assert.equal(touch("move", 350, 40), true);
  assert.equal(sheet.style.transform, "");
  touch("end", 350, 60);
  assert.equal(sheet.open, true);
});

test("a dismissed bottom sheet keeps its transform until the close handler runs", async () => {
  const browser = await previewFunctions(true, undefined, { mobile: true });
  const sheet = browser.element("pulse-alert-sheet");
  const { handle } = mountTestSheet(sheet);
  let dismissals = 0;
  browser.functions.openDialog(sheet, () => { dismissals++; });
  const gesture = sheetGesture(sheet, handle, "pointer");

  gesture("start", 100, 0);
  gesture("move", 128, 20);
  assert.equal(sheet.style.transform, "translate3d(0, 28px, 0)");
  gesture("end", 128, 30);
  assert.equal(dismissals, 0);
  assert.equal(sheet.style.transform, "");
  assert.equal(sheet.style.transition, "");

  gesture("start", 100, 100);
  gesture("move", 350, 150);
  gesture("cancel", 350, 160);
  assert.equal(dismissals, 0);
  assert.equal(sheet.style.transform, "");

  gesture("start", 100, 200);
  gesture("move", 350, 250);
  gesture("end", 350, 260);
  assert.equal(dismissals, 1);
  assert.equal(sheet.open, true);
  assert.equal(sheet.style.transform, "translate3d(0, 250px, 0)");
  assert.equal(sheet.style.transition, "none");
  sheet.close();
  assert.equal(sheet.style.transform, "");
  assert.equal(sheet.style.transition, "");
});

test("Alert sheet swipes snap back, allow internal scrolling and dismiss through browser history", async () => {
  const browser = await previewFunctions(true, operationsFixture().responseFor, { hash: "#home", mobile: true });
  await browserTurn();
  const sheet = browser.element("pulse-alert-sheet");
  const { handle, content } = mountTestSheet(sheet);

  const view = browser.element("view");
  view.querySelector(".pulse-problems-btn")?.events.get("click")?.();
  view.querySelector(".pulse-row")?.events.get("click")?.();
  assert.equal(sheet.open, true);
  const pointer = sheetGesture(sheet, handle, "pointer");
  const contentPointer = sheetGesture(sheet, content, "pointer");
  const touch = sheetGesture(sheet, content, "touch");

  pointer("start", 100, 0);
  pointer("move", 128, 20);
  assert.equal(sheet.style.transform, "translate3d(0, 28px, 0)");
  pointer("end", 128, 30);
  assert.equal(sheet.open, true);
  assert.equal(sheet.style.transform, "");
  assert.equal(sheet.style.transition, "");

  content.scrollTop = 80;
  touch("start", 100, 100);
  touch("move", 300, 130);
  touch("end", 300, 140);
  assert.equal(sheet.style.transform, "");
  assert.equal(sheet.open, true);

  content.scrollTop = 0;
  contentPointer("start", 100, 200);
  touch("start", 100, 201);
  contentPointer("move", 151, 225);
  assert.equal(sheet.style.transform, "");
  touch("move", 151, 226);
  assert.equal(sheet.style.transform, "translate3d(0, 51px, 0)");
  contentPointer("end", 151, 234);
  assert.equal(sheet.open, true);
  touch("end", 151, 235);
  assert.equal(sheet.open, false);
  assert.equal(sheet.style.transform, "");
  assert.equal(browser.hash, "#home");
  browser.forward();
  assert.equal(sheet.open, true);
  assert.equal(sheet.style.transform, "");
});

test("Home repeated failure details name the lane and link directly to its pull request", async () => {
  const fixture = operationsFixture();
  const asOf = "2026-12-04T09:15:00Z";
  class FixedDate extends Date {
    static override now() { return Date.parse(asOf); }
  }
  const lane = { ...fixture.lane, name: "Release Engineering", slug: "release", createdAt: asOf };
  const summary = "Release Engineering · example-org/release#818: 2/7 checks failed (4 consecutive heads)";
  const alert = { id: "repeated-failure", laneId: lane.id, ruleCode: "two_failure_stop", summary, createdAt: "2026-12-03T09:00:00Z",
    detail: { repository: "example-org/release", number: 818, consecutiveFailures: 4, eta: "by 22:30" } };
  let policyAlerts: object[] = [alert];
  let defaultPolicyOwner: string | undefined = "Chief of Staff";
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/dashboard") return { policyAlerts, sourceFreshness: [], displayConfig: { defaultPolicyOwner },
      githubPrs: [], agents: [], activeRuns: [], stalledRuns: [], waits: [] };
    if (path === "/v1/lanes") return [lane];
    if (path === "/v1/goals" || path.startsWith("/v1/decisions?")) return [];
    if (path.startsWith("/v1/factory?")) return { ...Object(fixture.responseFor(path)),
      series: [{ bucket: "2026-12-04", mergedPrs: 2, completedGoals: 0 }] };
    return fixture.responseFor(path);
  }, { hash: "#home", mobile: true, globals: { Date: FixedDate } });
  await browserTurn();

  const view = browser.element("view");
  assert.equal(previewText(view.querySelector(".pulse-hero")!), "Nothing needs you All decisions ›");
  assert.equal(view.querySelector(".pulse-problems-wrap"), undefined);
  const [row, ...extraRows] = view.querySelectorAll(".pulse-row");
  assert(row);
  assert.deepEqual(extraRows, []);
  assert.equal(previewText(row), "Repeated failures Release Engineering ›");
  assert.equal(row.getAttribute("aria-label"), "Repeated failures · Release Engineering · Warning");
  row.events.get("click")?.();
  assert.equal(browser.hash, "#home");
  assert.equal(browser.element("pulse-alert-sheet").open, true);
  assert.equal(browser.element("pulse-alert-heading").textContent, "Repeated failures");
  assert.equal(previewText(browser.element("pulse-alert-status")), "Warning");
  const details = browser.element("pulse-alert-details");
  assert.equal(details.querySelector("p")?.textContent, summary);
  assert.match(previewText(details), /Owner .+ Fix ETA by 22:30 Opened 2026-12-03 09:00 UTC Context 4 consecutive failed heads/);
  const actions = browser.element("pulse-alert-actions").children;
  assert.deepEqual(actions.map(({ textContent, href }) => [textContent, href]), [
    ["Open PR #818 ›", "https://github.com/example-org/release/pull/818"], ["View lane ›", "#lane/release?target=alert%3Arepeated-failure"],
  ]);
  actions[0]?.events.get("click")?.();
  assert.equal(browser.element("pulse-alert-sheet").open, false);
  assert.equal(browser.hash, "#home");

  policyAlerts = [
    { laneId: lane.id, ruleCode: "goal_duplicate_open", detail: { ownerPage: false, eta: "20:15" }, createdAt: asOf },
    { laneId: lane.id, ruleCode: "goal_exceeded_unclosed", detail: { ownerPage: false }, createdAt: asOf },
    { laneId: lane.id, ruleCode: "goal_stale", detail: { ownerPage: false }, createdAt: asOf },
    { ruleCode: "decision_delivery_failed", detail: { fixBy: "tomorrow morning" }, createdAt: asOf },
    { ruleCode: "host_limits", detail: { ownerPage: true }, createdAt: asOf },
  ];
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  const rows = view.querySelectorAll(".pulse-row").map(previewText);
  assert.deepEqual(rows, [
    "Decision delivery failed Chief of Staff ›",
    "Host limit reached ›",
  ]);
  assert.deepEqual(view.querySelectorAll(".pulse-lane-issues").map(({ textContent, href }) => [textContent, href]),
    [["Lanes handling 3 issues ›", "#lanes?filter=attention"]]);

  defaultPolicyOwner = undefined;
  policyAlerts = [policyAlerts[3]!];
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(view.querySelector(".pulse-problems-wrap"), undefined);
  const genericRow = view.querySelector(".pulse-row")!;
  assert.equal(previewText(genericRow), "Decision delivery failed ›");
  assert.equal(genericRow.getAttribute("aria-label"), "Decision delivery failed · Critical");
  genericRow.events.get("click")?.();
  assert(!details.querySelectorAll("dt").some(({ textContent }) => textContent === "Owner"));
  assert.doesNotMatch(rows.join("\n"), /\b\w+_\w+\b/);
});

test("Alerts share policy severity with Home, keep titles complete, and disclose raw details on demand", async () => {
  const fixture = operationsFixture();
  const now = Date.parse("2026-12-04T09:00:00Z");
  class FixedDate extends Date { static override now() { return now; } }
  const createdAt = new Date(now).toISOString();
  const technical = "Record 62f90b29-9974-4a03-a9c2-228a79896df8 at 2026-12-04T09:00:00Z (3.2/4.1)";
  const cases = [
    ...["goal_duplicate_open", "goal_exceeded_unclosed", "goal_drift", "quiet_lane", "authority_routing",
      "registered_automation_only", "two_failure_stop", "goal_stale", "pr_green_ci", "budget_warning"]
      .map((ruleCode) => ({ ruleCode, tone: "warn", detail: {} })),
    { ruleCode: "budget_cap", tone: "warn", detail: { level: "warning", budgetId: "warning" } },
    { ruleCode: "budget_cap", tone: "critical", detail: { level: "cap", budgetId: "reached" } },
    ...["decision_delivery_failed", "host_limits"].map((ruleCode) => ({ ruleCode, tone: "critical", detail: {} })),
    ...([[-1, "critical"], [0, "warn"], [7 * 86_400_000, "warn"], [7 * 86_400_000 + 1, "info"]] as const)
      .map(([offset, tone]) => ({ ruleCode: "digest_reminder", tone, detail: { dueAt: new Date(now + offset).toISOString() } })),
  ];
  const alerts = cases.map(({ ruleCode, detail }, index) => ({
    id: `alert-${index}`, ruleCode, detail, summary: technical, createdAt, laneId: fixture.lane.id,
  }));
  const hostMetrics = { hosts: [], alerts: [{ name: "ServiceHealth", severity: "critical", summary: technical }] };
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/health/summary" || path === "/v1/dashboard") {
      return { ...Object(fixture.responseFor(path)), sourceFreshness: [], policyAlerts: alerts, hostMetrics };
    }
    if (path.startsWith("/v1/digest?")) return { sections: { policyAlerts: alerts, lanes: [fixture.lane] } };
    return fixture.responseFor(path);
  }, { hash: "#home", globals: { Date: FixedDate }, mobile: true });
  await browserTurn();
  assert(browser.element("view").querySelectorAll(".pulse-row").some(({ dataset }) => dataset.severity === "Info" && dataset.dueAt));
  browser.navigate("#system?tab=alerts");
  await browserTurn();
  const view = browser.element("view");
  const rows = view.querySelectorAll(".alert-row");
  const labels = { critical: "Critical", warn: "Warning", info: "Info" } as const;
  for (const [index, alert] of alerts.entries()) {
    const tone = cases[index]!.tone as keyof typeof labels;
    const row = rows.find(({ dataset }) => dataset.drillTarget === `alert:${alert.id}`)!;
    const title = previewText(row.querySelector("summary")!);
    assert.doesNotMatch(title, /[_.…]|62f90b29|3\.2/);
    assert.equal(row.dataset.tone, tone);
    assert.equal(row.dataset.severity, labels[tone]);
    assert.equal(row.dataset.dueAt, "dueAt" in alert.detail ? alert.detail.dueAt : undefined);
    assert.equal(row.querySelector(".alert-row-meta")?.querySelector("a")?.href, "#lane/platform");
    assert(!row.querySelector("details")?.open);
    assert.match(previewText(row.querySelector("details")!), /62f90b29-9974/);
  }
  for (const title of ["Service Health", "Host sign-in expired"]) {
    assert.equal(rows.find((row) => row.querySelector(".alert-title")?.textContent === title)?.dataset.severity, "Critical");
  }
});

test("Pending Decisions shows live outcomes from both authorities only when history exists", async () => {
  const fixture = operationsFixture();
  const record = { ...decisionInput, createdAt: fixture.occurredAt };
  const older = { ...record, id: "owner-item", authority: "owner", title: "Approve the release", status: "approved",
    decidedBy: "owner", decidedAt: fixture.occurredAt };
  const newer = { ...record, id: "chief-item", authority: "chief_pm", title: "Review the backlog", status: "rejected",
    decidedBy: "chief_pm", updatedAt: fixture.expiry };
  const pending = { ...record, id: "pending-item", authority: "owner", title: "Choose a release date", status: "pending" };
  let records: (typeof older | typeof newer | typeof pending)[] = [older, newer];
  const browser = await previewFunctions(true, (path) => path === "/v1/decisions?status=all" ? records : fixture.responseFor(path),
    { hash: "#decisions", mobile: true });
  await browserTurn();
  const view = browser.element("view");
  assert.equal(view.querySelector(".inbox-waiting")?.children[0]?.attrs.get("aria-hidden"), "true");
  assert.equal(view.querySelector(".inbox-waiting")?.children[1]?.textContent, "Nothing waiting for you");
  assert.equal(view.querySelector(".inbox-recent-heading")?.textContent, "Recently decided");
  const rows = () => view.querySelectorAll(".inbox-item").map((row) =>
    [row.href, row.querySelector("strong")?.textContent, row.querySelector(".pill")?.textContent]);
  const outcomes = [
    ["#decisions/decision/chief-item", "Review the backlog", "Rejected"],
    ["#decisions/decision/owner-item", "Approve the release", "Approved"],
  ];
  assert.deepEqual(rows(), outcomes);
  assert.match(previewText(view.querySelector(".inbox-item")!), /Chief of Staff/);
  await clickDecisionButton(view, "Recent");
  assert.deepEqual(rows(), outcomes);
  records = [older, newer, pending];
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  await clickDecisionButton(view, "All");
  assert.deepEqual(rows(), [["#decisions/decision/pending-item", "Choose a release date", "Pending"], ...outcomes]);
  records = [];
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  await clickDecisionButton(view, "Pending");
  assert.equal(view.querySelector(".inbox-waiting")?.children[1]?.textContent, "Nothing waiting for you");
  assert.equal(view.querySelector(".inbox-recent-heading"), undefined);
  assert.deepEqual(rows(), []);
  assert(browser.calls.some(({ path }) => path === "/v1/decisions?status=all"));
});

test("Decisions Recent paginates 20 decisions at a time in newest resolution order", async () => {
  const fixture = operationsFixture();
  const decisions = Array.from({ length: 43 }, (_, index) => ({
    ...decisionInput, id: `history-${index}`, title: `Resolved decision ${index}`, status: "approved",
    createdAt: fixture.occurredAt, decidedAt: new Date(Date.parse(fixture.expiry) + index * 1000).toISOString(),
  }));
  const browser = await previewFunctions(true, (path) => {
    if (path.startsWith("/v1/decisions?")) return decisions;
    return fixture.responseFor(path);
  }, { hash: "#decisions", mobile: true });
  await browserTurn();
  const view = browser.element("view");
  assert.equal(view.querySelector(".inbox-pages"), undefined);
  await clickDecisionButton(view, "Recent");
  const titles = () => view.querySelectorAll(".inbox-item").map((row) => row.children[0]?.textContent);
  const page = () => previewText(view.querySelector(".inbox-pages")!);
  assert.equal(page(), "Showing 1–20 of 43 Newer Older");
  assert.equal(titles().length, 20);
  assert.equal(titles()[0], "Resolved decision 42");
  assert.equal(titles().at(-1), "Resolved decision 23");
  assert.equal(controlTestButton(view, "Newer").disabled, true);
  await clickDecisionButton(view, "Older");
  assert.equal(page(), "Showing 21–40 of 43 Newer Older");
  assert.equal(titles()[0], "Resolved decision 22");
  const historyItem = view.querySelector(".inbox-item");
  assert(historyItem);
  browser.click(historyItem);
  await browserTurn();
  assert.match(previewText(view.querySelector(".inbox-pane")!), /Resolved decision 22/);
  browser.back();
  await browserTurn();
  assert.equal(page(), "Showing 21–40 of 43 Newer Older");
  await clickDecisionButton(view, "Older");
  assert.equal(page(), "Showing 41–43 of 43 Newer Older");
  assert.deepEqual(titles(), ["Resolved decision 2", "Resolved decision 1", "Resolved decision 0"]);
  assert.equal(controlTestButton(view, "Older").disabled, true);
  await clickDecisionButton(view, "Newer");
  assert.equal(page(), "Showing 21–40 of 43 Newer Older");
  await clickDecisionButton(view, "Pending");
  assert.equal(view.querySelector(".inbox-pages"), undefined);
});

test("Decision detail surfaces owner authentication and confirmation expiry inline", async () => {
  const fixture = operationsFixture();
  let issuance = 0;
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/m4/hosts") return { hosts: [] };
    if (path === "/v1/m4/confirmations") {
      if (++issuance === 1) throw Object.assign(new Error("Denied"), { status: 403, code: "owner_identity_required" });
      return { confirmationToken: "fixture-expired" };
    }
    if (path === "/v1/m4/decisions/decision/resolve") {
      throw Object.assign(new Error("Confirmation expired"), { status: 410, code: "decision_expired" });
    }
    return fixture.responseFor(path);
  }, { hash: "#decisions/decision/decision" });
  await browserTurn();
  const view = browser.element("view");
  const click = async (label: string) => {
    const button = previewNodes(view).find(({ textContent, tag }) => tag === "button" && textContent === label);
    assert(button);
    await button.events.get("click")?.();
  };
  await click("Approve");
  assert.match(previewText(view), /verified owner sign-in through Cloudflare Access is required/);
  await click("Approve");
  await click("Confirm answer");
  await browserTurn();
  assert.match(previewText(view), /Confirmation expired/);
  assert.match(previewText(view), /Approve cutover/);
  assert.equal(browser.calls.filter(({ path }) => path === "/v1/m4/confirmations").length, 2);
});

test("System renders Classic operations, folds draft and closed PRs, and switches digest windows", async () => {
  const { responseFor, occurredAt, expiry, health } = operationsFixture();
  const policyAlerts = [...health.policyAlerts, { ruleCode: "budget_cap", detail: { level: "cap" },
    summary: "Monthly limit reached", createdAt: "2026-11-19T09:00:00Z" }];
  class FixtureDate extends Date {
    static override now() { return Date.parse("2026-11-23T12:00:00Z"); }
  }
  const browser = await previewFunctions(true, (path) => {
    const response = responseFor(path);
    if (path.startsWith("/v1/digest?")) return { ...Object(response), sections: { ...Object(response).sections, policyAlerts } };
    return response;
  }, { hash: "#system", blockedStorage: true, globals: { Date: FixtureDate } });
  await browserTurn();
  const view = browser.element("view");
  const find = (tag: string, label?: string) => previewNodes(view).find((node) => node.tag === tag && (label === undefined || node.textContent === label));
  assert.equal(browser.element("snapshot-banner").hidden, true);
  assert.equal(browser.element("host-count").textContent, "0/0 hosts");
  const snapshotAge = browser.element("snapshot-age");
  assert.equal(snapshotAge.textContent, "2 data sources are delayed");
  for (const id of ["rail-nav", "mobile-nav"]) {
    const home = browser.element(id).children.find(({ href }) => href === "#home");
    assert.equal(home?.attrs.get("aria-label"), "Home, 1 pending");
  }
  assert(browser.functions.pageCommands.some(({ href }: { href: string }) => href === "#system"));
  const system = previewText(view);
  for (const expected of ["Hosts", "3 sessions tracked · 2 live · v1.2.3", "OAuth expired", "OAuth expiry unknown", "Partial coverage",
    "OAuth refresh failed", "Open Waits", "Release thread", "Untitled thread", "Ship it? · East", "User input", "Approval",
    "Stale delegated waits, over 24h (1)", "Delegated task from Release thread", "Active Runs", "external-run",
    "Stalled Runs", "Z Manager", "Sol", "Newer failure stop", "Budget warning", "2/5 checks failed", "Missing CI signal"]) {
    assert(system.includes(expected), expected);
  }
  const policyPanel = mountedPanels(view).get("alerts-policy");
  assert(policyPanel);
  const policyRows = policyPanel.querySelectorAll(".alert-row");
  assert.deepEqual(policyRows.map((row) => [row.querySelector(".alert-title")?.textContent, row.dataset.severity]), [
    ["Budget cap reached", "Critical"], ["Spend near budget cap", "Warning"],
    ["Repeated failures", "Warning"], ["Repeated failures", "Warning"],
  ]);
  assert.match(previewText(policyRows[2]!), /Newer failure stop/);
  assert.match(previewText(policyRows[3]!), /Real failure stop/);
  assert.doesNotMatch(system, /Draft CI alert|Draft failure stop|Foreign PR|mcp:launch|delegated-task|%3A|agents/);
  assert.equal(snapshotAge.getAttribute("href"), "#system?tab=hosts&target=freshness");
  browser.element("analytics-topbar-view").querySelector(".analytics-info-btn")?.events.get("click")?.();
  const freshness = previewNodes(browser.element("freshness-sources"));
  assert(freshness.some(({ className, textContent }) => className === "freshness-status" && textContent === "Claude 3d old"));
  browser.element("freshness-close").events.get("click")?.();
  const staleWaits = previewNodes(view).find((node) => node.tag === "details" && node.children[0]?.textContent?.startsWith("Stale delegated"));
  assert.equal(staleWaits?.open, false);
  assert.match(previewText(view), /(?:01|13):00 UTC digest · +Summary unavailable/);
  const times = previewNodes(view).filter(({ tag }) => tag === "time");
  assert(times.some(({ title, attrs }) => title === expiry && attrs.get("datetime") === expiry));
  assert(times.some(({ title, attrs }) => title === occurredAt && attrs.get("datetime") === occurredAt));
  const activity = view.querySelectorAll(".system-panel")[2];
  assert(activity);
  const links = activity.querySelectorAll("a");
  assert.deepEqual(links.map(({ href }) => href), [1, 6, 5, 2, 3].map((number) =>
    `https://github.com/${number === 1 ? "ORG/Platform" : "org/platform"}/pull/${number}`));
  const disclosure = () => previewNodes(view).find((node) => node.tag === "details" && node.children[0]?.textContent === "Closed and draft PRs (2)");
  const folded = disclosure();
  assert(folded);
  assert.equal(folded.open, false);
  assert.match(previewText(folded), /Draft fix Draft .*Older merge/);
  folded.open = true;
  folded.events.get("toggle")?.();

  const initialWindow = find("pre")?.textContent;
  const initial = initialWindow?.match(/(01:00Z|13:00Z)/)?.[1];
  assert(initial);
  const windows = ["01:00Z", "13:00Z", "weekly"].filter((value) => value !== initial);
  assert.equal(windows.length, 2);
  for (const value of [...windows, initial]) {
    const change = find("button", value === "weekly" ? value : value.replace("Z", " UTC"));
    assert(change);
    const start = browser.calls.length;
    change.events.get("click")?.();
    assert(browser.calls.slice(start).some(({ path }) => path === `/v1/digest?window=${encodeURIComponent(value)}`));
    await browserTurn();
    assert.equal(find("pre")?.textContent, `# Digest ${value}\n<script>text</script>`);
    assert.equal(disclosure()?.open, true);
  }
  const copy = find("button", "Copy Markdown");
  assert(copy);
  await copy.events.get("click")?.();
  assert.equal(copy.textContent, "Copied");
  assert.deepEqual(browser.clipboard, [find("pre")?.textContent]);
});

test("Operations reads the next PR page for open and recent closed or merged links", async () => {
  const { responseFor, health } = operationsFixture();
  const recent = new Date().toISOString();
  const pr = (number: number, state = "open") => ({ prHost: "github.com", repository: "example/widgets", number, state,
    lastWakeAt: recent, ...(state === "merged" ? { mergedAt: recent } : {}) });
  const fullPage = Array.from({ length: 200 }, (_, index) => pr(index + 1));
  const secondPage = [pr(205), pr(509, "closed"), pr(510, "merged")];
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/health/summary") return { ...health, githubPrs: [] };
    if (path.startsWith("/v1/prs?openOrSince=")) return path.endsWith("&offset=200") ? secondPage : fullPage;
    if (path.startsWith("/v1/prs?state=open")) return path.endsWith("&offset=200") ? [pr(205)] : fullPage;
    return responseFor(path);
  }, { hash: "#system?tab=activity" });
  await browserTurn();

  const [first, second, ...extra] = browser.calls.map(({ path }) => path).filter((path) => path.startsWith("/v1/prs?"));
  assert.match(first ?? "", /^\/v1\/prs\?openOrSince=[^&]+&limit=200$/);
  assert.equal(second, `${first}&offset=200`);
  assert.deepEqual(extra, []);
  const view = browser.element("view");
  const activity = view.querySelectorAll(".system-panel")[2];
  assert(activity && !activity.hidden);
  const closed = activity.querySelectorAll("details").find(({ children }) => children[0]?.textContent === "Closed PRs (2)");
  assert(closed);
  assert(activity.querySelectorAll("a").some(({ href }) => href === "https://github.com/example/widgets/pull/205"));
  assert.deepEqual(closed.querySelectorAll("a").map(({ href }) => href),
    [509, 510].map((number) => `https://github.com/example/widgets/pull/${number}`));

  browser.navigate("#lanes");
  await browserTurn();
  assert.equal(view.dataset.viewReady, "lanes");
  assert.deepEqual(browser.calls.map(({ path }) => path).filter((path) => path.startsWith("/v1/prs?state=open")),
    ["/v1/prs?state=open&limit=200", "/v1/prs?state=open&limit=200&offset=200"]);
});

test("Activity excludes stale open links for old closed or merged GitHub PRs", async (t) => {
  const old = "2026-11-30T00:00:00.000Z";
  const now = "2026-12-08T00:00:00.000Z";
  class FixedDate extends Date {
    static override now() { return Date.parse(now); }
  }
  const store = PlatformStore.open(":memory:", { now: () => old });
  t.after(() => store.close());
  const hostId = "example";
  const threadId = "release-thread";
  const repository = "example/widgets";
  const prs = [506, 507, 508].map((number) => ({ hostId, threadId, repository, number, prHost: "github.com",
    url: `https://github.com/${repository}/pull/${number}`, source: "manual", state: "open" as const,
    watching: false, title: null, headBranch: null, baseBranch: null, isDraft: false }));
  store.reconcileT3Host({ hostId, label: "Example", mcpUrl: "https://example.test/mcp", originNamespace: null,
    connectionState: "connected" }, [{ threadId, prs, runs: [], agent: { id: threadId, hostId, role: "worker",
    connectorKind: "t3", externalRef: `env/${threadId}`, label: "Worker", status: "idle" } }], { observedAt: old });
  for (const pr of prs) store.recordT3PrWake({ ...pr, outcome: "completed", summary: "Checks passed",
    occurredAt: old, watchEnded: true });
  const check = { headSha: null, isDraft: false, totalChecks: 0, failedChecks: 0 };
  store.recordGitHubPrCheck(repository, 507, { ...check, rollupState: "closed" });
  store.recordGitHubPrCheck(repository, 508, { ...check, rollupState: "success", mergedChecked: true });
  const githubPrs = store.listHealthGitHubPrChecks("2026-12-01T00:00:00.000Z");
  assert.deepEqual(githubPrs, []);

  const { responseFor, health } = operationsFixture();
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/health/summary") return { ...health, githubPrs };
    if (path.startsWith("/v1/prs?")) return dispatchPlatformRequest(store, "GET", path, async () => undefined)
      .then(({ status, body }) => { assert.equal(status, 200); return body; });
    return responseFor(path);
  }, { hash: "#system?tab=activity", globals: { Date: FixedDate } });
  await browserTurn();

  const activity = browser.element("view").querySelectorAll(".system-panel")[2];
  assert(activity && !activity.hidden);
  assert.match(previewText(activity), /example\/widgets #506.*unchecked/);
  assert.doesNotMatch(previewText(activity), /example\/widgets #50[78]/);
});

test("Activity and Lane Detail stay usable when friction fails, and System retries it", async () => {
  const { responseFor } = operationsFixture();
  let frictionUnavailable = true;
  const browser = await previewFunctions(true, responseFor, { hash: "#system?tab=activity",
    respond: (path) => frictionUnavailable && path === "/v1/friction?status=open" ? { ok: false, status: 503 } : undefined });
  await browserTurn();

  const view = browser.element("view");
  const [, alerts, activity] = view.querySelectorAll(".system-panel");
  assert(alerts && activity && !activity.hidden);
  assert.equal(view.dataset.viewReady, "system");
  const activityText = previewText(activity);
  for (const label of ["external-run", "Open Waits", "Ship it?", "Route swap"]) assert(activityText.includes(label), label);
  assert.equal(activity.querySelector(".load-error"), undefined);
  controlTestButton(view, "Alerts").events.get("click")?.();
  assert.equal(alerts.hidden, false);
  assert.match(previewText(alerts), /Real failure stop/);
  assert.match(previewText(alerts), /Friction unavailable right now\./);
  const banner = browser.element("snapshot-banner");
  assert.match(banner.textContent, /Some panels are unavailable · retrying in 2s/);
  const retry = browser.timers.get(2000);
  assert(retry);
  frictionUnavailable = false;
  retry();
  await browserTurn();
  assert.match(previewText(alerts), /Missing CI signal/);
  assert.equal(alerts.querySelector(".load-error"), undefined);
  assert.equal(banner.hidden, true);

  frictionUnavailable = true;
  browser.navigate("#lane/platform?tab=prs");
  await browserTurn();
  assert.equal(view.dataset.viewReady, "lane-detail");
  assert.match(previewText(view), /Approve cutover.*Friction unavailable right now\..*Route swap/);
  controlTestButton(view, "Workers & Runs").events.get("click")?.();
  assert.match(previewText(view), /Active Runs Z Manager/);
});

test("fresh System Activity renders before friction settles and retries the failed panel", async () => {
  const { responseFor } = operationsFixture();
  const frictionPath = "/v1/friction?status=open";
  const failed = Promise.withResolvers<{ ok: false; status: number }>();
  const digest = Promise.withResolvers<void>();
  const prs = Promise.withResolvers<void>();
  let pending = true;
  const browser = await previewFunctions(true, (path) => {
    if (path.startsWith("/v1/digest?")) return digest.promise.then(() => responseFor(path));
    if (path.startsWith("/v1/prs?")) return prs.promise.then(() => responseFor(path));
    return responseFor(path);
  }, {
    hash: "#system?tab=activity", mobile: true, trackConnections: true,
    respond: (path) => pending && path === frictionPath ? failed.promise : undefined,
  });
  await browserTurn();

  const view = browser.element("view");
  const [hosts, alerts, activity] = view.querySelectorAll(".system-panel");
  assert(hosts && alerts && activity && !activity.hidden);
  assert(browser.calls.some(({ path }) => path === frictionPath));
  assert.equal(view.dataset.viewReady, "system");
  assert.match(previewText(activity), /Stalled Runs Z Manager.*Ship it\?.*Active Runs external-run/);
  assert.match(previewText(activity), /Loading linked PRs…/);
  assert.match(previewText(hosts), /West/);
  assert.match(previewText(alerts), /Real failure stop.*Loading friction…/);
  assert.equal(alerts.querySelector(".load-error"), undefined);

  failed.resolve({ ok: false, status: 503 });
  pending = false;
  await browserTurn();
  assert.equal(activity.hidden, false);
  assert.match(previewText(activity), /Active Runs external-run/);
  assert.equal(activity.querySelector(".load-error"), undefined);
  controlTestButton(view, "Alerts").events.get("click")?.();
  assert.equal(alerts.hidden, false);
  assert.match(previewText(alerts), /Real failure stop.*Friction unavailable right now\./);
  assert.match(browser.element("snapshot-banner").textContent, /Some panels are unavailable/);
  controlTestButton(alerts, "Retry").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(alerts), /Real failure stop.*Missing CI signal/);
  assert.equal(alerts.querySelector(".load-error"), undefined);
  assert.match(previewText(activity), /Loading linked PRs…/);

  prs.resolve();
  await browserTurn();
  assert.match(previewText(activity), /Route swap/);
  assert.match(previewText(view), /Loading digest…/);
  digest.resolve();
  await browserTurn();
  assert.match(previewText(view), /digest · +Summary unavailable/);
  assert.equal(browser.element("snapshot-banner").hidden, true);
});

test("fresh Lane Detail renders before friction and checkpoints settle and retries friction", async () => {
  const { responseFor, goal, occurredAt } = operationsFixture();
  const frictionPath = "/v1/friction?status=open";
  const checkpointPath = "/v1/checkpoints?lane=platform&limit=20";
  const failed = Promise.withResolvers<{ ok: false; status: number }>();
  const checkpoints = Promise.withResolvers<unknown>();
  let pending = true;
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/lanes/platform/detail") return { ...Object(responseFor(path)), goal };
    if (path === checkpointPath) return checkpoints.promise;
    return responseFor(path);
  }, {
    hash: "#lane/platform?tab=workers", mobile: true, trackConnections: true,
    respond: (path) => pending && path === frictionPath ? failed.promise : undefined,
  });
  await browserTurn();

  const view = browser.element("view");
  assert(browser.calls.some(({ path }) => path === frictionPath));
  assert(browser.calls.some(({ path }) => path === checkpointPath));
  assert.equal(view.dataset.viewReady, "lane-detail");
  assert.equal(browser.element("page-title").textContent, "Platform");
  assert.match(previewText(view), /This week.*Approve cutover.*Loading friction….*Assigned Agents.*Active Runs Z Manager.*Loading checkpoints…/);
  const goalPanel = view.querySelector(".weekly-goal");
  assert(goalPanel);
  assert(previewText(goalPanel).includes(goal.statement));

  failed.resolve({ ok: false, status: 503 });
  pending = false;
  await browserTurn();
  assert.match(previewText(view), /Friction unavailable right now\..*Active Runs Z Manager.*Loading checkpoints…/);
  assert.equal(view.querySelector(".weekly-goal"), goalPanel);
  assert.match(browser.element("snapshot-banner").textContent, /Some panels are unavailable/);
  controlTestButton(view, "Retry").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(view), /Missing CI signal.*Active Runs Z Manager.*Loading checkpoints…/);
  assert.equal(view.querySelector(".load-error"), undefined);

  checkpoints.resolve([{ kind: "shipped", summary: "Candidate shipped", createdAt: occurredAt }]);
  await browserTurn();
  assert.match(previewText(view), /Missing CI signal.*Active Runs Z Manager.*Candidate shipped/);
  assert.equal(browser.element("snapshot-banner").hidden, true);
});

function mountedPanels(view: PreviewTestElement) {
  return new Map(previewNodes(view).flatMap((node) => node.dataset.panelId ? [[node.dataset.panelId, node] as const] : []));
}

function panelCounts(panels: ReturnType<typeof mountedPanels>) {
  return Object.fromEntries([...panels].map(([id, node]) => [id, Number(node.dataset.renderCount)]));
}

test("a superseded Digest result stays hidden behind a modal and only the newest refresh paints", async () => {
  const { responseFor, goal, lane, occurredAt } = operationsFixture();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const third = Promise.withResolvers<void>();
  let digestCalls = 0;
  const browser = await previewFunctions(true, (path) => {
    if (!path.startsWith("/v1/digest?")) return responseFor(path);
    digestCalls += 1;
    if (digestCalls === 1) return { sections: { lanes: [{ ...lane, goal }], policyAlerts: [
      { laneId: lane.id, ruleCode: "budget_warning", summary: "Baseline digest", createdAt: occurredAt },
    ] } };
    const pending = digestCalls === 2 ? first : digestCalls === 3 ? second : third;
    return pending.promise.then(() => ({ sections: { lanes: [{ ...lane, goal }], policyAlerts: [
      { laneId: lane.id, ruleCode: "budget_warning", summary: digestCalls === 2 ? "Superseded alert A"
        : digestCalls === 3 ? "Current alert B" : "Unflushed alert", createdAt: occurredAt },
    ] } }));
  }, { hash: "#lane/platform?tab=workers", mobile: true, trackConnections: true });
  await browserTurn();

  const view = browser.element("view");
  assert.match(previewText(view), /Baseline digest/);
  assert.doesNotMatch(previewText(view), /Superseded alert A|Current alert B/);
  view.querySelector(".fleet-worker")!.events.get("click")?.();
  const inspector = browser.element("session-inspector");
  assert.equal(inspector.open, true);

  browser.element("refresh-view").events.get("click")?.();
  first.resolve();
  await browserTurn();
  assert.doesNotMatch(previewText(view), /Superseded alert A/);

  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(digestCalls, 3);
  inspector.close();
  inspector.events.get("close")?.();
  assert.doesNotMatch(previewText(view), /Superseded alert A|Current alert B/);

  second.resolve();
  await browserTurn();
  assert.match(previewText(view), /Current alert B/);
  assert.doesNotMatch(previewText(view), /Superseded alert A/);

  // A result with no superseding refresh is flushed as soon as the last dialog closes.
  const alertButton = view.querySelector(".fleet-worker")!;
  alertButton.events.get("click")?.();
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(digestCalls, 4);
  third.resolve();
  await browserTurn();
  assert.doesNotMatch(previewText(view), /Unflushed alert/);
  inspector.close();
  inspector.events.get("close")?.();
  assert.match(previewText(view), /Unflushed alert/);
});

test("Lane Detail paints only the panel whose projection changed while a fleet dialog is open", async (t) => {
  const sources = {
    checkpoints: "/v1/checkpoints?lane=platform",
    digest: "/v1/digest?",
    prs: "/v1/prs?openOrSince=",
    friction: "/v1/friction?status=open",
  };
  const permutations = [
    ["checkpoints", "digest", "prs", "friction"],
    ["friction", "prs", "digest", "checkpoints"],
  ] as const;
  for (const [index, order] of permutations.entries()) {
    await t.test(order.join(", "), async () => {
      const { responseFor, goal, lane, occurredAt, health } = operationsFixture();
      const pending = Object.fromEntries(order.map((key) => [key, Promise.withResolvers<void>()]));
      let urgency = "blocking_today";
      const browser = await previewFunctions(true, (path) => {
        if (path === "/v1/lanes/platform/detail") {
          return { ...Object(responseFor(path)), decisions: [{ ...health.pendingOwnerDecisions[0], urgency }] };
        }
        const source = order.find((key) => path.startsWith(sources[key]));
        if (!source) return responseFor(path);
        return pending[source]!.promise.then(() => {
          if (source === "checkpoints") return [{ kind: "shipped", summary: "Candidate shipped", createdAt: occurredAt }];
          if (source === "digest") return { sections: {
            lanes: [{ ...lane, goal }],
            policyAlerts: [{ laneId: lane.id, ruleCode: "budget_warning", summary: "Digest warning", createdAt: occurredAt }],
          } };
          return responseFor(path);
        });
      }, { hash: "#lane/platform?tab=workers", mobile: true, trackConnections: true });
      await browserTurn();

      const view = browser.element("view");
      const panels = mountedPanels(view);
      const ids = ["weekly-goal", "decisions", "policy-alerts", "prs", "friction", "assigned-agents", "active-runs",
        "live-workers", "session-history", "checkpoints", "activity-spend"];
      assert.deepEqual([...panels.keys()].sort(), ids.sort());
      const inspect = view.querySelector(".fleet-worker")!;
      const historyPanel = panels.get("session-history")!;
      assert.equal(historyPanel.tag, "section");
      assert.equal(historyPanel.classList.contains("band-group"), true);
      const history = historyPanel.querySelector("button")!;
      assert.equal(history.getAttribute("aria-haspopup"), "dialog");
      assert.equal(history.disabled, false);
      const checkpointsPanel = panels.get("checkpoints")!;
      assert.equal(checkpointsPanel.classList.contains("band-group"), true);
      assert.equal(checkpointsPanel.querySelector(".panel-body")?.classList.contains("band"), true);
      assert.equal(checkpointsPanel.querySelector(".panel-controls")?.querySelector(".analytics-range-btn")?.isConnected, true);
      assert.equal(checkpointsPanel.querySelector(".panel-body")?.querySelector(".analytics-range-btn"), undefined);
      const opener = index === 0 ? history : inspect;
      const dialog = browser.element(index === 0 ? "fleet-lane-sheet" : "session-inspector");
      opener.focus();
      opener.events.get("click")?.();
      assert.equal(dialog.open, true);
      const dialogFocus = browser.focused;
      const expected = panelCounts(panels);
      for (const source of order) {
        pending[source]!.resolve();
        await browserTurn();
        assert.deepEqual(panelCounts(panels), expected, source);
        assert.deepEqual(mountedPanels(view), panels);
        assert.equal(dialog.open, true);
        assert.equal(browser.focused, dialogFocus);
        assert.equal(view.querySelector(".fleet-worker")!, inspect);
        assert.equal(historyPanel.querySelector("button"), history);
      }
      assert.doesNotMatch(previewText(view), /Digest warning|Candidate shipped/);
      dialog.close();
      dialog.events.get("close")?.();
      for (const id of ["weekly-goal", "policy-alerts", "checkpoints", "friction", "prs"]) expected[id] = expected[id]! + 1;
      assert.deepEqual(panelCounts(panels), expected);
      assert.match(previewText(view), /Digest warning.*Missing CI signal.*Route swap.*Candidate shipped/);
      assert.equal(browser.focused, opener);
      assert.equal(opener.isConnected, true);

      const checkpointFilter = checkpointsPanel.querySelector(".analytics-range-btn")!;
      checkpointFilter.focus();
      browser.timers.get(30_000)?.();
      await browserTurn();
      assert.deepEqual(panelCounts(panels), expected, "unchanged primary data");
      assert.equal(browser.focused, checkpointFilter);
      assert.equal(checkpointFilter.isConnected, true);

      urgency = "digest";
      browser.element("refresh-view").events.get("click")?.();
      await browserTurn();
      assert.deepEqual(panelCounts(panels), { ...expected, decisions: expected.decisions! + 1 });
      assert.equal(browser.focused, checkpointFilter);
      assert.equal(historyPanel.querySelector("button"), history);
    });
  }
});

test("Lane Detail drops an older checkpoint response after the filter changes", async () => {
  const { responseFor, occurredAt } = operationsFixture();
  const older = Promise.withResolvers<unknown>();
  let hold = false;
  const path = "/v1/checkpoints?lane=platform&limit=20";
  const browser = await previewFunctions(true, (requested) => {
    if (requested !== path) return responseFor(requested);
    return hold ? older.promise : [{ kind: "shipped", summary: "Current checkpoint", createdAt: occurredAt }];
  }, { hash: "#lane/platform", mobile: true, trackConnections: true });
  await browserTurn();
  const panels = mountedPanels(browser.element("view"));
  const checkpoints = panels.get("checkpoints")!;
  hold = true;
  browser.element("refresh-view").events.get("click")?.();
  const olderRequest = browser.calls.filter((call) => call.path === path).at(-1)!;
  hold = false;
  const filter = pickPhoneMenu(checkpoints, "Checkpoint filter", "Shipped");
  await browserTurn();
  assert.equal(olderRequest.options.signal?.aborted, true);
  assert.match(previewText(checkpoints), /Current checkpoint/);
  const expected = panelCounts(panels);
  older.resolve([{ kind: "shipped", summary: "Old checkpoint", createdAt: occurredAt }]);
  await browserTurn();
  assert.deepEqual(panelCounts(panels), expected);
  assert.doesNotMatch(previewText(checkpoints), /Old checkpoint/);
  assert.equal(browser.focused, filter);
  assert.equal(filter.isConnected, true);
});

test("Lane Detail updates a live worker's opener in place and falls back when the worker leaves", async () => {
  const { responseFor, health } = operationsFixture();
  let label = "Worker initial label";
  let live = true;
  const browser = await previewFunctions(true, (path) => path === "/v1/dashboard" ? {
    ...health, agents: health.agents.map((agent) => agent.id === "worker"
      ? { ...agent, label, status: live ? "active" : "idle" } : agent),
  } : responseFor(path), { hash: "#lane/platform?tab=workers", trackConnections: true });
  await browserTurn();
  const view = browser.element("view");
  const worker = view.querySelector(".fleet-worker")!;
  const inspector = browser.element("session-inspector");
  worker.focus();
  worker.events.get("click")?.();
  assert.equal(inspector.open, true);

  label = "Worker revised label";
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(view.querySelector(".fleet-worker"), worker);
  assert.match(previewText(worker), /Worker revised label/);
  inspector.close();
  inspector.events.get("close")?.();
  assert.equal(browser.focused, worker);

  worker.events.get("click")?.();
  live = false;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(inspector.open, true);
  assert.equal(worker.isConnected, false);
  inspector.close();
  inspector.events.get("close")?.();
  assert.equal(browser.focused, mountedPanels(view).get("session-history")?.querySelector("button"));
});


test("Factory reports monthly cap, all budgets, and spend coverage", async () => {
  const { responseFor } = operationsFixture();
  const browser = await previewFunctions(true, responseFor, { hash: "#factory" });
  await browserTurn();
  assert.equal(browser.element("snapshot-banner").hidden, true);
  const view = browser.element("view");
  const meter = previewNodes(view).find(({ tag }) => tag === "progress");
  assert(meter);
  assert.equal(meter.value, 100);
  assert.equal(meter.max, 100);
  assert.equal(meter.attrs.get("aria-label"), "Monthly spend $120.00 / $100.00 cap");
  const text = previewText(view);
  for (const expected of ["team-cap", "lane · platform-id · lane-cap · weekly", "disabled", "Estimated USD $125.00",
    "Reported USD $119.00", "Billed USD $120.00", "Coverage partial", "3 unpriced steps across 2 sessions", "4 unlinked runs",
    "No priced sessions", "Unavailable"]) assert(text.includes(expected), expected);
});

test("Lanes counts tracked and linked PR merges on the viewer's local day", async () => {
  const now = "2026-12-03T18:00:00Z";
  class FixedDate extends Date {
    static override now() { return Date.parse(now); }
  }
  const { responseFor, health } = operationsFixture();
  const healthPath = "/v1/health/summary?tz=Asia%2FShanghai";
  const repository = "org/platform";
  const linked = ["2026-12-03T14:00:00Z", "2026-12-03T15:59:59.999Z", "2026-12-03T16:00:00Z",
    "2026-12-03T17:00:00Z", "2026-12-03T18:00:00.001Z"]
    .map((mergedAt, index) => ({ prHost: "github.com", repository, number: index + 1, state: "merged", mergedAt }));
  const browser = await previewFunctions(true, (path) => {
    if (path === healthPath || path === "/v1/dashboard?tz=Asia%2FShanghai") return { ...health, mergedPrsToday: [{ repository, number: 3 }, { repository, number: 6 }] };
    if (path.startsWith("/v1/prs?openOrSince=")) return linked;
    return responseFor(path);
  }, { hash: "#lanes", timeZone: "Asia/Shanghai", globals: { Date: FixedDate } });
  await browserTurn();
  assert(browser.calls.some(({ path }) => path === healthPath));
  const card = browser.element("view").querySelector(".fleet-card");
  assert(card);
  browser.click(card);
  await browserTurn();
  const view = browser.element("view");
  view.querySelectorAll("button").find(({ textContent }) => textContent === "Workers & Runs")?.events.get("click")?.();
  view.querySelectorAll("button").find(({ className, textContent }) => className === "fleet-action" && /finished/.test(textContent))
    ?.events.get("click")?.();
  browser.element("fleet-sheet-tabs").children[0]?.events.get("click")?.();
  assert.match(previewText(browser.element("fleet-sheet-panel")), / · 3 PRs merged today · /);
});

test("Lane directory and detail keep earlier goals and show scoped operations, agents, and PRs", async () => {
  const { responseFor, goal, alerts } = operationsFixture();
  const browser = await previewFunctions(true, responseFor, { hash: "#lanes" });
  await browserTurn();
  const view = browser.element("view");
  const goalLabels = ["This week", goal.statement, "2 of 4 done", "Publish the spec", "Merge the follow-up",
    "Land the route swap", "Blocker: Approve cutover"];
  const card = view.querySelector(".fleet-card");
  assert(card);
  const directory = previewText(view);
  assert(directory.includes(goal.statement));
  for (const label of ["Publish the spec", "Land the route swap"]) assert(!directory.includes(label), label);
  browser.click(card);
  await browserTurn();
  const detail = previewText(view);
  for (const label of goalLabels) assert(detail.includes(label), label);
  assert.equal(browser.element("back-btn").attrs.get("aria-label"), "Back to Lanes");
  for (const label of [...goalLabels, "Open Decisions", "Policy Alerts", "Missing CI signal", alerts[3]!.summary,
    "Closed and draft PRs (2)", "2/5 checks failed"]) assert(detail.includes(label), label);
  assert.doesNotMatch(detail, /Other lane friction|Draft CI alert/);
  const workers = previewNodes(view).find(({ textContent }) => textContent === "Workers & Runs");
  assert(workers);
  workers.events.get("click")?.();
  const assigned = previewText(view);
  assert.match(assigned, /Assigned Agents Z Manager Lane owner lane manager waiting Stalled run East A Worker worker active East/);
  assert.equal(browser.element("page-title").textContent, "Platform");
  browser.navigate("#lane/missing");
  await browserTurn();
  assert.equal(browser.element("page-title").textContent, "Lane unavailable");
  assert.equal(browser.element("back-btn").hidden, true);
  assert.equal(browser.element("crumb-current").textContent, "Lane unavailable");
  browser.navigate("#overview");
  await browserTurn();
  assert.equal(browser.element("breadcrumbs").querySelectorAll("a").length, 0);
  browser.navigate("#lane/platform");
  await browserTurn();
  assert.equal(browser.element("breadcrumbs").querySelector("a")?.href, "#lanes");
  browser.navigate("#lane/missing");
  await browserTurn();
  assert.equal(browser.element("breadcrumbs").querySelector("a")?.href, "#lanes");
});

test("Fleet pins stalled lanes and opens the blocker from Session History", async () => {
  const { responseFor, health } = operationsFixture();
  health.agents.find(({ id }) => id === "manager")!.label = "Platform Manager";
  const browser = await previewFunctions(true, responseFor, { hash: "#lanes" });
  await browserTurn();
  const view = browser.element("view");
  assert.match(previewText(view), /Needs attention \(1\).*Platform Stalled run Ship the platform 2 of 4 Blocker: Platform Manager/);
  assert.equal(view.querySelector(".pulse-hero"), undefined);
  const card = view.querySelector(".fleet-card");
  assert(card?.className.includes("fleet-attention"));
  assert.equal(card?.href, "#lane/platform");
  assert.equal(card?.tag, "a");
  assert.equal(card?.children.length, 4);
  assert.equal(card?.querySelectorAll("button").length, 0);
  assert(card);
  browser.click(card);
  await browserTurn();
  assert(!view.querySelectorAll("button").some(({ textContent }) => textContent === "Inspect session"));
  controlTestButton(view, "Workers & Runs").events.get("click")?.();
  mountedPanels(view).get("session-history")?.querySelector("button")?.events.get("click")?.();
  assert.equal(browser.element("fleet-lane-sheet").open, true);
  browser.element("fleet-sheet-tabs").children[0]?.events.get("click")?.();
  const manager = browser.element("fleet-sheet-panel").querySelectorAll(".fleet-worker")
    .find((item) => previewText(item).includes("Platform Manager"));
  assert(manager);
  assert.equal(manager.attrs.get("aria-haspopup"), "dialog");
  manager.events.get("click")?.();
  assert.equal(browser.element("session-inspector").open, true);
  const inspector = previewText(browser.element("inspector-data"));
  assert.match(inspector, /^Platform Manager Status Blocked Doing now Run stalled Last result No recent result recorded\. Open items 1 active run/);
  assert.doesNotMatch(inspector, /manager-thread|East/);
  await browserTurn();
  assert.match(previewText(browser.element("inspector-data")), /1 open PR.*Route swap/);
  const detail = browser.element("inspector-detail");
  assert.equal(detail.href, "#lane/platform/workers");
  Reflect.apply(detail.events.get("click")!, null, [{ preventDefault() {} }]);
  assert.equal(browser.element("session-inspector").open, false);
  await browserTurn();
  assert.equal(browser.element("back-btn").attrs.get("aria-label"), "Back to Lanes");
  assert.match(previewText(view), /Assigned Agents.*Platform Manager.*Active Runs/);
  const focused = previewNodes(view).find(({ className }) => className.includes("fleet-focused"));
  assert(focused);
  assert.match(previewText(focused), /^Platform Manager/);
  const desktopTabs = view.querySelector(".lane-detail-tabs")?.querySelector(".desktop-only");
  assert.equal(desktopTabs?.children.find(({ textContent }) => textContent === "Workers & Runs")?.attrs.get("aria-pressed"), "true");
});

test("Lanes keep cards compact and Lane Detail shows every key result", async () => {
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /\.fleet-card-goal, \.fleet-card-next \{[^}]*-webkit-line-clamp: 2/);
  assert.match(html, /\.fleet-group-toggle \{[^}]*width: 100%; min-height: 44px/);
  assert.match(html, /\.goal-result-row \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto/);
  const fixture = operationsFixture();
  const now = "2026-12-03T09:00:12.000Z";
  const checked = "2026-12-03T09:00:00.000Z";
  class FixedDate extends Date {
    static override now() { return Date.parse(now); }
  }
  const lanes = ["worker", "ci", "input", "idle"].map((key) => ({
    id: key, slug: key, name: `Lane ${key}`, ownerAgentId: `agent-${key}`, status: "active",
  }));
  const agents = lanes.map((lane) => ({
    ...fixture.health.agents[0], id: lane.ownerAgentId, laneId: lane.id, status: lane.id === "idle" ? "idle" : "waiting",
    connectorKind: "t3", label: `Manager ${lane.id}`, role: "manager", externalRef: `fixture/thread-${lane.id}`,
    delegation: { parentRef: null, awaitedThreadIds: [], waitingFor: lane.id === "idle" ? null : lane.id },
  }));
  const statement = "Finish the release with a complete record of each release check. Keep the evidence for the next review.";
  const keyResults = [
    { id: "KR1", title: "Verify each install", score: 1, evidence: "All package fixtures recorded" },
    { id: "KR2", label: "Complete the upgrade guide", score: 0.85 },
    { name: "Publish the release notes", score: "pending" },
    { id: "KR4", title: "Run the rollback exercise", score: 0.5, notes: "Retest the restore step" },
    { id: "KR5", title: "Record sign-off", score: 0.1 },
  ];
  const goals = lanes.map((lane) => ({
    ...fixture.goal, laneId: lane.id, weekStart: "2026-11-30",
    statement: `[Portfolio Obj #2] Weekly objective: ${statement}`,
    metricUnit: "milestones", metricCurrent: 2, metricTarget: 3,
    ...(lane.id === "worker" ? { metricName: "OKR score", metricUnit: "%", metricCurrent: 66, metricTarget: 100 } : {}),
    weeklyPlan: lane.id === "worker" ? { keyResults } : { milestones: ["Publish the verification report"] },
  }));
  const open = { hostId: "east", threadId: "thread-input", kind: "user_input",
    questions: [{ question: "Approve the fixture?" }], occurredAt: checked };
  const activeRuns = agents.filter(({ laneId }) => laneId === "worker" || laneId === "ci")
    .map(({ id, laneId }) => ({ id: `run-${laneId}`, agentId: id, laneId, status: "running",
      startedAt: checked, updatedAt: checked, completedAt: null }));
  let waits = [open];
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/lanes") return lanes;
    if (path === "/v1/goals") return goals;
    if (path.startsWith("/v1/lanes/") && path.endsWith("/detail")) {
      const lane = lanes.find(({ slug }) => path === `/v1/lanes/${slug}/detail`);
      assert(lane);
      return { lane, currentWeekGoal: goals.find(({ laneId }) => laneId === lane.id), prs: [], decisions: [],
        timeline: [], spend: fixture.health.spend };
    }
    if (path.startsWith("/v1/decisions?")) return [];
    if (path === "/v1/dashboard") return { ...fixture.health, generatedAt: checked, agents, waits, activeRuns, stalledRuns: [], sourceFreshness: [] };
    if (path === "/v1/health/summary") return { ...fixture.health, agents, waits, activeRuns, stalledRuns: [] };
    return fixture.responseFor(path);
  }, { hash: "#lanes", globals: { Date: FixedDate } });
  await browserTurn();
  const view = browser.element("view");
  const find = (label: string) => previewNodes(view).find(({ tag, textContent }) => tag === "button" && textContent === label);
  assert.equal(view.querySelector(".pulse-hero"), undefined);
  const cards = previewNodes(view).filter(({ className }) => className.includes("fleet-card") && !className.includes("fleet-cards"));
  const workerCard = cards.find((node) => /Lane worker Waiting on Worker/.test(previewText(node)));
  assert(workerCard);
  assert(cards.some((node) => /Lane ci Waiting on CI/.test(previewText(node))));
  assert.equal(workerCard.href, "#lane/worker");
  assert.equal(workerCard.tag, "a");
  assert.equal(workerCard.children.length, 4);
  assert.equal(workerCard.querySelector(".fleet-card-goal")?.textContent, statement);
  assert.equal(workerCard.querySelector(".fleet-card-progress")?.querySelector("strong")?.textContent, "1 of 5");
  assert(workerCard.querySelector(".bar-fill"));
  assert.equal(workerCard.querySelectorAll(".goal-result-row").length, 0);
  assert.equal(workerCard.querySelectorAll("button").length, 0);
  const status = workerCard.querySelector(".pill");
  assert(status);
  assert(!status.classList.contains("warn"));
  assert.doesNotMatch(previewText(workerCard), /Inspect session|All package fixtures recorded|Run the rollback exercise|Record sign-off/);
  const toggle = (id: string) => view.querySelectorAll("button").find((node) => node.getAttribute("aria-controls") === `lane-group-${id}`)!;
  assert.equal(toggle("attention").getAttribute("aria-expanded"), "true");
  assert.equal(toggle("active").getAttribute("aria-expanded"), "true");
  assert.equal(toggle("idle").getAttribute("aria-expanded"), "false");
  assert.match(previewText(toggle("idle")), /Idle \(1\) ▸/);
  assert(!view.querySelectorAll(".fleet-card").some(({ href }) => href === "#lane/idle"));
  toggle("idle").events.get("click")?.();
  assert.match(previewText(toggle("idle")), /Idle \(1\) ▾/);
  assert(view.querySelectorAll(".fleet-card").some(({ href }) => href === "#lane/idle"));
  waits = [];
  browser.timers.get(30_000)?.();
  await browserTurn();
  assert.equal(view.querySelector(".pulse-hero"), undefined);

  browser.navigate("#lane/worker");
  await browserTurn();
  const goalCard = previewNodes(view).find(({ className }) => className.includes("weekly-goal"));
  assert(goalCard);
  assert.match(previewText(view.querySelector(".lane-detail-head")!), /^Waiting on Worker · active /);
  assert.match(previewText(goalCard), /^This week 1 of 5 done/);
  assert.equal(goalCard.querySelector(".lane-goal-title")?.textContent, statement);
  assert.deepEqual(goalCard.querySelectorAll(".goal-result-row").map(previewText), [
    "Verify each install ✓ 100%", "Complete the upgrade guide 85%", "Publish the release notes Not scored yet",
    "Run the rollback exercise 50%", "Record sign-off 10%",
  ]);
  assert.equal(goalCard.querySelectorAll(".bar-fill").length, 4);
  assert.doesNotMatch(previewText(goalCard), /on track|Waiting on Worker|more/);
  assert.equal(view.querySelector(".lane-detail-head")?.querySelector("time"), undefined);
  assert(!view.querySelectorAll("button").some(({ textContent }) => textContent === "Inspect session"));
  const evidence = view.querySelector(".lane-evidence")!;
  assert(!evidence.open);
  assert.match(previewText(evidence), /All package fixtures recorded.*Retest the restore step/);

  browser.navigate("#lane/ci");
  await browserTurn();
  assert.match(previewText(view.querySelector(".weekly-goal")!), /2 of 3 done.*Publish the verification report/);
  browser.navigate("#lanes");
  await browserTurn();
  assert.equal(toggle("idle").getAttribute("aria-expanded"), "true");
  assert(view.querySelectorAll(".fleet-card").some(({ href }) => href === "#lane/idle"));
});

test("Lane owner copy keeps readable counts and dates and discloses raw evidence", async () => {
  const { functions } = await previewFunctions(true);
  const { lane } = operationsFixture();
  const revision = "a1b2c3d";
  const identifier = ["12345678", "1234", "1234", "1234", "123456789012"].join("-");
  const when = "2026-12-09T10:45:00Z";
  const reference = "https://example.test/changes/42";
  const goal = {
    statement: `Verify 3/3 hosts · p95_latency (${revision})`,
    metricName: "key_results_completed", metricCurrent: 0.55, metricTarget: 1,
    weeklyPlan: {
      nextStep: `Review [PR #42](${reference}) at ${revision} · Due 12/09`,
      due: when,
      keyResults: [{ title: `Record 0.55 / 1 for key_results_completed (${identifier})`, score: 0.55 }],
    },
  };
  const steps = { next: goal.weeklyPlan.nextStep, blocker: "Wait for pull request #43. Review PR 123 for acceded and defaced entries in batch 12345678." };
  const [weekly, next]: PreviewTestElement[] = functions.laneGoalContent(goal, steps);
  assert(weekly && next);
  const card: PreviewTestElement = functions.fleetCard({ lane, goal, alerts: [], decisions: [], live: [] });
  const evidence = next.querySelector(".lane-evidence")!;
  assert(!evidence.open);
  assert.equal(evidence.querySelector("summary")?.textContent, "Details & evidence links");
  const primary = [previewText(card), previewText(weekly), ...next.children.filter((node) => node !== evidence).map(previewText)].join(" ");
  for (const raw of [revision, identifier, when, reference, "PR #", "request #", "PR 123", "0.55 / 1", "p95_latency", "key_results_completed"]) {
    assert(!primary.includes(raw), raw);
  }
  assert.match(primary, /3\/3 hosts.*p95 latency.*0 of 1.*Due 12\/09.*Record 55% for key results completed/);
  assert.match(primary, /Next Review the pull request.*Wait for the pull request/);
  assert.match(primary, /acceded and defaced entries in batch 12345678/);
  for (const raw of [revision, identifier, when, "PR #42", "pull request #43", "PR 123"]) assert(previewText(evidence).includes(raw), raw);
  assert.equal(evidence.querySelector("a")?.href, reference);
});

test("Lane Detail prefers a newer open goal over the completed goal for the current week", async () => {
  const fixture = operationsFixture();
  const completed = { ...fixture.goal, completedAt: fixture.occurredAt };
  const latest = { ...fixture.goal, weekStart: "2026-11-23", statement: "Finish the release follow-ups" };
  const browser = await previewFunctions(true, (path) => path === "/v1/lanes/platform/detail"
    ? { ...Object(fixture.responseFor(path)), currentWeekGoal: completed, goal: latest }
    : fixture.responseFor(path), { hash: "#lane/platform", mobile: true });
  await browserTurn();
  const view = browser.element("view");
  assert.equal(view.querySelector(".lane-goal-title")?.textContent, latest.statement);
  const titles = ["This week", "Open Decisions", "Policy Alerts", "Open Friction", "GitHub PRs", "Checkpoints"];
  const paths = titles.map((title) => {
    const heading = view.querySelectorAll("h2").find(({ textContent }) => textContent === title);
    const glyph = heading?.querySelector("svg");
    assert.equal(glyph?.attrs.get("data-ui-icon"), "ostrom", title);
    return glyph?.querySelector("path")?.attrs.get("d");
  });
  assert(paths.every((path) => path && path !== "M3 6h18M3 12h18M3 18h18"));
  assert.equal(new Set(paths).size, titles.length);
});

test("Goal details, Fleet, and Pulse agree on percentage scales", async () => {
  const { functions } = await previewFunctions(true);
  const { lane, goal, occurredAt } = operationsFixture();
  const entry = { lane, alerts: [], decisions: [], live: [] };
  const cases = [
    ["pct_0_100", 66, 100, "66%", "66%"],
    ["pct_0_100", 70, 100, "70% · on track", "70%"],
    ["pct_0_100", 81, 100, "81% · on track", "81%"],
    ["pct_0_100", 73, 70, "73% · target 70%", "73%"],
    [" pct_0_100 ", 66, undefined, "66%", "66%"],
    ["pct_0_100", 66, Infinity, "66%", "66%"],
    ["%", 81, 100, "81% · on track", "81%"],
    ["pct_0_1", 0.66, 1, "66% · target 100%", "66%"],
    ["pct_0_1", 0.66, undefined, "66%", "66%"],
    ["0-1", 0.73, 0.7, "73% · target 70%", "73%"],
    ["score (0–1)", 0.73, undefined, "73%", "73%"],
    [undefined, 0.73, 0.7, "73% · target 70%", "73%"],
  ] as const;
  for (const [metricUnit, metricCurrent, metricTarget, detail, compact] of cases) {
    const metric = { ...goal, metricUnit, metricCurrent, metricTarget };
    const card: PreviewTestElement = functions.fleetCard({ ...entry, goal: metric });
    const pulse: PreviewTestElement = functions.pulseLaneSummary([{ ...entry, goal: metric }], Date.parse(occurredAt));
    assert.equal(functions.goalMetric(metric, true), detail);
    assert.equal(functions.goalMetric(metric, false), detail);
    assert.equal(card.querySelector(".fleet-card-progress")?.querySelector("strong")?.textContent, compact);
    assert.equal(pulse.querySelector(".pulse-lane-progress")?.textContent, compact);
  }
});

test("Goal metrics preserve count labels and handle lanes without progress", async () => {
  const { functions } = await previewFunctions(true);
  const { lane, goal, occurredAt } = operationsFixture();
  const entry = { lane, alerts: [], decisions: [], live: [] };
  const cardProgress = (entry: object) => {
    const card: PreviewTestElement = functions.fleetCard(entry);
    return card.querySelector(".fleet-card-progress")?.querySelector("strong")?.textContent;
  };
  const pulseProgress = (entry: object) => {
    const pulse: PreviewTestElement = functions.pulseLaneSummary([entry], Date.parse(occurredAt));
    return pulse.querySelector(".pulse-lane-progress")?.textContent;
  };
  const units = [
    ["PRs", "PRs"], ["milestones", "milestones"], ["items", "items"],
    ["reviewed_items", "reviewed items"], ["reviewed-items", "reviewed items"],
  ];
  for (const [metricUnit, label] of units) {
    const metric = { ...goal, metricUnit };
    const laneWithGoal = { ...entry, goal: metric };
    assert.equal(functions.goalMetric(metric, true), `PRs merged · 2/4 ${label}`);
    assert.equal(functions.goalMetric(metric, false), `2/4 ${label}`);
    assert.equal(cardProgress(laneWithGoal), "2 of 4");
    assert.equal(pulseProgress(laneWithGoal), "2/4");
  }
  const noTarget = { ...goal, metricTarget: undefined };
  assert.equal(functions.goalMetric(noTarget, true), "PRs merged · 2 PRs");
  assert.equal(cardProgress({ ...entry, goal: noTarget }), "2 PRs");
  assert.equal(pulseProgress({ ...entry, goal: noTarget }), "No goal");

  for (const goalless of [entry, { ...entry, goal: null }]) {
    assert.equal(cardProgress(goalless), "No weekly goal");
    assert.equal(pulseProgress(goalless), "No goal");
  }
  const missingCurrent = { ...goal, metricCurrent: NaN };
  assert.equal(functions.goalMetric(missingCurrent), "");
  assert.equal(cardProgress({ ...entry, goal: missingCurrent }), "Progress unavailable");
  assert.equal(pulseProgress({ ...entry, goal: missingCurrent }), "No goal");
  const completed = { ...missingCurrent, completedAt: occurredAt };
  assert.equal(functions.goalMetric(completed), "");
  assert.equal(cardProgress({ ...entry, goal: completed }), "4 of 4");
  assert.equal(pulseProgress({ ...entry, goal: completed }), "100%");

  const completedMilestones = { ...goal, metricUnit: "milestones", completedAt: occurredAt };
  assert.equal(functions.goalMetric(completedMilestones), "2/4 milestones");
  assert.equal(cardProgress({ ...entry, goal: completedMilestones }), "4 of 4");
  assert.equal(pulseProgress({ ...entry, goal: completedMilestones }), "100%");
});

test("Lanes prefers the newest unfinished goal over older unfinished and completed goals", async () => {
  const fixture = operationsFixture();
  const lanes = [
    { id: "pulse", slug: "pulse", name: "Pulse lane", status: "active", ownerAgentId: "manager-pulse" },
    { id: "ties", slug: "ties", name: "Tie lane", status: "active", ownerAgentId: "manager-ties" },
    { id: "completed", slug: "completed", name: "Completed lane", status: "active", ownerAgentId: "manager-completed" },
  ];
  const goals = [
    { ...fixture.goal, laneId: "pulse", weekStart: undefined, updatedAt: "2026-12-02T10:00:00Z",
      completedAt: null, statement: "Missing week unfinished goal" },
    { ...fixture.goal, laneId: "pulse", weekStart: "2026-12-07", updatedAt: "invalid",
      completedAt: null, statement: "Invalid update unfinished goal" },
    { ...fixture.goal, laneId: "pulse", weekStart: "2026-12-07",
      completedAt: null, statement: "Missing update unfinished goal" },
    { ...fixture.goal, laneId: "pulse", weekStart: "2026-12-07", updatedAt: "2026-12-02T10:00:00Z",
      completedAt: null, statement: "Newest unfinished goal" },
    { ...fixture.goal, laneId: "pulse", weekStart: "2026-11-30", updatedAt: "2026-11-30T10:00:00Z",
      completedAt: "2026-12-01T10:00:00Z", statement: "Older completed goal" },
    { ...fixture.goal, laneId: "pulse", weekStart: "2026-11-30", updatedAt: "2026-12-01T10:00:00Z",
      completedAt: null, statement: "Older unfinished goal" },
    { ...fixture.goal, laneId: "pulse", weekStart: null, updatedAt: "2026-12-03T10:00:00Z",
      completedAt: null, statement: "Null week unfinished goal" },
    { ...fixture.goal, laneId: "ties", weekStart: "2026-12-07", updatedAt: "2026-12-01T10:00:00Z",
      completedAt: null, statement: "Older tie update" },
    { ...fixture.goal, laneId: "ties", weekStart: "2026-12-07", updatedAt: "2026-12-02T10:00:00Z",
      completedAt: null, statement: "Newer tie update" },
    { ...fixture.goal, laneId: "completed", weekStart: "2026-11-30", updatedAt: "2026-12-01T10:00:00Z",
      completedAt: "2026-12-01T11:00:00Z", statement: "Older completed fallback" },
    { ...fixture.goal, laneId: "completed", weekStart: "2026-12-07", updatedAt: "2026-12-02T10:00:00Z",
      completedAt: "2026-12-02T11:00:00Z", statement: "Newest completed fallback" },
  ];
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/lanes") return lanes;
    if (path === "/v1/goals") return goals;
    if (path.startsWith("/v1/decisions?")) return [];
    return fixture.responseFor(path);
  }, { hash: "#lanes" });
  await browserTurn();
  const view = browser.element("view");
  const allLanes = browser.element("analytics-topbar-controls").querySelector(".fleet-filter")?.querySelectorAll("button").find(({ textContent }) => textContent === "All lanes");
  assert(allLanes);
  allLanes.events.get("click")?.();
  view.querySelectorAll("button").find((node) => node.getAttribute("aria-controls") === "lane-group-idle")?.events.get("click")?.();
  const labels = previewText(view);
  assert.match(labels, /Newest unfinished goal/);
  assert.match(labels, /Newer tie update/);
  assert.match(labels, /Newest completed fallback/);
  assert.doesNotMatch(labels, /Missing week unfinished goal|Null week unfinished goal|Invalid update unfinished goal|Missing update unfinished goal|Older completed goal|Older unfinished goal|Older tie update|Older completed fallback/);
});

test("Home links lane issues to Fleet, which keeps blockers, stale goals, and policy alerts", async () => {
  const fixture = operationsFixture();
  const now = "2026-12-03T09:00:00Z";
  const old = "2026-12-01T09:00:00Z";
  class FixtureDate extends Date {
    static override now() { return Date.parse(now); }
  }
  const lanes = [
    ["percent", "Percent lane", "active"], ["score", "Score lane", "active"],
    ["met", "Target met", "active"], ["review", "Review lane", "active"],
    ["quiet", "Quiet lane", "active"], ["paused", "Paused lane", "paused"],
    ["archived", "Archived lane", "archived"],
  ].map(([id, name, status]) => ({ id, slug: id, name, status, ownerAgentId: `manager-${id}` }));
  const goals = [
    { laneId: "percent", statement: "Verify the next measurable key result", metricUnit: "%", metricCurrent: 81, metricTarget: 100 },
    { laneId: "score", statement: "Weekly objective: Portfolio Dec: Collect the data", metricUnit: "score (0-1)", metricCurrent: 0.73, metricTarget: 0.7 },
    { laneId: "met", statement: "Weekly objective: Close the cases", metricUnit: "cases", metricCurrent: 30, metricTarget: 30 },
    { laneId: "review", statement: "Weekly objective: Land the change", metricUnit: "PRs", metricCurrent: 3, metricTarget: 3 },
  ].map((goal) => ({ ...fixture.goal, weekStart: "2026-11-30", metricName: "OKR score",
    updatedAt: goal.laneId === "score" ? old : now, weeklyPlan: { keyResults: [{ title: "data foundation", score: 0.8 }] }, ...goal }));
  const agents = [
    ...lanes.slice(0, 4).map((lane) => ({
      ...fixture.health.agents[0], id: lane.ownerAgentId, laneId: lane.id, label: `${lane.name} manager`,
      externalRef: `env/${lane.id}`, status: lane.id === "percent" ? "active" : "waiting",
    })),
    { ...fixture.health.agents[0], id: "solo", laneId: null, externalRef: "env/solo", label: "Independent session", status: "waiting" },
    { ...fixture.health.agents[0], id: "manager-paused", laneId: "paused", externalRef: "env/paused",
      label: "Sentinel PM (parked 2026-11-30)", status: "waiting" },
  ];
  const longQuestion = Array.from({ length: 10 }, (_, index) => `This is line ${index + 1} of a long pending question that needs a clear answer.`).join("\n");
  const waits = [
    { threadId: "review", kind: "user_input", questions: [{ question: "Which review should proceed?" }] },
    { threadId: "solo", kind: "approval", questions: [{ question: "Approve the replay?" }] },
    { threadId: "review", kind: "user_input", questions: [{ question: longQuestion }] },
    { threadId: "paused", kind: "user_input", questions: [{ question: "Parked thread needs no attention" }] },
  ].map((wait) => ({ ...wait, hostId: "east", occurredAt: old }));
  const alerts = [
    { laneId: "score", ruleCode: "budget_warning", summary: "Weekly spend reached the warning threshold", createdAt: old },
    { laneId: "score", ruleCode: "pr_green_ci", summary: "Score lane CI failed", detail: { repository: "org/score", number: 7, ownerPage: false }, createdAt: old },
    { laneId: "review", ruleCode: "pr_green_ci", summary: "Review lane CI failed", detail: { repository: "org/review", number: 8, ownerPage: false }, createdAt: old },
    { laneId: "paused", ruleCode: "two_failure_stop", summary: "Parked Sentinel failed twice", detail: { agentId: "manager-paused", ownerPage: false }, createdAt: old },
  ];
  const health = { ...fixture.health, agents, waits: [waits[1], { ...waits[0], occurredAt: now }], activeRuns: [], stalledRuns: [],
    policyAlerts: alerts, pendingOwnerDecisions: [] };
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/dashboard") return { ...health, generatedAt: now };
    if (path === "/v1/health/summary") return health;
    if (path === "/v1/lanes") return lanes;
    if (path === "/v1/goals") return goals;
    if (path.startsWith("/v1/digest?")) return { window: "13:00Z", markdown: "", sections: { lanes, policyAlerts: alerts } };
    if (path.startsWith("/v1/decisions?")) return [];
    if (path === "/v1/lanes/score/detail") return { lane: lanes[1], currentWeekGoal: goals[1], prs: [], decisions: [], timeline: [] };
    return fixture.responseFor(path);
  }, { hash: "#home", mobile: true, globals: { Date: FixtureDate } });
  await browserTurn();
  const view = browser.element("view");
  const problems = view.querySelectorAll(".pulse-row");
  const spend = problems.find((row) => row.querySelector("strong")?.textContent === "Spend near budget cap");
  assert(spend);
  assert.equal(previewText(spend), "Spend near budget cap Score lane ›");
  assert.equal(spend.dataset.severity, "Warning");
  assert.doesNotMatch(problems.map(previewText).join("\n"), /Waiting for input|Lane quiet|CI checks failing|Repeated failures/);
  assert.equal(view.querySelector(".pulse-decision-action"), undefined);
  assert.doesNotMatch(previewText(view), /Collect the data|Which review should proceed|Weekly spend reached|Parked thread/);

  const laneLink = view.querySelector(".pulse-lane-issues");
  assert(laneLink);
  assert.equal(view.querySelectorAll(".pulse-lane-issues").length, 1);
  assert.equal(laneLink.href, "#lanes?filter=attention");
  assert.match(laneLink.textContent ?? "", /^Lanes handling \d+ issues ›$/);
  browser.click(laneLink);
  await browserTurn();
  assert.match(previewText(view), /Needs attention \(\d\)/);
  const reviewCard = previewNodes(view).find((node) => node.className.includes("fleet-card") &&
    !node.className.includes("fleet-cards") && /Review lane/.test(previewText(node)));
  assert(reviewCard);
  assert(reviewCard.classList.contains("fleet-attention"));
  assert.doesNotMatch(previewText(view), /Paused lane|Archived lane/);
  controlTestButton(browser.element("analytics-topbar-controls").querySelector(".fleet-filter")!, "All lanes").events.get("click")?.();
  assert.match(previewText(view), /Paused and archived.*Paused lane.*Archived lane/);
  assert.match(previewText(view), /Needs attention \(\d\)/);
  view.querySelectorAll("button").find((node) => node.getAttribute("aria-controls") === "lane-group-idle")?.events.get("click")?.();
  const scoreCard = previewNodes(view).find((node) => node.className.includes("fleet-card") &&
    !node.className.includes("fleet-cards") && /Score lane/.test(previewText(node)));
  assert(scoreCard);
  assert.match(previewText(scoreCard), /Collect the data/);
  assert.doesNotMatch(previewText(scoreCard), /Updated|stale/i);

  browser.navigate("#lane/score");
  await browserTurn();
  assert.match(previewText(view), /Policy Alerts.*Weekly spend reached the warning threshold.*Score lane CI failed/);
  assert.match(previewText(view), /This week.*0 of 1 done.*Data foundation 80%/);
  assert.doesNotMatch(previewText(view), /0\.73\/0\.7|OKR score|Weekly objective|Portfolio|data foundation/);
});

test("Fleet keeps finished and stale sessions out of the overview and pages their lane history", async () => {
  const { responseFor, health, lane } = operationsFixture();
  const now = "2026-12-02T12:00:00.000Z";
  const today = "2026-12-02T10:00:00.000Z";
  const old = "2026-11-29T12:00:00.000Z";
  class FixtureDate extends Date {
    static override now() { return Date.parse(now); }
  }
  const worker = health.agents[0]!;
  const finished = Array.from({ length: 50 }, (_, index) => ({
    ...worker, id: `finished-${index}`, label: `Finished task ${index}`, externalRef: `fixture/finished-${index}`,
    status: "idle", lastSeenAt: index < 10 ? today : old,
  }));
  const stale = { ...worker, id: "stale", label: "Stale task", externalRef: "fixture/stale", status: "waiting", lastSeenAt: today };
  const quiet = { id: "quiet", slug: "quiet", name: "Quiet lane", status: "active" };
  const activeRun = { agentId: worker.id, status: "running", startedAt: today, model: "gpt-6.2-sol" };
  const respond = (path: string) => {
    if (path === "/v1/health/summary" || path === "/v1/dashboard") return { ...health, agents: [worker, stale, ...finished], activeRuns: [activeRun], stalledRuns: [],
      laneAgentCounts: [{ laneId: lane.id, finished: 402, stale: 1 }],
      latestRuns: [activeRun, ...finished.map(({ id, lastSeenAt }) => ({ agentId: id, status: "completed", completedAt: lastSeenAt }))],
      waits: [{ hostId: stale.hostId, threadId: "stale", kind: "approval", occurredAt: old }],
      mergedPrsToday: [{ repository: "org/platform", number: 7 }, { repository: "org/platform", number: 8 }],
    };
    if (path === "/v1/lanes") return [lane, quiet];
    if (path.startsWith("/v1/decisions?")) return [];
    if (path.startsWith("/v1/prs?openOrSince=")) {
      return [{ prHost: "github.com", repository: "org/platform", number: 7, state: "merged", mergedAt: today }];
    }
    return responseFor(path);
  };
  const browser = await previewFunctions(true, respond, { hash: "#lanes", globals: { Date: FixtureDate } });
  await browserTurn();
  const view = browser.element("view");
  const panel = browser.element("fleet-sheet-panel");
  const sheet = browser.element("fleet-lane-sheet");
  const find = (root: PreviewTestElement, label: string) => previewNodes(root).find(({ tag, textContent }) => tag === "button" && textContent === label);
  assert.match(previewText(view), /Running \(1\).*Platform Running Ship the platform 2 of 4.*Idle \(1\)/);
  assert.doesNotMatch(previewText(view), /Finished task|Stale task|Quiet lane/);
  assert.equal(previewNodes(view).some(({ tag }) => tag === "input" || tag === "form"), false);
  const idle = view.querySelectorAll("button").find((node) => node.getAttribute("aria-controls") === "lane-group-idle");
  assert(idle);
  idle.events.get("click")?.();
  assert.match(previewText(view), /Quiet lane/);
  idle.events.get("click")?.();
  assert.doesNotMatch(previewText(view), /Quiet lane/);

  browser.navigate("#lane/platform");
  await browserTurn();
  find(view, "Workers & Runs")?.events.get("click")?.();
  assert.match(previewText(view), /Live Workers.*A Worker Sol.*Session History/);
  find(view, "History (403)")?.events.get("click")?.();
  assert.equal(sheet.open, true);
  assert.equal(browser.focused, browser.element("fleet-sheet-heading"));
  const tabs = browser.element("fleet-sheet-tabs");
  const history = find(tabs, "History (403)");
  assert.equal(history?.attrs.get("aria-selected"), "true");
  assert.match(previewText(panel), /Includes worker sub-sessions Showing latest 51 of 403.*Finished task 0.*Finished task 5.*1–6 of 50/);
  assert.doesNotMatch(previewText(panel), /Finished task 6/);
  assert.equal(find(panel, "Prev")?.disabled, true);
  find(panel, "Next")?.events.get("click")?.();
  assert.match(previewText(panel), /Finished task 6.*7–12 of 50/);
  find(panel, "Stale (1)")?.events.get("click")?.();
  assert.match(previewText(panel), /Stale task Stale/);
  const staleRow = previewNodes(panel).find(({ className }) => className === "fleet-worker");
  assert(staleRow);
  staleRow.events.get("click")?.();
  assert.equal(browser.element("session-inspector").open, true);
  assert.equal(browser.element("inspector-back").hidden, true);
  assert.equal(browser.element("inspector-breadcrumbs").hidden, false);
  assert.match(previewText(browser.element("inspector-data")), /Status Stale .*Stale wait/);
  browser.element("inspector-lane-sessions").events.get("click")?.();
  assert.equal(browser.element("session-inspector").open, false);
  assert.equal(sheet.open, true);
  assert.match(previewText(panel), /Stale task Stale/);
  find(tabs, "Recent (10)")?.events.get("click")?.();
  assert.match(previewText(panel), /1–6 of 10/);
  const live = find(tabs, "Live (1)");
  assert(live);
  Reflect.apply(find(tabs, "Recent (10)")!.events.get("keydown")!, null, [{ key: "Home", preventDefault() {} }]);
  assert.equal(browser.focused, live);
  assert.match(previewText(panel), /A Worker Sol/);
  assert.doesNotMatch(previewText(panel), /Finished task|Stale task/);
  assert(history);
  history.focus();
  Reflect.apply(history.events.get("click")!, null, [{ detail: 1, pointerType: "touch" }]);
  assert.notEqual(browser.focused, history);
  assert.equal(history.attrs.get("aria-selected"), "true");

  const phone = await previewFunctions(true, respond, { hash: "#lane/platform/workers", mobile: true, globals: { Date: FixtureDate } });
  await browserTurn();
  phone.scrollTo(240);
  phone.documentElement.style.overflow = "auto";
  phone.body.style.position = "relative";
  controlTestButton(phone.element("view"), "History (403)").events.get("click")?.();
  assert.equal(phone.documentElement.style.overflow, "hidden");
  assert.equal(phone.documentElement.style.overscrollBehaviorY, "none");
  assert.equal(phone.body.style.position, "fixed");
  assert.equal(phone.body.style.top, "-240px");
  phone.scrollTo(0); // The fixed body keeps the content in place while the viewport scroll offset resets.
  const phonePicker = phone.element("fleet-sheet-picker");
  pickPhoneMenu(phonePicker, "Lane sessions", "Stale (1)");
  const phonePanel = phone.element("fleet-sheet-panel");
  assert.match(previewText(phonePanel), /Stale task Stale/);
  phonePanel.querySelector(".fleet-worker")?.events.get("click")?.();
  assert.equal(phone.element("session-inspector").open, true);
  assert.equal(phone.body.style.top, "-240px");
  assert.equal(phone.element("inspector-back").hidden, false);
  assert.equal(phone.element("inspector-breadcrumbs").hidden, true);
  phone.element("inspector-back").events.get("click")?.();
  assert.equal(phone.element("session-inspector").open, false);
  assert.equal(phone.element("fleet-lane-sheet").open, true);
  assert.equal(phone.body.style.position, "fixed");
  assert.equal(phone.scrollY, 0);
  pickPhoneMenu(phonePicker, "Lane sessions", "Recent (10)");
  assert.match(previewText(phonePanel), /1–6 of 10/);
  phone.element("fleet-sheet-close").events.get("click")?.();
  assert.equal(phone.documentElement.style.overflow, "auto");
  assert.equal(phone.documentElement.style.overscrollBehaviorY, "");
  assert.equal(phone.body.style.position, "relative");
  assert.equal(phone.body.style.top, "");
  assert.equal(phone.scrollY, 240);
});

test("Fleet Topology keeps unmatched sessions flat and only shows recorded cross-lane links", async () => {
  const { responseFor, health, lane, occurredAt } = operationsFixture();
  const release = { id: "release-id", slug: "release", name: "Release", status: "active", ownerAgentId: "release-manager" };
  const agents = health.agents.map((agent) => ({ ...agent, connectorKind: "t3" }));
  const manager = { ...agents[1]!, delegation: { parentRef: null, awaitedThreadIds: ["remote-thread"] } };
  const child = { ...agents[0]!, id: "child", label: "child-thread", externalRef: "env/child-thread", laneId: null,
    delegation: { parentRef: manager.externalRef, awaitedThreadIds: [] } };
  const remote = { ...child, id: "release-manager", label: "Release review", role: "manager", externalRef: "other/remote-thread",
    hostId: "west", laneId: release.id };
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/health/summary") return { ...health, agents: [agents[0], manager, child, remote],
      latestRuns: [{ agentId: child.id, status: "completed", completedAt: occurredAt }], laneDecisionRefs: [
        { laneId: release.id, requestedBy: child.externalRef, category: "release", createdAt: occurredAt },
        { laneId: lane.id, requestedBy: "Another lane", createdAt: occurredAt },
      ] };
    if (path === "/v1/lanes") return [lane, release];
    return responseFor(path);
  }, { hash: "#lanes/topology/platform" });
  await browserTurn();
  const topology = previewNodes(browser.element("view")).find(({ className }) => className === "fleet fleet-topology");
  assert(topology);
  const tree = previewNodes(topology).find(({ className }) => className === "fleet-tree");
  assert(tree);
  assert.equal(tree.children.length, 2);
  assert.match(previewText(tree.children[0]!), /Z Manager .*Untitled session/);
  assert.match(previewText(tree.children[1]!), /^A Worker/);
  assert.match(previewText(topology), /Z Manager is waiting for Release review Release/);
  assert.match(previewText(topology), /Untitled session requested a decision release · 2026-11-20 09:00 UTC Release/);
  assert.doesNotMatch(previewText(topology), /child-thread|Another lane/);
  const worker = previewNodes(tree).find(({ attrs }) => attrs.get("aria-label")?.startsWith("Untitled session"));
  assert(worker);
  worker.events.get("click")?.();
  assert.match(previewText(browser.element("inspector-data")), /Last result completed · 2026-11-20 09:00 UTC/);
  assert.equal(browser.element("inspector-topology").href, "#lanes/topology/platform");
  browser.element("inspector-close").events.get("click")?.();
  assert.equal(previewText(browser.element("inspector-data")), "");
  const picker = topology.querySelector("select");
  assert(picker);
  picker.value = "release";
  picker.events.get("change")?.();
  assert.match(previewText(topology), /Release review .*No delegation links recorded/);
  assert.match(previewText(topology), /Z Manager is waiting for Release review Platform/);
});

test("Lanes shows lane cards and the standalone Orchestration view filters tracked T3 sessions", async () => {
  const { health, responseFor } = operationsFixture();
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/m4/hosts") return { hosts: [] };
    if (path === "/v1/reminders") return [];
    if (path === "/v1/health/summary") return { ...health, agents: health.agents.map((agent) => ({
      ...agent, connectorKind: "t3", label: agent.id === "worker" ? "Review cutover on East" : agent.label,
    })) };
    return responseFor(path);
  }, { hash: "#lanes" });
  const view = browser.element("view");
  await browserTurn();
  assert.equal(view.querySelector(".subtabs"), undefined);
  assert.equal(view.querySelector('a[href="#orchestration"]'), undefined);
  assert.match(previewText(browser.element("analytics-topbar-controls").querySelector(".fleet-filter")!), /Active All lanes/);
  assert.equal(view.querySelector(".pulse-hero"), undefined);
  const rail = browser.element("rail-secondary").children.find(({ href }) => href === "#orchestration")!;
  const more = browser.element("mobile-nav").children[3]!;
  const menuItem = browser.element("more-popover").children.find(({ href }) => href === "#orchestration")!;
  assert.equal(rail.href, "#orchestration");
  assert.equal(previewText(rail), "Orchestration");
  assert.equal(menuItem.href, "#orchestration");
  assert.equal(menuItem.getAttribute("role"), "menuitem");
  assert(browser.functions.pageCommands.some(({ label, href }: { label: string; href: string }) =>
    label === "Orchestration" && href === "#orchestration"));
  browser.click(rail, 1);
  await browserTurn();
  assert.equal(browser.hash, "#orchestration");
  assert.notEqual(browser.focused, rail);
  assert.equal(rail.getAttribute("aria-current"), "page");
  assert.equal(menuItem.getAttribute("aria-current"), "page");
  assert.equal(more.getAttribute("aria-current"), "page");
  assert.equal(view.dataset.viewReady, "orchestration");
  assert.equal(browser.element("page-title").textContent, "Orchestration");
  assert.equal(browser.element("back-btn").hidden, true);
  assert.match(previewText(view), /1\/2 reporting telemetry 0 confirmed paired · 0 pending · 0 writable and ready for remote control 3 sessions tracked/);
  assert.match(previewText(view), /Orca Not connected Desktop runtime .*Paseo Not connected Agent daemon/);
  assert.match(previewText(view), /Observe available .*Observe planned Control requires approval/);
  assert.match(previewText(view), /Review cutover on Host 1/);
  assert.doesNotMatch(previewText(view), /\bEast\b|worker-thread/);
  const buttonNamed = (label: string) => previewNodes(view).find((node) => node.tag === "button" && node.textContent === label);
  for (const label of ["Orca", "Paseo"]) {
    buttonNamed(label)?.events.get("click")?.();
    assert.match(previewText(view), new RegExp(`No ${label} sessions connected`));
    assert.doesNotMatch(previewText(view), /Review cutover/);
  }
  buttonNamed("T3 Code")?.events.get("click")?.();
  const search = view.querySelector("input");
  assert(search);
  search.value = "platform";
  search.events.get("input")?.();
  assert.match(previewText(view), /2 sessions.*Review cutover/);
  assert.doesNotMatch(previewText(view), /Release thread/);
  const session = previewNodes(view).find((node) => node.className === "orchestration-session");
  session?.events.get("click")?.();
  const controls = browser.element("inspector-controls");
  assert.match(previewText(controls), /Pair a T3 Code host in Control to send messages or stop sessions/);
  browser.element("inspector-close").events.get("click")?.();
  buttonNamed("+ Start work")?.events.get("click")?.();
  assert.equal(controls.querySelector("a")?.href, "#control");
  assert.match(previewText(controls), /Pair a T3 Code host in Control to start work/);
  assert.equal(browser.calls.filter(({ options }) => options.method === "POST").length, 0);

  for (const [hash, expected] of [
    ["#control", /Threads Machine Pairing Audit Trail/],
    ["#settings", /Appearance Availability & Version/],
    ["#decisions", /Approve cutover/],
    ["#overview", /1 thing needs you.*Approve cutover.*Goals done/],
    ["#lanes/topology/platform", /Lane topology/],
    ["#lane/platform", /PRs & Merges.*Workers & Runs/],
  ] as const) {
    browser.navigate(hash);
    await browserTurn();
    assert.match(previewText(view), expected, hash);
  }
  assert.equal(browser.element("back-btn").attrs.get("aria-label"), "Back to Lanes");
});

test("Orchestration sends Start, Steer and Stop through the existing M4 confirmations and session routes", async () => {
  const { health, responseFor } = operationsFixture();
  const host = { id: "paired-fixture", hostLabel: "Private fixture machine", connectorKind: "t3", status: "reachable",
    transport: "outbound_connector", connectorConnected: true, accessCeiling: "approval-required", capabilities: ["start", "send", "stop"] };
  const session = { sessionId: "worker-thread", hostId: host.id, title: "Private fixture machine",
    driver: "codex", runtimeCeiling: "approval-required", capabilities: ["send", "steer", "stop"] };
  const hostPath = "/v1/m4/hosts/" + host.id;
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/m4/hosts") return { hosts: [host] };
    if (path === hostPath + "/sessions") return { sessions: [session] };
    if (path === hostPath + "/projects") return { projects: [{ id: "project", title: "Sample project" }] };
    if (path === hostPath + "/models") return { providers: [{ driverKind: "codex", providerInstanceId: "provider", models: [{ id: "model" }] }] };
    if (path === "/v1/m4/confirmations") return { confirmationToken: "fixture-confirmation" };
    if (path.startsWith("/v1/m4/sessions/")) return { session };
    if (path === "/v1/health/summary") return { ...health, agents: health.agents.map((agent) => ({ ...agent, connectorKind: "t3" })) };
    return responseFor(path);
  }, { hash: "#lanes/orchestration" });
  await browserTurn();
  const view = browser.element("view");
  assert.equal(browser.hash, "#orchestration");
  assert.equal(view.dataset.viewReady, "orchestration");
  assert.equal(browser.element("page-title").textContent, "Orchestration");
  assert.equal(browser.element("mobile-nav").children[3]?.getAttribute("aria-current"), "page");
  const inspector = browser.element("inspector-controls");
  const click = (root: PreviewTestElement, label: string) => {
    const confirmation = previewNodes(root).find((node) => node.className.includes("control-confirm"));
    const node = previewNodes(confirmation ?? root).find((node) => node.tag === "button" && node.textContent === label);
    assert(node && !node.disabled, label);
    node.events.get("click")?.();
  };
  assert.match(previewText(view), /1 confirmed paired · 0 pending · 1 writable and ready for remote control/);
  click(view, "+ Start work");
  await browserTurn();
  const project = inspector.querySelector("select");
  assert(project);
  project.value = "project";
  click(inspector, "Start thread");
  await browserTurn();
  click(inspector, "Start thread");
  await browserTurn();

  const row = previewNodes(view).find((node) => node.className === "orchestration-session" && previewText(node).startsWith("A Worker"));
  assert(row);
  row.events.get("click")?.();
  await browserTurn();
  assert.doesNotMatch(previewText(inspector), /Private fixture machine|worker-thread|Interrupt|Archive/);
  const message = inspector.querySelector("textarea");
  const delivery = inspector.querySelector("select");
  assert(message && delivery);
  message.value = "Continue the review";
  delivery.value = "steer";
  click(inspector, "Send message");
  await browserTurn();
  click(inspector, "Send message");
  await browserTurn();
  click(inspector, "Stop");
  const reason = inspector.querySelector("input");
  assert(reason);
  reason.value = "Review is complete";
  click(inspector, "Stop");
  await browserTurn();
  const writes = browser.calls.filter(({ options }) => options.method === "POST")
    .map(({ path, options }) => [path, JSON.parse(String(options.body))]);
  assert.deepEqual(writes, [
    ["/v1/m4/confirmations", { action: "start", hostId: host.id }],
    ["/v1/m4/sessions/start", { hostId: host.id, projectId: "project", driver: "codex", providerInstanceId: "provider",
      model: "model", confirmationToken: "fixture-confirmation" }],
    ["/v1/m4/confirmations", { action: "send", hostId: host.id, sessionId: session.sessionId }],
    ["/v1/m4/sessions/send", { hostId: host.id, sessionId: session.sessionId, message: "Continue the review",
      mode: "steer", confirmationToken: "fixture-confirmation" }],
    ["/v1/m4/confirmations", { action: "stop", hostId: host.id, sessionId: session.sessionId, secondStep: true }],
    ["/v1/m4/sessions/stop", { hostId: host.id, sessionId: session.sessionId, reason: "Review is complete", confirmationToken: "fixture-confirmation" }],
  ]);
  const unmatched = previewNodes(view).find((node) => node.className === "orchestration-session" && previewText(node).startsWith("Z Manager"));
  assert(unmatched);
  unmatched.events.get("click")?.();
  await browserTurn();
  assert.match(previewText(inspector), /This session is unavailable in Control/);
  assert.equal(browser.calls.filter(({ options }) => options.method === "POST").length, 6);
});

test("Fleet shows lanes without sessions under All lanes", async () => {
  const { responseFor, health } = operationsFixture();
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/health/summary") return { ...health, agents: [], activeRuns: [], stalledRuns: [], waits: [] };
    if (path.startsWith("/v1/decisions?")) return [];
    return responseFor(path);
  }, { hash: "#lanes" });
  await browserTurn();
  const view = browser.element("view");
  assert.match(previewText(view), /Running \(0\).*No lanes running.*Idle \(1\)/);
  assert.doesNotMatch(previewText(view), /Platform/);
  controlTestButton(browser.element("analytics-topbar-controls").querySelector(".fleet-filter")!, "All lanes").events.get("click")?.();
  view.querySelectorAll("button").find((node) => node.getAttribute("aria-controls") === "lane-group-idle")?.events.get("click")?.();
  assert.match(previewText(view), /Platform Idle Ship the platform 2 of 4/);
});

test("refresh backs off through 2, 5, 10 and 30 seconds, keeps stale data, and resets on recovery", async () => {
  const fixture = operationsFixture();
  let healthResponse: () => unknown = () => fixture.responseFor("/v1/health/summary");
  const browser = await previewFunctions(true, (path) => path === "/v1/health/summary" ? healthResponse() : fixture.responseFor(path),
    { hash: "#system" });
  await browserTurn();
  const tick = (delay: number) => {
    const timer = browser.timers.get(delay);
    assert(timer, `expected a ${delay}ms refresh timer`);
    timer();
  };
  const view = browser.element("view");
  const before = previewText(view);
  const banner = browser.element("snapshot-banner");
  healthResponse = () => { throw new Error("Host disconnected"); };
  for (const [current, next] of [[30, 2], [2, 5], [5, 10], [10, 30], [30, 30]] as const) {
    tick(current * 1000);
    await browserTurn();
    assert.equal(previewText(view).replaceAll("Stale · live refresh failed ", ""), before);
    assert.equal(banner.hidden, false);
    assert.equal(banner.textContent, `Some panels are unavailable · retrying in ${next}s.`);
  }

  const older = Promise.withResolvers<unknown>();
  healthResponse = () => older.promise;
  tick(30_000);
  const health = fixture.responseFor("/v1/health/summary") as { hosts: object[] };
  healthResponse = () => ({ ...health, hosts: [{ hostId: "new", label: "New fleet", connectionState: "connected" }] });
  const callStart = browser.calls.length;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert(browser.calls.slice(callStart).some(({ path }) => path === "/v1/hosts"));
  assert(browser.calls.slice(callStart).some(({ path }) => path === "/v1/decisions?status=pending&authority=owner"));
  assert.equal(banner.hidden, true);
  assert.match(previewText(view), /New fleet/);
  older.resolve(health);
  await browserTurn();
  assert.match(previewText(view), /New fleet/);
  healthResponse = () => { throw new Error("Host disconnected again"); };
  tick(30_000);
  await browserTurn();
  assert.match(banner.textContent, /retrying in 2s/);
  assert(browser.timers.has(2000));

  const unavailable = await previewFunctions(true, () => { throw new Error("Offline"); }, { hash: "#system" });
  await browserTurn();
  assert.match(unavailable.element("snapshot-banner").textContent, /^Dashboard unavailable/);
  assert.equal(unavailable.element("host-count").textContent, "Connecting…");
});

async function shellUpdateBrowser(hash: string, responseFor: Parameters<typeof previewFunctions>[1], {
  controlled = true, alreadyWaiting = false, globals, ...options
}: { controlled?: boolean; alreadyWaiting?: boolean }
  & Pick<NonNullable<Parameters<typeof previewFunctions>[2]>, "globals" | "respond"> = {}) {
  const listeners = new Map<string, (event?: object) => void>();
  const registrationListeners = new Map<string, () => void>();
  const stateListeners = new Set<(event: { target: { state: string } }) => void>();
  const messages: unknown[] = [];
  const installing = {
    state: "installing",
    addEventListener(name: string, handler: (event: { target: { state: string } }) => void) {
      assert.equal(name, "statechange");
      stateListeners.add(handler);
    },
    postMessage(message: unknown) { messages.push(structuredClone(message)); },
  };
  let updates = 0;
  const registration = {
    waiting: alreadyWaiting ? Object.assign(installing, { state: "installed" }) : null,
    installing: null as typeof installing | null,
    addEventListener(name: string, handler: () => void) { registrationListeners.set(name, handler); },
    async update() { updates++; },
  };
  const worker = {
    controller: controlled ? {} : null,
    addEventListener(name: string, handler: (event?: object) => void) { listeners.set(name, handler); },
    async register() { return registration; },
  };
  const browser = await previewFunctions(true, responseFor, {
    hash, trackConnections: true, ...options, globals: { ...globals, navigator: { platform: "", serviceWorker: worker } },
  });
  await browserTurn();
  return {
    browser, registration, messages, view: browser.element("view"), reload: browser.element("shell-reload"),
    get updates() { return updates; },
    finishInstalling() {
      registration.installing = installing;
      registrationListeners.get("updatefound")?.();
      assert(stateListeners.size > 0);
      installing.state = "installed";
      registration.waiting = installing;
      for (const listener of stateListeners) listener({ target: installing });
      registration.installing = null;
    },
    makeWaitingRedundant() {
      assert(registration.waiting);
      registration.waiting = null;
      installing.state = "redundant";
      for (const listener of stateListeners) listener({ target: installing });
    },
    deferActivation(manual: boolean, source = installing) {
      listeners.get("message")?.({ source, data: { type: "SKIP_WAITING_DEFERRED", manual } });
    },
    announce() { listeners.get("message")?.({ data: { type: "ostrom-shell-updated" } }); },
    notifyController() { listeners.get("controllerchange")?.(); },
    changeController(next: object | null = registration.waiting ?? {}) {
      worker.controller = next;
      listeners.get("controllerchange")?.();
    },
    foreground() { browser.setVisibility("hidden"); browser.setVisibility("visible"); },
  };
}

function editField(field: PreviewTestElement, value: string) {
  field.value = value;
  field.events.get("input")?.();
}

test("only controlled tabs prompt for an installed waiting worker", async () => {
  const responseFor = operationsFixture().responseFor;
  for (const controlled of [false, true]) {
    const waiting = await shellUpdateBrowser("#home", responseFor, { controlled, alreadyWaiting: true });
    assert.equal(waiting.reload.hidden, !controlled);
    const installing = await shellUpdateBrowser("#home", responseFor, { controlled });
    assert.equal(installing.reload.hidden, true);
    installing.finishInstalling();
    assert.equal(installing.reload.hidden, !controlled);
  }
});

test("a clean foreground requests activation and reloads only once after controller change", async () => {
  const setup = await shellUpdateBrowser("#home", operationsFixture().responseFor, { alreadyWaiting: true });
  const { browser, reload, messages, announce, changeController, foreground, registration } = setup;
  foreground();
  assert.deepEqual(messages, [{ type: "SKIP_WAITING", manual: false }]);
  assert.equal(browser.reloads, 0);
  assert.equal(registration.waiting?.state, "installed");
  assert.equal(setup.updates, 0);
  browser.fireWindow("pageshow", { persisted: true });
  assert.equal(setup.updates, 0);
  reload.hidden = true;
  announce();
  assert.equal(reload.hidden, true, "the activation announcement is ignored while waiting for the controller");
  changeController();
  announce();
  changeController();
  assert.equal(browser.reloads, 1);
});

test("a pending update only reloads when the requested worker takes control", async () => {
  for (const manual of [false, true]) {
    const setup = await shellUpdateBrowser("#home", operationsFixture().responseFor, { alreadyWaiting: true });
    const { registration, browser, foreground, reload, changeController, deferActivation, messages } = setup;
    const waiting = registration.waiting!;
    if (manual) reload.events.get("click")?.();
    else foreground();
    setup.notifyController(); // Delayed notification for the original controller.
    changeController({}); // An unrelated replacement cannot satisfy this request.
    changeController(null);
    deferActivation(true, { ...waiting });
    registration.waiting = null; // Activation started, but controllerchange has not arrived.
    foreground();
    assert.equal(messages.length, 1);
    assert.equal(browser.reloads, 0);
    changeController(waiting);
    assert.equal(browser.reloads, 1);
  }
});

test("another open tab defers activation, with a reload only for a manual request", async () => {
  for (const manual of [false, true]) {
    const setup = await shellUpdateBrowser("#home", operationsFixture().responseFor, { alreadyWaiting: true });
    const { browser, reload, messages, deferActivation, foreground } = setup;
    if (manual) reload.events.get("click")?.();
    else foreground();
    assert.deepEqual(messages, [{ type: "SKIP_WAITING", manual }]);
    assert.equal(browser.reloads, 0);
    deferActivation(manual);
    assert.equal(browser.reloads, manual ? 1 : 0);
    assert.equal(reload.hidden, manual);
    assert.equal(messages.length, 1, "the deferred reply starts no new activation request");
    if (!manual) {
      browser.fireWindow("pageshow", { persisted: true });
      assert.equal(setup.updates, 1, "the deferred reply allows further update checks");
      foreground();
      assert.deepEqual(messages, [{ type: "SKIP_WAITING", manual: false }, { type: "SKIP_WAITING", manual: false }]);
    }
  }
});

test("a redundant waiting worker releases the update check", async () => {
  const setup = await shellUpdateBrowser("#home", operationsFixture().responseFor, { alreadyWaiting: true });
  const { browser, foreground, makeWaitingRedundant, changeController } = setup;
  foreground();
  assert.equal(setup.updates, 0);
  makeWaitingRedundant();
  browser.fireWindow("pageshow", { persisted: true });
  assert.equal(setup.updates, 1);
  changeController();
  assert.equal(browser.reloads, 0);
});

test("a shell update can be reloaded by tapping or on visibility after open confirmations close", async () => {
  const fixture = operationsFixture();
  const responseFor = (path: string) => path === "/v1/m4/confirmations" ? { confirmationToken: "fixture" } : fixture.responseFor(path);
  const hash = "#decisions/decision/decision";
  const first = await shellUpdateBrowser(hash, responseFor, { controlled: false });
  first.browser.fireWindow("pageshow", { persisted: false });
  assert.equal(first.updates, 0);
  first.browser.fireWindow("pageshow", { persisted: true });
  assert.equal(first.updates, 1);
  first.changeController();
  first.announce();
  assert.equal(first.reload.hidden, true, "the initial claim does not prompt a reload");
  first.changeController();
  assert.equal(first.reload.hidden, false, "a replacement controller prompts a reload");
  first.reload.events.get("click")?.();
  assert.equal(first.browser.reloads, 1);

  const { browser, reload, announce, changeController } = await shellUpdateBrowser(hash, responseFor);
  const clickDecision = async (label: string) => {
    const button = previewNodes(browser.element("view")).find(({ tag, textContent }) => tag === "button" && textContent === label);
    assert(button);
    await button.events.get("click")?.();
  };
  await clickDecision("Reply…");
  const reply = browser.element("view").querySelector("textarea")!;
  assert.equal(reply.value, "");
  changeController();
  assert.equal(browser.reloads, 0, "activation requested from another tab only prompts");
  assert.equal(reload.hidden, false);
  browser.setVisibility("hidden");
  browser.setVisibility("visible");
  assert.equal(browser.reloads, 0, "an open decision reply protects the tab");
  assert.equal(reply.value, "");
  await clickDecision("Cancel");
  await clickDecision("Approve");
  browser.setVisibility("hidden");
  browser.setVisibility("visible");
  assert.equal(browser.reloads, 0, "an open decision confirmation protects the tab");
  await clickDecision("Cancel");
  const modal = browser.element("palette");
  await browser.element("cmd-open").events.get("click")?.();
  assert.equal(modal.open, true);
  browser.setVisibility("hidden");
  browser.setVisibility("visible");
  assert.equal(browser.reloads, 0, "an open dialog protects the tab");
  modal.close();
  browser.setVisibility("hidden");
  assert.equal(browser.reloads, 0);
  browser.setVisibility("visible");
  assert.equal(browser.reloads, 1);
  announce();
  browser.setVisibility("hidden");
  browser.setVisibility("visible");
  assert.equal(browser.reloads, 1, "duplicate update events do not reload the tab again");
});

test("clean foreground reload accepts both default and previously applied custom dates", async (t) => {
  const { responseFor, globals } = analyticsFixture(t);
  for (const range of ["custom", "custom&from=2026-11-20&to=2026-11-28"]) {
    const setup = await shellUpdateBrowser(`#analytics?range=${range}`, responseFor, { globals });
    const { browser, view, reload, announce, foreground } = setup;
    const form = view.querySelector(".custom-bar")!;
    assert.equal(form.hidden, false);
    for (const field of form.querySelectorAll("input")) {
      assert.match(String(field.value), /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(field.value, field.defaultValue);
    }
    foreground();
    assert.equal(browser.reloads, 0);
    assert.equal(setup.updates, 1);
    announce();
    foreground();
    assert.equal(browser.reloads, 1);
    assert.equal(reload.hidden, true);
    assert.equal(setup.updates, 1, "foregrounding starts no update request while reloading");
  }
});

test("unapplied custom dates defer foreground reload until applied, reverted, or hidden under a preset", async (t) => {
  const { responseFor, globals } = analyticsFixture(t);
  for (const action of ["apply", "revert", "preset"]) {
    const { browser, view, reload, announce, foreground } = await shellUpdateBrowser("#analytics?range=custom", responseFor, { globals });
    const form = view.querySelector(".custom-bar")!;
    const start = form.querySelector("input")!;
    editField(start, "2026-11-20");
    announce();
    foreground();
    assert.equal(browser.reloads, 0, action);
    assert.equal(reload.hidden, false);
    assert.equal(start.value, "2026-11-20");
    if (action === "apply") {
      Reflect.apply(form.events.get("submit")!, null, [{ preventDefault() {} }]);
      assert.match(browser.hash, /from=2026-11-20/);
      assert.equal(start.defaultValue, start.value);
    } else if (action === "revert") editField(start, String(start.defaultValue));
    else {
      controlTestButton(view.querySelector(".analytics-range")!, "7d").events.get("click")?.();
      assert.equal(form.hidden, true);
    }
    assert.equal(browser.reloads, 0, "editing and applying do not immediately reload the page");
    foreground();
    assert.equal(browser.reloads, 1, action);
  }
});

test("Machine Pairing protects edits until cleared or submitted and keeps the manual reload available", async () => {
  const pairingFixture = navigationFixture();
  const responseFor = (path: string, options: RequestInit) => {
    if (path === "/v1/m4/settings") return connectorSettingsFixture;
    if (path === "/v1/m4/confirmations") return { confirmationToken: "fixture" };
    if (path === "/v1/m4/hosts/pair/start") {
      const { method } = JSON.parse(String(options.body));
      return { host: { id: "fixture", hostLabel: "QA draft only", endpointUrl: "https://fixture.example.test" },
        challenge: { id: "test", method, instructions: "Approve the pairing",
          approvalUrl: "https://fixture.example.test/oauth/mcp/authorize?state=fixture&redirect_uri=https://dashboard.example.test/" } };
    }
    if (path === "/v1/m4/hosts/fixture/pair/complete") return { host: { id: "fixture" } };
    return pairingFixture(path);
  };
  for (const action of ["clear", "cancel", "browser-cancel", "complete", "navigate", "manual"]) {
    const { browser, view, reload, messages, changeController, foreground } =
      await shellUpdateBrowser("#control/pairing", responseFor, { alreadyWaiting: true });
    const field = (text: string) => view.querySelectorAll("label").find(({ children }) => children[0]?.textContent === text)?.querySelector("input");
    const label = field("Label");
    const endpoint = field("HTTPS endpoint URL");
    const days = field("Credential expiry cap (days)");
    assert(label && endpoint);
    assert.equal(days?.defaultValue, "30", "the loaded expiry cap starts clean");
    editField(label, "QA draft only");
    foreground();
    assert.equal(browser.reloads, 0);
    assert.equal(label.value, "QA draft only");
    assert.equal(reload.hidden, false);
    if (action === "manual") reload.events.get("click")?.();
    else {
      if (action === "clear") editField(label, "");
      else {
        editField(endpoint, "https://fixture.example.test");
        const method = view.querySelectorAll("label").find(({ children }) => children[0]?.textContent === "Pairing method")!.querySelector("select")!;
        editField(method, action === "browser-cancel" ? "oauth" : "code");
        for (const input of [label, endpoint]) Object.assign(input, { reportValidity: () => true });
        controlTestButton(view, "Pair machine").events.get("click")?.();
        await browserTurn();
        foreground();
        assert.deepEqual(messages, []);
        const confirmation = view.querySelector(".control-confirm")!;
        await controlTestButton(confirmation, "Start pairing").events.get("click")?.();
        assert.equal(label.value, "QA draft only");
        foreground();
        assert.deepEqual(messages, [], "an open pairing challenge defers activation");
        const code = field("Host code");
        if (action === "browser-cancel") {
          assert(controlTestButton(view, "Open browser approval"));
          await controlTestButton(view, "Cancel").events.get("click")?.();
          assert.doesNotMatch(previewText(view), /Open browser approval/);
        } else if (action === "cancel") {
          assert.equal(code?.value, "");
          await controlTestButton(view, "Cancel").events.get("click")?.();
        } else if (action === "navigate") {
          assert.equal(code?.value, "");
          browser.navigate("#home");
          await browserTurn();
          assert.equal(code?.isConnected, false);
          assert.equal(browser.functions.isUpdateBusy(), false);
          assert.equal(browser.functions.busyFlows.size, 0);
        } else {
          assert(code);
          assert.equal(code.value, "");
          Object.assign(code, { reportValidity: () => true });
          editField(code, "ABCD2345EFGH");
          controlTestButton(view, "Review approval").events.get("click")?.();
          await browserTurn();
          foreground();
          assert.deepEqual(messages, [], "the pairing completion confirmation also defers activation");
          await controlTestButton(view.querySelector(".control-confirm")!, "Complete pairing").events.get("click")?.();
        }
        assert.equal(field("Host code"), undefined);
      }
      assert.equal(browser.reloads, 0);
      foreground();
    }
    assert.deepEqual(messages, [{ type: "SKIP_WAITING", manual: action === "manual" }], action);
    assert.equal(browser.reloads, 0);
    changeController();
    assert.equal(browser.reloads, 1, action);
  }
});

test("Control host changes stay clean and a thread message defers updates until cleared", async () => {
  const host = { id: "fixture-host", hostLabel: "Fixture machine", connectorKind: "t3", status: "reachable",
    transport: "outbound_connector", connectorConnected: true, accessCeiling: "approval-required", capabilities: ["send"] };
  const session = { sessionId: "fixture-session", hostId: host.id, title: "Fixture thread",
    driver: "codex", runtimeCeiling: "approval-required", capabilities: ["send"] };
  const fixture = navigationFixture();
  const { browser, view, messages, foreground } = await shellUpdateBrowser("#control", (path) => {
    if (path === "/v1/m4/hosts") return { hosts: [host] };
    if (path === "/v1/m4/hosts/fixture-host/sessions") return { sessions: [session] };
    return fixture(path);
  }, { alreadyWaiting: true });
  const hostPicker = view.querySelector("select")!;
  hostPicker.value = host.id;
  hostPicker.events.get("change")?.();
  await browserTurn();
  assert.equal(browser.functions.isUpdateBusy(), false);
  controlTestButton(view, session.title).events.get("click")?.();
  const message = view.querySelector("textarea")!;
  assert(message);
  editField(message, "Keep the thread draft");
  foreground();
  assert.deepEqual(messages, []);
  editField(message, "");
  foreground();
  assert.deepEqual(messages, [{ type: "SKIP_WAITING", manual: false }]);
});

test("Factory custom dates start clean and protect an unapplied date edit", async (t) => {
  const { responseFor, globals } = analyticsFixture(t);
  const { browser, view } = await shellUpdateBrowser("#factory?range=custom", responseFor, { globals });
  const field = view.querySelector(".custom-bar")!.querySelector("input")!;
  assert.equal(browser.functions.isUpdateBusy(), false);
  editField(field, "2026-11-20");
  assert.equal(browser.functions.isUpdateBusy(), true);
  editField(field, String(field.defaultValue));
  assert.equal(browser.functions.isUpdateBusy(), false);
});

test("clearing and reopening a custom range leaves Analytics and Factory ready for updates", async (t) => {
  const { responseFor, globals } = analyticsFixture(t);
  for (const [surface, menuId] of [["analytics", "analytics-mobile-ranges"], ["factory", "factory-range-menu"]] as const) {
    const { browser, view, messages, changeController, foreground } =
      await shellUpdateBrowser(`#${surface}?range=custom`, responseFor, { alreadyWaiting: true, globals });
    const form = view.querySelector(".custom-bar")!;
    const from = form.querySelector("input")!;
    editField(from, "2026-11-20");
    Reflect.apply(form.events.get("submit")!, null, [{ preventDefault() {} }]);
    assert.match(browser.hash, /from=2026-11-20/);
    editField(from, "2026-11-21");
    assert.equal(browser.functions.isUpdateBusy(), true);
    foreground();
    assert.deepEqual(messages, []);
    const controls = previewNodes(browser.element("analytics-topbar-controls"));
    const menu = controls.find(({ id }) => id === menuId);
    const trigger = controls.find(({ attrs }) => attrs.get("aria-controls") === menuId);
    assert(menu && trigger);
    trigger.events.get("click")?.();
    const clear = controlTestButton(menu, surface === "analytics" ? "Clear range" : "Clear");
    assert.equal(clear.hidden, false);
    clear.events.get("click")?.();
    assert.equal(form.hidden, true);
    trigger.events.get("click")?.();
    controlTestButton(menu, "Custom").events.get("click")?.();
    assert.equal(form.hidden, false);
    assert.equal(from.value, from.defaultValue);
    assert.equal(browser.functions.isUpdateBusy(), false);
    foreground();
    assert.deepEqual(messages, [{ type: "SKIP_WAITING", manual: false }]);
    changeController();
    assert.equal(browser.reloads, 1);
  }
});

test("changing the expiry cap defers the update until the new value is saved", async () => {
  const fixture = navigationFixture();
  const { browser, view, foreground } = await shellUpdateBrowser("#control/pairing", (path, options) => {
    if (path === "/v1/m4/settings") return { ...connectorSettingsFixture, ...(options.method === "POST" ? { credentialTtlDays: 7 } : {}) };
    if (path === "/v1/m4/confirmations") return { confirmationToken: "fixture" };
    return fixture(path);
  });
  assert.equal(browser.functions.isUpdateBusy(), false);
  controlTestButton(view, "7d").events.get("click")?.();
  assert.equal(browser.functions.isUpdateBusy(), true);
  controlTestButton(view, "Save expiry cap").events.get("click")?.();
  await browserTurn();
  await controlTestButton(view.querySelector(".control-confirm")!, "Cancel").events.get("click")?.();
  assert.equal(browser.functions.isUpdateBusy(), true, "cancelling confirmation leaves the edited value");
  controlTestButton(view, "Save expiry cap").events.get("click")?.();
  await browserTurn();
  await controlTestButton(view.querySelector(".control-confirm")!, "Save expiry cap").events.get("click")?.();
  assert.equal(browser.functions.isUpdateBusy(), false);
  foreground();
  assert.equal(browser.reloads, 0, "a clean tab with no available update stays open");
});

test("a pending write defers foreground reload until its response body is read", async () => {
  const write = Promise.withResolvers<object>();
  const { browser, reload, announce, foreground } = await shellUpdateBrowser("#home", operationsFixture().responseFor, {
    respond: (path) => path === "/v1/m4/settings" ? {
      ok: true, status: 200, headers: new Headers({ "x-ostrom-cache-scope": accessCacheScope }), json: () => write.promise,
    } : undefined,
  });
  const pending = browser.functions.read("/v1/m4/settings", { credentialTtlDays: 7 });
  announce();
  foreground();
  assert.equal(browser.reloads, 0);
  assert.equal(reload.hidden, false);
  write.resolve({ credentialTtlDays: 7 });
  await pending;
  foreground();
  assert.equal(browser.reloads, 1);
});

// A minimal IndexedDB stand-in: one object store keyed by path, answering in microtasks like the real one.
function fakeIndexedDb(records = new Map<string, { path: string; scope: string; cachedAt: number; data: unknown }>()) {
  const state = { records, deletes: 0 };
  const answer = (result: () => unknown) => {
    const request: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
    queueMicrotask(() => { request.result = result(); request.onsuccess?.(); });
    return request;
  };
  const store = {
    getAll: () => answer(() => [...records.values()]),
    put: (record: { path: string; scope: string; cachedAt: number; data: unknown }) => answer(() => records.set(record.path, record)),
    delete: (path: string) => answer(() => records.delete(path)),
    clear: () => answer(() => records.clear()),
  };
  const database = { createObjectStore() {}, transaction: () => ({ objectStore: () => store }), close() {} };
  const api = {
    open() {
      const request: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void } = {};
      queueMicrotask(() => { request.result = database; request.onupgradeneeded?.(); request.onsuccess?.(); });
      return request;
    },
    deleteDatabase(name: string) {
      assert.equal(name, "ostrom-pwa-cache-v1");
      state.deletes++;
      records.clear();
      return {};
    },
  };
  return { state, api };
}
const hasSkeleton = (node: PreviewTestElement) => previewNodes(node).some(({ className }) => /\bskel\b/.test(className));
const hang = () => new Promise<never>(() => {});

test("cached snapshots paint tab switches at once, persist only non-Control reads, and revalidate in the background", async () => {
  const fixture = operationsFixture();
  const storage = fakeIndexedDb();
  let now = Date.now();
  class FixtureDate extends Date {
    static override now() { return now; }
  }
  let hold = false;
  const responseFor = (path: string) => hold ? hang() : path === "/v1/m4/hosts" ? { hosts: [] } : fixture.responseFor(path);
  const browser = await previewFunctions(true, responseFor, { hash: "#system", globals: { indexedDB: storage.api, Date: FixtureDate } });
  await browserTurn();
  const view = browser.element("view");
  assert.match(previewText(view), /Hosts/);
  assert.equal(hasSkeleton(view), false);
  browser.navigate("#overview");
  await browserTurn();
  browser.navigate("#settings/health");
  assert.equal(browser.element("snapshot-age").textContent, "", "a tab switch clears the previous tab's sources");
  await browserTurn();
  assert.equal(browser.element("snapshot-age").textContent, "2 data sources are delayed");
  const paths = [...storage.state.records.keys()];
  assert(paths.includes("/v1/health/summary") && paths.includes("/v1/hosts"));
  assert(browser.calls.some(({ path }) => path === "/v1/m4/hosts"));
  assert.equal(paths.some((path) => path.startsWith("/v1/m4/")), false, "Control reads never reach IndexedDB");
  for (const record of storage.state.records.values()) {
    assert.equal(record.scope, accessCacheScope);
    assert(Date.now() - record.cachedAt < 60_000);
  }

  // The System view can still paint from memory after the PR cutoff advances.
  hold = true;
  now += 3_600_000;
  browser.navigate("#system");
  assert.equal(browser.element("snapshot-age").textContent, "");
  await browserTurn();
  assert.match(previewText(view), /Hosts/);
  assert.equal(hasSkeleton(view), false);
  browser.timers.get(300)?.();
  assert.equal(browser.element("sync-line").hidden, false);
  assert.equal(browser.element("snapshot-age").textContent, "2 data sources are delayed");
  assert(browser.calls.filter(({ path }) => path === "/v1/health/summary").length >= 2, "the switch still revalidates");
  const prReads = browser.calls.map(({ path }) => path).filter((path) => path.startsWith("/v1/prs?openOrSince="));
  assert.equal(new Set(prReads).size, 2, "the live request uses the new cutoff");
});

test("only allowlisted dashboard GET paths reach IndexedDB", async () => {
  const storage = fakeIndexedDb();
  const fixture = operationsFixture();
  let reading = false;
  const data = { fixture: true };
  const browser = await previewFunctions(true, (path) => reading ? data : fixture.responseFor(path), {
    hash: "#system", globals: { indexedDB: storage.api },
  });
  await browserTurn();

  const allowed = [
    "/v1/adoption", "/v1/adoption/detail?kind=product&key=example", "/v1/decisions?status=all", "/v1/decisions?status=all&authority=owner",
    "/v1/checkpoints?lane=platform&limit=20",
    "/v1/digest?window=13%3A00Z", "/v1/factory?from=2026-11-28&to=2026-12-01&granularity=hour",
    "/v1/friction?status=open", "/v1/goals", "/v1/health/summary", "/v1/hosts", "/v1/lanes",
    "/v1/lanes/platform.2_ops/detail", "/v1/prs?limit=20", "/v1/reminders", "/v1/spend/summary?period=weekly",
  ];
  const excluded = [
    "/v1/future-secret", "/v1/m4/hosts", "/v1/announcements?limit=20", "/v1/lanes/platform", "/v1/lanes/platform/detail/extra",
    "/v1/lanes/platform%2Fextra/detail", "/v1/adoption/snapshots", "/v1/adoption/detail/extra",
  ];
  reading = true;
  for (const path of [...allowed, ...excluded]) assert.equal(await browser.functions.read(path), data);
  await browserTurn();
  for (const path of allowed) assert.equal(storage.state.records.get(path)?.data, data, path);
  for (const path of excluded) assert.equal(storage.state.records.has(path), false, path);
});

test("a cold launch paints the IndexedDB snapshot, and drops expired, future or other-session entries", async () => {
  const fixture = operationsFixture();
  const first = fakeIndexedDb();
  const seed = await previewFunctions(true, fixture.responseFor, { hash: "#system", globals: { indexedDB: first.api } });
  await browserTurn();
  assert.match(previewText(seed.element("view")), /Hosts/);
  const saved = [...first.state.records.values()];
  assert(saved.length > 0);

  const reopen = async (records: typeof saved) => {
    const storage = fakeIndexedDb(new Map(records.map((record) => [record.path, record])));
    const browser = await previewFunctions(true, hang, {
      hash: "#system", globals: { indexedDB: storage.api, navigator: { platform: "", onLine: false } },
    });
    await browserTurn();
    return { browser, storage, view: browser.element("view") };
  };
  const warm = await reopen(saved);
  assert.match(previewText(warm.view), /Hosts/);
  assert.equal(hasSkeleton(warm.view), false);
  assert.equal(warm.browser.element("host-count").textContent, "0/0 hosts");

  const expired = await reopen(saved.map((record) => ({ ...record, cachedAt: Date.now() - 86_400_001 })));
  assert.equal(hasSkeleton(expired.view), true);
  assert.equal(expired.storage.state.records.size, 0);

  const future = await reopen(saved.map((record) => ({ ...record, cachedAt: Date.now() + 60_000 })));
  assert.equal(hasSkeleton(future.view), true);
  assert.equal(future.storage.state.records.size, 0);

  const foreign = await reopen(saved.map((record) => ({ ...record, scope: "token:0123456789abcdef" })));
  assert.equal(hasSkeleton(foreign.view), true);
  assert.equal(foreign.storage.state.records.size, 0);

  // The view still loads with device storage disabled.
  const memoryOnly = await previewFunctions(true, fixture.responseFor, { hash: "#system" });
  await browserTurn();
  assert.match(previewText(memoryOnly.element("view")), /Hosts/);
});

test("a verified Access account switch clears old snapshots before saving new reads", async () => {
  const fixture = operationsFixture();
  const oldPath = "/v1/lanes/old-account/detail";
  const latePath = "/v1/lanes/late-old-response/detail";
  const nextScope = "b".repeat(24);
  const storage = fakeIndexedDb(new Map([[oldPath, {
    path: oldPath, scope: accessCacheScope, cachedAt: Date.now(), data: { private: "old account" },
  }]]));
  const late = Promise.withResolvers<unknown>();
  let account = accessCacheScope;
  const browser = await previewFunctions(true, fixture.responseFor, {
    hash: "#system", globals: { indexedDB: storage.api },
    respond: (path) => ({ ok: true, status: 200, type: "basic",
      headers: new Headers({ "content-type": "application/json", "x-ostrom-cache-scope": account }),
      json: () => path === latePath ? late.promise : fixture.responseFor(path),
    }),
  });
  await browserTurn();
  assert(storage.state.records.has(oldPath));
  const pending = assert.rejects(browser.functions.read(latePath), { sessionEnded: true });
  await browserTurn();

  account = nextScope;
  await browser.functions.read("/v1/hosts");
  late.resolve({ private: "late old account" });
  await pending;
  await browserTurn();
  assert.equal(storage.state.records.has(oldPath), false);
  assert.equal(storage.state.records.has(latePath), false);
  assert.equal(storage.state.records.get("/v1/hosts")?.scope, nextScope);
  for (const { scope } of storage.state.records.values()) assert.equal(scope, nextScope);
  assert.match(previewText(browser.element("view")), /Hosts/);

  const network = Promise.withResolvers<void>();
  const noScope = await previewFunctions(true, fixture.responseFor, {
    hash: "#system", globals: { indexedDB: storage.api },
    respond: async (path) => {
      await network.promise;
      return { ok: true, status: 200, type: "basic", headers: new Headers({ "content-type": "application/json" }),
        json: () => fixture.responseFor(path) };
    },
  });
  await browserTurn();
  assert.equal(hasSkeleton(noScope.element("view")), true);
  assert.doesNotMatch(previewText(noScope.element("view")), /East/);
  network.resolve();
  await browserTurn();
  assert.equal(storage.state.records.size, 0);
  assert.match(previewText(noScope.element("view")), /Hosts/);
});

test("Home, Decisions, Fleet, Orchestration and Analytics reopen their IndexedDB snapshots during outages", async () => {
  const fixture = operationsFixture();
  const storage = fakeIndexedDb();
  const responseFor = (path: string) => path === "/v1/m4/hosts" ? { hosts: [] } : fixture.responseFor(path);
  const seed = await previewFunctions(true, responseFor, { hash: "#home", globals: { indexedDB: storage.api } });
  await browserTurn();
  for (const hash of ["#decisions", "#analytics", "#lanes/orchestration"]) {
    seed.navigate(hash);
    await browserTurn();
  }
  assert(storage.state.records.has("/v1/dashboard"));
  assert(storage.state.records.has("/v1/analytics/summary"));
  assert([...storage.state.records.keys()].every((path) => !path.startsWith("/v1/m4/")));

  for (const [hash, status, label] of [
    ["#home", 502, "1 thing needs you"], ["#decisions", 502, "Approve cutover"], ["#lanes", 503, "Ship the platform"],
    ["#lanes/orchestration", 504, "Sessions"], ["#analytics", 0, "Goals done"],
  ] as const) {
    let down = true;
    const browser = await previewFunctions(true, (path) => {
      if (down && !status) throw new Error("Network unavailable");
      return responseFor(path);
    }, { hash, globals: { indexedDB: storage.api },
      respond: () => down && status ? { ok: false, status } : undefined });
    await browserTurn();
    const view = browser.element("view");
    assert(previewText(view).includes(label), hash);
    assert.equal(hasSkeleton(view), false, hash);
    const banner = browser.element("snapshot-banner");
    assert.equal(banner.hidden, false, hash);
    assert.match(banner.textContent, /^Offline · data from \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC · retrying in 2s\.$/);
    assert.doesNotMatch(previewText(view), /HTTP 50[234]/);
    if (hash === "#home") {
      assert.equal(view.dataset.viewReady, "home");
      assert.equal(view.querySelector(".pulse-decision-title")?.href, "#decisions/decision/decision");
      assert.match(previewText(view), /Approve cutover/);
      assert.match(previewText(view), /Lanes handling 1 issue ›.*Goals done/);
    }
    if (hash === "#decisions") {
      const item = view.querySelector(".inbox-item");
      assert(item);
      assert.equal(item.children[0]?.textContent, "Approve cutover");
    }
    if (hash === "#analytics") {
      assert.equal(view.dataset.viewReady, "analytics");
      const tabs = analyticsTabsOf(view);
      const panels = analyticsPanelsOf(view);
      assert.equal(tabs[0]?.attrs.get("aria-selected"), "true");
      assert.match(previewText(panels[0]!), /Interactions \/ merged PR.*Decision Prompts/);
      tabs[2]?.events.get("click")?.();
      assert.equal(panels[2]?.hidden, false);
      assert.match(previewText(panels[2]!), /CI-Verified Merges/);
    }
    down = false;
    browser.timers.get(2_000)?.();
    await browserTurn();
    assert.equal(banner.hidden, true, hash);
  }
});

test("a 401, 403 or login redirect wipes every cached copy, other tabs and the screen", async () => {
  const html = new Headers({ "content-type": "text/html; charset=utf-8" });
  const plain = new Headers({ "content-type": "text/plain; charset=utf-8" });
  for (const [label, failure] of [
    ["401", { ok: false, status: 401, type: "basic", headers: plain }],
    ["403", { ok: false, status: 403, type: "basic", headers: plain }],
    ["opaqueredirect", { ok: false, status: 0, type: "opaqueredirect", headers: new Headers() }],
    ["login page", { ok: true, status: 200, type: "basic", headers: html }],
  ] as const) {
    const fixture = operationsFixture();
    const storage = fakeIndexedDb();
    const shellCaches = new Set(["ostrom-shell-v28", "ostrom-shell-v18", "unrelated"]);
    const sessionItems = new Map([["ostrom-m4-oauth", "pending pairing"], ["unrelated", "keep"]]);
    const preferences: [string, string][] = [["unrelated", "keep"], ["ostrom-preview-sidebar", "expanded"],
      ["ostrom-preview-theme", "system"], ["ostrom-preview-trends-series", '["mergedPrs"]'],
      ["ostrom-preview-trends-normalized", "true"]];
    const localItems = new Map([...preferences, ["ostrom-snapshot-v1:/v1/health/summary", "legacy snapshot"]]);
    const broadcasts: unknown[] = [];
    const workerMessages: unknown[] = [];
    class FakeChannel {
      constructor(name: string) { assert.equal(name, "ostrom-session"); }
      addEventListener() {}
      postMessage(data: unknown) { broadcasts.push(data); }
    }
    let failing = false;
    const browser = await previewFunctions(true, fixture.responseFor, {
      hash: "#system",
      respond: (path) => failing && path.startsWith("/v1/") ? failure : undefined,
      globals: {
        indexedDB: storage.api,
        localStorage: {
          get length() { return localItems.size; },
          key: (index: number) => [...localItems.keys()][index] ?? null,
          getItem: (key: string) => localItems.get(key) ?? null,
          setItem: (key: string, value: string) => localItems.set(key, value),
          removeItem: (key: string) => localItems.delete(key),
        },
        sessionStorage: { removeItem(key: string) { sessionItems.delete(key); } },
        BroadcastChannel: FakeChannel,
        caches: { async keys() { return [...shellCaches]; }, async delete(key: string) { return shellCaches.delete(key); } },
        navigator: { platform: "", serviceWorker: { controller: { postMessage(message: unknown) { workerMessages.push(structuredClone(message)); } } } },
      },
    });
    await browserTurn();
    assert.deepEqual([...localItems], preferences, label);
    const view = browser.element("view");
    assert.match(previewText(view), /East/, label);
    assert(storage.state.records.size > 0, label);
    const age = browser.element("snapshot-age");
    const trigger = browser.element("analytics-topbar-view").querySelector(".analytics-info-btn")!;
    trigger.events.get("click")?.();
    assert.equal(browser.element("freshness-sheet").open, true, label);
    assert.equal(browser.element("freshness-sources").children.length, 2, label);
    const banner = browser.element("snapshot-banner");
    const toast = browser.element("toast");
    banner.textContent = "Cached fleet summary";
    toast.textContent = "Pairing in progress";
    banner.hidden = toast.hidden = false;
    failing = true;
    browser.timers.get(30_000)?.();
    await browserTurn();
    assert.deepEqual([...localItems], preferences, label);
    assert.equal(storage.state.deletes, 1, label);
    assert.equal(storage.state.records.size, 0, label);
    assert.deepEqual([...shellCaches], ["unrelated"], label);
    assert.deepEqual(workerMessages, [{ type: "PURGE_CACHE" }], label);
    assert.deepEqual(broadcasts, ["ended"], label);
    const text = previewText(view);
    assert.match(text, /Sign in again/, label);
    assert.doesNotMatch(text, /East|Per-Host|Platform/, label);
    assert.equal(browser.element("host-count").textContent, "Signed out", label);
    browser.timers.get(1000)?.();
    assert.equal(age.textContent, "", label);
    assert.equal(browser.element("freshness-sheet").open, false, label);
    assert.equal(browser.element("freshness-sources").children.length, 0, label);
    assert.deepEqual([...sessionItems], [["unrelated", "keep"]], label);
    for (const node of [banner, toast]) {
      assert.equal(node.hidden, true, label);
      assert.equal(node.textContent, "", label);
    }
    assert.equal(browser.element("sync-line").hidden, true, label);
    // Later navigation cannot bring cached data back.
    failing = false;
    browser.navigate("#lanes");
    await browserTurn();
    assert.match(previewText(view), /Sign in again/, label);
  }

  // Another tab's broadcast clears this one too, and a JSON 403 from Control is a policy answer, not a lost session.
  const fixture = operationsFixture();
  const listeners: ((event: { data: unknown }) => void)[] = [];
  class Listener {
    addEventListener(_type: string, listener: (event: { data: unknown }) => void) { listeners.push(listener); }
    postMessage() {}
  }
  const json403 = { ok: false, status: 403, type: "basic", headers: new Headers({ "content-type": "application/json" }), json: async () => ({ error: "Denied" }) };
  const browser = await previewFunctions(true, fixture.responseFor, { hash: "#system", globals: { BroadcastChannel: Listener },
    respond: (path) => path === "/v1/m4/settings" ? json403 : undefined });
  await browserTurn();
  await assert.rejects(browser.functions.read("/v1/m4/settings"), { status: 403 });
  assert.match(previewText(browser.element("view")), /Hosts/);
  assert.equal(listeners.length, 1);
  listeners[0]?.({ data: "ended" });
  assert.match(previewText(browser.element("view")), /Sign in again/);
});

test("Settings’ Control pairing summary is never cached and a session-ending answer signs out", async () => {
  const fixture = operationsFixture();
  const storage = fakeIndexedDb();
  let expired = false;
  const browser = await previewFunctions(true, (path) => path === "/v1/m4/hosts" ? { hosts: [
    { hostLabel: "Control fixture", status: "reachable", expiryWarning: "expiring_soon" }, { hostLabel: "Pending fixture", status: "pending" },
  ] } : fixture.responseFor(path), {
    hash: "#more",
    globals: { indexedDB: storage.api },
    respond: (path) => expired && path === "/v1/m4/hosts" ? { ok: false, status: 401 } : undefined,
  });
  await browserTurn();
  const view = browser.element("view");
  assert.match(previewText(view), /Control 1 paired · Expiring soon/);
  assert.equal(storage.state.records.has("/v1/m4/hosts"), false);
  expired = true;
  browser.navigate("#home");
  await browserTurn();
  browser.navigate("#more");
  await browserTurn();
  assert.match(previewText(view), /Sign in again/);
});

test("the header stays empty before the first load and ages sources and the snapshot from the live clock", async () => {
  const fixture = operationsFixture();
  let now = Date.parse("2026-12-01T09:00:00Z");
  class FixedDate extends Date {
    static override now() { return now; }
  }
  const sourceFreshness: SourceFreshness[] = [
    { key: "semon:claude", source: "Semon · Claude", group: "semon", lastSuccessAt: "2026-12-01T08:30:00Z", stale: false, error: null, status: "fresh", cause: null },
  ];
  const pending = Promise.withResolvers<typeof fixture.health>();
  const navigator = { platform: "", onLine: true };
  const browser = await previewFunctions(true, (path) => path === "/v1/health/summary" ? pending.promise : fixture.responseFor(path),
    { hash: "#system", globals: { Date: FixedDate, navigator } });
  const age = browser.element("snapshot-age");
  const tick = browser.timers.get(1000);
  assert(tick);
  tick();
  assert.equal(age.textContent, "");
  pending.resolve({ ...fixture.health, sourceFreshness });
  await browserTurn();
  assert.equal(age.textContent, "");
  assert.equal(age.dataset.state, "fresh");
  now += 125_000;
  tick();
  assert.equal(age.textContent, "1 data source is delayed");
  now += 6 * 3_600_000;
  tick();
  assert.equal(age.textContent, "1 data source is delayed");
  navigator.onLine = false;
  tick();
  assert.equal(age.textContent, "Offline · cached 6h ago");

  const empty = await previewFunctions(true, () => { throw new Error("Offline"); },
    { hash: "#system", globals: { navigator: { platform: "", onLine: false } } });
  await browserTurn();
  assert.equal(empty.element("snapshot-age").textContent, "Offline");
});

test("Factory tracks each source once across health and all spend periods", async () => {
  const fixture = operationsFixture();
  const browser = await previewFunctions(true, fixture.responseFor, { hash: "#factory" });
  await browserTurn();
  const age = browser.element("snapshot-age");
  assert.equal(age.textContent, "2 data sources are delayed");
  assert.equal(browser.calls.filter(({ path }) => path.startsWith("/v1/spend/summary?")).length, 3);
  assert.doesNotMatch(previewText(browser.element("view")), /Source Freshness/i);
  assert.equal(age.getAttribute("href"), "#system?tab=hosts&target=freshness");
});

test("System Data Health flags spend observations over 30 minutes old", async () => {
  const { responseFor } = operationsFixture();
  const now = "2026-12-03T09:00:00.000Z";
  class FixedDate extends Date {
    static override now() { return Date.parse(now); }
  }
  for (const [observedAt, cached, label] of [
    ["2026-12-03T08:30:00.000Z", false, "Today (Dec 3, partial) · as of 2026-12-03 08:30 UTC"],
    ["2026-12-03T08:29:59.999Z", false, "Today (Dec 3, partial) · as of 2026-12-03 08:29 UTC · stale"],
    ["2026-12-03T08:59:00.000Z", true, "Today (Dec 3, partial) · as of 2026-12-03 08:59 UTC"],
  ] as const) {
    const windows = dashboardSpendWindows(now).map((window) => ({ ...window, usdEst: 12, methodShares: null, stale: cached }));
    const browser = await previewFunctions(true, (path) => path === "/v1/dashboard"
      ? { generatedAt: now, waits: [], sourceFreshness: [], spend: { asOf: now, observedAt, windows } }
      : responseFor(path), { hash: "#system?tab=data-health", globals: { Date: FixedDate } });
    await browserTurn();
    const view = browser.element("view");
    const spend = view.querySelector(".data-health");
    assert(spend);
    const headings = previewNodes(spend)
      .filter(({ tag }) => tag === "h3").map(({ textContent }) => textContent);
    assert.equal(headings.find((heading) => heading.startsWith("Today")), label);
    assert.equal(headings.filter((heading) => heading.endsWith(" · stale")).length, label.endsWith(" · stale") ? windows.length : 0);
  }
});

test("Analytics Cost shows one Today spend total with comparison dates in Info", async (t) => {
  const cases = [
    ["Asia/Shanghai", "2026-12-07T18:30:00Z", "2026-12-07T18:12:00Z", "2026-12-08", "2026-12-08 02:12 UTC+8"],
    ["America/Los_Angeles", "2026-12-08T04:30:00Z", "2026-12-08T04:12:00Z", "2026-12-07", "2026-12-07 20:12 UTC-8"],
    ["", "2026-12-08T04:30:00Z", "2026-12-08T04:12:00Z", "2026-12-08", "2026-12-08 04:12 UTC"],
  ] as const;
  for (const [browserZone, now, observedAt, day, localTime] of cases) await t.test(browserZone || "missing browser zone", async (t) => {
    const tz = browserZone || "UTC";
    const { store, responseFor, globals } = analyticsFixture(t, now);
    store.upsertGitHubMergedPrs([{ repository: "org/example", number: 1, mergedAt: observedAt }]);
    const raw = semonSpendV2Fixture(observedAt, { range: "today", granularity: "hour", tz, windowDay: day, todayUsd: 17 });
    const model = raw.window.by_harness_model[0]!;
    const selectedRoutes = tz === "America/Los_Angeles";
    const report = parseSemonSpendV2({ ...raw, billing_headline: { ...raw.billing_headline,
      subscription_list_equivalent: [...raw.billing_headline.subscription_list_equivalent,
        { kind: "point", route: "antigravity", label: "Antigravity", today_usd: 0.0000804, prev_7d_daily_avg_usd: null }],
    }, window: { ...raw.window,
      ...(selectedRoutes && { by_route: [{ ...raw.by_route[0]!, route: "local-window-api", usd_est: 7 }] }),
      by_harness_model: [
        { ...model, cache_unknown: true, cache_unknown_steps: 1, cache_unknown_usd_range: [1, 2],
          metered_exact_plus_proxy_usd: 6, cache_estimated_usd: 0.5 },
        { ...model, harness: "antigravity", exact_usd: 0, metered_exact_usd: 0, metered_exact_plus_proxy_usd: 0,
          exact_plus_proxy_usd: 2, usd_est: 2, priced_steps: 0 },
        { ...model, harness: "antigravity", model: "gemini-4-carbon", exact_usd: 0, metered_exact_usd: 0,
          metered_exact_plus_proxy_usd: 0, exact_plus_proxy_usd: 0, antigravity_list_usd: 0, priced_steps: 0, usd_est: 0.0000804 },
      ],
    } });
    const bundle = { today: report, requested: report };
    const browser = await previewFunctions(true, (path) => {
      const url = new URL(path, "https://example.test");
      const options = Object.fromEntries(url.searchParams);
      if (url.pathname === "/v1/factory") return projectFactorySpend(store.readFactoryMetricsForRange(options), bundle);
      if (url.pathname === "/v1/analytics/summary") return store.readAnalyticsSummary(options, now, bundle);
      if (url.pathname === "/v1/semon/analytics") return readSemonAnalytics(store, report, true);
      return responseFor(path);
    }, { hash: "#analytics/cost?range=today", timeZone: browserZone, globals, mobile: true });
    await browserTurn();
    const panel = analyticsPanelsOf(browser.element("view"))[1]!;
    const spendCards = panel.querySelectorAll(".kpi-cell").filter((card) => /spend$/i.test(card.querySelector(".kpi-lbl")?.textContent ?? ""));
    assert.equal(spendCards.length, 1);
    assert.equal(spendCards[0]?.querySelector(".kpi-val")?.textContent, "$4.00");
    assert.equal(spendCards[0]?.dataset.drillTarget, "spend");
    assert.match(previewText(spendCards[0]!), /Partial · Exact subtotal/);
    assert.equal(spendCards[0]?.querySelector(".comparison-badge"), undefined);
    const models = panel.querySelectorAll(".today-spend-row").map(previewText);
    assert(models.some((row) => /example-model · codex .*\$4\.00.*Partial.*\$2\.00 known-cache proxy.*\$0\.50 estimated \(cache split from backtest\)/.test(row)));
    const modelCache = panel.querySelectorAll(".today-spend-row").map((row) => row.querySelector("details")).find(Boolean);
    assert.equal(modelCache?.querySelector("summary")?.textContent, "Cache range");
    assert.match(previewText(modelCache!), /\$1\.00–\$2\.00 cache range/);
    assert(models.some((row) => /example-model · antigravity Unavailable \$2\.00 plan list estimate/.test(row)));
    assert(models.some((row) => /gemini-4-carbon · antigravity Unavailable <\$0\.01 plan list estimate/.test(row)));
    assert.match(previewText(panel), /Spend ÷ goals finished unavailable — spend and goal counts don’t have matching verified time bounds/);
    assert(!panel.querySelectorAll(".analytics-multiple").some(({ dataset }) => dataset.metric === "costPerGoalDone"));
    assertNoCostJargon(panel);
    const routeCard = panel.querySelectorAll(".band").find((card) => previewText(card).startsWith("By Route & Access"))!;
    assert.match(previewText(routeCard), selectedRoutes ? /local-window-api · api.*\$7\.00/ : /UTC today.*direct-api · api.*\$4\.00/);
    if (selectedRoutes) assert.doesNotMatch(previewText(routeCard), /UTC today|direct-api/);
    assert.doesNotMatch(previewText(panel.querySelector(".panel-body")!).replace("UTC today", ""), /as of|updated|synced|UTC|Asia\//i);
    assert(previewText(browser.element("analytics-topbar-controls")).includes(`Today · ${tz}`));
    browser.element("analytics-topbar-view").querySelector(".analytics-info-btn")?.events.get("click")?.();
    const info = previewText(browser.element("analytics-topbar-view").querySelector(".analytics-info-popover")!);
    assert.doesNotMatch(info, costJargon);
    assert.match(info, /same elapsed time yesterday/);

    browser.navigate("#system?tab=data-health");
    await browserTurn();
    const live = browser.element("view").querySelector(".live-semon-spend")!;
    assert.equal(live.querySelectorAll(".kpi-val").at(-1)?.textContent, "$4.00");
    assert(previewText(live).includes(`Metered exact USD since midnight ${tz}`));
    assert(previewText(live).includes(`as of ${localTime}`));
    assert.equal(live.querySelector("time")?.title, observedAt);
    for (const resource of ["/v1/dashboard", "/v1/factory", "/v1/analytics/summary", "/v1/semon/analytics"]) {
      const requested = browser.calls.find(({ path }) => path.split("?")[0] === resource);
      assert(requested, resource);
      assert.equal(new URL(requested.path, "https://example.test").searchParams.get("tz"), browserZone || null);
    }
  });
});

test("Today Cost preserves observed zero with matching native pricing coverage", async (t) => {
  const now = "2026-12-04T12:30:00.000Z";
  const observedAt = "2026-12-04T12:20:00.000Z";
  const nativeZero = { exact_usd: 0, metered_exact_usd: 0, metered_exact_plus_proxy_usd: 0, exact_plus_proxy_usd: 0,
    antigravity_list_usd: 0, total_tokens: 100, priced_steps: 1, unpriced_steps: 0, unpriced_tokens: 0,
    cache_unknown_tokens: 0, cache_unknown_steps: 0 };
  const cases = [
    ["observed zero", nativeZero, 0],
    ["no native priced steps", { ...nativeZero, priced_steps: 0 }, null],
    ["one unpriced step", { ...nativeZero, priced_steps: 0, unpriced_steps: 1, unpriced_tokens: 100 }, null],
    ["cache unknown", { ...nativeZero, cache_unknown_steps: 1, cache_unknown_tokens: 100 }, null],
    ["conflicting plan valuation", { ...nativeZero, exact_plus_proxy_usd: 2, antigravity_list_usd: 2 }, null],
  ] as const;
  for (const [name, point, expected] of cases) await t.test(name, async (t) => {
    const { store, responseFor, globals } = analyticsFixture(t, now);
    store.upsertGitHubMergedPrs([{ repository: "org/example", number: 1, mergedAt: "2026-12-04T12:10:00.000Z" }]);
    const raw = semonSpendV2Fixture(observedAt, { range: "today", granularity: "hour" });
    const report = parseSemonSpendV2({ ...raw, window: { ...raw.window, current: point,
      buckets: [{ ...point, bucket: "2026-12-04T12:00Z", partial: true }],
    }, buckets: { ...raw.buckets, hourly_48h: [{ ...point, bucket: "2026-12-04T12" }] } });
    const bundle = { today: report, requested: report };
    const factory = (options: { range?: string; tz?: string }) => projectFactorySpend(store.readFactoryMetricsForRange(options, now), bundle);
    const result = factory({ range: "today", tz: "UTC" });
    assert.equal(result.spend.mergedPrs, 1);
    assert.equal(result.spend.pricedUsd, expected);
    assert.equal(result.spend.costPerMergedPr, expected);
    const bucket = result.series.find(({ bucket }) => bucket === "2026-12-04T12");
    assert.equal(bucket?.pricedUsd, expected);
    assert.equal(bucket?.costPerMergedPr, expected);
    const browser = await previewFunctions(true, (path) => {
      const url = new URL(path, "https://example.test");
      const options = Object.fromEntries(url.searchParams);
      if (url.pathname === "/v1/factory") return factory(options);
      if (url.pathname === "/v1/analytics/summary") return store.readAnalyticsSummary(options, now, bundle);
      return responseFor(path);
    }, { hash: "#analytics/cost?range=today", timeZone: "UTC", globals, mobile: true });
    await browserTurn();
    const panel = analyticsPanelsOf(browser.element("view"))[1]!;
    const priced = expected === 0;
    assert.equal(panel.querySelector(".kpi-val")?.textContent, priced ? "$0.00" : "Unavailable");
    if (priced) assert.match(previewText(panel), /Spend ÷ PRs merged \$0\.00/);
    else assert.match(previewText(panel), /Spend ÷ PRs merged unavailable — no usage-based price reported/);
    assert.equal(panel.querySelectorAll(".analytics-multiple").some(({ dataset }) => dataset.metric === "pricedUsd"), priced);
  });
});

test("System Data Health shows observation times for each rollup", async (t) => {
  const { responseFor } = operationsFixture();
  const now = "2026-12-06T18:30:00Z";
  class FixedDate extends Date {
    static override now() { return Date.parse(now); }
  }
  const today = "2026-12-06T18:09:00Z";
  const weekly = "2026-12-06T16:14:00Z";
  const monthly = "2026-12-06T10:14:00Z";
  const priced = [
    { usdEst: 5, observedAt: today },
    { usdEst: 13, observedAt: weekly },
    { usdEst: 29, observedAt: monthly },
  ];
  const cases = [
    { name: "distinct times", observedAt: today, data: priced, times: ["18:09 UTC", "16:14 UTC", "10:14 UTC"] },
    { name: "today timed out", observedAt: undefined,
      data: [{ usdEst: null, observedAt: null }, priced[1], priced[2]], times: [null, "16:14 UTC", "10:14 UTC"] },
    { name: "monthly timed out", observedAt: today,
      data: [priced[0], priced[1], { usdEst: null, observedAt: monthly }], times: ["18:09 UTC", "16:14 UTC", null] },
    { name: "explicitly missing weekly time", observedAt: today,
      data: [priced[0], { usdEst: 13, observedAt: null }, priced[2]], times: ["18:09 UTC", null, "10:14 UTC"] },
    { name: "legacy SQLite fallback", observedAt: today,
      data: [{ usdEst: 5 }, { usdEst: 13 }, { usdEst: 29 }], times: ["18:09 UTC", "18:09 UTC", "18:09 UTC"] },
  ];

  for (const { name, observedAt, data, times } of cases) {
    await t.test(name, async () => {
      const keys = ["today", "7d", "30d"];
      const windows = dashboardSpendWindows(now).map((window) => ({ ...window, ...data[keys.indexOf(window.key)] }));
      const browser = await previewFunctions(true, (path) => path === "/v1/dashboard"
        ? { generatedAt: now, waits: [], sourceFreshness: [], spend: { asOf: now, observedAt, windows } }
        : responseFor(path), { hash: "#system?tab=data-health", globals: { Date: FixedDate } });
      await browserTurn();
      const health = browser.element("view").querySelector(".data-health");
      assert(health);
      assert.equal(health.querySelector("summary")?.children[0]?.textContent, "All Rollup Windows & Data Health");
      health.open = true;
      const rows = health.querySelectorAll(".rollup-window");
      for (const [index, label] of ["Today (", "7d (", "30d ("].entries()) {
        const row = rows.find((entry) => entry.querySelector("h3")?.textContent.startsWith(label));
        assert(row, label);
        const heading = row.querySelector("h3")!.textContent;
        const time = times[index];
        assert.deepEqual(heading.match(/\d{2}:\d{2} UTC/g), time === null ? null : [time], heading);
        const amount = data[index]!.usdEst;
        assert.equal(row.querySelector(".rollup-amount")?.textContent, amount === null ? "Unavailable" : `$${amount.toFixed(2)}`);
      }
    });
  }
});

test("System Data Health keeps rollups and freshness, and Adoption keeps its drill-down routes", async () => {
  const fixture = operationsFixture();
  const now = Date.parse("2026-12-01T09:00:00Z");
  class FixedDate extends Date {
    static override now() { return now; }
  }
  const source = (name: string, lastSuccessAt: string | null, status: SourceFreshness["status"], cause: string | null = null) => ({
    key: `semon:${name.toLowerCase()}`, source: `Semon · ${name}`, group: "semon",
    lastSuccessAt, status, cause, stale: status === "stale", error: null,
  });
  const oldCapture = "2026-12-01T04:00:00Z";
  const recentCapture = "2026-12-01T08:54:00Z";
  const providerFreshness = [
    source("Claude", oldCapture, "coverage_unknown", "Fixture coverage unverified"),
    source("Kiro", null, "coverage_unknown", "Fixture route unverified"),
    source("Codex", recentCapture, "fresh"),
    source("T3", oldCapture, "quiet", "Fixture idle provider"),
  ];
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/dashboard") return {
      generatedAt: new Date(now).toISOString(), waits: [], sourceFreshness: providerFreshness,
      spend: { observedAt: recentCapture, windows: dashboardSpendWindows(new Date(now)).map((window, index) => ({
        ...window, usdEst: 14 + index, methodShares: { exact: 33.34, proxy: 33.33, range: 33.33 },
      })).map((window) => {
        if (window.key === "7d") return { ...window, unpricedTokens: 2, methodShares: { exact: 20, proxy: 20, range: 20, unpriced: 40 } };
        if (window.key === "30d") return { ...window, usdEst: null, unpricedTokens: 2, methodShares: { exact: 0, proxy: 0, range: 0, unpriced: 100 } };
        return window;
      }),
      planSpend: { planName: "Google AI Ultra", monthlyUsd: 300, todayUsd: 0.29, dailyUsd: 8.06 } },
    };
    if (path === "/v1/adoption") return {
      products: [{ latest: { name: "Fixture product", slug: "fixture", capturedAt: recentCapture, stars: 12 } }],
      publishedPosts: { posts: [{ latest: { label: "Fixture post", uri: "at://fixture", capturedAt: oldCapture } }] },
      pageViews: [], publications: [], sourceFreshness: [
        { key: "adoption", source: "Adoption", group: "adoption", lastSuccessAt: recentCapture, status: "fresh", stale: false },
      ],
    };
    if (path.startsWith("/v1/adoption/detail?")) return {
      snapshots: [{ name: "Fixture product", slug: "fixture", capturedAt: recentCapture, snapshotDate: "2026-12-01", stars: 12 }],
      dailyTraffic: [],
    };
    return fixture.responseFor(path);
  }, { hash: "#analytics", mobile: true, globals: { Date: FixedDate } });
  await browserTurn();
  const view = browser.element("view");
  assert.equal(browser.element("back-btn").hidden, true);
  const tabs = analyticsTabsOf(view);
  const [, spend, quality] = analyticsPanelsOf(view);
  assert(spend && quality);
  tabs[1]?.events.get("click")?.();
  assert.match(previewText(spend), /Spend Unavailable.*Spend ratios unavailable/);
  assert.match(previewText(spend), /Plan allocation No plan allocation reported\./);
  assertNoCostJargon(spend);
  assert.match(previewText(quality), /CI-Verified Merges.*CI Failure Rate/);
  browser.navigate("#system?tab=data-health");
  await browserTurn();
  const health = view.querySelector(".data-health");
  assert(health?.tag === "details" && !health.open);
  assert.match(previewText(health), /^All Rollup Windows & Data Health/);
  health.open = true;
  assert.match(previewText(health), /Yesterday \(Nov 30, final\) · as of 2026-12-01 08:54 UTC \$14\.00/);
  assert.match(previewText(health), /7d \(Nov 24–Nov 30\) · as of 2026-12-01 08:54 UTC \$15\.00.*30d \(Nov 1–Nov 30\) Unavailable.*Today \(Dec 1, partial\) · as of 2026-12-01 08:54 UTC \$17\.00/);
  assert.match(previewText(health), /\$15\.00 exact 20\.00% · proxy 20\.00% · range 20\.00% · 40% unpriced/);
  assert.match(previewText(health), /Unavailable exact 0\.00% · proxy 0\.00% · range 0\.00% · 100% unpriced/);
  assert.equal(previewText(health).match(/exact 33\.34% · proxy 33\.33% · range 33\.33%(?! ·)/g)?.length, 2);
  assert.match(previewText(health), /Combined list-equivalent rollups \(incl\. subscriptions & proxy pricing\)\. Method shares are by token/);
  assert.match(previewText(health), /Semon · Claude Coverage unverified · Fixture coverage unverified Updated 5h ago/);
  assert.match(previewText(health), /Semon · Kiro Coverage unverified · Fixture route unverified/);
  assert.match(previewText(health), /Semon · Codex Updated 6m ago/);
  assert.match(previewText(health), /Semon · T3 Quiet · Fixture idle provider Updated 5h ago/);
  const snapshot = browser.element("snapshot-age");
  assert.equal(snapshot.textContent, "2 data sources are delayed");
  assert.equal(snapshot.dataset.state, "stale");
  assert.equal(snapshot.getAttribute("href"), "#system?tab=hosts&target=freshness");

  browser.navigate("#analytics/adoption");
  await browserTurn();
  const adoption = analyticsPanelsOf(view)[3]!;
  assert.match(previewText(adoption), /Open-Source Products Fixture product 12 stars/);
  assert.doesNotMatch(previewText(adoption), /capturedAt|2026-12-01/);
  const products = adoption.querySelectorAll("a").find(({ href }) => href === "#adoption/product");
  assert(products);
  browser.click(products);
  await browserTurn();
  const detail = view.querySelectorAll("a").find(({ href }) => href === "#adoption/product/fixture");
  assert(detail);
  browser.click(detail);
  await browserTurn();
  assert.equal(browser.element("page-title").textContent, "Fixture product");
  assert.equal(browser.element("back-btn").attrs.get("aria-label"), "Back to Open-Source");
  assert.match(previewText(view), /Updated 6m ago/);
  assert.doesNotMatch(previewText(view), /capturedAt|T08:54/);
});

test("Analytics Quality shows dated audits only when populated", async () => {
  const fixture = operationsFixture();
  async function showQuality(datedAudits: DatedQualityAudit[]) {
    const browser = await previewFunctions(true, (path) => {
      const response = fixture.responseFor(path);
      if (path !== "/v1/analytics/summary") return response;
      const summary = response as AnalyticsSummary;
      return { ...summary, quality: { ...summary.quality, datedAudits } };
    }, { hash: "#analytics", mobile: true });
    await browserTurn();
    const view = browser.element("view");
    analyticsTabsOf(view).find(({ attrs }) => attrs.get("aria-label") === "Quality")?.events.get("click")?.();
    const quality = analyticsPanelsOf(view)[2];
    assert(quality && !quality.hidden);
    return quality;
  }

  const empty = await showQuality([]);
  assert.match(previewText(empty), /CI-Verified Merges.*Diagnostics ›/);
  assert.doesNotMatch(previewText(empty), /Dated Quality Audits/);

  const quality = await showQuality([datedAuditFixture]);
  assert.match(previewText(quality), /Dated Quality Audits.*Example delivery audit.*Diagnostics ›/);
  const audit = quality.querySelector(".dated-quality-audit");
  assert(audit);
  assert.equal(audit.querySelector("h3")?.textContent, datedAuditFixture.title);
  for (const text of [`As of ${datedAuditFixture.asOf}`, datedAuditFixture.windowLabel, datedAuditFixture.summary,
    "First-pass CI 90% 9 of 10 pull requests", ...datedAuditFixture.notes]) {
    assert(previewText(audit).includes(text), text);
  }
  const details = audit.querySelector("details");
  assert(details && !details.open);
  assert(details.className.split(" ").includes("data-health"));
  const disclosure = details.querySelector("summary");
  assert(disclosure);
  assert.equal(previewText(disclosure), "Repository breakdown (2)");
  assert.deepEqual(details.querySelectorAll(".analytics-row").map(previewText),
    datedAuditFixture.breakdown.map(({ label, value, note }) => [label, value, note].join(" ")));
});

test("Cost groups model variants and omits technical spend labels", async (t) => {
  const now = "2026-12-03T17:00:00Z";
  const { store, responseFor, globals } = analyticsFixture(t, now);
  store.upsertSpendRollup({ scopeKind: "team", scopeId: null, period: "daily", source: "semon",
    since: "2026-12-03T00:00:00Z", until: now, observedAt: now,
    sessionCount: 1, unpricedCount: 0, incompleteCount: 0, usdEst: 526.58, sourceReportedUsd: null, billedUsd: null,
    preferredUsd: 526.58, coverage: "partial", snapshotId: null, asOf: null,
    buckets: [{ granularity: "hour", bucket: "2026-12-03T16", source: "semon", pricedSteps: 1,
      unpricedSteps: 0, pricedUsd: 526.58, observedAt: now }],
  });
  const digest = semonDigestCost("2026-12-03", now);
  const model = { ...digest.by_harness_model[2]!, model: "fixture-model" };
  store.recordSemonDigestCost({ ...digest,
    by_harness_model: [model, { ...model, cache_unknown: true, usd_est: 3,
      prev_7d_daily_avg: { tokens: 20, usd_est: 2 } }, { ...model, harness: "claude", usd_est: 4 }],
    by_route: [{ route: "fixture", access: "subscription", calls: 1, usd_est: 679.73 }],
    pricing_coverage: { ...digest.pricing_coverage, priced_pct: 100, exact_pct: 54 },
  });

  const browser = await previewFunctions(true, responseFor, {
    hash: "#analytics/cost?range=today", timeZone: "Asia/Shanghai", globals,
  });
  await browserTurn();
  const cost = analyticsPanelsOf(browser.element("view"))[1]!;
  const cards = cost.querySelectorAll(".kpi-cell");
  assert.equal(cards.filter((cell) => cell.dataset.drillTarget === "spend").length, 1);
  assert.match(previewText(cards[0]!), /Today's spend \$526\.58/);
  assertNoCostJargon(cost);
  const card = (title: string) => cost.querySelectorAll(".band").find((node) => node.querySelector("h2")?.textContent === title)!;
  assert.match(previewText(card("By Route & Access")), /fixture · subscription \$679\.73 1 call/);
  assert.equal(card("Top Models").querySelectorAll(".analytics-row").length, 0);
  browser.navigate("#analytics/cost?range=7d");
  await browserTurn();
  const cost7d = analyticsPanelsOf(browser.element("view"))[1]!;
  const topModels = cost7d.querySelectorAll(".band").find((node) => node.querySelector("h2")?.textContent === "Top Models")!;
  const models = topModels.querySelectorAll(".analytics-row");
  assert.deepEqual(models.map((row) => row.children.map(({ textContent }) => textContent)), [
    ["fixture-model · codex", "$13.00"], ["fixture-model · claude", "$4.00"],
  ]);
});

test("Analytics Cost sparks only finite hourly observations and keeps the freshness control separate", async (t) => {
  const now = "2026-12-03T15:30:00.000Z";
  const observedAt = "2026-12-03T14:10:00.000Z";
  for (const { name, observations, total, commands } of [
    { name: "no observations", observations: [], total: "Unavailable", commands: undefined },
    { name: "one zero observation", observations: [[11, 0]], total: "$0.00", commands: undefined },
    { name: "two consecutive observations including zero", observations: [[11, 0], [12, 2]], total: "$2.00", commands: ["M", "L"] },
    { name: "two isolated observations including zero", observations: [[11, 0], [14, 2]], total: "$2.00", commands: ["M", "L"] },
    { name: "a missing hour connects recorded observations", observations: [[11, 0], [13, 2], [14, 1]], total: "$3.00", commands: ["M", "L", "L"] },
  ] as const) await t.test(name, async (t) => {
    const { store, globals, responseFor } = analyticsFixture(t, now);
    if (observations.length) {
      const pricedUsd = observations.reduce<number>((sum, [, usd]) => sum + usd, 0);
      store.upsertSpendRollup({ scopeKind: "team", scopeId: null, period: "daily", source: "semon",
        since: "2026-12-03T00:00:00.000Z", until: observedAt, observedAt,
        sessionCount: observations.length, unpricedCount: 0, incompleteCount: 0, usdEst: pricedUsd, sourceReportedUsd: null,
        billedUsd: null, preferredUsd: pricedUsd, coverage: "partial", snapshotId: null, asOf: null,
        buckets: observations.map(([hour, usd]) => ({ granularity: "hour", bucket: `2026-12-03T${hour}`,
          source: "semon", pricedSteps: 1, unpricedSteps: 0, pricedUsd: usd, observedAt })),
      });
    }
    const browser = await previewFunctions(true, responseFor, { hash: "#analytics/cost?range=today", globals, timeZone: "UTC" });
    await browserTurn();
    const panel = analyticsPanelsOf(browser.element("view"))[1]!;
    const card = panel.querySelectorAll(".kpi-cell").find(({ dataset }) => dataset.drillTarget === "spend");
    assert(card);
    assert.equal(card.querySelector(".kpi-lbl")?.textContent, "Today's spend");
    assert.equal(card.querySelector(".kpi-val")?.textContent, total);
    const spark = card.querySelector(".pulse-spark");
    const path = spark?.querySelector("path")?.attrs.get("d");
    assert.deepEqual(path?.match(/[MLh]/g), commands);
    if (commands) assert.equal(spark?.attrs.get("aria-hidden"), "true");
    else assert.equal(spark, undefined);
    if (observations.length) {
      assert.equal(panel.dataset.freshnessState, "stale");
      assert.match(card.querySelector(".stale-dot-btn")?.attrs.get("aria-label") ?? "", /^Spend data is .* old$/);
    }
  });
});

test("Analytics Cost shows yesterday’s matching hour and one readable factory error", async (t) => {
  const now = "2026-12-03T15:30:00Z";
  const observedAt = "2026-12-03T15:20:30Z";
  const fixture = analyticsFixture(t, now);
  const laneId = fixture.store.createLane({ slug: "release", name: "Release Engineering" }).id;
  fixture.store.setGoal({ laneId, statement: "Ship the candidate", metricName: "Releases", metricTarget: 1 });
  fixture.store.completeGoal(laneId);
  const raw = semonSpendV2Fixture(observedAt, { range: "today", granularity: "hour" });
  const exact = (usd: number) => ({ exact_usd: usd, metered_exact_usd: usd, metered_exact_plus_proxy_usd: usd,
    exact_plus_proxy_usd: usd, antigravity_list_usd: 0, total_tokens: 10, priced_steps: 3, unpriced_steps: 0, unpriced_tokens: 0,
    cache_unknown_steps: 0, cache_unknown_tokens: 0 });
  const today = exact(4);
  const yesterday = exact(3);
  const report = parseSemonSpendV2({ ...raw, totals: { ...raw.totals, today, same_time_yesterday: yesterday },
    buckets: { ...raw.buckets, hourly_48h: [{ bucket: "2026-12-02T14", ...yesterday }] },
    window: { ...raw.window, start: "2026-12-03T00:00:00Z", end: observedAt, as_of: observedAt,
      current: today,
      prior_comparable: yesterday,
      by_harness_model: raw.window.by_harness_model.map((row) => ({ ...row, ...today })),
      by_scope: raw.window.by_scope.map((row) => ({ ...row, ...today, lane: "Release Engineering" })),
      buckets: [{ ...raw.window.buckets[0]!, bucket: "2026-12-03T14:00Z", partial: false }],
    } });
  const bundle = { today: report, requested: report };
  let failed = true;
  const browser = await previewFunctions(true, (path) => {
    const url = new URL(path, "https://example.test");
    const options = Object.fromEntries(url.searchParams);
    if (url.pathname === "/v1/factory") return projectFactorySpend(fixture.store.readFactoryMetricsForRange(options), bundle);
    if (url.pathname === "/v1/analytics/summary") return fixture.store.readAnalyticsSummary(options, now, bundle);
    return fixture.responseFor(path);
  }, { hash: "#analytics/cost?range=today", globals: fixture.globals, mobile: true,
    respond: (path) => failed && path.startsWith("/v1/factory?") ? { ok: false, status: 503 } : undefined });
  await browserTurn();
  const panel = analyticsPanelsOf(browser.element("view"))[1]!;
  assert.equal(panel.querySelectorAll(".load-error").length, 1);
  assert.match(previewText(panel), /Spend unavailable — the latest data couldn’t be loaded/);
  assertNoCostJargon(panel);
  failed = false;
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.equal(panel.querySelector(".load-error"), undefined);
  const headline = panel.querySelector(".kpi-cell")!;
  assert.equal(headline.querySelector(".kpi-val")?.textContent, "$4.00");
  assert.equal(headline.querySelector(".comparison-badge")?.textContent, "+33.3%");
  browser.element("analytics-topbar-view").querySelector(".analytics-info-btn")?.events.get("click")?.();
  const info = previewText(browser.element("analytics-topbar-view").querySelector(".analytics-info-popover")!);
  assert.match(info, /Today's spend \$4\.00 and \$3\.00 on 2026-12-03 and 2026-12-02 \(UTC\)\. Same elapsed time both days/);
  assert.match(info, /Prior spend ÷ PRs merged unavailable — exact prior spend bounds are unavailable/);
  const drivers = panel.querySelectorAll(".today-spend-row");
  assert.equal(drivers.length, 2);
  assert.deepEqual(drivers.map(previewText), ["release $4.00", "example-model · codex $4.00"]);
  assert.match(previewText(panel), /Spend ÷ goals finished unavailable — spend and goal counts don’t have matching verified time bounds/);
  assert(!panel.querySelectorAll(".kpi-cell").some(({ dataset }) => dataset.drillTarget === "cost-per-goal"));
  const chart = panel.querySelectorAll(".analytics-multiple").find(({ dataset }) => dataset.metric === "pricedUsd")!;
  assert.deepEqual(chart.querySelectorAll(".analytics-compare-item").map(previewText), ["Today", "Yesterday"]);
  assert(chart.querySelectorAll("rect").some(({ attrs }) => attrs.get("fill") === "var(--trend-spend)"));
  assert(chart.querySelectorAll("rect").some(({ attrs }) =>
    attrs.get("fill") === "transparent" && attrs.get("stroke") === "var(--trend-spend)"));
  const hit = chart.querySelectorAll("rect").filter(({ attrs }) => attrs.get("class") === "analytics-hit").at(-2);
  hit?.events.get("click")?.();
  assert.match(previewText(chart.querySelector(".analytics-readout")!), /\$4\.00.*vs \$3\.00.*\+33\.3%/);
  assert(chart.querySelectorAll("rect").some(({ attrs }) => attrs.get("stroke") === "var(--trend-spend)"));
  const selector = chart.querySelector("select")!;
  selector.value = "Lane";
  selector.events.get("change")?.();
  const breakdown = chart.querySelector(".analytics-breakdown")!;
  assert.match(previewText(breakdown), /Lane values are unavailable.*Semon reports totals for the selected reporting period/);
  const lane = previewNodes(breakdown).find(({ dataset }) => dataset.lane);
  assert(lane, "Real Semon window attribution supplies a drill");
  assert.equal(lane.dataset.lane, "release");
  const inspected = chart.dataset.selected;
  lane.events.get("click")?.();
  assert.match(previewText(breakdown), /Semon reporting period \(UTC\).*2026-12-03T00:00:00Z to 2026-12-03T15:20:30Z \(end excluded\) · As of 2026-12-03T15:20:30Z.*Recorded spend \$4\.00/);
  assert.match(previewText(breakdown), /Prior lane spend is unavailable/);
  previewNodes(breakdown).find(({ textContent }) => textContent === "Back to chart")?.events.get("click")?.();
  assert.equal(selector.value, "Lane");
  assert.equal(chart.dataset.selected, inspected);
  assert.equal(previewNodes(breakdown).find(({ dataset }) => dataset.lane)?.getAttribute("aria-current"), "true");
  assertNoCostJargon(panel);
});

test("Analytics Cost presents the selected cache estimate and its provenance separately from exact spend", async (t) => {
  const raw = semonSpendCacheCohortFixture();
  const now = raw.generated_at_utc;
  const { store, responseFor, globals } = analyticsFixture(t, now);
  const { from, countedThrough } = store.readFactoryMetricsForRange({ range: "today" });
  const todayWindow = { ...raw.window, start: from, end: countedThrough, as_of: countedThrough };
  const today = parseSemonSpendV2({ ...raw, window: todayWindow });
  const direct = raw.window.cache_estimation[0]!;
  const { historical_error: _historical, ...donor } = direct;
  const sameFamily = { ...donor, model: "claude-opus-4-5", basis: "same_family", cache_estimated_usd: 0 };
  const week = parseSemonSpendV2({ ...raw, window: {
    ...raw.window, range: "7d", granularity: "day", from_date: "2026-11-27",
    current: { ...raw.window.current, cache_estimated_usd: 0 }, cache_estimation: [sameFamily],
  } });
  const below = parseSemonSpendV2({ ...raw, window: { ...todayWindow, cache_estimation: [
    { ...direct, historical_error: { ...direct.historical_error, observed_signed_pct: -20.7 } },
  ] } });
  const legacy = semonSpendV2Fixture(now);
  const legacyWeek = parseSemonSpendV2({ ...legacy, window: {
    ...legacy.window, current: { ...legacy.window.current,
      exact_usd: 0, metered_exact_usd: 0, metered_exact_plus_proxy_usd: 0, exact_plus_proxy_usd: 0,
      antigravity_list_usd: 0, priced_steps: 0,
      cache_unknown_usd_range: [0.2, 8], cache_unknown_tokens: 8, cache_unknown_steps: 1 },
  } });
  const lane = store.createLane({ slug: "ship", name: "Ship" });
  store.setGoal({ laneId: lane.id, statement: "Release", metricName: "Releases", metricTarget: 1, weekStart: "2026-11-30" });
  store.completeGoal(lane.id, { metricCurrent: 1 });
  for (const [range, report, point, basis, history] of [
    ["today", today, "$0.43", "direct_model", "20.7% above recorded cost"],
    ["today", below, "$0.43", "direct_model", "20.7% below recorded cost"],
    ["7d", week, "$0.00", "same_family", null],
    ["7d", legacyWeek, null, undefined, null],
  ] as const) {
    const bundle = { today: range === "today" ? report : today, requested: report };
    const summary = store.readAnalyticsSummary({ range }, now, bundle);
    assert.equal(summary.cost.cacheEstimate?.cohorts[0]?.basis, basis);
    assert.equal(summary.cost.digest?.cacheEstimation?.today.usd, 0.432110874255);
    assert.equal(summary.cost.digest?.cacheEstimation?.prev_7d.cohorts[0]?.model, "claude-opus-5-5");
    assert.equal(summary.spend.costPerGoalDone, range === "today" ? 5 : null);
    const browser = await previewFunctions(true, (path) => {
      const url = new URL(path, "https://ostrom.invalid");
      const options = Object.fromEntries(url.searchParams);
      if (url.pathname === "/v1/factory") return projectFactorySpend(store.readFactoryMetricsForRange(options), bundle);
      if (url.pathname === "/v1/analytics/summary") return store.readAnalyticsSummary(options, now, bundle);
      return responseFor(path);
    }, { hash: `#analytics/cost?range=${range}`, timeZone: "UTC", globals, mobile: true });
    await browserTurn();
    const panel = analyticsPanelsOf(browser.element("view"))[1]!;
    const headline = panel.querySelectorAll(".kpi-cell").find(({ dataset }) => dataset.drillTarget === "spend")!;
    assert.equal(headline.querySelector(".kpi-val")?.textContent, point ? "$4.00" : "Unavailable");
    if (point) assert(previewText(headline).includes(`${point} estimated (cache split from backtest)`));
    else {
      assert.match(previewText(headline), /Pricing incomplete/);
      assert.doesNotMatch(previewText(headline), /estimated/);
    }
    assert.doesNotMatch(previewText(headline), /cache range|20\.7%/);
    const details = panel.querySelector(".cache-estimate-details")!;
    assert.equal(details.tag, "details");
    assert.equal(details.querySelector("summary")?.textContent, "Cache estimate details");
    const text = previewText(details);
    assert.match(text, /\$0\.20–\$8\.00 cache range/);
    if (basis) assert.match(text, /Donor claude-opus-5-5.*Training window 2026-12-02 to 2026-12-09 UTC.*1,000,000.*tokens estimated/);
    if (history) assert(text.includes(`Historical backtest sample · ${history} · 2026-12-02 to 2026-12-06 UTC`));
    else assert.doesNotMatch(text, /Historical backtest sample|20\.7%/);
    assert.doesNotMatch(text, /±/);
  }
});

test("Analytics Today Cost renders local fractional hours and classified spend in the headline, lane and model rows", async (t) => {
  const now = "2026-12-04T12:00:00Z";
  const timeZone = "Asia/Kolkata";
  const { store, responseFor, globals } = analyticsFixture(t, now);
  store.createLane({ slug: "api-lane", name: "API lane" });
  store.createLane({ slug: "plan-lane", name: "Plan lane" });
  const tz = store.readFactoryMetricsForRange({ range: "today", tz: timeZone }).timeZone;
  const raw = semonSpendV2Fixture(now, { range: "today", granularity: "hour", tz });
  const metered = { ...raw.window.current, metered_exact_plus_proxy_usd: 6, exact_plus_proxy_usd: 6,
    antigravity_list_usd: 0, unpriced_steps: 0, unpriced_tokens: 0, cache_unknown_steps: 1, cache_unknown_tokens: 8,
    cache_unknown_usd_range: [1, 3] };
  const plan = { ...raw.window.prior_comparable, exact_usd: 0, metered_exact_usd: 0, metered_exact_plus_proxy_usd: 0,
    exact_plus_proxy_usd: 2, antigravity_list_usd: 2, usd_est: 7 };
  const report = parseSemonSpendV2({ ...raw, billing_headline: { ...raw.billing_headline,
    subscription_list_equivalent: [{ route: "antigravity", label: "Antigravity", kind: "point",
      today_usd: 7, prev_7d_daily_avg_usd: null }],
  }, window: { ...raw.window,
    current: { ...metered, antigravity_list_usd: 2, exact_plus_proxy_usd: 8 },
    by_scope: [
      { ...raw.window.by_scope[0]!, ...metered, lane: "api-lane" },
      { ...raw.window.by_scope[0]!, ...plan, lane: "plan-lane" },
    ],
    by_harness_model: [
      { ...raw.window.by_harness_model[0]!, ...metered, cache_unknown: true },
      { ...raw.window.by_harness_model[0]!, ...plan, harness: "antigravity", model: "gemini-4-carbon" },
    ],
    buckets: [{ ...raw.window.buckets[0]!, bucket: "2026-12-04T17:00+05:30", metered_exact_plus_proxy_usd: 6, partial: true }],
  } });
  const bundle = { today: report, requested: report };
  const browser = await previewFunctions(true, (path) => {
    const url = new URL(path, "https://ostrom.invalid");
    const options = Object.fromEntries(url.searchParams);
    if (url.pathname === "/v1/factory") return projectFactorySpend(store.readFactoryMetricsForRange(options), bundle);
    if (url.pathname === "/v1/analytics/summary") return store.readAnalyticsSummary(options, now, bundle);
    return responseFor(path);
  }, { hash: "#analytics/cost?range=today", globals, timeZone, mobile: true });
  await browserTurn();
  const panel = analyticsPanelsOf(browser.element("view"))[1]!;
  const headline = panel.querySelector(".kpi-cell")!;
  assert.equal(headline.querySelector(".kpi-val")?.textContent, "$4.00");
  assert.equal(headline.querySelector(".comparison-badge"), undefined);
  assert.match(previewText(headline), /Pricing incomplete · Exact subtotal · \$2\.00 known-cache proxy · \$2\.00 plan list estimate/);
  assert.doesNotMatch(previewText(headline), /cache range|estimated \(cache split/);
  const cache = panel.querySelector(".cache-estimate-details");
  assert.equal(cache?.tag, "details");
  assert.equal(cache?.querySelector("summary")?.textContent, "Cache estimate details");
  assert.match(previewText(cache!), /\$1\.00–\$3\.00 cache range/);
  const drivers = (title: string) => panel.querySelectorAll(".band").find((card) => card.querySelector("h2")?.textContent === title)!
    .querySelectorAll(".today-spend-row").map(previewText);
  assert.match(drivers("Spend by Lane")[0]!, /api-lane \$4\.00.*\$2\.00 known-cache proxy/);
  assert.match(drivers("Spend by Lane")[1]!, /plan-lane Unavailable.*\$2\.00 plan list estimate/);
  assert.match(drivers("Top Models")[0]!, /example-model · codex \$4\.00.*Pricing incomplete/);
  const model = panel.querySelectorAll(".today-spend-row").find((row) => previewText(row).startsWith("example-model · codex"))!;
  assert.equal(model.querySelector("summary")?.textContent, "Cache range");
  assert.match(previewText(model.querySelector("details")!), /\$1\.00–\$3\.00 cache range/);
  assert.match(drivers("Top Models")[1]!, /gemini-4-carbon · antigravity Unavailable.*\$7\.00 plan list estimate/);
  const chart = panel.querySelectorAll(".analytics-multiple").find(({ dataset }) => dataset.metric === "pricedUsd")!;
  const hit = chart.querySelectorAll("rect").filter(({ attrs }) => attrs.get("class") === "analytics-hit").at(-2);
  hit?.events.get("click")?.();
  assert.match(previewText(chart.querySelector(".analytics-readout")!), /17:00–18:00 · \$6\.00.*In progress/);
  assert.match(previewText(panel.querySelector(".analytics-scrub-full")!), /Inspecting 2026-12-04 17:00/);
});

test("Analytics Today Cost keeps both Lord Howe fall-back intervals in the chart", async (t) => {
  const now = "2026-04-04T15:45:00Z";
  const timeZone = "Australia/Lord_Howe";
  const { store, responseFor, globals } = analyticsFixture(t, now);
  const raw = semonSpendV2Fixture(now, { range: "today", granularity: "hour", tz: timeZone, windowDay: "2026-04-05" });
  const amount = (usd: number) => ({ ...raw.window.prior_comparable, exact_usd: usd, metered_exact_usd: usd,
    metered_exact_plus_proxy_usd: usd, exact_plus_proxy_usd: usd, antigravity_list_usd: 0 });
  const report = parseSemonSpendV2({ ...raw, window: { ...raw.window, current: amount(6), buckets: [
    { ...amount(0), bucket: "2026-04-05T01:00+11:00", partial: false },
    { ...amount(4), bucket: "2026-04-05T01:00+10:30", partial: false },
    { ...amount(2), bucket: "2026-04-05T02:00+10:30", partial: true },
  ] }, buckets: { ...raw.buckets, hourly_48h: [
    { ...amount(3), bucket: "2026-04-03T14" },
    { ...amount(9), bucket: "2026-04-03T15" },
    { ...amount(0), bucket: "2026-04-04T14" },
  ] } });
  const bundle = { today: report, requested: report };
  const factory = projectFactorySpend(store.readFactoryMetricsForRange({ range: "today", tz: timeZone }), bundle);
  assert.deepEqual(factory.spendSeries?.filter(({ pricedUsd }) => pricedUsd !== null)
    .map(({ spendInterval, pricedUsd, partial }) => [spendInterval?.from, pricedUsd, partial]), [
    [undefined, 0, false], ["2026-04-04T15:00:00.000Z", 4, false], ["2026-04-04T15:30:00.000Z", 2, true],
  ]);
  assert.equal(factory.spend.bucketsWithSpend, 3);
  const browser = await previewFunctions(true, (path) => {
    const url = new URL(path, "https://ostrom.invalid");
    if (url.pathname === "/v1/factory") return factory;
    if (url.pathname === "/v1/analytics/summary") return store.readAnalyticsSummary(Object.fromEntries(url.searchParams), now, bundle);
    return responseFor(path);
  }, { hash: "#analytics/cost?range=today", globals, timeZone, mobile: true });
  await browserTurn();
  const panel = analyticsPanelsOf(browser.element("view"))[1]!;
  const chart = panel.querySelectorAll(".analytics-multiple").find(({ dataset }) => dataset.metric === "pricedUsd")!;
  const hits = chart.querySelectorAll("rect").filter(({ attrs }) => attrs.get("class") === "analytics-hit");
  const readout = () => previewText(chart.querySelector(".analytics-readout")!);
  hits.at(-3)?.events.get("click")?.();
  assert.match(readout(), /\$0\.00.*vs \$3\.00/);
  hits.at(-2)?.events.get("click")?.();
  assert.equal(chart.dataset.selected, "2026-04-04T15:00:00.000Z");
  assert.equal(readout(), "01:30–02:00 · $4.00");
  hits.at(-1)?.events.get("click")?.();
  assert.equal(chart.dataset.selected, "2026-04-04T15:30:00.000Z");
  assert.match(readout(), /^02:00–03:00 · \$2\.00.*In progress/);
  assert.equal(chart.querySelectorAll("rect").filter(({ attrs }) =>
    attrs.get("fill") === "transparent" && attrs.get("stroke") === "var(--trend-spend)").length, 1);
});

test("Analytics Cost uses local Today buckets and preserves historical custom ranges", async () => {
  const fixture = operationsFixture();
  const now = Date.parse("2026-12-03T09:00:00Z");
  class FixedDate extends Date { static override now() { return now; } }
  const baseFactory = Object(fixture.responseFor("/v1/factory?range=7d")) as Record<string, any>;
  // Older cached responses derive Today from buckets when no explicit Today total is present.
  delete baseFactory.todayPricedUsd;
  delete baseFactory.todayTimeZone;
  delete baseFactory.todaySpendDate;
  const daily = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(Date.parse("2026-11-27T00:00:00Z") + index * 86_400_000).toISOString().slice(0, 10);
    return { ...baseFactory.series[0], bucket: day, label: day.slice(5), partial: false,
      pricedUsd: index + 1, pricedSteps: 1, unpricedSteps: 0, costPerGoalDone: null, costPerMergedPr: null };
  });
  const hourly = [
    { ...daily[0], bucket: "2026-12-02T15", pricedUsd: 100 },
    { ...daily[0], bucket: "2026-12-02T16", pricedUsd: 2 },
    { ...daily[0], bucket: "2026-12-03T08", pricedUsd: 3 },
    { ...daily[0], bucket: "2026-12-03T09", pricedUsd: null, spendObservedAt: null, partial: true },
    { ...daily[0], bucket: "2026-12-03T10", pricedUsd: 0, spendObservedAt: "2026-12-03T08:54:00Z", partial: true },
  ];
  const historical = ["2026-12-01", "2026-12-02"].map((bucket, index) => ({ ...daily[index], bucket, pricedUsd: 10 }));
  const responseFor = (path: string) => {
    if (path.startsWith("/v1/factory?")) {
      const query = new URLSearchParams(path.split("?")[1]);
      const range = query.get("range");
      if (range === "24h" || range === "today") return { ...baseFactory, range, granularity: "hour", timeZone: "Asia/Shanghai",
        spendTimeZone: "Asia/Shanghai", series: hourly, spendSeries: undefined,
        spend: { ...baseFactory.spend, pricedUsd: 5, observedAt: "2026-12-03T09:00:00Z" } };
      if (query.get("from")) return { ...baseFactory, range: "custom", granularity: "day", series: historical,
        spendSeries: undefined, spend: { ...baseFactory.spend, pricedUsd: 20 } };
      return { ...baseFactory, range: "7d", granularity: "day", series: daily, spendSeries: undefined,
        spend: { ...baseFactory.spend, pricedUsd: 28 } };
    }
    if (path === "/v1/analytics/summary" || path.startsWith("/v1/analytics/summary?")) {
      const summary = Object(fixture.responseFor("/v1/analytics/summary")) as Record<string, any>;
      return { ...summary, cost: { todayCompare: { currentUsd: 10, priorUsd: 20, mode: "same_time_yesterday" }, digest: { byLane: [], byModel: [], byRoute: [], pricingCoverage: { pricedPct: 100, exactPct: 46.3 }, eodProjection: { exactProjectedUsd: 1234.56 } } } };
    }
    if (path === "/v1/dashboard" || path.startsWith("/v1/dashboard?")) {
      const dashboard = Object(fixture.responseFor(path));
      return { ...dashboard, spend: { ...dashboard.spend, observedAt: "2026-12-03T09:00:00Z" } };
    }
    return fixture.responseFor(path);
  };
  const browser = await previewFunctions(true, responseFor, { hash: "#analytics", globals: { Date: FixedDate } });
  await browserTurn();
  const view = browser.element("view");
  analyticsTabsOf(view)[1]?.events.get("click")?.();
  const spend = analyticsPanelsOf(view)[1]!;
  const totals = () => spend.querySelectorAll(".kpi-cell").slice(0, 2).map((cell) => cell.querySelector(".kpi-val")?.textContent);
  assert.deepEqual(totals(), ["$28.00", "$7.00"]);
  assertNoCostJargon(spend);
  assert.equal(spend.querySelector(".cost-zone")?.textContent, "UTC");
  assert.doesNotMatch(previewText(spend), /\$1,234\.56/);
  const rangeButtons = view.querySelector(".seg")?.querySelectorAll("button") ?? [];
  rangeButtons.find(({ textContent }) => textContent === "24h")?.events.get("click")?.();
  await browserTurn();
  assert.equal(totals()[0], "$5.00");
  assert.match(previewText(spend), /Hourly spend/);
  assert.equal(spend.querySelector(".cost-zone")?.textContent, "Asia/Shanghai");
  const spendChart = spend.querySelectorAll(".analytics-multiple").find(({ dataset }) => dataset.metric === "pricedUsd")!;
  const partialHit = spendChart.querySelectorAll("rect").filter(({ attrs }) => attrs.get("class") === "analytics-hit").at(-1);
  partialHit?.events.get("click")?.();
  assert.match(previewText(spendChart.querySelector(".analytics-readout")!), /18:00–19:00 · \$0.00.*In progress · excluded from comparison/);
  const unpricedHit = spendChart.querySelectorAll("rect").filter(({ attrs }) => attrs.get("class") === "analytics-hit").at(-2);
  unpricedHit?.events.get("click")?.();
  const unpriced = previewText(spendChart.querySelector(".analytics-readout")!);
  assert.match(unpriced, /17:00–18:00 · Unavailable.*In progress/);
  assert.doesNotMatch(unpriced, /synced/);
  assert(spendChart.querySelector("pattern"));
  rangeButtons.find(({ textContent }) => textContent === "Today")?.events.get("click")?.();
  await browserTurn();
  assert.match(previewText(spend), /Hourly spend/);
  assert.deepEqual(totals(), ["$5.00"]);
  assertNoCostJargon(spend);
  rangeButtons.find(({ textContent }) => textContent === "Custom")?.events.get("click")?.();
  await browserTurn();
  const form = view.querySelector(".custom-bar");
  const dates = form?.querySelectorAll("input");
  assert(dates?.length === 2);
  dates[0]!.value = "2026-12-01";
  dates[1]!.value = "2026-12-02";
  Reflect.apply(form!.events.get("submit")!, null, [{ preventDefault() {} }]);
  await browserTurn();
  assert.equal(totals()[0], "$20.00");
  assert.equal(spend.querySelectorAll(".kpi-cell")[0]?.querySelector(".pill"), undefined);
  assert(!previewText(spend.querySelectorAll(".kpi-cell")[0]!).includes("vs same time yesterday"));
  assert.equal(spend.querySelector(".cost-zone")?.textContent, "UTC");
  assertNoCostJargon(spend);
});

test("Today Cost keeps measured zero and compares only matching totals", async (t) => {
  const fixture = analyticsFixture(t, "2026-12-03T17:00:00Z");
  for (const { todayObservedAt, observedAt, completeDays, summarySpend, mergedPrs } of [
    { todayObservedAt: "2026-12-03T10:00:00Z", observedAt: "2026-12-03T10:15:00Z", completeDays: 0, summarySpend: 0, mergedPrs: 1 },
    { todayObservedAt: "2026-12-03T16:45:00Z", observedAt: "2026-12-03T16:50:00Z", completeDays: 0, summarySpend: 0, mergedPrs: 0 },
    { todayObservedAt: "2026-12-03T16:45:00Z", observedAt: "2026-12-03T16:50:00Z", completeDays: 1, summarySpend: 61.68, mergedPrs: 1 },
    { todayObservedAt: "2026-12-03T10:00:00Z", observedAt: "2026-12-03T16:50:00Z", completeDays: 0, summarySpend: 0, mergedPrs: undefined },
  ]) {
    const browser = await previewFunctions(true, (path) => {
      const result = fixture.responseFor(path);
      if (path.startsWith("/v1/factory?")) {
        const factory = Object(result);
        return { ...factory, todayPricedUsd: 0, todaySpendDate: "2026-12-04", todayTimeZone: "Asia/Shanghai",
          spend: { ...factory.spend, rollupPaused: false, todayObservedAt, observedAt,
            pricedUsd: 0, completedGoals: 1, mergedPrs, costPerGoalDone: 0, costPerMergedPr: 0 } };
      }
      if (/^\/v1\/dashboard(?:\?|$)/.test(path)) {
        return { ...Object(result), spend: { ...Object(result).spend, observedAt: "2026-12-03T16:55:00Z" } };
      }
      if (path.startsWith("/v1/analytics/summary")) {
        const summary = result as AnalyticsSummary;
        return { ...summary, cost: { ...summary.cost, todayCompare: { currentUsd: 61.68, priorUsd: 0, mode: "same_time_yesterday" },
          completeDelta: { completeDays, pricedUsd: summarySpend, priorPricedUsd: 10, costPerGoalDone: 0,
            priorCostPerGoalDone: 5, costPerMergedPr: 0, priorCostPerMergedPr: 5 } } };
      }
      return result;
    }, { hash: "#analytics/cost?range=today", mobile: true, timeZone: "Asia/Shanghai", globals: fixture.globals });
    await browserTurn();
    const panel = analyticsPanelsOf(browser.element("view"))[1]!;
    const spend = panel.querySelector(".kpi-grid")!.children.slice(0, 4);
    assert.deepEqual(spend.map((card) => card.querySelector(".kpi-lbl")?.textContent),
      ["Today's spend", "Spend ÷ goals finished", ...(mergedPrs ? ["Spend ÷ PRs merged"] : [])]);
    assert(spend.every((card) => card.querySelector(".kpi-val")?.textContent === "$0.00"));
    assert.deepEqual(spend[1]?.querySelectorAll(".kpi-foot").map(({ textContent }) => textContent),
      ["1 goal", "Window spend ÷ goals finished (not per-output cost)."]);
    if (mergedPrs) assert.deepEqual(spend[2]?.querySelectorAll(".kpi-foot").map(({ textContent }) => textContent),
      ["1 merged PR", "Window spend ÷ PRs merged (not per-output cost)."]);
    else assert.match(previewText(panel), mergedPrs === 0 ? /unavailable — 0 merged PRs/ : /unavailable — Merge count unavailable/);
    assert(spend.every((card) => !card.querySelector(".pill")));
    assert.doesNotMatch(spend.map(previewText).join(" "), /as of|UTC|Asia\//i);
  }
});

test("Shanghai Cost keeps prior comparisons on their measured windows", async (t) => {
  const now = "2026-12-03T09:00:00.000Z";
  const { store, responseFor, globals } = analyticsFixture(t, now);
  const goalLane = store.createLane({ slug: "analytics-cost-goals", name: "Analytics Cost Goals" });
  for (const [weekStart, completedAt] of [["2026-11-16", "2026-11-21T12:00:00.000Z"], ["2026-11-23", "2026-11-28T12:00:00.000Z"]] as const) {
    const goal = store.setGoal({ laneId: goalLane.id, weekStart, statement: `Complete goal ${weekStart}`, metricName: "Goals", metricTarget: 1 });
    store.completeGoal(goalLane.id, { weekStart });
    (store as unknown as { db: { prepare(sql: string): { run(...values: string[]): void } } }).db
      .prepare("UPDATE goal SET completed_at = ? WHERE id = ?").run(completedAt, goal.id);
  }
  const bucket = (key: string, granularity: "hour" | "day", pricedUsd: number, pricedSteps = 1, unpricedSteps = 0): SpendBucketRollup => ({
    granularity, bucket: key, source: "semon", pricedSteps, unpricedSteps, pricedUsd, observedAt: now,
  });
  const rollup = { scopeKind: "team", scopeId: null, period: "daily", source: "semon", since: "2026-12-03T00:00:00Z", until: now,
    observedAt: now, sessionCount: 1, unpricedCount: 0, incompleteCount: 0, usdEst: 9, sourceReportedUsd: null,
    billedUsd: null, coverage: "partial", snapshotId: null, asOf: null } as const;
  store.upsertSpendRollup({ ...rollup, buckets: [
    bucket("2026-11-21", "day", 20, 1, 1), bucket("2026-11-28", "day", 12, 3, 1), bucket("2026-12-03", "day", 9),
    ...Array.from({ length: 9 }, (_, hour) => [bucket(`2026-12-03T0${hour}`, "hour", 1), bucket(`2026-12-02T0${hour}`, "hour", 2)]).flat(),
  ] });
  const digest = semonDigestCost("2026-12-03", now);
  store.recordSemonDigestCost({ ...digest, pricing_coverage: { ...digest.pricing_coverage, priced_pct: 79.96, prev_7d_priced_pct: 80 } });
  let useDigest = true;
  const browser = await previewFunctions(true, (path) => {
    const result = responseFor(path);
    if (useDigest || !path.startsWith("/v1/analytics/summary")) return result;
    const summary = result as AnalyticsSummary;
    return { ...summary, cost: { ...summary.cost, digest: null } };
  }, { hash: "#analytics/cost", mobile: true, timeZone: "Asia/Shanghai", globals });
  await browserTurn();
  const cost = analyticsPanelsOf(browser.element("view"))[1];
  assert(cost && !cost.hidden);
  const kpis = () => cost.querySelector(".kpi-grid")!.children;
  const badges = () => kpis().flatMap((cell) => cell.querySelectorAll(".pill"));
  assert.deepEqual(kpis().map((cell) => cell.querySelector(".kpi-lbl")?.textContent),
    ["Spend", "Today's spend", "Spend ÷ goals finished", "Spend ÷ PRs merged"]);
  const goalRatioChart = cost.querySelectorAll(".analytics-multiple").find(({ dataset }) => dataset.metric === "costPerGoalDone");
  assert.equal(goalRatioChart?.querySelector("h2")?.textContent, "Spend ÷ goals finished");
  assert.match(previewText(goalRatioChart!), /Window spend ÷ goals finished \(not per-output cost\)\./);
  assert.deepEqual(badges(), []);
  const topbar = browser.element("analytics-topbar-controls");
  assert.equal(browser.element("snapshot-age").textContent, "2 data sources are delayed");
  assert.equal(browser.element("snapshot-age").dataset.state, "stale");
  assert.equal(topbar.querySelector(".analytics-range-btn")?.children[0]?.textContent, "7d · UTC");
  const scrub = cost.querySelector(".analytics-scrub-full");
  assert.match(scrub?.textContent ?? "", /^Inspecting \d{4}-\d{2}-\d{2}$/);
  const compare = topbar.querySelectorAll("button").find((item) => item.getAttribute("role") === "menuitemcheckbox");
  assert(compare);
  compare.events.get("click")?.();
  assert.equal(compare.getAttribute("aria-checked"), "false");
  assert.deepEqual(badges(), []);
  compare.events.get("click")?.();
  assert.equal(compare.getAttribute("aria-checked"), "true");
  useDigest = false;
  store.upsertSpendRollup({ ...rollup, buckets: [bucket("2026-11-21", "day", 0, 1, 1)] });
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.deepEqual(badges(), []);
});

test("Home alert spacing and the snapshot link support freshness drills and keyboard Back", async () => {
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /\.pulse-problems \{[^}]*gap: 4px; margin-top: 4px/);

  const fixture = operationsFixture();
  const now = Date.parse("2026-12-01T09:00:00Z");
  class FixedDate extends Date {
    static override now() { return now; }
  }
  let stale = true;
  const key = "semon:codex";
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/dashboard") {
      const source: SourceFreshness = { key, source: "Semon · Codex", group: "semon",
        lastSuccessAt: new Date(now - (stale ? 180 : 1) * 60_000).toISOString(), stale, error: null,
        status: stale ? "stale" : "fresh", cause: null };
      return { ...Object(fixture.responseFor(path)), sourceFreshness: [source] };
    }
    if (path === "/v1/health/summary" || path.startsWith("/v1/factory?")) {
      return { ...Object(fixture.responseFor(path)), sourceFreshness: [] };
    }
    return fixture.responseFor(path);
  }, { hash: "#home", mobile: true, globals: { Date: FixedDate } });
  await browserTurn();

  const chip = browser.element("snapshot-age");
  const back = browser.element("back-btn");
  const targetNode = (target: string) => previewNodes(browser.element("view")).find(({ dataset }) => dataset.drillTarget === target);
  for (const target of ["freshness"]) {
    const hash = `#system?tab=hosts&target=${encodeURIComponent(target)}`;
    assert.equal(chip.textContent, "1 data source is delayed");
    assert.equal(chip.getAttribute("href"), hash);
    browser.fireDocument("keydown", { key: "Tab" });
    browser.click(chip);
    await browserTurn();
    assert.equal(browser.hash, hash);
    assert.equal(back.hidden, false);
    assert.equal(back.getAttribute("aria-label"), "Back to Home");
    assert.equal(targetNode(target)?.dataset.drillHighlight, "true");
    assert.equal(browser.focused, targetNode(target));
    assert.equal(chip.getAttribute("href"), hash);
    browser.click(chip);
    assert.equal(browser.focused, targetNode(target), "Keyboard activation on the same route lands focus again");
    assert.equal(targetNode("freshness")?.querySelector("h2")?.textContent, "Source Freshness");
    assert.match(previewText(targetNode(`source:${key}`)!), /Codex 3h old/);
    stale = false;
    back.events.get("click")?.();
    await browserTurn();
    assert.equal(browser.hash, "#home");
    assert.equal(chip.textContent, "");
  }
});

test("the freshness sheet lists all sources, guards invalid ages and shows current age and errors", async () => {
  const fixture = operationsFixture();
  let now = Date.parse("2026-12-01T09:00:00Z");
  class FixedDate extends Date {
    static override now() { return now; }
  }
  const outageAt = "2026-12-01T08:59:00.000Z";
  const sourceFreshness: SourceFreshness[] = [
    { key: "goals", source: "Lane goals", group: "goals", lastSuccessAt: "2026-12-01T08:58:00.000Z", stale: false, error: null, status: "fresh", cause: null },
    { key: "t3:alpha", source: "T3 · Host alpha", group: "t3", lastSuccessAt: null, stale: false, error: null, status: "fresh", cause: null },
    { key: "semon:kiro", source: "Semon · Kiro", group: "semon", lastSuccessAt: "invalid", stale: false, error: null, status: "fresh", cause: null },
    { key: "adoption", source: "Adoption", group: "adoption", lastSuccessAt: "", stale: false, error: null, status: "fresh", cause: null },
    { key: "github:prs", source: "GitHub PRs", group: "github", lastSuccessAt: outageAt, stale: true, error: "<fixture failure>", status: "error", cause: "<fixture failure>" },
  ];
  const browser = await previewFunctions(true,
    (path) => path === "/v1/health/summary" ? { ...fixture.health, sourceFreshness } : fixture.responseFor(path),
    { hash: "#system", globals: { Date: FixedDate } });
  await browserTurn();
  const age = browser.element("snapshot-age");
  assert.equal(age.textContent, "4 data sources are delayed");
  const sheet = browser.element("freshness-sheet");
  const list = browser.element("freshness-sources");
  assert.equal(age.getAttribute("href"), "#system?tab=hosts&target=freshness");
  const trigger = browser.element("analytics-topbar-view").querySelector(".analytics-info-btn")!;
  assert.equal(trigger.getAttribute("aria-label"), "Source freshness");
  let focused = false;
  trigger.focus = () => { focused = true; };
  trigger.events.get("click")?.();
  assert.equal(sheet.open, true);
  assert.equal(focused, false, "pointer activation needs no explicit trigger focus");
  assert.deepEqual(list.children.map((row) => previewText(row)), [
    "T3 · Host alpha Missing cause unknown — Ostrom investigating",
    "Semon · Kiro Missing cause unknown — Semon investigating",
    "Adoption Missing cause unknown — Ostrom investigating",
    "GitHub PRs Error · <fixture failure> Updated 1m ago · 2026-12-01 08:59 UTC",
    "Lane goals Updated 2m ago · 2026-12-01 08:58 UTC",
  ]);
  assert.equal(list.children[3]?.querySelector("time")?.attrs.get("datetime"), outageAt);
  now += 60_000;
  browser.timers.get(1000)?.();
  assert.match(previewText(list.children[3]!), /2m ago/);
  browser.element("freshness-close").events.get("click")?.();
  assert.equal(sheet.open, false);
  browser.fireDocument("keydown", { key: "Tab" });
  trigger.events.get("click")?.();
  assert.equal(focused, true, "keyboard activation restores focus through the native dialog");
  browser.element("freshness-close").events.get("click")?.();
  browser.fireDocument("touchstart", {});
  focused = false;
  trigger.events.get("click")?.();
  assert.equal(focused, false, "touch switches the page back to pointer input");
  Reflect.apply(sheet.events.get("pointerdown")!, null, [{ target: sheet }]);
  Reflect.apply(sheet.events.get("click")!, null, [{ target: sheet }]);
  assert.equal(sheet.open, false);
});

test("the mobile snapshot summarizes delayed sources and keeps their names in System details", async () => {
  const fixture = operationsFixture();
  let now = Date.parse("2026-12-01T09:00:00Z");
  class FixedDate extends Date {
    static override now() { return now; }
  }
  const sourceFreshness: SourceFreshness[] = [
    { key: "adoption", source: "Adoption", group: "adoption", lastSuccessAt: "2026-12-01T05:00:00Z", stale: true, error: null, status: "stale", cause: null },
    { key: "semon:codex", source: "Semon · Codex", group: "semon", lastSuccessAt: "2026-12-01T03:00:00Z", stale: true, error: null, status: "stale", cause: null },
    { key: "semon:kiro", source: "Semon · Kiro", group: "semon", lastSuccessAt: "2026-12-01T05:00:00Z", stale: true, error: null, status: "stale", cause: null },
    { key: "github:prs", source: "GitHub PRs", group: "github", lastSuccessAt: "2026-12-01T06:00:00Z", stale: true, error: null, status: "stale", cause: null },
  ];
  const navigator = { platform: "", onLine: true };
  const browser = await previewFunctions(true,
    (path) => path === "/v1/health/summary" ? { ...fixture.health, sourceFreshness } : fixture.responseFor(path),
    { hash: "#system", mobile: true, globals: { Date: FixedDate, navigator } });
  await browserTurn();
  const age = browser.element("snapshot-age");
  assert.equal(age.textContent, "3 data sources are delayed");
  now += 60 * 60_000;
  browser.timers.get(1000)?.();
  assert.equal(age.textContent, "3 data sources are delayed");
  assert.equal(age.getAttribute("href"), "#system?tab=hosts&target=freshness");
  browser.element("analytics-topbar-view").querySelector(".analytics-info-btn")?.events.get("click")?.();
  assert.equal(browser.element("freshness-sheet").open, true);
  const freshnessRows = browser.element("freshness-sources").children;
  assert.match(previewText(freshnessRows.find((row) => previewText(row).startsWith("Semon · Codex"))!),
    /Codex 7h old/);
  assert.match(previewText(freshnessRows.find((row) => previewText(row).startsWith("Adoption"))!), /Updated 5h ago/);
});

test("first-load skeletons show only without a snapshot and never outlive an error", async () => {
  const fixture = operationsFixture();
  let failing = false;
  const pending = await previewFunctions(true, hang, { hash: "#system" });
  await browserTurn();
  assert.equal(hasSkeleton(pending.element("view")), true);
  const skeleton = previewNodes(pending.element("view")).find(({ className }) => /\bskel\b/.test(className));
  assert.equal(skeleton?.attrs.get("role"), "status");

  const failed = await previewFunctions(true, () => { throw new Error("Down"); }, { hash: "#system" });
  await browserTurn();
  assert.equal(hasSkeleton(failed.element("view")), false);
  assert.match(previewText(failed.element("view")), /Unavailable offline/);

  // With data on screen, a failed refresh keeps it and shows a calm notice instead of an alarm.
  const browser = await previewFunctions(true, (path) => {
    if (failing) throw new Error("Down");
    return fixture.responseFor(path);
  }, { hash: "#system" });
  await browserTurn();
  failing = true;
  browser.timers.get(30_000)?.();
  await browserTurn();
  assert.match(previewText(browser.element("view")), /Hosts/);
  assert.equal(hasSkeleton(browser.element("view")), false);
  assert.equal(browser.element("snapshot-banner").hidden, false);
  assert.match(browser.element("snapshot-banner").textContent, /^Offline · data from/);
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.skel-bar \{ animation: none/);
});

test("Settings shows its observed SLO, probe freshness and running build", async () => {
  let now = Date.parse("2026-12-03T08:00:00Z");
  class FixedDate extends Date {
    static override now() { return now; }
  }
  const sha = "07a13fb" + "a".repeat(33);
  const latest = { ts: "2026-12-03T07:54:00Z", ok: true, latencyMs: 14 };
  const window = { uptimePct: 99.9 };
  let observedHours = 4;
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/m4/hosts") return { hosts: [] };
    if (path === "/v1/health/summary") return {
      availability: { latest, observedHours, targetPct: 99.5, window24h: window, window7d: window, window30d: window },
      build: { sha, shortSha: sha.slice(0, 7), committedAt: "2026-12-03T07:00:00Z" },
    };
    return [];
  }, { hash: "#settings", mobile: true, globals: { Date: FixedDate } });
  await browserTurn();
  const view = browser.element("view");
  assert.match(previewText(view), /Availability & Version Healthy/);
  assert(previewNodes(view).some(({ href }) => href === "#settings/health"));
  browser.navigate("#settings/health");
  await browserTurn();
  assert.match(previewText(view), /Availability \(SLO\) Collecting · 4h observed 99\.5% target 24h 99\.9% 7d 99\.9% 30d 99\.9% Probe passed · 14 ms/);
  assert.match(previewText(view), /Version 07a13fb · Dec 3/);
  assert.equal(previewNodes(view).find((node) => node.textContent === "07a13fb")?.title, sha);
  now++;
  browser.timers.get(1000)?.();
  const probe = previewNodes(view).find(({ dataset }) => dataset.freshnessSource === "availability");
  assert.equal(probe?.dataset.freshnessState, "stale");
  assert.equal(probe?.querySelector(".stale-dot-btn")?.getAttribute("aria-label"), "Availability probe data is 6m old");
  observedHours = 720;
  browser.timers.get(30_000)?.();
  await browserTurn();
  assert.match(previewText(view), /Availability \(SLO\) 99\.9% · 30d/);
});

test("desktop page content and header align to a centered 1200px box", async () => {
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /\.view \{[^}]*width: 100%; max-width: 1200px; margin-inline: auto/);
  assert.match(html, /@media \(width >= 680px\) \{\s*\.topbar \{ padding-inline: max\(20px, calc\(\(100% - 1160px\) \/ 2\)\) \}/);
  assert.match(html, /\.snapshot-banner, \.shell-reload \{ width: calc\(100% - 40px\); max-width: 1160px; margin-inline: auto \}/);
});

test("Settings desktop navigation selects sections and phone routes drill in with Back", async () => {
  const respond = (path: string) => path === "/v1/m4/hosts" ? { hosts: [] }
    : path === "/v1/health/summary" ? { availability: { latest: { ok: true }, observedHours: 0 }, build: {} } : [];
  const desktop = await previewFunctions(true, respond, { hash: "#settings" });
  await browserTurn();
  let view = desktop.element("view");
  const nav = previewNodes(view).find(({ className }) => className.includes("settings-nav"));
  assert(nav);
  assert.deepEqual(nav.children.map(({ href }) => href),
    ["#settings/appearance", "#settings/health", "#settings/session", "#control", "#system"]);
  assert.equal(nav.children[0]?.attrs.get("aria-current"), "page");
  assert.match(previewText(view), /Display mode/);
  desktop.navigate("#settings/health");
  await browserTurn();
  view = desktop.element("view");
  assert.equal(previewNodes(view).find(({ href }) => href === "#settings/health")?.attrs.get("aria-current"), "page");
  assert.match(previewText(view), /Availability \(SLO\)/);
  desktop.navigate("#settings/session");
  await browserTurn();
  assert.match(previewText(view), /Session & Actions.*Command palette.*Copy digest Markdown.*Refresh now.*Open Legacy dashboard/);

  const phone = await previewFunctions(true, respond, { hash: "#settings", mobile: true });
  await browserTurn();
  view = phone.element("view");
  assert.deepEqual(previewNodes(view).filter(({ tag }) => tag === "a").map(({ href }) => href),
    ["#settings/appearance", "#settings/health", "#control", "#settings/session"]);
  assert.equal(view.querySelectorAll(".tile").length, 4);
  assert(!previewText(view).includes("Display mode"));
  for (const [section, title] of [["appearance", "Appearance"], ["health", "Availability & Version"], ["session", "Session & Actions"]]) {
    assert.equal(phone.functions.titleFor(`#settings/${section}`), title);
    phone.navigate(`#settings/${section}`);
    await browserTurn();
    assert.equal(phone.element("back-btn").attrs.get("aria-label"), "Back to Settings");
    assert.equal(phone.element("page-title").textContent, title);
    assert(!previewNodes(view).some(({ tag, className, textContent }) => tag === "h2"
      && className.includes("section-heading") && textContent === title));
    assert(!previewNodes(view).some(({ className }) => className.includes("settings-nav")));
    phone.element("back-btn").events.get("click")?.();
    await browserTurn();
    assert.equal(phone.hash, "#settings");
  }
});

test("Appearance controls persist theme, sidebar and analytics comparison", async () => {
  const storage = new Map<string, string>();
  const browser = await previewFunctions(true, (path) => path === "/v1/m4/hosts" ? { hosts: [] } : [],
    { hash: "#settings/appearance", storage, timeZone: "Asia/Shanghai" });
  await browserTurn();
  const view = browser.element("view");
  const groupFor = (label: string) => previewNodes(view).find((node) => node.attrs.get("aria-label") === label);
  const click = (label: string, value: string) => {
    const control = groupFor(label)?.children.find(({ textContent }) => textContent === value);
    assert(control, `${label}: ${value}`);
    control.events.get("click")?.();
    assert.equal(control.attrs.get("aria-pressed"), "true");
  };
  click("Display mode", "Dark");
  assert.equal(storage.get("ostrom-preview-theme"), "dark");
  assert.equal(browser.hash, "#settings/appearance?theme=dark");
  click("Desktop sidebar", "Collapsed");
  assert.equal(storage.get("ostrom-preview-sidebar"), "collapsed");
  click("Compare prior period", "Off");
  assert.equal(storage.get("ostrom-analytics-compare"), "off");
  assert.match(previewText(view), /Time zone Auto \(Asia\/Shanghai\)/);
  const settingsKey = "ostrom-filter-v1:settings";
  const saved = "theme=dark&rail=collapsed&compare=off";
  assert.equal(storage.get(settingsKey), saved);
  browser.navigate("#settings/health");
  await browserTurn();
  browser.click(browser.element("breadcrumbs").querySelectorAll("a")[0]!);
  await browserTurn();
  assert.equal(browser.hash, "#settings");
  browser.navigate("#settings/appearance");
  await browserTurn();
  assert.equal(browser.hash, `#settings/appearance?${saved}`);
  assert.equal(storage.get(settingsKey), saved);
  const reloaded = await previewFunctions(true, operationsFixture().responseFor, { hash: "#analytics", storage });
  await browserTurn();
  const compare = previewNodes(reloaded.element("view")).find(({ textContent }) => textContent === "Compare prior");
  assert.equal(compare?.attrs.get("aria-pressed"), "false");
});

test("Appearance validates, saves and resets the timezone used by subsequent reads", async () => {
  const storage = new Map<string, string>();
  const ops = operationsFixture();
  const responseFor = (path: string) => path === "/v1/m4/hosts" ? { hosts: [] } : ops.responseFor(path);
  const browser = await previewFunctions(true, responseFor, { hash: "#settings/appearance", storage, timeZone: "Asia/Shanghai" });
  const view = browser.element("view");
  const input = () => view.querySelectorAll("input").find(({ id }) => id === "settings-time-zone")!;
  const click = (label: string) => view.querySelectorAll("button").find(({ textContent }) => textContent === label)!.events.get("click")!();
  const settingsRequests = () => browser.calls.flatMap(({ path }) => path.startsWith("/v1/health/summary")
    ? [new URL(path, "https://example.test").searchParams.get("tz")] : []);
  await browserTurn();
  assert.match(previewText(view), /Auto \(Asia\/Shanghai\)/);
  assert.equal(settingsRequests().at(-1), "Asia/Shanghai");

  input().value = "Not/AZone";
  click("Save time zone");
  assert.match(previewText(view), /Enter a valid IANA time zone/);
  assert.equal(input().attrs.get("aria-invalid"), "true");
  assert(!storage.has("ostrom-time-zone"));

  input().value = "America/Los_Angeles";
  click("Save time zone");
  await browserTurn();
  assert.equal(input().value, "America/Los_Angeles");
  assert(!input().attrs.has("aria-invalid"));
  assert.equal(storage.get("ostrom-time-zone"), "America/Los_Angeles");
  assert.equal(settingsRequests().at(-1), "America/Los_Angeles");

  const reloaded = await previewFunctions(true, responseFor, { hash: "#factory", storage, timeZone: "Asia/Shanghai" });
  await browserTurn();
  const spendReads = reloaded.calls.filter(({ path }) => path.startsWith("/v1/spend/summary?"));
  assert.equal(spendReads.length, 3);
  assert(spendReads.every(({ path }) => new URL(path, "https://example.test").searchParams.get("tz") === "America/Los_Angeles"));

  click("Reset to Auto");
  await browserTurn();
  assert.match(previewText(view), /Auto \(Asia\/Shanghai\)/);
  assert.equal(input().value, "");
  assert(!storage.has("ostrom-time-zone"));
  assert.equal(settingsRequests().at(-1), "Asia/Shanghai");
});

test("production source does not pin a viewer timezone", async () => {
  const root = new URL("../", import.meta.url);
  const paths = await readdir(root, { recursive: true });
  for (const path of paths.filter((path) => /\.(?:ts|js|html)$/.test(path) && !/\.(?:test|fixture)\.[^.]+$/.test(path))) {
    assert.doesNotMatch(await readFile(new URL(path, root), "utf8"), /Asia\/Shanghai|America\/Los_Angeles/, path);
  }
});

test("Home shows a single lane link when there are only quiet and blocked lanes", async () => {
  const fixture = operationsFixture();
  const now = Date.parse("2026-12-03T08:00:00Z");
  class FixedDate extends Date {
    static override now(): number { return now; }
  }
  const lanes = Array.from({ length: 5 }, (_, index) => ({ ...fixture.lane,
    id: `lane-${index}`, slug: `lane-${index}`, name: `Lane ${index}` }));
  const updated = [30, 40, 2 * 24 * 60, 3 * 24 * 60, 5];
  const goals = lanes.map((lane, index) => ({ ...fixture.goal, laneId: lane.id,
    updatedAt: new Date(now - updated[index]! * 60_000).toISOString() }));
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/lanes") return lanes;
    if (path === "/v1/goals") return goals;
    if (path === "/v1/dashboard") return { ...fixture.health, hosts: [], unhealthyHosts: [], sourceFreshness: [], policyAlerts: [] };
    if (path.startsWith("/v1/factory?")) return { ...Object(fixture.responseFor(path)), sourceFreshness: [] };
    if (path.startsWith("/v1/decisions?")) return [];
    return fixture.responseFor(path);
  }, { hash: "#home", mobile: true, globals: { Date: FixedDate } });
  await browserTurn();
  const view = browser.element("view");
  assert.equal(view.querySelector(".pulse-problems-wrap"), undefined);
  // The shared manager's stalled run is attributed to lane-4, the last lane with that owner.
  assert.deepEqual(view.querySelectorAll(".pulse-lane-issues").map(({ textContent, href }) => [textContent, href]),
    [["Lanes handling 3 issues ›", "#lanes?filter=attention"]]);
});

test("Analytics cards each name the data source and age independently", async () => {
  const fixture = operationsFixture();
  const now = Date.parse("2026-12-03T08:00:00Z");
  class FixedDate extends Date {
    static override now() { return now; }
  }
  const timestamp = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const source = (group: SourceFreshness["group"], label: string, minutes: number): SourceFreshness => ({
    key: group, source: label, group, lastSuccessAt: timestamp(minutes), status: "fresh", stale: false, error: null, cause: null,
  });
  const t3 = source("interactions", "T3 fixtures", 18);
  const github = source("github", "GitHub PRs", 300);
  const adoption = source("adoption", "Adoption", 12);
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/dashboard") return {
      generatedAt: timestamp(2), spend: { observedAt: timestamp(19), windows: [], planSpend: null }, waits: [], sourceFreshness: [],
    };
    if (path === "/v1/health/summary") return { ...fixture.health, generatedAt: timestamp(2), sourceFreshness: [] };
    if (path === "/v1/goals") return [{ ...fixture.goal, updatedAt: timestamp(3 * 60) }];
    if (path.startsWith("/v1/factory?")) return { ...Object(fixture.responseFor(path)), sourceFreshness: [t3, github] };
    if (path === "/v1/adoption") return { ...Object(fixture.responseFor(path)), sourceFreshness: [adoption] };
    return fixture.responseFor(path);
  }, { hash: "#analytics", mobile: true, globals: { Date: FixedDate } });
  await browserTurn();
  const [delivery, cost, quality, adoptionPanel] = analyticsPanelsOf(browser.element("view"));
  assert.equal(delivery?.dataset.freshnessSource, "github");
  assert.equal(delivery?.dataset.freshnessState, "stale");
  assert.equal(quality?.dataset.freshnessState, "stale");
  assert.equal(cost?.dataset.freshnessState, "fresh");
  assert.equal(cost?.querySelector(".card-freshness")?.hidden, true);
  assert.equal(adoptionPanel?.dataset.freshnessState, "fresh");
  assert.equal(adoptionPanel?.querySelector(".card-freshness")?.hidden, true);
  const trigger = delivery?.querySelector(".stale-dot-btn");
  assert.equal(trigger?.getAttribute("aria-label"), "GitHub PRs data is 5h old");
  assert.equal(trigger?.getAttribute("aria-expanded"), "false");
  trigger?.events.get("focus")?.();
  assert.equal(trigger?.getAttribute("aria-expanded"), "true");
  assert.equal(delivery?.querySelector(".stale-dot-detail")?.hidden, false);
});

test("desktop and phone navigation share the canonical places and active states", async () => {
  const browser = await previewFunctions(true, operationsFixture().responseFor, { hash: "#home", mobile: true });
  const primary = [["#home", "Home"], ["#lanes", "Lanes"], ["#analytics", "Analytics"]];
  const secondary = [["#system", "System & Health"], ["#orchestration", "Orchestration"], ["#control", "Control"],
    ["#decisions", "Decisions"], ["#owner-log", "Owner Log"], ["#settings", "Settings"]];
  const rail = browser.element("rail-nav").children;
  const railSecondary = browser.element("rail-secondary").children;
  const mobile = browser.element("mobile-nav").children;
  const more = browser.element("more-popover").children.filter(({ tag }) => tag === "a");
  assert.deepEqual(rail.map(({ href, title }) => [href, title]), primary);
  assert.deepEqual(railSecondary.map(({ href, title }) => [href, title]), secondary);
  assert.deepEqual(mobile.map(({ href, title }) => [href, title]), [...primary, [undefined, "More"]]);
  assert.deepEqual(more.map(({ href, children }) => [href, children[1]?.textContent]), secondary);
  for (const item of [...rail, ...railSecondary]) {
    assert.equal(item.children.find(({ className }) => className === "rail-label")?.textContent, item.title);
    assert(item.querySelector("path")?.getAttribute("d"), item.title);
  }
  const current = (items: PreviewTestElement[]) => items.filter((item) => item.getAttribute("aria-current") === "page");
  for (const [hash, label] of [...primary, ...secondary]) {
    assert(hash);
    browser.navigate(hash);
    await browserTurn();
    assert.equal(browser.element("page-title").textContent, label);
    assert.deepEqual(current([...rail, ...railSecondary]).map(({ href }) => href), [hash]);
    const secondaryActive = secondary.some(([href]) => href === hash);
    assert.deepEqual(current(mobile).map(({ title }) => title), [secondaryActive ? "More" : label]);
    assert.deepEqual(current(more).map(({ href }) => href), secondaryActive ? [hash] : []);
  }
  browser.navigate("#decisions");
  await browserTurn();
  browser.click(mobile[0]!);
  await browserTurn();
  assert.equal(browser.hash, "#home");
  assert.deepEqual(current(mobile).map(({ title }) => title), ["Home"]);
});

test("Owner Log searches live entries, restores its caller, and keeps public rows during a custody error", async () => {
  const root = "/v1/owner-log";
  const entryId = "ol_" + "a".repeat(24);
  const entry = { entryId, kind: "card_answer", private: false, text: "Fixture answer", linkedDecisionIds: ["decision-1"],
    authoredAt: "2026-02-01T08:00:01.123456789Z", capturedAt: "2026-02-01T08:05:00Z" };
  const next = { ...entry, entryId: "ol_" + "b".repeat(24), text: "Another fixture answer" };
  const now = new Date("2026-02-01T12:00:00Z");
  class FixedDate extends Date { static override now() { return now.getTime(); } }
  let rejectPrivate!: (response: Response) => void;
  const html = await readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8");
  assert.match(html, /Owner Log & Decision Index/);
  assert.match(html, /\/v1\/owner-log/);
  assert.doesNotMatch(html, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);

  const browser = await previewFunctions(true, (path) => {
    const url = new URL(path, "https://dashboard.example.test");
    if (url.pathname === root + "/entries") {
      const cursor = url.searchParams.has("cursor");
      return { generatedAt: now.toISOString(), latestCapturedAt: entry.capturedAt, gapCount: 1,
        nextCursor: cursor ? null : "fixture-cursor",
        entries: url.searchParams.get("q") === "missing" ? [] : [cursor ? next : entry] };
    }
    if (path === root + "/gaps") return { gaps: [{ fromAt: entry.authoredAt, toAt: entry.capturedAt, reason: "unreadable_payload" }] };
    if (path === root + "/entries/" + next.entryId) return { entry: next };
    return [];
  }, { hash: "#owner-log?since=2026-02-01T00%3A00%3A00Z&until=2026-02-02T00%3A00%3A00Z",
    mobile: true, globals: { Date: FixedDate },
    respond: (path) => path.startsWith(root) && path.includes("includePrivate=true")
      ? new Promise<Response>((resolve) => { rejectPrivate = resolve; }) : undefined });
  const { calls } = browser;
  const view = browser.element("view");
  const control = (label: string) => view.querySelectorAll("button").find(({ textContent }) => textContent === label)!;
  await browserTurn();
  assert.match(previewText(view), /Semon owner log · Stale · last captured 3h ago/);
  assert.match(previewText(view), /1 linked decision/);
  assert.match(previewText(view), /2026-02-01 08:00 UTC/);
  assert(view.querySelectorAll("time").some((node) => node.attrs.get("datetime") === entry.authoredAt && node.title === entry.authoredAt));
  const initial = new URLSearchParams(calls.find(({ path }) => path.startsWith(root))?.path.split("?")[1]);
  assert.equal(initial.get("includePrivate"), "false");
  assert.equal(initial.get("since"), "2026-02-01T00:00:00Z");
  assert.equal(initial.get("until"), "2026-02-02T00:00:00Z");

  const privateBox = view.querySelectorAll("input").find(({ type }) => type === "checkbox")! as PreviewTestElement & { checked: boolean };
  const firstRow = view.querySelector(".owner-log-row");
  assert(firstRow);
  const panel = view.querySelector(".owner-log")!;
  const results = panel.querySelector(".owner-log-results")!;
  const beforeResults = panel.children.slice(0, panel.children.indexOf(results));
  privateBox.checked = true;
  privateBox.events.get("change")?.();
  assert.equal(view.querySelector(".owner-log-row"), firstRow, "the request leaves the public row mounted");
  assert(!view.querySelector(".skel"));
  rejectPrivate(Response.json({ code: "custody-not-ready" }, { status: 503 }));
  await browserTurn();
  assert.equal(privateBox.checked, false);
  assert.equal(view.querySelector(".owner-log-row"), firstRow, "the response leaves the same public row mounted");
  assert.deepEqual(panel.children.slice(0, panel.children.indexOf(results)), beforeResults);
  assert.match(previewText(panel.children[panel.children.indexOf(results) + 1]!),
    /unlock after host user isolation completes/, "the notice follows the results so it cannot push rows down");
  assert.equal(calls.filter(({ path }) => path.startsWith(root + "/entries?")).length, 2, "already loaded public rows are not fetched again");
  const search = view.querySelectorAll("input").find(({ type }) => type === "search")!;
  const form = view.querySelector("form")!;
  search.value = "missing";
  Reflect.apply(form.events.get("submit")!, null, [{ preventDefault() {} }]);
  await browserTurn();
  assert.match(previewText(view), /No matching entries/);
  search.value = "fixture & answer";
  const kind = view.querySelector("select")!;
  kind.value = "card_answer";
  kind.events.get("change")?.();
  await browserTurn();
  const filtered = new URLSearchParams(calls.filter(({ path }) => path.startsWith(root)).at(-1)?.path.split("?")[1]);
  assert.equal(filtered.get("q"), "fixture & answer");
  assert.equal(filtered.get("kind"), "card_answer");
  assert.equal(browser.hash, "#owner-log?since=2026-02-01T00%3A00%3A00Z&until=2026-02-02T00%3A00%3A00Z&q=fixture+%26+answer&kind=card_answer");

  control("Load more").events.get("click")?.();
  await browserTurn();
  assert.equal(view.querySelectorAll(".owner-log-row").length, 2);
  const second = view.querySelectorAll(".owner-log-row")[1]!;
  browser.scrollTo(240);
  browser.click(second);
  await browserTurn();
  assert.match(previewText(view), /Another fixture answer/);
  assert.equal(browser.element("back-btn").attrs.get("aria-label"), "Back to Owner Log");
  browser.back();
  await browserTurn();
  assert.equal(browser.scrollY, 240);
  assert.equal(browser.focused.href, second.href);
  assert.equal(view.querySelectorAll(".owner-log-row").length, 2);
  assert.equal(view.querySelector("input")?.value, "fixture & answer");
  assert.equal(view.querySelector("select")?.value, "card_answer");
  browser.click(view.querySelectorAll("a").find(({ href }) => href === "#owner-log/gaps")!);
  await browserTurn();
  assert.match(previewText(view), /A source entry could not be read/);
});

test("Owner Log restores shared and reloaded filters, clears them, and keeps search text out of logs", async (t) => {
  const log = t.mock.fn();
  const q = "fixture & answer + ?";
  const hash = "#owner-log?" + new URLSearchParams({ q, kind: "card_answer" });
  const options = { globals: { console: { log, debug: log, info: log, warn: log, error: log } } };
  const response = () => ({ entries: [], gapCount: 0 });
  const shared = await previewFunctions(true, response, { ...options, hash });
  await browserTurn();
  const reloaded = await previewFunctions(true, response, { ...options, hash: shared.hash });
  await browserTurn();
  for (const browser of [shared, reloaded]) {
    const view = browser.element("view");
    const clear = controlTestButton(view, "Clear");
    const search = view.querySelector("input")!;
    const kind = view.querySelector("select")!;
    assert.equal(search.value, q);
    assert.equal(kind.value, "card_answer");
    assert.equal(clear.hidden, false);
    const lastQuery = () => new URLSearchParams(browser.calls.filter(({ path }) => path.startsWith("/v1/owner-log/entries?"))
      .at(-1)?.path.split("?")[1]);
    assert.equal(lastQuery().get("q"), q);
    assert.equal(lastQuery().get("kind"), "card_answer");
    clear.events.get("click")?.();
    await browserTurn();
    assert.equal(browser.hash, "#owner-log");
    assert.equal(search.value, "");
    assert.equal(kind.value, "all");
    assert.equal(clear.hidden, true);
    assert.equal(browser.focused, search);
    assert.deepEqual([...lastQuery()], [["includePrivate", "false"]]);
  }
  assert.equal(log.mock.callCount(), 0);
});

test("Owner Log defers automatic shell reload while its search is focused or unapplied", async () => {
  const setup = await shellUpdateBrowser("#owner-log?q=applied", () => ({ entries: [], gapCount: 0 }), { alreadyWaiting: true });
  const { browser, view, reload, messages, foreground, changeController } = setup;
  const search = view.querySelector("input")!;
  search.focus();
  foreground();
  assert.deepEqual(messages, [], "a focused search blocks automatic activation");
  editField(search, "unsaved & answer");
  search.blur();
  foreground();
  assert.deepEqual(messages, [], "unsubmitted text still blocks activation after blur");
  assert.equal(reload.hidden, false);
  assert.equal(browser.reloads, 0);
  assert.equal(search.value, "unsaved & answer");
  assert.equal(browser.hash, "#owner-log?q=applied");
  Reflect.apply(view.querySelector("form")!.events.get("submit")!, null, [{ preventDefault() {} }]);
  foreground();
  assert.deepEqual(messages, [{ type: "SKIP_WAITING", manual: false }]);
  editField(search, "typed during activation");
  changeController();
  assert.equal(browser.reloads, 0);
  assert.equal(search.value, "typed during activation");
  assert.equal(reload.hidden, false);
  editField(search, "unsaved & answer");
  setup.registration.waiting = null;
  foreground();
  assert.equal(browser.reloads, 1);
  assert.equal(browser.hash, "#owner-log?q=unsaved+%26+answer");
});

test("Owner Log detail renders verbatim text, filters source links, and changes decision links and privacy", async () => {
  const entryId = "ol_" + "c".repeat(24);
  const path = "/v1/owner-log/entries/" + entryId;
  const text = '<img src=x onerror="example()">\n  Verbatim fixture text';
  let source = "javascript:example()";
  const decision = { id: "sample-decision", title: "Fixture decision", status: "pending" };
  const browser = await previewFunctions(true, (url, request) => {
    if (url === path) return { entry: { entryId, text, kind: "preview_annotation", private: false, link: source,
      authoredAt: "2026-02-01T08:00:00Z", capturedAt: "2026-02-01T08:05:00Z", linkedDecisionIds: [] } };
    if (url === path + "/privacy") return { entryId, private: true };
    if (url === path + "/decisions/" + decision.id) return { linkedDecisionIds: request.method === "POST" ? [decision.id] : [] };
    if (url === "/v1/decisions?status=all") return [decision];
    return [];
  }, { hash: "#owner-log/" + entryId });
  const view = browser.element("view");
  const control = (label: string) => view.querySelectorAll("button").find(({ textContent }) => textContent === label)!;
  await browserTurn();
  assert.equal(view.querySelector(".owner-log-text")?.textContent, text);
  assert.equal(view.querySelector("img"), undefined);
  assert(!view.querySelectorAll("a").some(({ textContent }) => textContent === "Open source"));
  assert.match(previewText(view), /No linked decisions/);
  const picker = view.querySelector("select")!;
  picker.value = decision.id;
  picker.events.get("change")?.();
  control("Link decision").events.get("click")?.();
  await browserTurn();
  assert(view.querySelectorAll("a").some(({ href }) => href === "#decisions/decision/" + decision.id));
  control("Unlink").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(view), /No linked decisions/);
  control("Mark private").events.get("click")?.();
  await browserTurn();
  assert(control("Unmark private"));
  const actions = browser.calls.filter(({ options }) => ["POST", "DELETE", "PUT"].includes(options.method ?? ""));
  assert.deepEqual(actions.map(({ path, options }) => [path, options.method, options.body]), [
    [path + "/decisions/" + decision.id, "POST", undefined],
    [path + "/decisions/" + decision.id, "DELETE", undefined],
    [path + "/privacy", "PUT", '{"private":true}'],
  ]);
  source = "t3-thread://v2/source-env/source-thread";
  browser.navigate("#owner-log");
  browser.navigate("#owner-log/" + entryId);
  await browserTurn();
  assert(view.querySelectorAll("a").some(({ href }) => href === source));
});

test("Owner Log distinguishes loading, denied and unavailable reads and offers Retry", async () => {
  let status = 403;
  let code = "forbidden";
  let release!: (value: Response) => void;
  const browser = await previewFunctions(true, () => [], {
    hash: "#owner-log",
    respond: (path) => path.startsWith("/v1/owner-log/entries")
      ? new Promise<Response>((resolve) => { release = resolve; }) : undefined,
  });
  const view = browser.element("view");
  const loading = browser.element("sync-line");
  const settle = () => release(Response.json({ code, error: "Fixture confidential error" }, { status }));
  const retry = () => view.querySelectorAll("button").find(({ textContent }) => textContent === "Retry")!.events.get("click")?.();
  assert.equal(view.querySelector(".skel")?.attrs.get("aria-label"), "Loading Owner Log entries…");
  assert.equal(loading.hidden, true);
  assert.doesNotMatch(previewText(view), /unavailable/i);
  settle();
  await browserTurn();
  assert.equal(loading.hidden, true);
  assert.match(previewText(view), /requires a verified owner sign-in/);
  status = 503;
  code = "owner-log-unconfigured";
  retry();
  assert.equal(loading.hidden, true);
  settle();
  await browserTurn();
  assert.equal(loading.hidden, true);
  assert.match(previewText(view), /connection has not been set up/);
  code = "owner-log-unavailable";
  retry();
  settle();
  await browserTurn();
  assert.match(previewText(view), /temporarily unavailable/);
  assert.doesNotMatch(previewText(view), /confidential error|No matching entries/);
});

test("Control separates pending hosts and both surfaces show unknown readiness on a failed host read", async () => {
  const responseFor = navigationFixture();
  const pending = { id: "waiting", hostLabel: "Waiting machine", status: "pending",
    transport: "outbound_connector", connectorKind: "t3", capabilities: ["unlink"], accessCeiling: "approval-required" };
  const ready = { ...pending, id: "ready", hostLabel: "Ready machine", status: "reachable", connectorConnected: true };
  const summary = "Pairing status unknown · control readiness unavailable";
  let unavailable = false;
  let hosts = [pending, ready];
  const browser = await previewFunctions(true, (path) => path === "/v1/m4/hosts" ? { hosts } : responseFor(path), {
    hash: "#control/pairing",
    respond: (path) => unavailable && path === "/v1/m4/hosts" ? { ok: false, status: 503 } : undefined,
  });
  const view = browser.element("view");
  const card = (title: string) => view.querySelectorAll(".control-card").find((node) => node.querySelector("h2")?.textContent === title)!;
  await browserTurn();
  assert.match(previewText(card("Paired hosts")), /1 confirmed paired · 1 pending · 1 writable and ready for remote control.*Ready machine/);
  assert.doesNotMatch(previewText(card("Paired hosts")), /Waiting machine/);
  assert.match(previewText(card("Pending & Unlinked Hosts")), /Waiting machine/);
  assert.doesNotMatch(previewText(card("Pending & Unlinked Hosts")), /Ready machine/);

  hosts = [pending];
  browser.element("refresh-view").events.get("click")?.();
  await browserTurn();
  assert.match(previewText(card("Paired hosts")), /0 confirmed paired · 1 pending · 0 writable and ready for remote control.*No paired hosts yet/);

  unavailable = true;
  for (const hash of ["#control/pairing", "#orchestration"]) {
    browser.navigate(hash);
    browser.element("refresh-view").events.get("click")?.();
    await browserTurn();
    assert(previewText(view).includes(summary), hash);
    assert.doesNotMatch(previewText(view), /0 confirmed paired/);
  }
});

test("Control and Settings preserve deep links and older Settings aliases", async () => {
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/m4/hosts") return { hosts: [{
      id: "fixture-host", hostLabel: "Fixture machine", connectorKind: "t3",
      capabilities: ["unlink"], status: "reachable", accessCeiling: "approval-required",
      daysRemaining: 18, expiryWarning: "expiring_soon",
    }] };
    if (path === "/v1/m4/connector-pairings") return { pairings: [] };
    if (path === "/v1/m4/settings") return connectorSettingsFixture;
    if (path === "/v1/m4/confirmations") return { confirmationToken: "fixture-confirmation" };
    return [];
  }, { hash: "#control/pairing" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const { functions, calls, element } = browser;
  assert.equal(functions.route("#control").tab, "threads");
  assert.equal(functions.route("#control/audit").tab, "audit");
  assert.equal(functions.route("#control/pairing").tab, "pairing");
  assert.equal(functions.route("#more").page, "settings");
  assert(functions.pageCommands.some(({ href }: { href: string }) => href === "#control"));
  const mobile = element("mobile-nav").children;
  assert.deepEqual(mobile.map(({ href }) => href), ["#home", "#lanes", "#analytics", undefined]);
  assert.deepEqual(mobile.map(({ title }) => title), ["Home", "Lanes", "Analytics", "More"]);
  assert.deepEqual(mobile.map((node) => node.attrs.get("aria-label")), ["Home", "Lanes", "Analytics", "More"]);
  assert.deepEqual(mobile.map((item) => item.children.map(({ tag }) => tag)), [["svg", "span", "span"], ["svg", "span"], ["svg", "span"], ["svg", "span"]]);
  for (const [index, label] of ["Home", "Lanes", "Analytics", "More"].entries()) {
    assert.equal(mobile[index]?.children[0]?.attrs.get("data-ui-icon"), "ostrom");
    assert.equal(mobile[index]?.children[1]?.className, "mobile-tab-label");
    assert.equal(mobile[index]?.children[1]?.attrs.get("data-ui-label"), "");
    assert.equal(mobile[index]?.children[1]?.textContent, label);
  }
  assert.equal(mobile[0]?.children[2]?.className, "nav-badge");
  assert.equal(mobile[0]?.children[2]?.attrs.get("aria-hidden"), "true");
  assert.deepEqual(mobile.map((item) => previewText(item)), ["Home", "Lanes", "Analytics", "More"]);
  assert.deepEqual(mobile.map((node) => node.attrs.get("aria-current")), [undefined, undefined, undefined, "page"]);
  assert.equal(element("page-title").textContent, "Control");
  assert.equal(element("back-btn").hidden, true);
  const labels = previewNodes(element("view")).map(({ textContent }) => textContent);
  for (const label of ["Threads", "Machine Pairing", "Audit Trail", "Fixture machine", "Expiring in 18d", "Pair new machine"]) {
    assert(labels.includes(label), label);
  }
  const target = { action: "unlink", hostId: "fixture-host", secondStep: true };
  assert.equal((await functions.requestControlConfirmation(target)).confirmationToken, "fixture-confirmation");
  const request = calls.find(({ path }) => path === "/v1/m4/confirmations");
  assert.equal(request?.options.method, "POST");
  assert.deepEqual(JSON.parse(String(request?.options.body)), target);

  browser.navigate("#more");
  await browserTurn();
  assert.equal(element("page-title").textContent, "Settings");
  assert.equal(element("back-btn").hidden, true);
  assert.deepEqual(mobile.map((node) => node.attrs.get("aria-current")), [undefined, undefined, undefined, "page"]);
  const view = element("view");
  const settings = previewText(view);
  for (const label of ["Appearance", "Display mode", "System Light Dark", "Desktop sidebar", "Compare prior period", "Time zone",
    "Availability & Version", "Session & Actions", "Control", "System & Health", "1 paired · Expiring soon"]) {
    assert(settings.includes(label), label);
  }
  assert.deepEqual(previewNodes(view).filter(({ tag }) => tag === "a").map(({ href }) => href),
    ["#settings/appearance", "#settings/health", "#settings/session", "#control", "#system"]);
  for (const [hash, parent, activeIndex] of [
    ["#factory", "#analytics", 2], ["#adoption", "#analytics", 2], ["#system", undefined, 3],
  ] as const) {
    browser.navigate(hash);
    await browserTurn();
    assert.equal(element("back-btn").hidden, true, hash);
    assert.equal(element("breadcrumbs").querySelector("a")?.href, parent);
    assert.equal(mobile.findIndex((item) => item.attrs.get("aria-current") === "page"), activeIndex);
  }
  browser.navigate("#settings/appearance");
  await browserTurn();
  const themeControls = previewNodes(view).filter(({ tag }) => tag === "button");
  for (const [label, light, dark] of [
    ["Light", "#F2F2F7", "#F2F2F7"], ["Dark", "#000000", "#000000"], ["System", "#F2F2F7", "#000000"],
  ]) {
    const control = themeControls.find(({ textContent }) => textContent === label);
    assert(control);
    control.events.get("click")?.();
    assert.equal(control.attrs.get("aria-pressed"), "true");
    assert.equal(element("theme-color-light").attrs.get("content"), light);
    assert.equal(element("theme-color-dark").attrs.get("content"), dark);
  }
});

test("Duhem #8 System & Health keeps its title and pluralizes live runs across its panels", async () => {
  const fixture = operationsFixture();
  const browser = await previewFunctions(true, fixture.responseFor, { hash: "#home", mobile: true });
  await browserTurn();
  const more = browser.element("mobile-nav").children[3]!;
  const popover = browser.element("more-popover");
  assert.equal(more.tag, "button");
  assert.equal(more.type, "button");
  assert.equal(more.attrs.get("aria-haspopup"), "menu");
  assert.equal(more.attrs.get("aria-controls"), "more-popover");
  const [system, orchestration, control, decisions, ownerLog, settings, separator, paletteItem, copy] = popover.children;
  assert(system && orchestration && control && decisions && ownerLog && settings && separator && paletteItem && copy);
  assert.equal(separator.attrs.get("role"), "separator");
  assert.equal(previewText(decisions), "Decisions 1 pending");
  more.events.get("click")?.();
  assert.equal(popover.hidden, false);
  assert.equal(more.attrs.get("aria-expanded"), "true");
  assert.equal(browser.focused, system);
  Reflect.apply(popover.events.get("keydown")!, null, [{ key: "Escape", target: system, preventDefault() {}, stopPropagation() {} }]);
  assert.equal(popover.hidden, true);
  assert.equal(browser.focused, more);
  more.events.get("click")?.();
  browser.fireDocument("pointerdown", { target: browser.element("view") });
  assert.equal(popover.hidden, true);
  more.events.get("click")?.();
  system.events.get("click")?.();
  browser.click(system);
  await browserTurn();
  assert.equal(browser.hash, "#system");
  assert.equal(popover.hidden, true);
  assert.equal(system.attrs.get("aria-current"), "page");
  assert.equal(more.attrs.get("aria-current"), "page");

  const view = browser.element("view");
  const sections = view.querySelectorAll(".system-panel");
  const tabs = view.querySelectorAll("button").filter(({ attrs }) => attrs.get("role") === "tab");
  const labels = ["Hosts", "Alerts", "Activity", "Digest", "Data Health"];
  assert.deepEqual(tabs.map(({ textContent }) => textContent), labels);
  assert.deepEqual(sections.map(({ hidden }) => hidden), [false, true, true, true, true]);
  assert.match(previewText(sections[0]!), /Hosts.*East.*Metrics not connected yet\..*Ostrom Availability.*Source Freshness/);
  assert.match(previewText(sections[0]!), /1 live run\b/);
  assert.doesNotMatch(previewText(sections[0]!), /1 live runs/);
  const pickerHost = browser.element("analytics-topbar-view");
  const picker = pickerHost.querySelector(".analytics-picker-btn")!;
  picker.events.get("click")?.();
  const options = pickerHost.querySelector(".analytics-menu")!.querySelectorAll("button");
  options[1]?.events.get("click")?.();
  assert.deepEqual(sections.map(({ hidden }) => hidden), [true, false, true, true, true]);
  assert.equal(tabs[1]?.attrs.get("aria-selected"), "true");
  assert(sections[1]?.querySelectorAll("a").some(({ href }) => href === "#lane/platform"));
  assert(sections[1]?.querySelectorAll("a").some(({ href }) => href === "https://github.com/ORG/Platform/pull/1"));
  browser.element("analytics-topbar-view").querySelector(".analytics-info-btn")?.events.get("click")?.();
  assert.equal(browser.element("freshness-sheet").open, true);
  browser.element("freshness-close").events.get("click")?.();

  assert.equal(picker.attrs.get("aria-label"), "Alerts");
  assert.match(previewText(picker), /^Alerts \d+ ▾$/);
  assert.equal(browser.element("page-title").textContent, "Alerts");
  picker.events.get("click")?.();
  assert.deepEqual(options.slice(0, labels.length).map((option) => option.children[0]?.textContent), labels);
  assert.match(previewText(options[0]!), /1\/2 up/);
  options[2]?.events.get("click")?.();
  assert.match(previewText(sections[2]!), /Stalled Runs.*Open Waits.*Active Runs.*Open PRs/);
  tabs[3]?.events.get("click")?.();
  assert.deepEqual(sections.map(({ hidden }) => hidden), [true, true, true, false, true]);
  assert.match(previewText(sections[3]!), /Owner Digest.*01:00 UTC.*13:00 UTC.*weekly.*Copy Markdown.*View full digest/);
  more.events.get("click")?.();
  copy.events.get("click")?.();
  await browserTurn();
  assert.match(browser.clipboard[0] ?? "", /^# Digest/);
  assert.equal(popover.hidden, true);
  more.events.get("click")?.();
  paletteItem.events.get("click")?.();
  await browserTurn();
  assert.equal(browser.element("palette").open, true);
  assert.equal(popover.hidden, true);
  browser.element("palette").close();
  more.events.get("click")?.();
  browser.click(settings);
  assert.equal(browser.hash, "#settings");
  assert.equal(settings.attrs.get("aria-current"), "page");
  assert.equal(pickerHost.children.length, 0);
  assert.equal(browser.element("analytics-topbar-controls").children.length, 0);
  more.events.get("click")?.();
  orchestration.events.get("click")?.();
  browser.click(orchestration);
  await browserTurn();
  assert.equal(browser.hash, "#orchestration");
  assert.equal(view.dataset.viewReady, "orchestration");
  assert.equal(orchestration.getAttribute("aria-current"), "page");
  assert.equal(more.getAttribute("aria-current"), "page");
});

test("Control clears the confirmation tooltip after a token request fails and retries with fresh tokens", async () => {
  const host = {
    id: "fixture-host", hostLabel: "Fixture machine", connectorKind: "t3", capabilities: ["pair_code"],
    status: "reachable", accessCeiling: "approval-required",
  };
  const path = `/v1/m4/hosts/${host.id}/full-access`;
  let confirmations = 0;
  let submissions = 0;
  const browser = await previewFunctions(true, (request) => {
    if (request === "/v1/m4/hosts") return { hosts: [host] };
    if (request === "/v1/m4/connector-pairings") return { pairings: [] };
    if (request === "/v1/m4/settings") return connectorSettingsFixture;
    if (request === "/v1/m4/confirmations") {
      if (++confirmations === 1) throw new Error("Confirmation request failed");
      return { confirmationToken: `confirmation-${confirmations}` };
    }
    if (request === path) {
      if (++submissions === 1) throw new Error("Confirmation expired");
      return { host, challenge: { id: "fixture-challenge", method: "code", instructions: "Enter the host code" } };
    }
    return [];
  }, { hash: "#control/pairing" });
  await browserTurn();
  const view = browser.element("view");
  const enableButton = () => previewNodes(view).find(({ tag, textContent }) => tag === "button" && textContent === "Enable full-access");
  await enableButton()?.events.get("click")?.();
  await browserTurn();
  const card = previewNodes(view).find(({ className }) => className.includes("control-confirm"));
  const submit = card && previewNodes(card).find(({ tag }) => tag === "button");
  assert(submit);
  assert.equal(submit.disabled, false);
  assert.equal(submit.title, "");
  assert.match(previewText(view), /Confirmation request failed/);
  await submit.events.get("click")?.();
  assert.equal(submit.disabled, false);
  assert.match(previewText(view), /Confirmation expired/);
  await submit.events.get("click")?.();
  assert.deepEqual(browser.calls.filter((call) => call.path === path)
    .map(({ options }) => JSON.parse(String(options.body)).confirmationToken), ["confirmation-2", "confirmation-3"]);
});

const connectorSettingsFixture = {
  credentialTtlDays: 30, minDays: 1, maxDays: 365, updatedBy: null, updatedAt: "2026-12-01T09:00:00Z",
};

function controlTestButton(view: PreviewTestElement, label: string) {
  const button = previewNodes(view).find(({ tag, textContent }) => tag === "button" && textContent === label);
  assert(button, label);
  return button;
}

function controlTestPosts({ calls }: Awaited<ReturnType<typeof previewFunctions>>) {
  return calls.filter(({ options }) => options.method === "POST")
    .map(({ path, options }) => [path, JSON.parse(String(options.body))]);
}

test("Control shows pending connector fingerprints and self-reported details as plain text", async () => {
  const expiresAt = new Date(Date.now() + 8 * 60_000).toISOString();
  const request = {
    id: "fixture-pairing", userCode: "ABCD-2345", connectorKind: "t3", status: "pending", expiresAt,
    hostLabel: '<img src=x onerror="alert(1)">', detectedTools: ["<b>Fixture tool</b>"],
    keyFingerprint: "sha256:" + "a".repeat(64),
  };
  const pairsPath = "/v1/m4/connector-pairings";
  const hostId = "fixture-unlinked";
  const hosts = [
    { id: hostId, hostLabel: "Old connector", connectorKind: "t3", transport: "outbound_connector", status: "unlinked", capabilities: ["unlink"] },
    { id: "fixture-other-kind", hostLabel: "Other connector", connectorKind: "orca", transport: "outbound_connector", status: "unlinked", capabilities: ["unlink"] },
    { id: "fixture-oauth", hostLabel: "OAuth machine", connectorKind: "t3", transport: "inbound_oauth", status: "unlinked", capabilities: ["unlink"] },
  ];
  let pairings = [request, { ...request, id: "fixture-deny", userCode: "EFGH-6789" }];
  const browser = await previewFunctions(true, (path, options) => {
    if (path === "/v1/m4/hosts") return { hosts };
    if (path === "/v1/m4/settings") return connectorSettingsFixture;
    if (path === "/v1/m4/confirmations") return { confirmationToken: "fixture-confirmation" };
    if (path === pairsPath) return { pairings };
    if (path === pairsPath + "/approve" || path === pairsPath + "/deny") {
      const { userCode } = JSON.parse(String(options.body));
      pairings = pairings.filter((item) => item.userCode !== userCode);
      return path.endsWith("/approve") ? { hostId, expiresAt } : { ok: true };
    }
    return [];
  }, { hash: "#control/pairing" });
  await browserTurn();
  const view = browser.element("view");
  const first = previewNodes(view).find(({ tag }) => tag === "article");
  assert(first);
  const nodes = previewNodes(first);
  assert(nodes.some(({ tag, textContent }) => tag === "code" && textContent === request.keyFingerprint));
  assert(nodes.some(({ tag, textContent }) => tag === "strong" && textContent === request.userCode));
  assert(nodes.some(({ tag, textContent }) => tag === "time" && textContent.startsWith("Expires in ")));
  assert(nodes.some(({ tag, textContent }) => tag === "p" && textContent === "Self-reported label: " + request.hostLabel));
  assert(nodes.some(({ tag, textContent }) => tag === "p" && textContent === "Self-reported tools: " + request.detectedTools[0]));
  assert(!nodes.some(({ tag }) => tag === "img" || tag === "b"));

  const picker = nodes.find(({ tag }) => tag === "select");
  assert(picker);
  assert.deepEqual(picker.children.map(({ value }) => value), ["", hostId]);
  picker.value = hostId;
  await controlTestButton(first, "Approve pairing").events.get("click")?.();
  let confirmation = previewNodes(view).find(({ className }) => className.includes("control-confirm"));
  assert(confirmation);
  assert.match(previewText(confirmation), /ABCD-2345 · Re-pair Old connector/);
  assert(previewText(confirmation).includes(request.keyFingerprint));
  assert.equal(controlTestPosts(browser).length, 1);
  await controlTestButton(confirmation, "Approve pairing").events.get("click")?.();
  await browserTurn();
  await controlTestButton(view, "Deny").events.get("click")?.();
  confirmation = previewNodes(view).find(({ className }) => className.includes("control-confirm"));
  assert(confirmation);
  assert.equal(controlTestPosts(browser).length, 3);
  await controlTestButton(confirmation, "Deny pairing").events.get("click")?.();
  await browserTurn();
  assert.deepEqual(controlTestPosts(browser), [
    ["/v1/m4/confirmations", { action: "connector_pair_approve", userCode: "ABCD-2345", hostId }],
    [pairsPath + "/approve", { userCode: "ABCD-2345", hostId, confirmationToken: "fixture-confirmation" }],
    ["/v1/m4/confirmations", { action: "connector_pair_deny", userCode: "EFGH-6789" }],
    [pairsPath + "/deny", { userCode: "EFGH-6789", confirmationToken: "fixture-confirmation" }],
  ]);
  assert.match(previewText(view), /No pending host connectors\. Run ostrom connect on a machine to pair\./);
});

test("Control validates and confirms changes to the global connector credential expiry cap", async () => {
  const settingsPath = "/v1/m4/settings";
  let saved = connectorSettingsFixture.credentialTtlDays;
  const { browser, view, announce, foreground } = await shellUpdateBrowser("#control/pairing", (path, options) => {
    if (path === "/v1/m4/hosts") return { hosts: [{
      id: "fixture-connector", hostLabel: "Fixture connector", connectorKind: "t3", transport: "outbound_connector",
      status: "reachable", connectorConnected: true, capabilities: ["unlink"],
      daysRemaining: saved === 30 ? 29 : 3, expiryWarning: saved === 30 ? "none" : "expiring_soon",
    }] };
    if (path === "/v1/m4/connector-pairings") return { pairings: [] };
    if (path === "/v1/m4/confirmations") return { confirmationToken: "fixture-confirmation" };
    if (path === settingsPath) {
      if (options.method === "POST") saved = JSON.parse(String(options.body)).credentialTtlDays;
      return { ...connectorSettingsFixture, credentialTtlDays: saved, updatedBy: saved === 30 ? null : "Fixture owner" };
    }
    return [];
  });
  const days = previewNodes(view).find(({ type }) => type === "number");
  assert(days);
  assert.deepEqual([days.min, days.max, days.step, days.value], ["1", "365", "1", "30"]);
  assert.match(previewText(view), /Current cap · 30 days/);
  const save = controlTestButton(view, "Save expiry cap");
  for (const invalid of ["", "0", "366", "1.5"]) {
    days.value = invalid;
    await save.events.get("click")?.();
    assert.match(previewText(view), /Enter a whole number from 1 to 365 days/);
  }
  assert.deepEqual(controlTestPosts(browser), []);
  controlTestButton(view, "7d").events.get("click")?.();
  assert.equal(days.value, "7");
  announce();
  foreground();
  assert.equal(browser.reloads, 0, "the preset is unapplied until saved");
  await save.events.get("click")?.();
  await browserTurn();
  assert.deepEqual(controlTestPosts(browser), [["/v1/m4/confirmations", { action: "credential_ttl_update" }]]);
  const confirmation = previewNodes(view).find(({ className }) => className.includes("control-confirm"));
  assert(confirmation);
  assert.match(previewText(confirmation), /Change the global cap from 30 to 7 days/);
  await controlTestButton(confirmation, "Save expiry cap").events.get("click")?.();
  await browserTurn();
  assert.deepEqual(controlTestPosts(browser)[1], [settingsPath, { credentialTtlDays: 7, confirmationToken: "fixture-confirmation" }]);
  assert.match(previewText(view), /Current cap · 7 days Updated by Fixture owner · 2026-12-01 09:00 UTC/);
  assert.match(previewText(view), /Expiring in 3d/);
  foreground();
  assert.equal(browser.reloads, 1, "the saved expiry cap is clean");
});

test("Control keeps legacy pairing and host status visible when owner-only reads are denied", async () => {
  const browser = await previewFunctions(true, (path) => {
    if (path === "/v1/m4/hosts") return { hosts: [{
      id: "fixture-oauth", hostLabel: "Fixture OAuth machine", connectorKind: "t3", transport: "inbound_oauth",
      status: "reachable", capabilities: ["pair_oauth", "unlink"],
    }] };
    if (path === "/v1/m4/connector-pairings") throw Object.assign(new Error("Denied"), { status: 403, code: "owner_identity_required" });
    if (path === "/v1/m4/settings") throw Object.assign(new Error("Denied"), { status: 403, code: "policy_unconfigured" });
    return [];
  }, { hash: "#control/pairing" });
  await browserTurn();
  const content = previewText(browser.element("view"));
  assert.match(content, /A verified owner sign-in through Cloudflare Access is required/);
  assert.match(content, /Dashboard access was denied/);
  assert.match(content, /Fixture OAuth machine T3 Code · reachable OAuth/);
  assert.match(content, /Pair new machine.*Browser approval.*12-character host code/);
});

test("read-only preview serves prefixed reads and rejects writes before the upstream socket", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ostrom-readonly-preview-"));
  const socketPath = join(directory, "api.sock");
  const tokenFile = join(directory, "dashboard.token");
  const token = "b".repeat(64);
  await writeFile(tokenFile, token, { mode: 0o600 });
  const calls: [method: string | undefined, path: string | undefined][] = [];
  const upstream = createServer((incoming, outgoing) => {
    calls.push([incoming.method, incoming.url]);
    outgoing.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(socketPath, resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  const publicUrl = "https://dashboard.example";
  const corsOrigin = "https://decisions.example";
  const dashboard = await startPlatformDashboard({ socketPath, readOnly: true, publicUrl, tokenFile, allowedDecisionOrigins: [corsOrigin] });
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const headers = { authorization: `Bearer ${token}`, host: "dashboard.example" };
  for (const path of ["/preview", "/preview/"]) {
    const page = await read(url, path, headers);
    assert.equal(page.status, 200);
    assert.equal(page.headers["x-robots-tag"], "noindex, nofollow");
    assert.match(page.body, /<html lang="en" data-auth="proxy" data-preview-readonly="1">/);
  }
  const head = await read(url, "/preview/", headers, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers["x-robots-tag"], "noindex, nofollow");
  assert.equal(head.body, "");
  assert.equal((await read(url, "/preview/", { host: "dashboard.example" })).status, 401);

  for (const path of ["/preview/manifest.webmanifest", "/preview/icons/icon-192.png"]) {
    assert.equal((await read(url, path, headers)).status, 200, path);
  }
  for (const path of ["/preview/sw.js", "/sw.js", "/preview/v1/hayek/decisions", "/v1/hayek/decisions"]) {
    assert.equal((await read(url, path, headers)).status, 404, path);
  }
  for (const [method, path] of [
    ["POST", "/preview/v1/m4/confirmations"],
    ["POST", "/preview/v1/m4/hosts/pair/start"],
    ["POST", "/preview/v1/decisions/d1/resolve"],
    ["POST", "/v1/m4/confirmations"],
    ["DELETE", "/preview/v1/dashboard"],
    ["OPTIONS", "/preview/v1/decisions"],
    ["CONNECT", "dashboard.example:443"],
  ] as const) {
    const response = await read(url, path, { ...headers, origin: corsOrigin }, method);
    assert.equal(response.status, 403, `${method} ${path}`);
    assert.equal(response.headers["x-robots-tag"], "noindex, nofollow");
    if (method !== "CONNECT") assert.equal(response.body, "Read-only preview");
    assert.equal(response.headers["access-control-allow-origin"], undefined);
  }
  assert.deepEqual(calls, []);
  const readPath = "/preview/v1/dashboard?tz=UTC";
  const get = await read(url, readPath, headers);
  assert.equal(get.status, 200);
  assert.deepEqual(JSON.parse(get.body), { ok: true });
  const apiHead = await read(url, readPath, headers, "HEAD");
  assert.equal(apiHead.status, 200);
  assert.equal(apiHead.body, "");
  assert.deepEqual(calls, [["GET", "/v1/dashboard?tz=UTC"], ["GET", "/v1/dashboard?tz=UTC"]]);
});

test("dashboard requires public authentication for non-loopback hosts and excludes Hayek from read-only preview", async () => {
  const socketPath = "/unused";
  await assert.rejects(startPlatformDashboard({ socketPath, listenHost: "localhost" }), /listen host must be an IP address/);
  await assert.rejects(startPlatformDashboard({ socketPath, listenHost: "0.0.0.0" }), /non-loopback listen host requires a public URL/);
  await assert.rejects(startPlatformDashboard({ socketPath, readOnly: true,
    hayekAccess: { teamDomain: "https://team.cloudflareaccess.com", aud: "hayek" } }), /read-only mode does not support Hayek Access/);
});

test("the dashboard logs upstream timeouts, connection failures and 502 responses", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ostrom-proxy-test-"));
  const socketPath = join(directory, "api.sock");
  let proxied = Promise.withResolvers<void>();
  let upstreamClosed = Promise.withResolvers<void>();
  const upstream = createServer((incoming, outgoing) => {
    if (incoming.url?.startsWith("/v1/checkpoints?")) {
      outgoing.once("close", upstreamClosed.resolve);
      if (incoming.url.includes("stream=1")) outgoing.writeHead(200).write('{"items":[');
      proxied.resolve();
      return;
    }
    if (incoming.url === "/v1/dashboard") return;
    if (incoming.url?.startsWith("/v1/health/summary")) {
      incoming.socket.destroy();
      return;
    }
    outgoing.writeHead(502).end('{"error":"upstream unavailable"}');
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(socketPath, resolve);
  });
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const dashboard = await startPlatformDashboard({ socketPath });
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const authorization = "Bearer " + new URLSearchParams(url.hash.slice(1)).get("token");
  const log = t.mock.method(console, "error", (..._args: unknown[]) => {});

  for (const stream of [false, true]) {
    const started = Promise.withResolvers<void>();
    const client = request(new URL(`/v1/checkpoints?limit=25&stream=${Number(stream)}`, url), { headers: { authorization } });
    client.once("error", () => {}); // The deliberate disconnect can emit ECONNRESET on the caller.
    client.once("response", (response) => {
      response.on("error", () => {});
      started.resolve();
    });
    client.end();
    await proxied.promise;
    if (stream) await started.promise;
    assert(client.socket);
    client.socket.destroy();
    await upstreamClosed.promise;
    await browserTurn();
    assert.equal(log.mock.callCount(), 0);
    proxied = Promise.withResolvers<void>();
    upstreamClosed = Promise.withResolvers<void>();
  }

  for (const [path, pathname, reason] of [
    ["/v1/dashboard", "/v1/dashboard", "ETIMEDOUT"],
    ["/v1/health/summary?private=fixture-query", "/v1/health/summary", "ECONNRESET"],
    ["/v1/lanes/fixture-identifier", "/v1/lanes/[redacted]", "Upstream HTTP 502"],
  ] as const) {
    const result = await read(url, path, { authorization });
    assert.equal(result.status, 502);
    const call = log.mock.calls.at(-1);
    assert(call);
    const { elapsedMs } = call.arguments[1] as { elapsedMs: number };
    assert.deepEqual(call.arguments, ["Platform API proxy failure", { method: "GET", pathname, elapsedMs, reason }]);
    assert(Number.isInteger(elapsedMs) && elapsedMs >= 0);
    if (reason === "ETIMEDOUT") assert(elapsedMs >= 4_900);
  }
  assert.equal(log.mock.callCount(), 3);
});

test("the dashboard forwards Access assertions on dashboard summaries and M4 reads", async (t) => {
  const { socketPath, publicUrl } = await publicOptions(t);
  const access = fixtureAccess();
  const assertion = access.assertion("fixture-owner@example.test");
  const upstream = createServer((incoming, outgoing) => {
    const received = incoming.headers["cf-access-jwt-assertion"];
    outgoing.writeHead(200).end(JSON.stringify({ forwarded: received === assertion, present: received !== undefined }));
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(socketPath, resolve);
  });
  t.after(() => new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())));
  const dashboard = await startPlatformDashboard({ socketPath, publicUrl, cfAccess: access.options });
  t.after(() => dashboard.close());
  const base = new URL(dashboard.url);
  const headers = { host: new URL(publicUrl).host, "cf-access-jwt-assertion": assertion };
  for (const path of ["/v1/dashboard", "/v1/health/summary", "/v1/m4/hosts/fixture-host/projects", "/v1/m4/hosts/fixture-host/models",
    "/v1/m4/hosts/fixture-host/sessions", "/v1/m4/audit?limit=1"]) {
    const response = await read(base, path, headers);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { forwarded: true, present: true });
  }
  const response = await read(base, "/v1/hosts", headers);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { forwarded: false, present: false });
});

test("M4 dashboard-sensitive reads require Access-authenticated owners and writes also require same origin", async (t) => {
  const owner = "fixture-owner@example.test";
  const other = "fixture-viewer@example.test";
  const chief = "fixture-chief";
  const t3 = await mockT3(t);
  const accessFixture = fixtureAccess();
  const subject = "fixture-owner-subject";
  const access = (email: string) => ({ "cf-access-jwt-assertion": accessFixture.assertion(email, { sub: subject }) });
  const options = await publicOptions(t);
  const pin = join(dirname(options.socketPath), "ostrom", "owner-sub.pin");
  const store = PlatformStore.open(":memory:");
  const api = await startPlatformApiServer({
    store, socketPath: options.socketPath, fetchAccessJwks: accessFixture.options.fetchJwks, env: {
      ...accessFixture.env,
      XDG_STATE_HOME: dirname(options.socketPath),
      OSTROM_M4_CHIEF_PM_SESSION_ID: chief,
      OSTROM_M4_OWNER_EMAILS: owner,
      OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: "fixture-environment",
      XDG_CONFIG_HOME: dirname(options.socketPath),
      OSTROM_M4_OAUTH_REDIRECT_URI: t3.redirectUri,
    },
  });
  const dashboard = await startPlatformDashboard({
    socketPath: options.socketPath, publicUrl: options.publicUrl,
    cfAccess: accessFixture.options,
  });
  t.after(async () => {
    await dashboard.close();
    await api.close();
    store.close();
  });
  const base = new URL(dashboard.url);
  const headers = {
    host: new URL(options.publicUrl).host, origin: options.publicUrl,
    "content-type": "application/json", "sec-fetch-site": "same-origin", "x-ostrom-decision": "1",
  };
  assert.equal((await read(base, "/v1/dashboard", { ...headers, ...access(other) })).status, 200);
  await assert.rejects(stat(pin), { code: "ENOENT" });
  assert.equal((await read(base, "/v1/dashboard", { ...headers, ...access(owner) })).status, 200);
  assert.equal(await readFile(pin, "utf8"), subject + "\n");
  assert.equal((await stat(pin)).mode & 0o777, 0o600);
  const pairing = {
    actor: owner, confirmed: true, hostLabel: "Fixture host", endpointUrl: t3.endpoint, method: "code",
  };
  const post = (path: string, body: object, extra: OutgoingHttpHeaders = access(owner)) =>
    read(base, path, { ...headers, ...extra }, "POST", JSON.stringify(body));
  const start = "/v1/m4/hosts/pair/start";
  const confirmations = "/v1/m4/confirmations";
  const issue = async (action: string, target: { hostId?: string; sessionId?: string; decisionId?: string } = {}) => {
    const response = await post(confirmations, { action, ...target });
    assert.equal(response.status, 200);
    return JSON.parse(response.body).confirmationToken as string;
  };
  assert.equal((await post(confirmations, { action: "pair_start" }, {})).status, 403);
  assert.equal((await post(confirmations, { action: "pair_start" }, { ...access(owner), "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await post(confirmations, { action: "pair_start" }, { ...access(owner), "content-type": "text/plain" })).status, 403);
  assert.equal((await post(confirmations, { action: "x".repeat(16_384) })).status, 403);
  assert.equal((await post(start, pairing, {})).status, 403);
  assert.equal((await post(start, pairing, { ...access(owner), "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await post(start, pairing, { ...access(owner), "content-type": "text/plain" })).status, 403);
  assert.equal((await post(start, { ...pairing, hostLabel: "x".repeat(16_384) })).status, 403);
  assert.equal((await post("/v1/pilot-attempts", pairing)).status, 405);
  assert.equal((await post(start + "/", pairing)).status, 405);
  assert.deepEqual(store.listOperatorAudit(), []);

  const denied = await post(start, pairing, { ...access(other), "cf-access-authenticated-user-email": owner });
  assert.equal(denied.status, 403);
  assert.equal(JSON.parse(denied.body).code, "owner_identity_required");
  assert.equal(store.listOperatorAudit({ action: "pair_start" })[0]?.outcome, "denied");
  const started = await post(start, { ...pairing, actor: other, confirmationToken: await issue("pair_start") });
  assert.equal(started.status, 200);
  const { host, challenge } = JSON.parse(started.body);
  assert.equal(host.createdBy, owner);
  const [startedAudit] = store.listOperatorAudit({ hostId: host.id, action: "pair_start" });
  assert.equal(startedAudit?.actor, owner);
  assert.equal(startedAudit?.outcome, "succeeded");
  const paired = await post(`/v1/m4/hosts/${host.id}/pair/complete`, {
    actor: other, confirmationToken: await issue("pair_approve", { hostId: host.id }),
    challengeId: challenge.id, code: fixturePairCode,
  });
  assert.equal(paired.status, 200);
  assert.equal(JSON.parse(paired.body).host.status, "reachable");

  const send = "/v1/m4/sessions/send";
  const message = { actor: other, hostId: host.id, sessionId: chief.toUpperCase(), confirmed: true, message: "Fixture follow-up" };
  const protectedWrite = await post(send, { ...message, clientRequestId: "x".repeat(2_000) + "\u0000",
    confirmationToken: await issue("send", { hostId: host.id, sessionId: message.sessionId }) });
  assert.equal(protectedWrite.status, 403);
  assert.equal(JSON.parse(protectedWrite.body).code, "chief_pm_protected");
  assert.equal(t3.calls.length, 0);
  const [audit] = store.listOperatorAudit({ action: "send" });
  assert.equal(audit?.outcome, "denied");
  assert.equal(audit?.actor, owner);
  assert.equal(audit?.clientRequestId, null);
  const allowed = await post(send, { ...message, sessionId: fixtureThread.threadId, mode: "steer",
    confirmationToken: await issue("send", { hostId: host.id, sessionId: fixtureThread.threadId }) });
  assert.equal(allowed.status, 200);
  assert.equal(JSON.parse(allowed.body).mode, "queue");
  assert.equal(t3.calls.at(-1)?.args.mode, "queue");

  const ownerHeaders = access(owner);
  const ownerAssertion = ownerHeaders["cf-access-jwt-assertion"];
  const rejected = [{}, { "cf-access-jwt-assertion": ownerAssertion.replace(/[^.]+$/, "tampered") }, access(other)];
  const hostPath = `/v1/m4/hosts/${host.id}`;
  for (const [path, field] of [[hostPath + "/projects", "projects"], [hostPath + "/models", "providers"],
    [hostPath + "/sessions", "sessions"], ["/v1/m4/audit?limit=1", "entries"]] as const) {
    for (const extra of rejected) assert.equal((await read(base, path, { ...headers, ...extra })).status, 403, path);
    const response = await read(base, path, { ...headers, ...ownerHeaders });
    assert.equal(response.status, 200, path);
    assert.equal(JSON.parse(response.body)[field].length, 1, path);
  }
  const decision = store.createDecision({
    authority: "owner", category: "release", urgency: "blocking_today", title: "Fixture decision",
    recommendation: "Continue the fixture rollout", requestedBy: "fixture-team",
  });
  const decisionPath = `/v1/m4/decisions/${decision.id}/resolve`;
  const confirmationToken = await issue("decision_approve", { decisionId: decision.id });
  const payload = { action: "approve", confirmationToken, actor: other };
  const auditBeforeLegacy = store.listOperatorAudit();
  assert.equal((await post(`/v1/decisions/${decision.id}/resolve`, payload)).status, 404);
  assert.deepEqual(store.listOperatorAudit(), auditBeforeLegacy);
  for (const [index, extra] of rejected.entries()) {
    const denied = await post(decisionPath, payload, extra);
    assert.equal(denied.status, index === 2 ? 403 : 401);
    assert.equal(JSON.parse(denied.body).code, "owner_identity_required");
  }
  assert.equal((await post(decisionPath, payload, { ...access(owner), "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal(store.getDecision(decision.id)?.status, "pending");
  const approved = await post(decisionPath, payload);
  assert.equal(approved.status, 200);
  assert.equal(JSON.parse(approved.body).decidedBy, owner);
  assert.equal(JSON.parse(approved.body).status, "approved");
  assert.deepEqual(store.listOperatorAudit({ action: "decision_approve" }).map(({ outcome }) => outcome), ["succeeded"]);
  const replay = await post(decisionPath, payload);
  assert.equal(replay.status, 409);
  const auditId = JSON.parse(replay.body).audit_id;
  assert.match(auditId, /^audit_/);
  assert.equal((await read(base, `/v1/decisions/audit/${auditId}`, { ...headers, ...access(owner) })).status, 404);
  const retractToken = await issue("decision_retract", { decisionId: decision.id });
  const retracted = await post(`/v1/m4/decisions/${decision.id}/retract`, {
    action: "retract", confirmationToken: retractToken, note: "Retest first",
  });
  assert.equal(retracted.status, 200);
  assert.equal(JSON.parse(retracted.body).status, "retracted");
});

test("a local dashboard bearer without an authenticated owner email cannot write M4", async (t) => {
  const options = await publicOptions(t);
  const store = PlatformStore.open(":memory:");
  const access = fixtureAccess();
  const api = await startPlatformApiServer({
    store, socketPath: options.socketPath, fetchAccessJwks: access.options.fetchJwks,
    env: { ...access.env, OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_OWNER_EMAILS: "fixture-owner@example.test" },
  });
  const dashboard = await startPlatformDashboard({ socketPath: options.socketPath });
  t.after(async () => {
    await dashboard.close();
    await api.close();
    store.close();
  });
  const url = new URL(dashboard.url);
  const actor = "fixture-owner@example.test";
  const token = new URLSearchParams(url.hash.slice(1)).get("token");
  assert(token);
  const path = "/v1/m4/hosts/pair/start";
  const headers = { "content-type": "application/json", "cf-access-authenticated-user-email": actor };
  const body = JSON.stringify({ actor, confirmed: true });
  assert.equal((await read(url, path, headers, "POST", body)).status, 401);
  const response = await read(url, path, { ...headers, authorization: "Bearer " + token }, "POST", body);
  assert.equal(response.status, 403);
  assert.equal(JSON.parse(response.body).code, "owner_identity_required");
  const [denial] = store.listOperatorAudit({ action: "pair_start" });
  assert.equal(denial?.outcome, "denied");
  assert.equal(denial?.actor, "unverified");
});

test("Factory UI and digest name delivery metrics by their denominators", async () => {
  for (const path of ["./dashboard-v2.html", "./digest.ts", "../mobile/view-models.ts"]) {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    assert.doesNotMatch(source,
      /shipped units?|shipped today|cost \/ (?:shipped )?units?|interactions \/ unit|\b(?:shippedUnits(?:7d)?|costPer(?:Shipped)?Unit|interactionsPerUnit|responsesPerUnit)\b/i, path);
  }
});

test("rollup spend views label paused figures with their UTC observation time", async () => {
  const fixture = operationsFixture();
  const observedAt = "2026-12-06T05:50:39Z";
  for (const rollupPaused of [true, false]) {
    const status = { rollupPaused, observedAt };
    const responses = (path: string) => {
      const data = fixture.responseFor(path);
      const resource = path.split("?")[0];
      if (resource === "/v1/spend/summary") return { ...Object(data), ...status };
      if (["/v1/dashboard", "/v1/factory", "/v1/lanes/platform/detail"].includes(resource!)) {
        return { ...Object(data), todayPricedUsd: 7, spend: { ...Object(data).spend, ...status, costPerGoalDone: 2 } };
      }
      return data;
    };
    for (const [hash, selector] of [["#home", ".pulse-spend-row"], ["#analytics/cost", ".kpi-grid"],
      ["#factory", ".stat-row"], ["#lane/platform?tab=activity", ".subtabs"]] as const) {
      const browser = await previewFunctions(true, responses, { hash });
      await browserTurn();
      const view = browser.element("view");
      assert(view.querySelector(selector), hash);
      if (hash === "#home") assert.equal(view.querySelector(".pulse-tile-cost"), undefined);
      const text = previewText(view);
      assert.equal(text.includes("as of 2026-12-06 05:50 UTC, rollup paused"), rollupPaused && hash !== "#home" && hash !== "#analytics/cost", hash);
    }
  }
});

test("spend views preserve each backing source's observation time and availability", async (t) => {
  const times = spendObservationFixture;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(times.now) });
  for (const scenario of ["unequal", "missing", "empty"] as const) {
    await t.test(scenario, async (subtest) => {
      const store = PlatformStore.open(":memory:", { now: () => times.now });
      subtest.after(() => store.close());
      seedSpendObservation(store, scenario);
      const unequal = scenario === "unequal";
      const respond = async (path: string) => {
        const response = await dispatchPlatformRequest(store, "GET", path, async () => undefined);
        if (scenario === "missing" && path === "/v1/semon/analytics") {
          // The UI tolerates missing totals independently of Semon's current required-number contract.
          const { spend, ...data } = response.body as ReturnType<typeof readSemonAnalytics>;
          return { ...data, spend: { ...spend, totals: { today: { metered_exact_usd: null } } } };
        }
        return response.body;
      };
      for (const hash of ["#home", "#analytics/cost?range=7d", "#factory", "#lane/release-engineering?tab=activity"]) {
        const pending: Promise<unknown>[] = [];
        const browser = await previewFunctions(true, (path) => {
          const response = respond(path);
          pending.push(response);
          return response;
        }, { hash, timeZone: "UTC", globals: { Date } });
        await browserTurn();
        await Promise.all(pending);
        await browserTurn();
        const view = browser.element("view");
        const text = previewText(view);
        if (hash === "#home") {
          const todayTile = view.querySelector(".pulse-spend-row");
          assert(todayTile, text || browser.element("snapshot-banner").textContent);
          assert.equal(view.querySelector(".pulse-tile-cost"), undefined);
          assert.equal(todayTile.querySelector("strong")?.textContent, unequal ? "$52.65 today" : "Today's spend unavailable");
          assert.equal(todayTile.querySelector(".pulse-detail")?.textContent, "Detail ›");
        } else if (hash.startsWith("#analytics")) {
          const cost = analyticsPanelsOf(view)[1];
          assert(cost, text || browser.element("snapshot-banner").textContent);
          assertNoCostJargon(cost);
          const kpis = cost.querySelectorAll(".kpi-cell");
          const primary = kpis.find(({ dataset }) => dataset.drillTarget === "spend");
          assert.equal(primary?.querySelector(".kpi-val")?.textContent, unequal ? "$52.65" : "Unavailable");
          assert.equal(kpis.filter((cell) => /spend$/i.test(cell.querySelector(".kpi-lbl")?.textContent ?? "")).length, 1);
          assert.doesNotMatch(previewText(cost.querySelector(".panel-body")!), /as of|synced/i);
          if (!unequal) {
            assert.match(previewText(cost), /Spend ratios unavailable — spend updates are paused/);
            assert.equal(cost.querySelectorAll(".analytics-multiple").length, 0);
          }
          browser.navigate("#system?tab=data-health");
          await browserTurn();
          await Promise.all(pending);
          await browserTurn();
          const healthCard = view.querySelector(".data-health");
          assert(healthCard);
          const health = previewText(healthCard);
          if (unequal) {
            assert.match(health, /Today .*as of 2026-12-04 10:20 UTC, rollup paused(?: · stale)? \$52\.65/);
            assert.match(health, /Semon · Codex Updated .*14:19 UTC/);
          } else assert.match(health, /Today .*rollup paused Unavailable/);
          if (scenario === "empty") assert.match(previewText(view), /Semon · Not connected \(optional\)/);
          else {
            const live = previewText(view.querySelector(".live-semon-spend")!);
            assert.match(live, /Semon API snapshot 12 · as of 2026-12-04 14:18 UTC/);
            if (!unequal) assert.match(live, /Last 24h Unavailable .*Today Unavailable/);
          }
        } else if (hash === "#factory") {
          if (unequal) {
            assert.match(text, /as of 2026-12-04 11:20 UTC, rollup paused/);
            assert.match(text, /Today \$52\.65 as of 2026-12-04 10:20 UTC, rollup paused/);
            assert.match(text, /Month \$0\.00 as of 2026-12-04 12:20 UTC, rollup paused/);
          } else {
            assert.match(text, /Today Unavailable rollup paused.*This Week Unavailable rollup paused.*Month Unavailable rollup paused/);
            assert.doesNotMatch(text, /as of .*rollup paused/);
          }
        } else {
          assert.match(text, unequal ? /This week · \$17\.00 · .*as of 2026-12-03 13:20 UTC, rollup paused/
            : /This week · Unavailable · rollup paused/);
          assert.doesNotMatch(text, /12:20 UTC|This week · — · unknown/);
        }
      }
    });
  }
});

test("Analytics Health renders distinct cost classes, observations, and the shadow advisory card", async (t) => {
  const now = "2026-12-05T12:00:00.000Z";
  const fixture = analyticsFixture(t, now);
  for (let index = 0; index < 4; index++) fixture.store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Host limit fixture" });
  const options = { now, liveSpend: controlModelSpendFixture(now) };
  recordControlModelEvaluation(fixture.store, options);
  const data = readControlModelHealth(fixture.store, options);
  const path = "/v1/control-model/health";
  const browser = await previewFunctions(true, (url) => url === path ? data : fixture.responseFor(url),
    { hash: "#analytics/health", mobile: true, globals: fixture.globals });
  await browserTurn();
  const view = browser.element("view");
  const panel = analyticsPanelsOf(view)[4]!;
  assert.equal(panel.hidden, false);
  const cards = panel.querySelectorAll(".band");
  assert.deepEqual(cards.map((card) => card.querySelector("h2")?.textContent), [
    "System Health (Shadow)", "Spend ÷ outputs finished", "Quality", "Throughput", "Delivery flow", "Coordination load",
    "Advisory Rules (R1–R6 · Shadow Only)",
  ]);
  assert.match(previewText(cards[0]!), /Shadow mode · Read-only · No actuation.*Known signal gaps.*Per-agent identity.*Semon rework-to-deliverable join/);
  assert.equal(cards[0]?.querySelector("time")?.getAttribute("datetime"), now);
  const [exact, plan, proxy] = cards[1]!.querySelectorAll(".health-money-row").map(previewText);
  assert.match(exact!, /Exact real compute.*\$6\.00\/PR.*live/);
  assert.match(plan!, /Subscription list-price shadow.*\$10\.00\/PR.*partial/);
  assert.equal(proxy, "Proxy & cache-unknown band band held after 3 QA fails on legacy-producer rollups missing");
  assert.match(previewText(cards[1]!), /Window spend ÷ outputs finished \(not per-output cost\)\./);
  assert.doesNotMatch(previewText(cards[1]!), /\$16\.00\/PR/);
  assert.match(previewText(cards[1]!), /Semon \/api\/analytics\/spend.*observed just now.*fleet-wide accepted-deliverable denominator/);
  const pills = panel.querySelectorAll(".pill");
  assert.deepEqual(pills.filter((item) => item.classList.contains("good")).map(previewText), ["live"]);
  assert(pills.some((item) => item.classList.contains("warn") && item.textContent === "missing"));
  const advisory = cards[6]!;
  assert.match(previewText(advisory), /Shadow only · ±10% deadband · 2-window confirmation · No actuation/);
  const rules = advisory.querySelectorAll(".advisory-rule");
  assert.equal(rules.length, 6);
  assert.match(previewText(rules[0]!), /R1.*Recommend Immediate agent_count.*Shed discretionary host load/);
  assert.match(previewText(rules[2]!), /R3.*Warn 1\/2 agent_count\+model_mix/);
  assert.match(previewText(rules[5]!), /R6.*Hold 0\/2.*chief_p90_queue_wait.*per_agent_identity/);
  const log = advisory.querySelector("details")!;
  assert.equal(log.open, false);
  assert.match(previewText(log.querySelector("summary")!), /Recent shadow log · 6 rows recorded/);
  assert.equal(log.querySelector("time")?.getAttribute("datetime"), now);
  assert.equal(log.querySelectorAll("li").length, 6);
});

test("Analytics Health shows loading and retryable failures independently of the other tabs", async (t) => {
  const now = "2026-12-05T12:00:00.000Z";
  const fixture = analyticsFixture(t, now);
  const health = readControlModelHealth(fixture.store, { now });
  const pending = Promise.withResolvers<Response>();
  let requests = 0;
  const browser = await previewFunctions(true, fixture.responseFor, {
    hash: "#analytics/health", globals: fixture.globals, trackConnections: true,
    respond: (url) => {
      if (url !== "/v1/control-model/health") return;
      requests++;
      if (requests === 1) return pending.promise;
      return Response.json(requests === 2 ? { mode: "shadow_readout", generatedAt: now } : health, {
        headers: { "X-Ostrom-Cache-Scope": accessCacheScope },
      });
    },
  });
  await browserTurn();
  const view = browser.element("view");
  const panels = analyticsPanelsOf(view);
  const panel = panels[4]!;
  const tabs = analyticsTabsOf(view);
  function otherTabsStayUsable() {
    for (const [index, label] of [[0, /Interactions \/ merged PR/], [1, /Spend Unavailable|Spend [\s\S]*\$/], [2, /Feedback Loops/], [3, /Adoption/]] as const) {
      tabs[index]?.events.get("click")?.();
      assert.equal(panels[index]?.hidden, false);
      assert.match(previewText(panels[index]!), label);
    }
    tabs[4]?.events.get("click")?.();
    assert.equal(panel.hidden, false);
  }
  assert.equal(requests, 1);
  assert.match(previewText(panel), /Loading system health…/);
  assert.equal(panel.querySelector(".band")?.attrs.get("aria-busy"), "true");
  assert.doesNotMatch(previewText(panel), /unavailable|Could not load|Not computed yet/i);
  otherTabsStayUsable();

  pending.resolve(new Response(null, { status: 503 }));
  await browserTurn();
  assert.match(previewText(panel), /Could not load system health readout\..*HTTP 503/);
  assert.doesNotMatch(previewText(panel), /Loading system health|Not computed yet/);
  otherTabsStayUsable();
  const retry = () => {
    const button = panel.querySelector("button");
    assert.equal(button?.textContent, "Retry");
    button?.events.get("click")?.();
    assert.match(previewText(panel), /Loading system health…/);
  };
  retry();
  await browserTurn();
  assert.match(previewText(panel), /Could not load system health readout\..*invalid system health readout/);
  otherTabsStayUsable();
  retry();
  await browserTurn();
  assert.equal(requests, 3);
  assert.equal(panel.querySelectorAll(".band").length, 7);
  assert.match(previewText(panel), /Not computed yet/);
  assert.doesNotMatch(previewText(panel), /Loading system health|Could not load/);
});

test("Analytics Health distinguishes uncomputed values from measured zero in all five cards", async (t) => {
  const now = "2026-12-05T12:00:00.000Z";
  const fixture = analyticsFixture(t, now);
  const empty = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => empty.close());
  const missing = readControlModelHealth(empty, { now });
  const measured = structuredClone(missing);
  Object.assign(measured.costPerDeliverable.exactRealCompute, {
    usd7d: 0, usdToday: 0, status: "live", weekStatus: "live", todayStatus: "live", observedAt: now, todayObservedAt: now,
  });
  Object.assign(measured.quality.firstPassCi, { passRate7d: 0, observedPrs: 1, failedPrs: 1 });
  measured.quality.incidents.activeHostAlerts = 0;
  Object.assign(measured.throughput, { completedTasks30d: 0, tasksStatus: "partial", tasksObservedAt: now });
  Object.assign(measured.coordinationLoad, { taggedMessages7d: 0, messagesPerMergedPr7d: 0, messagesPerGoalDone7d: 0 });

  async function rowsFor(health: typeof missing) {
    const browser = await previewFunctions(true,
      (url) => url === "/v1/control-model/health" ? health : fixture.responseFor(url),
      { hash: "#analytics/health", globals: fixture.globals });
    await browserTurn();
    const panel = analyticsPanelsOf(browser.element("view"))[4]!;
    const cards = panel.querySelectorAll(".band").slice(1, -1);
    assert.equal(cards.length, 5);
    for (const card of cards) assert.doesNotMatch(previewText(card), /—/);
    return new Map(panel.querySelectorAll(".analytics-row").map((row) =>
      [row.children[0]?.textContent, previewText(row.children[1]!)]));
  }
  const emptyRows = await rowsFor(missing);
  for (const label of ["Exact real compute", "Subscription list-price shadow", "CI first-pass (rollup)", "CI-verified merges",
    "QA first-pass", "Rework cost", "Owner-action SLO", "Completed tasks (30d)", "Owner decision wait", "Task turnaround",
    "Worker active time", "Dispatch to merge", "Goal cycle", "Merge to live", "Tagged messages", "Messages to Chief",
    "Routine direct", "Mean pickup", "Chief p90 queue wait", "Lane to Chief / Chief to owner", "Queue backlog"]) {
    assert.equal(emptyRows.get(label), "Not computed yet", label);
  }
  assert.equal(emptyRows.get("Outputs finished (7d)"), "0 PRs · 0 goals");
  assert.match(emptyRows.get("Merged PRs (7d)") ?? "", /^0 · 0 PRs\/day/);
  assert.match(emptyRows.get("Completed goals (7d)") ?? "", /^0 · 0 goals\/day/);
  assert.match(emptyRows.get("Rework") ?? "", /^0 multi-fail/);
  assert.equal(emptyRows.get("Host alerts"), "Not computed yet · 0 limit events (7d)");
  const zeroRows = await rowsFor(measured);
  assert.match(zeroRows.get("Exact real compute") ?? "", /^\$0\.00 in 7d · \$0\.00 today/);
  assert.equal(zeroRows.get("CI first-pass (rollup)"), "0% · 1/1 failed");
  assert.equal(zeroRows.get("Host alerts"), "0 active · 0 limit events (7d)");
  assert.equal(zeroRows.get("Completed tasks (30d)"), "0 · partial");
  assert.equal(zeroRows.get("Tagged messages"), "0 · 0/PR · 0/goal");
});

test("Analytics Health warns on stale spend and displays its historical values and age", async (t) => {
  const now = "2026-12-05T12:00:00.000Z";
  const observedAt = "2026-11-05T12:00:00.000Z";
  const fixture = analyticsFixture(t, now);
  const data = readControlModelHealth(fixture.store, { now, liveSpend: controlModelSpendFixture(observedAt) });
  const browser = await previewFunctions(true, (url) => url === "/v1/control-model/health" ? data : fixture.responseFor(url),
    { hash: "#analytics/health", mobile: true, globals: fixture.globals });
  await browserTurn();
  const panel = analyticsPanelsOf(browser.element("view"))[4]!;
  const cost = panel.querySelectorAll(".band")[1]!;
  const [exact, plan] = cost.querySelectorAll(".health-money-row");
  assert.match(previewText(exact!), /\$12\.00 in 7d · \$3\.00 today \(stale\) · \$6\.00\/PR/);
  assert.match(previewText(plan!), /\$20\.00 in 7d · \$7\.00 today \(stale\) · \$10\.00\/PR/);
  const stalePills = cost.querySelectorAll(".pill").filter((pill) => pill.textContent === "stale");
  assert.equal(stalePills.length, 3);
  assert(stalePills.every((pill) => pill.classList.contains("warn") && !pill.classList.contains("good")));
  const observation = cost.querySelector("time");
  assert.equal(observation?.getAttribute("datetime"), observedAt);
  assert.match(observation?.textContent ?? "", /observed 30d ago/);
});

test("Analytics Health labels cached today spend stale beside healthy weekly spend", async (t) => {
  const cachedAt = "2026-12-05T12:00:00.000Z";
  const now = new Date(Date.parse(cachedAt) + 60_001).toISOString();
  const fixture = analyticsFixture(t, now);
  const liveSpend = {
    ...controlModelSpendFixture(now),
    today: controlModelSpendFixture(cachedAt).today,
    stale: { today: true, "7d": false, "30d": false },
  };
  const data = readControlModelHealth(fixture.store, { now, liveSpend });
  const browser = await previewFunctions(true, (url) => url === "/v1/control-model/health" ? data : fixture.responseFor(url),
    { hash: "#analytics/health", mobile: true, globals: fixture.globals });
  await browserTurn();
  const cost = analyticsPanelsOf(browser.element("view"))[4]!.querySelectorAll(".band")[1]!;
  const [exact, plan] = cost.querySelectorAll(".health-money-row");
  assert.match(previewText(exact!), /\$12\.00 in 7d · \$3\.00 today \(stale\) · \$6\.00\/PR/);
  assert.match(previewText(plan!), /\$20\.00 in 7d · \$7\.00 today \(stale\) · \$10\.00\/PR/);
  for (const row of [exact, plan]) {
    const pill = row?.querySelector(".pill");
    assert.equal(pill?.textContent, "stale");
    assert(pill.classList.contains("warn"));
  }
  assert.match(previewText(cost), /Today's live Semon spend refresh failed\. Showing a cached observation \(1m old\)/);
  assert.equal(cost.querySelector("time")?.getAttribute("datetime"), now);
});
