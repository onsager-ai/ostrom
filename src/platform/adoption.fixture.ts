import { offsetDay } from "./adoption.ts";
import type { AdoptionDailyTraffic, AdoptionPageViewSnapshot, AdoptionPostSnapshot, AdoptionPublicationEvent, AdoptionSnapshot, AdoptionSocialProfileSnapshot } from "./types.ts";

export function publicationEvent(overrides: Partial<AdoptionPublicationEvent> = {}): AdoptionPublicationEvent {
  return {
    externalId: "release-bluesky", campaignId: "launch", campaignSlug: "winter-launch",
    postId: "release", postSlug: "release-notes", title: "Release notes", channel: "bluesky",
    lang: "en", mode: "manual", status: "posted", targetUrl: "https://example.test/release",
    postedUrl: "https://social.example.test/release", postedAt: "2026-11-30T04:05:00Z",
    capturedAt: "2026-11-30T04:10:00.000Z", ...overrides,
  };
}

export function adoptionSnapshot(day = "2026-11-30", overrides: Partial<AdoptionSnapshot> = {}): AdoptionSnapshot {
  const date = new Date(day);
  const lastMonday = offsetDay(day, -7 - (date.getUTCDay() + 6) % 7);
  return {
    slug: "example", name: "Example SDK", laneSlug: null, repository: "example-org/sdk", npmPackage: "@example/sdk",
    archived: false, snapshotDate: day, capturedAt: `${day}T04:10:00.000Z`,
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

export function vercelPageView(day = "2026-11-30", overrides: Partial<AdoptionPageViewSnapshot> = {}): AdoptionPageViewSnapshot {
  return {
    platform: "vercel", projectSlug: "blog", projectName: "Example blog", requestPath: "/blog/",
    snapshotDate: day, capturedAt: `${day}T04:10:00.000Z`, windowDay: offsetDay(day, -1),
    window7dStart: offsetDay(day, -7), window7dEnd: offsetDay(day, -1),
    pageviewsDay: null, visitorsDay: null, pageviews7d: null, visitors7d: null, ...overrides,
  };
}

export const blueskyDid = "did:plc:exampleactor1234567890ab";
export const blueskyHandle = "fixture-bluesky.example.test";
export const blueskyUri = (rkey: string) => `at://${blueskyDid}/app.bsky.feed.post/${rkey}`;

export function blueskyProfile(day = "2026-11-30", overrides: Partial<AdoptionSocialProfileSnapshot> = {}): AdoptionSocialProfileSnapshot {
  return {
    platform: "bluesky", actor: blueskyDid, handle: blueskyHandle, label: "Example team",
    snapshotDate: day, capturedAt: `${day}T04:10:00.000Z`, followersCount: 123, postsCount: null, ...overrides,
  };
}

export function blueskyPost(day = "2026-11-30", overrides: Partial<AdoptionPostSnapshot> = {}): AdoptionPostSnapshot {
  return {
    platform: "bluesky", uri: blueskyUri("launch"), actor: blueskyDid, handle: blueskyHandle,
    label: null, productSlug: "kirzner", postText: "Example launch", publishedAt: "2026-11-20T10:00:00.000Z",
    snapshotDate: day, capturedAt: `${day}T04:10:00.000Z`, likeCount: 12, repostCount: null,
    replyCount: 0, quoteCount: null, viewsCount: null, ...overrides,
  };
}
