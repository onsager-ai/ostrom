import type { Agent, T3HostState } from "./types.ts";

export const privateTextPatterns = [
  /\b(?:bearer\s+|(?:token|secret)\s*[:=]\s*)\S+|\b(?:gh[pousr]_|sk-|github_pat_)[\w-]+|\b[0-9]{5,}:[A-Za-z0-9_-]{20,}/gi,
  /\b[A-Za-z0-9_-]{32,}\b|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>]+|(?:[\w.+-]+@)?(?:[\w-]+\.)+[a-z]{2,}\b|(?:[\w~.-]*\/)+[\w./-]+|\b(?:\d{1,3}\.){3}\d{1,3}\b/gi,
];

export function mentionsPrivateIdentifier(value: string, identifiers: Iterable<string>): boolean {
  const lower = value.toLowerCase();
  for (const identifier of identifiers) {
    if (identifier.length > 1 && lower.includes(identifier.toLowerCase())) return true;
  }
  return false;
}

export function containsPrivateStatusText(value: string, identifiers: Iterable<string>): boolean {
  return mentionsPrivateIdentifier(value, identifiers)
    || privateTextPatterns.some((pattern) => value.search(pattern) !== -1);
}

export function privateHostAgentIdentifiers(hosts: readonly T3HostState[], agents: readonly Agent[]): string[] {
  const identifiers: string[] = [];
  for (const host of hosts) {
    identifiers.push(...[host.hostId, host.label, host.mcpUrl, host.webUrl, host.originNamespace, host.environmentId,
      URL.parse(host.mcpUrl)?.hostname, URL.parse(host.webUrl ?? "")?.hostname].filter((value): value is string => !!value));
  }
  for (const agent of agents) identifiers.push(agent.label, agent.id, agent.externalRef);
  return identifiers;
}
