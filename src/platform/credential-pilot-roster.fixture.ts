import type { CredentialPilot, PilotSession } from "./credential-pilot.ts";
import { t3AgentId } from "./store.ts";

export const session = (threadId: string): PilotSession => ({ host: "fixture-host", environmentId: "fixture-env", threadId });
export const a = session("fixture-a"), b = session("fixture-b");
export const status = { kind: "status", summary: "Updated the synthetic fixture", idempotency_key: "op_42" };

export function observe(pilot: CredentialPilot, slug: string, s: PilotSession, role: "manager" | "worker" = "manager") {
  const { host, environmentId, threadId } = s;
  const lane = pilot.roster.getLaneBySlug(slug)!;
  pilot.roster.upsertAgent({
    id: t3AgentId(host, environmentId, threadId), hostId: host, role, connectorKind: "t3", laneId: lane.id,
    externalRef: environmentId + "/" + threadId, label: lane.name, status: "idle", lastSeenAt: "2025-01-01T00:00:00.000Z",
  });
}

export function seedManagers(pilot: CredentialPilot) {
  for (const s of [a, b]) {
    pilot.roster.setLaneRoster(s.threadId, { name: s.threadId, ownerHost: s.host,
      ownerEnvId: s.environmentId, ownerThreadId: s.threadId });
    observe(pilot, s.threadId, s);
  }
}
