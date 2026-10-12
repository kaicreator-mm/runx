/**
 * N01: trusted readback of the existing real N001/N002 gated OCI namespace,
 * not a second enforcer or an uninstalled declaration.
 *
 * The existing OciGatedRuntime.prepare() creates the holder, installs nft
 * rules, verifies exact ordered live readback, and returns an AdmittedGate.
 * Before launch we must reobserve the live gate and the trusted relay config.
 * An injected CP receipt without this agent path is NOT qualification.
 */
import { V06NetworkProfileSchema, V06DependencyAdapterBindingSchema,
  V06NetworkEffectReceiptSchema, admitV06NetworkEffect } from "../../contracts/src/v06-network.ts";
import type { V06NetworkProfile, V06DependencyAdapterBinding,
  V06NetworkEffectReceipt } from "../../contracts/src/v06-network.ts";
import type { AdmittedGate } from "@ecf/network";

export interface V06ObservedRelay {
  authority_id: string;
  endpoint_ref: string;
  source_integrity_policy: string;
  allowed_fallback: "none" | "exact_authority";
  /** Positive verification of LIVE deployed proxy destination ACL, not a config file. */
  active_policy_verified: boolean;
}

export async function observeV06InstalledJobNetwork(input: {
  profile: V06NetworkProfile;
  binding: V06DependencyAdapterBinding;
  admitted_gate: AdmittedGate;
  cell_id: string;
  observeRelay: () => Promise<V06ObservedRelay | null>;
}): Promise<V06NetworkEffectReceipt | null> {
  const p = V06NetworkProfileSchema.parse(input.profile);
  const b = V06DependencyAdapterBindingSchema.parse(input.binding);
  const g = input.admitted_gate;
  if (p.network_context !== "job" || p.cell_id !== input.cell_id ||
      p.egress_class === "internet" || p.egress_class === "none" ||
      p.egress_class === "internal" ||
      p.lease_id !== g.binding.leaseId || p.lease_epoch !== g.binding.epoch ||
      p.source_policy_revision !== g.binding.policyRevision ||
      b.profile_revision !== p.revision || b.allowed_fallback !== "none" ||
      g.binding.status !== "ready") return null;

  // monitorTick reads kernel nft rules/counters and cuts the gate dark when
  // the read fails or byte budget terminates. A mere heartbeat is insufficient.
  const live = await g.monitorTick();
  if (live.kind !== "ok" || !await g.heartbeat()) return null;
  const relay = await input.observeRelay();
  if (relay == null || !relay.active_policy_verified ||
      relay.authority_id !== b.declared_authority_id ||
      relay.endpoint_ref !== b.endpoint_ref ||
      relay.source_integrity_policy !== b.source_integrity_policy ||
      relay.allowed_fallback !== b.allowed_fallback) return null;

  const receipt = V06NetworkEffectReceiptSchema.parse({
    profile_revision: p.revision, source_policy_revision: p.source_policy_revision,
    effective_tenant: p.effective_tenant, cell_id: p.cell_id,
    endpoint_ref: relay.endpoint_ref, source_integrity_policy: relay.source_integrity_policy,
    allowed_fallback: relay.allowed_fallback,
    declared_authority_id: b.declared_authority_id,
    observed_authority_id: relay.authority_id,
    network_context: "job", lease_id: p.lease_id, lease_epoch: p.lease_epoch,
    enforcer_id: g.binding.enforcerId,
    installed: true, verified_destination_policy: true,
    observed_external_bytes: live.externalBytes, observed_cell_bytes: 0,
  });
  const verdict = admitV06NetworkEffect({ profile: p, binding: b, receipt });
  return verdict.admitted ? receipt : null;
}
