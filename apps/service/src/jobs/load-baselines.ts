import type { BaselineStats, NormalizedOffer } from "@lowroute/domain";
import { baselinesRepository } from "@lowroute/persistence";

// ! Canonical route-key form is uppercase ORIGIN-DESTINATION (AGENTS.md
// ! Travelpayouts convention; matches toBaselineStats / route_baselines).
// ! Every producer/consumer of route keys goes through these helpers so case
// ! divergence (e.g. lowercase codes on an offer vs uppercase stored rows)
// ! cannot silently suppress a deal. Do not scatter .toUpperCase() calls.
export const normalizeRouteKey = (routeKey: string): string => routeKey.toUpperCase();

export const routeKeyFor = (offer: Pick<NormalizedOffer, "origin" | "destination">): string =>
  `${offer.origin}-${offer.destination}`.toUpperCase();

// ! Chunk size for getByRoutes calls: route keys are split into chunks of
// ! this size and all chunk queries run concurrently (Promise.all), so a
// ! large batch issues several bounded queries instead of one huge IN list.
export const BASELINE_LOAD_CONCURRENCY = 8;

export type LoadBaselinesDeps = {
  // ! Injection seam mirroring SendAlertsOptions.repositories (send-alerts.ts).
  // ! The default delegates to the production repository; tests pass a fake
  // ! and assert this is never invoked while BASELINE_SELECTION_ENABLED=false.
  readonly getByRoutes: (routeKeys: readonly string[]) => Promise<BaselineStats[]>;
};

// ! Pure predicate kept separate from the DB path so the guards are unit-testable
// ! without Postgres. A row missing updated_at_utc cannot prove freshness, so it
// ! is excluded (fail-closed per offer, never a throw).
export const isBaselineUsable = (
  baseline: BaselineStats,
  guards: { readonly maxAgeDays: number; readonly minSampleSize: number; readonly now: Date },
): boolean => {
  // ! Finite check first: NaN comparisons are always false, so a NaN
  // ! sample_size would otherwise slip past the minimum guard below.
  if (!Number.isFinite(baseline.sample_size) || baseline.sample_size < guards.minSampleSize) {
    return false;
  }
  if (baseline.updated_at_utc === undefined) {
    return false;
  }
  const updatedAt = new Date(baseline.updated_at_utc).getTime();
  if (!Number.isFinite(updatedAt)) {
    return false;
  }
  const nowMs = guards.now.getTime();
  // ! Future-dated rows are corrupt/clock-skewed; a negative age must not
  // ! satisfy the staleness window.
  if (updatedAt > nowMs) {
    return false;
  }
  const maxAgeMs = guards.maxAgeDays * 24 * 60 * 60 * 1000;
  return nowMs - updatedAt <= maxAgeMs;
};

// ! Loader failures deliberately propagate: queue.ts awaits steps.select, so a
// ! throw routes the select job to pg-boss retry/dead-letter instead of
// ! silently selecting with an empty baseline map (fail-closed).
export const loadBaselinesByRoute = async (
  routeKeys: readonly string[],
  guards: { readonly maxAgeDays: number; readonly minSampleSize: number; readonly now?: Date },
  deps: LoadBaselinesDeps = { getByRoutes: baselinesRepository.getByRoutes },
): Promise<Map<string, BaselineStats>> => {
  // ! Normalize request keys too, so callers passing verbatim (possibly
  // ! mixed-case) keys still produce canonical lookups and dedupe together.
  const uniqueRouteKeys = [...new Set(routeKeys.map(normalizeRouteKey))];
  const baselines = new Map<string, BaselineStats>();
  if (uniqueRouteKeys.length === 0) {
    return baselines;
  }

  const now = guards.now ?? new Date();
  const chunks: (readonly string[])[] = [];
  for (let offset = 0; offset < uniqueRouteKeys.length; offset += BASELINE_LOAD_CONCURRENCY) {
    chunks.push(uniqueRouteKeys.slice(offset, offset + BASELINE_LOAD_CONCURRENCY));
  }
  // ! All chunk queries in flight together; a throw in any chunk rejects the
  // ! whole load (fail-closed) before any baseline reaches the caller.
  const chunkRows = await Promise.all(chunks.map((chunk) => deps.getByRoutes(chunk)));
  for (const rows of chunkRows) {
    for (const row of rows) {
      if (!isBaselineUsable(row, { ...guards, now })) {
        continue;
      }
      // ! Key by the normalized row key: stored casing must not matter.
      baselines.set(normalizeRouteKey(row.route_key), row);
    }
  }

  return baselines;
};
