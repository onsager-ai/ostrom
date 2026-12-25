import { randomUUID } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";

import { PlatformNotFoundError, PlatformValidationError } from "../errors.ts";
import { assertVerifiedDecisionOwner } from "../m4-write-policy.ts";
import { isOwnerLogEntryId } from "../owner-log-custody.ts";
import { pathIdentifier } from "../store.ts";
import type { OwnerLogDecisionLink } from "../store.ts";

type AuditChange = { action: "link" | "unlink"; decisionId: string } | { action: "privacy"; private: boolean };

function validateEntryId(entryId: string) {
  if (!isOwnerLogEntryId(entryId)) throw new PlatformValidationError("invalid owner-log entry ID");
}

export function postgresOwnerLogStore(sql: Sql, actor: unknown) {
  assertVerifiedDecisionOwner(actor);
  const { sub } = actor;

  async function audit(
    db: Sql | TransactionSql, requestId: string, entryId: string, change: AuditChange, outcome: "attempted" | "succeeded",
  ) {
    await db`
      INSERT INTO ostrom_owner_log.owner_log_audit (
        request_id, outcome, occurred_at, actor_sub, action, entry_id, decision_id, is_private
      )
      VALUES (${requestId}, ${outcome}, ${new Date().toISOString()}, ${sub}, ${change.action}, ${entryId},
        ${change.action === "privacy" ? null : change.decisionId}, ${change.action === "privacy" ? change.private : null})`;
  }

  return {
    async listOwnerLogLinksForEntries(entryIds: string[]): Promise<OwnerLogDecisionLink[]> {
      entryIds.forEach(validateEntryId);
      return await sql<OwnerLogDecisionLink[]>`
        SELECT entry_id AS "entryId", decision_id AS "decisionId", created_at AS "createdAt"
        FROM ostrom_owner_log.owner_log_decision_links WHERE entry_id = ANY(${sql.array(entryIds)}::text[])
        ORDER BY entry_id COLLATE "C", decision_id COLLATE "C"`;
    },
    async linkOwnerLogDecision(entryId: string, decisionId: string) {
      validateEntryId(entryId);
      pathIdentifier(decisionId, "decision ID");
      await sql.begin(async (tx) => {
        const inserted = await tx`
          INSERT INTO ostrom_owner_log.owner_log_decision_links (entry_id, decision_id, created_at)
          VALUES (${entryId}, ${decisionId}, ${new Date().toISOString()})
          ON CONFLICT (entry_id, decision_id) DO NOTHING`.catch((error: unknown) => {
          if (typeof error === "object" && error !== null && "code" in error && error.code === "23503") {
            throw new PlatformNotFoundError("decision not found");
          }
          throw error;
        });
        if (inserted.count) await audit(tx, randomUUID(), entryId, { action: "link", decisionId }, "succeeded");
      });
    },
    async unlinkOwnerLogDecision(entryId: string, decisionId: string) {
      validateEntryId(entryId);
      pathIdentifier(decisionId, "decision ID");
      await sql.begin(async (tx) => {
        const deleted = await tx`DELETE FROM ostrom_owner_log.owner_log_decision_links WHERE entry_id = ${entryId} AND decision_id = ${decisionId}`;
        if (deleted.count) await audit(tx, randomUUID(), entryId, { action: "unlink", decisionId }, "succeeded");
      });
    },
    async auditPrivacyChange<T>(entryId: string, privateEntry: boolean, apply: () => Promise<T>): Promise<T> {
      validateEntryId(entryId);
      const requestId = randomUUID();
      const change = { action: "privacy", private: privateEntry } as const;
      // A failed or interrupted Semon call leaves a durable attempt with an unknown outcome.
      await audit(sql, requestId, entryId, change, "attempted");
      const result = await apply();
      await audit(sql, requestId, entryId, change, "succeeded");
      return result;
    },
  };
}
