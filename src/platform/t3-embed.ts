import { createHash } from "node:crypto";

export const T3_SIDEBAR_STORAGE_KEY = "chat_thread_sidebar_open";

const threadPath = /^\/([A-Za-z0-9._:@-]+)\/([A-Za-z0-9._:@-]+)$/;

export function validateT3EmbedTarget(rawTo: string | null | undefined): string | null {
  if (rawTo == null) return null;
  const match = threadPath.exec(rawTo);
  if (!match || match[0] !== rawTo || match.slice(1).some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  return rawTo;
}

const scriptBody = `(() => {
  const to = new URLSearchParams(location.search).get("to");
  const match = to === null ? null : ${threadPath}.exec(to);
  if (!match || match[0] !== to || match.slice(1).some((segment) => segment === "." || segment === "..")) {
    document.getElementById("status").textContent = "Invalid embed target.";
    return;
  }
  localStorage.setItem("${T3_SIDEBAR_STORAGE_KEY}", "false");
  location.replace(to);
})();`;

const scriptSha256 = createHash("sha256").update(scriptBody, "utf8").digest("base64");
const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>T3 embed</title></head>
<body><p id="status"></p><script>${scriptBody}</script></body>
</html>
`;

function frameAncestors(ostromOrigin: string): string {
  return `frame-ancestors ${ostromOrigin} 'self'`;
}

export function renderT3EmbedBootstrapHtml(): {
  html: string;
  scriptBody: string;
  scriptSha256: string;
  cspHeader(ostromOrigin: string): string;
} {
  return {
    html,
    scriptBody,
    scriptSha256,
    cspHeader(ostromOrigin) {
      const url = new URL(ostromOrigin);
      if (url.protocol !== "https:" || url.origin !== ostromOrigin) {
        throw new Error("ostromOrigin must be an HTTPS origin");
      }
      return `default-src 'none'; script-src 'sha256-${scriptSha256}'; ${frameAncestors(ostromOrigin)}`;
    },
  };
}

type HeaderInput = Headers | Record<string, string | string[] | undefined>;
type FramingOptions =
  | { mode: "upstream_raw"; ostromOrigin?: string }
  | { mode: "proxied_spa" | "sandboxed_passthrough"; ostromOrigin: string };
type ContractResult = { ok: boolean; drifts: string[] };

function readHeader(headers: HeaderInput, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const values = Object.entries(headers).flatMap(([key, value]) =>
    key.toLowerCase() === name && value !== undefined ? value : []);
  return values.length ? values.join(", ") : null;
}

function checkHtml(headers: HeaderInput, drifts: string[]): void {
  if (!readHeader(headers, "content-type")?.toLowerCase().startsWith("text/html")) {
    drifts.push("Content-Type must start with text/html");
  }
}

export function checkT3FramingHeaders(headers: HeaderInput, options: FramingOptions): ContractResult {
  const drifts: string[] = [];
  const csp = readHeader(headers, "content-security-policy");
  if (options.mode === "sandboxed_passthrough") {
    if (!csp?.split(/[;,]/).some((directive) => /^sandbox(?:\s|$)/i.test(directive.trim()))) {
      drifts.push("Content-Security-Policy must contain a sandbox directive");
    }
    if (csp?.includes(options.ostromOrigin)) {
      drifts.push("Content-Security-Policy must omit the Ostrom origin");
    }
  } else {
    checkHtml(headers, drifts);
    const expected = options.mode === "upstream_raw" ? "frame-ancestors 'none'" : frameAncestors(options.ostromOrigin);
    if (csp !== expected) drifts.push(`Content-Security-Policy must equal ${expected}`);

    const xfo = readHeader(headers, "x-frame-options");
    if (options.mode === "upstream_raw") {
      if (xfo !== "DENY") drifts.push("X-Frame-Options must equal DENY");
    } else if (xfo !== null) {
      drifts.push("X-Frame-Options must be absent");
    }
  }
  return { ok: drifts.length === 0, drifts };
}

export function checkT3SessionCookie(
  setCookieHeaders: string | string[] | undefined,
  cookieName?: string,
): ContractResult {
  const headers = typeof setCookieHeaders === "string" ? [setCookieHeaders] : setCookieHeaders ?? [];
  const drifts: string[] = [];
  let found = false;
  for (const header of headers) {
    const [pair = "", ...attributes] = header.split(";");
    const equals = pair.indexOf("=");
    const name = equals < 0 ? "" : pair.slice(0, equals).trim();
    if (!name || (cookieName !== undefined && name !== cookieName)) continue;
    found = true;
    const expected = [
      ["HttpOnly", /^httponly$/i],
      ["Secure", /^secure$/i],
      ["SameSite=Lax", /^samesite\s*=\s*lax$/i],
      ["Path=/", /^path\s*=\s*\/$/i],
    ] as const;
    for (const [label, pattern] of expected) {
      const attributeName = label.split("=")[0]?.toLowerCase();
      const matching = attributes.map((attribute) => attribute.trim()).filter((attribute) =>
        attribute.split("=")[0]?.trim().toLowerCase() === attributeName);
      if (matching.length !== 1 || !pattern.test(matching[0] ?? "")) {
        drifts.push(`Set-Cookie ${name} must include ${label}`);
      }
    }
  }
  if (!found) drifts.push(cookieName === undefined ? "Set-Cookie is missing" : `Set-Cookie ${cookieName} is missing`);
  return { ok: drifts.length === 0, drifts };
}

export async function probeT3EmbedContract({
  spaUrl,
  embedUrl,
  ostromOrigin,
  mode,
  fetcher = fetch,
}: {
  spaUrl: string;
  embedUrl?: string;
  ostromOrigin: string;
  mode: FramingOptions["mode"];
  fetcher?: typeof fetch;
}): Promise<ContractResult> {
  const drifts: string[] = [];
  try {
    const spa = await fetcher(spaUrl, { redirect: "manual" });
    if (spa.status !== 200) drifts.push(`SPA: expected HTTP 200, got ${spa.status}`);
    const framing = checkT3FramingHeaders(spa.headers, { mode, ostromOrigin });
    drifts.push(...framing.drifts.map((drift) => `SPA: ${drift}`));
    const cookies = spa.headers.getSetCookie();
    if (cookies.length) {
      drifts.push(...checkT3SessionCookie(cookies).drifts.map((drift) => `SPA: ${drift}`));
    }
    await spa.body?.cancel();
  } catch {
    drifts.push("SPA: could not probe response");
  }

  if (embedUrl !== undefined) {
    const embedDrifts: string[] = [];
    try {
      const bootstrap = renderT3EmbedBootstrapHtml();
      const expectedCsp = bootstrap.cspHeader(ostromOrigin);
      const embed = await fetcher(embedUrl, { redirect: "manual" });
      if (embed.status !== 200) embedDrifts.push(`expected HTTP 200, got ${embed.status}`);
      checkHtml(embed.headers, embedDrifts);
      if (embed.headers.has("x-frame-options")) embedDrifts.push("X-Frame-Options must be absent");
      if (embed.headers.get("content-security-policy") !== expectedCsp) {
        embedDrifts.push("Content-Security-Policy differs from bootstrap policy");
      }
      if (await embed.text() !== bootstrap.html) embedDrifts.push("body differs from static bootstrap HTML");
    } catch {
      embedDrifts.push("could not probe response or validate the bootstrap origin");
    }
    drifts.push(...embedDrifts.map((drift) => `Embed: ${drift}`));
  }
  return { ok: drifts.length === 0, drifts };
}
