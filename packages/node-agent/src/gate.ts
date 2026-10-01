/**
 * N002 F1 — the node-agent's enforcement boundary (the REAL direct-host gate
 * path, admission record 5926450800): `JobRunner::executeOne` cannot reach
 * Running until the gate for THIS job is compiled, installed (netns + veth +
 * nft ruleset), EXACT-readback-verified and ADMITTED — fail-closed at every
 * boundary.
 *
 * The runner consumes the narrow structural JobGateBoundary; the production
 * implementation adapts @ecf/network's GateRuntime (the F3-proven core plus
 * the F1 production orchestrator) and maps the assignment's DETERMINISTIC
 * gate intent (spec.network + worker topology + enforcer identity) into the
 * compile input, so the same inputs reproduce the same policy_revision the
 * control plane persisted.
 *
 * Honest seam notes (disclosed to review):
 * - The runner treats the boundary as OPTIONAL (existing hermetic tests and
 *   ungated dev agents keep current behavior). The REAL entrypoint (main.ts)
 *   ALWAYS constructs the production boundary — the seam is mandatory in the
 *   real config path.
 * - A gated runner refuses assignments WITHOUT gate intent (fail-closed:
 *   the policy_revision could not be reproduced deterministically).
 * - Container backends cannot join the per-job netns in this pack; a gated
 *   run on docker/containerd refuses BEFORE any process spawn rather than
 *   silently running outside the gate. The process backend launches INSIDE
 *   the netns via `ip netns exec` (the F3-proven confinement).
 */
import type { JobAssignment, NetworkSpec } from "@ecf/contracts";
import type { AdmittedGate, GateIntent, GateRefusal } from "@ecf/network";

/** What the runner needs from the boundary (structural — fakes in tests). */
export type GatePreparation = AdmittedGate | GateRefusal;

export interface JobGateBoundary {
  prepare(input: { assignment: JobAssignment }): Promise<GatePreparation>;
}

/** Structural subset of @ecf/network GateRuntime the adapter drives. */
export interface GateRuntimeLike {
  prepare(input: {
    identity: { jobId: string; leaseId: string; epoch: number };
    spec: NetworkSpec;
    intent: GateIntent | null;
  }): Promise<GatePreparation>;
}

export class ProductionGateBoundary implements JobGateBoundary {
  private readonly runtime: GateRuntimeLike;

  constructor(runtime: GateRuntimeLike) {
    this.runtime = runtime;
  }

  prepare({ assignment }: { assignment: JobAssignment }): Promise<GatePreparation> {
    return this.runtime.prepare({
      identity: {
        jobId: assignment.job_id,
        leaseId: assignment.lease_id,
        epoch: assignment.epoch,
      },
      spec: assignment.network,
      intent: assignment.gate ?? null,
    });
  }
}
