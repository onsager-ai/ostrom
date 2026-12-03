import type { Appearance, buildSettingsViewModel } from "../../../../src/mobile/view-models.ts";
import { Card, Chip, Label, Section, Segments } from "../components/ui";
import type { Palette } from "../theme";

const appearances = [{ value: "system", label: "System" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }] as const;

export function SettingsScreen({ model, colors, setAppearance, clearCache, signOut, busy }: {
  model: ReturnType<typeof buildSettingsViewModel>; colors: Palette; setAppearance: (theme: Appearance) => void;
  clearCache: () => void; signOut: () => void; busy: boolean;
}) {
  return <>
    <Section title="Appearance" subtitle={model.appearance.subtitle} colors={colors}>
      <Segments values={appearances} selected={model.appearance.value} onChange={setAppearance} colors={colors} />
    </Section>
    <Section title="Availability SLO" subtitle={model.availability.subtitle} colors={colors}>
      <Card colors={colors}>
        <Label colors={colors}>{model.availability.value}</Label>
        {model.availability.target !== null && <Label colors={colors} muted>{model.availability.target}% target · 30 days</Label>}
      </Card>
    </Section>
    <Section title="Build" subtitle={model.build.subtitle} colors={colors}>
      <Card colors={colors}>
        <Label colors={colors}>v{model.build.version}</Label>
        {model.build.server && <Label colors={colors} muted>Server {model.build.server}</Label>}
      </Card>
    </Section>
    <Section title="Account" subtitle={model.account.subtitle} colors={colors}>
      <Card colors={colors}>
        <Label colors={colors}>{model.account.status}</Label>
        <Chip label="Sign in with Cloudflare Access" disabled colors={colors} />
        <Chip label="Clear Cache" colors={colors} disabled={busy} onPress={clearCache} />
        <Chip label="Sign Out" colors={colors} disabled={busy} onPress={signOut} />
      </Card>
    </Section>
  </>;
}
