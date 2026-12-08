import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type RemoteConfig = { sshTarget?: string; remoteNode?: string; remoteCli?: string; apiUrl?: string; tokenFile?: string };

function remoteConfig(env: NodeJS.ProcessEnv): RemoteConfig {
  const explicitPath = env["OSTROM_GOAL_CONFIG"];
  const path = explicitPath ?? join(homedir(), ".config", "ostrom", "goal-remote.json");
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    if (explicitPath === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const config: unknown = JSON.parse(contents);
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error("goal remote config must be a JSON object");
  }
  for (const key of ["sshTarget", "remoteNode", "remoteCli", "apiUrl", "tokenFile"] as const) {
    if (!(key in config)) continue;
    const value = (config as Record<string, unknown>)[key];
    if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
      throw new Error(`goal remote config ${key} must be non-empty text`);
    }
  }
  const value = config as Record<string, unknown>;
  if (("apiUrl" in value || "tokenFile" in value) && (typeof value.apiUrl !== "string" || typeof value.tokenFile !== "string" || ["sshTarget", "remoteNode", "remoteCli"].some((key) => key in value))) throw new Error("goal remote HTTP config requires apiUrl and tokenFile and cannot include SSH settings");
  return config as RemoteConfig;
}

export function remoteHttpTransport(socketPath: string, env: NodeJS.ProcessEnv): { apiUrl: string; tokenFile: string } | undefined {
  if (existsSync(socketPath)) return undefined;
  const config = remoteConfig(env);
  return config.apiUrl === undefined || config.tokenFile === undefined ? undefined : { apiUrl: config.apiUrl, tokenFile: config.tokenFile };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

type SshLimits = { timeout: number; maxBuffer: number };
type RemoteCommandOptions = { limits?: SshLimits; callerEnvironment?: string | undefined; mcpReadOnly?: boolean };

function runSsh(args: string[], input: string, env: NodeJS.ProcessEnv, limits?: SshLimits) {
  return spawnSync("ssh", args, { input, env, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, ...limits });
}

export function remoteTransport(socketPath: string, env: NodeJS.ProcessEnv, ssh = runSsh) {
  if (existsSync(socketPath)) return undefined;
  const config = remoteConfig(env);
  if (config.apiUrl !== undefined) return undefined;
  const target = env["OSTROM_REMOTE"]?.trim() || env["OSTROM_GOAL_SSH_TARGET"]?.trim()
    || env["OSTROM_GOAL_REMOTE"]?.trim() || config.sshTarget;
  if (target === undefined) return undefined;
  const remoteCli = config.remoteCli ?? "ostrom-platform";
  const executable = config.remoteNode === undefined ? [remoteCli] : [config.remoteNode, "--", remoteCli];

  return (argv: readonly string[], input = "", callerThread?: string, options: RemoteCommandOptions = {}) => {
    // SSH joins the remote command into shell text. Quote every argument as a literal.
    const command = [...executable, ...argv].map(shellQuote).join(" ");
    const remote = [
      ...(callerThread === undefined ? [] : [`T3CODE_THREAD_ID=${shellQuote(callerThread)}`]),
      ...(options.callerEnvironment ? [`T3CODE_ENVIRONMENT_ID=${shellQuote(options.callerEnvironment)}`] : []),
      ...(options.mcpReadOnly ? ["OSTROM_MCP_WRITES=0"] : []),
      command,
    ].join(" ");
    const result = ssh(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "StrictHostKeyChecking=accept-new",
      "--", target, remote], input, env, options.limits);
    if (result.error !== undefined) throw result.error;
    return result;
  };
}

export type SshRunner = typeof runSsh;
