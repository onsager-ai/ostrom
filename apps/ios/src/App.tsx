import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StatusBar, StyleSheet, Text, View, useColorScheme } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { createMobileClient, loadWithCache } from "../../../src/mobile/api-client.ts";
import { clearSnapshots, signOut } from "../../../src/mobile/offline-cache.ts";
import type { CacheResult, SecretStore } from "../../../src/mobile/offline-cache.ts";
import { buildAnalyticsViewModel, buildHomeViewModel, buildLaneDetailViewModel, buildLanesViewModel, buildSettingsViewModel } from "../../../src/mobile/view-models.ts";
import type { Appearance, DashboardSnapshot } from "../../../src/mobile/view-models.ts";
import { OfflineBanner } from "./components/OfflineBanner";
import { Icon, Label } from "./components/ui";
import type { SymbolName } from "./components/ui";
import { makeDemo } from "./demo";
import { AnalyticsScreen } from "./screens/AnalyticsScreen";
import { HomeScreen } from "./screens/HomeScreen";
import { LaneSheet, LanesScreen } from "./screens/LanesScreen";
import type { DetailState } from "./screens/LanesScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { palette, radius } from "./theme";

const tabs = ["Home", "Lanes", "Analytics", "Settings"] as const;
type Tab = typeof tabs[number];
const icons: Record<Tab, SymbolName> = { Home: "house", Lanes: "line.3.horizontal", Analytics: "chart.bar", Settings: "gearshape" };
const previewUrl = process.env.EXPO_PUBLIC_OSTROM_URL?.trim();
const accountId = previewUrl ? `preview:${previewUrl}` : "demo";
const secretStore: SecretStore = {
  clear: (id) => SecureStore.deleteItemAsync(`ostrom.v1.${Array.from(id, (ch) => ch.codePointAt(0)?.toString(16)).join("-")}`),
};
const emptySnapshot: DashboardSnapshot = { lanes: [], goals: [], decisions: [], factory: null, spend: null, health: null, adoption: null };

function previewClient() {
  if (!previewUrl) throw new Error("Preview API has no origin.");
  return createMobileClient({ baseUrl: previewUrl, fetchImpl: fetch, getAuthHeaders: () => ({}) });
}

function loadDashboard(): Promise<CacheResult<DashboardSnapshot>> {
  const client = previewClient();
  return loadWithCache({
    store: AsyncStorage, accountId, resource: "dashboard",
    load: async (): Promise<DashboardSnapshot> => {
      const [decisions, lanes, goals, factory, spend, health, adoption] = await Promise.all([
        client.getDecisions(), client.getLanes(), client.getGoals(), client.getFactory("7d"),
        client.getSpendSummary(), client.getHealthSummary(), client.getAdoption(),
      ]);
      return {
        decisions, lanes, goals, factory, spend, adoption,
        health: { generatedAt: health.generatedAt, availability: health.availability, build: health.build,
          hosts: health.hosts.map(({ connectionState }) => ({ connectionState })) },
      };
    },
  });
}

function Dashboard() {
  const systemTheme = useColorScheme();
  const [appearance, setAppearance] = useState<Appearance>("system");
  const colors = palette[appearance === "system" ? systemTheme ?? "light" : appearance];
  const [tab, setTab] = useState<Tab>("Home");
  const [demo] = useState(() => {
    const now = new Date();
    return { data: makeDemo(now), savedAt: now.toISOString(), offline: false };
  });
  const [result, setResult] = useState<CacheResult<DashboardSnapshot> | null>(previewUrl ? null : demo);
  const [busy, setBusy] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const operation = useRef(false);
  const detailRequest = useRef(0);

  async function refresh(): Promise<void> {
    if (!previewUrl || operation.current || signedOut) return;
    operation.current = true;
    setBusy(true);
    setMessage(null);
    try {
      setResult(await loadDashboard());
    } catch {
      setResult(null);
      setMessage("Could not load the Ostrom preview.");
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  const snapshot = result?.data ?? emptySnapshot;
  const context = {
    now: Date.now(), savedAt: result?.savedAt ?? null,
    source: result?.offline ? "cache" as const : previewUrl ? "live" as const : "demo" as const,
  };

  async function openLane(slug: string): Promise<void> {
    const lane = snapshot.lanes.find((entry) => entry.slug === slug);
    if (!lane || operation.current) return;
    const request = ++detailRequest.current;
    const goal = snapshot.goals.find(({ laneId }) => laneId === lane.id) ?? null;
    if (!previewUrl) {
      setDetail({ title: lane.name, model: buildLaneDetailViewModel({ ...lane, goal },
        { currentWeekGoal: goal, prs: [], activeRuns: [] }, context) });
      return;
    }

    operation.current = true;
    setBusy(true);
    setDetail({ title: lane.name, message: "Loading lane…" });
    try {
      const client = previewClient();
      const read = await loadWithCache({
        accountId, resource: `lanes/${slug}`, store: AsyncStorage, load: async () => {
          const [record, activity] = await Promise.all([client.getLaneDetail(slug), client.getLaneActivity(slug)]);
          return { record, currentWeekGoal: activity.currentWeekGoal, prs: activity.prs, activeRuns: activity.activeRuns };
        },
      });
      if (request !== detailRequest.current) return;
      const offline = read.offline ? { offline: { savedAt: read.savedAt } } : {};
      setDetail(read.data === null ? { title: lane.name, ...offline,
        model: buildLaneDetailViewModel({ ...lane, goal }, null, context) }
        : { title: lane.name, ...offline, model: buildLaneDetailViewModel(read.data.record, read.data,
          { ...context, savedAt: read.savedAt, source: read.offline ? "cache" : "live" }) });
    } catch {
      if (request === detailRequest.current) setDetail({ title: lane.name, message: "Could not load lane details." });
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }

  async function wipe(endSession: boolean): Promise<void> {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    try {
      if (endSession) {
        await signOut(accountId, AsyncStorage, secretStore);
        setResult(null);
        setSignedOut(true);
        setMessage(null);
      } else {
        await clearSnapshots(accountId, AsyncStorage);
        if (result?.offline) setResult({ data: null, savedAt: null, offline: true });
      }
      Alert.alert(endSession ? "Signed out" : "Cache cleared");
    } catch {
      Alert.alert(endSession ? "Could not sign out" : "Could not clear cache");
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }

  const dark = colors === palette.dark;
  return <SafeAreaView style={[styles.safe, { backgroundColor: colors.canvas }]}>
    <StatusBar barStyle={dark ? "light-content" : "dark-content"} />
    <View style={[styles.header, { backgroundColor: colors.headerGlass }]}>
      <View style={styles.brand} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {brandMarks.map(({ left, top, width, height }) =>
          <View key={`${left}:${top}`} style={{ position: "absolute", left, top, width, height, backgroundColor: colors.ink }} />)}
      </View>
      <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{tab}</Text>
      {result?.data != null && !previewUrl && <Label colors={colors} muted>Demo data</Label>}
    </View>
    <ScrollView key={tab} contentContainerStyle={styles.content}
      refreshControl={previewUrl && !signedOut && tab !== "Settings"
        ? <RefreshControl refreshing={busy && detail === null} onRefresh={() => { void refresh(); }} tintColor={colors.muted} /> : undefined}>
      <Label colors={colors} muted>Read-only preview — sign-in pending</Label>
      {result?.offline && <OfflineBanner savedAt={result.savedAt} colors={colors} />}
      {message && <Label colors={colors} muted>{message}</Label>}
      {signedOut && <Label colors={colors} muted>Signed out of this preview</Label>}
      {busy && result === null && !signedOut && <ActivityIndicator color={colors.muted} />}
      {tab === "Home" && <HomeScreen model={buildHomeViewModel(snapshot, context)} colors={colors} openLane={(slug) => { void openLane(slug); }} />}
      {tab === "Lanes" && <LanesScreen model={buildLanesViewModel(snapshot, context)} colors={colors} openLane={(slug) => { void openLane(slug); }} />}
      {tab === "Analytics" && <AnalyticsScreen model={buildAnalyticsViewModel(snapshot, context)} colors={colors} />}
      {tab === "Settings" && <SettingsScreen model={buildSettingsViewModel(appearance, snapshot.health, context)} colors={colors}
        setAppearance={setAppearance} clearCache={() => { void wipe(false); }} signOut={() => { void wipe(true); }} busy={busy} />}
    </ScrollView>
    <View accessibilityRole="tablist" style={[styles.nav, { backgroundColor: colors.navGlass, borderColor: colors.glassLine, shadowColor: colors.shadowColor }]}>
      {tabs.map((name) => {
        const active = tab === name;
        const color = active ? colors.contrast : colors.muted;
        return <Pressable key={name} accessibilityRole="tab" accessibilityState={{ selected: active }} onPress={() => setTab(name)}
          style={[styles.tab, { backgroundColor: active ? colors.navSelection : "transparent" }]}>
          <Icon name={icons[name]} color={color} />
          <Text style={{ color, fontSize: 15, fontWeight: active ? "600" : "400" }}>{name}</Text>
        </Pressable>;
      })}
    </View>
    {detail && <LaneSheet detail={detail} colors={colors} close={() => { detailRequest.current++; setDetail(null); }} />}
  </SafeAreaView>;
}

export default function App() {
  return <SafeAreaProvider><Dashboard /></SafeAreaProvider>;
}

const brandMarks = [
  { left: 8, top: 1, width: 7, height: 3 }, { left: 19, top: 8, width: 3, height: 7 },
  { left: 8, top: 19, width: 7, height: 3 }, { left: 1, top: 8, width: 3, height: 7 },
  { left: 8, top: 8, width: 7, height: 7 },
];

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: { minHeight: 52, paddingHorizontal: 16, flexDirection: "row", alignItems: "center", gap: 9 },
  brand: { height: 23, width: 23 },
  title: { flex: 1, fontSize: 22, fontWeight: "700" },
  content: { paddingTop: 6, paddingHorizontal: 14, paddingBottom: 18, gap: 13, alignSelf: "center", width: "100%", maxWidth: 728 },
  nav: { flexDirection: "row", alignSelf: "center", width: "91%", maxWidth: 400, padding: 4, gap: 2,
    marginTop: 4, marginBottom: 4, borderWidth: 1, borderRadius: radius.pill, shadowOpacity: 1, shadowRadius: 15, shadowOffset: { width: 0, height: 5 } },
  tab: { flex: 1, alignItems: "center", justifyContent: "center", gap: 2, minHeight: 48, borderRadius: radius.pill, paddingVertical: 4 },
});
