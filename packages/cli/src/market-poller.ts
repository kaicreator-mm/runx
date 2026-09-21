/**
 * MarketPollerHandle — periodic provider×region offer polling (定时器), driven
 * entirely from the admin UI (报价 page): adjustable interval, manual refresh,
 * latest snapshot kept in memory for display. Prices come from each provider's
 * listOffers (the same market-data path `ecf offers` uses on demand).
 *
 * Lives in the CLI (composition root §21) — only it may import the System.
 */
import { ComputeRequirementSchema } from "@ecf/contracts";
import type { MarketHistoryPoint, MarketPollerHandle, MarketRegionSnapshot } from "@ecf/admin";
import type { System } from "./compose.ts";

const MIN_INTERVAL_MS = 30_000;
const MAX_INTERVAL_MS = 86_400_000;
/** 每轮一条的报价历史环形缓冲上限。 */
export const MAX_HISTORY_POINTS = 200;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createMarketPoller(system: System, log: (msg: string) => void): MarketPollerHandle {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let intervalMs = 5 * 60_000;
  let running = false;
  let runs = 0;
  let lastRunAt: string | null = null;
  let lastError: string | null = null;
  let durationMs: number | null = null;
  let regions: MarketRegionSnapshot[] = [];
  let history: MarketHistoryPoint[] = [];
  let polling = false;

  async function pollOnce(): Promise<void> {
    if (polling) return; // never overlap runs
    polling = true;
    try {
      await runPoll();
    } finally {
      polling = false;
    }
  }

  async function runPoll(): Promise<void> {
    const started = Date.now();
    let runError: string | null = null;
    // Minimal requirement: rank nothing out — we want the RAW menu per region.
    const baseReq = ComputeRequirementSchema.parse({
      cpu: 1,
      memory_gib: 1,
      max_seconds: 3600,
      interruptible: true,
      regions: [],
      billing: ["spot", "on_demand"],
    });
    // All provider×region queries in parallel (a full serial sweep took 4+
    // minutes live; each provider fans out internally per region too).
    const jobs: Promise<MarketRegionSnapshot>[] = [];
    for (const provider of system.registry.list()) {
      for (const region of provider.defaultRegions()) {
        jobs.push(
          (async () => {
            try {
              const offers = await provider.listOffers({ ...baseReq, regions: [region] });
              const top = [...offers]
                .sort((a, b) => a.price_per_hour - b.price_per_hour)
                .slice(0, 3)
                .map((o) => ({
                  instance_type: o.instance_type,
                  vcpu: o.vcpu,
                  memory_gib: o.memory_gib,
                  billing: o.billing,
                  price_per_hour: o.price_per_hour,
                  currency: o.currency,
                  interruption_rate: o.interruption_rate ?? null,
                }));
              return { provider: provider.name, region, offers: offers.length, top, error: null };
            } catch (err) {
              runError = `${provider.name}/${region}: ${errMessage(err)}`;
              return { provider: provider.name, region, offers: 0, top: [], error: errMessage(err) };
            }
          })(),
        );
      }
    }
    regions = await Promise.all(jobs);
    // 报价历史:每轮一条,记录各 provider×region 的最低 Spot 单价(无 spot 报价则 null)。
    const point: MarketHistoryPoint = {
      at: new Date().toISOString(),
      regions: regions.map((r) => {
        const spots = r.top.filter((o) => o.billing === "spot").map((o) => o.price_per_hour);
        return { provider: r.provider, region: r.region, min_spot: spots.length > 0 ? Math.min(...spots) : null };
      }),
    };
    history.push(point);
    if (history.length > MAX_HISTORY_POINTS) history = history.slice(history.length - MAX_HISTORY_POINTS);
    runs += 1;
    lastRunAt = new Date().toISOString();
    lastError = runError;
    durationMs = Date.now() - started;
    if (runError) log(`[market] poll error: ${runError}`);
  }

  function arm(): void {
    timer = setTimeout(() => {
      void pollOnce().finally(arm);
    }, intervalMs);
  }

  return {
    status() {
      return {
        running,
        intervalMs,
        runs,
        lastRunAt,
        lastError,
        durationMs,
        regions: regions.map((r) => ({ ...r })),
        history: history.map((h) => ({ ...h, regions: [...h.regions] })),
      };
    },
    start(ms: number): void {
      if (!Number.isFinite(ms)) throw new Error("轮询间隔无效");
      intervalMs = Math.min(Math.max(Math.floor(ms), MIN_INTERVAL_MS), MAX_INTERVAL_MS);
      if (timer) clearTimeout(timer);
      running = true;
      arm();
      // immediate first run so the page has data without waiting a full interval
      void pollOnce();
      log(`[market] poller started: every ${Math.round(intervalMs / 1000)}s`);
    },
    stop(): void {
      if (timer) clearTimeout(timer);
      timer = null;
      running = false;
      log("[market] poller stopped");
    },
    async pollNow(): Promise<void> {
      await pollOnce();
    },
  };
}
