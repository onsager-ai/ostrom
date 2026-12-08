import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import {
  checkT3FramingHeaders,
  checkT3SessionCookie,
  probeT3EmbedContract,
  renderT3EmbedBootstrapHtml,
  validateT3EmbedTarget,
} from "./t3-embed.ts";

const validTargets = [
  "/66df18fc-0572-4d18-8a52-92a8eb55e838/144ed10e-de85-4875-91a4-e8dc390d21ae",
  "/env-1/mcp:launch:abc",
  "/env.v1/thread_2@local",
];
const invalidTargets = [
  "https://example.com/a/b",
  "//example.com/a/b",
  "/\\example.com/a/b",
  "/env/../other",
  "/./thread",
  "/../thread",
  "/env/.",
  "/env/..",
  "/env/thread?x=1",
  "/env/thread#frag",
  "/env/thread/extra",
  "/env/thread/",
  "/env//thread",
  "/env/%2e%2e",
  "/env/thread ",
  "/env/thread\n",
  "/env/thr\tead",
  "/env/thread\0",
  "javascript:alert(1)",
  "<script>alert(1)</script>",
  "",
];

test("accepts only two safe relative path segments", () => {
  for (const target of validTargets) assert.equal(validateT3EmbedTarget(target), target);
  for (const target of [...invalidTargets, null, undefined]) {
    assert.equal(validateT3EmbedTarget(target), null, JSON.stringify(target));
  }
});

function runBootstrap(search: string) {
  const calls: string[][] = [];
  const status = { textContent: "" };
  runInNewContext(renderT3EmbedBootstrapHtml().scriptBody, {
    URLSearchParams,
    location: {
      search,
      replace: (target: string) => calls.push(["replace", target]),
    },
    localStorage: {
      setItem: (key: string, value: string) => calls.push(["setItem", key, value]),
    },
    document: {
      getElementById(id: string) {
        assert.equal(id, "status");
        return status;
      },
    },
  });
  return { calls, status };
}

test("bootstrap writes the sidebar preference before navigating", () => {
  for (const target of validTargets) {
    const { calls, status } = runBootstrap(`?to=${encodeURIComponent(target)}`);
    assert.deepEqual(calls, [
      ["setItem", "chat_thread_sidebar_open", "false"],
      ["replace", target],
    ]);
    assert.equal(status.textContent, "");
  }
});

test("bootstrap uses static plain text for invalid or missing targets", () => {
  const queries = invalidTargets.map((target) => `?to=${encodeURIComponent(target)}`);
  for (const search of [...queries, ""]) {
    const { calls, status } = runBootstrap(search);
    assert.deepEqual(calls, [], search);
    assert.deepEqual(status, { textContent: "Invalid embed target." }, search);
  }
});

const ostromOrigin = "https://example.com";
const upstreamCsp = "frame-ancestors 'none'";
const proxiedCsp = `frame-ancestors ${ostromOrigin} 'self'`;

test("bootstrap CSP hashes the exact inline script and requires a canonical HTTPS origin", () => {
  const { html, scriptBody, scriptSha256, cspHeader } = renderT3EmbedBootstrapHtml();
  const inline = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.equal(inline, scriptBody);
  assert.equal(scriptSha256, createHash("sha256").update(scriptBody, "utf8").digest("base64"));
  assert.equal(cspHeader(ostromOrigin), `default-src 'none'; script-src 'sha256-${scriptSha256}'; ${proxiedCsp}`);

  for (const origin of [
    "http://example.com", "https://example.com/", "https://example.com/path",
    "https://example.com?x=1", "https://example.com#", "https://user@example.com",
    "https://", "example.com", "https://example.com:443", " https://example.com",
  ]) {
    assert.throws(() => cspHeader(origin), Error, origin);
  }
});

const pass = { ok: true, drifts: [] };

test("upstream framing requires exact CSP and DENY with case-insensitive names", () => {
  const options = { mode: "upstream_raw" } as const;
  const headers = {
    "Content-TYPE": "text/html; charset=utf-8",
    "CONTENT-Security-Policy": [upstreamCsp],
    "X-Frame-OPTIONS": "DENY",
  };
  assert.deepEqual(checkT3FramingHeaders(headers, options), pass);

  const result = checkT3FramingHeaders({
    ...headers,
    "Content-TYPE": "application/json",
    "CONTENT-Security-Policy": [upstreamCsp, "default-src 'none'"],
    "X-Frame-OPTIONS": undefined,
  }, options);
  assert.deepEqual(result, {
    ok: false,
    drifts: [
      "Content-Type must start with text/html",
      "Content-Security-Policy must equal frame-ancestors 'none'",
      "X-Frame-Options must equal DENY",
    ],
  });
  assert.equal(checkT3FramingHeaders({ ...headers, "X-Frame-OPTIONS": "deny" }, options).ok, false);
  assert.equal(checkT3FramingHeaders({
    ...headers, "CONTENT-Security-Policy": [`${upstreamCsp}; default-src 'none'`],
  }, options).ok, false);
});

test("proxied framing requires exact CSP and no X-Frame-Options", () => {
  const options = { mode: "proxied_spa", ostromOrigin } as const;
  const headers = new Headers({ "content-type": "text/html", "content-security-policy": proxiedCsp });
  assert.deepEqual(checkT3FramingHeaders(headers, options), pass);
  headers.set("content-security-policy", upstreamCsp);
  headers.set("x-frame-options", "");
  assert.deepEqual(checkT3FramingHeaders(headers, options), {
    ok: false,
    drifts: [`Content-Security-Policy must equal ${proxiedCsp}`, "X-Frame-Options must be absent"],
  });
});

test("sandboxed passthrough requires a sandbox directive and no Ostrom origin", () => {
  const options = { mode: "sandboxed_passthrough", ostromOrigin } as const;
  assert.deepEqual(checkT3FramingHeaders({
    "Content-Security-Policy": "default-src 'none'; sandbox allow-downloads",
  }, options), pass);
  assert.deepEqual(checkT3FramingHeaders({
    "Content-Security-Policy": `custom-sandbox; ${proxiedCsp}`,
  }, options), {
    ok: false,
    drifts: [
      "Content-Security-Policy must contain a sandbox directive",
      "Content-Security-Policy must omit the Ostrom origin",
    ],
  });
});

const sessionCookie = "session=value; HttpOnly; Secure; SameSite=Lax; Path=/";

test("session cookies require all four attributes", () => {
  assert.deepEqual(checkT3SessionCookie(sessionCookie), pass);
  for (const [cookie, expected] of [
    [sessionCookie.replace("Lax", "Strict"), "SameSite=Lax"],
    [sessionCookie.replace("Lax", "None"), "SameSite=Lax"],
    [sessionCookie.replace("; HttpOnly", ""), "HttpOnly"],
    [sessionCookie.replace("; Secure", ""), "Secure"],
    [sessionCookie.replace("Path=/", "Path=/api"), "Path=/"],
    [sessionCookie.replace("HttpOnly", "HttpOnly=false"), "HttpOnly"],
    [`${sessionCookie}; SameSite=None`, "SameSite=Lax"],
  ] as const) {
    assert.deepEqual(checkT3SessionCookie(cookie), {
      ok: false,
      drifts: [`Set-Cookie session must include ${expected}`],
    });
  }
  assert.deepEqual(checkT3SessionCookie("session=value"), {
    ok: false,
    drifts: ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"].map((attribute) =>
      `Set-Cookie session must include ${attribute}`),
  });
});

test("session cookie selection matches the name exactly", () => {
  const cookies = ["other=value", sessionCookie];
  assert.deepEqual(checkT3SessionCookie(cookies, "session"), pass);
  assert.equal(checkT3SessionCookie(cookies).drifts.length, 4);
  assert.deepEqual(checkT3SessionCookie(cookies, "sess"), {
    ok: false,
    drifts: ["Set-Cookie sess is missing"],
  });
  assert.deepEqual(checkT3SessionCookie(undefined), { ok: false, drifts: ["Set-Cookie is missing"] });
});

const spaUrl = "https://example.com/env/thread";
const embedUrl = "https://example.com/_ostrom/embed";
const probeOptions = { spaUrl, ostromOrigin, mode: "proxied_spa" } as const;

test("probe uses manual redirects and checks the complete bootstrap response", async () => {
  const calls: unknown[] = [];
  const bootstrap = renderT3EmbedBootstrapHtml();
  const fetcher: typeof fetch = async (input, init) => {
    calls.push([input, init]);
    if (input === spaUrl) {
      return new Response("SPA", { headers: {
        "Content-Type": "text/html",
        "Content-Security-Policy": proxiedCsp,
        "Set-Cookie": sessionCookie,
      } });
    }
    assert.equal(input, embedUrl);
    return new Response(bootstrap.html, { headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": bootstrap.cspHeader(ostromOrigin),
    } });
  };
  assert.deepEqual(await probeT3EmbedContract({ ...probeOptions, embedUrl, fetcher }), pass);
  assert.deepEqual(calls, [[spaUrl, { redirect: "manual" }], [embedUrl, { redirect: "manual" }]]);
});

test("probe reports framing, cookie, and bootstrap drift together", async () => {
  const fetcher: typeof fetch = async (input) => {
    if (input === spaUrl) {
      const headers = new Headers({
        "Content-Type": "text/html",
        "Content-Security-Policy": upstreamCsp,
      });
      headers.append("Set-Cookie", sessionCookie);
      headers.append("Set-Cookie", sessionCookie.replace("session=", "other=").replace("Lax", "None"));
      return new Response(null, { headers });
    }
    assert.equal(input, embedUrl);
    return new Response("Redirect", { status: 302, headers: { "X-Frame-Options": "DENY" } });
  };
  assert.deepEqual(await probeT3EmbedContract({ ...probeOptions, embedUrl, fetcher }), {
    ok: false,
    drifts: [
      `SPA: Content-Security-Policy must equal ${proxiedCsp}`,
      "SPA: Set-Cookie other must include SameSite=Lax",
      "Embed: expected HTTP 200, got 302",
      "Embed: Content-Type must start with text/html",
      "Embed: X-Frame-Options must be absent",
      "Embed: Content-Security-Policy differs from bootstrap policy",
      "Embed: body differs from static bootstrap HTML",
    ],
  });
});

test("probe accepts an existing SPA session without a Set-Cookie response", async () => {
  const fetcher: typeof fetch = async () => new Response(null, { headers: {
    "Content-Type": "text/html",
    "Content-Security-Policy": proxiedCsp,
  } });
  assert.deepEqual(await probeT3EmbedContract({ ...probeOptions, fetcher }), pass);
});
