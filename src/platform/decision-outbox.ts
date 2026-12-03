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

export function startDecisionOutbox(store: PlatformStore, { threadId, environmentId, t3Url, tokenPath, maxMismatchRetries = 3 }: {
  threadId: string;
  environmentId: string;
  t3Url: string;
  tokenPath: string;
  maxMismatchRetries?: number;
}, retryMs = 30_000) {
  const shutdown = new AbortController();
  let running: Promise<void> | undefined;
  let dirty = false;

  async function deliver(row: DecisionDelivery): Promise<"delivered" | "retry" | "thread_mismatch"> {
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

  async function drain(): Promise<void> {
    for (const row of store.pendingDecisionDeliveries()) {
      if (shutdown.signal.aborted) return;
      const outcome = await deliver(row);
      if (outcome === "thread_mismatch") {
        const alert = store.recordDecisionDeliveryMismatch(row, maxMismatchRetries);
        if (alert !== undefined) console.error(alert);
      } else {
        store.recordDecisionDelivery(row.audit_id, outcome === "delivered");
      }
    }
  }

  function wake(): void {
    if (shutdown.signal.aborted) return;
    if (running !== undefined) {
      dirty = true;
      return;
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
