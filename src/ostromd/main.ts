#!/usr/bin/env node
// ostromd: the daemon that runs intake, filtering, fan-out, the outbox and the Watchdog.
// See docs/direction.md. The operator starts only `run`; individual passes remain under `dev`.

import { defaultSocketPath, localApi } from "../api/server.ts";
import { operatorControls, routeCommands } from "../commands/commands.ts";
import { queueStatusCard } from "../github/cards.ts";
import { renderMergeEligibilityPreview } from "../github/preview.ts";
import { mergePass } from "../github/merge-pass.ts";
import { GitHubApp, loadAppConfig } from "../github/app.ts";
import { workerAuth } from "../github/worker-auth.ts";
import { execGh, ghGet, githubRunner, type GhRunner } from "../github/gh.ts";
import { sendDueReplies } from "../github/outbox.ts";
import { processRunner, type ProcessRunner } from "../process.ts";
import { pollOnce } from "../github/poller.ts";
import { routeCandidates } from "../router/router.ts";
import { excerptThreadBody, THREAD_BODY_EXCERPT_CHARS, type ThreadContext } from "../router/thread-context.ts";
import { sessionConfig } from "../session/config.ts";
import { modelDiscovery, type Discover } from "../session/model-discovery.ts";
import { codexSessionsDir } from "../session/rollout.ts";
import { claudeRunner, codexRunner, type Runner } from "../session/runner.ts";
import { Store } from "../store/store.ts";
import { advanceStuckLadder } from "../watchdog/stuck.ts";
import { watchdog } from "../watchdog/watchdog.ts";
import { observe } from "../worker/dispatch.ts";
import { routeFollowUps } from "../worker/follow-up.ts";
import { Workers, type WorkersDeps } from "../worker/workers.ts";
import { loadBudgetDefaults, loadConfig, loadRouterConfig, loadWatchdogConfig, loadWorkerConfig } from "./config.ts";

/**
 * The passes one tick runs, in this order:
 * - poll: new GitHub events become triggers; everything after works on what is stored.
 * - observe: a Worker's newly opened PR is subscribed to its ticket before anything routes, so a
 *   review comment polled in the same tick is a follow-up, not a candidate for the Router.
 * - commands: fixed control words are authorized and consumed before any Worker delivery.
 * - route: ordinary follow-ups, including those, reach their Workers.
 * - watchdog: after a follow-up may have unblocked a Worker, and before the Router, so a new
 *   stall is flagged in this tick's batch.
 * - merge: after controls, Worker follow-ups and Watchdog transitions, so its final direct read
 *   sees every local interlock; before Router outcomes and sending so reconciliation owns merged replies.
 * - route-candidates: the Router judges candidates, outcomes and stalls and queues replies.
 * - send: replies queued by this tick's Router pass go out in this tick.
 * A failed pass is reported and later passes still run; automatic sends are suppressed after a
 * prerequisite failure while the merge pass continues reconciliation.
 */
export const TICK = ["poll", "observe", "commands", "route", "watchdog", "merge", "route-candidates", "send"] as const;

const USAGE = `usage: ostromd run --interval <seconds>
       ostromd dev <pass> [ticket-id]

commands:
  run --interval <seconds>
         repeat the daemon loop until SIGINT or SIGTERM
  dev <pass>
         developer-only one-shot pass: poll, send, dispatch <ticket-id>, observe, commands,
         route, watchdog, merge, route-candidates or tick

run needs OSTROM_REPO, OSTROM_ALLOWLIST, OSTROM_DB and the worker/router/watchdog configuration;
see docs/running.md. Developer passes retain their existing environment requirements.
`;

export interface MainDeps {
  discoverModels?: Discover;
  watchdogHealth?: { lastAttemptAt: string | null; lastSuccess: boolean | null; lastSuccessAt: string | null; error: string | null };
  env: Record<string, string | undefined>;
  gh: GhRunner;
  semon: ProcessRunner;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** Waits between ticks of `run`; resolves early when `stop` aborts. */
  sleep: (ms: number, stop: AbortSignal) => Promise<void>;
  /** Aborted when `run` should stop after the current tick. */
  stop: AbortSignal;
  /** Session runners; default to the real Claude and Codex SDKs configured from `env`. */
  runners?: Record<"claude" | "codex", Runner>;
  /** Where Codex rollout records live; default ~/.codex/sessions. */
  codexSessions?: string;
  addWorktree?: WorkersDeps["addWorktree"];
  /** The Workers a `run` shares across its ticks; one-shot commands make their own. */
  workers?: Workers;
  /**
   * The store those Workers use. A pass given Workers must use their store too: a turn's callbacks
   * write to the store the pass handed them, after the pass itself has returned.
   */
  store?: Store;
  mergeAllowed?: boolean;
  appReady?: boolean;
  appBotId?: number;
}

function sleep(ms: number, stop: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    // Not unref'd: this timer is what keeps an idle `ostromd run` alive between ticks.
    const timer = setTimeout(done, ms);
    stop.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      stop.removeEventListener("abort", done);
      resolve();
    }
  });
}

const defaults: MainDeps = {
  env: process.env,
  gh: execGh,
  semon: processRunner("semon"),
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  sleep,
  stop: new AbortController().signal,
};

/** Checks every variable a tick needs, so a misconfigured tick or run fails before any pass. */
function loadTickConfig(env: MainDeps["env"]): ReturnType<typeof loadConfig> {
  const config = loadConfig(env);
  loadWorkerConfig(env);
  loadRouterConfig(env);
  loadWatchdogConfig(env);
  loadBudgetDefaults(env);
  return config;
}

/** One tick: every pass in TICK order, each opening the store itself and reporting as its command does. */
async function tick(deps: MainDeps): Promise<number> {
  try {
    loadTickConfig(deps.env);
  } catch (error) {
    deps.stderr(`ostromd tick: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const failed: string[] = [];
  const owned = deps.workers === undefined ? openWorkers(deps) : undefined;
  if (owned !== undefined) logRecovery(owned.workers.recover(), deps);
  const shared = { ...deps, workers: deps.workers ?? owned!.workers, store: deps.store ?? owned!.store };
  try {
    for (const step of TICK) {
      if (step === "watchdog" && deps.watchdogHealth !== undefined) deps.watchdogHealth.lastAttemptAt = new Date().toISOString();
      const code = await main(["dev", step], { ...shared, mergeAllowed: failed.length === 0 });
      if (step === "watchdog" && deps.watchdogHealth !== undefined) {
        deps.watchdogHealth.lastSuccess = code === 0;
        if (code === 0) deps.watchdogHealth.error = null;
        if (code === 0) deps.watchdogHealth.lastSuccessAt = deps.watchdogHealth.lastAttemptAt;
      }
      if (code !== 0) failed.push(`${step} (exit ${code})`);
    }
  } finally {
    if (owned !== undefined) await owned.close();
  }
  deps.stderr(
    failed.length === 0 ? `ostromd tick: all ${TICK.length} passes ran` : `ostromd tick: failed: ${failed.join(", ")}`,
  );
  return failed.length === 0 ? 0 : 1;
}

/** Repeats `tick` until `stop` aborts. Exits with the last tick's code. */
async function run(intervalSeconds: number, deps: MainDeps): Promise<number> {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadTickConfig(deps.env);
  } catch (error) {
    deps.stderr(`ostromd run: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  let code = 0;
  const owned = openWorkers(deps);
  const controls = operatorControls(owned.store, owned.workers, deps.gh, config.repo);
  const watchdogHealth = { lastAttemptAt: null as string | null, lastSuccess: null as boolean | null, lastSuccessAt: null as string | null, error: null as string | null };
  const discovery = modelDiscovery(owned.store, deps.env, (message) => deps.stderr(`ostromd: ${message}`), deps.discoverModels);
  const api = localApi(owned.store, {
    refreshModels: () => discovery.refresh(),
    socketPath: defaultSocketPath(deps.env),
    watchdog: () => ({ ...watchdogHealth }),
    tickIntervalSeconds: intervalSeconds,
    control: {
      ...controls,
      extend: async (ticketId, increases) => {
        owned.store.extendTicketBudget(ticketId, increases);
        queueStatusCard(owned.store, ticketId);
        const assignment = owned.store.latestAssignment(ticketId);
        if (assignment?.state === "running" && owned.store.getTicket(ticketId).state === "open") owned.workers.wake(assignment.id);
      },
      preview: async () => renderMergeEligibilityPreview(owned.store, deps.gh, config.repo, config.mergePolicy),
    },
  });
  logRecovery(owned.workers.recover(), deps);
  // Record interruption and signal the SDK immediately; recovery resumes assignments next start.
  deps.stop.addEventListener("abort", () => owned.workers.stop(), { once: true });
  try {
    await api.start();
    void discovery.refresh();
    while (!deps.stop.aborted) {
      code = await tick({ ...deps, workers: owned.workers, store: owned.store, watchdogHealth });
      if (deps.stop.aborted) break;
      await deps.sleep(intervalSeconds * 1000, deps.stop);
    }
  } finally {
    await discovery.close();
    await api.close();
    if (!await owned.close(true)) {
      deps.stderr("ostromd stop: SDK cancellation did not settle within 5 seconds");
      code = 1;
    }
  }
  return code;
}

function makeWorkers(deps: MainDeps, store: Store): Workers {
  return new Workers({
    store,
    config: loadWorkerConfig(deps.env),
    router: loadRouterConfig(deps.env),
    runners: deps.runners ?? realRunners(deps.env),
    codexSessions: deps.codexSessions ?? codexSessionsDir(),
    ...(deps.addWorktree === undefined ? {} : { addWorktree: deps.addWorktree }),
    gh: deps.gh,
    repo: loadConfig(deps.env).repo,
    ...(deps.env["OSTROM_SEMON_URL"]?.trim() ? { semonUrl: deps.env["OSTROM_SEMON_URL"].trim() } : {}),
    threadContext: async (ticketId): Promise<ThreadContext | undefined> => {
      const thread = store.ticketContext(ticketId).thread;
      try {
        const item = await ghGet(deps.gh, `repos/${loadConfig(deps.env).repo}/issues/${thread.number}`) as { title?: unknown; body?: unknown } | null;
        const body = typeof item?.body === "string" ? item.body : "";
        const bodyExcerpt = excerptThreadBody(body);
        return {
          kind: thread.kind, number: thread.number, url: thread.url, title: typeof item?.title === "string" ? item.title : "",
          bodyExcerpt: bodyExcerpt.bodyExcerpt.slice(0, THREAD_BODY_EXCERPT_CHARS), bodyTruncated: bodyExcerpt.bodyTruncated,
        };
      } catch {
        return undefined;
      }
    },
    log: (line) => deps.stderr(`ostromd: ${line}`),
  });
}

/** A Workers on its own store connection, so its turns outlive the store a single pass opens. */
function openWorkers(deps: MainDeps) {
  const store = Store.open(loadConfig(deps.env).dbPath);
  const workers = makeWorkers(deps, store);
  return {
    store,
    workers,
    close: async (stopping = false): Promise<boolean> => {
      try {
        if (stopping) return await workers.shutdown();
        await workers.drain();
        return true;
      } finally {
        store.close();
      }
    },
  };
}

function realRunners(env: MainDeps["env"]): Record<"claude" | "codex", Runner> {
  const { claudeEnv, codex } = sessionConfig(env);
  return { claude: lazy(() => claudeRunner(claudeEnv)), codex: lazy(() => codexRunner(codex)) };
}

/** Builds an SDK runner on first use, so a harness that is never started is never constructed. */
function lazy(make: () => Runner): Runner {
  let runner: Runner | undefined;
  return {
    start: (options) => (runner ??= make()).start(options),
    resume: (options) => (runner ??= make()).resume(options),
  };
}

function logRecovery(pass: ReturnType<Workers["recover"]>, deps: MainDeps): void {
  if (pass.resumed.length + pass.abandoned.length === 0) return;
  deps.stderr(
    `ostromd recover: ${pass.resumed.length} resumed, ${pass.interrupted.length} interrupted, ` +
      `${pass.abandoned.length} never started`,
  );
}

/** Runs one command and returns its exit code. Anything that did not do its job is non-zero. */
export async function main(argv: readonly string[], deps: MainDeps = defaults): Promise<number> {
  const [requested, ...argvRest] = argv;
  const developer = requested === "dev";
  const [command, ...rest] = developer ? argvRest : [requested, ...argvRest];
  const ticketArg = rest[0];
  const valid =
    command === "dispatch"
      ? developer && rest.length === 1 && /^[1-9]\d*$/.test(ticketArg!)
      : command === "run"
        ? !developer && rest.length === 2 && rest[0] === "--interval" && /^[1-9]\d*$/.test(rest[1]!)
        : developer && (command === "poll" ||
            command === "send" ||
            command === "observe" ||
            command === "commands" ||
            command === "route" ||
            command === "watchdog" ||
            command === "merge" ||
            command === "route-candidates" ||
            command === "tick") &&
          rest.length === 0;
  if (!valid) {
    deps.stderr(USAGE.trimEnd());
    return 2;
  }
  if (!deps.appReady) {
    let auth: Awaited<ReturnType<typeof workerAuth>> | undefined;
    try {
      const config = loadAppConfig(deps.env);
      if (config) {
        const app = new GitHubApp(config, loadConfig(deps.env).repo);
        auth = await workerAuth(app, deps.env);
        return await main(argv, { ...deps, appReady: true, appBotId: auth.identity.id,
          env: auth.env, gh: githubRunner(() => app.token(), deps.env) });
      }
    } catch (error) {
      deps.stderr(`ostromd: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    } finally { await auth?.close(); }
  }
  if (command === "tick") return tick(deps);
  if (command === "run") return run(Number(rest[1]), deps);
  let store: Store | undefined;
  let own: Workers | undefined;
  try {
    const config = loadConfig(deps.env);
    store = deps.store ?? Store.open(config.dbPath);
    const openStore = store;
    // A one-shot command's Workers live until its turns finish; a run's are shared across ticks.
    const workers = () => deps.workers ?? (own ??= makeWorkers(deps, openStore));
    if (command === "dispatch") {
      const ticketId = Number(ticketArg);
      const dispatched = await workers().dispatch(ticketId);
      deps.stdout(JSON.stringify({ ticketId, ...dispatched }));
      return 0;
    }
    if (command === "observe") {
      const pass = await observe(store, deps.gh, config.repo);
      for (const observed of pass.observed) deps.stdout(JSON.stringify(observed));
      for (const failure of pass.failed) {
        deps.stderr(`ostromd observe: assignment ${failure.assignmentId} failed: ${failure.error}`);
      }
      deps.stderr(`ostromd observe: ${pass.observed.length} observed, ${pass.failed.length} failed`);
      return pass.failed.length === 0 ? 0 : 1;
    }
    if (command === "commands") {
      const pass = await routeCommands(store, workers(), deps.gh, config.repo, config.allowlist);
      for (const handled of pass.handled) deps.stdout(JSON.stringify(handled));
      for (const failure of pass.failed) {
        deps.stderr(`ostromd commands: trigger ${failure.triggerId} for ticket ${failure.ticketId} failed: ${failure.error}`);
      }
      deps.stderr(`ostromd commands: ${pass.handled.length} handled, ${pass.failed.length} failed`);
      return pass.failed.length === 0 ? 0 : 1;
    }
    if (command === "route") {
      const pass = routeFollowUps(store, workers(), config.allowlist);
      for (const queued of pass.queued) deps.stdout(JSON.stringify(queued));
      for (const failure of pass.failed) {
        deps.stderr(
          `ostromd route: trigger ${failure.triggerId} to ticket ${failure.ticketId} failed: ${failure.error}`,
        );
      }
      deps.stderr(`ostromd route: ${pass.queued.length} queued, ${pass.failed.length} failed`);
      return pass.failed.length === 0 ? 0 : 1;
    }
    if (command === "watchdog") {
      const { idleMinutes, disableSemonStalls } = loadWatchdogConfig(deps.env);
      const pass = await watchdog({
        store, semon: deps.semon, idleMinutes, disableSemonStalls,
        onBudgetPause: (assignmentId) => {
          workers().deliver(assignmentId, `budget-pause-${assignmentId}-${Date.now()}`,
            "The ticket budget has been reached. Push your work in progress, then stop and wait for Ostrom to resume you.", () => {});
        },
      });
      if (deps.watchdogHealth !== undefined && pass.failed.length > 0) deps.watchdogHealth.error = pass.failed[0]!.error.slice(0, 240);
      const ladder = await advanceStuckLadder(store, workers());
      for (const checked of pass.checked) deps.stdout(JSON.stringify(checked));
      for (const failure of pass.failed) deps.stderr(`ostromd watchdog: ${failure.what} failed: ${failure.error}`);
      const flagged = pass.checked.filter((checked) => checked.newEpisode).length;
      const stalled = pass.checked.filter((checked) => checked.stallId !== null).length;
      deps.stderr(
        `ostromd watchdog: ${pass.checked.length} checked, ${stalled} stalled, ${flagged} newly flagged, ` +
          `${ladder.recovered.length} recovering, ${ladder.published.length} public, ${pass.failed.length} failed`,
      );
      return pass.failed.length === 0 ? 0 : 1;
    }
    if (command === "merge") {
      const pass = await mergePass({ store, workers: workers(), gh: deps.gh, repo: config.repo, policy: config.mergePolicy,
        base: loadWorkerConfig(deps.env).base, allowSend: deps.mergeAllowed ?? true,
        log: (line) => deps.stderr(`ostromd merge: ${line}`),
        ...(deps.appBotId === undefined ? {} : { appBotId: deps.appBotId }),
        refreshBeforeSend: async () => {
          // The final evidence read follows fresh intake and controls. Any failure suppresses HTTP.
          await pollOnce({ store: openStore, gh: deps.gh, repo: config.repo, allowlist: config.allowlist,
            approvalRouter: { router: loadRouterConfig(deps.env), runners: deps.runners ?? realRunners(deps.env) } });
          const controls = await routeCommands(openStore, workers(), deps.gh, config.repo, config.allowlist);
          if (controls.failed.length > 0) throw new Error("final controls failed");
        },
      });
      for (const assignmentId of pass.merged) deps.stdout(JSON.stringify({ assignmentId, merged: true }));
      for (const waiting of pass.waiting) deps.stdout(JSON.stringify({ ...waiting, merged: false }));
      for (const failure of pass.failed) deps.stderr(`ostromd merge: assignment ${failure.assignmentId} failed: ${failure.error}`);
      deps.stderr(`ostromd merge: ${pass.merged.length} merged, ${pass.waiting.length} waiting, ${pass.reconciled.length} reconciled, ${pass.failed.length} failed`);
      return pass.failed.length === 0 ? 0 : 1;
    }
    if (command === "route-candidates") {
      const router = loadRouterConfig(deps.env);
      const pass = await routeCandidates({
        store,
        gh: deps.gh,
        repo: config.repo,
        workers: workers(),
        router,
        runners: deps.runners ?? realRunners(deps.env),
        budget: loadBudgetDefaults(deps.env),
        mergePolicy: config.mergePolicy,
      });
      if (pass.router !== null) deps.stdout(JSON.stringify({ type: "router", ...pass.router }));
      for (const decision of pass.decisions) deps.stdout(JSON.stringify({ type: "decision", ...decision }));
      for (const outcome of pass.outcomes) deps.stdout(JSON.stringify({ type: "outcome", ...outcome }));
      for (const stall of pass.stalls) deps.stdout(JSON.stringify({ type: "stall", ...stall }));
      for (const dispatched of pass.dispatched) deps.stdout(JSON.stringify({ type: "dispatch", ...dispatched }));
      for (const failure of pass.failed) deps.stderr(`ostromd route-candidates: ${failure.what} failed: ${failure.error}`);
      deps.stderr(
        `ostromd route-candidates: ${pass.decisions.length} decisions, ${pass.outcomes.length} outcome replies, ` +
          `${pass.stalls.length} stalls answered, ${pass.dispatched.length} dispatched, ${pass.failed.length} failed`,
      );
      return pass.failed.length === 0 ? 0 : 1;
    }
    if (command === "poll") {
      const result = await pollOnce({ store, gh: deps.gh, repo: config.repo, allowlist: config.allowlist,
        approvalRouter: { router: loadRouterConfig(deps.env), runners: deps.runners ?? realRunners(deps.env) } });
      for (const candidate of result.candidates) deps.stdout(JSON.stringify(candidate));
      deps.stderr(
        `ostromd poll: ${result.candidates.length} new, ${result.duplicates} already stored, ` +
          `${result.droppedOwn} own replies dropped, ${result.droppedNotAllowed} not on the allowlist`,
      );
      return 0;
    }
    const result = await sendDueReplies({ store, gh: deps.gh, repo: config.repo });
    for (const failure of result.failed) deps.stderr(`ostromd send: ${failure.id} failed: ${failure.error}`);
    deps.stderr(
      `ostromd send: ${result.sent.length} sent, ${result.found.length} already posted, ` +
        `${result.failed.length} failed`,
    );
    return result.failed.length === 0 ? 0 : 1;
  } catch (error) {
    deps.stderr(`ostromd ${command}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    try {
      await own?.drain();
    } finally {
      if (deps.store === undefined) store?.close();
    }
  }
}

if (import.meta.main) {
  const stop = new AbortController();
  // Bound the whole shutdown, including a tick or SDK subprocess that does not settle.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  if (process.argv[2] === "run") {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
      if (stop.signal.aborted) return;
      deadline = setTimeout(() => {
        console.error("ostromd stop: shutdown exceeded 10 seconds");
        process.exit(1);
      }, 10_000);
      stop.abort();
    });
  }
  process.exitCode = await main(process.argv.slice(2), { ...defaults, stop: stop.signal });
  clearTimeout(deadline);
  if (stop.signal.aborted) process.exit(process.exitCode);
}
