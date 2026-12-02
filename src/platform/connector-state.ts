import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import { computeKeyFingerprint } from "./connector-protocol.ts";

export const defaultLocalT3Url = "http://127.0.0.1:3773";

export interface ConnectorState {
  hostId: string;
  hostLabel: string;
  serverUrl: string;
  connectorKind: "t3";
  privateKeyPem: string;
  publicKeySpki: string;
  keyFingerprint: string;
  connectorToken?: string;
  expiresAt: string;
  serverPublicKeySpki: string;
  runtimeCeiling: "approval-required" | "full-access";
  t3Url: string;
  t3TokenPath?: string;
  t3EnvironmentId?: string;
  chiefPmSessionId?: string;
  chiefPmEnvironmentId?: string;
}

const hostIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const connectorTokenPattern = /^[A-Za-z0-9_-]{43}$/;

export function connectorStatePath(stateDir: string, hostId: string): string {
  if (!hostIdPattern.test(hostId)) throw new Error("Invalid connector host ID");
  return join(stateDir, "connector", hostId + ".json");
}

function owned(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

async function connectorDirectory(stateDir: string, create = false): Promise<string> {
  const path = join(stateDir, "connector");
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || !owned(stat.uid) || (stat.mode & 0o777) !== 0o700) {
    throw new Error("Connector state directory must be owned by the current user with mode 0700");
  }
  return path;
}

export async function readPrivateConnectorFile(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !owned(stat.uid) || (stat.mode & 0o777) !== 0o600) {
      throw new Error("Connector files must be owned by the current user with mode 0600");
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function resolveConnectorHostId(stateDir: string): Promise<string> {
  const path = await connectorDirectory(stateDir);
  const hosts = (await readdir(path, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name.slice(0, -5))
    .filter((id) => hostIdPattern.test(id));
  if (hosts.length !== 1) throw new Error("Specify a paired connector host with --host-id");
  return hosts[0]!;
}

export async function readConnectorState(stateDir: string, hostId: string): Promise<ConnectorState> {
  const path = connectorStatePath(stateDir, hostId);
  await connectorDirectory(stateDir);
  const raw = await readPrivateConnectorFile(path);
  let state: ConnectorState;
  try {
    state = JSON.parse(raw) as ConnectorState;
    if (state.runtimeCeiling === undefined) state.runtimeCeiling = "approval-required";
    if (state.hostId !== hostId || state.connectorKind !== "t3" ||
        typeof state.hostLabel !== "string" || typeof state.serverUrl !== "string" ||
        typeof state.privateKeyPem !== "string" || typeof state.t3Url !== "string" ||
        typeof state.expiresAt !== "string" || !Number.isFinite(Date.parse(state.expiresAt)) ||
        computeKeyFingerprint(state.publicKeySpki) !== state.keyFingerprint ||
        (state.runtimeCeiling !== "approval-required" && state.runtimeCeiling !== "full-access") ||
        (state.connectorToken !== undefined &&
          (typeof state.connectorToken !== "string" || !connectorTokenPattern.test(state.connectorToken))) ||
        [state.t3TokenPath, state.t3EnvironmentId, state.chiefPmSessionId, state.chiefPmEnvironmentId]
          .some((value) => value !== undefined && typeof value !== "string")) {
      throw new Error();
    }
    computeKeyFingerprint(state.serverPublicKeySpki);
  } catch {
    throw new Error("Invalid connector state");
  }
  return state;
}

async function withStateLock<T>(directory: string, action: () => Promise<T>): Promise<T> {
  const lockPath = join(directory, ".lock");
  let lock;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { lock = await open(lockPath, "wx", 0o600); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await lstat(lockPath);
      if (Date.now() - info.mtimeMs < 60_000) throw new Error("Connector state is locked by another process");
      await unlink(lockPath);
    }
  }
  if (!lock) throw new Error("Could not lock connector state");
  try { return await action(); }
  finally { await lock.close(); await unlink(lockPath).catch(() => {}); }
}

async function replaceConnectorState(directory: string, path: string, state: ConnectorState): Promise<void> {
  const temp = join(directory, randomUUID() + ".tmp");
  const file = await open(temp, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(state) + "\n", "utf8");
    await file.sync();
    await file.close();
    await rename(temp, path);
    const dir = await open(directory, constants.O_RDONLY);
    try { await dir.sync(); } finally { await dir.close(); }
  } catch (error) {
    await file.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export async function writeConnectorState(stateDir: string, state: ConnectorState): Promise<string> {
  const path = connectorStatePath(stateDir, state.hostId);
  const directory = await connectorDirectory(stateDir, true);
  await withStateLock(directory, () => replaceConnectorState(directory, path, state));
  return path;
}

export async function clearConnectorToken(stateDir: string, hostId: string, token: string): Promise<void> {
  const path = connectorStatePath(stateDir, hostId);
  const directory = await connectorDirectory(stateDir);
  await withStateLock(directory, async () => {
    const state = await readConnectorState(stateDir, hostId);
    if (state.hostId !== hostId || state.connectorToken !== token) return;
    delete state.connectorToken;
    await replaceConnectorState(directory, path, state);
  });
}
