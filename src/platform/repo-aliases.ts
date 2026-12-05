export type RepoAliases = Readonly<Record<string, readonly string[]>>;

export function repositoriesForLane(slug: string, explicitRepositories: readonly string[] = [], aliases: RepoAliases = {}): string[] {
  const key = slug.toLowerCase();
  const configured = Object.hasOwn(aliases, key) ? aliases[key] : undefined;
  return [...new Set([key, ...(configured ?? []), ...explicitRepositories.map((repo) => repo.toLowerCase())])];
}

export function invertRepoAliases(aliases: RepoAliases = {}): Map<string, string> {
  return new Map(Object.entries(aliases).flatMap(([slug, names]) => names.map((name) => [name, slug] as const)));
}
