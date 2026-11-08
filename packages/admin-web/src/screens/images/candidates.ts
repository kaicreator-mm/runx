/**
 * SEP05 (#732) — image build candidate projection (PURE, behavior-oracle).
 *
 * Extracted from the images screen so the candidate-filter contract is
 * exercised by executed fixtures instead of source greps: only the current
 * tenant's Bound/Active leases with a safe instance id, a configured-style
 * provider name and a pipe-free region are offered to the cloud image build
 * form. The server re-authorizes the lease BEFORE any cloud side effect; this
 * filter only decides what the UI may offer.
 */
import type { ResourceLeaseRow } from "../resources/screens.js";

/** Leases that may be offered as image-build sources (pure projection). */
export function filterImageBuildCandidates(leases: readonly ResourceLeaseRow[]): ResourceLeaseRow[] {
  return leases.filter((lease) =>
    typeof lease.resourceId === "string" &&
    /^[A-Za-z0-9_.:-]{1,128}$/.test(lease.resourceId) &&
    typeof lease.provider === "string" &&
    /^[a-z][a-z0-9_-]{0,63}$/.test(lease.provider) &&
    (lease.region === null || (typeof lease.region === "string" && !lease.region.includes("|"))) &&
    ["Bound", "Active"].includes(lease.state));
}
