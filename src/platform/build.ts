import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type PlatformBuild = { sha: string | null; shortSha: string | null; committedAt: string | null };
export const unknownBuild: PlatformBuild = { sha: null, shortSha: null, committedAt: null };

export function readPlatformBuild(): PlatformBuild {
  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  if (!existsSync(join(cwd, ".git"))) return unknownBuild;
  const git = (args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  try {
    const sha = git(["rev-parse", "HEAD"]);
    if (!/^[a-f0-9]{40}$/.test(sha)) return unknownBuild;
    const committedAt = git(["show", "-s", "--format=%cI", sha]);
    return { sha, shortSha: sha.slice(0, 7), committedAt: Number.isFinite(Date.parse(committedAt)) ? committedAt : null };
  } catch {
    return unknownBuild;
  }
}
