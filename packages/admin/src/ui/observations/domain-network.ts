/** CQ06B network: mechanically moved pure domain projector (no owner I/O). */
import type { ConsoleObservation, ReadOutcome } from "./types.ts";
import { transportErrorCode } from "./redaction.ts";
import { observation, provenanceOf, timestampTrust, isParseableTimestamp, resolveFreshness, incompleteWindowObservation, httpDetail } from "./core.ts";

// ---------------------------------------------------------------------------
// 资源→网络 — gateway proxy probe (modeled on `GET /network`)
// ---------------------------------------------------------------------------

export interface NetworkProbeResult {
  /** True only when an actual HTTP response from the proxy was observed. */
  listener_observed: boolean;
  latency_ms: number | null;
}

export interface NetworkProbeProjectionInput {
  outcome: ReadOutcome<NetworkProbeResult>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/**
 * Gateway probe projection: a failed probe is UNREACHABLE (UNAVAILABLE),
 * auth failures are DENIED, and a live KNOWN claim requires an actually
 * observed listener WITH a current observation timestamp (F273-02: old or
 * missing observations are STALE/UNKNOWN — elapsed time alone is never
 * evidence of health).
 */
export function projectNetworkProbe(input: NetworkProbeProjectionInput): ConsoleObservation<NetworkProbeResult | null> {
  const source = "admin:/network egress proxy probe";
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — the listener claim cannot be judged current and
  // fails closed to UNKNOWN; failed probes keep UNAVAILABLE/DENIED.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  if (input.outcome.kind === "ok") {
    const probe = input.outcome.value;
    const observedAt = input.outcome.observedAt ?? null;
    if (probe.listener_observed) {
      // F273-02: a health claim needs a timestamp; without one there is no
      // currentness evidence at all.
      if (observedAt == null) {
        return observation(
          "network/egress-proxy",
          "network",
          "unknown",
          null,
          "listener observation carries no observation timestamp; elapsed time alone is not evidence of health",
          provenanceOf(source, null, null, "live_probe"),
        );
      }
      // F284-02: the stamp must parse — window declared or not.
      if (!isParseableTimestamp(observedAt)) {
        return observation(
          "network/egress-proxy",
          "network",
          "unknown",
          null,
          "listener observation timestamp is malformed or unparseable; untrusted timestamps are not evidence of health",
          provenanceOf(source, null, observedAt, "live_probe"),
        );
      }
      // F296-P2-2: an incomplete freshness window can neither confirm nor
      // refute currentness — the caller-declared expiry is not silently
      // discarded and the probe is never rendered KNOWN from a half window.
      if (incomplete) {
        return incompleteWindowObservation<NetworkProbeResult>(
          "network/egress-proxy",
          "network",
          source,
          null,
          observedAt,
          "live_probe",
        );
      }
      const trust = timestampTrust(observedAt, freshness);
      if (trust === "stale") {
        return observation(
          "network/egress-proxy",
          "network",
          "stale",
          probe,
          `listener observation is older than ${freshness?.maxAgeSeconds}s; no longer current`,
          provenanceOf(source, null, observedAt, "live_probe"),
        );
      }
      // F284-02: a future stamp (no clock-skew allowance) or an invalid
      // freshness window fails closed — absence of staleness is not proof of
      // currentness.
      if (trust === "untrusted") {
        return observation(
          "network/egress-proxy",
          "network",
          "unknown",
          null,
          "listener observation is in the future or the freshness window is invalid; untrusted timestamps are not evidence of health",
          provenanceOf(source, null, observedAt, "live_probe"),
        );
      }
      return observation(
        "network/egress-proxy",
        "network",
        "known",
        probe,
        "listener observed via probe response",
        provenanceOf(source, null, observedAt, "live_probe"),
      );
    }
    return observation(
      "network/egress-proxy",
      "network",
      "unknown",
      null,
      "no listener observation; elapsed time alone is not evidence of health",
      provenanceOf(source, null, observedAt, "live_probe"),
    );
  }
  if (input.outcome.kind === "http_error") {
    const denied = input.outcome.status === 401 || input.outcome.status === 403;
    return observation(
      "network/egress-proxy",
      "network",
      denied ? "denied" : "unavailable",
      null,
      denied
        ? `PROBE_AUTH_FAILURE: ${httpDetail(source, input.outcome.status)}`
        : `UNREACHABLE: ${httpDetail(source, input.outcome.status)}`,
      provenanceOf(source, null, input.outcome.observedAt, "live_probe"),
    );
  }
  return observation(
    "network/egress-proxy",
    "network",
    "unavailable",
    null,
    // F273-01: bounded taxonomy code only — the raw transport message is
    // never echoed (it can embed URLs/headers/credentials).
    `UNREACHABLE: transport failure reading ${source}: ${transportErrorCode(input.outcome.message)}`,
    provenanceOf(source, null, input.outcome.observedAt, "live_probe"),
  );
}

