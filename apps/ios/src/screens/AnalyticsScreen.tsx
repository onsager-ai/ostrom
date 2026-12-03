import { useState } from "react";
import { Text, View } from "react-native";
import type { AnalyticsTab, buildAnalyticsViewModel } from "../../../../src/mobile/view-models.ts";
import { Card, Label, Section, Segments, styles } from "../components/ui";
import type { SymbolName } from "../components/ui";
import type { Palette } from "../theme";

const tabs: Record<AnalyticsTab, { label: string; icon: SymbolName }> = {
  spend: { label: "Spend", icon: "dollarsign.circle" },
  throughput: { label: "Throughput", icon: "arrow.up.right" },
  quality: { label: "Quality", icon: "checkmark.shield" },
  adoption: { label: "Adoption", icon: "person.2" },
};

export function AnalyticsScreen({ model, colors }: { model: ReturnType<typeof buildAnalyticsViewModel>; colors: Palette }) {
  const [tab, setTab] = useState<AnalyticsTab>("spend");
  return <>
    <Segments values={model.tabs.map((value) => ({ value, ...tabs[value] }))} selected={tab} onChange={setTab} colors={colors} />
    {model.sections[tab].map((card, index) => {
      const bars = card.bars ?? [];
      const max = Math.max(1, ...bars.map(({ value }) => value ?? 0));
      return <Section key={`${index}:${card.title}`} title={card.title} subtitle={card.subtitle} colors={colors}>
        <Card colors={colors}>
          {card.metrics.length === 0 && <Label colors={colors}>No data available</Label>}
          {card.metrics.map(({ label, value }, metricIndex) =>
            tab === "spend" && index === 0 && metricIndex === 0 ? <View key={label}>
              <Label colors={colors} muted>{label}</Label>
              <Text style={{ fontSize: 32, color: colors.ink, fontWeight: "700" }}>{value}</Text>
            </View> : <View key={label} style={[styles.row, { borderTopWidth: 1, borderTopColor: colors.line }]}>
              <View style={styles.grow}><Label colors={colors} muted>{label}</Label></View>
              <Label colors={colors}>{value}</Label>
            </View>)}
          {bars.some(({ value }) => value !== null) && <View accessible
            accessibilityLabel={bars.map(({ label, value }) => `${label}, ${value == null ? "unavailable" : `$${value.toFixed(2)}`}`).join(". ")}
            style={{ flexDirection: "row", alignItems: "flex-end", gap: 6 }}>
            {bars.map(({ label, value }, i) => <View key={`${i}:${label}`} style={{ flex: 1, alignItems: "center", gap: 4 }}>
              <View style={{ alignSelf: "stretch", height: value == null ? 0 : 96 * value / max,
                backgroundColor: colors.seriesBlue, borderTopLeftRadius: 5, borderTopRightRadius: 5 }} />
              <Text numberOfLines={1} style={{ fontSize: 15, color: colors.muted }}>{label}</Text>
            </View>)}
          </View>}
        </Card>
      </Section>;
    })}
  </>;
}
