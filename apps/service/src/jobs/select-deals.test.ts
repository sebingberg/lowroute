import { type BaselineStats, Money, type NormalizedOffer } from "@lowroute/domain";
import { describe, expect, it, vi } from "vitest";

import { selectDeals } from "./select-deals.js";

const offer: NormalizedOffer = {
  provider: "duffel",
  origin: "EZE",
  destination: "MIA",
  departure_date: "2026-10-10",
  return_date: "2026-11-01",
  trip_days: 22,
  destination_tier: "far",
  cabin: "economy",
  max_layover_hours: 4,
  self_transfer: false,
  separate_tickets: false,
  airport_change: false,
  overnight_layover: false,
  checked_bag_included: false,
  carry_on_included: true,
  connection_minutes_min: 100,
  merchant_country: "US",
  quoted_price: Money.fromDecimal(550, "USD"),
  normalized_payable: Money.fromDecimal(550, "USD"),
  payment_path: "foreign_card",
  score: 900,
};

const baseline = (overrides: Partial<BaselineStats> = {}): BaselineStats => ({
  route_key: "EZE-MIA",
  p20: Money.fromDecimal(600, "USD"),
  median: Money.fromDecimal(700, "USD"),
  sample_size: 40,
  updated_at_utc: new Date().toISOString(),
  ...overrides,
});

// ! Selection contract (AGENTS.md): shouldAlert only — no cooldown here.
describe("selectDeals", () => {
  it("selects an offer at or below the baseline threshold", () => {
    const selected = selectDeals([offer], new Map([["EZE-MIA", baseline()]]));
    expect(selected).toEqual([offer]);
  });

  it("does not select when no baseline exists for the route", () => {
    const selected = selectDeals([offer], new Map<string, BaselineStats>());
    expect(selected).toEqual([]);
  });

  it("does not select when the offer is above the baseline threshold", () => {
    const expensive = { ...offer, normalized_payable: Money.fromDecimal(800, "USD") };
    const selected = selectDeals([expensive], new Map([["EZE-MIA", baseline()]]));
    expect(selected).toEqual([]);
  });

  // ! L2: the env override must reach the eligibility service (same merged-env
  // ! shape as sendAlerts). DEAL_PERCENTILE_THRESHOLD > 0.2 switches the
  // ! threshold from p20 ($600) to median ($700), so a $650 offer flips from
  // ! not-selected to selected — proving the override is actually consumed.
  it("honors an env override for the threshold source", () => {
    const midPriced = { ...offer, normalized_payable: Money.fromDecimal(650, "USD") };
    const baselines = new Map([["EZE-MIA", baseline()]]);

    expect(selectDeals([midPriced], baselines)).toEqual([]);
    expect(
      selectDeals([midPriced], baselines, { env: { DEAL_PERCENTILE_THRESHOLD: 0.5 } }),
    ).toEqual([midPriced]);
  });

  // ! L4 (select lookup): a lowercase offer still matches the canonical map.
  it("matches a lowercase offer against the canonical uppercase key", () => {
    const lowercase = { ...offer, origin: "eze", destination: "mia" };
    const selected = selectDeals([lowercase], new Map([["EZE-MIA", baseline()]]));
    expect(selected).toEqual([lowercase]);
  });
});

// ! L4 (loader): mixed-case DB rows and requests normalize to canonical keys.
// ! Fixed now + derived row timestamps: freshness must not race wall clock.
const NORMALIZATION_NOW = new Date("2026-09-12T12:00:00.000Z");
describe("loadBaselinesByRoute normalization", () => {
  it("uppercases request keys and row keys in the returned map", async () => {
    const { loadBaselinesByRoute } = await import("./load-baselines.js");
    const fresh = new Date(NORMALIZATION_NOW.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const getByRoutes = vi.fn(async () => [
      baseline({ route_key: "eze-mia", updated_at_utc: fresh }),
      baseline({ route_key: "Aep-Mad", updated_at_utc: fresh }),
    ]);

    const map = await loadBaselinesByRoute(
      ["eze-mia", "AEP-MAD", "eze-MIA"],
      { maxAgeDays: 90, minSampleSize: 30, now: NORMALIZATION_NOW },
      { getByRoutes },
    );

    // ! Deduped canonical request keys reach the repository.
    expect(getByRoutes).toHaveBeenCalledTimes(1);
    expect(getByRoutes).toHaveBeenCalledWith(["EZE-MIA", "AEP-MAD"]);
    expect([...map.keys()].sort()).toEqual(["AEP-MAD", "EZE-MIA"]);
  });
});
