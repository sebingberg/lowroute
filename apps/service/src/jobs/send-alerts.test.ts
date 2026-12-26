import {
  type BaselineStats,
  buildAlertFingerprint,
  buildOfferFingerprint,
  DEFAULT_ALERT_TEMPLATE_VERSION,
  Money,
  type NormalizedOffer,
} from "@lowroute/domain";
import { afterEach, describe, expect, it, vi } from "vitest";

const { buildTelegramNotifierMock, getByRoutesMock } = vi.hoisted(() => ({
  buildTelegramNotifierMock: vi.fn(),
  getByRoutesMock: vi.fn(),
}));

vi.mock("@lowroute/notifications", () => ({
  buildTelegramNotifier: buildTelegramNotifierMock,
}));

// ! The default loader (no loadBaselines injection) reads baselines through
// ! baselinesRepository.getByRoutes, so the no-injection regression test spies
// ! at this module boundary. alerts/offers repos are faked via the options
// ! seam in every test below and are never the real implementations.
vi.mock("@lowroute/persistence", () => ({
  alertsRepository: {
    markSent: vi.fn().mockResolvedValue(undefined),
    wasSentRecently: vi.fn().mockResolvedValue(false),
  },
  baselinesRepository: {
    getByRoutes: getByRoutesMock,
    getByRoute: vi.fn().mockResolvedValue(null),
    upsert: vi.fn().mockResolvedValue(undefined),
  },
  offersRepository: {
    upsert: vi.fn().mockResolvedValue(undefined),
  },
}));

import { sendAlerts } from "./send-alerts.js";

// ! Baseline comfortably above the offer price: p20 $600 vs normalized payable
// ! $550, sample_size 40, refreshed "now" so the loader guards pass.
const freshBaseline = (overrides: Partial<BaselineStats> = {}): BaselineStats => ({
  route_key: "EZE-MIA",
  p20: Money.fromDecimal(600, "USD"),
  median: Money.fromDecimal(700, "USD"),
  sample_size: 40,
  updated_at_utc: new Date().toISOString(),
  ...overrides,
});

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

afterEach(() => {
  buildTelegramNotifierMock.mockReset();
  getByRoutesMock.mockReset();
});

describe("sendAlerts", () => {
  it("records sent alert fingerprints after successful Telegram delivery", async () => {
    const notifier = {
      sendDealAlert: vi.fn().mockResolvedValue(true),
    };
    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const offers = {
      upsert: vi.fn().mockResolvedValue(undefined),
    };

    const sentCount = await sendAlerts([offer], {
      env: { TELEGRAM_CHAT_ID: "-100" },
      loadBaselines: async () => new Map([["EZE-MIA", freshBaseline()]]),
      notifier,
      repositories: { alerts, offers },
    });

    const offerFingerprint = buildOfferFingerprint(offer);
    const alertFingerprint = buildAlertFingerprint(
      offerFingerprint,
      "-100",
      DEFAULT_ALERT_TEMPLATE_VERSION,
    );

    expect(sentCount).toBe(1);
    expect(offers.upsert).toHaveBeenCalledWith(offer);
    expect(alerts.markSent).toHaveBeenCalledWith(alertFingerprint, offerFingerprint);
  });

  it("does not record fingerprints when Telegram delivery is skipped or fails", async () => {
    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const offers = {
      upsert: vi.fn().mockResolvedValue(undefined),
    };

    const sentCount = await sendAlerts([offer], {
      env: { TELEGRAM_CHAT_ID: "-100" },
      loadBaselines: async () => new Map([["EZE-MIA", freshBaseline()]]),
      notifier: { sendDealAlert: vi.fn().mockResolvedValue(false) },
      repositories: { alerts, offers },
    });

    expect(sentCount).toBe(0);
    expect(offers.upsert).toHaveBeenCalledWith(offer);
    expect(alerts.markSent).not.toHaveBeenCalled();
  });

  it("does not call Telegram when offer persistence fails before delivery", async () => {
    const notifier = {
      sendDealAlert: vi.fn().mockResolvedValue(true),
    };
    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const offers = {
      upsert: vi.fn().mockRejectedValue(new Error("database unavailable")),
    };

    await expect(
      sendAlerts([offer], {
        env: { TELEGRAM_CHAT_ID: "-100" },
        loadBaselines: async () => new Map([["EZE-MIA", freshBaseline()]]),
        notifier,
        repositories: { alerts, offers },
      }),
    ).rejects.toThrow("database unavailable");

    expect(notifier.sendDealAlert).not.toHaveBeenCalled();
    expect(alerts.markSent).not.toHaveBeenCalled();
  });

  it("passes the same env into the default notifier used for fingerprinting", async () => {
    const previousChatId = process.env.TELEGRAM_CHAT_ID;
    process.env.TELEGRAM_CHAT_ID = "-999";

    const notifier = {
      sendDealAlert: vi.fn().mockResolvedValue(true),
    };
    buildTelegramNotifierMock.mockReturnValue(notifier);

    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const offers = {
      upsert: vi.fn().mockResolvedValue(undefined),
    };

    try {
      const sentCount = await sendAlerts([offer], {
        env: { TELEGRAM_CHAT_ID: "-100" },
        loadBaselines: async () => new Map([["EZE-MIA", freshBaseline()]]),
        repositories: { alerts, offers },
      });

      const offerFingerprint = buildOfferFingerprint(offer);
      const alertFingerprint = buildAlertFingerprint(
        offerFingerprint,
        "-100",
        DEFAULT_ALERT_TEMPLATE_VERSION,
      );

      expect(sentCount).toBe(1);
      expect(buildTelegramNotifierMock).toHaveBeenCalledWith(
        expect.objectContaining({
          env: expect.objectContaining({ TELEGRAM_CHAT_ID: "-100" }),
        }),
      );
      expect(notifier.sendDealAlert).toHaveBeenCalledWith(offer);
      expect(alerts.markSent).toHaveBeenCalledWith(alertFingerprint, offerFingerprint);
    } finally {
      if (previousChatId === undefined) {
        delete process.env.TELEGRAM_CHAT_ID;
      } else {
        process.env.TELEGRAM_CHAT_ID = previousChatId;
      }
    }
  });

  it("dedupes repeated alert fingerprints within one send run", async () => {
    const notifier = {
      sendDealAlert: vi.fn().mockResolvedValue(true),
    };
    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const offers = {
      upsert: vi.fn().mockResolvedValue(undefined),
    };

    const sentCount = await sendAlerts([offer, { ...offer }], {
      env: { TELEGRAM_CHAT_ID: "-100" },
      loadBaselines: async () => new Map([["EZE-MIA", freshBaseline()]]),
      notifier,
      repositories: { alerts, offers },
    });

    expect(sentCount).toBe(1);
    expect(notifier.sendDealAlert).toHaveBeenCalledTimes(1);
    expect(offers.upsert).toHaveBeenCalledTimes(1);
    expect(alerts.markSent).toHaveBeenCalledTimes(1);
  });

  // ! Delivery-gate contract (amendment): cooldown suppression at SEND means
  // ! no upsert, no Telegram call, no markSent — not persist-then-suppress.
  it("suppresses delivery before upsert when wasSentRecently is true", async () => {
    const notifier = {
      sendDealAlert: vi.fn().mockResolvedValue(true),
    };
    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(true),
    };
    const offers = {
      upsert: vi.fn().mockResolvedValue(undefined),
    };

    const sentCount = await sendAlerts([offer], {
      env: { TELEGRAM_CHAT_ID: "-100" },
      loadBaselines: async () => new Map([["EZE-MIA", freshBaseline()]]),
      notifier,
      repositories: { alerts, offers },
    });

    expect(sentCount).toBe(0);
    expect(offers.upsert).not.toHaveBeenCalled();
    expect(notifier.sendDealAlert).not.toHaveBeenCalled();
    expect(alerts.markSent).not.toHaveBeenCalled();
  });

  it("fails closed (no sends) when the baseline loader throws at the send gate", async () => {
    const notifier = {
      sendDealAlert: vi.fn().mockResolvedValue(true),
    };
    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const offers = {
      upsert: vi.fn().mockResolvedValue(undefined),
    };

    await expect(
      sendAlerts([offer], {
        env: { TELEGRAM_CHAT_ID: "-100" },
        loadBaselines: async () => {
          throw new Error("route_baselines unavailable");
        },
        notifier,
        repositories: { alerts, offers },
      }),
    ).rejects.toThrow("route_baselines unavailable");

    expect(offers.upsert).not.toHaveBeenCalled();
    expect(notifier.sendDealAlert).not.toHaveBeenCalled();
    expect(alerts.markSent).not.toHaveBeenCalled();
  });

  it("suppresses delivery when no baseline exists for the route", async () => {
    const notifier = {
      sendDealAlert: vi.fn().mockResolvedValue(true),
    };
    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const offers = {
      upsert: vi.fn().mockResolvedValue(undefined),
    };

    const sentCount = await sendAlerts([offer], {
      env: { TELEGRAM_CHAT_ID: "-100" },
      loadBaselines: async () => new Map<string, BaselineStats>(),
      notifier,
      repositories: { alerts, offers },
    });

    expect(sentCount).toBe(0);
    expect(offers.upsert).not.toHaveBeenCalled();
    expect(notifier.sendDealAlert).not.toHaveBeenCalled();
    expect(alerts.markSent).not.toHaveBeenCalled();
  });

  // ! M1 regression: the NO-INJECTION default loader must honor the merged-env
  // ! kill switch. With BASELINE_SELECTION_ENABLED=false it returns an empty
  // ! map without ever calling getByRoutes, so nothing is upserted or sent.
  it("default loader never queries baselines when disabled (no loadBaselines injection)", async () => {
    getByRoutesMock.mockResolvedValue([freshBaseline()]);
    const notifier = {
      sendDealAlert: vi.fn().mockResolvedValue(true),
    };
    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const offers = {
      upsert: vi.fn().mockResolvedValue(undefined),
    };

    const sentCount = await sendAlerts([offer], {
      env: { BASELINE_SELECTION_ENABLED: false, TELEGRAM_CHAT_ID: "-100" },
      notifier,
      repositories: { alerts, offers },
    });

    expect(sentCount).toBe(0);
    expect(getByRoutesMock).not.toHaveBeenCalled();
    expect(offers.upsert).not.toHaveBeenCalled();
    expect(notifier.sendDealAlert).not.toHaveBeenCalled();
    expect(alerts.markSent).not.toHaveBeenCalled();
  });

  it("default loader queries baselines when enabled (no loadBaselines injection)", async () => {
    getByRoutesMock.mockResolvedValue([freshBaseline()]);
    const notifier = {
      sendDealAlert: vi.fn().mockResolvedValue(true),
    };
    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const offers = {
      upsert: vi.fn().mockResolvedValue(undefined),
    };

    const sentCount = await sendAlerts([offer], {
      env: { BASELINE_SELECTION_ENABLED: true, TELEGRAM_CHAT_ID: "-100" },
      notifier,
      repositories: { alerts, offers },
    });

    expect(sentCount).toBe(1);
    expect(getByRoutesMock).toHaveBeenCalledWith(["EZE-MIA"]);
    expect(offers.upsert).toHaveBeenCalledWith(offer);
    expect(notifier.sendDealAlert).toHaveBeenCalledWith(offer);
    expect(alerts.markSent).toHaveBeenCalledTimes(1);
  });
});
