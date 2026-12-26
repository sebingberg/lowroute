import { type BaselineStats, Money, type NormalizedOffer } from "@lowroute/domain";
import { describe, expect, it } from "vitest";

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
});
