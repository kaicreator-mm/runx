/**
 * T-010 (#178) node-agent composition hooks — the node-side adapter between a
 * composed reuse stack and the T-005 OCI seam ports (Execution Pack
 * #178-comment-5983737286 §2; Frozen L2 §13.2, §22.2 convergence point 4).
 *
 * The node side never imports control-plane: the composition surface is
 * consumed STRUCTURALLY (the same port-injection discipline every lane used —
 * the expected shape is defined here, the composition satisfies it).
 *
 * Two bounded pieces of wiring live here:
 * - buildReuseOciSeamDeps: turns a composition + injected native/origin
 *   transports into the complete `OciReusePorts` set for resolveOciReuse
 *   (shared stays bound to the composed store+catalog).
 * - recordOciResolutionEvents: the T-005 review CARRY REQUIREMENT — consumers
 *   MUST read seam `prior_events` (not only the final attribution) so §11.3
 *   integrity-reject records surface in aggregation. Prior events are
 *   collected FIRST, in emission order, then the final attribution envelope.
 */
import type { ReuseTelemetryEventEnvelope } from "@ecf/contracts";
import type { NativeStoreProbePort, OciReusePorts, OriginFetchPort, OciReuseResolution } from "./reuse-oci-seam.ts";

/**
 * Structural subset of the control-plane reuse composition consumed by the
 * node side. Kept deliberately minimal: telemetry collection + the OCI seam
 * port factory. If the composition surface drifts, this interface is the
 * compile-time contract that fails first.
 */
export interface ReuseCompositionStackLike {
  readonly telemetry: {
    collect(event: ReuseTelemetryEventEnvelope): void;
  };
  readonly adapters: {
    readonly ociSeam: {
      buildPorts(transport: {
        native: NativeStoreProbePort;
        origin: OriginFetchPort;
      }): OciReusePorts;
    };
  };
}

/**
 * Build the T-005 seam port set for `resolveOciReuse` from a composition: the
 * shared lookup stays bound to the composed store+catalog (the composition is
 * the single wiring owner); the native probe and origin fetch transports are
 * node-local and always injected here.
 */
export function buildReuseOciSeamDeps(
  composition: ReuseCompositionStackLike,
  transport: { native: NativeStoreProbePort; origin: OriginFetchPort },
): OciReusePorts {
  return composition.adapters.ociSeam.buildPorts(transport);
}

/**
 * Record one seam resolution into the composition's bounded telemetry sink.
 *
 * T-005 review carry requirement: `prior_events` (e.g. the integrity_reject of
 * a corrupt shared object rejected ahead of an authorized origin fallback) are
 * read and collected BEFORE the final attribution, in emission order, so they
 * surface in the aggregated tallies instead of being shadowed by the rescued
 * outcome. Never throws; bounded by the sink itself.
 */
export function recordOciResolutionEvents(
  composition: ReuseCompositionStackLike,
  resolution: OciReuseResolution,
): void {
  for (const prior of resolution.prior_events ?? []) {
    composition.telemetry.collect(prior);
  }
  composition.telemetry.collect(resolution.attribution);
}
