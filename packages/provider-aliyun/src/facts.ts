/**
 * Provider facts (§7.2 provider-level fields, §8.2) and the Aliyun constants
 * learned from live runs of the Python predecessor
 * (spotpick-ref/docs/05-aliyun.md, docs/design.md).
 */
import { ProviderFactsSchema } from "@ecf/contracts";
import type { ProviderFacts } from "@ecf/contracts";

export const PROVIDER_NAME = "aliyun";

/** Default regions, ported from the validated Python predecessor. */
export const DEFAULT_REGIONS: readonly string[] = [
  "cn-hongkong",
  "cn-hangzhou",
  "cn-shanghai",
  "cn-beijing",
  "cn-shenzhen",
  "ap-southeast-1",
];

/** DescribeInstanceTypes is a global API; any regional endpoint works. */
export const CATALOG_REGION = "cn-hangzhou";

/**
 * Spot protection period: RunInstances SpotDuration=1 → ECS will not reclaim
 * the instance within the first hour (PROTECTION_HOURS=1 in Python; §8.4).
 */
export const PROTECTION_SECONDS = 3600;

/**
 * Spot interruption notice: Aliyun announces reclamation roughly 5 minutes
 * ahead (metadata `spot/termination-time` on the node + system events via
 * DescribeInstanceHistoryEvents). Documented as approximate — the exact lead
 * time is not contractual (docs/05-aliyun.md "回收通知").
 */
export const NOTICE_SECONDS = 300;

/**
 * AutoReleaseTime must be at least 30 minutes in the future (Aliyun API rule)
 * → minimum renew/TTL lead (§17.4 deadman switch).
 */
export const TTL_MIN_LEAD_SECONDS = 1800;

/**
 * ECS refuses DeleteInstance with IncorrectInstanceStatus.Initializing for
 * about a minute after launch even while status reads Running
 * (docs/05-aliyun.md "释放慢是因为创建后约 60 秒内不能删除") → practical
 * minimum lifetime of any instance.
 */
export const MIN_LIFETIME_SECONDS = 60;

/**
 * Billing: post-paid and spot instances are billed per second from creation
 * (including the protection hour — releasing early stops billing), so there is
 * no minimum billable amount; increment is 1 second.
 */
export const MIN_BILLABLE_SECONDS = 0;
export const BILLING_INCREMENT_SECONDS = 1;

export const DEFAULT_MAX_TYPES_PER_REGION = 30;
export const DEFAULT_WORKERS = 6;
/** Public bandwidth (Mbps) when — and only when — a launch explicitly asks for a public IP (§10.1 default is private). */
export const DEFAULT_PUBLIC_BANDWIDTH_MBPS = 10;

/**
 * Provider-level facts consumed by the catalog/engine (§18: provider billing
 * rules + interruption metadata).
 */
export function providerFacts(regions: readonly string[] = DEFAULT_REGIONS): ProviderFacts {
  return ProviderFactsSchema.parse({
    provider: PROVIDER_NAME,
    regions: [...regions],
    supports: {
      spot: true,
      on_demand: true,
      dry_run: true, // RunInstances DryRun (docs/design.md D5)
      auto_release_time: true, // §17.4 provider-side deadman switch
      private_ip_only: true, // workers default to NO public IPv4 (§10.1, AC3)
      spot_interruption_notice: true, // ~5 min via metadata + system events (approximate)
    },
    billing_rules: {
      min_billable_seconds: MIN_BILLABLE_SECONDS,
      billing_increment_seconds: BILLING_INCREMENT_SECONDS,
      currency: "CNY",
    },
    interruption: {
      protection_seconds_default: PROTECTION_SECONDS,
      notice_seconds: NOTICE_SECONDS,
    },
    ttl: {
      min_lead_seconds: TTL_MIN_LEAD_SECONDS,
      max_seconds: null, // AutoReleaseTime accepts up to ~3 years out; no practical cap for MVP
    },
  });
}
