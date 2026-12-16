import type { SemonSubscriptions } from "./semon-api.ts";
import type { SemonSpendClient } from "./semon-spend-client.ts";

export const subscriptionsPath = "/v1/subscriptions";
export const pendingSubscriptionProjection = "Subscription quota and burn are pending Semon’s first verified projection.";

type Quota = SemonSubscriptions["subscriptions"][number]["quotas"][number];

function currentQuota(quota: Quota, evaluatedAt: number) {
  const reset = quota.reset_at === null ? NaN : Date.parse(quota.reset_at);
  const observed = quota.observation.observed_at === null ? NaN : Date.parse(quota.observation.observed_at);
  let reason: Quota["current_unknown_reason"] | "provider_observation_time_unavailable" = quota.current_unknown_reason;
  if (reason === null) {
    if (quota.reset_at === null) reason = "quota_reset_missing";
    else if (!Number.isFinite(reset) || reset <= 0) reason = "quota_reset_invalid";
    else if (reset <= evaluatedAt) reason = "quota_reset_elapsed";
    else if (!Number.isFinite(observed)) reason = "provider_observation_time_unavailable";
    else if (observed > evaluatedAt) reason = "observation_in_future";
    else if (quota.observation.stale !== false || evaluatedAt - observed > 3_600_000) reason = "provider_reading_stale";
  }
  return {
    ...quota,
    reset_at: reason === "quota_reset_invalid" ? null : quota.reset_at,
    current_unknown_reason: reason,
    used: reason === null ? quota.used : null,
    remaining: reason === null ? quota.remaining : null,
    observed_burn_per_hour: reason === null ? quota.observed_burn_per_hour : null,
    burn_lookback_seconds: reason === null ? quota.burn_lookback_seconds : null,
    time_to_exhaustion_seconds: reason === null ? quota.time_to_exhaustion_seconds : null,
  };
}

export async function readSubscriptions(client: Pick<SemonSpendClient, "readSubscriptions"> | undefined) {
  const result = await client?.readSubscriptions();
  if (result?.status !== "ok") {
    const reason = result?.status === "unavailable"
      ? "Semon subscription projection is unavailable."
      : "Semon subscription read transport is unconfigured.";
    return { status: "unavailable", reason, plans: [] } as const;
  }
  const { evaluated_at, spend_snapshot, gateway_overlay, billing, subscriptions } = result.report;
  const evaluatedAt = Date.parse(evaluated_at);
  return {
    status: "observed", reason: null, evaluated_at, spend_snapshot, billing,
    plans: subscriptions.map((plan) => ({
      ...plan, quotas: plan.quotas.map((quota) => currentQuota(quota, evaluatedAt)),
    })),
    gateway_overlay: {
      ...gateway_overlay,
      unassigned_quotas: gateway_overlay.unassigned_quotas.map((quota) => ({
        ...quota, used: null, remaining: null, limit: null, observed_burn_per_hour: null,
        burn_lookback_seconds: null, time_to_exhaustion_seconds: null,
      })),
    },
  } as const;
}

const freshness = (stale: boolean | null) => stale === null ? "freshness unknown" : stale ? "stale" : "fresh";
const withReason = (label: string, reason: string | null) => reason === null ? label : `${label} (${reason})`;
const observedUsage = (used: number | null, unit: "percent" | "credits") =>
  used === null ? "" : ` · observed usage ${used}${unit === "percent" ? "%" : " credits"}`;

export function subscriptionsText(result: Awaited<ReturnType<typeof readSubscriptions>>) {
  if (result.status === "unavailable") return result.reason;
  const { spend_snapshot: snapshot, gateway_overlay: gateway, plans } = result;
  return [
    `Semon spend cutoff ${snapshot.as_of} · ${freshness(snapshot.stale)}`,
    ...plans.flatMap((plan) => [
      `${plan.plan_label} · ${plan.plan_id} · ${withReason("lane usage unassigned", plan.lane_unknown_reason)}`,
      ...(plan.quota_unknown_reason === null ? [] : [`  ${withReason("Quota unknown", plan.quota_unknown_reason)}`]),
      ...plan.quotas.map((quota) => {
        const { observation } = quota;
        const current = quota.remaining === null ? "remaining unknown" : `${quota.remaining}% remaining`;
        const burn = quota.observed_burn_per_hour === null ? withReason("quota burn unknown", quota.burn_unknown_reason)
          : `${quota.observed_burn_per_hour}% burned per hour`;
        return `  ${quota.label} · ${quota.bucket_id} · ${quota.window} · ${withReason(current, quota.current_unknown_reason)}`
          + ` · reset ${quota.reset_at ?? "unknown"} · ${observation.source} observed ${observation.observed_at ?? "unknown"}`
          + observedUsage(observation.used, quota.unit) + ` · ${freshness(observation.stale)} · ${burn}`;
      }),
    ]),
    `Gateway cache fetched ${gateway.fetched_at ?? "unknown"} · ${withReason(freshness(gateway.stale), gateway.unknown_reason)}`,
    ...gateway.unassigned_quotas.map((quota) =>
      `  ${quota.label} · ${quota.observation.source} · ${withReason("lane usage unassigned", quota.assignment_unknown_reason)}`
      + ` · ${withReason("window unknown", quota.window_unknown_reason)} · ${withReason("remaining unknown", quota.current_unknown_reason)}`
      + observedUsage(quota.observation.used, quota.unit) + ` · ${withReason("quota burn unknown", quota.burn_unknown_reason)}`),
  ].join("\n");
}
