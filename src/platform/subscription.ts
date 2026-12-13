export const subscriptionsPath = "/v1/subscriptions";
export const pendingSubscriptionProjection = "Subscription quota and burn are pending Semon’s first verified projection.";

// Internal presentation input. An upstream adapter must validate and normalize Semon's data.
type QuotaReading = { unit: string; remaining: number; windowStart: string; resetAt: string; observedAt: string };
type SubscriptionWindow = {
  provider: string;
  safeLabel: string;
  window: string;
  unit: string;
  current: QuotaReading | null;
  previous: QuotaReading | null;
  freshness: { status: "fresh" | "stale" | "unknown"; reason: string | null };
  lanes: readonly string[];
};

function quotaBurn(current: QuotaReading | null, previous: QuotaReading | null) {
  if (current === null || previous === null || current.windowStart !== previous.windowStart
    || current.resetAt !== previous.resetAt || current.unit !== previous.unit
    || current.remaining > previous.remaining) return null;
  const from = Date.parse(previous.observedAt);
  const to = Date.parse(current.observedAt);
  if (!(Date.parse(current.windowStart) <= from && from < to && to < Date.parse(current.resetAt))) return null;
  return { amount: previous.remaining - current.remaining, from: previous.observedAt, to: current.observedAt };
}

export function subscriptionView(windows: readonly SubscriptionWindow[]) {
  const plans = windows.map(({ provider, safeLabel, window, unit, current, previous, freshness, lanes }) => ({
    provider, label: safeLabel, window, unit, lanes,
    remaining: current?.remaining ?? null, resetAt: current?.resetAt ?? null, observedAt: current?.observedAt ?? null,
    freshness, burn: freshness.status === "fresh" ? quotaBurn(current, previous) : null,
  }));
  return plans.length === 0
    ? { status: "unavailable", reason: pendingSubscriptionProjection, plans } as const
    : { status: "observed", reason: null, plans } as const;
}

export function subscriptionsText({ reason, plans }: ReturnType<typeof subscriptionView>) {
  if (reason !== null) return reason;
  return plans.map(({ provider, label, window, unit, remaining, resetAt, observedAt, freshness, burn, lanes }) =>
    `${provider} · ${label} · ${window} · ${remaining === null ? "remaining unknown" : `${remaining} ${unit} remaining`}`
    + ` · reset ${resetAt ?? "unknown"} · observed ${observedAt ?? "unknown"} · ${freshness.status}`
    + (freshness.reason === null ? "" : ` (${freshness.reason})`)
    + (burn === null ? " · quota burn unknown" : ` · ${burn.amount} ${unit} burned from ${burn.from} to ${burn.to}`)
    + ` · lanes ${lanes.join(", ") || "unknown"}`,
  ).join("\n");
}
