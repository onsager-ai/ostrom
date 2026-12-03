import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const hourMs = 3_600_000;
const windows = [24, 7 * 24, 30 * 24] as const;
const maxTailBytes = 8 * 1024 * 1024;
const staleAfterMs = 6 * 60_000;
const targetPct = 99.5;
const checkNames = ["platform_api", "dashboard", "status_mcp"] as const;

type ProbeCheck = { ok: boolean; status: number | null; latencyMs: number };
type Probe = {
  ts: string; ok: boolean; latencyMs: number; checks: Record<typeof checkNames[number], ProbeCheck>;
};
type Sample = { offset: number; time: number; probe: Probe };
type Window = { total: number; okCount: number; uptimePct: number | null; incidentCount: number };
type Tail = {
  dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number;
  offset: number; samples: Sample[];
};

function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function latency(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function check(value: unknown): ProbeCheck | null {
  const input = fields(value);
  if (input === undefined) return null;
  const { ok, status, latency_ms } = input;
  if (typeof ok !== "boolean" || !latency(latency_ms)) return null;
  if (status !== null && (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599)) return null;
  return { ok, status, latencyMs: latency_ms };
}

function sample(line: string, offset: number): Sample | null {
  try {
    const input = fields(JSON.parse(line));
    if (input === undefined) return null;
    const { schema, ts, source, ok, latency_ms } = input;
    if (schema !== "ostrom-availability/v1" || typeof ts !== "string" || typeof source !== "string" || !source
      || typeof ok !== "boolean" || !latency(latency_ms)
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(ts)) return null;
    const time = Date.parse(ts);
    const checks = fields(input["checks"]);
    const platform_api = check(checks?.["platform_api"]);
    const dashboard = check(checks?.["dashboard"]);
    const status_mcp = check(checks?.["status_mcp"]);
    if (!Number.isFinite(time) || platform_api === null || dashboard === null || status_mcp === null) return null;
    return { offset, time, probe: { ts, ok, latencyMs: latency_ms, checks: { platform_api, dashboard, status_mcp } } };
  } catch {
    return null;
  }
}

function summarize(tail: Tail | undefined, now: number) {
  const counts = windows.map((hours) => ({
    since: now - hours * hourMs, total: 0, okCount: 0, incidentCount: 0, failing: false,
  }));
  let first = Infinity;
  let latest: Sample | undefined;
  for (const entry of tail?.samples ?? []) {
    const { time, probe } = entry;
    if (time > now || time < now - windows[2] * hourMs) continue;
    first = Math.min(first, time);
    latest = entry;
    for (const window of counts) {
      if (time < window.since) continue;
      window.total++;
      if (probe.ok) window.okCount++;
      else if (!window.failing) window.incidentCount++;
      window.failing = !probe.ok;
    }
  }
  const window = (index: number): Window => {
    const { total, okCount, incidentCount } = counts[index]!;
    return { total, okCount, uptimePct: total === 0 ? null : 100 * okCount / total, incidentCount };
  };
  return {
    status: latest === undefined ? "unavailable" : "available",
    window24h: window(0), window7d: window(1), window30d: window(2),
    latest: latest?.probe ?? null,
    observedHours: latest === undefined ? 0 : (latest.time - first) / hourMs,
    targetPct,
    stale: latest !== undefined && now - latest.time > staleAfterMs,
  };
}

export function availabilityReader(env: NodeJS.ProcessEnv = process.env) {
  const path = env["OSTROM_AVAILABILITY_FILE"] ?? join(homedir(), ".local", "state", "ostrom", "availability.jsonl");
  let cached: Tail | undefined;
  let pending: Promise<Tail | undefined> | undefined;

  async function readTail(now: number): Promise<Tail | undefined> {
    // The collector appends JSONL. Re-open to detect replacement and resume at the last complete line.
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        const { dev, ino, mtimeMs, ctimeMs, size } = stat;
        if (!stat.isFile() || size === 0) return undefined;
        const current = cached;
        const sameFile = current?.dev === dev && current.ino === ino;
        if (sameFile && current.size === size && current.mtimeMs === mtimeMs && current.ctimeMs === ctimeMs) return current;

        const start = Math.max(0, size - maxTailBytes);
        const previous = sameFile && current.size < size && current.offset >= start ? current : undefined;
        const offset = previous?.offset ?? start;
        const buffer = Buffer.allocUnsafe(size - offset);
        let total = 0;
        while (total < buffer.length) {
          const { bytesRead } = await file.read(buffer, total, buffer.length - total, offset + total);
          if (bytesRead === 0) return undefined;
          total += bytesRead;
        }
        const cutoff = now - windows[2] * hourMs;
        const samples = previous?.samples.filter((entry) =>
          entry.time >= cutoff && entry.offset >= start && entry.offset < offset) ?? [];
        // When beginning mid-file, the first line may be partial.
        let cursor = previous === undefined && start > 0 ? buffer.indexOf(10) + 1 : 0;
        if (cursor === 0 && previous === undefined && start > 0) return undefined;
        const append = (end: number) => {
          const entry = sample(buffer.toString("utf8", cursor, end), offset + cursor);
          if (entry !== null && entry.time >= cutoff) samples.push(entry);
        };
        for (let end = buffer.indexOf(10, cursor); end >= 0; end = buffer.indexOf(10, cursor)) {
          append(end);
          cursor = end + 1;
        }
        // A complete final record can lack a newline. Re-read it on a later append.
        if (cursor < buffer.length) append(buffer.length);
        samples.sort((a, b) => a.time - b.time);
        return { dev, ino, size, mtimeMs, ctimeMs, offset: offset + cursor, samples };
      } finally {
        await file.close();
      }
    } catch {
      return undefined;
    }
  }

  return async (now = new Date()) => {
    const time = now.getTime();
    const tail = await (pending ??= readTail(time).then((result) => {
      cached = result;
      pending = undefined;
      return result;
    }));
    return summarize(tail, time);
  };
}
