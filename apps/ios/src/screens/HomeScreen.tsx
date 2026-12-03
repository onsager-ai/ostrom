import { useState } from "react";
import { Alert, Linking, Pressable, Text, View } from "react-native";
import type { buildHomeViewModel } from "../../../../src/mobile/view-models.ts";
import { Card, Chip, Label, Section, styles } from "../components/ui";
import type { Palette } from "../theme";

export function HomeScreen({ model, colors, openLane }: {
  model: ReturnType<typeof buildHomeViewModel>; colors: Palette; openLane: (slug: string) => void;
}) {
  const [allDecisions, setAllDecisions] = useState(false);
  const [allLanes, setAllLanes] = useState(false);
  const { attention, pulse, factory } = model;
  return <>
    <Section title="Needs Attention" subtitle={attention.subtitle} colors={colors}
      {...(attention.cards.length > 2 ? { more: { label: allDecisions ? "Less" : "More", press: () => setAllDecisions(!allDecisions) } } : {})}>
      {attention.cards.length === 0 && <Card colors={colors}><Label colors={colors}>No pending decisions</Label></Card>}
      {(allDecisions ? attention.cards : attention.cards.slice(0, 2)).map((decision) => <Card key={decision.id} colors={colors}>
        <Label colors={colors}>{decision.title}</Label>
        <Label colors={colors} muted>{decision.lane}</Label>
        <Text style={{ color: colors.ink, fontSize: 15, lineHeight: 21 }}>{decision.recommendation}</Text>
        {decision.evidence.map(({ label, url }, index) =>
          <Pressable key={`${index}:${url}`} accessibilityRole="link" style={{ minHeight: 44, justifyContent: "center" }}
            onPress={() => { void Linking.openURL(url).catch(() => Alert.alert("Could not open this link")); }}>
            <Text style={{ color: colors.ink, fontSize: 15, textDecorationLine: "underline" }}>{label}</Text>
          </Pressable>)}
        <View style={{ gap: 4, alignItems: "flex-start" }}>
          {decision.options.map((option, index) => <View key={`${index}:${option.label}`} style={{ gap: 2 }}>
            <Chip label={option.recommended ? `${option.label} · Recommended` : option.label}
              primary={option.recommended || option.kind === "approve"} disabled colors={colors} />
            {option.detail && <Label colors={colors} muted>{option.detail}</Label>}
          </View>)}
        </View>
        <View style={styles.wraps}>
          <Chip disabled label={decision.reply} colors={colors} />
          <Chip disabled quiet label={decision.defer} colors={colors} />
        </View>
        <Label colors={colors} muted>{decision.subtitle}</Label>
      </Card>)}
    </Section>
    <Section title="Pulse" subtitle={pulse.subtitle} colors={colors}
      {...(pulse.rows.length > 4 ? { more: { label: allLanes ? "Less" : "More", press: () => setAllLanes(!allLanes) } } : {})}>
      <Card colors={colors}>
        {pulse.rows.length === 0 && <Label colors={colors}>No active lanes</Label>}
        {(allLanes ? pulse.rows : pulse.rows.slice(0, 4)).map((row) =>
          <Pressable key={row.slug} accessibilityRole="button" onPress={() => openLane(row.slug)} style={styles.row}>
            <View style={[styles.dot, { backgroundColor: colors.ok }]} />
            <View style={styles.grow}>
              <Label colors={colors}>{row.title}</Label>
              <Label colors={colors} muted>{row.goal}</Label>
              <Label colors={colors} muted>{row.subtitle}</Label>
            </View>
            <Label colors={colors} muted>›</Label>
          </Pressable>)}
      </Card>
    </Section>
    <Section title="Factory" subtitle={factory.subtitle} colors={colors}>
      <Card colors={colors}><Label colors={colors}>{factory.total ? `${factory.available}/${factory.total} hosts available` : "No hosts reported"}</Label></Card>
    </Section>
  </>;
}
