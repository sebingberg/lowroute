import { readEnv } from "@lowroute/config";
import {
  type BaselineStats,
  buildAlertEligibilityService,
  type NormalizedOffer,
} from "@lowroute/domain";

// ! Selection contract (AGENTS.md): select uses shouldAlert only. Delivery
// ! gating (shouldAlertForDelivery + wasSentRecently cooldown) lives at the
// ! send boundary in send-alerts.ts, immediately before upsert/send. This
// ! step therefore has no DB seam: it is a pure function of offers + baselines.
export const selectDeals = (
  offers: NormalizedOffer[],
  baselinesByRoute: ReadonlyMap<string, BaselineStats>,
): NormalizedOffer[] => {
  const env = readEnv(process.env);
  const eligibility = buildAlertEligibilityService(env);

  return offers.filter((offer) => {
    const baseline = baselinesByRoute.get(`${offer.origin}-${offer.destination}`) ?? null;
    return eligibility.shouldAlert(offer, baseline);
  });
};
