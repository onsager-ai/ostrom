import { readFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseEnv } from "node:util";

import type { T3TargetConfig } from "../connectors/t3/index.ts";
import type { AdoptionProduct } from "./types.ts";

export interface PlatformT3Host extends T3TargetConfig {
  laneSlug?: string;
  webUrl?: string;
}

function configPath(file: string, env: NodeJS.ProcessEnv): string {
  const config = env["XDG_CONFIG_HOME"] ?? "";
  return join(isAbsolute(config) ? config : join(homedir(), ".config"), "ostrom", file);
}

export async function loadConnectorServerKeyFingerprint(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    return parseEnv(await readFile(configPath("connector.env", env), "utf8")).OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function defaultHostsConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return configPath("platform-hosts.json", env);
}

export function defaultTrackedReposPath(env: NodeJS.ProcessEnv = process.env): string {
  return env["OSTROM_TRACKED_REPOS_FILE"] || configPath("tracked-repos.json", env);
}

export function isTrackedRepository(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value);
}

export function loadTrackedRepos(path?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const file = path ?? defaultTrackedReposPath(env);
  let encoded: string;
  try {
    encoded = readFileSync(file, "utf8");
  } catch (error) {
    if (path === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`cannot read tracked repos file: ${file}`, { cause: error });
  }
  const value = parseConfigJson(encoded, "tracked repos file");
  const repos = Array.isArray(value) ? value : configRecord(value, "tracked repos file")["repos"];
  if (!Array.isArray(repos) || !repos.every(isTrackedRepository)) {
    throw new Error("tracked repos file requires an array of owner/repo names");
  }
  const unique = new Map<string, string>();
  for (const repo of repos) if (!unique.has(repo.toLowerCase())) unique.set(repo.toLowerCase(), repo);
  return [...unique.values()];
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected an object in the platform hosts config");
  }
  return value as Record<string, unknown>;
}

export async function loadPlatformHosts(path = defaultHostsConfigPath()): Promise<PlatformT3Host[]> {
  const config = record(JSON.parse(await readFile(path, "utf8")));
  const hosts = config["hosts"];
  if (!Array.isArray(hosts)) throw new Error("platform hosts config requires a hosts array");
  const seen = new Set<string>();
  return hosts.map((entry: unknown) => {
    const { id, label, mcpUrl, originNamespace, laneSlug, webUrl } = record(entry);
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || seen.has(id)) {
      throw new Error("platform host IDs must be unique and contain 1–64 letters, numbers, dots, underscores or hyphens, starting with a letter or number");
    }
    if (typeof label !== "string" || label.trim() === "") throw new Error(`missing label for platform host ${id}`);
    const url = typeof mcpUrl === "string" && /^https?:\/\//i.test(mcpUrl) ? URL.parse(mcpUrl) : null;
    if (url === null || url.username || url.password || url.search || url.hash
      || (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)))) {
      throw new Error(`invalid mcpUrl for platform host ${id}`);
    }
    if (webUrl !== undefined) {
      const web = typeof webUrl === "string" && /^https:\/\/[^/?#@\\\s\p{Cc}]+\/?$/u.test(webUrl)
        ? URL.parse(webUrl) : null;
      if (web === null || web.protocol !== "https:" || web.href !== `${web.origin}/`) {
        throw new Error(`invalid webUrl for platform host ${id}: expected an HTTPS origin`);
      }
    }
    if (originNamespace !== undefined && (typeof originNamespace !== "string" || originNamespace.trim() === "")) {
      throw new Error(`invalid originNamespace for platform host ${id}`);
    }
    if (laneSlug !== undefined && (typeof laneSlug !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(laneSlug))) {
      throw new Error(`invalid laneSlug for platform host ${id}`);
    }
    seen.add(id);
    return {
      id, label, mcpUrl: url.href,
      ...(typeof webUrl === "string" ? { webUrl } : {}),
      ...(originNamespace === undefined ? {} : { originNamespace }),
      ...(laneSlug === undefined ? {} : { laneSlug }),
    };
  });
}

const ownerPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const loginPattern = /^[a-z0-9][a-z0-9_-]{0,38}(?:\[bot\])?$/i;
const npmName = /^[a-z\d._-]+$/;

export const isAdoptionSlug = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);

export const isAdoptionRepository = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const [owner, repo, extra] = value.split("/");
  return owner !== undefined && ownerPattern.test(owner)
    && repo !== undefined && /^[a-z\d._-]{1,100}$/i.test(repo) && repo !== "." && repo !== ".." && extra === undefined;
};

export const isAdoptionPackage = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 214) return false;
  const [first, second, extra] = value.split("/");
  if (first === undefined || extra !== undefined) return false;
  return second === undefined
    ? npmName.test(first) && !/^[._]/.test(first)
    : first.startsWith("@") && npmName.test(first.slice(1)) && npmName.test(second)
      && !/^[._]/.test(first.slice(1)) && !/^[._]/.test(second);
};

type ConfiguredAdoptionProduct = AdoptionProduct & { firstPartyLogins: string[] };

function configRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`invalid ${field}: expected an object`);
  return value as Record<string, unknown>;
}

function parseConfigJson(encoded: string, field: string): unknown {
  try {
    return JSON.parse(encoded);
  } catch {
    throw new Error(`invalid JSON in ${field}`);
  }
}

function configJson(encoded: string, field: string): Record<string, unknown> {
  return configRecord(parseConfigJson(encoded, field), field);
}

export function isBlueskyPostUri(value: unknown): value is string {
  return typeof value === "string" && /^at:\/\/[^/\s]+\/app\.bsky\.feed\.post\/[^/\s]+$/.test(value);
}

export function isBlueskyDid(value: unknown): value is string {
  return typeof value === "string" && /^did:[a-z0-9]+:(?:[A-Za-z0-9._-]|%[\da-fA-F]{2}|:)*(?:[A-Za-z0-9._-]|%[\da-fA-F]{2})$/.test(value);
}

export function isBlueskyHandle(value: unknown): value is string {
  return typeof value === "string" && value.length <= 253
    && /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(value);
}

export function isBlueskyActor(value: unknown): value is string {
  return isBlueskyDid(value) || isBlueskyHandle(value);
}

export interface BlueskyPostReference {
  uri: string;
  label?: string;
  productSlug?: string;
}

export interface AdoptionBlueskyConfig {
  actors: Array<{ actor: string; label?: string; discoverAuthorFeed?: boolean }>;
  uris: BlueskyPostReference[];
  kirznerCampaignFiles: string[];
  kirznerPublishStatusUrls: string[];
}

function configArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`invalid ${field}: expected an array`);
  return value;
}

export interface AdoptionVercelProject {
  slug: string;
  name: string;
  projectId: string;
  teamId: string | null;
  pathPrefixes: string[];
  trackedPaths: string[];
}

export function isAdoptionRequestPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !/\p{Cc}/u.test(value);
}

function vercelPaths(value: unknown, field: string): string[] {
  const paths = configArray(value, field);
  if (!paths.every(isAdoptionRequestPath)) throw new Error(`invalid ${field}: expected paths beginning with /`);
  return [...new Set(paths)];
}

export async function loadAdoptionVercelConfig(
  path?: string, env: NodeJS.ProcessEnv = process.env,
): Promise<AdoptionVercelProject[] | null> {
  const file = path ?? configPath("adoption-vercel.json", env);
  let encoded: string;
  try {
    encoded = await readFile(file, "utf8");
  } catch (error) {
    if (path === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read adoption Vercel config: ${file}`, { cause: error });
  }
  const seen = new Set<string>();
  return configArray(configJson(encoded, "adoption Vercel config")["projects"], "Vercel projects").map((entry) => {
    const { slug, name, projectId, teamId = null, pathPrefixes = [], trackedPaths = [] } = configRecord(entry, "Vercel project");
    if (!isAdoptionSlug(slug) || seen.has(slug)) throw new Error("Vercel project slugs must be valid and unique");
    if (typeof name !== "string" || name.trim() === "") throw new Error("invalid Vercel project name");
    if (typeof projectId !== "string" || projectId.trim() === "") throw new Error("invalid Vercel projectId");
    if (teamId !== null && typeof teamId !== "string") throw new Error("invalid Vercel teamId");
    seen.add(slug);
    return { slug, name: name.trim(), projectId, teamId, pathPrefixes: vercelPaths(pathPrefixes, "Vercel pathPrefixes"),
      trackedPaths: vercelPaths(trackedPaths, "Vercel trackedPaths") };
  });
}

export async function loadAdoptionVercelTokens(
  path?: string, env: NodeJS.ProcessEnv = process.env,
): Promise<ReadonlyMap<string, string>> {
  let file;
  try {
    file = await open(path ?? configPath("adoption-vercel-token.json", env), "r");
  } catch (error) {
    if (path === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw new Error("cannot open adoption Vercel token file");
  }
  let encoded: string;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
      throw new Error("adoption Vercel token file must be a private regular file (mode 0600)");
    }
    encoded = await file.readFile("utf8");
  } finally {
    await file.close();
  }
  const tokens = new Map<string, string>();
  for (const [key, token] of Object.entries(configJson(encoded, "adoption Vercel token file"))) {
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) {
      throw new Error("expected a non-empty Vercel token without whitespace");
    }
    tokens.set(key, token);
  }
  return tokens;
}

function optionalBlueskyLabel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") throw new Error("invalid Bluesky label: expected non-empty text");
  return value.trim();
}

export async function loadAdoptionBlueskyConfig(
  path?: string, env: NodeJS.ProcessEnv = process.env,
): Promise<AdoptionBlueskyConfig | null> {
  const file = path ?? configPath("adoption-bluesky.json", env);
  let encoded: string;
  try {
    encoded = await readFile(file, "utf8");
  } catch (error) {
    if (path === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read adoption Bluesky config: ${file}`, { cause: error });
  }
  const { actors: rawActors, uris: rawUris, kirznerCampaignFiles: files = [], kirznerPublishStatusUrls: urls = [] } =
    configJson(encoded, "adoption Bluesky config");
  const actors = configArray(rawActors, "Bluesky actors").map((entry) => {
    const { actor, label, discoverAuthorFeed } = configRecord(entry, "Bluesky actor");
    if (!isBlueskyActor(actor)) throw new Error("invalid Bluesky actor: expected a DID or handle");
    if (discoverAuthorFeed !== undefined && typeof discoverAuthorFeed !== "boolean") {
      throw new Error("invalid discoverAuthorFeed: expected a boolean");
    }
    const name = optionalBlueskyLabel(label);
    return { actor, ...(name === undefined ? {} : { label: name }),
      ...(discoverAuthorFeed === undefined ? {} : { discoverAuthorFeed }) };
  });
  const uris = configArray(rawUris, "Bluesky uris").map((entry) => {
    const { uri, label, productSlug } = configRecord(entry, "Bluesky post");
    if (!isBlueskyPostUri(uri)) throw new Error("invalid Bluesky post AT-URI");
    if (productSlug !== undefined && !isAdoptionSlug(productSlug)) throw new Error("invalid Bluesky post productSlug");
    const name = optionalBlueskyLabel(label);
    return { uri, ...(name === undefined ? {} : { label: name }),
      ...(productSlug === undefined ? {} : { productSlug }) };
  });
  const kirznerCampaignFiles = configArray(files, "kirznerCampaignFiles").map((entry) => {
    if (typeof entry !== "string" || entry.trim() === "") throw new Error("invalid Kirzner campaign filename");
    return resolve(dirname(file), entry);
  });
  const kirznerPublishStatusUrls = configArray(urls, "kirznerPublishStatusUrls").map((entry) => {
    const url = typeof entry === "string" && /^https?:\/\//.test(entry) ? URL.parse(entry) : null;
    const loopback = url && (url.hostname === "localhost" || url.hostname === "[::1]" || /^127\./.test(url.hostname) && /^\d+(?:\.\d+){3}$/.test(url.hostname));
    if (url === null || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
      || url.username || url.password || url.hash || url.pathname !== "/api/publish/status") {
      throw new Error("invalid Kirzner publish status URL: expected HTTPS or loopback HTTP to /api/publish/status");
    }
    return url.href;
  });
  return { actors, uris, kirznerCampaignFiles, kirznerPublishStatusUrls };
}

function firstPartyLogins(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((login): login is string => typeof login === "string" && loginPattern.test(login.trim()))) {
    throw new Error("invalid firstPartyLogins: expected an array of GitHub logins");
  }
  return value.map((login) => login.trim().toLowerCase());
}

async function loadAdoptionFirstParty(path: string | undefined, env: NodeJS.ProcessEnv): Promise<string[]> {
  const file = path ?? configPath("adoption-first-party.json", env);
  let encoded: string;
  try {
    encoded = await readFile(file, "utf8");
  } catch (error) {
    if (path === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`cannot read adoption first-party file: ${file}`, { cause: error });
  }
  const value = parseConfigJson(encoded, "adoption first-party file");
  const logins = Array.isArray(value) ? value : configRecord(value, "adoption first-party file")["firstPartyLogins"];
  if (logins === undefined) throw new Error("adoption first-party file requires a firstPartyLogins array");
  return firstPartyLogins(logins);
}

export async function loadAdoptionProducts(
  path?: string, env: NodeJS.ProcessEnv = process.env, firstPartyFile?: string,
): Promise<ConfiguredAdoptionProduct[]> {
  const config = configJson(await readFile(path ?? configPath("adoption-products.json", env), "utf8"), "adoption products config");
  const products = config["products"];
  if (!Array.isArray(products) || products.length === 0) throw new Error("adoption products config requires a non-empty products array");
  const sharedLogins = [...firstPartyLogins(config["firstPartyLogins"]), ...await loadAdoptionFirstParty(firstPartyFile, env)];
  const seen = new Set<string>();
  return products.map((entry: unknown) => {
    const { slug, name, laneSlug, repository, npmPackage, firstPartyLogins: logins } = configRecord(entry, "adoption product");
    if (!isAdoptionSlug(slug) || seen.has(slug)) throw new Error("adoption product slugs must be valid and unique");
    seen.add(slug);
    if (typeof name !== "string" || name.trim() === "") throw new Error(`missing adoption product name for ${slug}`);
    if (!isAdoptionRepository(repository)) throw new Error(`invalid repository for ${slug}: expected owner/repo`);
    if (laneSlug != null && !isAdoptionSlug(laneSlug)) throw new Error(`invalid laneSlug for ${slug}`);
    if (npmPackage != null && !isAdoptionPackage(npmPackage)) throw new Error(`invalid npmPackage for ${slug}`);
    return {
      slug, name: name.trim(), repository, laneSlug: laneSlug ?? null, npmPackage: npmPackage ?? null,
      firstPartyLogins: [...sharedLogins, ...firstPartyLogins(logins)],
    };
  });
}

export function validateAdoptionToken(token: unknown): asserts token is string {
  if (typeof token === "string" && /^gho_/i.test(token.trim())) {
    throw new Error("refusing broad OAuth token; require a read-only fine-grained PAT");
  }
  if (typeof token !== "string" || !/^github_pat_[A-Za-z0-9_]+$/.test(token)) {
    throw new Error("adoption tokens must be non-empty read-only fine-grained PATs");
  }
}

export async function loadAdoptionTokens(
  path?: string, env: NodeJS.ProcessEnv = process.env,
): Promise<ReadonlyMap<string, string>> {
  let encoded = path === undefined ? env["OSTROM_ADOPTION_TOKENS_JSON"] : undefined;
  if (encoded === undefined) {
    const file = await open(path ?? configPath("adoption-tokens.json", env), "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
        throw new Error("adoption tokens file must be a private regular file (mode 0600)");
      }
      encoded = await file.readFile("utf8");
    } finally {
      await file.close();
    }
  }
  const tokens = new Map<string, string>();
  for (const [owner, token] of Object.entries(configJson(encoded, "adoption tokens"))) {
    validateAdoptionToken(token);
    const key = owner.toLowerCase();
    if (!ownerPattern.test(owner) || tokens.has(key)) throw new Error("adoption tokens must have valid, unique owners");
    tokens.set(key, token);
  }
  return tokens;
}
