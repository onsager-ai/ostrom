export function spendRollupPaused(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["OSTROM_SPEND_ROLLUP_PAUSED"] !== "0";
}

export function pausedRollupLabel(at?: string): string {
  return at ? `as of ${at}, rollup paused` : "rollup paused (no rollup recorded)";
}
