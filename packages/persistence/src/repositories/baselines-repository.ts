import type { BaselineStats } from "@lowroute/domain";
import { Money } from "@lowroute/domain";

import { getPool } from "../db.js";

// ! Canonical route_key form is uppercase ORIGIN-DESTINATION. Writes store
// ! uppercase; reads match case-insensitively so legacy lowercase rows
// ! (manual inserts, pre-normalization writers) remain visible.
const normalizeRouteKey = (routeKey: string): string => routeKey.toUpperCase();

export type BaselinesRepository = {
  readonly getByRoute: (routeKey: string) => Promise<BaselineStats | null>;
  readonly getByRoutes: (routeKeys: readonly string[]) => Promise<BaselineStats[]>;
  readonly upsert: (baseline: BaselineStats) => Promise<void>;
};

const toBaselineStats = (row: {
  route_key: string;
  p20: unknown;
  median: unknown;
  sample_size: unknown;
  updated_at_utc?: unknown;
}): BaselineStats => ({
  route_key: row.route_key,
  p20: Money.fromDecimal(Number(row.p20), "USD"),
  median: Money.fromDecimal(Number(row.median), "USD"),
  sample_size: Number(row.sample_size),
  updated_at_utc:
    row.updated_at_utc instanceof Date
      ? row.updated_at_utc.toISOString()
      : row.updated_at_utc === undefined || row.updated_at_utc === null
        ? undefined
        : String(row.updated_at_utc),
});

export const baselinesRepository: BaselinesRepository = {
  async getByRoute(routeKey) {
    const result = await getPool().query(
      `
        select route_key, p20, median, sample_size, updated_at_utc
        from route_baselines
        where upper(route_key) = upper($1)
      `,
      [normalizeRouteKey(routeKey)],
    );

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return toBaselineStats(row);
  },

  async getByRoutes(routeKeys) {
    // ! Empty input is a no-op: never emit `in ()` and never touch the DB.
    if (routeKeys.length === 0) {
      return [];
    }

    const result = await getPool().query(
      `
        select route_key, p20, median, sample_size, updated_at_utc
        from route_baselines
        where upper(route_key) = any($1::text[])
      `,
      [routeKeys.map(normalizeRouteKey)],
    );

    return result.rows.map(toBaselineStats);
  },

  async upsert(baseline) {
    await getPool().query(
      `
        insert into route_baselines (route_key, p20, median, sample_size, updated_at_utc)
        values ($1, $2, $3, $4, now())
        on conflict (route_key) do update set
          p20 = excluded.p20,
          median = excluded.median,
          sample_size = excluded.sample_size,
          updated_at_utc = excluded.updated_at_utc
      `,
      [
        normalizeRouteKey(baseline.route_key),
        baseline.p20.amount,
        baseline.median.amount,
        baseline.sample_size,
      ],
    );
  },
};
