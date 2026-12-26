import { randomUUID } from "node:crypto";
import { type Env, readEnv } from "@lowroute/config";
import { fromOfferDto, type NormalizedOffer, type OfferDto, toOfferDto } from "@lowroute/domain";
import { baselinesRepository } from "@lowroute/persistence";
import type { NormalizedSearchRequest } from "@lowroute/providers";
import {
  type Queue as BossQueue,
  type ScheduleOptions as BossScheduleOptions,
  type SendOptions as BossSendOptions,
  PgBoss,
} from "pg-boss";
import { pino } from "pino";

import { type Candidate, discoverCandidates } from "./jobs/discover-candidates.js";
import { type FetchOffersDeps, fetchOffers } from "./jobs/fetch-offers.js";
import {
  type LoadBaselinesDeps,
  loadBaselinesByRoute,
  routeKeyFor,
} from "./jobs/load-baselines.js";
import { scoreOffers } from "./jobs/score-offers.js";
import { selectDeals } from "./jobs/select-deals.js";
import { type SendAlertsOptions, sendAlerts } from "./jobs/send-alerts.js";

export const DISCOVER_QUEUE = "lowroute.discover";
export const FETCH_QUEUE = "lowroute.fetch";
export const SCORE_QUEUE = "lowroute.score";
export const SELECT_QUEUE = "lowroute.select";
export const SEND_QUEUE = "lowroute.send";
export const DEAD_LETTER_QUEUE = "lowroute.dead-letter";

export const CHAIN_QUEUES = [
  DISCOVER_QUEUE,
  FETCH_QUEUE,
  SCORE_QUEUE,
  SELECT_QUEUE,
  SEND_QUEUE,
] as const;

// ! Keep retry/dead-letter policy here so the replay script reuses the same values.
export const DEFAULT_RETRY_LIMIT = 5;
export const DEFAULT_RETRY_DELAY_SECONDS = 30;
export const DEFAULT_DISCOVERY_INTERVAL_MIN = 360;

export type DiscoverJobData = {
  readonly originQueue: string;
  readonly runId: string;
  readonly triggeredAt: string;
};

export type FetchJobData = {
  readonly candidates: Candidate[];
  readonly originQueue: string;
  readonly runId: string;
};

export type ScoreJobData = {
  // ! Offers cross pg-boss as JSON-safe DTOs (Money.minorUnits is bigint and
  // ! JSON.stringify throws on bigint); the score handler rehydrates them.
  readonly offers: OfferDto[];
  readonly originQueue: string;
  readonly runId: string;
};

export type SelectJobData = {
  readonly offers: OfferDto[];
  readonly originQueue: string;
  readonly runId: string;
};

export type SendJobData = {
  readonly deals: OfferDto[];
  readonly originQueue: string;
  readonly runId: string;
};

export type QueueJob = {
  readonly data: unknown;
  readonly id: string;
  readonly name: string;
};

export type WorkerLogger = {
  readonly error: (payload: Record<string, unknown>, message: string) => void;
  readonly info: (payload: Record<string, unknown>, message: string) => void;
};

export type WorkerBoss = {
  readonly createQueue: (name: string, options?: BossQueue) => Promise<void>;
  readonly schedule: (
    name: string,
    cron: string,
    data?: object,
    options?: BossScheduleOptions,
  ) => Promise<void>;
  readonly send: (
    name: string,
    data: Record<string, unknown>,
    options?: BossSendOptions,
  ) => Promise<string | null>;
  readonly work: (name: string, handler: (jobs: QueueJob[]) => Promise<unknown>) => Promise<string>;
};

export type ChainSteps = {
  readonly discover: () => Candidate[];
  readonly fetch: (candidates: Candidate[]) => Promise<NormalizedOffer[]>;
  readonly score: (offers: NormalizedOffer[]) => NormalizedOffer[];
  readonly select: (offers: NormalizedOffer[]) => Promise<NormalizedOffer[]>;
  readonly send: (deals: NormalizedOffer[]) => Promise<number>;
};

const workerLogger = pino({ name: "lowroute-worker" });

const sendOptions = (): BossSendOptions => ({
  deadLetter: DEAD_LETTER_QUEUE,
  retryBackoff: true,
  retryDelay: DEFAULT_RETRY_DELAY_SECONDS,
  retryLimit: DEFAULT_RETRY_LIMIT,
});

const addDaysToDateOnly = (dateOnly: string, days: number): string => {
  const date = new Date(`${dateOnly}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const toSearchRequest = (
  candidate: Candidate,
  maxLayoverHours: number,
): NormalizedSearchRequest => ({
  adults: 1,
  cabin: "economy",
  departure_date: candidate.departure_date,
  destination: candidate.destination,
  max_layover_hours: maxLayoverHours,
  origin: candidate.origin,
  return_date: addDaysToDateOnly(candidate.departure_date, candidate.max_trip_days),
});

// ! Production fetch path: one discovery candidate fans out to one search
// ! request per provider via fetchOffers (probe errors ride along per
// ! provider; an unexpected throw fails the job so pg-boss retries).
export const fetchCandidateOffers = async (
  candidates: Candidate[],
  deps: FetchOffersDeps = {},
): Promise<NormalizedOffer[]> => {
  const env = readEnv(process.env);
  const perCandidate = await Promise.all(
    candidates.map(async (candidate) => {
      const output = await fetchOffers(
        { search: toSearchRequest(candidate, env.MAX_LAYOVER_HOURS) },
        deps,
      );
      return output.offers;
    }),
  );
  return perCandidate.flat();
};

// ! Test seam for the real defaultSteps wiring: env override per call, a
// ! fakeable baseline repository, and an optional fixed loader `now` so
// ! freshness tests are deterministic (production defaults to wall clock).
// ! Production callers use no arguments and get process.env + baselinesRepository.
export type DefaultStepsDeps = {
  readonly env?: Partial<Env>;
  readonly getByRoutes?: LoadBaselinesDeps["getByRoutes"];
  readonly notifier?: SendAlertsOptions["notifier"];
  readonly now?: Date;
  readonly repositories?: SendAlertsOptions["repositories"];
};

export const buildDefaultSteps = (deps: DefaultStepsDeps = {}): ChainSteps => {
  const getByRoutes = deps.getByRoutes ?? baselinesRepository.getByRoutes;
  // ! ONE merged env per step invocation (L2): the same object feeds the
  // ! loader guards, selectDeals threshold config, and sendAlerts (which
  // ! re-merges process.env with this override identically). No step may
  // ! re-read process.env behind the override's back.
  const mergedEnv = (): Env => ({ ...readEnv(process.env), ...deps.env });
  const loadForOffers = async (
    offers: NormalizedOffer[],
  ): Promise<Map<string, import("@lowroute/domain").BaselineStats>> => {
    const env = mergedEnv();
    if (!env.BASELINE_SELECTION_ENABLED) {
      // ! Default-off worker kill switch: no baseline DB queries in either
      // ! step, and selectDeals sees baseline=null for every offer (selects
      // ! nothing). Independent of TELEGRAM_ALERTS_ENABLED / ALERT_DRY_RUN,
      // ! which gate only the Telegram notifier at sendAlerts.
      return new Map();
    }
    return loadBaselinesByRoute(
      offers.map(routeKeyFor),
      {
        maxAgeDays: env.BASELINE_MAX_AGE_DAYS,
        minSampleSize: env.BASELINE_MIN_SAMPLE_SIZE,
        now: deps.now,
      },
      { getByRoutes },
    );
  };

  return {
    discover: () => discoverCandidates(),
    fetch: (candidates) => fetchCandidateOffers(candidates),
    score: (offers) => scoreOffers(offers),
    // ! Selection contract (AGENTS.md): shouldAlert only; cooldown/delivery
    // ! gating lives at the send boundary (sendAlerts). Loader failures
    // ! propagate so pg-boss retries/dead-letters instead of selecting on an
    // ! empty map (fail-closed). When disabled, loadForOffers returns an
    // ! empty map with zero DB queries (preserves the pre-Phase-0 behavior:
    // ! shouldAlert(null baseline) is false, so nothing is selected).
    select: async (offers) =>
      selectDeals(offers, await loadForOffers(offers), { env: mergedEnv() }),
    // ! The send step re-loads baselines through the same loader (option (a)):
    // ! the send payload carries only deals, so delivery gating needs its own
    // ! lookup. Fail-closed: loader/gate errors reject the job, nothing sent.
    // ! The deps.getByRoutes seam overrides the repository here too, so tests
    // ! exercising buildDefaultSteps never touch Postgres at either step.
    send: (deals) =>
      sendAlerts(deals, {
        env: deps.env,
        loadBaselines: (sendOffers) => loadForOffers(sendOffers),
        notifier: deps.notifier,
        repositories: deps.repositories,
      } satisfies SendAlertsOptions),
  };
};

export const defaultSteps: ChainSteps = buildDefaultSteps();

export const resolveDiscoveryIntervalMin = (input: NodeJS.ProcessEnv = process.env): number => {
  // ! parseInt would truncate "1.5" to 1 or "45minutes" to 45; only a full
  // ! digit string counts as an explicit setting, anything else falls back.
  const raw = input.WORKER_DISCOVERY_INTERVAL_MIN ?? "";
  if (!/^\d+$/.test(raw)) {
    return DEFAULT_DISCOVERY_INTERVAL_MIN;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_DISCOVERY_INTERVAL_MIN;
};

export const discoveryCron = (intervalMin: number): string => {
  if (!Number.isInteger(intervalMin) || intervalMin <= 0) {
    throw new RangeError(`WORKER_DISCOVERY_INTERVAL_MIN must be a positive integer`);
  }
  if (intervalMin < 60) {
    // ! cron minute steps reset each hour, so 45 would run at :45 then :00
    // ! (a 15-minute gap). Only admit steps that divide the hour evenly.
    if (60 % intervalMin !== 0) {
      throw new RangeError(
        `WORKER_DISCOVERY_INTERVAL_MIN=${intervalMin} has no exact cron form (sub-hour values must divide 60)`,
      );
    }
    return `*/${intervalMin} * * * *`;
  }
  if (intervalMin === 24 * 60) {
    return "0 0 * * *";
  }
  if (intervalMin < 24 * 60 && intervalMin % 60 === 0) {
    return `0 */${intervalMin / 60} * * *`;
  }
  throw new RangeError(
    `WORKER_DISCOVERY_INTERVAL_MIN=${intervalMin} has no exact cron form (use <60, an hourly multiple, or 1440)`,
  );
};

const sendNext = async (
  boss: WorkerBoss,
  logger: WorkerLogger,
  queue: string,
  data: Record<string, unknown>,
  context: Record<string, unknown>,
): Promise<void> => {
  const nextJobId = await boss.send(queue, data, sendOptions());
  if (nextJobId === null) {
    logger.error({ queue, ...context }, "chained job was not queued");
    // ! Throw so pg-boss retries with backoff, then dead-letters. Resolving
    // ! here would silently drop the rest of the chain.
    throw new Error(`chained job was not queued: ${queue}`);
  }
};

export const registerWorker = async (
  boss: WorkerBoss,
  steps: ChainSteps = defaultSteps,
  logger: WorkerLogger = workerLogger,
): Promise<void> => {
  // ! The dead-letter queue must exist before chain queues reference it (pg-boss FK).
  await boss.createQueue(DEAD_LETTER_QUEUE, { name: DEAD_LETTER_QUEUE });
  for (const name of CHAIN_QUEUES) {
    await boss.createQueue(name, { name, ...sendOptions() });
  }

  await boss.work(DISCOVER_QUEUE, async (jobs) => {
    for (const job of jobs) {
      const data = job.data as DiscoverJobData;
      // ! triggeredAt is restamped at fire time; the scheduled payload carries boot time.
      const firedAt = new Date().toISOString();
      const runId = `${data.runId}:${job.id}`;
      logger.info(
        { jobId: job.id, queue: DISCOVER_QUEUE, runId, triggeredAt: firedAt },
        "discover started",
      );
      const candidates = steps.discover();
      await sendNext(
        boss,
        logger,
        FETCH_QUEUE,
        { candidates, originQueue: FETCH_QUEUE, runId },
        { jobId: job.id, runId },
      );
      logger.info(
        { candidateCount: candidates.length, jobId: job.id, queue: DISCOVER_QUEUE, runId },
        "discover completed",
      );
    }
  });

  await boss.work(FETCH_QUEUE, async (jobs) => {
    for (const job of jobs) {
      const data = job.data as FetchJobData;
      logger.info(
        {
          candidateCount: data.candidates.length,
          jobId: job.id,
          queue: FETCH_QUEUE,
          runId: data.runId,
        },
        "fetch started",
      );
      const offers = await steps.fetch(data.candidates);
      await sendNext(
        boss,
        logger,
        SCORE_QUEUE,
        { offers: offers.map(toOfferDto), originQueue: SCORE_QUEUE, runId: data.runId },
        { jobId: job.id },
      );
      logger.info(
        { jobId: job.id, offerCount: offers.length, queue: FETCH_QUEUE, runId: data.runId },
        "fetch completed",
      );
    }
  });

  await boss.work(SCORE_QUEUE, async (jobs) => {
    for (const job of jobs) {
      const data = job.data as ScoreJobData;
      logger.info(
        { jobId: job.id, offerCount: data.offers.length, queue: SCORE_QUEUE, runId: data.runId },
        "score started",
      );
      const offers = steps.score(data.offers.map(fromOfferDto));
      await sendNext(
        boss,
        logger,
        SELECT_QUEUE,
        { offers: offers.map(toOfferDto), originQueue: SELECT_QUEUE, runId: data.runId },
        { jobId: job.id },
      );
      logger.info(
        { jobId: job.id, offerCount: offers.length, queue: SCORE_QUEUE, runId: data.runId },
        "score completed",
      );
    }
  });

  await boss.work(SELECT_QUEUE, async (jobs) => {
    for (const job of jobs) {
      const data = job.data as SelectJobData;
      logger.info(
        { jobId: job.id, offerCount: data.offers.length, queue: SELECT_QUEUE, runId: data.runId },
        "select started",
      );
      const deals = await steps.select(data.offers.map(fromOfferDto));
      await sendNext(
        boss,
        logger,
        SEND_QUEUE,
        { deals: deals.map(toOfferDto), originQueue: SEND_QUEUE, runId: data.runId },
        { jobId: job.id },
      );
      logger.info(
        { dealCount: deals.length, jobId: job.id, queue: SELECT_QUEUE, runId: data.runId },
        "select completed",
      );
    }
  });

  await boss.work(SEND_QUEUE, async (jobs) => {
    for (const job of jobs) {
      const data = job.data as SendJobData;
      logger.info(
        { dealCount: data.deals.length, jobId: job.id, queue: SEND_QUEUE, runId: data.runId },
        "send started",
      );
      const sentCount = await steps.send(data.deals.map(fromOfferDto));
      logger.info(
        {
          dealCount: data.deals.length,
          jobId: job.id,
          queue: SEND_QUEUE,
          runId: data.runId,
          sentCount,
        },
        "send completed",
      );
    }
  });
};

export const startWorker = async (
  connectionString: string = process.env.DATABASE_URL ??
    "postgres://postgres:postgres@localhost:5432/lowroute",
): Promise<PgBoss> => {
  const boss = new PgBoss({
    application_name: "lowroute-worker",
    connectionString,
    schema: "pgboss",
  });
  boss.on("error", (error: Error) => {
    workerLogger.error({ error: error.message }, "pg-boss error");
  });
  await boss.start();
  await registerWorker(boss);
  const intervalMin = resolveDiscoveryIntervalMin();
  const triggeredAt = new Date().toISOString();
  await boss.schedule(
    DISCOVER_QUEUE,
    discoveryCron(intervalMin),
    { originQueue: DISCOVER_QUEUE, runId: "scheduled", triggeredAt },
    sendOptions(),
  );
  const runId = randomUUID();
  // ! Stable singleton key: concurrent boots enqueue a single kickoff run.
  // ! A deduped (null) kickoff is fine; the worker still serves scheduled ticks.
  await boss.send(
    DISCOVER_QUEUE,
    { originQueue: DISCOVER_QUEUE, runId, triggeredAt },
    {
      ...sendOptions(),
      singletonKey: "lowroute.discover:boot",
      singletonSeconds: intervalMin * 60,
    },
  );
  workerLogger.info({ intervalMin, runId }, "worker started");
  return boss;
};
