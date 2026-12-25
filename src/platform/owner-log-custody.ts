import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function isOwnerLogEntryId(value: unknown): value is string {
  return typeof value === "string" && value.length === 27 && /^ol_[0-9a-f]{24}$/.test(value);
}

interface CustodyInputs {
  geteuid: (() => number) | undefined;
  statSync: (path: string) => { uid: number; isDirectory(): boolean };
  agentSessionDir: string;
  requireUnprivileged?: boolean;
}

export function checkOwnerLogCustody(inputs: CustodyInputs): { ready: boolean } {
  try {
    const euid = inputs.geteuid?.();
    if (!Number.isInteger(euid) || (inputs.requireUnprivileged && euid === 0)) return { ready: false };
    const directory = inputs.statSync(inputs.agentSessionDir);
    return { ready: directory.isDirectory() && Number.isInteger(directory.uid) && euid !== directory.uid };
  } catch {
    return { ready: false };
  }
}

export function ownerLogCustody(env: NodeJS.ProcessEnv, requireUnprivileged = false) {
  return checkOwnerLogCustody({
    geteuid: process.geteuid, statSync, requireUnprivileged,
    agentSessionDir: env["OSTROM_AGENT_SESSION_DIR"] ?? env["T3CODE_HOME"] ?? join(homedir(), ".t3"),
  });
}
