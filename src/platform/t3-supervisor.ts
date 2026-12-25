import { setTimeout as delay } from "node:timers/promises";

import { getTokenExpiryStatus, loadToken, T3AuthError, T3JsonRpcError, T3McpClient, T3ToolError } from "../connectors/t3/index.ts";
import type {
  T3MilestoneEvent, T3MilestoneName, T3ReadToolArgs, T3ThreadListItem, T3ThreadPR,
} from "../connectors/t3/index.ts";
import type { PlatformT3Host } from "./config.ts";
import { comparePolicyRunOrder, t3AgentId } from "./store.ts";
import type { PlatformStore, T3HostUpdate, T3PrInput, T3ThreadSnapshot, T3WaitInput } from "./store.ts";
import { spendWindow, type AgentStatus, type JsonValue, type RunStatus, type T3HostState } from "./types.ts";

const milestones = ["thread.run_settled", "thread.needs_input", "thread.input_resolved", "pr.watch_wake"] as const;
const filter = { includeSubagentChildren: true };
const pageSize = 50;
const concurrency = 3;
const runLimit = 10;
const detailPageLimit = 10;
const activeRefreshMs = 5 * 60_000;
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const activeStatuses = ["preparing", "queued", "starting", "running", "waiting"] as const;

interface ReconcileOptions {
  signal?: AbortSignal;
  now?: () => Date;
  tokenExpiresAt?: string;
  anchors?: ReadonlyMap<T3MilestoneName, string | null>;
  resetCursors?: boolean;
  activeOnly?: boolean;
  threadLimit?: number;
  listPageLimit?: number;
  writeBatchSize?: number;
}

interface ThreadContext {
  host: PlatformT3Host;
  environmentId: string;
  laneId: string | null;
}

function rpcSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(15_000);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

function hostUpdate(host: PlatformT3Host, connectionState: T3HostState["connectionState"]): T3HostUpdate {
  return { hostId: host.id, label: host.label, mcpUrl: host.mcpUrl, webUrl: host.webUrl ?? null,
    originNamespace: host.originNamespace ?? null, connectionState };
}

function runId(agent: string, externalRunId: string): string {
  return JSON.stringify([agent, externalRunId]);
}

function isRunning(status: T3ThreadListItem["status"]): status is "preparing" | "queued" | "starting" | "running" {
  return status === "preparing" || status === "queued" || status === "starting" || status === "running";
}

function projectPr(context: ThreadContext, threadId: string, pr: T3ThreadPR): T3PrInput {
  return {
    hostId: context.host.id, threadId, prHost: pr.host, repository: pr.repository, number: pr.number,
    url: pr.url, source: pr.source, state: pr.state, watching: pr.watching,
    title: pr.title, headBranch: pr.headBranch, baseBranch: pr.baseBranch, isDraft: pr.isDraft,
  };
}

async function readPrs(client: T3McpClient, context: ThreadContext, threadId: string, signal?: AbortSignal) {
  const prs: T3PrInput[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < detailPageLimit; page++) {
    const result = await client.listThreadPullRequests({ threadId, ...(cursor === null ? {} : { cursor }) }, rpcSignal(signal));
    prs.push(...result.pullRequests.map((pr) => projectPr(context, threadId, pr)));
    cursor = result.nextCursor;
    if (cursor === null) return prs;
  }
  throw new Error("T3 pull request page limit exceeded");
}

const approvalPlaceholder = "platform:approval:";

async function readWaits(client: T3McpClient, context: ThreadContext, threadId: string,
  occurredAt: string, pendingCount: number, knownApprovals: () => Promise<ReadonlyMap<string, string>>,
  event?: T3MilestoneEvent, signal?: AbortSignal, bindEnvironment = false): Promise<T3WaitInput[]> {
  const scope = bindEnvironment ? { threadId, environmentId: context.environmentId } : { threadId };
  const result = await client.pendingRequest({ ...scope, action: "list" }, rpcSignal(signal));
  if (!("requestIds" in result)) throw new Error("T3 pending request list is invalid");
  if (result.requestIds.length > 50) throw new Error("T3 pending request limit exceeded");
  const waits: T3WaitInput[] = [];
  for (const requestId of result.requestIds) {
    const pending = await client.pendingRequest({ ...scope, action: "read", requestId }, rpcSignal(signal));
    if (!("requestId" in pending)) throw new Error("T3 pending request detail is invalid");
    const questions = pending.questions as unknown as JsonValue;
    const at = event?.type === "thread.needs_input" && event.requestId === requestId ? event.occurredAt : occurredAt;
    waits.push({ hostId: context.host.id, threadId, requestId, kind: "user_input", questions, occurredAt: at });
  }
  // T3 v0.1.13 exposes approval counts in thread reads and IDs only in milestones.
  const approvalCount = pendingCount - waits.length;
  if (approvalCount <= 0) return waits;
  if (approvalCount > 50) throw new Error("T3 pending approval limit exceeded");
  const known = new Map(await knownApprovals());
  for (const id of known.keys()) {
    if (id.startsWith(approvalPlaceholder)) known.delete(id);
  }
  if (event?.type === "thread.input_resolved") known.delete(event.requestId);
  // If a gap made it ambiguous which requests survived, keep the count and use placeholders.
  if (known.size > approvalCount) known.clear();
  if (event?.type === "thread.needs_input" && event.kind === "approval") {
    if (!known.has(event.requestId) && known.size >= approvalCount) known.clear();
    known.set(event.requestId, event.occurredAt);
  }
  for (let index = known.size; index < approvalCount; index++) known.set(approvalPlaceholder + index, occurredAt);
  for (const [requestId, at] of known) {
    waits.push({ hostId: context.host.id, threadId, requestId, kind: "approval", questions: null, occurredAt: at });
  }
  return waits;
}

function isThreadNotFound(error: unknown): boolean {
  if (error instanceof T3ToolError) {
    if (error.tool !== "t3_thread_read") return false;
    if (error.code !== undefined) return error.code === "thread_not_found";
  } else if (error instanceof T3JsonRpcError) {
    const data = error.data;
    if (data && typeof data === "object" && "code" in data) return data.code === "thread_not_found";
  } else {
    return false;
  }
  return /\bthread_not_found\b|^no such thread\b|^thread\b.*\b(?:not found|no longer available)\b/i.test(error.message);
}

// Budget coverage includes missing session links. Dropping those observations
// within an enabled budget window could falsely clear an existing alert.
function budgetWindows(store: PlatformStore, now: Date) {
  return store.listBudgets().filter((budget) => budget.enabled).map(({ scopeKind, scopeId, period }) =>
    ({ scopeKind, scopeId, since: Date.parse(spendWindow(period, now).since) }));
}

type Observation = T3ThreadSnapshot["runs"][number];

function operationalRuns(runs: Observation[], openRuns: ReturnType<PlatformStore["openT3RunsById"]>,
  currentRefs: ReadonlySet<string | null | undefined>, budgetSince: number): Observation[] {
  const live = (run: Observation) => run.status === "running" || run.status === "waiting_input"
    || run.status === "waiting_approval" || run.status === "stalled";
  const settled = runs.filter((run) => !live(run));
  const order = (run: Observation): [string, string, string] =>
    [run.startedAt ?? run.completedAt ?? "", run.completedAt ?? "", run.id];
  settled.sort((a, b) => comparePolicyRunOrder(order(b), order(a)));
  const lastReset = settled.findIndex((run) => run.status !== "failed");
  const evidence = new Set(lastReset === -1 ? settled : settled.slice(0, lastReset + 1));
  return runs.filter((run) => live(run) || currentRefs.has(run.externalRunRef) || openRuns.has(run.id)
    || evidence.has(run) || (run.startedAt != null && Date.parse(run.startedAt) >= budgetSince));
}

function readThreadDetail(client: T3McpClient, threadId: string, signal?: AbortSignal, environmentId?: string) {
  const timeline = environmentId === undefined ? { limit: 5, maxCharsPerItem: 256 }
    : { limit: 1, maxCharsPerItem: 1 };
  return client.readThread({ threadId, view: "messages", runLimit, ...timeline,
    ...(environmentId === undefined ? {} : { environmentId }) }, rpcSignal(signal))
    .catch((error: unknown) => {
      if (isThreadNotFound(error)) return null;
      throw error;
    });
}

type ThreadDetail = NonNullable<Awaited<ReturnType<typeof readThreadDetail>>>;

function finishedThread(thread: ThreadDetail["thread"]) {
  return ["completed", "cancelled", "failed", "interrupted", "rolled_back"].includes(thread.status);
}

async function snapshotWaits(client: T3McpClient, context: ThreadContext, detail: ThreadDetail,
  threadId: string, knownApprovals: () => Promise<ReadonlyMap<string, string>>, event?: T3MilestoneEvent,
  signal?: AbortSignal, bindEnvironment = false) {
  const { thread } = detail;
  return !thread.archived && !finishedThread(thread) && thread.pendingRequestCount > 0
    ? readWaits(client, context, threadId, thread.updatedAt, thread.pendingRequestCount,
      knownApprovals, event, signal, bindEnvironment) : [];
}

function projectSnapshot(context: ThreadContext, threadId: string, result: ThreadDetail, waits: T3WaitInput[],
  prs?: T3PrInput[], event?: T3MilestoneEvent): T3ThreadSnapshot {
  const { thread, recentRuns } = result;
  const finished = finishedThread(thread);
  const waitingForInput = !thread.archived && !finished && thread.pendingRequestCount > 0;

  const backgroundTasks = thread.archived || finished ? [] : thread.pendingBackgroundTasks ?? [];
  const pendingWaits = thread.status === "waiting" ? backgroundTasks : [];
  const worker = pendingWaits.some((task) => task.kind === "subagent" || task.childThreadId);
  const ci = pendingWaits.some((task) => /\b(?:ci|pull[ _-]request|pr[ _-]watch|checks)\b/i.test(task.description ?? ""))
    || (pendingWaits.length > 0 && (prs ?? thread.pullRequests)?.some((pr) => pr.watching));
  const waitingFor = waitingForInput ? "input" : worker ? "worker" : ci ? "ci" : null;
  const waitingForApproval = waits.some((wait) => wait.kind === "approval");
  const waitingStatus = waitingForApproval ? "waiting_approval" : "waiting_input";
  const status: AgentStatus = thread.archived ? "offline"
    : waitingFor !== null ? "waiting"
    : isRunning(thread.status) ? "active" : "idle";
  const id = t3AgentId(context.host.id, context.environmentId, threadId);
  const settlement = event?.type === "thread.run_settled" ? event : undefined;
  const runs: T3ThreadSnapshot["runs"] = recentRuns.map((run) => {
    // A milestone can arrive while the read still reports a live run.
    const outcome = settlement?.runId === run.runId && (run.completedAt == null || run.status === "waiting")
      ? settlement : undefined;
    const runStatus: RunStatus = outcome?.outcome ?? (run.status === "waiting"
      ? waitingFor === null ? "interrupted" : waitingFor === "input" ? waitingStatus : "running"
      : isRunning(run.status) ? "running"
      : run.status === "rolled_back" ? "interrupted" : run.status);
    return {
      id: runId(id, run.runId), agentId: id, laneId: context.laneId, connectorKind: "t3", hostId: context.host.id,
      externalRunRef: run.runId, model: run.executedModel ?? run.model,
      status: runStatus, startedAt: run.startedAt ?? run.requestedAt,
      completedAt: outcome?.occurredAt ?? (run.status === "waiting" && waitingFor === null
        ? run.completedAt ?? thread.updatedAt : run.completedAt),
      failureCount: runStatus === "failed" ? 1 : 0,
    };
  });

  const parent = thread.delegatedFrom ?? (thread.relationshipToParent === "subagent" && thread.parentThreadId
    ? { environmentId: context.environmentId, threadId: thread.parentThreadId } : null);
  const awaitedThreadIds = backgroundTasks
    .flatMap(({ awaited, childThreadId }) => awaited && childThreadId ? [childThreadId] : []);
  return {
    threadId,
    agent: { id, role: thread.relationshipToParent === "subagent" || thread.delegatedFrom ? "worker" : "manager",
      laneId: context.laneId, connectorKind: "t3", hostId: context.host.id,
      externalRef: `${context.environmentId}/${threadId}`, label: thread.title.trim() || threadId,
      status, lastSeenAt: thread.updatedAt,
      delegation: { parentRef: parent === null ? null : `${parent.environmentId}/${parent.threadId}`, awaitedThreadIds, waitingFor } },
    runs,
    waits,
    ...(prs === undefined ? {} : { prs }),
  };
}

async function readSnapshot(client: T3McpClient, store: PlatformStore, context: ThreadContext, threadId: string,
  budgets: ReturnType<typeof budgetWindows>,
  { details, signal, event }: { details: boolean; signal?: AbortSignal | undefined; event?: T3MilestoneEvent }): Promise<T3ThreadSnapshot | null> {
  const result = await readThreadDetail(client, threadId, signal);
  if (result === null) return null;
  const waits = await snapshotWaits(client, context, result, threadId, async () => new Map(store.listOpenT3Waits(context.host.id, threadId)
    .filter((wait) => wait.kind === "approval").map((wait) => [wait.requestId, wait.occurredAt])), event, signal);
  const prs = details || event?.type === "pr.watch_wake"
    ? await readPrs(client, context, threadId, signal) : undefined;
  const snapshot = projectSnapshot(context, threadId, result, waits, prs, event);
  const { thread } = result;
  const { id } = snapshot.agent;
  const settlement = event?.type === "thread.run_settled" ? event : undefined;
  const ids = snapshot.runs.map((run) => run.id);
  if (settlement) ids.push(runId(id, settlement.runId));
  const openRuns = store.openT3RunsById(id, ids);
  const budgetSince = budgets.reduce((since, budget) => {
    const applies = budget.scopeKind === "team" || budget.scopeId === (budget.scopeKind === "lane" ? context.laneId : id);
    return applies ? Math.min(since, budget.since) : since;
  }, Infinity);
  snapshot.runs = operationalRuns(snapshot.runs, openRuns,
    new Set([thread.activeRunId, thread.latestRunId, settlement?.runId]), budgetSince);
  if (settlement !== undefined && !snapshot.runs.some((run) => run.externalRunRef === settlement.runId)) {
    const eventRunId = runId(id, settlement.runId);
    const previous = openRuns.get(eventRunId);
    snapshot.runs.push({
      id: eventRunId, agentId: id, laneId: context.laneId, connectorKind: "t3", hostId: context.host.id,
      startedAt: previous?.startedAt ?? null, model: previous?.model ?? null,
      externalRunRef: settlement.runId, status: settlement.outcome, completedAt: settlement.occurredAt,
      failureCount: settlement.outcome === "failed" ? 1 : 0,
    });
  }
  return snapshot;
}

function contextFor(store: PlatformStore, host: PlatformT3Host, environmentId: string): ThreadContext {
  const laneId = host.laneSlug === undefined ? null : store.getLaneBySlug(host.laneSlug)?.id ?? null;
  return { host, environmentId, laneId };
}

type ThreadListing = Map<string, T3ThreadListItem & { archived?: boolean }>;

async function listThreads(client: T3McpClient, listed: ThreadListing,
  filters: Pick<T3ReadToolArgs["t3_thread_list"], "settled" | "statuses" | "environmentId">,
  listPageLimit: number, signal?: AbortSignal) {
  let cursor: number | null = null;
  for (let page = 0; page < listPageLimit; page++) {
    signal?.throwIfAborted();
    const result = await client.listThreads({
      allProjects: true, includeSubagents: true, limit: pageSize, ...filters,
      ...(cursor === null ? {} : { cursor }),
    }, rpcSignal(signal));
    for (const thread of result.threads) {
      const previous = listed.get(thread.threadId);
      if (previous === undefined || thread.updatedAt >= previous.updatedAt) listed.set(thread.threadId, thread);
    }
    cursor = result.nextCursor;
    if (cursor === null) break;
  }
  return cursor;
}

async function readThreadBatch<T>(threadIds: readonly string[], read: (threadId: string) => Promise<T | null>,
  signal?: AbortSignal) {
  const snapshots: T[] = [];
  const missingThreads: string[] = [];
  // Wait for outstanding requests before surfacing a failure.
  for (let index = 0; index < threadIds.length; index += concurrency) {
    signal?.throwIfAborted();
    const batch = await Promise.allSettled(threadIds.slice(index, index + concurrency).map(async (threadId) => ({
      threadId, snapshot: await read(threadId),
    })));
    const failure = batch.find((result) => result.status === "rejected" && result.reason instanceof T3AuthError)
      ?? batch.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    for (const result of batch) {
      if (result.status !== "fulfilled") continue;
      const { threadId, snapshot } = result.value;
      if (snapshot === null) missingThreads.push(threadId);
      else snapshots.push(snapshot);
    }
  }
  signal?.throwIfAborted();
  return { snapshots, missingThreads };
}

export class HeldT3EnvironmentMismatch extends Error {}

export async function readHeldT3Snapshot(client: T3McpClient, host: PlatformT3Host, environmentId: string,
  work: { open: ReadonlyMap<string, ReadonlySet<string>>; roster: ReadonlySet<string> },
  knownApprovals: (threadId: string) => Promise<ReadonlyMap<string, string>>, signal?: AbortSignal) {
  const environment = await client.readEnvironment({}, rpcSignal(signal));
  if (environment.environmentId !== environmentId) {
    throw new HeldT3EnvironmentMismatch("T3 environment does not match the stored binding");
  }
  const context = { host, environmentId, laneId: null };
  const required = new Set([...work.open.keys(), ...work.roster]);
  const threadLimit = 500;
  if (required.size > threadLimit) throw new Error("Held T3 thread limit exceeded for known work");
  const listed: ThreadListing = new Map();
  await listThreads(client, listed, { statuses: [...activeStatuses], environmentId }, 40, signal);
  const selected = [...new Set([...required, ...listed.keys()])].slice(0, threadLimit);
  return readThreadBatch(selected, async (threadId) => {
    const detail = await readThreadDetail(client, threadId, signal, environmentId);
    if (detail === null) return null;
    if (detail.thread.threadId !== threadId) throw new Error("Unexpected T3 thread identity");
    const waits = await snapshotWaits(client, context, detail, threadId, () => knownApprovals(threadId),
      undefined, signal, true);
    const snapshot = projectSnapshot(context, threadId, detail, waits);
    const prior = work.open.get(threadId);
    const runs = snapshot.runs.filter((run) => run.status === "running" || run.status === "waiting_input"
      || run.status === "waiting_approval" || (run.externalRunRef != null && prior?.has(run.externalRunRef)));
    const active = detail.thread.activeRunId;
    const retained = !detail.thread.archived && !finishedThread(detail.thread) && active != null && prior?.has(active)
      && !runs.some((run) => run.externalRunRef === active);
    return { threadId, agent: snapshot.agent, runs, waits,
      ...(retained ? { retainedRunId: runId(snapshot.agent.id, active) } : {}) };
  }, signal);
}

export async function reconcileT3HostOnce(client: T3McpClient, store: PlatformStore,
  host: PlatformT3Host, opts: ReconcileOptions = {}): Promise<T3HostState> {
  const { signal, threadLimit = 500, listPageLimit = 40 } = opts;
  const environment = await client.readEnvironment({}, rpcSignal(signal));
  const context = contextFor(store, host, environment.environmentId);
  const listed: ThreadListing = new Map();
  const coverageCursor = await listThreads(client, listed, opts.activeOnly
    ? { statuses: [...activeStatuses] } : { settled: false }, listPageLimit, signal);
  // The unfiltered scan catches recent settling transitions and can prove a thread is missing.
  const fullCursor = opts.activeOnly ? null : await listThreads(client, listed, {}, listPageLimit, signal);

  const knownAgents = new Map(store.listAgents(host.id).map((agent) => [agent.id, agent]));
  const previousWaits = new Set(store.listOpenT3Waits(host.id).map((wait) => wait.threadId));
  const previousActive = new Set([...knownAgents.values()].filter((agent) =>
    agent.status === "active" || agent.status === "waiting").map((agent) => agent.id));
  const watched = new Set(store.listT3ThreadPrs(host.id).filter((pr) => pr.watching).map((pr) => pr.threadId));
  const previousLatest = store.listT3LatestRunRefs(host.id);
  const idFor = (threadId: string) => t3AgentId(host.id, environment.environmentId, threadId);
  const active = (thread: T3ThreadListItem) => isRunning(thread.status) || thread.status === "waiting";
  const changed = (thread: T3ThreadListItem) => thread.latestRunId != null
    && previousLatest.get(idFor(thread.threadId)) !== thread.latestRunId;
  const needsDetail = (thread: T3ThreadListItem) => {
    const id = idFor(thread.threadId);
    if (active(thread) || previousActive.has(id) || previousWaits.has(thread.threadId) || watched.has(thread.threadId)
      || changed(thread) || ("pendingRequestCount" in thread && typeof thread.pendingRequestCount === "number"
        && thread.pendingRequestCount > 0)) return true;
    const known = knownAgents.get(id);
    if (known === undefined || known.status === "offline") return !thread.settled || thread.latestRunId != null;
    return known.delegation === null || known.lastSeenAt !== thread.updatedAt;
  };
  const candidates = [...listed.values()].filter(needsDetail).sort((a, b) =>
    Number(active(b)) - Number(active(a)) || Number(changed(b)) - Number(changed(a))
    || b.updatedAt.localeCompare(a.updatedAt) || a.threadId.localeCompare(b.threadId));
  const selected = candidates.slice(0, threadLimit);
  const budgets = budgetWindows(store, opts.now?.() ?? new Date());
  const partialCoverage = coverageCursor !== null || selected.length < candidates.length;
  const { snapshots, missingThreads: removedThreadIds } = await readThreadBatch(selected.map(({ threadId }) => threadId),
    (threadId) => readSnapshot(client, store, context, threadId, budgets, { details: true, signal }), signal);
  for (const id of removedThreadIds) listed.delete(id);
  const observedAt = (opts.now?.() ?? new Date()).toISOString();
  // A first reconciliation can write pending waits and PRs before the host is finalized.
  // Those rows reference the host, so register it first when called outside the supervisor.
  if (snapshots.length > 0 && !store.listT3HostStates().some((state) => state.hostId === host.id)) {
    store.upsertT3HostState(hostUpdate(host, "connecting"));
  }
  const requestedBatchSize = opts.writeBatchSize ?? 25;
  const batchSize = Number.isFinite(requestedBatchSize) ? Math.max(1, Math.trunc(requestedBatchSize)) : 25;
  for (let index = 0; index < snapshots.length; index += batchSize) {
    signal?.throwIfAborted();
    store.applyT3ThreadBatch(snapshots.slice(index, index + batchSize), observedAt);
    await yieldToEventLoop();
  }
  signal?.throwIfAborted();
  const state = store.reconcileT3Host({
    ...hostUpdate(host, "connected"), environmentId: environment.environmentId, serverVersion: environment.serverVersion,
    ...(opts.tokenExpiresAt === undefined ? {} : { tokenExpiresAt: opts.tokenExpiresAt }),
    ...(!opts.activeOnly || partialCoverage ? { partialCoverage } : {}),
  }, [], {
    observedAt,
    removedThreads: removedThreadIds.map((threadId) => ({ threadId, agentId: idFor(threadId) })),
    ...(!opts.activeOnly && fullCursor === null ? {
      listedAgentIds: [...listed.keys()].map(idFor),
      listedThreadIds: [...listed.keys()],
    } : {}),
    ...(opts.anchors === undefined ? {} : { anchors: opts.anchors }),
    ...(opts.resetCursors === undefined ? {} : { resetCursors: opts.resetCursors }),
  });
  if (!opts.activeOnly && !partialCoverage) {
    await yieldToEventLoop();
    signal?.throwIfAborted();
    const statuses = new Map(snapshots.map(({ threadId, agent }) => [threadId, agent.status]));
    store.syncLaneOwnersFromT3(host.id, environment.environmentId, [...listed.values()].map((thread) => ({
      ...thread,
      archived: thread.archived === true
        || (statuses.get(thread.threadId) ?? knownAgents.get(idFor(thread.threadId))?.status) === "offline",
    })), { completeThreadList: fullCursor === null, observedAt });
  }
  return state;
}

class CursorGap extends Error {
  readonly eventType: T3MilestoneName;
  readonly cursor: string | null;

  constructor(eventType: T3MilestoneName, cursor: string | null) {
    super("T3 event cursor gap");
    this.eventType = eventType;
    this.cursor = cursor;
  }
}
class StreamUnavailable extends Error {}

interface SupervisorOptions {
  tokensDir?: string;
  retryMs?: number;
}

export class T3HostSupervisor {
  private readonly abort = new AbortController();
  private readonly running: Promise<void[]>;

  constructor(store: PlatformStore, hosts: readonly PlatformT3Host[], options: SupervisorOptions = {}) {
    for (const registered of store.listT3HostStates()) {
      if (!hosts.some((host) => host.id === registered.hostId)) {
        store.upsertT3HostState({ ...registered, connectionState: "disconnected" });
      }
    }
    this.running = Promise.all(hosts.map((host) => this.runHost(store, host, options)));
  }

  async close(): Promise<void> {
    this.abort.abort();
    await this.running;
  }

  private async runHost(store: PlatformStore, host: PlatformT3Host, options: SupervisorOptions): Promise<void> {
    const signal = this.abort.signal;
    let consecutiveFailures = 0;
    let transport: "stream" | "poll" = "stream";
    const previous = store.listT3HostStates().find((state) => state.hostId === host.id);
    let reset = previous?.mcpUrl !== host.mcpUrl;
    let gap: CursorGap | undefined;
    store.upsertT3HostState({
      ...hostUpdate(host, "connecting"), lastError: null,
      ...(reset ? { environmentId: null, serverVersion: null, lastReconciledAt: null, lastEventAt: null } : {}),
    });
    // After auth fails, stop requesting the host until the service is restarted with fresh credentials.
    try {
      while (!signal.aborted) {
        let tokenExpiresAt: string | null = null;
        try {
          const token = await loadToken(host.id, options.tokensDir).catch(() => {
            throw new T3AuthError("Cannot read T3 authorization");
          });
          signal.throwIfAborted();
          if (token !== null) tokenExpiresAt = new Date(token.expiresAt).toISOString();
          if (token === null || getTokenExpiryStatus(token, Date.now()).expired) {
            throw new T3AuthError(token === null ? "T3 authorization is missing" : "T3 authorization expired");
          }
          store.upsertT3HostState({ ...hostUpdate(host, consecutiveFailures === 0 ? "connecting" : "stale"), tokenExpiresAt });
          const client = new T3McpClient(host, token.accessToken);
          const anchors = new Map<T3MilestoneName, string | null>();
          // Capture fresh cursors before taking a snapshot, so events during it can be replayed.
          for (const name of milestones) {
            if (gap?.eventType === name && gap.cursor !== null) {
              anchors.set(name, gap.cursor);
              continue;
            }
            if (reset || gap?.eventType === name || store.getT3Cursor(host.id, name) === null) {
              const head = await client.pollEvents(name, filter, { signal: rpcSignal(signal), maxEvents: 1 });
              anchors.set(name, head.cursor);
            }
          }
          const state = await reconcileT3HostOnce(client, store, host, {
            signal, ...(tokenExpiresAt === null ? {} : { tokenExpiresAt }), anchors, resetCursors: reset,
          });
          reset = false;
          gap = undefined;
          consecutiveFailures = 0;
          const context = contextFor(store, host, state.environmentId!);
          await this.consume(client, store, context, transport, signal);
        } catch (error) {
          if (signal.aborted) break;
          consecutiveFailures++;
          if (error instanceof T3AuthError) {
            store.upsertT3HostState({ ...hostUpdate(host, "auth_expired"), tokenExpiresAt,
              lastError: error.message, consecutiveFailures });
            return;
          }
          let lastError = "T3 connection or reconciliation failed";
          if (error instanceof CursorGap) {
            gap = error;
            lastError = "T3 event cursor gap";
          } else if (error instanceof StreamUnavailable) {
            transport = "poll";
            lastError = "T3 event stream disconnected";
          }
          store.upsertT3HostState({ ...hostUpdate(host, "stale"), lastError, consecutiveFailures });
          // Bound reconnection traffic even if a busy host keeps overflowing its buffer.
          const retryMs = options.retryMs ?? Math.min(30_000, 1_000 * 2 ** Math.min(consecutiveFailures - 1, 5));
          await delay(retryMs, undefined, { signal });
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    store.upsertT3HostState(hostUpdate(host, "disconnected"));
  }

  private async consume(client: T3McpClient, store: PlatformStore, context: ThreadContext,
    transport: "stream" | "poll", hostSignal: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const signal = AbortSignal.any([hostSignal, controller.signal]);
    const hostId = context.host.id;
    // Streams have separate cursors. Serialize thread reads and commits so two event types
    // cannot apply snapshots of the same thread out of order.
    let queue = Promise.resolve();
    function serialize(operation: () => Promise<void>): Promise<void> {
      const next = queue.then(async () => {
        signal.throwIfAborted();
        await operation();
      });
      queue = next;
      return next;
    }

    let failure: unknown;
    function stop(error: unknown): void {
      if (signal.aborted) return;
      failure = error;
      controller.abort();
    }

    const subscriptions = milestones.map(async (name) => {
      try {
        if (transport === "stream") {
          const idle = new AbortController();
          const streamSignal = AbortSignal.any([signal, idle.signal]);
          const stream = client.streamEvents(name, filter, {
            cursor: store.getT3Cursor(hostId, name), signal: streamSignal, heartbeatMs: 15_000,
          });
          try {
            while (!signal.aborted) {
              const timer = setTimeout(() => idle.abort(), 45_000);
              const frame = await stream.next().catch((error: unknown) => {
                if (error instanceof T3AuthError) throw error;
                throw new StreamUnavailable();
              }).finally(() => clearTimeout(timer));
              signal.throwIfAborted();
              if (frame.done) throw new StreamUnavailable();
              const item = frame.value;
              if (item.kind === "gap" || (item.kind === "activated" && item.truncated)) {
                throw new CursorGap(name, item.cursor);
              }
              if (item.kind === "event") {
                await serialize(() => applyEvent(client, store, context, name, item.cursor, item.data, signal));
              }
              else store.setT3Cursor(hostId, name, item.cursor);
            }
          } finally {
            idle.abort();
            await stream.return(undefined).catch(() => undefined);
          }
        } else {
          while (!signal.aborted) {
            const result = await client.pollEvents(name, filter, {
              cursor: store.getT3Cursor(hostId, name), signal: rpcSignal(signal),
            });
            signal.throwIfAborted();
            if (result.truncated) throw new CursorGap(name, null);
            for (const occurrence of result.events) {
              await serialize(() => applyEvent(client, store, context, name, occurrence.cursor ?? null, occurrence.data, signal));
            }
            store.setT3Cursor(hostId, name, result.cursor);
            if (!result.hasMore) await delay(Math.max(50, result.nextPollMs ?? 1_000), undefined, { signal });
          }
        }
      } catch (error) {
        stop(error);
      }
    });
    // The subscribed milestones have no run-start event. Refresh active threads for otherwise silent runs.
    const refresh = (async () => {
      try {
        while (!signal.aborted) {
          await delay(activeRefreshMs, undefined, { signal, ref: false });
          await serialize(async () => {
            await reconcileT3HostOnce(client, store, context.host, { signal, activeOnly: true });
          });
        }
      } catch (error) {
        stop(error);
      }
    })();
    await Promise.all([...subscriptions, refresh]);
    if (!hostSignal.aborted) throw failure ?? new StreamUnavailable();
  }
}

async function applyEvent(client: T3McpClient, store: PlatformStore, context: ThreadContext,
  name: T3MilestoneName, cursor: string | null, event: T3MilestoneEvent, signal: AbortSignal): Promise<void> {
  const { threadId, occurredAt } = event;
  const hostId = context.host.id;
  const snapshot = threadId === null ? undefined : await readSnapshot(client, store, context, threadId,
    budgetWindows(store, new Date()), { details: false, event, signal });
  signal.throwIfAborted();
  store.applyT3Event(hostId, name, cursor, occurredAt, snapshot ?? undefined, () => {
    if (threadId === null) return;
    if (snapshot === null) {
      store.markT3ThreadRemoved(hostId, threadId, t3AgentId(hostId, context.environmentId, threadId));
      return;
    }
    switch (event.type) {
      case "thread.input_resolved":
        store.resolveT3Wait({ hostId, threadId, requestId: event.requestId, kind: event.kind, occurredAt }, event.resolution);
        break;
      case "pr.watch_wake":
        for (const pr of event.pullRequests) store.recordT3PrWake({ hostId, threadId, prHost: pr.host,
          repository: pr.repository, number: pr.number, outcome: event.outcome, summary: event.summary,
          occurredAt, watchEnded: event.watchEnded });
        break;
    }
  });
}
