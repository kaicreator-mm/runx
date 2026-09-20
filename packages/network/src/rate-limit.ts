/**
 * Rate limiting (§10.2 gateway rate limit duty, §10.5 max_mbps) and the
 * in-process programmatic egress wrapper.
 *
 * `createFetchLikeWrapper` is the programmatic sibling of the Regional Egress
 * Gateway: the gateway enforces §10 at L7 for proxied traffic; this wrapper
 * enforces the same policy for in-process fetch-like calls (control plane,
 * agent-side tooling), using an injected fetch — never the real network
 * (conventions rule 7).
 */
import {
  EcfError,
  type DestinationCategory,
  type EgressPolicy,
  type NetworkSpec,
} from "@ecf/contracts";
import {
  DestinationClassifier,
  hostMatchesAny,
  isMetadataEndpoint,
  normalizeHost,
} from "./classifier.ts";
import { ByteAccountant, isInternalCategory } from "./accountant.ts";

export interface TakeResult {
  ok: boolean;
  /** When !ok: milliseconds until the requested bytes can be taken. */
  retryAfterMs: number;
}

export type Sleeper = (ms: number) => Promise<void>;

const defaultSleep: Sleeper = (ms) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** §10.5: NetworkSpec.max_mbps → bytes/sec (mbps * 1e6 / 8). */
export function mbpsToBytesPerSecond(mbps: number): number {
  if (!Number.isFinite(mbps) || mbps <= 0) {
    throw new EcfError("validation", `max_mbps must be positive and finite, got ${mbps}`);
  }
  return (mbps * 1e6) / 8;
}

export interface TokenBucketOptions {
  /** Injectable millisecond clock (default Date.now; vitest fake timers control it). */
  now?: () => number;
  /** Injectable sleeper for reserve() (default setTimeout-based). */
  sleep?: Sleeper;
}

/**
 * Classic token bucket with bounded debt:
 * - refill: `bytesPerSecond` tokens/sec up to `capacity` (burst, default 1s);
 * - requests larger than capacity are admitted only when the bucket is full
 *   and drive tokens negative (debt clamped at -capacity), so the long-run
 *   rate stays honest even for chunky transfers.
 */
export class TokenBucket {
  readonly bytesPerSecond: number;
  readonly capacity: number;
  private tokens: number;
  private last: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: Sleeper;

  constructor(bytesPerSecond: number, burstBytes?: number, opts?: TokenBucketOptions) {
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
      throw new EcfError("validation", `bytesPerSecond must be positive and finite, got ${bytesPerSecond}`);
    }
    this.bytesPerSecond = bytesPerSecond;
    this.capacity = Math.max(1, Math.floor(burstBytes ?? bytesPerSecond));
    this.nowFn = opts?.now ?? (() => Date.now());
    this.sleepFn = opts?.sleep ?? defaultSleep;
    this.tokens = this.capacity;
    this.last = this.nowFn();
  }

  private refill(nowMs: number): void {
    if (nowMs > this.last) {
      this.tokens = Math.min(this.capacity, this.tokens + ((nowMs - this.last) / 1000) * this.bytesPerSecond);
      this.last = nowMs;
    } else if (nowMs < this.last) {
      // Clock moved backwards (fake-timer reset): re-anchor, never mint tokens.
      this.last = nowMs;
    }
  }

  /** Take n bytes if the bucket covers them; otherwise report the wait. */
  tryTake(n: number, now?: number): TakeResult {
    if (!Number.isFinite(n) || n < 0) {
      throw new EcfError("validation", `byte count must be a non-negative finite number, got ${n}`);
    }
    const nowMs = now ?? this.nowFn();
    this.refill(nowMs);
    if (n === 0) return { ok: true, retryAfterMs: 0 };
    const oversized = n > this.capacity;
    if (this.tokens >= n || (oversized && this.tokens >= this.capacity)) {
      this.tokens = Math.max(-this.capacity, this.tokens - n);
      return { ok: true, retryAfterMs: 0 };
    }
    const deficit = Math.min(n, this.capacity) - this.tokens;
    return { ok: false, retryAfterMs: Math.max(1, Math.ceil((deficit / this.bytesPerSecond) * 1000)) };
  }

  /** Wait (injectable sleeper) until n bytes can be taken, then take them. */
  async reserve(n: number): Promise<void> {
    for (;;) {
      const result = this.tryTake(n);
      if (result.ok) return;
      await this.sleepFn(result.retryAfterMs);
    }
  }
}

export interface RateLimiterOptions extends TokenBucketOptions {
  /**
   * Maximum number of retained per-key buckets. The backing Map is capped with
   * LRU eviction (Map iteration order; every access re-inserts the key).
   * DOCUMENTED CAVEAT: an evicted key loses its token state — if it is
   * re-configured later it restarts with a full burst. Size `maxKeys` above
   * the expected number of concurrently active tenants/jobs.
   */
  maxKeys?: number;
}

/** Per tenant/job-key token buckets, enforcing NetworkSpec.max_mbps (§10.5). */
export class RateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly maxKeys: number;
  private readonly bucketOpts: TokenBucketOptions;

  constructor(opts?: RateLimiterOptions) {
    this.maxKeys = Math.max(1, opts?.maxKeys ?? 1024);
    this.bucketOpts = { now: opts?.now, sleep: opts?.sleep };
  }

  get size(): number {
    return this.buckets.size;
  }

  has(key: string): boolean {
    return this.buckets.has(key);
  }

  /**
   * Configure (or replace) the bucket for a key from max_mbps.
   * null/undefined removes the bucket → key becomes unlimited.
   */
  configure(key: string, maxMbps: number | null | undefined, burstBytes?: number): void {
    if (maxMbps == null) {
      this.buckets.delete(key);
      return;
    }
    this.buckets.set(key, new TokenBucket(mbpsToBytesPerSecond(maxMbps), burstBytes, this.bucketOpts));
    this.touch(key);
    this.evict();
  }

  /** Keys without a configured bucket are unlimited (pass-through). */
  tryTake(key: string, n: number, now?: number): TakeResult {
    const bucket = this.get(key);
    if (bucket === undefined) return { ok: true, retryAfterMs: 0 };
    return bucket.tryTake(n, now);
  }

  /** Wait until the key's bucket covers n bytes (no-op for unlimited keys). */
  async reserve(key: string, n: number): Promise<void> {
    const bucket = this.get(key);
    if (bucket !== undefined) await bucket.reserve(n);
  }

  private get(key: string): TokenBucket | undefined {
    const bucket = this.buckets.get(key);
    if (bucket !== undefined) this.touch(key); // LRU: mark recently used
    return bucket;
  }

  private touch(key: string): void {
    const bucket = this.buckets.get(key);
    if (bucket !== undefined) {
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
  }

  private evict(): void {
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next();
      if (oldest.done) break;
      this.buckets.delete(oldest.value);
    }
  }
}

// ---------------------------------------------------------------------------
// In-process egress enforcement (programmatic proxy)
// ---------------------------------------------------------------------------

export interface FetchLikeInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
}

/** Minimal structural Response — no DOM/undici dependency (lib is ES2023). */
export interface FetchLikeResponse {
  status: number;
  headers?: { get(name: string): string | null } | Record<string, string | undefined>;
  body?: string | Uint8Array | null;
}

export type FetchLike = (url: string, init?: FetchLikeInit) => Promise<FetchLikeResponse>;

export interface EgressWrapperOptions {
  /** Injected fetch implementation (tests pass fakes; never the real network). */
  globalFetch: FetchLike;
  tenantId?: string;
  leaseId?: string;
  jobId?: string;
  /** Rate-limiter key; defaults to jobId ?? leaseId ?? tenantId ?? "default". */
  rateKey?: string;
  /**
   * Bytes reserved against the rate budget BEFORE dispatch (response size is
   * unknown up front). After the response, the difference to the actual size
   * (content-length header or measured body) is reserved as a top-up.
   */
  estimateBytes?: number;
}

/** Reconstruct a budget-checkable NetworkSpec view from a compiled EgressPolicy. */
export function policyToBudgetSpec(policy: EgressPolicy): NetworkSpec {
  return {
    egress_class: policy.egress_class,
    max_mbps: policy.max_mbps,
    max_external_bytes: policy.max_external_bytes,
    max_external_cost: policy.max_external_cost,
    allowlist: policy.allowed_domains,
    budget_action: policy.budget_action,
  };
}

/** Best-effort response size: content-length header → body length → fallback. */
export function measureResponseBytes(response: FetchLikeResponse, fallback: number): number {
  const headers = response.headers;
  if (headers !== undefined && headers !== null) {
    let raw: string | null | undefined;
    const maybeGet = (headers as { get?: unknown }).get;
    if (typeof maybeGet === "function") {
      raw = (headers as { get(name: string): string | null }).get("content-length");
    } else {
      for (const [key, value] of Object.entries(headers as Record<string, string | undefined>)) {
        if (key.toLowerCase() === "content-length") {
          raw = value;
          break;
        }
      }
    }
    if (raw != null) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  const body = response.body;
  if (typeof body === "string") return new TextEncoder().encode(body).byteLength;
  if (body instanceof Uint8Array) return body.byteLength;
  return fallback;
}

/**
 * Create a fetch-like function that enforces the compiled egress policy
 * in-process (§10.4 class gates, §10.5 rate + hard budget, §16.6 metadata):
 *
 * - blocked metadata endpoint → EcfError("unauthorized", "metadata endpoint blocked"),
 *   injected fetch is NOT called;
 * - category not allowed by the egress class → EcfError("unauthorized", ...);
 * - external traffic (§ accountant.isInternalCategory === false):
 *   pre-check §10.5 budget (deny/terminate → EcfError("budget_exceeded"),
 *   throttle → proceed rate-limited), reserve the rate budget, then record
 *   actual bytes with the accountant and re-check the verdict;
 * - internal traffic passes through to the injected fetch and is recorded as
 *   internal bytes (§10.2 byte accounting covers both directions).
 */
export function createFetchLikeWrapper(
  classifier: DestinationClassifier,
  limiter: RateLimiter,
  accountant: ByteAccountant,
  policy: EgressPolicy,
  opts: EgressWrapperOptions,
): (url: string | URL, init?: FetchLikeInit) => Promise<FetchLikeResponse> {
  const rateKey = opts.rateKey ?? opts.jobId ?? opts.leaseId ?? opts.tenantId ?? "default";
  const estimateBytes = opts.estimateBytes ?? 64 * 1024;
  limiter.configure(rateKey, policy.max_mbps); // §10.5 max_mbps → bytes/sec bucket
  const budgetSpec = policyToBudgetSpec(policy);
  const scope = { tenantId: opts.tenantId, leaseId: opts.leaseId, jobId: opts.jobId };

  return async (url, init) => {
    const urlStr = typeof url === "string" ? url : url.toString();
    let hostname: string;
    try {
      hostname = new URL(urlStr).hostname;
    } catch {
      throw new EcfError("validation", `invalid URL: ${urlStr}`);
    }
    const host = normalizeHost(hostname);

    let category: DestinationCategory = classifier.classify(host);
    // Job-declared domains compiled into the policy upgrade internet → allowlisted (§10.4).
    if (category === "internet" && hostMatchesAny(host, policy.allowed_domains)) {
      category = "allowlisted";
    }
    if (category === "blocked") {
      if (isMetadataEndpoint(host)) {
        throw new EcfError("unauthorized", "metadata endpoint blocked", { host });
      }
      throw new EcfError("unauthorized", `destination blocked by egress policy: ${host}`, { host });
    }
    if (!policy.allowed_categories.includes(category)) {
      throw new EcfError(
        "unauthorized",
        `egress class "${policy.egress_class}" does not allow category "${category}" (${host})`,
        { host, category },
      );
    }

    const external = !isInternalCategory(category);
    if (external) {
      // §10.5 hard budget BEFORE bytes flow: deny/terminate refuse the request;
      // throttle proceeds (the rate limiter below is the throttle).
      const pre = accountant.verdict(budgetSpec, scope);
      if (!pre.allowed && pre.action !== "throttle") {
        throw new EcfError("budget_exceeded", pre.reason ?? "network budget exceeded", {
          host,
          action: pre.action ?? null,
        });
      }
      await limiter.reserve(rateKey, estimateBytes);
    }

    const response = await opts.globalFetch(urlStr, init);
    const actual = measureResponseBytes(response, external ? estimateBytes : 0);
    const verdict = accountant.record(category, actual, scope);

    if (external) {
      if (actual > estimateBytes) {
        // Charge the un-estimated remainder so the long-run rate stays honest.
        await limiter.reserve(rateKey, actual - estimateBytes);
      }
      if (!verdict.allowed && verdict.action !== "throttle") {
        throw new EcfError("budget_exceeded", verdict.reason ?? "network budget exceeded", {
          host,
          category,
          action: verdict.action ?? null,
        });
      }
    }
    return response;
  };
}
