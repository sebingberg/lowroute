import { type Env, readEnv } from "@lowroute/config";
import {
  type BaselineStats,
  buildAlertEligibilityService,
  type NormalizedOffer,
} from "@lowroute/domain";

import { routeKeyFor } from "./load-baselines.js";

// ! env override merged exactly like sendAlerts (`{...readEnv, ...options.env}`)
// ! so select and send share ONE env source end-to-end (L2). Omitting it keeps
// ! the historical process.env behaviour for direct callers/tests.
export type SelectDealsOptions = {
  readonly env?: Partial<Env>;
};

// ! Selection contract (AGENTS.md): select uses shouldAlert only. Delivery
// ! gating (shouldAlertForDelivery + wasSentRecently cooldown) lives at the
// ! send boundary in send-alerts.ts, immediately before upsert/send. This
// ! step therefore has no DB seam: it is a pure function of offers + baselines.
export const selectDeals = (
  offers: NormalizedOffer[],
  baselinesByRoute: ReadonlyMap<string, BaselineStats>,
  options: SelectDealsOptions = {},
): NormalizedOffer[] => {
  const env: Env = { ...readEnv(process.env), ...options.env };
  const eligibility = buildAlertEligibilityService(env);

  return offers.filter((offer) => {
    const baseline = baselinesByRoute.get(routeKeyFor(offer)) ?? null;
    return eligibility.shouldAlert(offer, baseline);
  });
};
