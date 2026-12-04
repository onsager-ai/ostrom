const aliases: Readonly<Record<string, readonly string[]>> = {
  awb: ["agent-workbench"],
  crawlab: ["crawlab-pro", "crawlab-docs"],
  kirzner: ["marvinzhang.dev"],
};

export function repositoriesForLane(slug: string, explicitRepositories: readonly string[] = []): string[] {
  const names = new Set([slug.toLowerCase(), ...(aliases[slug.toLowerCase()] ?? []), ...explicitRepositories.map((repo) => repo.toLowerCase())]);
  return [...names];
}
