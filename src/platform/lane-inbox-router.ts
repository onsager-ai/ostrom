import { T3InboxRateLimitError, T3InboxRouterClient } from "../connectors/t3/mcp-client.ts";
import { loopbackT3Url, readLocalT3Token } from "./t3-local-adapter.ts";
import { evaluateStoreGroupMessagePolicy, parseRosterSnapshot } from "./group-policy.ts";
import { formatLaneInboxDeliveryMessage, SYSTEM_DECISION_OUTBOX_FROM, SYSTEM_DECISION_OUTBOX_SENDER_SLUG } from "./lane-inbox.ts";
import type { PlatformStore } from "./store.ts";

export interface LaneInboxRouterClient { sendQueuedMessage(args: { environmentId: string; threadId: string; message: string; mode: "queue"; clientRequestId: string }, meta: { inboxId: string }, signal?: AbortSignal): Promise<{ receiptId?: string | undefined; messageId?: string | undefined; delivery?: string | undefined }> }
export interface LaneInboxRouterConfig { t3Url?: string | undefined; tokenPath: string; leaseOwner?: string | undefined; leaseTtlMs?: number | undefined; maxAttempts?: number | undefined; clientFactory?: (() => Promise<LaneInboxRouterClient> | LaneInboxRouterClient) | undefined; now?: (() => number) | undefined; autoStart?: boolean | undefined; }
export function startLaneInboxRouter(store: PlatformStore, config: LaneInboxRouterConfig, intervalMs = 5_000) {
  const abort = new AbortController(); const paused = new Set<string>(); const inflight = new Map<string, Set<Promise<void>>>();
  let running: Promise<void> | undefined; let dirty = false; let timer: ReturnType<typeof setInterval> | undefined;
  const nowIso = () => new Date(config.now?.() ?? Date.now()).toISOString();
  const leaseOwner = config.leaseOwner ?? `router_${process.pid}`;
  async function createClient(): Promise<LaneInboxRouterClient> {
    if (config.clientFactory) return await config.clientFactory();
    const token = await readLocalT3Token(config.tokenPath);
    return new T3InboxRouterClient({ mcpUrl: new URL("/mcp", loopbackT3Url(config.t3Url ?? "http://127.0.0.1:8787")).href }, token);
  }
  async function drainOnce(): Promise<void> {
    const now = nowIso(); store.pruneExpiredLaneInboxBodies(now);
    const snapshot = parseRosterSnapshot(store.readRosterSnapshot().body); if (!snapshot) return;
    const client = await createClient(); const skippedIds = new Set<string>();
    while (!abort.signal.aborted) {
      const row = store.leaseNextLaneInboxMessage({ leaseOwner, leaseTtlMs: config.leaseTtlMs ?? 60_000, pausedLaneSlugs: [...paused], skippedIds: [...skippedIds], maxAttempts: config.maxAttempts ?? 5, now: nowIso() });
      if (!row) return;
      const done = (async () => {
        const isSystemDecision = row.senderRole === "system" && row.senderLaneSlug === SYSTEM_DECISION_OUTBOX_SENDER_SLUG && row.senderLaneId === null;
        let current = parseRosterSnapshot(store.readRosterSnapshot().body);
        let decision = evaluateStoreGroupMessagePolicy(store, { channel: "router_queue_send", expectedRosterGeneration: snapshot.generation,
          ...(isSystemDecision ? { systemOrigin: "owner_decision_outbox" as const, sender: {} } : { sender: { laneSlug: row.senderLaneSlug } }), target: { laneSlug: row.targetLaneSlug }, kind: row.kind, reId: row.reId, eta: row.eta, allowCorrelatedChiefStatusEta: true });
        if (decision.reason === "roster_generation_changed") {
          current = parseRosterSnapshot(store.readRosterSnapshot().body);
          if (current) decision = evaluateStoreGroupMessagePolicy(store, { channel: "router_queue_send", expectedRosterGeneration: current.generation,
            ...(isSystemDecision ? { systemOrigin: "owner_decision_outbox" as const, sender: {} } : { sender: { laneSlug: row.senderLaneSlug } }), target: { laneSlug: row.targetLaneSlug }, kind: row.kind, reId: row.reId, eta: row.eta, allowCorrelatedChiefStatusEta: true });
        }
        if (!decision.allow) { store.releaseLaneInboxLease({ id: row.id, leaseOwner, countAttempt: false, error: decision.reason }); skippedIds.add(row.id); return; }
        const target = current?.lanes.find((lane) => lane.id === row.targetLaneSlug);
        const sender = current?.lanes.find((lane) => lane.id === row.senderLaneSlug);
        if (!target?.env || !target.thread || (!isSystemDecision && !sender)) { store.releaseLaneInboxLease({ id: row.id, leaseOwner, countAttempt: false, error: "target_endpoint_missing" }); skippedIds.add(row.id); return; }
        const fromRef = isSystemDecision ? SYSTEM_DECISION_OUTBOX_FROM : sender?.env && sender.thread ? `${sender.env}/${sender.thread}` : `lane:${sender?.id}`;
        try {
          const receipt = await client.sendQueuedMessage({ environmentId: target.env, threadId: target.thread,
            message: formatLaneInboxDeliveryMessage(row, fromRef), mode: "queue", clientRequestId: `${row.senderLaneSlug}:${row.clientRequestId}` }, { inboxId: row.id }, abort.signal);
          const receiptId = receipt.receiptId ?? receipt.messageId;
          const acceptedDelivery = receipt.delivery === undefined || receipt.delivery === "queued" || receipt.delivery === "started";
          if (!receiptId || !acceptedDelivery) throw new Error("T3 did not accept queued delivery");
          store.recordLaneInboxQueuedReceipt({ id: row.id, leaseOwner, receiptId, queuedAtT3: nowIso() });
        } catch (error) {
          store.releaseLaneInboxLease({ id: row.id, leaseOwner, countAttempt: !(error instanceof T3InboxRateLimitError), error: error instanceof Error ? error.message : "T3 delivery failed", maxAttempts: config.maxAttempts ?? 5 });
          skippedIds.add(row.id);
        }
      })();
      let laneInflight = inflight.get(row.targetLaneSlug); if (!laneInflight) inflight.set(row.targetLaneSlug, laneInflight = new Set());
      laneInflight.add(done);
      try {
        await done;
      } finally {
        laneInflight.delete(done);
        if (!laneInflight.size) inflight.delete(row.targetLaneSlug);
      }
    }
  }
  function wake(): void {
    if (abort.signal.aborted) return;
    if (running) { dirty = true; return; }
    running = drainOnce().catch((error) => console.error("Lane inbox drain failed", error)).finally(() => { running = undefined; if (dirty && !abort.signal.aborted) { dirty = false; wake(); } });
  }
  if (config.autoStart !== false) { timer = setInterval(wake, intervalMs); timer.unref(); wake(); }
  return {
    wake, drainOnce,
    pauseLane(slug: string) { paused.add(slug); },
    resumeLane(slug: string) { paused.delete(slug); wake(); },
    pausedLanes() { return [...paused].sort(); },
    async waitForLaneSettled(slug: string) { await Promise.all(inflight.get(slug) ?? []); },
    async close() { if (timer) clearInterval(timer); abort.abort(); await running; },
  };
}
