/**
 * SpotpickLeaseEngine (§8.2 acquire/observe/renew/release; §17 reliability).
 *
 * The engine is a thin, resilient adapter over the resolved Provider:
 *  - it resolves the provider by lease.provider;
 *  - acquire passes straight through (the PROVIDER owns the deterministic
 *    client token, §17.1) but the engine guards the GC invariant: a launch
 *    spec whose labels omit ecf:managed would create an un-sweepable resource
 *    (§17.2), so that caller bug fails fast;
 *  - provider transport/thrown errors are mapped to result objects — the
 *    engine NEVER rethrows for provider failures, so a flaky cloud API cannot
 *    crash the control loop;
 *  - release treats not_found as success (§17.6, releaseSucceeded semantics).
 *
 * Precondition errors (unknown provider, missing managed label) DO throw an
 * EcfError — they are caller/config bugs, not provider faults.
 */
import { EcfError, EcfLabel } from "@ecf/contracts";
import type {
  AcquireResult,
  ComputeLease,
  LaunchSpec,
  LeaseEngine,
  ObserveResult,
  Provider,
  ProviderRegistry,
  ReleaseResult,
  RenewResult,
} from "@ecf/contracts";
import { errMessage, isoFromClock, systemClock, type Clock } from "./internal.ts";

/** Transient provider codes are worth a retry; the rest are permanent. */
const RETRYABLE_CODES = new Set(["no_capacity", "provider_error", "internal"]);

function isRetryable(err: unknown): boolean {
  if (err instanceof EcfError) return RETRYABLE_CODES.has(err.code);
  // Non-EcfError throws (network/SDK faults) are assumed transient.
  return true;
}

export interface SpotpickLeaseEngineOptions {
  clock?: Clock;
  /**
   * When true (default) acquire throws a validation EcfError if spec.labels
   * omit ecf:managed=true (§17.2). Set false to downgrade to a pass-through.
   */
  requireManagedLabel?: boolean;
}

export class SpotpickLeaseEngine implements LeaseEngine {
  private readonly registry: ProviderRegistry;
  private readonly clock: Clock;
  private readonly requireManagedLabel: boolean;

  constructor(registry: ProviderRegistry, options: SpotpickLeaseEngineOptions = {}) {
    this.registry = registry;
    this.clock = options.clock ?? systemClock;
    this.requireManagedLabel = options.requireManagedLabel ?? true;
  }

  private resolve(name: string): Provider | undefined {
    return this.registry.get(name);
  }

  async acquire(lease: ComputeLease, spec: LaunchSpec): Promise<AcquireResult> {
    const provider = this.resolve(lease.provider);
    if (!provider) {
      throw new EcfError("not_found", `unknown provider for lease ${lease.lease_id}: ${lease.provider}`);
    }
    if (this.requireManagedLabel && spec.labels[EcfLabel.managed] !== "true") {
      // §17.2: without the managed label the sweeper can never attribute or
      // reclaim this resource — refuse to leak it.
      throw new EcfError(
        "validation",
        `launch spec for lease ${lease.lease_id} is missing ${EcfLabel.managed}=true (would be un-sweepable)`,
      );
    }
    try {
      return await provider.acquire(lease, spec);
    } catch (err) {
      return {
        status: isRetryable(err) ? "retry_later" : "failed",
        message: errMessage(err),
      };
    }
  }

  async observe(lease: ComputeLease): Promise<ObserveResult> {
    const observed_at = isoFromClock(this.clock);
    const provider = this.resolve(lease.provider);
    if (!provider) {
      return { status: "unknown", observed_at, message: `unknown provider: ${lease.provider}` };
    }
    try {
      return await provider.observe(lease);
    } catch (err) {
      if (err instanceof EcfError && err.code === "not_found") {
        return { status: "not_found", observed_at, message: errMessage(err) };
      }
      // Transport/unknown faults must not crash the monitor loop (§17.4).
      return { status: "unknown", observed_at, message: errMessage(err) };
    }
  }

  async renew(lease: ComputeLease, expiresAt: string): Promise<RenewResult> {
    const provider = this.resolve(lease.provider);
    if (!provider) {
      return { status: "failed", message: `unknown provider: ${lease.provider}` };
    }
    try {
      return await provider.renew(lease, expiresAt);
    } catch (err) {
      if (err instanceof EcfError && err.code === "not_found") {
        return { status: "not_found", message: errMessage(err) };
      }
      return { status: "failed", message: errMessage(err) };
    }
  }

  async release(lease: ComputeLease): Promise<ReleaseResult> {
    const provider = this.resolve(lease.provider);
    if (!provider) {
      // F-C04: an unknown provider means the resource deletion CANNOT be
      // proven — never report the releaseSucceeded(not_found) success shape,
      // which callers would read as "resource deleted".
      return { status: "failed", message: `unknown provider: ${lease.provider} — resource deletion cannot be proven` };
    }
    try {
      const result = await provider.release(lease);
      // §17.6: not_found is already success under releaseSucceeded(); pass the
      // provider's verdict through untouched.
      return result;
    } catch (err) {
      if (err instanceof EcfError && err.code === "not_found") {
        return { status: "not_found", message: errMessage(err) };
      }
      return { status: "failed", message: errMessage(err) };
    }
  }
}
