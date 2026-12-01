import type { PilotAttemptReport, PilotMessage } from "./types.ts";

export const pilotHost = "fixture-host";
export const pilotSha = "a".repeat(40);

export function pilotReport(overrides: Partial<PilotAttemptReport> = {}): PilotAttemptReport {
  return { hostId: pilotHost, available: true, confirmed: [], provisional: [], unjoined: [], ...overrides };
}

export function pilotAttemptFixture(n: number, at: string, overrides: Partial<PilotAttemptReport["confirmed"][number]["fields"]> = {}) {
  const message = (kind: string, threadId: string, provider: PilotMessage["provider"]): PilotMessage =>
    ({ messageId: `${kind}-${n}`, threadId, runId: `run-${kind}-${n}`, provider, at });
  const child = `child-${n}`;
  return {
    fields: {
      attemptId: `123e4567-e89b-42d3-a456-${String(n).padStart(12, "0")}`, attemptN: 1,
      jobKind: "repo-change", tier: "luna", outcome: "accepted", failureReason: null, verdict: "pass", headSha: pilotSha,
      ...overrides,
    },
    dispatch: message("dispatch", child, "codex"), handback: message("handback", `manager-${n}`, "claude"),
    review: null, earlyStop: null,
  } satisfies PilotAttemptReport["confirmed"][number];
}
