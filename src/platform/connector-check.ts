import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv, parseArgs } from "node:util";

type Check = { name: string; ok: boolean; message: string };
type CheckIO = {
  stdout?: { write(text: string): unknown };
  stderr?: { write(text: string): unknown };
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
};

function configDir(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME ?? "";
  return join(isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "ostrom");
}

function safeUrl(value: string | undefined, field: string): URL {
  const url = typeof value === "string" ? URL.parse(value) : null;
  const loopback = url?.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (typeof value !== "string" || url === null || url.username || url.password || url.pathname !== "/" || /[?#\s\\]/.test(value) ||
      (url.protocol !== "https:" && !loopback)) throw new Error(`${field} must be an HTTPS or loopback HTTP URL`);
  return url;
}

async function fetchCheck(fetcher: typeof fetch, url: string, name: string): Promise<Check> {
  try {
    const response = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
    if (name === "t3_oauth_metadata") {
      if (response.status !== 200) {
        await response.body?.cancel();
        return { name, ok: false, message: `HTTP ${response.status}` };
      }
      let body: unknown;
      try { body = await response.json(); } catch { return { name, ok: false, message: "invalid JSON response" }; }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return { name, ok: false, message: "invalid metadata object" };
      const data = body as Record<string, unknown>;
      if (typeof data.resource !== "string" || !data.resource.trim()) return { name, ok: false, message: "missing resource" };
      if (!Array.isArray(data.authorization_servers) || data.authorization_servers.length === 0 ||
          !data.authorization_servers.every((entry) => typeof entry === "string" && URL.parse(entry) !== null)) {
        return { name, ok: false, message: "authorization_servers must be a non-empty array of URLs" };
      }
      return { name, ok: true, message: "OAuth metadata is reachable and valid" };
    }
    await response.body?.cancel();
    if ([200, 401, 405].includes(response.status)) return { name, ok: true, message: `HTTP ${response.status}` };
    return { name, ok: false, message: `unexpected HTTP ${response.status}` };
  } catch (error) {
    const message = error instanceof Error && error.name === "TimeoutError" ? "request timed out after 5s" :
      error instanceof Error ? error.message : "network request failed";
    return { name, ok: false, message };
  }
}

export async function runConnectorCheckCli(argv: readonly string[], {
  stdout = process.stdout, stderr = process.stderr, env = process.env, fetcher = fetch,
}: CheckIO = {}): Promise<number> {
  let values;
  if (argv.length === 1 && argv[0] === "--help") {
    stdout.write("usage: ostrom connector check [--json] [--env-file PATH] [--unit-file PATH] [--template-file PATH]\n");
    return 0;
  }
  try {
    ({ values } = parseArgs({ args: [...argv], options: {
      json: { type: "boolean" }, "env-file": { type: "string" }, "unit-file": { type: "string" }, "template-file": { type: "string" },
    } }));
  } catch (error) {
    stderr.write(`ostrom connector check: ${(error as Error).message}\n`);
    return 2;
  }
  const checks: Check[] = [];
  const envPath = resolve(values["env-file"] ?? join(configDir(env), "connector.env"));
  let settings: NodeJS.Dict<string> = {};
  try {
    const dirStat = await lstat(dirname(envPath));
    if (!dirStat.isDirectory() || (dirStat.mode & 0o777) !== 0o700) throw new Error("parent directory must have mode 0700");
    const file = await open(envPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const fileStat = await file.stat();
      if (!fileStat.isFile() || (process.getuid !== undefined && fileStat.uid !== process.getuid()) || (fileStat.mode & 0o777) !== 0o600) {
        throw new Error("file must be a regular file with mode 0600 and owned by the current user");
      }
      try { settings = parseEnv(await file.readFile("utf8")); }
      catch { throw new Error("configuration file could not be parsed"); }
    } finally {
      await file.close();
    }
    const required = ["OSTROM_CONNECTOR_SERVER", "OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT", "OSTROM_T3_OAUTH_ORIGIN",
      "OSTROM_M4_CHIEF_PM_SESSION_ID", "OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID"] as const;
    for (const key of required) if (typeof settings[key] !== "string" || settings[key]!.trim() === "") throw new Error(`missing required key ${key}`);
    safeUrl(settings.OSTROM_CONNECTOR_SERVER, "OSTROM_CONNECTOR_SERVER");
    if (!/^[a-f0-9]{64}$/.test(settings.OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT!)) throw new Error("OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT must be a 64-character lowercase hex fingerprint");
    safeUrl(settings.OSTROM_T3_OAUTH_ORIGIN, "OSTROM_T3_OAUTH_ORIGIN");
    checks.push({ name: "connector_env", ok: true, message: "configuration exists, permissions are private, and required settings are valid" });
  } catch (error) {
    checks.push({ name: "connector_env", ok: false, message: error instanceof Error ? error.message : "configuration could not be read" });
  }

  if (checks[0]!.ok) {
    const oauth = safeUrl(settings.OSTROM_T3_OAUTH_ORIGIN, "OSTROM_T3_OAUTH_ORIGIN");
    checks.push(await fetchCheck(fetcher, new URL("/.well-known/oauth-protected-resource", oauth.origin).href, "t3_oauth_metadata"));
    const server = safeUrl(settings.OSTROM_CONNECTOR_SERVER, "OSTROM_CONNECTOR_SERVER");
    checks.push(await fetchCheck(fetcher, new URL("/v1/connector/events", server.origin).href, "hub_reachability"));
  } else {
    checks.push({ name: "t3_oauth_metadata", ok: false, message: "skipped because connector_env failed" });
    checks.push({ name: "hub_reachability", ok: false, message: "skipped because connector_env failed" });
  }

  const xdgConfigHome = env.XDG_CONFIG_HOME ?? "";
  const configHome = isAbsolute(xdgConfigHome) ? xdgConfigHome : join(homedir(), ".config");
  const unitPath = resolve(values["unit-file"] ?? join(configHome, "systemd/user/ostrom-connector.service"));
  const templatePath = resolve(values["template-file"] ?? fileURLToPath(new URL("../../contrib/systemd/ostrom-connector.service", import.meta.url)));
  if (process.platform !== "linux" && values["unit-file"] === undefined) {
    checks.push({ name: "systemd_unit", ok: true, message: "skipped on non-Linux platform" });
  } else {
    try {
      const [unit, template] = await Promise.all([readFile(unitPath, "utf8"), readFile(templatePath, "utf8")]);
      checks.push(unit === template ? { name: "systemd_unit", ok: true, message: "unit matches the repository template" } :
        { name: "systemd_unit", ok: false, message: "unit differs from the repository template" });
    } catch (error) {
      checks.push({ name: "systemd_unit", ok: false, message: error instanceof Error && "code" in error && error.code === "ENOENT" ? "unit or template file is missing" : "could not read unit or template file" });
    }
  }

  const ok = checks.every((check) => check.ok);
  if (values.json) stdout.write(`${JSON.stringify({ ok, checks }, null, 2)}\n`);
  else {
    for (const check of checks) stdout.write(`${check.ok ? "PASS" : "FAIL"} ${check.name}: ${check.message}\n`);
    if (ok) stdout.write("Host is ready for the owner to run ostrom connect.\n");
  }
  return ok ? 0 : 1;
}
