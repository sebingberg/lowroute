import { type Env, readEnv } from "@lowroute/config";
import {
  type BaselineStats,
  buildAlertEligibilityService,
  buildAlertFingerprint,
  buildOfferFingerprint,
  DEFAULT_ALERT_TEMPLATE_VERSION,
  type NormalizedOffer,
} from "@lowroute/domain";
import { buildTelegramNotifier, type TelegramNotifier } from "@lowroute/notifications";
import { alertsRepository, baselinesRepository, offersRepository } from "@lowroute/persistence";
import { pino } from "pino";

import { type LoadBaselinesDeps, loadBaselinesByRoute } from "./load-baselines.js";

const logger = pino({ name: "lowroute-send-alerts" });

export type SendAlertsOptions = {
  readonly env?: Partial<Env>;
  readonly notifier?: TelegramNotifier;
  readonly repositories?: {
    readonly alerts: Pick<typeof alertsRepository, "markSent" | "wasSentRecently">;
    readonly offers: Pick<typeof offersRepository, "upsert">;
  };
  // ! Delivery gating needs baselines, but the send payload carries only
  // ! deals (queue DTOs). The send step therefore re-loads baselines by route
  // ! through the same bounded loader used at select (option (a)); threading
  // ! BaselineStats through the DTO would be a bigger, riskier change.
  // ! Loader failures propagate so the send job fails and pg-boss retries —
  // ! never fail open to a send. Tests inject a fake loader via this seam.
  readonly loadBaselines?: (
    offers: NormalizedOffer[],
    deps: LoadBaselinesDeps,
  ) => Promise<ReadonlyMap<string, BaselineStats>>;
};

const defaultLoadBaselines: NonNullable<SendAlertsOptions["loadBaselines"]> = async (
  offers,
  deps,
) => {
  const env = readEnv(process.env);
  return loadBaselinesByRoute(
    offers.map((offer) => `${offer.origin}-${offer.destination}`),
    {
      maxAgeDays: env.BASELINE_MAX_AGE_DAYS,
      minSampleSize: env.BASELINE_MIN_SAMPLE_SIZE,
    },
    deps,
  );
};

export const sendAlerts = async (
  offers: NormalizedOffer[],
  options: SendAlertsOptions = {},
): Promise<number> => {
  const env: Env = { ...readEnv(process.env), ...options.env };
  const notifier = options.notifier ?? buildTelegramNotifier({ logger, env });
  const repositories = options.repositories ?? {
    alerts: alertsRepository,
    offers: offersRepository,
  };
  const loadBaselines = options.loadBaselines ?? defaultLoadBaselines;
  const eligibility = buildAlertEligibilityService(env);

  // ! Fail-closed: a loader throw rejects the job before any upsert/send.
  // ! When BASELINE_SELECTION_ENABLED is false the caller (queue.ts) wires a
  // ! no-op loader returning an empty map, so this performs zero DB queries;
  // ! in that case shouldAlertForDelivery sees baseline=null and suppresses.
  const baselinesByRoute = await loadBaselines(offers, {
    getByRoutes: baselinesRepository.getByRoutes,
  });

  let sentCount = 0;
  const seenAlertFingerprints = new Set<string>();

  for (const offer of offers) {
    const offerFingerprint = buildOfferFingerprint(offer);
    const alertFingerprint = buildAlertFingerprint(
      offerFingerprint,
      env.TELEGRAM_CHAT_ID,
      DEFAULT_ALERT_TEMPLATE_VERSION,
    );

    // ! This is best-effort batch dedupe only; cross-run suppression is the
    // ! wasSentRecently cooldown consulted by shouldAlertForDelivery below.
    if (seenAlertFingerprints.has(alertFingerprint)) {
      continue;
    }
    seenAlertFingerprints.add(alertFingerprint);

    // ! Delivery gate runs BEFORE offers.upsert: a suppressed deal is neither
    // ! persisted nor sent (persist-then-suppress would leave orphan rows and
    // ! still need the cooldown consulted first).
    const baseline = baselinesByRoute.get(`${offer.origin}-${offer.destination}`) ?? null;
    const deliverable = await eligibility.shouldAlertForDelivery(offer, baseline, {
      telegramChatId: env.TELEGRAM_CHAT_ID,
      alertCooldownHours: env.ALERT_COOLDOWN_HOURS,
      wasSentRecently: repositories.alerts.wasSentRecently,
    });
    if (!deliverable) {
      continue;
    }

    await repositories.offers.upsert(offer);
    const sent = await notifier.sendDealAlert(offer);
    if (sent) {
      await repositories.alerts.markSent(alertFingerprint, offerFingerprint);
      sentCount += 1;
    }
  }

  return sentCount;
};
