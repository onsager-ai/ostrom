import { Text, View } from "react-native";
import { formatOfflineBanner } from "../../../../src/mobile/offline-cache.ts";
import type { Palette } from "../theme";

export function OfflineBanner({ savedAt, colors }: { savedAt: string | null; colors: Palette }) {
  return <View accessibilityRole="alert" style={{ backgroundColor: colors.amberWash, borderRadius: 12, padding: 10 }}>
    <Text style={{ color: colors.amber, fontSize: 15, fontWeight: "600" }}>{formatOfflineBanner(savedAt)}</Text>
  </View>;
}
