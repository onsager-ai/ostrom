import { sha256Hex } from "./connector-protocol.ts";
import { loopbackT3Url, readLocalT3Token } from "./t3-local-adapter.ts";
import { T3ControlClient } from "./t3-orchestrator-adapter.ts";
import type { DecisionDelivery, PlatformStore } from "./store.ts";

function decisionMessage(delivery: DecisionDelivery): string {
  const {
    audit_id, decision_id, action, actor_sub, actor_email, confirmed_at, note, decision_sha256, title, answer,
    wb_msg_id, retracted_audit_id, original_wb_msg_id,
  } = delivery;
  const record = {
    decision_id, action, title, ...(answer ? { answer } : {}), actor: { sub: actor_sub, email: actor_email }, confirmed_at,
    ...(note === null ? {} : { note }),
    audit_id, decision_sha256, wb_msg_id,
    ...(retracted_audit_id === null ? {} : { retracted_audit_id, original_wb_msg_id }),
  };
  return `Owner decision recorded in Ostrom. Verify the audit ID before acting.\n`
    + `${JSON.stringify(record)}\n\n-- WB_MSG kind=decision from=native:ostrom:decision-outbox id=${wb_msg_id} re=${original_wb_msg_id ?? "none"}`;
}

function boundedText(value: string, limit: number) {
  const characters = Array.from(value);
  return characters.length <= limit ? { text: value }
    : { text: characters.slice(0, limit).join(""), truncated: true, sha256: sha256Hex(value) };
}

export function inboxDecisionBody(row: Pick<DecisionDelivery,
  "decision_id" | "action" | "wb_msg_id" | "audit_id" | "decision_sha256" | "confirmed_at" |
  "title" | "retracted_audit_id" | "original_wb_msg_id" | "note"
>): string {
  return JSON.stringify({
    decision_id: row.decision_id, action: row.action, wb_msg_id: row.wb_msg_id,
    audit_id: row.audit_id, decision_sha256: row.decision_sha256, confirmed_at: row.confirmed_at,
    title: boundedText(row.title, 200),
    ...(row.retracted_audit_id === null ? {} : {
      retracted_audit_id: row.retracted_audit_id, original_wb_msg_id: row.original_wb_msg_id,
      reason: row.note === null ? null : boundedText(row.note, 500),
    }),
  });
}

export function startDecisionOutbox(store: PlatformStore, { threadId, environmentId, t3Url, tokenPath, maxMismatchRetries = 3 }: {
  threadId: string | null;
  environmentId: string | null;
  t3Url: string;
  tokenPath: string;
  maxMismatchRetries?: number;
}, retryMs = 30_000) {
  const shutdown = new AbortController();
  let running: Promise<void> | undefined;
  let dirty = false;

  async function deliverLegacy(row: DecisionDelivery, threadId: string, environmentId: string): Promise<"delivered" | "retry" | "thread_mismatch"> {
    try {
      const token = await readLocalT3Token(tokenPath);
      if (token === undefined || shutdown.signal.aborted) return "retry";
      const client = new T3ControlClient({ mcpUrl: new URL("/mcp", loopbackT3Url(t3Url)).href },
        token, { "t3-mode-limit": "approval-required/default" }, shutdown.signal);
      const result = await client.call<{ threadId?: string | null; messageId?: string; delivery?: string }>("t3_thread_send", {
        environmentId, threadId, message: decisionMessage(row), mode: "queue", clientRequestId: row.client_request_id,
      });
      if (typeof result.threadId === "string" && result.threadId.length > 0 && result.threadId !== threadId) {
        return "thread_mismatch";
      }
      if (result.threadId === undefined || result.threadId === null || result.threadId === "") {
        console.warn(`Decision delivery response omitted threadId for decision ${row.decision_id}, audit ${row.audit_id}`);
      }
      return typeof result.messageId === "string" && result.messageId.length > 0
        && (result.delivery === "queued" || result.delivery === "started") ? "delivered" : "retry";
    } catch {
      // The next attempt uses the same request ID, including after an ambiguous T3 response.
      return "retry";
    }
  }

  function processInbox(row: DecisionDelivery): void {
    if (row.inbox_queued_at_t3 !== null) {
      store.recordDecisionDelivery(row.audit_id, true, row.inbox_queued_at_t3);
      return;
    }
    if (row.inbox_status === "dead") {
      const alert = store.recordDecisionInboxFailure(row);
      if (alert !== undefined) console.error(alert);
      return;
    }
    if (row.inbox_status !== null) return;

    const chiefs = store.listLanes().filter((lane) => lane.status === "active" && lane.role === "chief_pm");
    const [chief] = chiefs;
    if (chiefs.length !== 1 || !chief?.ownerEnvId?.trim() || !chief.ownerThreadId?.trim()) {
      const alert = store.recordMissingDecisionDeliveryTarget(row);
      if (alert !== undefined) console.error(alert);
      return;
    }
    try {
      store.enqueueSystemDecisionNotice({
        targetLaneSlug: chief.slug, clientRequestId: row.client_request_id, wbMsgId: row.wb_msg_id,
        reId: row.original_wb_msg_id ?? undefined, body: inboxDecisionBody(row),
      });
    } catch (error) {
      store.recordDecisionDelivery(row.audit_id, false);
      console.warn(`Decision ${row.decision_id} audit ${row.audit_id} inbox enqueue will retry:`,
        error instanceof Error ? error.message : String(error));
    }
  }

  async function drain(): Promise<void> {
    for (const row of store.pendingDecisionDeliveries()) {
      if (shutdown.signal.aborted) return;
      if (row.delivery_path === "inbox") {
        processInbox(row);
        continue;
      }
      if (!threadId || !environmentId) {
        const alert = store.recordMissingDecisionDeliveryTarget(row);
        if (alert !== undefined) console.error(alert);
        continue;
      }
      const outcome = await deliverLegacy(row, threadId, environmentId);
      if (outcome === "thread_mismatch") {
        const alert = store.recordDecisionDeliveryMismatch(row, maxMismatchRetries);
        if (alert !== undefined) console.error(alert);
      } else {
        store.recordDecisionDelivery(row.audit_id, outcome === "delivered");
      }
    }
  }

  function wake(): Promise<void> | undefined {
    if (shutdown.signal.aborted) return;
    if (running !== undefined) {
      dirty = true;
      return running;
    }
    running = drain().catch(() => {
      console.error("Could not update the decision outbox");
    }).finally(() => {
      running = undefined;
      if (dirty && !shutdown.signal.aborted) {
        dirty = false;
        wake();
      }
    });
    return running;
  }

  const timer = setInterval(wake, retryMs);
  timer.unref();
  wake();
  return {
    wake,
    async close() {
      clearInterval(timer);
      shutdown.abort();
      await running;
    },
  };
}
