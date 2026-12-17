import { sign } from "node:crypto";
import { readFile } from "node:fs/promises";

export interface AppConfig { appId: string; keyFile: string; }
export function loadAppConfig(env: Record<string, string | undefined>): AppConfig | undefined {
  const appId = env["OSTROM_GITHUB_APP_ID"]?.trim() || "";
  const keyFile = env["OSTROM_GITHUB_APP_KEY_FILE"]?.trim() || "";
  if (!appId && !keyFile) return undefined;
  if (!appId || !keyFile) throw new Error("OSTROM_GITHUB_APP_ID and OSTROM_GITHUB_APP_KEY_FILE must be set together");
  if (!/^[1-9]\d*$/.test(appId)) throw new Error("OSTROM_GITHUB_APP_ID must be a positive integer");
  return { appId, keyFile };
}

export function appJwt(appId: string, key: string, now: number): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const seconds = Math.floor(now / 1000);
  const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
  return `${payload}.${sign("RSA-SHA256", Buffer.from(payload), key).toString("base64url")}`;
}

interface InstallationCredentials { token: string; installationId: number; expires: number; }

export class GitHubApp {
  private cached: InstallationCredentials | undefined;
  private pending: Promise<InstallationCredentials> | undefined;
  private config: AppConfig;
  private repo: string;
  private request: typeof fetch;
  private now: () => number;
  constructor(config: AppConfig, repo: string, request: typeof fetch = fetch, now = Date.now) {
    this.config = config;
    this.repo = repo;
    this.request = request;
    this.now = now;
  }

  private async api(path: string, authorization: string, method = "GET", signal?: AbortSignal): Promise<Record<string, unknown>> {
    // Never include response bodies or underlying errors: credentials must not reach logs.
    let response: Response;
    try {
      response = await this.request(`https://api.github.com/${path}`, { method, ...(signal === undefined ? {} : { signal }), headers: {
        Authorization: `Bearer ${authorization}`, Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "ostrom",
      } });
    } catch { throw new Error("GitHub App request failed"); }
    if (!response.ok) throw new Error(`GitHub App request failed (HTTP ${response.status})`);
    try { return await response.json() as Record<string, unknown>; }
    catch { throw new Error("Invalid GitHub App response"); }
  }

  private async jwt(signal?: AbortSignal): Promise<string> {
    try { return appJwt(this.config.appId, await readFile(this.config.keyFile, { encoding: "utf8", ...(signal === undefined ? {} : { signal }) }), this.now()); }
    catch { throw new Error("Cannot sign GitHub App JWT; check the private key file"); }
  }

  async token(signal?: AbortSignal): Promise<string> {
    return (await this.credentials(signal)).token;
  }

  private async credentials(signal?: AbortSignal): Promise<InstallationCredentials> {
    signal?.throwIfAborted();
    if (this.cached && this.cached.expires - 180_000 > this.now()) return this.cached;
    if (this.pending) return this.pending;
    this.pending = this.mint(signal);
    try { return await this.pending; } finally { this.pending = undefined; }
  }

  invalidateToken(): void {
    this.cached = undefined;
  }

  private async mint(signal?: AbortSignal): Promise<InstallationCredentials> {
    const jwt = await this.jwt(signal);
    const installation = await this.api(`repos/${this.repo}/installation`, jwt, "GET", signal);
    const installationId = installation["id"];
    if (typeof installationId !== "number" || !Number.isSafeInteger(installationId) || installationId < 1) {
      throw new Error("Invalid GitHub App installation");
    }
    const result = await this.api(`app/installations/${installationId}/access_tokens`, jwt, "POST", signal);
    const expires = Date.parse(String(result["expires_at"]));
    if (typeof result["token"] !== "string" || !result["token"] || !Number.isFinite(expires) || expires <= this.now() + 180_000) throw new Error("Invalid GitHub App token response");
    this.cached = { token: result["token"], installationId, expires };
    return this.cached;
  }

  async repositoryCredentials(signal: AbortSignal): Promise<{ token: string; installationId: number; repositoryId: number }> {
    const { token, installationId } = await this.credentials(signal);
    const repo = await this.api(`repos/${this.repo}`, token, "GET", signal);
    const repositoryId = repo["id"];
    if (typeof repositoryId !== "number" || !Number.isSafeInteger(repositoryId) || repositoryId < 1
      || typeof repo["full_name"] !== "string" || repo["full_name"].toLowerCase() !== this.repo.toLowerCase()) {
      throw new Error("Invalid GitHub App repository identity");
    }
    return { token, installationId, repositoryId };
  }

  async identity(): Promise<{ id: number; name: string; email: string }> {
    const app = await this.api("app", await this.jwt());
    if (String(app["id"]) !== this.config.appId || typeof app["slug"] !== "string" || !/^[\w-]+$/.test(app["slug"])) throw new Error("Invalid GitHub App identity");
    const name = `${app["slug"]}[bot]`;
    const bot = await this.api(`users/${encodeURIComponent(name)}`, await this.token());
    if (!Number.isSafeInteger(bot["id"]) || Number(bot["id"]) < 1 || bot["login"] !== name) throw new Error("Invalid GitHub App bot identity");
    const id = Number(bot["id"]);
    return { id, name, email: `${id}+${name}@users.noreply.github.com` };
  }
}
