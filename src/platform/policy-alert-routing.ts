import type { PolicyEvent } from "./types.ts";

// Chief PM triage alerts measure a counter lag, not stopped work, so they never page the owner.
export function isChiefPmTriageAlert(event: Pick<PolicyEvent, "ruleCode" | "detail">): boolean {
  const { detail } = event;
  const fields = detail !== null && typeof detail === "object" && !Array.isArray(detail) ? detail : {};
  return event.ruleCode === "goal_drift" || event.ruleCode === "goal_stale" || event.ruleCode === "goal_exceeded_unclosed"
    || event.ruleCode === "goal_duplicate_open" || fields.routeTo === "chief_pm";
}

export function isLaneManagerAlert(event: Pick<PolicyEvent, "ruleCode" | "detail">): boolean {
  const { detail } = event;
  const fields = detail !== null && typeof detail === "object" && !Array.isArray(detail) ? detail : {};
  return event.ruleCode === "pr_green_ci" || fields.routeTo === "lane_manager";
}

export function isDigestReminderAlert(event: Pick<PolicyEvent, "ruleCode" | "detail">): boolean {
  const { detail } = event;
  const fields = detail !== null && typeof detail === "object" && !Array.isArray(detail) ? detail : {};
  return event.ruleCode === "digest_reminder" || fields.routeTo === "digest_reminder";
}

export function isOwnerPageAlert(event: Pick<PolicyEvent, "ruleCode" | "detail">): boolean {
  const { detail } = event;
  const fields = detail !== null && typeof detail === "object" && !Array.isArray(detail) ? detail : {};
  return !isChiefPmTriageAlert(event) && !isLaneManagerAlert(event) && !isDigestReminderAlert(event) && fields.ownerPage !== false;
}

const policyTitles: Readonly<Record<string, string>> = {
  authority_routing: "Decision sent to the wrong approver",
  two_failure_stop: "Repeated failures detected",
  budget_cap: "Spending reached its limit",
  budget_warning: "Spending is nearing its limit",
  decision_delivery_failed: "A decision could not be delivered",
  host_limits: "A host reached its resource limit",
  registered_automation_only: "Unregistered automation detected",
  host_disconnected: "A host disconnected",
  host_auth_expired: "A host needs to sign in again",
};

export function policyIncidentTitle(event: Pick<PolicyEvent, "ruleCode">): string {
  return Object.hasOwn(policyTitles, event.ruleCode) ? policyTitles[event.ruleCode]! : "A policy incident was reported";
}
