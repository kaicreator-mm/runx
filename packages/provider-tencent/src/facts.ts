/**
 * Tencent provider facts (§7.2 provider-level fields, §8.2).
 *
 * Documented assumptions about the Tencent CVM platform:
 * - Spot (SPOTPAID) has NO protection period: Tencent can reclaim at any time
 *   → protection_seconds_default 0. Reclamation notice is ~5 minutes, delivered
 *   via instance metadata (not via a CVM API action in this SDK — there is no
 *   DescribeSpotInstanceState), so the node agent is the intended consumer.
 * - CVM HAS a provider-side deadman switch via the action-timer API family
 *   (ImportInstancesActionTimer: 定时销毁, TimerAction "TerminateInstances").
 *   With the deadman enabled (default), supports.auto_release_time is true and
 *   ttl.min_lead_seconds is 300 — the API documents that ActionTime must be
 *   more than 5 minutes in the future. With `actionTimerDeadman: false` the
 *   facts report false/0 and TTL enforcement falls back to the control-plane
 *   sweeper + node-agent local reaper (§17.4 fallback path); lifecycle renew()
 *   then returns "unsupported".
 * - The installed SDK's RunInstancesRequest exposes a `DryRun` field, but it is
 *   undocumented/unverified for CVM; per release-qualification guidance we
 *   report dry_run false until verified against the real API.
 * - Billing: POSTPAID_BY_HOUR and SPOTPAID instances settle per hour; a
 *   release inside the first hour is still charged for the hour →
 *   min_billable_seconds 3600, billing_increment_seconds 3600, currency CNY.
 */
import type { ProviderFacts } from "@ecf/contracts";
import { ProviderFactsSchema } from "@ecf/contracts";

/** Mainland + HK regions ECF considers by default (§P10: one primary provider/region, but offers span these). */
export const TENCENT_DEFAULT_REGIONS: readonly string[] = [
  "ap-guangzhou",
  "ap-shanghai",
  "ap-beijing",
  "ap-chengdu",
  "ap-chongqing",
  "ap-hongkong",
];

/** Spot reclamation notice Tencent publishes via instance metadata (~5 min). */
export const TENCENT_SPOT_NOTICE_SECONDS = 300;

export interface TencentFactsOptions {
  /** Provider-side deadman via CVM action timers (default true, §17.4). */
  actionTimerDeadman?: boolean;
}

export function tencentProviderFacts(opts: TencentFactsOptions = {}): ProviderFacts {
  const deadman = opts.actionTimerDeadman ?? true;
  return ProviderFactsSchema.parse({
    provider: "tencent",
    regions: [...TENCENT_DEFAULT_REGIONS],
    supports: {
      spot: true,
      on_demand: true,
      dry_run: false, // see module docs: SDK field exists but is unverified
      auto_release_time: deadman, // CVM action timer (定时销毁) when enabled
      private_ip_only: true, // §10.1 default: InternetMaxBandwidthOut=0
      spot_interruption_notice: true, // ~5 min via instance metadata
    },
    billing_rules: {
      min_billable_seconds: 3600,
      billing_increment_seconds: 3600,
      currency: "CNY",
    },
    interruption: {
      protection_seconds_default: 0,
      notice_seconds: TENCENT_SPOT_NOTICE_SECONDS,
    },
    ttl: {
      // ActionTime must be > now + 5 min (documented API constraint);
      // no provider-side TTL at all when the deadman is disabled.
      min_lead_seconds: deadman ? 300 : 0,
    },
  });
}
