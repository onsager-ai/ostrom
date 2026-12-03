# Ostrom for iPhone · M1

The read-only Expo SDK 52 preview opens to Home, with pending owner decisions
above the lane pulse. Lanes opens a detail sheet with the weekly goal, key
result, PRs and Workers. Analytics has Spend, Throughput, Quality and Adoption.
Settings controls the app's appearance and clears on-device data.

From the repository root, run `npm ci` for the shared contract's type references.
Then run `npm install` and `npm start` from `apps/ios` on a development machine.
Use an SDK 52-compatible iOS development build. Unconfigured installs display
bundled synthetic data. To preview a development API that allows unauthenticated
reads, set `EXPO_PUBLIC_OSTROM_URL` in the ignored `.env.local`. This setting
is public and contains an origin only. The app sends no credentials.

The shared read client, DTOs, cache and view models live in `src/mobile/`.
The server sends `recommendation`, `createdAt` and `decidedAt`; the mobile
model derives `recommended` and `updatedAt` from those fields. The lane
summary route supplies the goal, and its `/detail` subroute supplies activity.
Root CI checks the contract against the real platform dispatcher and checks the
Expo TypeScript project.

Perrow's cache stores account-scoped snapshots with the time each was saved.
Before authentication is available, the demo has no saved data and a configured
development preview uses a namespace tied to its API origin. A failed network
read displays the last saved snapshot and its UTC time. Pull to refresh after
reconnecting. The shared write gate requires a fresh server read and rejects
changed or non-pending decisions. Decision controls stay disabled in M1.
Clear Cache wipes snapshots for the current preview. Sign Out also clears the
preview's Keychain slot and closes the session.

Cloudflare Access OAuth with `ostrom://auth/callback`, decision writes, APNs
delivery and private TestFlight are held. The APNs `.p8` belongs in the shared
encrypted store when approved.
