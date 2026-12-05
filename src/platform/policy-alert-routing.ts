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
