import type { MobileDecision } from "./types.ts";

export interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
  removeItem(key: string): Promise<void>;
}

export interface SecretStore {
  clear(accountId: string): Promise<void>;
}

export interface Snapshot<T> {
  savedAt: string;
  data: T;
}

export type CacheResult<T> =
  | (Snapshot<T> & { offline: boolean })
  | { savedAt: null; data: null; offline: true };

const accountPrefix = (accountId: string): string => `ostrom:v1:${encodeURIComponent(accountId)}:`;
const cacheKey = (accountId: string, resource: string): string => `${accountPrefix(accountId)}${resource}`;

export async function readSnapshot<T>(store: KeyValueStore, accountId: string, resource: string): Promise<Snapshot<T> | null> {
  const raw = await store.getItem(cacheKey(accountId, resource));
  if (raw === null) return null;
  try {
    const snapshot = JSON.parse(raw) as Partial<Snapshot<T>> | null;
    if (typeof snapshot?.savedAt === "string" && Number.isFinite(Date.parse(snapshot.savedAt)) && snapshot.data !== undefined) {
      return { savedAt: snapshot.savedAt, data: snapshot.data };
    }
  } catch {
    // A corrupt snapshot is a cache miss.
  }
  return null;
}

export async function saveSnapshot<T>(store: KeyValueStore, accountId: string, resource: string, snapshot: Snapshot<T>): Promise<void> {
  await store.setItem(cacheKey(accountId, resource), JSON.stringify(snapshot));
}

export function formatOfflineBanner(savedAt?: string | null): string {
  const time = Date.parse(savedAt ?? "");
  return Number.isFinite(time) ? `Offline · data from ${new Date(time).toISOString().slice(11, 16)}` : "Offline · no cached snapshot";
}

type DecisionState = Pick<MobileDecision, "id" | "status" | "updatedAt">;

export function evaluateWriteGate({ online, refreshedAfterReconnect, decision, cachedDecision }: {
  online: boolean;
  refreshedAfterReconnect: boolean;
  decision?: DecisionState | null;
  cachedDecision?: DecisionState | null;
}): { allowed: true } | { allowed: false; reason: string } {
  if (!online) return { allowed: false, reason: "Offline. Decisions are read-only." };
  if (!refreshedAfterReconnect) return { allowed: false, reason: "Refresh decisions after reconnecting." };
  if (decision?.status !== "pending" || (cachedDecision != null && (
    decision.id !== cachedDecision.id || decision.status !== cachedDecision.status || decision.updatedAt !== cachedDecision.updatedAt
  ))) return { allowed: false, reason: "Decision is stale. Review the refreshed decision before acting." };
  return { allowed: true };
}

export async function clearSnapshots(accountId: string, store: KeyValueStore): Promise<void> {
  const keys = (await store.getAllKeys()).filter((key) => key.startsWith(accountPrefix(accountId)));
  await Promise.all(keys.map((key) => store.removeItem(key)));
}

export async function signOut(accountId: string, store: KeyValueStore, secretStore: SecretStore): Promise<void> {
  const results = await Promise.allSettled([clearSnapshots(accountId, store), secretStore.clear(accountId)]);
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}
