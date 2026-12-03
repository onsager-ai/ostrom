import { useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { buildLaneDetailViewModel, buildLanesViewModel } from "../../../../src/mobile/view-models.ts";
import { OfflineBanner } from "../components/OfflineBanner";
import { Card, Chip, Label, Section, Segments, styles } from "../components/ui";
import type { Palette } from "../theme";

type Lanes = ReturnType<typeof buildLanesViewModel>;
type LaneDetail = ReturnType<typeof buildLaneDetailViewModel>;
export type DetailState = { title: string; model?: LaneDetail; offline?: { savedAt: string | null }; message?: string };
const labels = { active: "Active", paused: "Paused", archived: "Archived" };

export function LanesScreen({ model, colors, openLane }: {
  model: Lanes; colors: Palette; openLane: (slug: string) => void;
}) {
  const [selected, setSelected] = useState<Lanes["statuses"][number]>("active");
  const rows = model.rows.filter(({ status }) => selected === status);
  return <>
    <Segments values={model.statuses.map((value) => ({ value, label: labels[value] }))}
      selected={selected} onChange={setSelected} colors={colors} />
    <Section title={`${labels[selected]} lanes`} subtitle={model.subtitle} colors={colors}>
      <Card colors={colors}>
        {rows.length === 0 && <Label colors={colors}>No {selected} lanes</Label>}
        {rows.map((row) => <Pressable key={row.slug} accessibilityRole="button" onPress={() => openLane(row.slug)}
          style={[styles.row, { borderBottomWidth: 1, borderBottomColor: colors.line }]}>
          <View style={[styles.dot, { backgroundColor: row.status === "active" ? colors.ok : colors.muted }]} />
          <View style={styles.grow}>
            <Label colors={colors}>{row.title}</Label>
            <Label colors={colors} muted>{row.goal}</Label>
            <Label colors={colors} muted>{row.subtitle}</Label>
          </View>
          <Label colors={colors} muted>›</Label>
        </Pressable>)}
      </Card>
    </Section>
  </>;
}

export function LaneSheet({ detail, colors, close }: { detail: DetailState; colors: Palette; close: () => void }) {
  const { model } = detail;
  return <Modal presentationStyle="pageSheet" animationType="slide" onRequestClose={close}>
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface }}>
      <ScrollView contentContainerStyle={{ padding: 18, gap: 12 }}>
        <View style={styles.row}>
          <View style={styles.grow}>
            <Text accessibilityRole="header" style={{ color: colors.ink, fontSize: 23, fontWeight: "700" }}>{detail.title}</Text>
            {model && <Label colors={colors} muted>{labels[model.status]} · {model.subtitle}</Label>}
          </View>
          <Chip label="Done" colors={colors} onPress={close} />
        </View>
        {detail.offline && <OfflineBanner savedAt={detail.offline.savedAt} colors={colors} />}
        {detail.message && <Label colors={colors} muted>{detail.message}</Label>}
        {model && [model.goal, model.results, model.prs, model.workers].map((row) =>
          <Section key={row.title} title={row.title} subtitle={row.subtitle} colors={colors}>
            <Card colors={colors}><Label colors={colors}>{row.value}</Label></Card>
          </Section>)}
      </ScrollView>
    </SafeAreaView>
  </Modal>;
}
