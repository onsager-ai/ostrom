import { SymbolView } from "expo-symbols";
import type { ComponentProps, ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { Palette } from "../theme";
import { minTarget, radius } from "../theme";

export type SymbolName = ComponentProps<typeof SymbolView>["name"];

export function Icon({ name, color }: { name: SymbolName; color: string }) {
  return <SymbolView name={name} size={20} tintColor={color} weight="medium" />;
}

export function Label({ children, colors, muted = false }: { children: ReactNode; colors: Palette; muted?: boolean }) {
  return <Text style={[styles.label, { color: muted ? colors.muted : colors.ink, fontWeight: muted ? "400" : "600" }]}>{children}</Text>;
}

export function Section({ title, subtitle, children, colors, more }: {
  title: string; subtitle: string; children: ReactNode; colors: Palette; more?: { label: string; press: () => void };
}) {
  return <View style={styles.section}>
    <View style={styles.sectionHeader}>
      <View style={styles.grow}>
        <Text accessibilityRole="header" style={[styles.label, { color: colors.ink }]}>{title}</Text>
        <Label colors={colors} muted>{subtitle}</Label>
      </View>
      {more && <Pressable accessibilityRole="button" onPress={more.press} hitSlop={8}><Label colors={colors}>{more.label}</Label></Pressable>}
    </View>
    {children}
  </View>;
}

export function Card({ colors, children }: { colors: Palette; children: ReactNode }) {
  return <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.cardBorder }]}>{children}</View>;
}

export function Chip({ label, colors, onPress, disabled = false, primary = false, quiet = false }: {
  label: string; colors: Palette; onPress?: () => void; disabled?: boolean; primary?: boolean; quiet?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={[styles.chip, { backgroundColor: primary ? colors.contrast : quiet ? "transparent" : colors.raised, opacity: disabled ? 0.55 : 1 }]}>
    <Text style={{ fontSize: 15, color: primary ? colors.onContrast : colors.ink, fontWeight: "600" }}>{label}</Text>
  </Pressable>;
}

export function Segments<T extends string>({ values, selected, onChange, colors }: {
  values: readonly { value: T; label: string; icon?: SymbolName }[]; selected: T;
  onChange: (value: T) => void; colors: Palette;
}) {
  return <View accessibilityRole="tablist" style={[styles.segmentTrack, { backgroundColor: colors.segmentTrack, borderColor: colors.glassLine }]}>
    {values.map(({ value, label, icon }) => {
      const active = value === selected;
      const color = active ? colors.ink : colors.muted;
      return <Pressable key={value} accessibilityRole="tab" accessibilityState={{ selected: active }}
        onPress={() => onChange(value)}
        style={[styles.segment, { backgroundColor: active ? colors.surface : "transparent" }]}>
        {icon && <Icon name={icon} color={color} />}
        <Text style={[styles.segmentLabel, { color, fontWeight: active ? "600" : "400" }]}>{label}</Text>
      </Pressable>;
    })}
  </View>;
}

export const styles = StyleSheet.create({
  grow: { flex: 1 },
  section: { gap: 6 },
  sectionHeader: { flexDirection: "row", alignItems: "center", paddingHorizontal: 4, gap: 8 },
  card: { borderRadius: radius.card, borderWidth: 1, padding: 12, gap: 8 },
  label: { fontSize: 15, lineHeight: 20, fontWeight: "600" },
  row: { flexDirection: "row", alignItems: "center", gap: 9, minHeight: minTarget, paddingVertical: 5 },
  linkRow: { minHeight: minTarget, justifyContent: "center" },
  dot: { width: 8, height: 8, borderRadius: 4 },
  chip: { minHeight: minTarget, justifyContent: "center", paddingVertical: 8, paddingHorizontal: 13, borderRadius: radius.pill },
  wraps: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  segmentTrack: { flexDirection: "row", borderWidth: 1, borderRadius: radius.pill, padding: 3, gap: 2 },
  segment: { flex: 1, minHeight: minTarget, justifyContent: "center", alignItems: "center", gap: 2, paddingVertical: 4, borderRadius: radius.pill },
  segmentLabel: { fontSize: 15, textAlign: "center" },
});
