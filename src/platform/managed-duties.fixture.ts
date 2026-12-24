import { DatabaseSync } from "node:sqlite";
import { dutyHandler } from "./managed-duties-http.ts";
import { managedDuties, observations, type DutyContext, type DutyEvaluator, type DutyPrincipal } from "./managed-duties.ts";

export const at = (time: string) => "2030-01-02T" + time + ":00Z";
export const exampleScope = "example";

export function exampleDuties(evaluate: DutyEvaluator, database = ":memory:") {
  const db = new DatabaseSync(database);
  const clock = { now: at("10:00") };
  const fresh = { open: true, held: false, assignmentCurrent: true };
  const late = { ...fresh, dueAt: at("11:00") };
  const context: DutyContext = {
    coordinators: ["desk"],
    targets: [{ id: "north", online: true }, { id: "south", online: true }],
    objectives: [
      { id: "A", ...late }, { id: "B", ...late, held: true }, { id: "C", ...late, open: false },
      { id: "D", ...fresh, dueAt: at("13:00") }, { id: "E", ...fresh },
      { id: "F", ...late, assignmentCurrent: false }, { id: "G", ...late, assignmentCurrent: false },
    ],
  };
  const principals = {
    edit: { scope: exampleScope, role: "editor", actor: "editor" },
    approve: { scope: exampleScope, role: "approver", actor: "approver" },
    read: { scope: exampleScope, role: "reader", actor: "reader" },
    other: { scope: "other", role: "editor", actor: "editor" },
    north: { scope: exampleScope, role: "target", actor: "client-1", target: "north" },
    south: { scope: exampleScope, role: "target", actor: "client-2", target: "south" },
  } satisfies Record<string, DutyPrincipal>;
  // Test-only identities supplied by the harness. No network or token fallback.
  const service = managedDuties(db, exampleScope, () => context, evaluate, () => new Date(clock.now));
  const request = (who: keyof typeof principals | null, path: string, body?: unknown) => {
    const handler = dutyHandler(service, () => who && principals[who]);
    return handler(new Request("https://example.invalid" + path, body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
  };
  const api = (who: keyof typeof principals | null, action: string, body?: unknown) =>
    request(who, "/v1/duties/" + action, body);
  const input = (publication: unknown) => ({
    scope: exampleScope, role: "coordinator", sources: { objectives: ["open", "overdue"] },
    publication, observations: observations(context, clock.now), now: clock.now,
  });
  return { api, service, principals, request, context, clock, input, close: () => db.close() };
}
