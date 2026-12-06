import type { SpendMethodShares, SpendMethodTokens } from "./types.ts";

const methods = ["exact", "proxy", "range"] as const;

export function spendMethodShares(tokens: SpendMethodTokens | null, unpricedTokens = 0): SpendMethodShares | null {
  if (tokens === null) return null;
  const categories = [...methods, "unpriced"] as const;
  const counts = { ...tokens, unpriced: unpricedTokens };
  const total = categories.reduce((sum, category) => sum + BigInt(counts[category]), 0n);
  if (total === 0n) return null;
  const shares = { exact: 0, proxy: 0, range: 0, unpriced: 0 };
  const remainders = categories.map((category) => {
    const scaled = BigInt(counts[category]) * 10_000n;
    shares[category] = Number(scaled / total);
    return { category, remainder: scaled % total };
  }).sort((a, b) => a.remainder > b.remainder ? -1 : a.remainder < b.remainder ? 1 : 0);
  const remaining = 10_000 - shares.exact - shares.proxy - shares.range - shares.unpriced;
  for (const { category } of remainders.slice(0, remaining)) shares[category]++;
  return { exact: shares.exact / 100, proxy: shares.proxy / 100, range: shares.range / 100,
    ...(unpricedTokens > 0 ? { unpriced: shares.unpriced / 100 } : {}) };
}
