import { constants, readFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseEnv } from "node:util";

import type { T3TargetConfig } from "../connectors/t3/index.ts";
import type { RepoAliases } from "./repo-aliases.ts";
import { laneSlugPattern, type AdoptionProduct, type LaneDisplayMetadata } from "./types.ts";

export interface PlatformT3Host extends T3TargetConfig {
  laneSlug?: string;
  webUrl?: string;
}

export type PlatformDeploymentMode = "local" | "fly";

/**
 * Fly is deliberately single-tenant in the first hosted release. A tenant
 * identifier is required so a bearer token cannot accidentally authorize a
 * request against an unscoped hosted instance.
 */
export function platformDeployment(env: Readonly<Record<string, string | undefined>> = process.env): {
  mode: PlatformDeploymentMode; tenantId?: string;
} {
  const rawMode = env["OSTROM_DEPLOYMENT_MODE"]?.trim() || "local";
  if (rawMode !== "local" && rawMode !== "fly") throw new Error("OSTROM_DEPLOYMENT_MODE must be local or fly");
  const tenantId = env["OSTROM_TENANT_ID"]?.trim();
  if (rawMode === "fly" && (!tenantId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tenantId))) {
    throw new Error("OSTROM_TENANT_ID is required in fly deployment mode");
  }
  if (tenantId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tenantId)) {
    throw new Error("OSTROM_TENANT_ID must contain 1–128 letters, numbers, dots, underscores or hyphens");
  }
  return { mode: rawMode, ...(tenantId === undefined ? {} : { tenantId }) };
}

function configPath(file: string, env: NodeJS.ProcessEnv): string {
  const config = env["XDG_CONFIG_HOME"] ?? "";
  return join(isAbsolute(config) ? config : join(homedir(), ".config"), "ostrom", file);
}

const connectorEnvKeys = [
  "OSTROM_CONNECTOR_SERVER", "OSTROM_CONNECTOR_SERVER_KEY_FINGERPRINT", "OSTROM_T3_TOKEN_PATH", "OSTROM_T3_URL",
  "OSTROM_T3_OAUTH_ORIGIN", "OSTROM_CONNECTOR_HOST_ID", "OSTROM_CONNECTOR_STATE_DIR",
  "OSTROM_M4_CHIEF_PM_SESSION_ID", "OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID",
] as const;

export function defaultConnectorT3TokenPath(env: NodeJS.ProcessEnv): string {
  return configPath("t3-local-token", env);
}

export async function loadConnectorEnv(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const path = configPath("connector.env", env);
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return env;
    throw new Error(`Could not read connector configuration at ${path}`);
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (process.getuid !== undefined && stat.uid !== process.getuid()) || (stat.mode & 0o422) !== 0o400) {
      throw new Error(`Connector configuration at ${path} must be readable and owned by the current user and writable only by its owner`);
    }
    let settings: NodeJS.Dict<string>;
    try {
      settings = parseEnv(await file.readFile("utf8"));
    } catch {
      throw new Error(`Could not read connector configuration at ${path}`);
    }
    const merged = { ...env };
    for (const key of connectorEnvKeys) {
      const value = settings[key];
      if (env[key] === undefined && value !== undefined) merged[key] = value;
    }
    return merged;
  } finally {
    await file.close();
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

const laneDisplayFileMaxBytes = 64 * 1024;
const laneDisplayTextMaxLength = 256;
const laneDisplayIdentifierMaxLength = 128;

function displayText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= laneDisplayTextMaxLength
    && value === value.trim() && !/\p{Cc}/u.test(value);
}

export async function loadLaneDisplayMetadata(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ReadonlyMap<string, LaneDisplayMetadata> | undefined> {
  const field = "OSTROM_LANE_DISPLAY_FILE";
  const path = env[field]?.trim();
  if (!path) return undefined;
  let source: string;
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (cause) {
    throw new Error(`cannot read ${field}: ${path}`, { cause });
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > laneDisplayFileMaxBytes) {
      throw new Error(`${field} must be a regular file no larger than ${laneDisplayFileMaxBytes} bytes`);
    }
    source = await file.readFile("utf8");
    if (Buffer.byteLength(source, "utf8") > laneDisplayFileMaxBytes) {
      throw new Error(`${field} must be no larger than ${laneDisplayFileMaxBytes} bytes`);
    }
  } finally {
    await file.close();
  }
  const { parseDocument } = await import("yaml");
  let value: unknown;
  try {
    const document = parseDocument(source, { stringKeys: true });
    if (document.errors.length > 0 || document.warnings.length > 0) throw new Error("invalid YAML document");
    value = document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new Error(`invalid YAML in ${field}`);
  }
  const lanes = configRecord(configRecord(value, field)["lanes"], `${field}.lanes`);
  return new Map(Object.entries(lanes).map(([slug, lane]) => {
    if (slug !== slug.trim() || !laneSlugPattern.test(slug)) throw new Error(`invalid lane slug in ${field}.lanes`);
    const entry = `${field}.lanes.${slug}`;
    const { canonicalRepo, ownerProjectId, logoRepo, logoPath } = configRecord(lane, entry);
    if (canonicalRepo !== undefined && (!displayText(canonicalRepo) || !isAdoptionRepository(canonicalRepo))) {
      throw new Error(`invalid ${entry}.canonicalRepo: expected owner/repo`);
    }
    if (ownerProjectId !== undefined && (!displayText(ownerProjectId) || ownerProjectId.length > laneDisplayIdentifierMaxLength)) {
      throw new Error(`invalid ${entry}.ownerProjectId: expected non-empty text of at most ${laneDisplayIdentifierMaxLength} characters`);
    }
    if ((logoRepo === undefined) !== (logoPath === undefined)) {
      throw new Error(`invalid ${entry}: logoRepo and logoPath must be set together`);
    }
    if (logoRepo !== undefined && (!displayText(logoRepo) || !isAdoptionRepository(logoRepo))) {
      throw new Error(`invalid ${entry}.logoRepo: expected owner/repo`);
    }
    if (logoPath !== undefined && (!displayText(logoPath) || logoPath.includes("\\")
      || logoPath.split("/").some((part) => ["", ".", ".."].includes(part)))) {
      throw new Error(`invalid ${entry}.logoPath: expected a repository-relative file path`);
    }
    return [slug, {
      ...(canonicalRepo === undefined ? {} : { canonicalRepo: canonicalRepo.toLowerCase() }),
      ...(ownerProjectId === undefined ? {} : { ownerProjectId }),
      ...(logoRepo === undefined ? {} : { logoRepo: logoRepo.toLowerCase() }),
      ...(logoPath === undefined ? {} : { logoPath }),
    }] as const;
  }));
}

export interface PlatformDisplayConfig {
  digestMergeOwners: readonly string[] | null;
  repoAliases: RepoAliases;
  promptBaseline: { perDay: number; label: string | null; source: string | null } | null;
  hostAlertOwner: string | null;
  defaultPolicyOwner: string | null;
  decisionDeliveryTarget: string | null;
  silentLaneHours: number;
}

export function loadPlatformDisplayConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): PlatformDisplayConfig {
  const optionalText = (key: string) => env[key]?.trim() || null;
  const owners = optionalText("OSTROM_DIGEST_MERGE_OWNERS");
  const digestMergeOwners = owners?.split(",").map((owner: string) => owner.trim().toLowerCase()).filter(Boolean) ?? [];
  if (!digestMergeOwners.every((owner: string) => ownerPattern.test(owner))) {
    throw new Error("invalid OSTROM_DIGEST_MERGE_OWNERS: expected comma-separated GitHub owners");
  }

  const aliasesKey = "OSTROM_LANE_REPO_ALIASES";
  const encodedAliases = optionalText(aliasesKey);
  const entries = encodedAliases === null ? [] : Object.entries(configJson(encodedAliases, aliasesKey));
  const repoAliases = Object.fromEntries(entries.map(([slug, names]: [string, unknown]) => {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(slug) || !Array.isArray(names)
      || !names.every((name): name is string => typeof name === "string" && /^[a-z0-9._-]{1,100}$/.test(name)
        && name !== "." && name !== "..")) {
      throw new Error(`invalid ${aliasesKey}: expected lowercase lane slugs mapped to arrays of lowercase repository basenames`);
    }
    return [slug, names] as const;
  }));

  const perDay = optionalText("OSTROM_PROMPT_BASELINE_PER_DAY");
  const rate = Number(perDay);
  if (perDay !== null && (!Number.isFinite(rate) || rate <= 0)) {
    throw new Error("invalid OSTROM_PROMPT_BASELINE_PER_DAY: expected a positive finite number");
  }
  const silentLaneHours = Number(optionalText("OSTROM_SILENT_LANE_HOURS") ?? 24);
  if (!Number.isFinite(silentLaneHours) || silentLaneHours <= 0) {
    throw new Error("invalid OSTROM_SILENT_LANE_HOURS: expected a positive finite number");
  }
  return {
    digestMergeOwners: digestMergeOwners.length ? digestMergeOwners : null,
    repoAliases,
    promptBaseline: perDay === null ? null : { perDay: rate,
      label: optionalText("OSTROM_PROMPT_BASELINE_LABEL"), source: optionalText("OSTROM_PROMPT_BASELINE_SOURCE") },
    hostAlertOwner: optionalText("OSTROM_HOST_ALERT_OWNER"),
    defaultPolicyOwner: optionalText("OSTROM_DEFAULT_POLICY_OWNER"),
    decisionDeliveryTarget: optionalText("OSTROM_DECISION_DELIVERY_TARGET"),
    silentLaneHours,
  };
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

interface BlueskyPostReference {
  uri: string;
  label?: string;
  productSlug?: string;
}

interface AdoptionKirznerProject {
  projectSlug: string;
  slug: string;
}

export interface AdoptionKirznerConfig {
  baseUrl: string;
  actors: Array<{ actor: string; label?: string }>;
  uris: BlueskyPostReference[];
  projects: AdoptionKirznerProject[];
}

function configArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`invalid ${field}: expected an array`);
  return value;
}

export function isAdoptionRequestPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !/\p{Cc}/u.test(value);
}

function optionalBlueskyLabel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") throw new Error("invalid Bluesky label: expected non-empty text");
  return value.trim();
}

export async function loadAdoptionKirznerConfig(
  path?: string, env: NodeJS.ProcessEnv = process.env,
): Promise<AdoptionKirznerConfig | null> {
  const file = path ?? configPath("adoption-kirzner.json", env);
  let encoded: string;
  try {
    encoded = await readFile(file, "utf8");
  } catch (error) {
    if (path === undefined && env["OSTROM_KIRZNER_BASE_URL"] === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("cannot read adoption Kirzner config");
  }
  const { baseUrl, actors: rawActors = [], uris: rawUris = [], projects: rawProjects = [] } =
    configJson(encoded, "adoption Kirzner config");
  const address = env["OSTROM_KIRZNER_BASE_URL"] ?? baseUrl;
  const url = typeof address === "string" ? URL.parse(address) : null;
  const loopback = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url === null || (url.protocol !== "https:" && !loopback) || url.username || url.password
    || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("invalid Kirzner base URL: expected an HTTPS or loopback HTTP origin");
  }
  const actors = configArray(rawActors, "Bluesky actors").map((entry) => {
    const { actor, label } = configRecord(entry, "Bluesky actor");
    if (!isBlueskyActor(actor)) throw new Error("invalid Bluesky actor: expected a DID or handle");
    const name = optionalBlueskyLabel(label);
    return { actor, ...(name === undefined ? {} : { label: name }) };
  });
  const uris = configArray(rawUris, "Bluesky uris").map((entry) => {
    const { uri, label, productSlug } = configRecord(entry, "Bluesky post");
    if (!isBlueskyPostUri(uri)) throw new Error("invalid Bluesky post AT-URI");
    if (productSlug !== undefined && !isAdoptionSlug(productSlug)) throw new Error("invalid Bluesky post productSlug");
    const name = optionalBlueskyLabel(label);
    return { uri, ...(name === undefined ? {} : { label: name }), ...(productSlug === undefined ? {} : { productSlug }) };
  });
  const projectSlugs = new Set<string>();
  const localSlugs = new Set<string>();
  const projects = configArray(rawProjects, "Vercel projects").map((entry) => {
    const { projectSlug, slug = projectSlug } = configRecord(entry, "Vercel project");
    if (!isAdoptionSlug(projectSlug) || !isAdoptionSlug(slug) || projectSlugs.has(projectSlug) || localSlugs.has(slug)) {
      throw new Error("Vercel project slugs must be valid and unique");
    }
    projectSlugs.add(projectSlug);
    localSlugs.add(slug);
    return { projectSlug, slug };
  });
  return { baseUrl: url.origin, actors, uris, projects };
}

export async function loadAdoptionKirznerToken(path?: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  let token: unknown = path === undefined ? env["OSTROM_KIRZNER_MONITORING_TOKEN"] : undefined;
  if (token === undefined) {
    const file = await open(path ?? configPath("kirzner-monitoring-token.json", env), "r").catch(() => {
      throw new Error("cannot open Kirzner monitoring token file");
    });
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
        throw new Error("Kirzner monitoring token file must be a private regular file (mode 0600)");
      }
      token = configJson(await file.readFile("utf8"), "Kirzner monitoring token file")["token"];
    } finally {
      await file.close();
    }
  }
  if (typeof token !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new Error("invalid Kirzner monitoring bearer token");
  }
  return token;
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
