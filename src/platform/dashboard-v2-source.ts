import { readFile } from "node:fs/promises";

const panelSlots = [
  ["decisions", "/* @dashboard-panel:decisions */"],
  ["control", "/* @dashboard-panel:control */"],
] as const;

export function composeDashboardV2(
  template: string,
  panels: Readonly<Record<(typeof panelSlots)[number][0], string>>,
): string {
  return panelSlots.reduce((source, [name, slot]) => {
    if (source.split(slot).length !== 2) throw new Error(`Dashboard HTML must contain exactly one ${name} panel slot`);
    return source.replace(slot, () => panels[name]);
  }, template);
}

export async function loadDashboardV2(): Promise<string> {
  const [template, decisions, control] = await Promise.all([
    readFile(new URL("./dashboard-v2.html", import.meta.url), "utf8"),
    readFile(new URL("./dashboard-panels/decisions.js", import.meta.url), "utf8"),
    readFile(new URL("./dashboard-panels/control.js", import.meta.url), "utf8"),
  ]);
  return composeDashboardV2(template, { decisions, control });
}
