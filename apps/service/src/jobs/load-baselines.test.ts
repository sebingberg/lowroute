import { type BaselineStats, Money } from "@lowroute/domain";
import { describe, expect, it, vi } from "vitest";

import {
  BASELINE_LOAD_CONCURRENCY,
  isBaselineUsable,
  loadBaselinesByRoute,
  normalizeRouteKey,
  routeKeyFor,
} from "./load-baselines.js";

// ! Fixed now: every freshness assertion derives row timestamps from this
// ! value and injects it via guards.now, so no test depends on wall clock.
const NOW = new Date("2026-09-12T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (msAgo: number): string => new Date(NOW.getTime() - msAgo).toISOString();

const baseline = (overrides: Partial<BaselineStats> = {}): BaselineStats => ({
  route_key: "EZE-MIA",
  p20: Money.fromDecimal(600, "USD"),
  median: Money.fromDecimal(700, "USD"),
  sample_size: 40,
  updated_at_utc: iso(DAY_MS),
  ...overrides,
});

const guards = { maxAgeDays: 90, minSampleSize: 30, now: NOW };

describe("isBaselineUsable", () => {
  it("accepts a fresh, sufficiently sampled row", () => {
    expect(isBaselineUsable(baseline(), guards)).toBe(true);
  });

  it("rejects a row without updated_at_utc (freshness unprovable)", () => {
    expect(isBaselineUsable(baseline({ updated_at_utc: undefined }), guards)).toBe(false);
  });

  it("rejects a NaN sample_size (NaN comparisons must not slip past the minimum)", () => {
    expect(isBaselineUsable(baseline({ sample_size: Number.NaN }), guards)).toBe(false);
  });

  it("rejects a future-dated row (negative age must not satisfy the window)", () => {
    expect(isBaselineUsable(baseline({ updated_at_utc: iso(-DAY_MS) }), guards)).toBe(false);
  });

  it("rejects a row older than maxAgeDays and one below minSampleSize", () => {
    expect(isBaselineUsable(baseline({ updated_at_utc: iso(91 * DAY_MS) }), guards)).toBe(false);
    expect(isBaselineUsable(baseline({ sample_size: 29 }), guards)).toBe(false);
  });

  it("accepts boundary values (exactly max age / exactly min sample)", () => {
    expect(
      isBaselineUsable(baseline({ sample_size: 30, updated_at_utc: iso(90 * DAY_MS) }), guards),
    ).toBe(true);
  });
});

describe("loadBaselinesByRoute", () => {
  it("returns an empty map without calling getByRoutes for empty keys", async () => {
    const getByRoutes = vi.fn(async () => [baseline()]);

    const map = await loadBaselinesByRoute([], guards, { getByRoutes });

    expect(map.size).toBe(0);
    expect(getByRoutes).not.toHaveBeenCalled();
  });

  it("collapses duplicate and mixed-case keys into one canonical request key", async () => {
    const getByRoutes = vi.fn(async () => [baseline({ route_key: "eze-mia" })]);

    const map = await loadBaselinesByRoute(["eze-mia", "EZE-MIA", "eze-MIA"], guards, {
      getByRoutes,
    });

    expect(getByRoutes).toHaveBeenCalledTimes(1);
    expect(getByRoutes).toHaveBeenCalledWith(["EZE-MIA"]);
    expect([...map.keys()]).toEqual(["EZE-MIA"]);
  });

  it("chunks >8 distinct keys into getByRoutes calls of at most BASELINE_LOAD_CONCURRENCY", async () => {
    const calls: (readonly string[])[] = [];
    const getByRoutes = vi.fn(async (routeKeys: readonly string[]) => {
      calls.push([...routeKeys]);
      return routeKeys.map((route_key) => baseline({ route_key, updated_at_utc: iso(DAY_MS) }));
    });
    const routeKeys = Array.from(
      { length: BASELINE_LOAD_CONCURRENCY + 3 },
      (_, i) => `ORI${i}-DST${i}`,
    );

    const map = await loadBaselinesByRoute(routeKeys, guards, { getByRoutes });

    expect(calls).toHaveLength(2);
    expect(calls.map((chunk) => chunk.length)).toEqual([BASELINE_LOAD_CONCURRENCY, 3]);
    for (const call of calls) {
      expect(call.length).toBeLessThanOrEqual(BASELINE_LOAD_CONCURRENCY);
    }
    expect(map.size).toBe(routeKeys.length);
  });

  it("excludes rows with missing updated_at_utc, NaN sample_size, or future dates", async () => {
    const rows = [
      baseline({ route_key: "AAA-BBB", updated_at_utc: undefined }),
      baseline({ route_key: "CCC-DDD", sample_size: Number.NaN }),
      baseline({ route_key: "EEE-FFF", updated_at_utc: iso(-DAY_MS) }),
      baseline({ route_key: "GGG-HHH" }),
    ];
    const getByRoutes = vi.fn(async () => rows);

    const map = await loadBaselinesByRoute(["AAA-BBB", "CCC-DDD", "EEE-FFF", "GGG-HHH"], guards, {
      getByRoutes,
    });

    expect([...map.keys()]).toEqual(["GGG-HHH"]);
  });

  it("propagates loader failures instead of returning partial fallbacks", async () => {
    const getByRoutes = vi.fn(async () => {
      throw new Error("route_baselines unavailable");
    });

    await expect(loadBaselinesByRoute(["EZE-MIA"], guards, { getByRoutes })).rejects.toThrow(
      "route_baselines unavailable",
    );
  });
});

describe("route key helpers", () => {
  it("normalizes case for both helpers", () => {
    expect(normalizeRouteKey("eze-mia")).toBe("EZE-MIA");
    expect(routeKeyFor({ origin: "eze", destination: "Mia" })).toBe("EZE-MIA");
  });
});
