import { readNativeT3OwnerInteractions } from "./owner-interactions.ts";

const [, , dbPath, hostId, now, sinceIso, earlierCoverageStartAt] = process.argv;
if (dbPath === undefined || hostId === undefined || now === undefined) {
  throw new Error("owner interaction reader requires a database, host and time");
}
const window = sinceIso === undefined ? undefined : { sinceIso, earlierCoverageStartAt: earlierCoverageStartAt || null };
const rollup = readNativeT3OwnerInteractions(dbPath, hostId, new Date(now), window);
process.stdout.write(JSON.stringify(rollup));
