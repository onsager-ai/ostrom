// Ostrom's one SQLite store: typed access to its own domain records, and nothing else.
// See docs/direction.md, "Data model". Only the operations milestone 1 needs live here.

import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { budgetReached, budgetUsage, budgetWarning } from "../budget/budgets.ts";
import type { BudgetDefaults } from "../budget/budgets.ts";
import { migrate } from "./migrations.ts";
import { ModelStore } from "./models.ts";
import { modelOutcomes, type ModelOutcome } from "./outcomes.ts";
import { TicketSelections, type SelectionDecision } from "./ticket-selection.ts";

export type SourceKind = "github";
export type ThreadKind = "issue" | "pull_request";
export type Verdict = "accept" | "ignore" | "stop";
export type TicketState = "open" | "paused" | "ended";
export type AssignmentState = "pending" | "running" | "ended";
/** What the last observation of a running Worker found worth flagging. */
export type AssignmentOutcome = "waiting" | "failed" | "cancelled";

export interface Source {
  id: number;
  kind: SourceKind;
  name: string;
  cursor: string | null;
}

export interface NewThread {
  sourceId: number;
  kind: ThreadKind;
  number: number;
  url: string;
}

export interface Thread extends NewThread {
  id: number;
  /** The GitHub issue-comment id of Ostrom's status card, once its first post succeeded. */
  statusCardCommentId: number | null;
}

export interface NewTrigger {
  sourceId: number;
  sourceEventId: string;
  threadId: number;
  kind: string;
  actor: string;
  url: string;
  occurredAt: Date;
  reviewId?: string;
  body?: string;
  path?: string;
  line?: number;
}

/** A stored trigger. Timestamps are ISO strings as stored. */
export interface Trigger {
  id: number;
  sourceId: number;
  sourceEventId: string;
  threadId: number;
  kind: string;
  actor: string;
  url: string;
  occurredAt: string;
  receivedAt: string;
  reviewId?: string;
  body?: string;
  path?: string;
  line?: number;
}

/**
 * A follow-up owed to a Worker: an undecided trigger on a thread that an open ticket is
 * subscribed to, not yet delivered to that ticket. The assignment is the ticket's latest running
 * one, or null when the ticket has no running Worker to take it.
 */
export interface PendingDelivery {
  trigger: Trigger;
  ticketId: number;
  assignmentId: number | null;
}

/** A review delivered to one native turn, whose reply is owed when that turn resumes. */
export interface ReviewDelivery {
  threadId: number;
  reviewId: string;
}

export type CommandReceiptName = "use" | "effort" | "redirect" | "pause" | "resume" | "stop" | "forbidden" | "close_issue" | "close_pull_request" | "ignore_issue_state";

export interface PendingCommand {
  trigger: Trigger;
  ticketId: number;
}

export interface NewDecision {
  threadId: number;
  triggerIds: readonly number[];
  verdict: Verdict;
  reason: string;
  /** A reply to post on the thread, queued in the same transaction under `decisionReplyId`. */
  reply?: string;
}

/** The outbox id of the reply a decision carried: stable, so the reply is sent once. */
export function decisionReplyId(decisionId: number): string {
  return `decision-${decisionId}`;
}

export interface Ticket {
  id: number;
  decisionId: number;
  state: TicketState;
  openedAt: string;
  endedAt: string | null;
  pauseCause: string | null;
  /** Set before stop cancellation/cleanup; resume deliberately does not clear it. */
  stopRequestedAt: string | null;
}

export type QueuedTurnKind = "follow_up" | "review" | "control" | "budget_pause" | "stuck" | "recovery" | "conflict" | "ci_fix" | "dispatched_run";
export type QueuedTurnState = "queued" | "running" | "finished" | "cancelled";

export interface WorkerReviewTarget { headSha: string; prNumber?: number; }
export interface WorkerTurnContract { review?: WorkerReviewTarget; continueRunId?: string; }
export interface WorkerRun {
  assignmentId: number;
  attemptId: string;
  attemptN: number;
  runId: string;
  review: WorkerReviewTarget | undefined;
}
type WorkerAttemptPair = Pick<WorkerRun, "attemptId" | "attemptN">;
type WorkerUsage = Pick<WorkerTurn, "inputTokens" | "cachedInputTokens" | "outputTokens">;

/** A durable Worker prompt. Source pointers identify domain data, not a transcript. */
export interface QueuedTurn {
  assignmentId: number;
  deliveryKey: string;
  kind: QueuedTurnKind;
  sourcePointer: string | null;
  prompt: string;
  state: QueuedTurnState;
  turnId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  contract?: WorkerTurnContract;
}

/** Limits and accumulated usage for one ticket. Token usage includes input, cached input and output. */
export interface TicketBudget {
  ticketId: number;
  openedAt: string;
  timeMinutes: number;
  idleMinutes: number;
  turnLimit: number;
  tokenLimit: number;
  escalationLimit: number;
  escalations: number;
  turns: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Finished native-turn time accumulated for this ticket, in seconds. */
  completedTurnSeconds: number;
  /** When the ticket's running turn started; null between turns. */
  turnStartedAt: string | null;
}

/** The compact records displayed by the local operator API. */
export interface OperatorTicket extends Ticket {
  thread: Thread;
  assignment: Assignment | null;
  budget: TicketBudget;
  budgetUsage: Record<"time" | "idle" | "turns" | "tokens" | "escalations", number>;
  budgetWarning: "time" | "idle" | "turns" | "tokens" | "escalations" | null;
  pullRequests: string[];
  mergeCandidate: { policy: string; blockingReason: string | null; quietDeadline: string | null } | null;
  latestFailure: { kind: "assignment" | "dispatch"; summary: string; at: string } | null;
  recentFailures: { kind: "assignment" | "dispatch"; summary: string; at: string }[];
}

export type IntakeReason = "missing @ostrom mention" | "unauthorized author" | "approval without feedback";
export interface IntakeReceipt {
  sourceId: number;
  sourceEventId: string;
  url: string;
  observedAt: string;
  reason: IntakeReason;
}
export interface OperatorIntakeItem {
  eventId: string;
  url: string;
  observedAt: string;
  disposition: "accept" | "ignore" | "stop" | "awaiting decision" | "excluded";
  reason: string | null;
}

export interface PushedHead { prNumber: number; sha: string; }

export interface WorkerTurn {
  id: number;
  assignmentId: number;
  ticketId: number;
  startedAt: string;
  endedAt: string | null;
  harness: "claude" | "codex";
  requestedModel: string;
  requestedEffort: string | null;
  reason: string | null;
  observedModel: string | null;
  observedEffort: string | null;
  kind: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  status: "running" | "completed" | "cancelled" | "failed" | "interrupted";
  result: string | null;
}

export interface OperatorTicketDetail extends OperatorTicket {
  context: TicketContext;
  triggers: Trigger[];
  decisions: { id: number; verdict: Verdict; reason: string; decidedAt: string }[];
  assignments: Assignment[];
  turns: WorkerTurn[];
  selections: SelectionDecision[];
  outbox: Reply[];
}

export interface OperatorStatus {
  tickets: { open: number; paused: number; ended: number };
  runningWorkers: Assignment[];
  stuckTickets: { ticketId: number; assignmentId: number; cause: string | null; detectedAt: string }[];
  tokensToday: number;
  watchdog: { lastAttemptAt: string | null; lastSuccess: boolean | null; lastSuccessAt: string | null; error: string | null };
}

export interface Assignment {
  id: number;
  ticketId: number;
  state: AssignmentState;
  harness: "claude" | "codex" | null;
  model: string | null;
  sessionId: string | null;
  worktree: string | null;
  branch: string | null;
  machine: string | null;
  turns: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  lastError: string | null;
  consecutiveErrors: number;
  /** Silent stuck-ladder recovery attempts since the last human follow-up. */
  stallRecoveryAttempts: number;
  /** The last time this Worker completed a turn. */
  lastActivityAt: string | null;
  /** Set while a turn runs; still set when ostromd starts means the turn was interrupted. */
  turnStartedAt: string | null;
  interruptions: number;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** Why the assignment ended; always set when it ended without starting. */
  endReason: string | null;
  outcome: AssignmentOutcome | null;
  outcomeAt: string | null;
}

/** What a Worker brief is built from: the accepted thread, the decision, and its triggers. */
export interface TicketContext {
  ticket: Ticket;
  thread: Thread;
  source: Source;
  reason: string;
  triggerUrls: string[];
}

/** One stall episode of a running assignment (migration 5). */
export interface Stall {
  id: number;
  assignmentId: number;
  semonReason: string | null;
  detail: string | null;
  detectedAt: string;
  clearedAt: string | null;
  action: StallAction | null;
  answeredAt: string | null;
  cause: string | null;
  recoveryAttempts: number;
  publicAt: string | null;
  clearedByHumanAt: string | null;
}

export interface NewStall {
  assignmentId: number;
  semonReason: string | null;
  detail: string | null;
  cause?: string;
}

/** The Router's answer to a flagged stall: leave the Worker be, or stop the work. */
export type StallAction = "wait" | "stop";

/** The outbox id of the reply the Router wrote for a stall: stable, so it is sent once. */
export function stallReplyId(stallId: number): string {
  return `stall-${stallId}`;
}

export type OutboxKind = "comment" | "edit" | "reaction" | "label";

export interface MergeCandidate {
  id: number;
  assignmentId: number;
  repository: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  policy: string;
  activityFingerprint: string | null;
  activityAt: string | null;
  readyReplyId: string | null;
  readySentAt: string | null;
  quietDeadline: string | null;
  blockingReason: string | null;
}

export type MergeAttemptState = "pending" | "confirmed" | "failed" | "unknown";
export interface MergeAttempt {
  id: number;
  candidateId: number;
  repository: string;
  prNumber: number;
  headSha: string;
  attemptNumber: number;
  method: "squash";
  requestedAt: string;
  actorId: number;
  responseSha: string | null;
  error: string | null;
  nextRetryAt: string | null;
  state: MergeAttemptState;
}

export interface NewReply {
  id: string;
  threadId: number;
  body: string;
  kind?: OutboxKind;
  /** GitHub comment id for an edit; source comment URL for a reaction. */
  target?: string;
  reaction?: "eyes" | "+1" | "confused";
  /** A human question: it bypasses batching and the per-thread comment gap. */
  blocking?: boolean;
}

export interface Reply {
  id: string;
  threadId: number;
  body: string;
  kind: OutboxKind;
  target: string | null;
  reaction: "eyes" | "+1" | "confused" | null;
  blocking: boolean;
  enqueuedAt: string;
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  sentAt: string | null;
}

/** An insert that may have hit an existing row. */
export interface Inserted {
  id: number;
  duplicate: boolean;
}

/** A state change the record's current state does not allow. */
export class IllegalTransition extends Error {
  override name = "IllegalTransition";
}

export interface StoreOptions {
  /** The clock used for every timestamp the store writes and for due-reply checks. */
  now?: () => Date;
}

type Row = Record<string, unknown>;

export class Store {
  readonly models: ModelStore;
  readonly selections: TicketSelections;
  readonly #db: DatabaseSync;
  readonly #now: () => Date;

  constructor(db: DatabaseSync, options: StoreOptions = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
    migrate(db, this.#now());
    this.models = new ModelStore(db, this.#now);
    this.selections = new TicketSelections(db, this.#now);
  }

  /** Opens (creating if needed) the store at `path`; `:memory:` gives a throwaway store. */
  static open(path: string, options: StoreOptions = {}): Store {
    return new Store(new DatabaseSync(path, { enableForeignKeyConstraints: true }), options);
  }

  close(): void {
    this.#db.close();
  }

  // --- sources and threads -------------------------------------------------------------------

  /** Returns the source, creating it with no cursor on first use. */
  ensureSource(kind: SourceKind, name: string): Source {
    this.#run("INSERT INTO source (kind, name) VALUES (?, ?) ON CONFLICT DO NOTHING", kind, name);
    const row = this.#get("SELECT * FROM source WHERE kind = ? AND name = ?", kind, name)!;
    return toSource(row);
  }

  readCursor(sourceId: number): string | null {
    const row = this.#get("SELECT cursor FROM source WHERE id = ?", sourceId);
    if (row === undefined) throw new Error(`no source ${sourceId}`);
    return row["cursor"] as string | null;
  }

  advanceCursor(sourceId: number, cursor: string): void {
    const { changes } = this.#run("UPDATE source SET cursor = ? WHERE id = ?", cursor, sourceId);
    if (Number(changes) !== 1) throw new Error(`no source ${sourceId}`);
  }

  /** Records an excluded intake event once, preserving its first observation time. */
  recordIntakeReceipt(receipt: Omit<IntakeReceipt, "observedAt"> & { observedAt?: string }): void {
    this.#run(
      `INSERT INTO intake_receipt (source_id, source_event_id, url, observed_at, reason)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (source_id, source_event_id) DO NOTHING`,
      receipt.sourceId, receipt.sourceEventId, receipt.url, receipt.observedAt ?? this.#stamp(), receipt.reason,
    );
  }

  hasApprovalReceipt(sourceId: number, sourceEventId: string): boolean {
    return this.#get("SELECT 1 FROM intake_receipt WHERE source_id = ? AND source_event_id = ? AND reason = 'approval without feedback'", sourceId, sourceEventId) !== undefined;
  }

  hasTriggerEvent(sourceId: number, sourceEventId: string): boolean {
    return this.#get('SELECT 1 FROM "trigger" WHERE source_id = ? AND source_event_id = ?', sourceId, sourceEventId) !== undefined;
  }

  /** Recent triggers with their latest Router decision, plus excluded event receipts. */
  operatorIntake(limit = 50): OperatorIntakeItem[] {
    const triggers = this.#all(
      `SELECT trigger.source_event_id, trigger.url, trigger.received_at,
              (SELECT decision.verdict FROM decision JOIN decision_trigger ON decision_trigger.decision_id = decision.id
               WHERE decision_trigger.trigger_id = trigger.id ORDER BY decision.id DESC LIMIT 1) AS verdict,
              (SELECT decision.reason FROM decision JOIN decision_trigger ON decision_trigger.decision_id = decision.id
               WHERE decision_trigger.trigger_id = trigger.id ORDER BY decision.id DESC LIMIT 1) AS reason
       FROM "trigger" AS trigger
       ORDER BY trigger.received_at DESC, trigger.url, trigger.source_event_id LIMIT ?`,
      limit,
    ).map((row): OperatorIntakeItem => ({
      eventId: row["source_event_id"] as string, url: row["url"] as string, observedAt: row["received_at"] as string,
      disposition: (row["verdict"] as OperatorIntakeItem["disposition"] | null) ?? "awaiting decision",
      reason: row["reason"] as string | null,
    }));
    const receipts = this.#all("SELECT source_event_id, url, observed_at, reason FROM intake_receipt ORDER BY observed_at DESC, url, source_event_id LIMIT ?", limit).map((row): OperatorIntakeItem => ({
      eventId: row["source_event_id"] as string, url: row["url"] as string, observedAt: row["observed_at"] as string,
      disposition: "excluded", reason: row["reason"] as string,
    }));
    return [...triggers, ...receipts].sort((a, b) => b.observedAt.localeCompare(a.observedAt) || a.url.localeCompare(b.url) || a.eventId.localeCompare(b.eventId)).slice(0, limit);
  }

  findThread(sourceId: number, number: number): Thread | null {
    const row = this.#get("SELECT * FROM thread WHERE source_id = ? AND number = ?", sourceId, number);
    return row === undefined ? null : this.getThread(row["id"] as number);
  }

  /** Returns the thread's id, creating the thread on first sight. */
  ensureThread(thread: NewThread): number {
    this.#run(
      "INSERT INTO thread (source_id, kind, number, url) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      thread.sourceId,
      thread.kind,
      thread.number,
      thread.url,
    );
    const row = this.#get(
      "SELECT id, kind FROM thread WHERE source_id = ? AND number = ?",
      thread.sourceId,
      thread.number,
    )!;
    if (row["kind"] !== thread.kind) {
      throw new Error(`thread #${thread.number} is kind ${String(row["kind"])}, not ${thread.kind}`);
    }
    return row["id"] as number;
  }

  getThread(threadId: number): Thread {
    const row = this.#get("SELECT * FROM thread WHERE id = ?", threadId);
    if (row === undefined) throw new Error(`no thread ${threadId}`);
    return {
      id: row["id"] as number,
      sourceId: row["source_id"] as number,
      kind: row["kind"] as ThreadKind,
      number: row["number"] as number,
      url: row["url"] as string,
      statusCardCommentId: row["status_card_comment_id"] as number | null,
    };
  }

  /** Records the one GitHub comment that may be edited as this thread's status card. */
  setStatusCardCommentId(threadId: number, commentId: number): void {
    if (!Number.isSafeInteger(commentId) || commentId <= 0) throw new Error("status card comment id must be positive");
    const { changes } = this.#run(
      "UPDATE thread SET status_card_comment_id = ? WHERE id = ? AND status_card_comment_id IS NULL",
      commentId,
      threadId,
    );
    if (Number(changes) === 1) return;
    const thread = this.getThread(threadId);
    if (thread.statusCardCommentId === commentId) return;
    throw new IllegalTransition(`thread ${threadId} already has status card comment ${String(thread.statusCardCommentId)}`);
  }

  // --- triggers ------------------------------------------------------------------------------

  getTrigger(triggerId: number): Trigger {
    const row = this.#get("SELECT * FROM \"trigger\" WHERE id = ?", triggerId);
    if (row === undefined) throw new Error(`no trigger ${triggerId}`);
    return toTrigger(row);
  }

  /** Records an event once. A repeat of the same source event id is a no-op marked duplicate. */
  insertTrigger(trigger: NewTrigger): Inserted {
    const inserted = this.#get(
      `INSERT INTO "trigger"
         (source_id, source_event_id, thread_id, kind, actor, url, occurred_at, received_at, review_id, body, path, line)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (source_id, source_event_id) DO NOTHING
       RETURNING id`,
      trigger.sourceId,
      trigger.sourceEventId,
      trigger.threadId,
      trigger.kind,
      trigger.actor,
      trigger.url,
      trigger.occurredAt.toISOString(),
      this.#stamp(),
      trigger.reviewId ?? null,
      trigger.body ?? null,
      trigger.path ?? null,
      trigger.line ?? null,
    );
    if (inserted !== undefined) return { id: inserted["id"] as number, duplicate: false };
    const existing = this.#get(
      `SELECT id FROM "trigger" WHERE source_id = ? AND source_event_id = ?`,
      trigger.sourceId,
      trigger.sourceEventId,
    )!;
    return { id: existing["id"] as number, duplicate: true };
  }

  /**
   * Triggers that still need the Router, oldest first: no decision has judged them, no Worker has
   * been sent them, and no open ticket is subscribed to their thread (those go to its Worker). A
   * trigger stored before a crash and never routed is still here on the next pass.
   */
  undecidedTriggers(): Trigger[] {
    return this.#all(
      `SELECT * FROM "trigger" AS t
       WHERE NOT EXISTS (SELECT 1 FROM decision_trigger WHERE trigger_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM delivery WHERE trigger_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM command_receipt WHERE trigger_id = t.id)
         AND (
           t.kind = 'issue_state' OR NOT EXISTS (
             SELECT 1 FROM subscription JOIN ticket ON ticket.id = subscription.ticket_id
             WHERE subscription.thread_id = t.thread_id AND ticket.state IN ('open', 'paused')))
       ORDER BY t.occurred_at, t.id`,
    ).map(toTrigger);
  }

  // --- decisions and tickets -----------------------------------------------------------------

  /**
   * Records the Router's judgement. In the same transaction a reply is queued, so a decision never
   * exists without the acknowledgement it carried, and an accept opens a ticket subscribed to the
   * decision's own thread, so later comments there go to the ticket's Worker as follow-ups
   * instead of reaching the Router as new work. The accepted triggers have this decision, so
   * they are never delivered as follow-ups themselves.
   */
  recordDecision(decision: NewDecision, budget?: BudgetDefaults): {
    decisionId: number;
    ticketId: number | null;
    replyId: string | null;
  } {
    return this.#transaction(() => {
      const at = this.#stamp();
      const decisionId = this.#get(
        "INSERT INTO decision (thread_id, verdict, reason, decided_at) VALUES (?, ?, ?, ?) RETURNING id",
        decision.threadId,
        decision.verdict,
        decision.reason,
        at,
      )!["id"] as number;
      for (const triggerId of decision.triggerIds) {
        const row = this.#get(`SELECT thread_id FROM "trigger" WHERE id = ?`, triggerId);
        if (row === undefined) throw new Error(`no trigger ${triggerId}`);
        if (row["thread_id"] !== decision.threadId) {
          throw new Error(`trigger ${triggerId} is not on thread ${decision.threadId}`);
        }
        this.#run(
          "INSERT INTO decision_trigger (decision_id, trigger_id) VALUES (?, ?)",
          decisionId,
          triggerId,
        );
      }
      let replyId: string | null = null;
      if (decision.reply !== undefined) {
        if (decision.reply.trim() === "") throw new Error("a decision's reply must not be empty");
        replyId = decisionReplyId(decisionId);
        this.#insertReply({ id: replyId, threadId: decision.threadId, body: decision.reply });
      }
      if (decision.verdict !== "accept") return { decisionId, ticketId: null, replyId };
      const ticketId = this.#get(
        "INSERT INTO ticket (decision_id, state, opened_at) VALUES (?, 'open', ?) RETURNING id",
        decisionId,
        at,
      )!["id"] as number;
      this.#run(
        "INSERT INTO subscription (ticket_id, thread_id, subscribed_at) VALUES (?, ?, ?)",
        ticketId,
        decision.threadId,
        at,
      );
      if (budget !== undefined) this.setTicketBudget(ticketId, budget);
      return { decisionId, ticketId, replyId };
    });
  }

  /** Open tickets that have never had an assignment: accepted, but no Worker was created yet. */
  undispatchedTickets(): number[] {
    return this.#all(
      `SELECT id FROM ticket WHERE state = 'open'
       AND NOT EXISTS (SELECT 1 FROM assignment WHERE assignment.ticket_id = ticket.id)
       ORDER BY id`,
    ).map((row) => row["id"] as number);
  }

  getTicket(ticketId: number): Ticket {
    const row = this.#get("SELECT * FROM ticket WHERE id = ?", ticketId);
    if (row === undefined) throw new Error(`no ticket ${ticketId}`);
    return toTicket(row);
  }

  /** Tickets in operator-list order, with the fields needed by CLI and dashboard clients. */
  operatorTickets(): OperatorTicket[] {
    const tickets = this.#all("SELECT id FROM ticket ORDER BY id DESC").map((row) => this.#operatorTicket(row["id"] as number));
    const failures = tickets.flatMap((ticket) => ticket.recentFailures.map((failure, index) => ({ ticketId: ticket.id, index, failure })))
      .sort((a, b) => b.failure.at.localeCompare(a.failure.at)).slice(0, 20);
    const visible = new Map<number, Set<number>>();
    for (const { ticketId, index } of failures) {
      const entries = visible.get(ticketId) ?? new Set<number>();
      entries.add(index);
      visible.set(ticketId, entries);
    }
    return tickets.map((ticket) => {
      const keep = visible.get(ticket.id) ?? new Set<number>();
      const recentFailures = ticket.recentFailures.filter((_, index) => keep.has(index));
      return { ...ticket, recentFailures, latestFailure: recentFailures[0] ?? null };
    });
  }

  /** One ticket and its durable operator-visible timeline. */
  operatorTicket(ticketId: number): OperatorTicketDetail {
    const summary = this.#operatorTicket(ticketId);
    const context = this.ticketContext(ticketId);
    const triggers = this.#all(
      `SELECT "trigger".* FROM "trigger" JOIN subscription ON subscription.thread_id = "trigger".thread_id
       WHERE subscription.ticket_id = ? ORDER BY "trigger".occurred_at, "trigger".id`,
      ticketId,
    ).map(toTrigger);
    const decisions = this.#all(
      `SELECT decision.id, decision.verdict, decision.reason, decision.decided_at FROM decision
       JOIN subscription ON subscription.thread_id = decision.thread_id WHERE subscription.ticket_id = ?
       ORDER BY decision.id`,
      ticketId,
    ).map((row) => ({ id: row["id"] as number, verdict: row["verdict"] as Verdict, reason: row["reason"] as string, decidedAt: row["decided_at"] as string }));
    const assignments = this.#all("SELECT * FROM assignment WHERE ticket_id = ? ORDER BY id", ticketId).map(toAssignment);
    const outbox = this.#all(
      `SELECT outbox.* FROM outbox JOIN subscription ON subscription.thread_id = outbox.thread_id
       WHERE subscription.ticket_id = ? ORDER BY outbox.enqueued_at, outbox.id`,
      ticketId,
    ).map(toReply);
    return { ...summary, context, triggers, decisions, assignments, turns: this.ticketTurns(ticketId), selections: this.selections.history(ticketId), outbox };
  }

  /** The daemon-wide counter view. Time zone is SQLite's UTC day, matching stored timestamps. */
  operatorStatus(watchdog: OperatorStatus["watchdog"] = { lastAttemptAt: null, lastSuccess: null, lastSuccessAt: null, error: null }): OperatorStatus {
    const states = this.#all("SELECT state, COUNT(*) AS count FROM ticket GROUP BY state");
    const counts = new Map(states.map((row) => [row["state"] as TicketState, row["count"] as number]));
    const runningWorkers = this.runningAssignments();
    const stuckTickets = this.#all(
      `SELECT ticket.id AS ticket_id, assignment.id AS assignment_id, stall.cause, stall.detected_at
       FROM stall JOIN assignment ON assignment.id = stall.assignment_id JOIN ticket ON ticket.id = assignment.ticket_id
       WHERE stall.cleared_at IS NULL ORDER BY stall.detected_at, stall.id`,
    ).map((row) => ({ ticketId: row["ticket_id"] as number, assignmentId: row["assignment_id"] as number,
      cause: row["cause"] as string | null, detectedAt: row["detected_at"] as string }));
    const today = this.#get(
      "SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens FROM assignment WHERE last_activity_at >= date('now')",
    )!["tokens"] as number;
    return { tickets: { open: counts.get("open") ?? 0, paused: counts.get("paused") ?? 0, ended: counts.get("ended") ?? 0 }, runningWorkers, stuckTickets, tokensToday: today, watchdog };
  }

  #operatorTicket(ticketId: number): OperatorTicket {
    const ticket = this.getTicket(ticketId);
    const context = this.ticketContext(ticketId);
    const assignment = this.latestAssignment(ticketId);
    const budget = this.ticketBudget(ticketId);
    const now = this.#now();
    const recentFailures = this.#all(
      `SELECT outcome, last_error, outcome_at, end_reason, ended_at FROM assignment
       WHERE ticket_id = ? AND ((outcome = 'failed' AND last_error IS NOT NULL) OR (started_at IS NULL AND end_reason IS NOT NULL))
       ORDER BY COALESCE(outcome_at, ended_at) DESC`, ticketId,
    ).map((row) => ({ kind: row["outcome"] === "failed" ? "assignment" as const : "dispatch" as const,
      summary: (row["last_error"] ?? row["end_reason"]) as string,
      at: (row["outcome_at"] ?? row["ended_at"]) as string }));
    const latestFailure = recentFailures[0];
    const merge = assignment === null ? null : this.mergeCandidateForAssignment(assignment.id);
    const prs = this.#all(
      `SELECT thread.url FROM subscription JOIN thread ON thread.id = subscription.thread_id
       WHERE subscription.ticket_id = ? AND thread.kind = 'pull_request' ORDER BY thread.number`, ticketId,
    ).map((row) => row["url"] as string);
    return {
      ...ticket, thread: context.thread, assignment, budget,
      budgetUsage: { time: budgetUsage(budget, "time", now), idle: budgetUsage(budget, "idle", now),
        turns: budgetUsage(budget, "turns", now), tokens: budgetUsage(budget, "tokens", now),
        escalations: budgetUsage(budget, "escalations", now) },
      budgetWarning: budgetWarning(budget, now), pullRequests: prs,
      mergeCandidate: merge === null ? null : { policy: merge.policy, blockingReason: merge.blockingReason, quietDeadline: merge.quietDeadline },
      latestFailure: latestFailure ?? null,
      recentFailures,
    };
  }

  /** The ticket with the thread, decision reason and trigger URLs that opened it. */
  ticketContext(ticketId: number): TicketContext {
    const ticket = this.getTicket(ticketId);
    const decision = this.#get("SELECT thread_id, reason FROM decision WHERE id = ?", ticket.decisionId)!;
    const thread = this.getThread(decision["thread_id"] as number);
    const source = toSource(this.#get("SELECT * FROM source WHERE id = ?", thread.sourceId)!);
    const triggerUrls = this.#all(
      `SELECT "trigger".url FROM decision_trigger JOIN "trigger" ON "trigger".id = decision_trigger.trigger_id
       WHERE decision_trigger.decision_id = ? ORDER BY "trigger".occurred_at, "trigger".id`,
      ticket.decisionId,
    ).map((row) => row["url"] as string);
    return { ticket, thread, source, reason: decision["reason"] as string, triggerUrls };
  }

  ticketPauseCount(ticketId: number): number {
    return this.#get("SELECT pause_count FROM ticket WHERE id = ?", ticketId)!["pause_count"] as number;
  }

  /** Pauses an open ticket; the cause is shown to the operator until the ticket resumes. */
  pauseTicket(ticketId: number, cause: string): void {
    const { changes } = this.#run(
      "UPDATE ticket SET state = 'paused', pause_cause = ?, pause_count = pause_count + 1 WHERE id = ? AND state = 'open'",
      cause, ticketId,
    );
    if (Number(changes) !== 1) {
      throw new IllegalTransition(`ticket ${ticketId}: ${this.getTicket(ticketId).state} → paused is not allowed`);
    }
  }

  resumeTicket(ticketId: number): void {
    const { changes } = this.#run(
      "UPDATE ticket SET state = 'open', pause_cause = NULL WHERE id = ? AND state = 'paused'",
      ticketId,
    );
    if (Number(changes) !== 1) {
      throw new IllegalTransition(`ticket ${ticketId}: ${this.getTicket(ticketId).state} → open is not allowed`);
    }
    this.clearTicketStalls(ticketId);
  }

  /** Operator resume and trusted GitHub replies acknowledge the same stall episodes. */
  clearTicketStalls(ticketId: number): boolean {
    let cleared = false;
    for (const row of this.#all("SELECT id FROM assignment WHERE ticket_id = ?", ticketId)) {
      if (this.clearStallForHumanReply(row["id"] as number) !== null) cleared = true;
    }
    return cleared;
  }

  /** Sets the durable interlock before a stop cancels a turn or queues its cleanup. */
  requestStop(ticketId: number): void {
    const { changes } = this.#run(
      "UPDATE ticket SET stop_requested_at = COALESCE(stop_requested_at, ?) WHERE id = ? AND state IN ('open', 'paused')",
      this.#stamp(), ticketId,
    );
    if (Number(changes) !== 1) throw new IllegalTransition(`ticket ${ticketId} cannot be stopped`);
  }

  /** Stores limits for a newly opened ticket, or changes limits before it starts. */
  setTicketBudget(ticketId: number, limits: { timeMinutes: number; idleMinutes: number; turns: number; tokens: number; escalations: number }): void {
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value < (name === "escalations" ? 0 : 1)) {
        throw new Error(`budget ${name} must be a valid whole number`);
      }
    }
    const { changes } = this.#run(
      `UPDATE ticket SET budget_time_minutes = ?, budget_idle_minutes = ?, budget_turns = ?, budget_tokens = ?, budget_escalations = ?
       WHERE id = ? AND state = 'open'`,
      limits.timeMinutes, limits.idleMinutes, limits.turns, limits.tokens, limits.escalations, ticketId,
    );
    if (Number(changes) !== 1) throw new IllegalTransition(`ticket ${ticketId} cannot have its budget set`);
  }

  /** Pauses an open ticket with a durable explanation shown to the operator and status card. */
  pauseTicketForBudget(ticketId: number, limit: string): void {
    const cause = `budget reached: ${limit}`;
    const { changes } = this.#run(
      "UPDATE ticket SET state = 'paused', pause_cause = ?, pause_count = pause_count + 1 WHERE id = ? AND state = 'open'",
      cause, ticketId,
    );
    if (Number(changes) !== 1) throw new IllegalTransition(`ticket ${ticketId}: ${this.getTicket(ticketId).state} → paused is not allowed`);
  }

  /** Raises one or more ticket limits. A paused budget ticket resumes on its existing session. */
  extendTicketBudget(ticketId: number, increases: { timeMinutes?: number; turns?: number; tokens?: number }): void {
    if (Object.keys(increases).length === 0) throw new Error("at least one budget extension is required");
    for (const [name, value] of Object.entries(increases)) {
      if (!Number.isSafeInteger(value) || value! <= 0) throw new Error(`budget ${name} extension must be a positive whole number`);
    }
    const ticket = this.getTicket(ticketId);
    if (ticket.state !== "open" && ticket.state !== "paused") {
      throw new IllegalTransition(`ticket ${ticketId} is ${ticket.state}; it cannot be extended`);
    }
    this.#transaction(() => {
      this.#run(
        `UPDATE ticket SET budget_time_minutes = budget_time_minutes + ?, budget_turns = budget_turns + ?,
         budget_tokens = budget_tokens + ? WHERE id = ?`,
        increases.timeMinutes ?? 0, increases.turns ?? 0, increases.tokens ?? 0, ticketId,
      );
      const raisedCause = ticket.pauseCause === "budget reached: time" && increases.timeMinutes !== undefined ||
        ticket.pauseCause === "budget reached: turns" && increases.turns !== undefined ||
        ticket.pauseCause === "budget reached: tokens" && increases.tokens !== undefined;
      if (ticket.state === "paused" && raisedCause && budgetReached(this.ticketBudget(ticketId), this.#now()) === null) {
        this.resumeTicket(ticketId);
      }
    });
  }

  /** Returns stored limits and usage accumulated from every assignment on this ticket. */
  ticketBudget(ticketId: number): TicketBudget {
    const row = this.#get(
      `SELECT ticket.id AS ticket_id, ticket.opened_at, ticket.budget_time_minutes, ticket.budget_idle_minutes,
              ticket.budget_turns, ticket.budget_tokens, ticket.budget_escalations, ticket.escalations,
              COALESCE(SUM(assignment.turns), 0) AS turns,
              COALESCE(SUM(assignment.input_tokens), 0) AS input_tokens,
              COALESCE(SUM(assignment.cached_input_tokens), 0) AS cached_input_tokens,
              COALESCE(SUM(assignment.output_tokens), 0) AS output_tokens,
              COALESCE((SELECT SUM(ROUND((julianday(ended_at) - julianday(started_at)) * 86400))
                        FROM turn WHERE turn.ticket_id = ticket.id AND ended_at IS NOT NULL), 0) AS completed_turn_seconds,
              MAX(CASE WHEN (SELECT status FROM turn WHERE turn.assignment_id = assignment.id
                ORDER BY id DESC LIMIT 1) = 'interrupted'
                THEN NULL ELSE assignment.turn_started_at END) AS turn_started_at
         FROM ticket LEFT JOIN assignment ON assignment.ticket_id = ticket.id WHERE ticket.id = ? GROUP BY ticket.id`,
      ticketId,
    );
    if (row === undefined) throw new Error(`no ticket ${ticketId}`);
    return {
      ticketId: row["ticket_id"] as number, openedAt: row["opened_at"] as string,
      timeMinutes: row["budget_time_minutes"] as number, idleMinutes: row["budget_idle_minutes"] as number,
      turnLimit: row["budget_turns"] as number, tokenLimit: row["budget_tokens"] as number,
      escalationLimit: row["budget_escalations"] as number, escalations: row["escalations"] as number,
      turns: row["turns"] as number, inputTokens: row["input_tokens"] as number,
      cachedInputTokens: row["cached_input_tokens"] as number, outputTokens: row["output_tokens"] as number,
      completedTurnSeconds: row["completed_turn_seconds"] as number,
      turnStartedAt: row["turn_started_at"] as string | null,
    };
  }

  endTicket(ticketId: number): void {
    this.#transaction(() => {
      const { changes } = this.#run(
        "UPDATE ticket SET state = 'ended', ended_at = ? WHERE id = ? AND state IN ('open', 'paused')",
        this.#stamp(), ticketId,
      );
      if (Number(changes) !== 1) {
        throw new IllegalTransition(`ticket ${ticketId}: ${this.getTicket(ticketId).state} → ended is not allowed`);
      }
      for (const row of this.#all("SELECT id FROM assignment WHERE ticket_id = ?", ticketId)) this.#finishAssignmentTurns(row["id"] as number);
    });
  }

  // --- assignments ---------------------------------------------------------------------------

  /** Binds an open ticket to a Worker that is about to be created. */
  createAssignment(ticketId: number): number {
    return this.#transaction(() => {
      const ticket = this.getTicket(ticketId);
      if (ticket.state !== "open") {
        throw new IllegalTransition(`ticket ${ticketId} is ${ticket.state}; it takes no assignment`);
      }
      return this.#get(
        "INSERT INTO assignment (ticket_id, state, created_at) VALUES (?, 'pending', ?) RETURNING id",
        ticketId,
        this.#stamp(),
      )!["id"] as number;
    });
  }

  getAssignment(assignmentId: number): Assignment {
    const row = this.#get("SELECT * FROM assignment WHERE id = ?", assignmentId);
    if (row === undefined) throw new Error(`no assignment ${assignmentId}`);
    return toAssignment(row);
  }

  configureNativeAssignment(assignmentId: number, options: { harness: "claude" | "codex"; model: string; worktree: string; branch: string; machine: string }): void {
    const { changes } = this.#run(
      `UPDATE assignment SET harness = ?, model = ?, worktree = ?, branch = ?, machine = ? WHERE id = ? AND state = 'pending'`,
      options.harness, options.model, options.worktree, options.branch, options.machine, assignmentId,
    );
    if (Number(changes) !== 1) this.#illegalAssignment(assignmentId, "pending");
  }

  startNativeAssignment(assignmentId: number, sessionId: string): void {
    if (!sessionId) throw new Error("sessionId must not be empty");
    const { changes } = this.#run(
      `UPDATE assignment SET state = 'running', session_id = ?, started_at = ? WHERE id = ? AND state = 'pending'`,
      sessionId, this.#stamp(), assignmentId,
    );
    if (Number(changes) !== 1) this.#illegalAssignment(assignmentId, "running");
  }

  /** `running → ended`, with the reason when the Worker was stopped rather than finished. */
  endAssignment(assignmentId: number, reason: string | null = null): void {
    this.#transaction(() => {
      const { changes } = this.#run(
        `UPDATE assignment SET state = 'ended', ended_at = ?, end_reason = ?, stall_recovery_attempts = 0
         WHERE id = ? AND state = 'running'`,
        this.#stamp(), reason, assignmentId,
      );
      if (Number(changes) !== 1) this.#illegalAssignment(assignmentId, "ended");
      this.#finishAssignmentTurns(assignmentId);
    });
  }

  /** `pending → ended`: the Worker never started, for the reason given. */
  abandonAssignment(assignmentId: number, reason: string): void {
    if (reason === "") throw new Error("reason must not be empty");
    this.#transaction(() => {
      const { changes } = this.#run(
        "UPDATE assignment SET state = 'ended', ended_at = ?, end_reason = ? WHERE id = ? AND state = 'pending'",
        this.#stamp(), reason, assignmentId,
      );
      if (Number(changes) !== 1) this.#illegalAssignment(assignmentId, "ended");
      this.#finishAssignmentTurns(assignmentId);
    });
  }

  /** Assignments that ended with a reason (never started, or stopped), on open tickets, oldest first. */
  abandonedAssignments(): Assignment[] {
    return this.#all(
      `SELECT assignment.* FROM assignment JOIN ticket ON ticket.id = assignment.ticket_id
       WHERE assignment.state = 'ended' AND assignment.end_reason IS NOT NULL AND ticket.state = 'open'
       ORDER BY assignment.id`,
    ).map(toAssignment);
  }

  /** Assignments created but not yet started, oldest first. */
  pendingAssignments(): Assignment[] {
    return this.#all("SELECT * FROM assignment WHERE state = 'pending' ORDER BY id").map(toAssignment);
  }

  activeWorkerRun(assignmentId: number): WorkerRun | null {
    const row = this.#get("SELECT * FROM active_worker_run WHERE assignment_id = ?", assignmentId);
    return row === undefined ? null : {
      assignmentId, attemptId: row["attempt_id"] as string, attemptN: row["attempt_n"] as number,
      runId: row["run_id"] as string, review: toWorkerReview(row),
    };
  }

  /** Invalidates callbacks from an invocation interrupted by recovery before another one starts. */
  invalidateWorkerRun(assignmentId: number): void {
    this.#run("UPDATE active_worker_run SET run_id = ? WHERE assignment_id = ?", randomUUID(), assignmentId);
  }

  /** Dispatch and recovery can establish a new pair. Follow-ups and early-stop continuations retain it. */
  claimWorkerRun(assignmentId: number, { review, continueRunId }: WorkerTurnContract = {},
    attempt?: "new" | WorkerAttemptPair): WorkerRun | null {
    return this.#transaction(() => {
      const assignment = this.getAssignment(assignmentId);
      if (assignment.state === "ended" || this.getTicket(assignment.ticketId).state === "ended") return null;
      const prior = this.#get("SELECT * FROM active_worker_run WHERE ticket_id = ?", assignment.ticketId);
      if (prior !== undefined && (prior["assignment_id"] as number) > assignmentId) return null;
      if (continueRunId !== undefined && (prior === undefined || prior["assignment_id"] !== assignmentId ||
          prior["run_id"] !== continueRunId || prior["continued"] !== 0)) return null;
      const continuing = continueRunId !== undefined;
      const target = continuing ? toWorkerReview(prior!) : review;
      if (continuing && review !== undefined && (target?.headSha !== review.headSha || target?.prNumber !== review.prNumber)) return null;
      const keepPair = prior !== undefined && prior["assignment_id"] === assignmentId && (continuing || attempt === undefined);
      const supplied = typeof attempt === "object" && !continuing ? attempt : undefined;
      const attemptId = supplied?.attemptId ?? (keepPair ? prior["attempt_id"] as string : randomUUID());
      const attemptN = supplied?.attemptN ?? (keepPair ? prior["attempt_n"] as number : Number(prior?.["attempt_n"] ?? 0) + 1);
      const run = {
        assignmentId, attemptId, attemptN, runId: randomUUID(), review: target,
      };
      const continuedPair = prior !== undefined && prior["attempt_id"] === attemptId &&
        prior["attempt_n"] === attemptN && prior["continued"] === 1;
      if (prior !== undefined) this.interruptRecoveredTurn(prior["assignment_id"] as number, "superseded Worker invocation");
      this.#run(`INSERT INTO active_worker_run (ticket_id, assignment_id, attempt_id, attempt_n, run_id, continued, review_head_sha, review_pr_number)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (ticket_id) DO UPDATE SET assignment_id = excluded.assignment_id,
        attempt_id = excluded.attempt_id, attempt_n = excluded.attempt_n, run_id = excluded.run_id, continued = excluded.continued,
        review_head_sha = excluded.review_head_sha, review_pr_number = excluded.review_pr_number`,
      assignment.ticketId, assignmentId, run.attemptId, run.attemptN, run.runId,
      continuing || continuedPair ? 1 : 0,
      target?.headSha ?? null, target?.prNumber ?? null);
      return run;
    });
  }

  /** The completion and its database effects share a writer transaction with the active-run check. */
  withCurrentWorkerRun<T>(run: WorkerRun, change: () => T): T | undefined {
    return this.#transaction(() => {
      const active = this.activeWorkerRun(run.assignmentId);
      if (active === null || active.attemptId !== run.attemptId || active.attemptN !== run.attemptN ||
          active.runId !== run.runId) return undefined;
      return change();
    });
  }

  /** Records a native invocation, including a first turn that fails before returning a session ID. */
  startWorkerTurn(assignmentId: number, kind: string, effort: string | null = null, reason: string | null = null): number {
    const assignment = this.getAssignment(assignmentId);
    if (assignment.harness === null || assignment.model === null) throw new Error("turn needs a configured native assignment");
    const result = this.#run(
      `INSERT INTO turn (assignment_id, ticket_id, started_at, harness, requested_model, requested_effort, kind, reason, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running')`,
      assignmentId, assignment.ticketId, this.#stamp(), assignment.harness, assignment.model, effort, kind, reason,
    );
    return Number(result.lastInsertRowid);
  }

  finishWorkerTurn(assignmentId: number, status: Exclude<WorkerTurn["status"], "running">,
    usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number } | null,
    observed: { model: string | null; effort: string | null } = { model: null, effort: null }, result: string | null = null,
    blockedReply?: NewReply, pushedHead: PushedHead | null = null): void {
    this.#transaction(() => {
      const { changes } = this.#run(
        `UPDATE turn SET ended_at = ?, status = ?, observed_model = ?, observed_effort = ?,
         input_tokens = ?, cached_input_tokens = ?, output_tokens = ?, result = ?, pushed_head_sha = ?, pushed_pr_number = ?
         WHERE assignment_id = ? AND status = 'running'`,
        this.#stamp(), status, observed.model, observed.effort, usage?.inputTokens ?? 0, usage?.cachedInputTokens ?? 0,
        usage?.outputTokens ?? 0, result, pushedHead?.sha ?? null, pushedHead?.prNumber ?? null, assignmentId,
      );
      if (blockedReply !== undefined && Number(changes) === 1) {
        this.recordOutcome(assignmentId, "waiting");
        this.#insertReply(blockedReply);
      }
    });
  }

  /** Charges a late result to its original invocation while preserving the current turn marker and outcome. */
  recordSupersededWorkerUsage(assignmentId: number, turnId: number, usage: WorkerUsage | null): void {
    this.#transaction(() => {
      const row = this.#get(`SELECT input_tokens, cached_input_tokens, output_tokens FROM turn
        WHERE id = ? AND assignment_id = ? AND status IN ('running', 'interrupted')`, turnId, assignmentId);
      if (row === undefined) return;
      const previousInput = row["input_tokens"] as number;
      const previousCached = row["cached_input_tokens"] as number;
      const previousOutput = row["output_tokens"] as number;
      const input = usage?.inputTokens ?? previousInput;
      const cached = usage?.cachedInputTokens ?? previousCached;
      const output = usage?.outputTokens ?? previousOutput;
      this.#run(`UPDATE turn SET status = 'interrupted', ended_at = COALESCE(ended_at, ?),
        result = COALESCE(result, 'superseded Worker invocation'),
        input_tokens = ?, cached_input_tokens = ?, output_tokens = ? WHERE id = ?`,
      this.#stamp(), input, cached, output, turnId);
      this.#run(`UPDATE assignment SET input_tokens = input_tokens + ?, cached_input_tokens = cached_input_tokens + ?,
        output_tokens = output_tokens + ? WHERE id = ?`,
      input - previousInput, cached - previousCached, output - previousOutput, assignmentId);
    });
  }

  workerTurnPushedHead(assignmentId: number, prNumber: number, sha: string): boolean {
    return this.#get(`SELECT 1 FROM turn WHERE assignment_id = ? AND status = 'completed'
      AND pushed_pr_number = ? AND pushed_head_sha = ? LIMIT 1`, assignmentId, prNumber, sha) !== undefined;
  }

  /** Session events are activity evidence; recovery must never charge daemon downtime. */
  recordWorkerActivity(assignmentId: number): void {
    this.#run("UPDATE assignment SET last_activity_at = ? WHERE id = ?", this.#stamp(), assignmentId);
  }

  interruptRecoveredTurn(assignmentId: number, reason: string): void {
    this.#run(
      `UPDATE turn SET ended_at = MAX(started_at, COALESCE(
         (SELECT last_activity_at FROM assignment WHERE id = ?), started_at)),
       status = 'interrupted', result = ? WHERE assignment_id = ? AND status = 'running'`,
      assignmentId, reason, assignmentId,
    );
  }

  modelOutcomes(repository?: string): ModelOutcome[] {
    return modelOutcomes(this.#db, repository);
  }

  ticketTurns(ticketId: number): WorkerTurn[] {
    return this.#all("SELECT * FROM turn WHERE ticket_id = ? ORDER BY id", ticketId).map((row) => ({
      id: row["id"] as number, assignmentId: row["assignment_id"] as number, ticketId: row["ticket_id"] as number,
      startedAt: row["started_at"] as string, endedAt: row["ended_at"] as string | null,
      harness: row["harness"] as WorkerTurn["harness"], requestedModel: row["requested_model"] as string,
      requestedEffort: row["requested_effort"] as string | null, reason: row["reason"] as string | null, observedModel: row["observed_model"] as string | null,
      observedEffort: row["observed_effort"] as string | null, kind: row["kind"] as string,
      inputTokens: row["input_tokens"] as number, cachedInputTokens: row["cached_input_tokens"] as number,
      outputTokens: row["output_tokens"] as number, status: row["status"] as WorkerTurn["status"], result: row["result"] as string | null,
    }));
  }

  /** Marks a native turn as running and returns the assignment's turn number. */
  beginTurn(assignmentId: number): number {
    const row = this.#get(
      `UPDATE assignment SET turns = turns + 1, turn_started_at = ?,
       outcome = CASE WHEN outcome = 'waiting' THEN NULL ELSE outcome END,
       outcome_at = CASE WHEN outcome = 'waiting' THEN NULL ELSE outcome_at END
       WHERE id = ? AND state = 'running' RETURNING turns`,
      this.#stamp(),
      assignmentId,
    );
    if (row === undefined) this.#illegalAssignment(assignmentId, "running");
    return row!["turns"] as number;
  }

  /** Clears the running turn and adds its usage, when it reported any. */
  endTurn(assignmentId: number, usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number } | null): void {
    this.#run(
      `UPDATE assignment SET turn_started_at = NULL, last_activity_at = ?, input_tokens = input_tokens + ?,
         cached_input_tokens = cached_input_tokens + ?, output_tokens = output_tokens + ? WHERE id = ?`,
      this.#stamp(),
      usage?.inputTokens ?? 0,
      usage?.cachedInputTokens ?? 0,
      usage?.outputTokens ?? 0,
      assignmentId,
    );
  }

  /** Records whether this failure repeats the immediately preceding failure. */
  recordTurnError(assignmentId: number, error: string): void {
    this.#run(
      `UPDATE assignment SET consecutive_errors = CASE WHEN last_error = ? THEN consecutive_errors + 1 ELSE 1 END,
       last_error = ? WHERE id = ?`,
      error, error, assignmentId,
    );
  }

  /** Clears the repeated-error detector after success, preserving terminal failure evidence. */
  clearTurnError(assignmentId: number): void {
    this.#run("UPDATE assignment SET last_error = NULL, consecutive_errors = 0 WHERE id = ? AND state = 'running' AND outcome IS NOT 'failed'", assignmentId);
  }

  /** Counts a turn that a restart found unfinished. */
  recordInterruption(assignmentId: number): void {
    this.#run("UPDATE assignment SET interruptions = interruptions + 1 WHERE id = ?", assignmentId);
  }

  /** Every running assignment, oldest first. */
  runningAssignments(): Assignment[] {
    return this.#all("SELECT * FROM assignment WHERE state = 'running' ORDER BY id").map(toAssignment);
  }

  /** The newest running or ended assignment for a ticket, if it has one. */
  latestAssignment(ticketId: number): Assignment | null {
    const row = this.#get("SELECT * FROM assignment WHERE ticket_id = ? ORDER BY id DESC LIMIT 1", ticketId);
    return row === undefined ? null : toAssignment(row);
  }

  /**
   * Records what the latest look at a running Worker's thread found, or null for nothing to
   * flag. The timestamp moves only when the outcome changes, so it says since when it holds.
   */
  recordOutcome(assignmentId: number, outcome: AssignmentOutcome | null): void {
    const { changes } = this.#run(
      `UPDATE assignment
       SET outcome_at = CASE WHEN outcome IS ? THEN outcome_at WHEN ? IS NULL THEN NULL ELSE ? END,
           outcome = ?
       WHERE id = ? AND state = 'running'`,
      outcome,
      outcome,
      this.#stamp(),
      outcome,
      assignmentId,
    );
    if (Number(changes) !== 1) {
      throw new IllegalTransition(
        `assignment ${assignmentId} is ${this.getAssignment(assignmentId).state}; only a running one has an outcome`,
      );
    }
  }

  #illegalAssignment(assignmentId: number, to: AssignmentState): never {
    const from = this.getAssignment(assignmentId).state;
    throw new IllegalTransition(`assignment ${assignmentId}: ${from} → ${to} is not allowed`);
  }

  // --- subscriptions -------------------------------------------------------------------------

  /** Subscribes a ticket to a thread. Subscribing twice is a no-op marked duplicate. */
  subscribe(ticketId: number, threadId: number): { duplicate: boolean } {
    const { changes } = this.#run(
      "INSERT INTO subscription (ticket_id, thread_id, subscribed_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      ticketId,
      threadId,
      this.#stamp(),
    );
    return { duplicate: Number(changes) === 0 };
  }

  /** The newest pull request subscribed to the ticket, for the status card's PR link. */
  ticketPullRequest(ticketId: number): Thread | null {
    const row = this.#get(
      `SELECT thread.id FROM subscription JOIN thread ON thread.id = subscription.thread_id
       WHERE subscription.ticket_id = ? AND thread.kind = 'pull_request' ORDER BY thread.number DESC LIMIT 1`,
      ticketId,
    );
    return row === undefined ? null : this.getThread(row["id"] as number);
  }

  /** Removes subscriptions after a PR attempt closes, so later issue discussion asks the Router again. */
  unsubscribeTicket(ticketId: number): void {
    this.#run("DELETE FROM subscription WHERE ticket_id = ?", ticketId);
  }

  /** Every ticket subscribed to the thread, open or ended, oldest first. */
  ticketsForThread(threadId: number): Ticket[] {
    return this.#all(
      `SELECT ticket.* FROM subscription JOIN ticket ON ticket.id = subscription.ticket_id
       WHERE subscription.thread_id = ? ORDER BY ticket.id`,
      threadId,
    ).map(toTicket);
  }

  // --- deliveries ----------------------------------------------------------------------------

  /** Commands and redirects on open or paused tickets that no earlier pass consumed. */
  pendingCommands(): PendingCommand[] {
    return this.#all(
      `SELECT t.*, ticket.id AS p_ticket_id
       FROM "trigger" AS t
       JOIN subscription ON subscription.thread_id = t.thread_id
       JOIN ticket ON ticket.id = subscription.ticket_id AND ticket.state IN ('open', 'paused')
       WHERE t.kind IN ('issue_comment', 'issue_state')
         AND (ticket.state = 'open' OR t.kind = 'issue_state' OR lower(ltrim(COALESCE(t.body, ''))) GLOB '@ostrom *')
         AND NOT EXISTS (
           SELECT 1 FROM decision_trigger AS start_decision
           JOIN "trigger" AS start_trigger ON start_trigger.id = start_decision.trigger_id
           WHERE start_decision.decision_id = ticket.decision_id
             AND (t.occurred_at, t.id) < (start_trigger.occurred_at, start_trigger.id)
             AND NOT EXISTS (
               SELECT 1 FROM decision_trigger AS earlier_decision
               JOIN "trigger" AS earlier_trigger ON earlier_trigger.id = earlier_decision.trigger_id
               WHERE earlier_decision.decision_id = ticket.decision_id
                 AND (earlier_trigger.occurred_at, earlier_trigger.id) < (start_trigger.occurred_at, start_trigger.id)))
         AND NOT EXISTS (SELECT 1 FROM decision_trigger WHERE trigger_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM delivery WHERE delivery.trigger_id = t.id)
         AND NOT EXISTS (
           SELECT 1 FROM command_receipt
           WHERE command_receipt.trigger_id = t.id AND command_receipt.ticket_id = ticket.id)
       ORDER BY occurred_at, id, p_ticket_id`,
    ).map((row) => ({ trigger: toTrigger(row), ticketId: row["p_ticket_id"] as number }));
  }

  /** Records a consumed command or redirect once. */
  recordCommandReceipt(
    triggerId: number,
    ticketId: number,
    command: CommandReceiptName,
    instruction: boolean,
  ): { duplicate: boolean } {
    const { changes } = this.#run(
      `INSERT INTO command_receipt (trigger_id, ticket_id, command, instruction, handled_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      triggerId, ticketId, command, Number(instruction), this.#stamp(),
    );
    return { duplicate: Number(changes) === 0 };
  }

  /** Open-ticket follow-ups, plus replies that can acknowledge a public stall in any ticket state. */
  pendingDeliveries(): PendingDelivery[] {
    return this.#all(
      `SELECT t.*, ticket.id AS p_ticket_id, worker.id AS p_assignment_id
       FROM "trigger" AS t
       JOIN subscription ON subscription.thread_id = t.thread_id
       JOIN ticket ON ticket.id = subscription.ticket_id AND (
         ticket.state = 'open' OR EXISTS (
           SELECT 1 FROM stall JOIN assignment AS stalled ON stalled.id = stall.assignment_id
           WHERE stalled.ticket_id = ticket.id AND stall.public_at IS NOT NULL AND stall.cleared_at IS NULL))
       LEFT JOIN assignment AS worker ON worker.id = (
         SELECT id FROM assignment WHERE ticket_id = ticket.id AND state = 'running' ORDER BY id DESC LIMIT 1)
       WHERE NOT EXISTS (
           SELECT 1 FROM decision_trigger AS start_decision
           JOIN "trigger" AS start_trigger ON start_trigger.id = start_decision.trigger_id
           WHERE start_decision.decision_id = ticket.decision_id
             AND (t.occurred_at, t.id) < (start_trigger.occurred_at, start_trigger.id)
             AND NOT EXISTS (
               SELECT 1 FROM decision_trigger AS earlier_decision
               JOIN "trigger" AS earlier_trigger ON earlier_trigger.id = earlier_decision.trigger_id
               WHERE earlier_decision.decision_id = ticket.decision_id
                 AND (earlier_trigger.occurred_at, earlier_trigger.id) < (start_trigger.occurred_at, start_trigger.id)))
         AND NOT EXISTS (SELECT 1 FROM decision_trigger WHERE trigger_id = t.id)
         AND NOT EXISTS (
           SELECT 1 FROM command_receipt
           WHERE command_receipt.trigger_id = t.id AND command_receipt.ticket_id = ticket.id)
         AND NOT EXISTS (
           SELECT 1 FROM delivery JOIN assignment ON assignment.id = delivery.assignment_id
           WHERE delivery.trigger_id = t.id AND assignment.ticket_id = ticket.id)
       ORDER BY t.occurred_at, t.id, ticket.id`,
    ).map((row) => ({
      trigger: toTrigger(row),
      ticketId: row["p_ticket_id"] as number,
      assignmentId: row["p_assignment_id"] as number | null,
    }));
  }

  // --- durable Worker turns -------------------------------------------------------------------

  /** Records a queued prompt before the Worker scheduler may observe it. */
  enqueueTurn(turn: { assignmentId: number; deliveryKey: string; kind: QueuedTurnKind; sourcePointer?: string; prompt: string;
    contract?: WorkerTurnContract }): { duplicate: boolean } {
    if (turn.deliveryKey === "" || turn.prompt === "") throw new Error("queued turn needs a key and prompt");
    const review = turn.contract?.review;
    if (review !== undefined && (!/^[0-9a-f]{40}$/.test(review.headSha) ||
        review.prNumber !== undefined && (!Number.isSafeInteger(review.prNumber) || review.prNumber < 1))) {
      throw new Error("review needs a full lowercase commit SHA and a valid PR number when supplied");
    }
    const { changes } = this.#run(
      `INSERT INTO queued_turn (assignment_id, delivery_key, kind, source_pointer, prompt, state, created_at,
        review_head_sha, review_pr_number, continue_run_id)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      turn.assignmentId, turn.deliveryKey, turn.kind, turn.sourcePointer ?? null, turn.prompt, this.#stamp(),
      review?.headSha ?? null, review?.prNumber ?? null, turn.contract?.continueRunId ?? null,
    );
    return { duplicate: Number(changes) === 0 };
  }

  /** Unfinished prompts in per-assignment order, including a cut-off running turn. */
  unfinishedTurns(assignmentId: number): QueuedTurn[] {
    return this.#all(
      "SELECT * FROM queued_turn WHERE assignment_id = ? AND state IN ('queued', 'running') ORDER BY created_at, delivery_key",
      assignmentId,
    ).map(toQueuedTurn);
  }

  queuedTurn(assignmentId: number, deliveryKey: string): QueuedTurn | null {
    const row = this.#get("SELECT * FROM queued_turn WHERE assignment_id = ? AND delivery_key = ?", assignmentId, deliveryKey);
    return row === undefined ? null : toQueuedTurn(row);
  }

  /** Atomically claims a queued prompt once a runner is about to begin it. A reservation wins. */
  beginQueuedTurn(assignmentId: number, deliveryKey: string, turnId: string): QueuedTurn | null {
    return this.#transaction(() => {
      if (this.#get("SELECT 1 FROM assignment_reservation WHERE assignment_id = ?", assignmentId) !== undefined ||
          this.#get("SELECT 1 FROM merge_attempt JOIN merge_candidate ON merge_candidate.id = merge_attempt.candidate_id WHERE merge_candidate.assignment_id = ? AND merge_attempt.state IN ('pending', 'unknown')", assignmentId) !== undefined) return null;
      const row = this.#get(
        `UPDATE queued_turn SET state = 'running', turn_id = ?, started_at = ?
         WHERE assignment_id = ? AND delivery_key = ? AND state = 'queued' RETURNING *`,
        turnId, this.#stamp(), assignmentId, deliveryKey,
      );
      return row === undefined ? null : toQueuedTurn(row);
    });
  }

  /** A completed or intentionally cancelled queued prompt is never started again. */
  finishQueuedTurn(assignmentId: number, deliveryKey: string): void {
    this.#run(
      `UPDATE queued_turn SET state = CASE WHEN state = 'queued' THEN 'cancelled' ELSE 'finished' END, finished_at = ?
       WHERE assignment_id = ? AND delivery_key = ? AND state IN ('queued', 'running')`,
      this.#stamp(), assignmentId, deliveryKey,
    );
  }

  /** Terminal work cancels never-started prompts and finishes only turns that actually began. */
  #finishAssignmentTurns(assignmentId: number): void {
    this.#run(
      `UPDATE queued_turn SET state = CASE WHEN state = 'queued' THEN 'cancelled' ELSE 'finished' END, finished_at = ?
       WHERE assignment_id = ? AND state IN ('queued', 'running')`,
      this.#stamp(), assignmentId,
    );
    this.releaseAssignmentReservation(assignmentId);
  }

  /** An interrupted native turn is replaced by its recovery prompt; queued followers remain. */
  finishRunningTurns(assignmentId: number): void {
    this.#run(
      `UPDATE queued_turn SET state = 'finished', finished_at = ?
       WHERE assignment_id = ? AND state = 'running'`,
      this.#stamp(), assignmentId,
    );
  }

  /** True only when no durable/in-flight local work or undispatched receipts remain. */
  assignmentWorkIdle(assignmentId: number, options: { ignoreReservation?: boolean; ignoreQueuedDispatchedRuns?: boolean } = {}): boolean {
    const row = this.#get(
      `SELECT (SELECT turn_started_at FROM assignment WHERE id = ?) IS NULL
          AND NOT EXISTS (SELECT 1 FROM queued_turn WHERE assignment_id = ? AND state IN ('queued', 'running')
            AND NOT (? AND kind = 'dispatched_run' AND state = 'queued'))
          AND (? OR NOT EXISTS (SELECT 1 FROM assignment_reservation WHERE assignment_id = ?))
          AND NOT EXISTS (SELECT 1 FROM merge_attempt WHERE candidate_id IN (SELECT id FROM merge_candidate WHERE assignment_id = ?) AND state IN ('pending', 'unknown'))
          AND NOT EXISTS (
            SELECT 1 FROM "trigger" AS t JOIN subscription ON subscription.thread_id = t.thread_id
            JOIN ticket ON ticket.id = subscription.ticket_id
            WHERE ticket.id = (SELECT ticket_id FROM assignment WHERE id = ?)
              AND ticket.state IN ('open', 'paused')
              AND NOT EXISTS (
                SELECT 1 FROM decision_trigger AS start_decision
                JOIN "trigger" AS start_trigger ON start_trigger.id = start_decision.trigger_id
                WHERE start_decision.decision_id = ticket.decision_id
                  AND (t.occurred_at, t.id) < (start_trigger.occurred_at, start_trigger.id)
                  AND NOT EXISTS (
                    SELECT 1 FROM decision_trigger AS earlier_decision
                    JOIN "trigger" AS earlier_trigger ON earlier_trigger.id = earlier_decision.trigger_id
                    WHERE earlier_decision.decision_id = ticket.decision_id
                      AND (earlier_trigger.occurred_at, earlier_trigger.id) < (start_trigger.occurred_at, start_trigger.id)))
              AND NOT EXISTS (SELECT 1 FROM decision_trigger WHERE trigger_id = t.id)
              AND NOT EXISTS (SELECT 1 FROM delivery WHERE delivery.trigger_id = t.id)
              AND NOT EXISTS (SELECT 1 FROM command_receipt WHERE command_receipt.trigger_id = t.id AND command_receipt.ticket_id = ticket.id)
          ) AS idle`,
      assignmentId, assignmentId, options.ignoreQueuedDispatchedRuns ? 1 : 0, options.ignoreReservation ? 1 : 0,
      assignmentId, assignmentId, assignmentId,
    );
    if (row === undefined) throw new Error(`no assignment ${assignmentId}`);
    return row["idle"] === 1;
  }

  /** Holds an idle assignment so a merge pass can exclude a concurrent local turn start. */
  reserveAssignment(assignmentId: number): boolean {
    return this.#transaction(() => {
      const assignment = this.getAssignment(assignmentId);
      const ticket = this.getTicket(assignment.ticketId);
      if (assignment.state !== "running" || ticket.state !== "open" || ticket.stopRequestedAt !== null || !this.assignmentWorkIdle(assignmentId)) return false;
      const { changes } = this.#run(
        "INSERT INTO assignment_reservation (assignment_id, held_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
        assignmentId, this.#stamp(),
      );
      return Number(changes) === 1;
    });
  }

  reservationHeld(assignmentId: number): boolean {
    return this.#get("SELECT 1 FROM assignment_reservation WHERE assignment_id = ?", assignmentId) !== undefined;
  }

  releaseAssignmentReservation(assignmentId: number): void {
    this.#run("DELETE FROM assignment_reservation WHERE assignment_id = ?", assignmentId);
  }

  /** Completed stop turns that lost their in-memory cleanup callback in a daemon restart. */
  completedStopCleanups(): { assignmentId: number; ticketId: number; threadId: number; issueClosed: boolean }[] {
    return this.#all(
      `SELECT assignment.id AS assignment_id, ticket.id AS ticket_id, decision.thread_id,
              MAX(queued_turn.delivery_key LIKE 'close-issue-%') AS issue_closed
       FROM queued_turn JOIN assignment ON assignment.id = queued_turn.assignment_id
       JOIN ticket ON ticket.id = assignment.ticket_id JOIN decision ON decision.id = ticket.decision_id
       WHERE queued_turn.kind = 'control' AND queued_turn.state = 'finished'
         AND ticket.stop_requested_at IS NOT NULL AND assignment.state = 'running'
         AND (queued_turn.delivery_key LIKE 'operator-stop-%' OR queued_turn.delivery_key LIKE 'stop-%' OR queued_turn.delivery_key LIKE 'close-issue-%')
       GROUP BY assignment.id, ticket.id, decision.thread_id`,
    ).map((row) => ({ assignmentId: row["assignment_id"] as number, ticketId: row["ticket_id"] as number,
      threadId: row["thread_id"] as number, issueClosed: row["issue_closed"] === 1 }));
  }

  /** Associates the stable pr-opened reply with its assignment. Sending fills the timestamp. */
  trackReadyReply(assignmentId: number, replyId: string, replaceUnsent = false): void {
    this.#run(
      `INSERT INTO ready_reply (assignment_id, reply_id) VALUES (?, ?)
       ON CONFLICT (assignment_id) DO UPDATE SET reply_id = excluded.reply_id WHERE ? AND ready_reply.sent_at IS NULL`,
      assignmentId, replyId, replaceUnsent ? 1 : 0,
    );
  }

  replySentAt(replyId: string): string | null {
    const row = this.#get("SELECT sent_at FROM outbox WHERE id = ?", replyId);
    return row === undefined ? null : row["sent_at"] as string | null;
  }

  readyReplyId(assignmentId: number): string | null {
    const row = this.#get("SELECT reply_id FROM ready_reply WHERE assignment_id = ?", assignmentId);
    return row === undefined ? null : row["reply_id"] as string;
  }

  readyReplySentAt(assignmentId: number): string | null {
    const row = this.#get("SELECT sent_at FROM ready_reply WHERE assignment_id = ?", assignmentId);
    return row === undefined ? null : row["sent_at"] as string | null;
  }

  /** Records confirmed outbox delivery; calling this for another reply has no effect. */
  markReadyReplySent(replyId: string): void {
    this.#run("UPDATE ready_reply SET sent_at = ? WHERE reply_id = ? AND sent_at IS NULL", this.#stamp(), replyId);
  }

  // --- merge reconciliation ------------------------------------------------------------------

  recordReviewRequest(repository: string, prNumber: number, headSha: string, reviewer: string): boolean {
    const result = this.#run(
      `INSERT OR IGNORE INTO review_request (repository, pr_number, head_sha, reviewer, requested_at)
       VALUES (?, ?, ?, ?, ?)`, repository, prNumber, headSha, reviewer, this.#stamp(),
    );
    return result.changes === 1;
  }

  mergeCandidate(assignmentId: number, repository: string, prNumber: number): MergeCandidate | null {
    const row = this.#get(
      "SELECT * FROM merge_candidate WHERE assignment_id = ? AND repository = ? AND pr_number = ?",
      assignmentId, repository, prNumber,
    );
    return row === undefined ? null : toMergeCandidate(row);
  }

  mergeCandidateForAssignment(assignmentId: number): MergeCandidate | null {
    const row = this.#get("SELECT * FROM merge_candidate WHERE assignment_id = ? ORDER BY id DESC LIMIT 1", assignmentId);
    return row === undefined ? null : toMergeCandidate(row);
  }

  mergeCandidateById(candidateId: number): MergeCandidate {
    const row = this.#get("SELECT * FROM merge_candidate WHERE id = ?", candidateId);
    if (row === undefined) throw new Error(`no merge candidate ${candidateId}`);
    return toMergeCandidate(row);
  }

  upsertMergeCandidate(input: {
    assignmentId: number; repository: string; prNumber: number; headSha: string; baseSha: string; policy: string;
    activityFingerprint: string | null; activityAt: Date | null; readyReplyId: string | null; readySentAt: Date | null;
    quietDeadline: Date | null; blockingReason: string | null;
  }): MergeCandidate {
    const existing = this.mergeCandidate(input.assignmentId, input.repository, input.prNumber);
    if (existing === null) {
      this.#run(
        `INSERT INTO merge_candidate (assignment_id, repository, pr_number, head_sha, base_sha, policy, activity_fingerprint,
          activity_at, ready_reply_id, ready_sent_at, quiet_deadline, blocking_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.assignmentId, input.repository, input.prNumber, input.headSha, input.baseSha, input.policy,
        input.activityFingerprint, input.activityAt?.toISOString() ?? null, input.readyReplyId,
        input.readySentAt?.toISOString() ?? null, input.quietDeadline?.toISOString() ?? null, input.blockingReason,
      );
    } else {
      this.#run(
        `UPDATE merge_candidate SET head_sha = ?, base_sha = ?, policy = ?, activity_fingerprint = ?, activity_at = ?,
          ready_reply_id = ?, ready_sent_at = ?, quiet_deadline = ?, blocking_reason = ? WHERE id = ?`,
        input.headSha, input.baseSha, input.policy, input.activityFingerprint, input.activityAt?.toISOString() ?? null,
        input.readyReplyId, input.readySentAt?.toISOString() ?? null, input.quietDeadline?.toISOString() ?? null,
        input.blockingReason, existing.id,
      );
    }
    return this.mergeCandidate(input.assignmentId, input.repository, input.prNumber)!;
  }

  unresolvedMergeAttempts(repository: string): MergeAttempt[] {
    return this.#all(
      "SELECT * FROM merge_attempt WHERE repository = ? AND state IN ('pending', 'unknown') ORDER BY id",
      repository,
    ).map(toMergeAttempt);
  }

  mergeAttempts(repository: string, prNumber: number): MergeAttempt[] {
    return this.#all("SELECT * FROM merge_attempt WHERE repository = ? AND pr_number = ? ORDER BY id", repository, prNumber).map(toMergeAttempt);
  }

  createMergeAttempt(candidate: MergeCandidate, actorId: number): MergeAttempt {
    return this.#transaction(() => {
      const number = this.#get(
        "SELECT COALESCE(MAX(attempt_number), 0) + 1 AS number FROM merge_attempt WHERE repository = ? AND pr_number = ?",
        candidate.repository, candidate.prNumber,
      )!["number"] as number;
      const row = this.#get(
        `INSERT INTO merge_attempt (candidate_id, repository, pr_number, head_sha, attempt_number, method, requested_at, actor_id, state)
         VALUES (?, ?, ?, ?, ?, 'squash', ?, ?, 'pending') RETURNING *`,
        candidate.id, candidate.repository, candidate.prNumber, candidate.headSha, number, this.#stamp(), actorId,
      )!;
      return toMergeAttempt(row);
    });
  }

  finishMergeAttempt(id: number, state: Exclude<MergeAttemptState, "pending">, result: { sha?: string; error?: string; nextRetryAt?: Date } = {}): void {
    const { changes } = this.#run(
      `UPDATE merge_attempt SET state = ?, response_sha = ?, error = ?, next_retry_at = ? WHERE id = ? AND state IN ('pending', 'unknown')`,
      state, result.sha ?? null, result.error ?? null, result.nextRetryAt?.toISOString() ?? null, id,
    );
    if (Number(changes) !== 1) throw new IllegalTransition(`merge attempt ${id} is no longer unresolved`);
  }

  mergeRetryAt(repository: string, prNumber: number): string | null {
    const row = this.#get(
      "SELECT MAX(next_retry_at) AS next_retry_at FROM merge_attempt WHERE repository = ? AND pr_number = ? AND state = 'failed'",
      repository, prNumber,
    );
    return row?.["next_retry_at"] as string | null;
  }

  prMerge(repository: string, prNumber: number): { origin: "ostrom" | "external" | "unknown"; mergedByLogin: string | null; mergedById: number | null; mergeSha: string; mergedAt: string } | null {
    const row = this.#get("SELECT * FROM pr_merge WHERE repository = ? AND pr_number = ?", repository, prNumber);
    return row === undefined ? null : {
      origin: row["origin"] as "ostrom" | "external" | "unknown", mergedByLogin: row["merged_by_login"] as string | null,
      mergedById: row["merged_by_id"] as number | null, mergeSha: row["merge_sha"] as string, mergedAt: row["merged_at"] as string,
    };
  }

  ticketActivityAt(ticketId: number): string | null {
    const row = this.#get(
      `SELECT MAX(at) AS at FROM (
        SELECT occurred_at AS at FROM "trigger" JOIN subscription ON subscription.thread_id = "trigger".thread_id
          WHERE subscription.ticket_id = ? AND COALESCE(body, '') NOT LIKE '%<!-- ostrom:%'
        UNION ALL SELECT last_activity_at AS at FROM assignment WHERE ticket_id = ?
      )`, ticketId, ticketId,
    );
    return row?.["at"] as string | null;
  }

  recordMergeAndOutcome(input: {
    repository: string; prNumber: number; headSha: string; mergeSha: string | null; mergedAt: Date;
    mergedByLogin: string | null; mergedById: number | null; origin: "ostrom" | "external" | "unknown"; attemptId?: number;
    assignmentId: number; threadId: number; body: string; evidence: string;
  }): { duplicate: boolean; ticketEnded: boolean } {
    return this.#transaction(() => {
      this.#run(
        `INSERT INTO pr_merge (repository, pr_number, head_sha, merge_sha, merged_at, merged_by_login, merged_by_id, origin, attempt_id, evidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repository, pr_number) DO NOTHING`,
        input.repository, input.prNumber, input.headSha, input.mergeSha, input.mergedAt.toISOString(), input.mergedByLogin,
        input.mergedById, input.origin, input.attemptId ?? null, input.evidence,
      );
      if (input.attemptId !== undefined) this.finishMergeAttempt(input.attemptId, "confirmed", input.mergeSha === null ? {} : { sha: input.mergeSha });
      this.#finishAssignmentTurns(input.assignmentId);
      const { duplicate } = this.#insertReply({
        id: `outcome-a${input.assignmentId}-pr${input.prNumber}-merged`, threadId: input.threadId, body: input.body,
      });
      return { duplicate, ticketEnded: this.#endWork(this.getAssignment(input.assignmentId)) };
    });
  }

  /** Records the native turn that received the trigger. Duplicate delivery is a no-op. */
  recordDelivery(triggerId: number, assignmentId: number, turnId: string): { duplicate: boolean } {
    const { changes } = this.#run(
      `INSERT INTO delivery (trigger_id, assignment_id, turn_id, delivered_at) VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      triggerId,
      assignmentId,
      turnId,
      this.#stamp(),
    );
    return { duplicate: Number(changes) === 0 };
  }

  /** Records a grouped review delivery atomically, so a replay never splits it into more turns. */
  recordReviewDelivery(triggerIds: readonly number[], assignmentId: number, turnId: string): void {
    this.#transaction(() => {
      for (const triggerId of triggerIds) this.recordDelivery(triggerId, assignmentId, turnId);
    });
  }

  /** Recovery takes responsibility for replies if it is itself interrupted again. */
  recoverDeliveries(assignmentId: number, interruptedTurnId: string, recoveryTurnId: string): void {
    this.#run(
      "UPDATE delivery SET turn_id = ? WHERE assignment_id = ? AND turn_id = ?",
      recoveryTurnId, assignmentId, interruptedTurnId,
    );
  }

  /** Submitted reviews delivered to one native turn. Recovery re-attaches their summary reply. */
  reviewDeliveries(assignmentId: number, turnId: string): ReviewDelivery[] {
    return this.#all(
      `SELECT "trigger".thread_id, "trigger".review_id FROM delivery
       JOIN "trigger" ON "trigger".id = delivery.trigger_id
       WHERE delivery.assignment_id = ? AND delivery.turn_id = ? AND "trigger".review_id IS NOT NULL
       GROUP BY "trigger".thread_id, "trigger".review_id`,
      assignmentId,
      turnId,
    ).map((row) => ({ threadId: row["thread_id"] as number, reviewId: row["review_id"] as string }));
  }

  // --- stalls -------------------------------------------------------------------------------

  /**
   * Opens a stall episode for the assignment, unless one is open already: an ongoing stall is
   * recorded once, however many passes see it. Returns the open episode's id.
   */
  recordStall(stall: NewStall): Inserted {
    return this.#transaction(() => {
      const assignment = this.getAssignment(stall.assignmentId);
      if (assignment.state !== "running") {
        throw new IllegalTransition(`assignment ${stall.assignmentId} is ${assignment.state}; only a running one stalls`);
      }
      const open = this.#get("SELECT id FROM stall WHERE assignment_id = ? AND cleared_at IS NULL", stall.assignmentId);
      if (open !== undefined) return { id: open["id"] as number, duplicate: true };
      const id = this.#get(
        `INSERT INTO stall (assignment_id, semon_reason, detail, detected_at, cause, recovery_attempts)
         VALUES (?, ?, ?, ?, ?, (SELECT stall_recovery_attempts FROM assignment WHERE id = ?)) RETURNING id`,
        stall.assignmentId,
        stall.semonReason,
        stall.detail,
        this.#stamp(),
        stall.cause ?? null,
        stall.assignmentId,
      )!["id"] as number;
      return { id, duplicate: false };
    });
  }

  /** Starts the next silent recovery for this Worker. The third call leaves public escalation due. */
  beginStallRecovery(stallId: number): Stall | null {
    return this.#transaction(() => {
      const row = this.#get(
        `UPDATE assignment SET stall_recovery_attempts = stall_recovery_attempts + 1
         WHERE id = (SELECT assignment_id FROM stall WHERE id = ? AND cleared_at IS NULL AND public_at IS NULL)
           AND stall_recovery_attempts < 2 RETURNING stall_recovery_attempts`,
        stallId,
      );
      if (row === undefined) return null;
      this.#run("UPDATE stall SET recovery_attempts = ? WHERE id = ?", row["stall_recovery_attempts"] as number, stallId);
      return this.getStall(stallId);
    });
  }

  /** Marks the one public stuck reply as queued. It cannot be repeated for this episode. */
  publishStall(stallId: number): Stall {
    const row = this.#get(
      "UPDATE stall SET public_at = ? WHERE id = ? AND cleared_at IS NULL AND public_at IS NULL RETURNING *",
      this.#stamp(), stallId,
    );
    if (row === undefined) throw new IllegalTransition(`stall ${stallId} cannot be published`);
    return toStall(row);
  }

  /** A human reply clears the open stuck state and restarts the Worker recovery ladder. */
  clearStallForHumanReply(assignmentId: number): number | null {
    return this.#transaction(() => {
      const row = this.#get(
        `UPDATE stall SET cleared_by_human_at = ?, cleared_at = ?
         WHERE assignment_id = ? AND cleared_at IS NULL RETURNING id`,
        this.#stamp(), this.#stamp(), assignmentId,
      );
      if (row === undefined) return null;
      this.#run("UPDATE assignment SET stall_recovery_attempts = 0 WHERE id = ?", assignmentId);
      return row["id"] as number;
    });
  }

  /** Ends the assignment's open stall episode, if any. Returns its id, or null when none was open. */
  clearStall(assignmentId: number): number | null {
    const row = this.#get(
      "UPDATE stall SET cleared_at = ? WHERE assignment_id = ? AND cleared_at IS NULL AND public_at IS NULL RETURNING id",
      this.#stamp(),
      assignmentId,
    );
    return row === undefined ? null : (row["id"] as number);
  }

  getStall(stallId: number): Stall {
    const row = this.#get("SELECT * FROM stall WHERE id = ?", stallId);
    if (row === undefined) throw new Error(`no stall ${stallId}`);
    return toStall(row);
  }

  /** Public stuck tickets for the operator status view (PR 7 consumes this query). */
  stuckTickets(): { ticket: Ticket; stall: Stall }[] {
    return this.#all(
      `SELECT ticket.*, stall.id AS stall_id, stall.assignment_id AS stall_assignment_id,
              stall.semon_reason AS stall_semon_reason, stall.detail AS stall_detail,
              stall.detected_at AS stall_detected_at, stall.cleared_at AS stall_cleared_at,
              stall.action AS stall_action, stall.answered_at AS stall_answered_at, stall.cause AS stall_cause,
              stall.recovery_attempts AS stall_recovery_attempts, stall.public_at AS stall_public_at,
              stall.cleared_by_human_at AS stall_cleared_by_human_at
       FROM ticket JOIN assignment ON assignment.ticket_id = ticket.id JOIN stall ON stall.assignment_id = assignment.id
       WHERE stall.public_at IS NOT NULL AND stall.cleared_at IS NULL ORDER BY stall.public_at, ticket.id`,
    ).map((row) => ({ ticket: toTicket(row), stall: toStall({
      id: row["stall_id"], assignment_id: row["stall_assignment_id"], semon_reason: row["stall_semon_reason"],
      detail: row["stall_detail"], detected_at: row["stall_detected_at"], cleared_at: row["stall_cleared_at"],
      action: row["stall_action"], answered_at: row["stall_answered_at"], cause: row["stall_cause"],
      recovery_attempts: row["stall_recovery_attempts"], public_at: row["stall_public_at"],
      cleared_by_human_at: row["stall_cleared_by_human_at"],
    }) }));
  }

  /** Open deterministic stuck episodes, on running assignments, oldest first. */
  unansweredStalls(): Stall[] {
    return this.#all(
      `SELECT stall.* FROM stall JOIN assignment ON assignment.id = stall.assignment_id
       WHERE stall.cleared_at IS NULL AND assignment.state = 'running'
       ORDER BY stall.id`,
    ).map(toStall);
  }

  /**
   * Records the Router's answer to a stall. In the same transaction its reply, if any, is queued
   * on the thread the ticket was accepted on, and a `stop` ends the assignment and, once no
   * assignment of it runs, the ticket. Code never stops work on a stall without this answer.
   */
  answerStall(
    stallId: number,
    action: StallAction,
    reply: string | null,
  ): { replyId: string | null; ticketId: number; ticketEnded: boolean } {
    return this.#transaction(() => {
      const { changes } = this.#run(
        "UPDATE stall SET action = ?, answered_at = ? WHERE id = ? AND answered_at IS NULL",
        action,
        this.#stamp(),
        stallId,
      );
      if (Number(changes) !== 1) {
        throw new IllegalTransition(`stall ${stallId} was already answered ${String(this.getStall(stallId).action)}`);
      }
      const assignment = this.getAssignment(this.getStall(stallId).assignmentId);
      let replyId: string | null = null;
      if (reply !== null) {
        replyId = stallReplyId(stallId);
        const threadId = this.ticketContext(assignment.ticketId).thread.id;
        this.#insertReply({ id: replyId, threadId, body: reply });
      }
      if (action === "wait") return { replyId, ticketId: assignment.ticketId, ticketEnded: false };
      return { replyId, ticketId: assignment.ticketId, ticketEnded: this.#endWork(assignment) };
    });
  }

  // --- outbox --------------------------------------------------------------------------------

  /**
   * Queues a reply under a stable id, due now. Enqueueing the same id and content again is a
   * no-op marked duplicate; the same id with different content is an error.
   */
  enqueueReply(reply: NewReply): { duplicate: boolean } {
    return this.#transaction(() => this.#insertReply(reply));
  }

  /**
   * Queues an outcome reply. With `end`, the outcome is terminal: in the same transaction the
   * assignment ends if it is still running, and its ticket ends once no assignment of it is
   * running. A crash therefore never leaves a reply queued for work that still looks live, nor
   * work ended without its reply. Returns whether the ticket ended.
   */
  enqueueOutcomeReply(reply: NewReply, end?: { assignmentId: number }): { duplicate: boolean; ticketEnded: boolean } {
    return this.#transaction(() => {
      const { duplicate } = this.#insertReply(reply);
      if (end === undefined) return { duplicate, ticketEnded: false };
      return { duplicate, ticketEnded: this.#endWork(this.getAssignment(end.assignmentId)) };
    });
  }

  /**
   * Ends the assignment if it still runs, and its ticket once no assignment of it runs. Call
   * inside a transaction. Returns whether the ticket ended.
   */
  #endWork(assignment: Assignment): boolean {
    if (assignment.state === "running") this.endAssignment(assignment.id);
    const stillRunning = this.#get(
      "SELECT 1 FROM assignment WHERE ticket_id = ? AND state = 'running'",
      assignment.ticketId,
    );
    if (stillRunning !== undefined || this.getTicket(assignment.ticketId).state === "ended") return false;
    this.endTicket(assignment.ticketId);
    return true;
  }

  /** Whether a reply with this id was ever queued, sent or not. */
  hasReply(replyId: string): boolean {
    return this.#get("SELECT 1 FROM outbox WHERE id = ?", replyId) !== undefined;
  }

  #insertReply(reply: NewReply): { duplicate: boolean } {
    const kind = reply.kind ?? "comment";
    const target = reply.target ?? null;
    const reaction = reply.reaction ?? null;
    const blocking = reply.blocking === true ? 1 : 0;
    if ((kind === "edit" || kind === "reaction") && target === null) throw new Error(`outbox ${kind} needs a target`);
    if ((kind === "reaction") !== (reaction !== null)) throw new Error("only a reaction has a reaction value");
    const existing = this.#get("SELECT * FROM outbox WHERE id = ?", reply.id);
    if (existing !== undefined) {
      const queued = toReply(existing);
      if (
        queued.threadId !== reply.threadId || queued.body !== reply.body || queued.kind !== kind ||
        queued.target !== target || queued.reaction !== reaction || queued.blocking !== (blocking === 1)
      ) {
        throw new Error(`outbox ${reply.id} already holds a different reply`);
      }
      return { duplicate: true };
    }
    const at = this.#stamp();
    this.#run(
      `INSERT INTO outbox (id, thread_id, body, kind, target, reaction, blocking, enqueued_at, next_attempt_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      reply.id, reply.threadId, reply.body, kind, target, reaction, blocking, at, at,
    );
    return { duplicate: false };
  }

  /** The latest stored card body, including an already delivered card. */
  statusCardBody(threadId: number): string | null {
    const id = `card-thread-${threadId}`;
    const row = this.#get("SELECT body FROM outbox WHERE id = ? OR id LIKE ? ORDER BY enqueued_at DESC, id DESC LIMIT 1", id, `${id}-%`);
    return row === undefined ? null : row["body"] as string;
  }

  /** Coalesces an unsent card update so only the latest state is delivered. */
  enqueueStatusCard(threadId: number, body: string): void {
    const thread = this.getThread(threadId);
    const id = `card-thread-${threadId}`;
    const kind: OutboxKind = thread.statusCardCommentId === null ? "comment" : "edit";
    const target = thread.statusCardCommentId === null ? null : String(thread.statusCardCommentId);
    const existing = this.#get(
      "SELECT id, sent_at, body FROM outbox WHERE id = ? OR id LIKE ? ORDER BY enqueued_at DESC, id DESC LIMIT 1",
      id,
      `${id}-%`,
    );
    if (existing === undefined) {
      this.#insertReply({ id, threadId, body, kind, ...(target === null ? {} : { target }) });
      return;
    }
    if (existing["body"] === body) return;
    if (existing["sent_at"] !== null) {
      this.#insertReply({ id: `${id}-${this.#stamp()}`, threadId, body, kind, ...(target === null ? {} : { target }) });
      return;
    }
    this.#run(
      "UPDATE outbox SET body = ?, kind = ?, target = ?, next_attempt_at = ?, last_error = NULL WHERE id = ?",
      body, kind, target, this.#stamp(), existing["id"] as string,
    );
  }

  /** Unsent replies whose next attempt is due, oldest due first. */
  dueReplies(limit = 50): Reply[] {
    return this.#all(
      `SELECT * FROM outbox WHERE sent_at IS NULL AND next_attempt_at <= ?
       ORDER BY next_attempt_at, enqueued_at, id LIMIT ?`,
      this.#stamp(),
      limit,
    ).map(toReply);
  }

  /** Every unsent delivery, in the same order a send pass considers it. */
  pendingReplies(limit = 50): Reply[] {
    return this.#all(
      "SELECT * FROM outbox WHERE sent_at IS NULL ORDER BY next_attempt_at, enqueued_at, id LIMIT ?",
      limit,
    ).map(toReply);
  }

  /** The latest successful non-blocking comment on a thread, if there is one. */
  lastCommentSentAt(threadId: number): string | null {
    const row = this.#get(
      "SELECT MAX(sent_at) AS sent_at FROM outbox WHERE thread_id = ? AND kind = 'comment' AND blocking = 0",
      threadId,
    );
    return row?.["sent_at"] as string | null;
  }

  /** Reschedules an unsent reply without counting an attempt. */
  deferReply(replyId: string, nextAttemptAt: Date): void {
    const { changes } = this.#run(
      "UPDATE outbox SET next_attempt_at = ? WHERE id = ? AND sent_at IS NULL",
      nextAttemptAt.toISOString(), replyId,
    );
    if (Number(changes) !== 1) this.#unsentReplyMissing(replyId);
  }

  /** Marks a reply sent. Marking it sent a second time throws. */
  markReplySent(replyId: string): void {
    this.#transaction(() => {
      const { changes } = this.#run(
        "UPDATE outbox SET sent_at = ?, attempts = attempts + 1 WHERE id = ? AND sent_at IS NULL",
        this.#stamp(), replyId,
      );
      if (Number(changes) !== 1) this.#unsentReplyMissing(replyId);
      this.markReadyReplySent(replyId);
    });
  }

  /** Records a failed send and when to try again. A sent reply cannot fail afterwards. */
  recordReplyFailure(replyId: string, error: string, nextAttemptAt: Date): void {
    const { changes } = this.#run(
      `UPDATE outbox SET attempts = attempts + 1, last_error = ?, next_attempt_at = ?
       WHERE id = ? AND sent_at IS NULL`,
      error,
      nextAttemptAt.toISOString(),
      replyId,
    );
    if (Number(changes) !== 1) this.#unsentReplyMissing(replyId);
  }

  #unsentReplyMissing(replyId: string): never {
    const row = this.#get("SELECT sent_at FROM outbox WHERE id = ?", replyId);
    if (row === undefined) throw new Error(`no outbox reply ${replyId}`);
    throw new IllegalTransition(`outbox ${replyId} was already sent at ${String(row["sent_at"])}`);
  }

  // --- plumbing ------------------------------------------------------------------------------

  #stamp(): string {
    return this.#now().toISOString();
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...params);
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...params);
  }

  #run(sql: string, ...params: SQLInputValue[]) {
    return this.#db.prepare(sql).run(...params);
  }

  #transaction<T>(body: () => T): T {
    // Terminal helpers also run inside atomic outcome/reconciliation operations.
    if (this.#db.isTransaction) return body();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}

// STRICT tables guarantee the column types, so these casts restate the schema, not guess at it.

function toSource(row: Row): Source {
  return {
    id: row["id"] as number,
    kind: row["kind"] as SourceKind,
    name: row["name"] as string,
    cursor: row["cursor"] as string | null,
  };
}

function toTrigger(row: Row): Trigger {
  return {
    id: row["id"] as number,
    sourceId: row["source_id"] as number,
    sourceEventId: row["source_event_id"] as string,
    threadId: row["thread_id"] as number,
    kind: row["kind"] as string,
    actor: row["actor"] as string,
    url: row["url"] as string,
    occurredAt: row["occurred_at"] as string,
    receivedAt: row["received_at"] as string,
    ...(row["review_id"] === null ? {} : { reviewId: row["review_id"] as string }),
    ...(row["body"] === null ? {} : { body: row["body"] as string }),
    ...(row["path"] === null ? {} : { path: row["path"] as string }),
    ...(row["line"] === null ? {} : { line: row["line"] as number }),
  };
}

function toTicket(row: Row): Ticket {
  return {
    id: row["id"] as number,
    decisionId: row["decision_id"] as number,
    state: row["state"] as TicketState,
    openedAt: row["opened_at"] as string,
    endedAt: row["ended_at"] as string | null,
    pauseCause: row["pause_cause"] as string | null,
    stopRequestedAt: row["stop_requested_at"] as string | null,
  };
}

function toMergeCandidate(row: Row): MergeCandidate {
  return {
    id: row["id"] as number, assignmentId: row["assignment_id"] as number,
    repository: row["repository"] as string, prNumber: row["pr_number"] as number,
    headSha: row["head_sha"] as string, baseSha: row["base_sha"] as string, policy: row["policy"] as string,
    activityFingerprint: row["activity_fingerprint"] as string | null, activityAt: row["activity_at"] as string | null,
    readyReplyId: row["ready_reply_id"] as string | null, readySentAt: row["ready_sent_at"] as string | null,
    quietDeadline: row["quiet_deadline"] as string | null, blockingReason: row["blocking_reason"] as string | null,
  };
}

function toMergeAttempt(row: Row): MergeAttempt {
  return {
    id: row["id"] as number, candidateId: row["candidate_id"] as number,
    repository: row["repository"] as string, prNumber: row["pr_number"] as number,
    headSha: row["head_sha"] as string, attemptNumber: row["attempt_number"] as number,
    method: row["method"] as "squash", requestedAt: row["requested_at"] as string, actorId: row["actor_id"] as number,
    responseSha: row["response_sha"] as string | null, error: row["error"] as string | null,
    nextRetryAt: row["next_retry_at"] as string | null, state: row["state"] as MergeAttemptState,
  };
}

function toQueuedTurn(row: Row): QueuedTurn {
  const review = toWorkerReview(row);
  const continueRunId = row["continue_run_id"] as string | null;
  return {
    assignmentId: row["assignment_id"] as number,
    deliveryKey: row["delivery_key"] as string,
    kind: row["kind"] as QueuedTurnKind,
    sourcePointer: row["source_pointer"] as string | null,
    prompt: row["prompt"] as string,
    state: row["state"] as QueuedTurnState,
    turnId: row["turn_id"] as string | null,
    createdAt: row["created_at"] as string,
    startedAt: row["started_at"] as string | null,
    finishedAt: row["finished_at"] as string | null,
    ...(review === undefined && continueRunId === null ? {} : {
      contract: { ...(review === undefined ? {} : { review }), ...(continueRunId === null ? {} : { continueRunId }) },
    }),
  };
}

function toWorkerReview(row: Row): WorkerReviewTarget | undefined {
  const headSha = row["review_head_sha"] as string | null;
  const prNumber = row["review_pr_number"] as number | null;
  return headSha === null ? undefined : { headSha, ...(prNumber === null ? {} : { prNumber }) };
}

function toAssignment(row: Row): Assignment {
  return {
    id: row["id"] as number,
    ticketId: row["ticket_id"] as number,
    state: row["state"] as AssignmentState,
    harness: row["harness"] as Assignment["harness"],
    model: row["model"] as string | null,
    sessionId: row["session_id"] as string | null,
    worktree: row["worktree"] as string | null,
    branch: row["branch"] as string | null,
    machine: row["machine"] as string | null,
    turns: row["turns"] as number,
    inputTokens: row["input_tokens"] as number,
    cachedInputTokens: row["cached_input_tokens"] as number,
    outputTokens: row["output_tokens"] as number,
    lastError: row["last_error"] as string | null,
    consecutiveErrors: row["consecutive_errors"] as number,
    stallRecoveryAttempts: row["stall_recovery_attempts"] as number,
    lastActivityAt: row["last_activity_at"] as string | null,
    turnStartedAt: row["turn_started_at"] as string | null,
    interruptions: row["interruptions"] as number,
    createdAt: row["created_at"] as string,
    startedAt: row["started_at"] as string | null,
    endedAt: row["ended_at"] as string | null,
    endReason: row["end_reason"] as string | null,
    outcome: row["outcome"] as AssignmentOutcome | null,
    outcomeAt: row["outcome_at"] as string | null,
  };
}

function toStall(row: Row): Stall {
  return {
    id: row["id"] as number,
    assignmentId: row["assignment_id"] as number,
    semonReason: row["semon_reason"] as string,
    detail: row["detail"] as string | null,
    detectedAt: row["detected_at"] as string,
    clearedAt: row["cleared_at"] as string | null,
    action: row["action"] as StallAction | null,
    answeredAt: row["answered_at"] as string | null,
    cause: row["cause"] as string | null,
    recoveryAttempts: row["recovery_attempts"] as number,
    publicAt: row["public_at"] as string | null,
    clearedByHumanAt: row["cleared_by_human_at"] as string | null,
  };
}

function toReply(row: Row): Reply {
  return {
    id: row["id"] as string,
    threadId: row["thread_id"] as number,
    body: row["body"] as string,
    kind: row["kind"] as OutboxKind,
    target: row["target"] as string | null,
    reaction: row["reaction"] as Reply["reaction"],
    blocking: row["blocking"] === 1,
    enqueuedAt: row["enqueued_at"] as string,
    attempts: row["attempts"] as number,
    nextAttemptAt: row["next_attempt_at"] as string,
    lastError: row["last_error"] as string | null,
    sentAt: row["sent_at"] as string | null,
  };
}
