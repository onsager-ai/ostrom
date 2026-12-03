# Ostrom iPhone App v1 · M0 plan

This is a static design review artifact. Every lane, decision, PR, metric, host count, and amount in the mockups is fictional. The visual baseline is `src/platform/dashboard-v2.html` on `origin/main`: the same iOS system palette, typography, card and row radii, segmented pills, section ordering, and floating Home / Lanes / Analytics / Settings tab bar. The mockups add only native iPhone chrome, sheet grabber, home indicator, and Settings switches.

## Decisions reflected in M0

1. **Write scope:** v1 can Approve, Defer, or Retract pending decisions only. Lane detail is a read-only summary of goals, key results, PRs, and Workers. M4 thread controls remain in the PWA until v1.1.
2. **Polish from current:** use the dashboard's existing four-tab information architecture and CSS tokens. Keep labels plain; show age and source under every content section or card; clamp Home attention and Pulse with More / Less in the implementation.
3. **Authentication:** spike `ostrom://auth/callback` with Cloudflare Access OAuth only after Apple Developer and Expo owner approval is bundled. M0 has no sign-in implementation.
4. **Credentials:** store the APNs `.p8` key and any OAuth client secret strictly in the shared encrypted store. Never leave them as loose `0600` files on `t3-sg`, in the app bundle, or in Git. Sign Out clears Keychain credentials and the app cache.
5. **Offline cache:** follow Perrow's four rules: show a visible offline state and the snapshot's saved time; use cached cards for reading only; disable every write action while offline; on reconnect refresh before re-enabling writes and reject stale decisions from the server. Keep cache scoped to the authenticated account and wipe it on Sign Out.

## Delivery path

- **M0 — now:** ten 390 × 844 static mockups, light and dark, with synthetic data only. Review phone layout and v1 scope.
- **M1:** Expo / React Native shell, four tabs, Cloudflare Access auth spike after approval, and read-only snapshots.
- **M2:** pending-decision writes, native APNs notifications, offline cache behavior, and source / freshness labels.
- **M3:** device QA, private TestFlight, accessibility and recovery checks, then owner review. Public App Store distribution is outside this plan.

The source PWA remains the reference for data meaning and non-mobile M4 controls. No production API or credential is connected to M0.
