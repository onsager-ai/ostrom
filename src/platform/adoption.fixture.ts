import { offsetDay } from "./adoption.ts";
import type { AdoptionDailyTraffic, AdoptionSnapshot } from "./types.ts";

export function adoptionSnapshot(day = "2026-11-30", overrides: Partial<AdoptionSnapshot> = {}): AdoptionSnapshot {
  const date = new Date(day);
  const lastMonday = offsetDay(day, -7 - (date.getUTCDay() + 6) % 7);
  return {
    slug: "example", name: "Example SDK", laneSlug: null, repository: "example-org/sdk", npmPackage: "@example/sdk", archived: false,
    snapshotDate: day, capturedAt: `${day}T04:10:00.000Z`,
    stars: 42, forks: 8, views14d: 60, uniqueVisitors14d: 32, viewsWeek: 31, uniqueVisitorsWeek: 19,
    trafficWeekStart: lastMonday, trafficWeekComplete: true, clones14d: 17, uniqueCloners14d: 12,
    clonesWeek: 9, uniqueClonersWeek: 6, topReferrers: [{ referrer: "Example search", count: 10, uniques: 7 }],
    npmDayDate: offsetDay(day, -1), npmDownloadsDay: 12, npmDownloads7d: 87,
    outsideWindowStart: `${offsetDay(day, -7)}T00:00:00.000Z`, outsideWindowEnd: `${day}T00:00:00.000Z`,
    outsideIssues7d: 3, outsidePrs7d: 2, ...overrides,
  };
}

export function adoptionTraffic(day: string, views = 10, clones = 3): AdoptionDailyTraffic {
  return { day, views, uniqueVisitors: 4, clones, uniqueCloners: 1 };
}
