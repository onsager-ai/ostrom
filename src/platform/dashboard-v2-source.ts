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
