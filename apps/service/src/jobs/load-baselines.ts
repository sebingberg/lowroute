import type { BaselineStats } from "@lowroute/domain";
import { baselinesRepository } from "@lowroute/persistence";

// ! Bounded so a large offer batch fans out at most this many concurrent
// ! route_baselines lookups (chunked, not a sliding window).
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
  if (baseline.sample_size < guards.minSampleSize) {
    return false;
  }
  if (baseline.updated_at_utc === undefined) {
    return false;
  }
  const updatedAt = new Date(baseline.updated_at_utc).getTime();
  if (!Number.isFinite(updatedAt)) {
    return false;
  }
  const maxAgeMs = guards.maxAgeDays * 24 * 60 * 60 * 1000;
  return guards.now.getTime() - updatedAt <= maxAgeMs;
};

// ! Loader failures deliberately propagate: queue.ts awaits steps.select, so a
// ! throw routes the select job to pg-boss retry/dead-letter instead of
// ! silently selecting with an empty baseline map (fail-closed).
export const loadBaselinesByRoute = async (
  routeKeys: readonly string[],
  guards: { readonly maxAgeDays: number; readonly minSampleSize: number; readonly now?: Date },
  deps: LoadBaselinesDeps = { getByRoutes: baselinesRepository.getByRoutes },
): Promise<Map<string, BaselineStats>> => {
  const uniqueRouteKeys = [...new Set(routeKeys)];
  const baselines = new Map<string, BaselineStats>();
  if (uniqueRouteKeys.length === 0) {
    return baselines;
  }

  const now = guards.now ?? new Date();
  for (let offset = 0; offset < uniqueRouteKeys.length; offset += BASELINE_LOAD_CONCURRENCY) {
    const chunk = uniqueRouteKeys.slice(offset, offset + BASELINE_LOAD_CONCURRENCY);
    const rows = await deps.getByRoutes(chunk);
    for (const row of rows) {
      if (!isBaselineUsable(row, { ...guards, now })) {
        continue;
      }
      baselines.set(row.route_key, row);
    }
  }

  return baselines;
};
