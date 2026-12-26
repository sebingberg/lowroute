import {
  type BaselineStats,
  buildAlertFingerprint,
  buildOfferFingerprint,
  DEFAULT_ALERT_TEMPLATE_VERSION,
  Money,
  type NormalizedOffer,
  toOfferDto,
} from "@lowroute/domain";
import { describe, expect, it, vi } from "vitest";

import {
  buildDefaultSteps,
  CHAIN_QUEUES,
  type ChainSteps,
  DEAD_LETTER_QUEUE,
  DEFAULT_DISCOVERY_INTERVAL_MIN,
  DISCOVER_QUEUE,
  discoveryCron,
  FETCH_QUEUE,
  type FetchJobData,
  fetchCandidateOffers,
  type QueueJob,
  registerWorker,
  resolveDiscoveryIntervalMin,
  SCORE_QUEUE,
  type ScoreJobData,
  SELECT_QUEUE,
  SEND_QUEUE,
  type SelectJobData,
  type SendJobData,
  type WorkerBoss,
} from "./queue.js";

const silentLogger = {
  error: () => undefined,
  info: () => undefined,
};

const job = (name: string, data: unknown, id = "job-1"): QueueJob => ({ data, id, name });

// ! Real-defaultSteps fixtures: normalized payable $550 vs p20 $600 selects.
const defaultStepsOffer: NormalizedOffer = {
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

// ! Fixed reference time so freshness assertions never race the wall clock:
// ! rows are stamped relative to NOW and the loader is given the same NOW via
// ! guards.now (see the stale/thin test). Previously both used real new Date()
// ! reads, so the "thin" row's freshness flipped with execution timing (L5).
const REFERENCE_NOW = new Date("2026-09-12T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const referenceIso = (msAgo: number): string =>
  new Date(REFERENCE_NOW.getTime() - msAgo).toISOString();

const freshBaseline = (overrides: Partial<BaselineStats> = {}): BaselineStats => ({
  route_key: "EZE-MIA",
  p20: Money.fromDecimal(600, "USD"),
  median: Money.fromDecimal(700, "USD"),
  sample_size: 40,
  updated_at_utc: referenceIso(DAY_MS),
  ...overrides,
});

const createFakeBoss = (sendResult: string | null = "job-id") => {
  const created: { name: string; options?: object }[] = [];
  const handlers = new Map<string, (jobs: QueueJob[]) => Promise<unknown>>();
  const sent: { data: Record<string, unknown>; name: string }[] = [];
  const scheduled: { cron: string; name: string }[] = [];
  const boss: WorkerBoss = {
    createQueue: async (name, options) => {
      created.push({ name, options });
    },
    schedule: async (name, cron) => {
      scheduled.push({ cron, name });
    },
    send: async (name, data) => {
      sent.push({ data, name });
      return sendResult;
    },
    work: async (name, handler) => {
      handlers.set(name, handler);
      return `worker-${name}`;
    },
  };
  return { boss, created, handlers, scheduled, sent };
};

const stubSteps = (overrides: Partial<ChainSteps> = {}): ChainSteps & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    discover: () => {
      calls.push("discover");
      return [];
    },
    fetch: async () => {
      calls.push("fetch");
      return [];
    },
    score: (offers) => {
      calls.push("score");
      return offers;
    },
    select: async (offers) => {
      calls.push("select");
      return offers;
    },
    send: async () => {
      calls.push("send");
      return 0;
    },
    ...overrides,
  };
};

describe("resolveDiscoveryIntervalMin", () => {
  it("defaults when unset", () => {
    expect(resolveDiscoveryIntervalMin({})).toBe(DEFAULT_DISCOVERY_INTERVAL_MIN);
  });

  it("parses valid values", () => {
    expect(resolveDiscoveryIntervalMin({ WORKER_DISCOVERY_INTERVAL_MIN: "45" })).toBe(45);
  });

  it("falls back on invalid values", () => {
    expect(resolveDiscoveryIntervalMin({ WORKER_DISCOVERY_INTERVAL_MIN: "0" })).toBe(
      DEFAULT_DISCOVERY_INTERVAL_MIN,
    );
    expect(resolveDiscoveryIntervalMin({ WORKER_DISCOVERY_INTERVAL_MIN: "-5" })).toBe(
      DEFAULT_DISCOVERY_INTERVAL_MIN,
    );
    expect(resolveDiscoveryIntervalMin({ WORKER_DISCOVERY_INTERVAL_MIN: "soon" })).toBe(
      DEFAULT_DISCOVERY_INTERVAL_MIN,
    );
    // ! parseInt-style truncation must not apply: these are not explicit settings.
    expect(resolveDiscoveryIntervalMin({ WORKER_DISCOVERY_INTERVAL_MIN: "1.5" })).toBe(
      DEFAULT_DISCOVERY_INTERVAL_MIN,
    );
    expect(resolveDiscoveryIntervalMin({ WORKER_DISCOVERY_INTERVAL_MIN: "45minutes" })).toBe(
      DEFAULT_DISCOVERY_INTERVAL_MIN,
    );
    expect(resolveDiscoveryIntervalMin({ WORKER_DISCOVERY_INTERVAL_MIN: "10junk" })).toBe(
      DEFAULT_DISCOVERY_INTERVAL_MIN,
    );
  });
});

describe("discoveryCron", () => {
  it("uses minute steps under an hour", () => {
    expect(discoveryCron(15)).toBe("*/15 * * * *");
  });

  it("uses exact hourly steps and daily for 1440", () => {
    expect(discoveryCron(60)).toBe("0 */1 * * *");
    expect(discoveryCron(360)).toBe("0 */6 * * *");
    expect(discoveryCron(1440)).toBe("0 0 * * *");
  });

  it("rejects intervals with no exact cron form", () => {
    expect(() => discoveryCron(0)).toThrow(RangeError);
    expect(() => discoveryCron(-5)).toThrow(RangeError);
    expect(() => discoveryCron(90)).toThrow(RangeError);
    expect(() => discoveryCron(1500)).toThrow(RangeError);
    // ! Minute steps reset each hour; 7 and 45 would drift off-cadence.
    expect(() => discoveryCron(7)).toThrow(RangeError);
    expect(() => discoveryCron(45)).toThrow(RangeError);
  });
});

describe("registerWorker", () => {
  it("creates the dead-letter queue before chain queues with retry policy", async () => {
    const { boss, created, handlers } = createFakeBoss();

    await registerWorker(boss, stubSteps(), silentLogger);

    expect(created[0]?.name).toBe(DEAD_LETTER_QUEUE);
    expect(created.map((entry) => entry.name).slice(1)).toEqual([...CHAIN_QUEUES]);
    for (const entry of created.slice(1)) {
      expect(entry.options).toMatchObject({
        deadLetter: DEAD_LETTER_QUEUE,
        retryBackoff: true,
        retryLimit: 5,
      });
    }
    expect([...handlers.keys()].sort()).toEqual(
      [DISCOVER_QUEUE, FETCH_QUEUE, SCORE_QUEUE, SELECT_QUEUE, SEND_QUEUE].sort(),
    );
  });

  it("chains discover -> fetch -> score -> select -> send", async () => {
    const { boss, handlers, sent } = createFakeBoss();
    const steps = stubSteps();
    await registerWorker(boss, steps, silentLogger);

    await handlers.get(DISCOVER_QUEUE)?.([
      job(DISCOVER_QUEUE, {
        originQueue: DISCOVER_QUEUE,
        runId: "run-1",
        triggeredAt: "2026-09-12T00:00:00.000Z",
      }),
    ]);
    expect(sent).toHaveLength(1);
    const fetchSent = sent[0];
    expect(fetchSent?.name).toBe(FETCH_QUEUE);

    await handlers.get(FETCH_QUEUE)?.([job(FETCH_QUEUE, fetchSent?.data, "job-2")]);
    const scoreSent = sent[1];
    expect(scoreSent?.name).toBe(SCORE_QUEUE);

    await handlers.get(SCORE_QUEUE)?.([job(SCORE_QUEUE, scoreSent?.data as ScoreJobData, "job-3")]);
    const selectSent = sent[2];
    expect(selectSent?.name).toBe(SELECT_QUEUE);

    await handlers.get(SELECT_QUEUE)?.([
      job(SELECT_QUEUE, selectSent?.data as SelectJobData, "job-4"),
    ]);
    const sendSent = sent[3];
    expect(sendSent?.name).toBe(SEND_QUEUE);

    await handlers.get(SEND_QUEUE)?.([job(SEND_QUEUE, sendSent?.data as SendJobData, "job-5")]);

    expect(steps.calls).toEqual(["discover", "fetch", "score", "select", "send"]);
    const runIds = sent.map((entry) => (entry.data as { runId: string }).runId);
    expect(new Set(runIds).size).toBe(1);
    expect(runIds[0]).toContain("run-1");
    const origins = sent.map((entry) => (entry.data as { originQueue: string }).originQueue);
    expect(origins).toEqual([FETCH_QUEUE, SCORE_QUEUE, SELECT_QUEUE, SEND_QUEUE]);
  });

  it("throws when the chained send is not queued so pg-boss retries", async () => {
    const { boss, handlers } = createFakeBoss(null);
    await registerWorker(boss, stubSteps(), silentLogger);

    await expect(
      handlers.get(DISCOVER_QUEUE)?.([
        job(DISCOVER_QUEUE, {
          originQueue: DISCOVER_QUEUE,
          runId: "run-1",
          triggeredAt: "2026-09-12T00:00:00.000Z",
        }),
      ]),
    ).rejects.toThrow("was not queued");
  });

  it("lets step failures propagate so pg-boss retries then dead-letters", async () => {
    const { boss, handlers } = createFakeBoss();
    const steps = stubSteps({
      fetch: async () => {
        throw new Error("provider exploded");
      },
    });
    await registerWorker(boss, steps, silentLogger);

    const payload = {
      candidates: [],
      originQueue: FETCH_QUEUE,
      runId: "run-1",
    } satisfies FetchJobData;
    await expect(handlers.get(FETCH_QUEUE)?.([job(FETCH_QUEUE, payload)])).rejects.toThrow(
      "provider exploded",
    );
  });

  it("rehydrates offer DTOs to Money before scoring and enqueues JSON-safe data", async () => {
    const { boss, handlers, sent } = createFakeBoss();
    const seenByScore: { quotedMinorUnits: unknown; isMoney: boolean }[] = [];
    const steps = stubSteps({
      score: (offers) => {
        for (const offer of offers) {
          seenByScore.push({
            isMoney: offer.quoted_price instanceof Money,
            quotedMinorUnits: offer.quoted_price.minorUnits,
          });
        }
        return offers;
      },
    });
    await registerWorker(boss, steps, silentLogger);

    const dto = toOfferDto({
      airport_change: false,
      cabin: "economy",
      carry_on_included: true,
      checked_bag_included: false,
      connection_minutes_min: 60,
      departure_date: "2026-10-01",
      destination: "MAD",
      destination_tier: "medium",
      max_layover_hours: 8,
      merchant_country: "US",
      normalized_payable: Money.fromDecimal(500, "USD"),
      origin: "EZE",
      overnight_layover: false,
      payment_path: "merchant_outside_ar",
      provider: "duffel",
      quoted_price: Money.fromDecimal(500, "USD"),
      return_date: "2026-10-15",
      score: 0,
      self_transfer: false,
      separate_tickets: false,
      trip_days: 14,
    });
    const payload = {
      offers: [dto],
      originQueue: SCORE_QUEUE,
      runId: "run-1",
    } satisfies ScoreJobData;
    await handlers.get(SCORE_QUEUE)?.([job(SCORE_QUEUE, payload, "job-3")]);

    expect(seenByScore).toEqual([{ isMoney: true, quotedMinorUnits: 50000n }]);
    expect(sent).toHaveLength(1);
    expect(() => JSON.stringify(sent[0]?.data)).not.toThrow();
  });

  // ! Contract tests exercise the REAL defaultSteps wiring (buildDefaultSteps)
  // ! through registerWorker handlers, not stubSteps.
  it("disabled baseline selection: zero loader calls, nothing selected, empty send payload", async () => {
    const getByRoutes = vi.fn(async () => [freshBaseline()]);
    const steps = buildDefaultSteps({
      env: { BASELINE_SELECTION_ENABLED: false },
      getByRoutes,
    });
    const { boss, handlers, sent } = createFakeBoss();
    await registerWorker(boss, steps, silentLogger);

    const payload = {
      offers: [toOfferDto(defaultStepsOffer)],
      originQueue: SELECT_QUEUE,
      runId: "run-1",
    } satisfies SelectJobData;
    await handlers.get(SELECT_QUEUE)?.([job(SELECT_QUEUE, payload, "job-4")]);

    expect(getByRoutes).not.toHaveBeenCalled();
    const sendSent = sent.find((entry) => entry.name === SEND_QUEUE);
    expect(sendSent).toBeDefined();
    expect((sendSent as unknown as { data: SendJobData }).data.deals).toEqual([]);
  });

  it("enabled baseline selection: loader populates baselines and the deal reaches SEND", async () => {
    const getByRoutes = vi.fn(async () => [freshBaseline()]);
    const steps = buildDefaultSteps({
      env: { BASELINE_SELECTION_ENABLED: true },
      getByRoutes,
      now: REFERENCE_NOW,
    });
    const { boss, handlers, sent } = createFakeBoss();
    await registerWorker(boss, steps, silentLogger);

    const payload = {
      offers: [toOfferDto(defaultStepsOffer)],
      originQueue: SELECT_QUEUE,
      runId: "run-1",
    } satisfies SelectJobData;
    await handlers.get(SELECT_QUEUE)?.([job(SELECT_QUEUE, payload, "job-4")]);

    expect(getByRoutes).toHaveBeenCalledWith(["EZE-MIA"]);
    const sendSent = sent.find((entry) => entry.name === SEND_QUEUE);
    expect(sendSent).toBeDefined();
    expect((sendSent as unknown as { data: SendJobData }).data.deals).toHaveLength(1);
  });

  it("loader throw at select rejects the job and SEND is never enqueued", async () => {
    const getByRoutes = vi.fn(async () => {
      throw new Error("route_baselines unavailable");
    });
    const steps = buildDefaultSteps({
      env: { BASELINE_SELECTION_ENABLED: true },
      getByRoutes,
      now: REFERENCE_NOW,
    });
    const { boss, handlers, sent } = createFakeBoss();
    await registerWorker(boss, steps, silentLogger);

    const payload = {
      offers: [toOfferDto(defaultStepsOffer)],
      originQueue: SELECT_QUEUE,
      runId: "run-1",
    } satisfies SelectJobData;
    await expect(
      handlers.get(SELECT_QUEUE)?.([job(SELECT_QUEUE, payload, "job-4")]),
    ).rejects.toThrow("route_baselines unavailable");

    expect(sent.find((entry) => entry.name === SEND_QUEUE)).toBeUndefined();
  });

  it("stale or thin baseline rows are excluded by the loader guards", async () => {
    const stale = freshBaseline({ updated_at_utc: referenceIso(200 * DAY_MS) });
    const thin = freshBaseline({ sample_size: 5 });
    const getByRoutes = vi.fn(async () => [stale, thin]);
    const steps = buildDefaultSteps({
      env: { BASELINE_SELECTION_ENABLED: true },
      getByRoutes,
      now: REFERENCE_NOW,
    });
    const { boss, handlers, sent } = createFakeBoss();
    await registerWorker(boss, steps, silentLogger);

    const payload = {
      offers: [toOfferDto(defaultStepsOffer)],
      originQueue: SELECT_QUEUE,
      runId: "run-1",
    } satisfies SelectJobData;
    await handlers.get(SELECT_QUEUE)?.([job(SELECT_QUEUE, payload, "job-4")]);

    const sendSent = sent.find((entry) => entry.name === SEND_QUEUE);
    expect(sendSent).toBeDefined();
    expect((sendSent as unknown as { data: SendJobData }).data.deals).toEqual([]);
  });

  // ! L2: one merged env end-to-end. DEAL_PERCENTILE_THRESHOLD=0.5 switches the
  // ! threshold from p20 ($600) to median ($700): a $650 offer is selected AND
  // ! delivered only when the override reaches BOTH select and send. With the
  // ! default 0.2 the same $650 offer is above p20 and selects nothing. The
  // ! SEND handler is driven below so a dropped `env: deps.env` forwarding in
  // ! buildDefaultSteps fails here instead of silently suppressing at send.
  it("applies the env threshold override consistently at select and send", async () => {
    const midPricedOffer = {
      ...defaultStepsOffer,
      normalized_payable: Money.fromDecimal(650, "USD"),
    };
    const getByRoutes = vi.fn(async () => [freshBaseline()]);

    // ! Fake notifier/repositories mirror SendAlertsOptions (send-alerts.ts)
    // ! via the new DefaultStepsDeps forwarding seam; wasSentRecently=false
    // ! so only the threshold gate can suppress.
    const notifier = { sendDealAlert: vi.fn().mockResolvedValue(true) };
    const alerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const offers = { upsert: vi.fn().mockResolvedValue(undefined) };
    const thresholds = {
      notifier,
      repositories: { alerts, offers },
    };

    const withOverride = buildDefaultSteps({
      env: { BASELINE_SELECTION_ENABLED: true, DEAL_PERCENTILE_THRESHOLD: 0.5 },
      getByRoutes,
      now: REFERENCE_NOW,
      ...thresholds,
    });
    const enabled = createFakeBoss();
    await registerWorker(enabled.boss, withOverride, silentLogger);
    await enabled.handlers.get(SELECT_QUEUE)?.([
      job(
        SELECT_QUEUE,
        {
          offers: [toOfferDto(midPricedOffer)],
          originQueue: SELECT_QUEUE,
          runId: "run-1",
        } satisfies SelectJobData,
        "job-4",
      ),
    ]);
    const selectedSend = enabled.sent.find((entry) => entry.name === SEND_QUEUE);
    expect((selectedSend as unknown as { data: SendJobData }).data.deals).toHaveLength(1);

    // ! Drive SEND with exactly the enqueued payload: the $650 offer must be
    // ! delivered (median $700 threshold), not suppressed by the default p20.
    const sendPayload = (selectedSend as unknown as { data: SendJobData }).data;
    await enabled.handlers.get(SEND_QUEUE)?.([job(SEND_QUEUE, sendPayload, "job-5")]);

    expect(notifier.sendDealAlert).toHaveBeenCalledTimes(1);
    expect(notifier.sendDealAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        normalized_payable: expect.objectContaining({ amount: 650 }),
      }),
    );
    expect(offers.upsert).toHaveBeenCalledTimes(1);
    const deliveredOffer = notifier.sendDealAlert.mock.calls[0]?.[0] as NormalizedOffer;
    expect(deliveredOffer.normalized_payable.amount).toBe(650);
    const offerFingerprint = buildOfferFingerprint(deliveredOffer);
    const alertFingerprint = buildAlertFingerprint(
      offerFingerprint,
      "",
      DEFAULT_ALERT_TEMPLATE_VERSION,
    );
    expect(alerts.markSent).toHaveBeenCalledWith(alertFingerprint, offerFingerprint);
    // ! markSent only after a successful send: order assertion via mock calls.
    expect(notifier.sendDealAlert.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      alerts.markSent.mock.invocationCallOrder[0] ?? 0,
    );

    // ! Same wiring, default threshold (p20 $600 < $650): nothing selected.
    const defaultNotifier = { sendDealAlert: vi.fn().mockResolvedValue(true) };
    const defaultAlerts = {
      markSent: vi.fn().mockResolvedValue(undefined),
      wasSentRecently: vi.fn().mockResolvedValue(false),
    };
    const defaultOffers = { upsert: vi.fn().mockResolvedValue(undefined) };
    const withDefault = buildDefaultSteps({
      env: { BASELINE_SELECTION_ENABLED: true },
      getByRoutes,
      now: REFERENCE_NOW,
      notifier: defaultNotifier,
      repositories: { alerts: defaultAlerts, offers: defaultOffers },
    });
    const plain = createFakeBoss();
    await registerWorker(plain.boss, withDefault, silentLogger);
    await plain.handlers.get(SELECT_QUEUE)?.([
      job(
        SELECT_QUEUE,
        {
          offers: [toOfferDto(midPricedOffer)],
          originQueue: SELECT_QUEUE,
          runId: "run-1",
        } satisfies SelectJobData,
        "job-4",
      ),
    ]);
    const unselectedSend = plain.sent.find((entry) => entry.name === SEND_QUEUE);
    expect((unselectedSend as unknown as { data: SendJobData }).data.deals).toEqual([]);

    // ! Drive SEND on the empty payload too: nothing to deliver, so the
    // ! notifier stays silent regardless of threshold.
    const emptyPayload = (unselectedSend as unknown as { data: SendJobData }).data;
    await plain.handlers.get(SEND_QUEUE)?.([job(SEND_QUEUE, emptyPayload, "job-5")]);
    expect(defaultNotifier.sendDealAlert).not.toHaveBeenCalled();
  });

  // ! L4 end-to-end: lowercase offer codes survive the DTO boundary and still
  // ! match the uppercase stored baseline via the canonical route key.
  it("matches a lowercase offer end-to-end against an uppercase baseline", async () => {
    const getByRoutes = vi.fn(async () => [freshBaseline()]);
    const steps = buildDefaultSteps({
      env: { BASELINE_SELECTION_ENABLED: true },
      getByRoutes,
      now: REFERENCE_NOW,
    });
    const { boss, handlers, sent } = createFakeBoss();
    await registerWorker(boss, steps, silentLogger);

    const lowercaseOffer = { ...defaultStepsOffer, origin: "eze", destination: "mia" };
    const payload = {
      offers: [toOfferDto(lowercaseOffer)],
      originQueue: SELECT_QUEUE,
      runId: "run-1",
    } satisfies SelectJobData;
    await handlers.get(SELECT_QUEUE)?.([job(SELECT_QUEUE, payload, "job-4")]);

    expect(getByRoutes).toHaveBeenCalledWith(["EZE-MIA"]);
    const sendSent = sent.find((entry) => entry.name === SEND_QUEUE);
    expect(sendSent).toBeDefined();
    expect((sendSent as unknown as { data: SendJobData }).data.deals).toHaveLength(1);
  });
});

describe("fetchCandidateOffers", () => {
  const search = {
    origin: "EZE",
    destination: "MAD",
    departure_date: "2026-10-01",
    return_date: "2026-10-15",
    cabin: "economy" as const,
    adults: 1 as const,
    max_layover_hours: 8,
  };
  it("fans out one candidate per search request through the provider adapter path", async () => {
    const offerFor = (provider: "duffel" | "kiwi" | "travelpayouts", id: string) => ({
      provider,
      id,
      origin: "EZE",
      destination: "MAD",
      departure_date: "2026-10-01",
      return_date: "2026-10-15",
      merchant_country: "US",
      currency: "USD",
      quoted_amount: 500,
      risk: {
        self_transfer: false,
        separate_tickets: false,
        airport_change: false,
        overnight_layover: false,
        checked_bag_included: false,
        carry_on_included: true,
        connection_minutes_min: 60,
      },
      raw_ref: `${provider}:${id}`,
    });
    const stubProbe = (provider: "duffel" | "kiwi" | "travelpayouts", ids: string[]) => ({
      run: vi.fn(async () => ({
        provider,
        searched_at_utc: "2026-09-12T00:00:00.000Z",
        request: search,
        offers: ids.map((id) => offerFor(provider, id)),
      })),
    });
    const probes = {
      duffel: stubProbe("duffel", ["d1"]),
      kiwi: stubProbe("kiwi", []),
      travelpayouts: stubProbe("travelpayouts", []),
    };
    const candidates = [
      {
        origin: "EZE",
        destination: "MAD",
        departure_date: "2026-10-01",
        min_trip_days: 7,
        max_trip_days: 14,
      },
      {
        origin: "EZE",
        destination: "MAD",
        departure_date: "2026-11-01",
        min_trip_days: 7,
        max_trip_days: 14,
      },
    ];

    const offers = await fetchCandidateOffers(candidates, {
      probes,
      env: { DUFFEL_API_KEY: "duffel-key", KIWI_API_KEY: "kiwi-key", TRAVELPAYOUTS_TOKEN: "tp" },
    });

    expect(offers).toHaveLength(2);
    expect(offers[0]?.quoted_price).toBeInstanceOf(Money);
    expect(offers[0]?.trip_days).toBe(14);
    expect(probes.duffel.run).toHaveBeenCalledTimes(2);
    expect(probes.duffel.run).toHaveBeenCalledWith(
      expect.objectContaining({ origin: "EZE", destination: "MAD", departure_date: "2026-10-01" }),
      expect.objectContaining({ apiKey: "duffel-key" }),
    );
  });
});
