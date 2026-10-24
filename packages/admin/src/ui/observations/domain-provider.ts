/** CQ06B provider: mechanically moved pure domain projector (no owner I/O). */
import type { ConsoleObservation } from "./types.ts";
import { observation, provenanceOf, timestampTrust, isParseableTimestamp, resolveFreshness, incompleteWindowObservation } from "./core.ts";

// ---------------------------------------------------------------------------
// 集成→接入 — provider capability status (code vs configured vs live)
// ---------------------------------------------------------------------------

export interface ProviderStatusProjectionInput {
  name: string;
  code_installed: boolean;
  configured: boolean;
  live_verified: boolean;
  verified_at: string | null;
  now?: Date | string;
  maxAgeSeconds?: number;
}

export interface ProviderStatusValue {
  name: string;
  code_installed: boolean;
  configured: boolean;
  live_verified: boolean;
}

/**
 * Provider projection: code installed / configured / live verified are three
 * different facts. A configured-but-never-verified provider stays UNKNOWN
 * and can never render as online/available. F273-05: a live KNOWN claim
 * additionally requires a non-null verification timestamp (a bare
 * `live_verified:true` flag is UNKNOWN) and, when a freshness window is
 * declared, a verification within it (older proof is STALE).
 */
export function projectProviderStatus(input: ProviderStatusProjectionInput): ConsoleObservation<ProviderStatusValue | null> {
  const source = `provider-registry:${input.name}`;
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — the live verification cannot be judged current
  // and fails closed to UNKNOWN; the config-only UNKNOWN path is unchanged.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  const value: ProviderStatusValue = {
    name: input.name,
    code_installed: input.code_installed,
    configured: input.configured,
    live_verified: input.live_verified,
  };
  if (input.live_verified) {
    // F273-05: no timestamp, no live proof — the bare flag is not evidence.
    if (input.verified_at == null) {
      return observation(
        `provider/${input.name}`,
        "provider",
        "unknown",
        null,
        `LIVE_VERIFICATION_UNPROVEN: ${input.name} claims live_verified without a verification timestamp; not displayed as KNOWN`,
        provenanceOf(source, null, null, "configured_only"),
      );
    }
    // F284-02: the verification stamp must parse even without a declared
    // freshness window — a malformed stamp is no verification evidence.
    if (!isParseableTimestamp(input.verified_at)) {
      return observation(
        `provider/${input.name}`,
        "provider",
        "unknown",
        null,
        `LIVE_VERIFICATION_UNTRUSTED: ${input.name} carries a malformed or unparseable verification timestamp; not displayed as KNOWN`,
        provenanceOf(source, null, input.verified_at, "configured_only"),
      );
    }
    // F296-P2-2: an incomplete freshness window can neither confirm nor
    // refute verification currency — the caller-declared expiry is not
    // silently discarded and the provider is never rendered KNOWN from a
    // half window.
    if (incomplete) {
      return incompleteWindowObservation<ProviderStatusValue>(
        `provider/${input.name}`,
        "provider",
        source,
        null,
        input.verified_at,
        "configured_only",
      );
    }
    const trust = timestampTrust(input.verified_at, freshness);
    if (trust === "stale") {
      return observation(
        `provider/${input.name}`,
        "provider",
        "stale",
        value,
        `live verification is older than ${freshness?.maxAgeSeconds}s; no longer current`,
        provenanceOf(source, null, input.verified_at, "owner_api"),
      );
    }
    // F284-02: a future verification stamp (no clock-skew allowance in the
    // frozen spec) or an invalid freshness window fails closed — not KNOWN.
    if (trust === "untrusted") {
      return observation(
        `provider/${input.name}`,
        "provider",
        "unknown",
        null,
        `LIVE_VERIFICATION_UNTRUSTED: ${input.name} verification is in the future or the freshness window is invalid; not displayed as KNOWN`,
        provenanceOf(source, null, input.verified_at, "configured_only"),
      );
    }
    return observation(
      `provider/${input.name}`,
      "provider",
      "known",
      value,
      null,
      provenanceOf(source, null, input.verified_at, "owner_api"),
    );
  }
  const detail = input.configured
    ? `CONFIGURED_NOT_LIVE_VERIFIED: ${input.name} is configured but has no live verification`
    : `CODE_ONLY: ${input.name} provider code is installed but not configured`;
  // The configuration facts themselves are observed data; only the live
  // dimension is unknown, so the value stays visible with live_verified:false
  // (keepValue) — still passing the single output-boundary scrubbing (F284-01).
  return observation(
    `provider/${input.name}`,
    "provider",
    "unknown",
    value,
    detail,
    provenanceOf(source, null, null, "configured_only"),
    { keepValue: true },
  );
}

