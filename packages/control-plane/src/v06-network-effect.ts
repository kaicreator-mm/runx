/**
 * v0.6 N01 — per-context network effect qualification.
 *
 * Dependency adapter bindings are only plans; a bound endpoint is NOT proof
 * that npm/PyPI, OCI/BuildKit or HTTP(S) traffic is actually gated. Each
 * job/buildkit_builder/cell_host context has a separate trusted observation.
 * Failure never widens to origin Internet or unaudited fallback.
 */
import {
  V06NetworkProfileSchema, V06DependencyAdapterBindingSchema,
  V06NetworkEffectReceiptSchema, admitV06NetworkEffect,
} from "../../contracts/src/v06-network.ts";
import type {
  V06NetworkProfile, V06DependencyAdapterBinding, V06NetworkEffectReceipt,
} from "../../contracts/src/v06-network.ts";

export interface V06NetworkInstallPorts {
  /** Trusted enforcer is responsible for its actual OS/netns/BuildKit boundary. */
  installExact: (input: {
    profile: V06NetworkProfile;
    binding: V06DependencyAdapterBinding;
  }) => Promise<V06NetworkEffectReceipt | null>;
  /** Re-read evidence from the SAME context after install, not mere RPC ack. */
  observeInstalled: (input: {
    profile_revision: string;
    context: V06NetworkProfile["network_context"];
    enforcer_id: string;
  }) => Promise<V06NetworkEffectReceipt | null>;
}
export type V06NetworkEffectDisposition =
  | { state: "QUALIFIED"; profile_revision: string; enforcer_id: string; receipt: V06NetworkEffectReceipt }
  | { state: "UNAVAILABLE" | "POLICY_DENIED"; reason: string };

export async function qualifyV06NetworkEffect(
  profileInput: unknown, bindingInput: unknown, ports: V06NetworkInstallPorts,
): Promise<V06NetworkEffectDisposition> {
  const profile = V06NetworkProfileSchema.parse(profileInput);
  const binding = V06DependencyAdapterBindingSchema.parse(bindingInput);
  // A dependency source cannot select another security domain.
  if (profile.revision !== binding.profile_revision || binding.allowed_fallback !== "none") {
    return { state: "POLICY_DENIED", reason: "network policy or fallback authority drift" };
  }
  // A verified relay cannot upgrade a network class that denies all external
  // dependency egress; specific package bindings still require this cap.
  if (profile.egress_class === "none" || profile.egress_class === "internal") {
    return { state: "POLICY_DENIED", reason: "dependency egress forbidden by profile class" };
  }
  if (profile.network_context === "buildkit_builder" &&
      binding.ecosystem !== "oci" && binding.ecosystem !== "http") {
    return { state: "POLICY_DENIED", reason: "builder requires dedicated OCI/HTTP authority" };
  }
  if (profile.network_context === "cell_host" && binding.ecosystem !== "http") {
    return { state: "POLICY_DENIED", reason: "Cell storage host is not a Job dependency relay" };
  }
  const installed = await ports.installExact({ profile, binding });
  if (installed == null) return { state: "UNAVAILABLE", reason: "trusted network enforcer unavailable" };
  const first = V06NetworkEffectReceiptSchema.safeParse(installed);
  if (!first.success) return { state: "POLICY_DENIED", reason: "invalid enforcer receipt" };
  const preliminary = admitV06NetworkEffect({ profile, binding, receipt: first.data });
  if (!preliminary.admitted) {
    return { state: "POLICY_DENIED", reason: preliminary.reason };
  }
  const current = await ports.observeInstalled({
    profile_revision: profile.revision,
    context: profile.network_context,
    enforcer_id: first.data.enforcer_id,
  });
  if (current == null) return { state: "UNAVAILABLE", reason: "network installation was not observed" };
  const parsed = V06NetworkEffectReceiptSchema.safeParse(current);
  if (!parsed.success || parsed.data.enforcer_id !== first.data.enforcer_id) {
    return { state: "POLICY_DENIED", reason: "network enforcer identity drift" };
  }
  const decision = admitV06NetworkEffect({ profile, binding, receipt: parsed.data });
  if (!decision.admitted) return { state: "POLICY_DENIED", reason: decision.reason };
  return {
    state: "QUALIFIED", profile_revision: decision.profile_revision,
    enforcer_id: decision.enforcer_id, receipt: parsed.data,
  };
}

/**
 * Re-read the SAME installed context/enforcer after time-consuming builder
 * work. Never install a second gate: installExact is one-time per builder
 * owner. The concrete holder observer rechecks CP Job/Active Lease, labels,
 * namespace inode, nft rules, watchdog heartbeat and relay on every call.
 *
 * A missing/drifted receipt is NOT proof that a previously invoked BuildKit
 * did not publish, so callers must classify a post-invocation failure as
 * PUBLICATION_AMBIGUOUS, not as a safe FAILED retry.
 */
export async function reobserveV06NetworkEffect(
  profile: V06NetworkProfile,
  binding: V06DependencyAdapterBinding,
  ports: Pick<V06NetworkInstallPorts, "observeInstalled">,
  enforcerId: string,
): Promise<boolean> {
  try {
    const observed = await ports.observeInstalled({
      profile_revision: profile.revision,
      context: profile.network_context,
      enforcer_id: enforcerId,
    });
    const parsed = V06NetworkEffectReceiptSchema.safeParse(observed);
    return parsed.success &&
      parsed.data.enforcer_id === enforcerId &&
      admitV06NetworkEffect({ profile, binding, receipt: parsed.data }).admitted;
  } catch {
    return false;
  }
}
