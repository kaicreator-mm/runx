/**
 * N01 concrete Linux BuildKit-builder network enforcer.
 *
 * Unlike per-Job netns, this binds the *already-running dedicated BuildKit
 * daemon holder* namespace, not the buildx CLI client's netns. It reuses the
 * audited N001/N002 GateRuntime nft installer/readback, and refuses when a
 * current owner, namespace inode, live nft policy or regional relay cannot be
 * observed. This is Linux host code, not a fake receipt factory.
 *
 * X01 alone may compose/configure this on the trusted deployment host. No
 * typed port call, positive unit test or config file is real-host E3 proof.
 */
import type { NetworkSpec } from "@ecf/contracts";
import { compileEgressPolicy } from "@ecf/contracts";
import {
  GateRuntime, HostCommandExecutor, compileJobGate, verifyLiveRuleset,
  verifyNamespaceTargetCurrent,
} from "@ecf/network";
import type {
  AdmittedGate, GateIntent, JobGateIdentity, NetworkNamespaceTarget, GateExecutor,
} from "@ecf/network";
import {
  V06NetworkEffectReceiptSchema,
  V06NetworkProfileSchema, V06DependencyAdapterBindingSchema,
} from "../../contracts/src/v06-network.ts";
import type {
  V06NetworkProfile, V06DependencyAdapterBinding, V06NetworkEffectReceipt,
} from "../../contracts/src/v06-network.ts";
import type { V06NetworkInstallPorts } from "./v06-network-effect.ts";

export interface V06BuildKitRelayReadback {
  observed_authority_id: string;
  endpoint_ref: string;
  source_integrity_policy: string;
  installed_destination_policy: boolean;
  fallback: "none";
}
export interface V06BuildKitLinuxGateHost {
  trusted_cell_id: string;
  /** Dedicated builder daemon holder, recorded by privileged build-host owner. */
  target: NetworkNamespaceTarget;
  owner: JobGateIdentity;
  spec: NetworkSpec;
  intent: GateIntent;
  /** Observes actual regional proxy effective ACL, not just parsed config. */
  observeRelay: () => Promise<V06BuildKitRelayReadback | null>;
  /** Optional N01 diagnostic hook. Production v0.6 CP ALWAYS overrides this
   * with a durable CP Store lease reader; no caller-supplied lease token. */
  observeLeaseCurrent?: () => Promise<boolean>;
  executor?: GateExecutor;
  runtime?: Pick<GateRuntime, "prepareNamespaceTarget">;
  now?: () => string;
}

export function createV06BuildKitLinuxInstallPorts(config: V06BuildKitLinuxGateHost): V06NetworkInstallPorts {
  const exec = config.executor ?? new HostCommandExecutor();
  const runtime = config.runtime ?? new GateRuntime({ executor: exec });
  let gate: AdmittedGate | null = null;
  let qualifiedProfile: V06NetworkProfile | null = null;
  let qualifiedBinding: V06DependencyAdapterBinding | null = null;

  async function holderCurrent(): Promise<boolean> {
    const holder = config.target;
    if (holder.owner.kind !== "job") return false;
    if (config.observeLeaseCurrent != null) {
      try {
        if (!await config.observeLeaseCurrent()) return false;
      } catch {
        return false;
      }
    }
    // The builder namespace must belong to the exact privileged dedicated
    // holder, not an arbitrary PID whose inode happens to be readable.
    const inspect = await exec.exec([
      "docker", "inspect", "--format", "{{json .Config.Labels}}",
      holder.holderContainerId,
    ], { timeoutMs: 10_000 });
    if (inspect.code !== 0) return false;
    let labels: unknown;
    try { labels = JSON.parse(inspect.stdout); } catch { return false; }
    if (labels == null || typeof labels !== "object" || Array.isArray(labels)) return false;
    const known = labels as Record<string, unknown>;
    return known["ecf.net001.managed"] === "true" &&
      known["ecf.net001.role"] === "holder" &&
      known["ecf.net001.owner-kind"] === "job" &&
      known["ecf.net001.job-id"] === config.owner.jobId &&
      known["ecf.net001.lease-id"] === config.owner.leaseId &&
      known["ecf.net001.epoch"] === String(config.owner.epoch);
  }

  async function observe(): Promise<V06NetworkEffectReceipt | null> {
    const current = gate;
    const p = qualifiedProfile;
    const b = qualifiedBinding;
    if (current == null || p == null || b == null || current.binding.status !== "ready" ||
        p.network_context !== "buildkit_builder") return null;
    const holder = await verifyNamespaceTargetCurrent(exec, config.target);
    if (!holder.ok || !await holderCurrent()) return null;
    // An nft counter read alone is NOT a live ordered-policy verification.
    // Recompile authoritative expected nft model from the pinned host intent,
    // then compare exact live rules (hooks, order, drop-before-allow, no widen).
    const expected = compileJobGate({
      identity: config.owner,
      spec: config.spec,
      policy: compileEgressPolicy(config.spec),
      topology: config.intent.topology,
      enforcer: config.intent.enforcer,
    }, config.now?.() ?? new Date().toISOString());
    if (expected.policyRevision !== current.policyRevision ||
        expected.policyRevision !== p.source_policy_revision) return null;
    const read = await exec.exec([
      "nsenter", "-t", String(config.target.namespacePid),
      "-n", "nft", "-j", "list", "ruleset",
    ], { timeoutMs: 10_000 });
    if (read.code !== 0) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(read.stdout); } catch { return null; }
    if (!verifyLiveRuleset({ policyRevision: expected.policyRevision, readbackRules: expected.readbackRules }, parsed).ok) return null;
    const monitored = await current.monitorTick();
    if (monitored.kind !== "ok" || !await current.heartbeat()) return null;
    const relay = await config.observeRelay();
    if (relay == null || !relay.installed_destination_policy ||
        relay.fallback !== "none" ||
        relay.observed_authority_id !== b.declared_authority_id ||
        relay.endpoint_ref !== b.endpoint_ref ||
        relay.source_integrity_policy !== b.source_integrity_policy) return null;
    // Prevent promoting a receipt based only on pre-relay lease liveness.
    // The authoritative CP lease must still be current at final admission.
    if (config.observeLeaseCurrent != null) {
      try {
        if (!await config.observeLeaseCurrent()) return null;
      } catch {
        return null;
      }
    }
    return V06NetworkEffectReceiptSchema.parse({
      profile_revision: p.revision, source_policy_revision: p.source_policy_revision,
      effective_tenant: p.effective_tenant, cell_id: p.cell_id,
      endpoint_ref: b.endpoint_ref, source_integrity_policy: b.source_integrity_policy,
      allowed_fallback: "none",
      declared_authority_id: b.declared_authority_id,
      observed_authority_id: relay.observed_authority_id,
      network_context: "buildkit_builder",
      enforcer_id: current.binding.enforcerId, installed: true,
      verified_destination_policy: true, observed_external_bytes: monitored.externalBytes,
      observed_cell_bytes: 0,
    });
  }
  return {
    async installExact({ profile, binding }) {
      const p = V06NetworkProfileSchema.parse(profile);
      const b = V06DependencyAdapterBindingSchema.parse(binding);
      if (p.network_context !== "buildkit_builder" ||
          p.cell_id !== config.trusted_cell_id ||
          !["registries", "allowlist"].includes(p.egress_class) ||
          b.profile_revision !== p.revision || b.allowed_fallback !== "none" ||
          (b.ecosystem !== "oci" && b.ecosystem !== "http") ||
          p.source_policy_revision.length === 0 ||
          config.target.owner.kind !== "job" ||
          config.target.owner.jobId !== config.owner.jobId ||
          config.target.owner.leaseId !== config.owner.leaseId ||
          config.target.owner.epoch !== config.owner.epoch ||
          config.owner.jobId === "" || config.owner.leaseId === "") return null;
      // Never qualify a changed builder identity, even with a valid netns PID.
      if (!await holderCurrent()) return null;
      // Never qualify a second BuildKit or changed profile on this host gate.
      if (qualifiedProfile != null || gate != null) return null;
      const result = await runtime.prepareNamespaceTarget({
        identity: config.owner, spec: config.spec, intent: config.intent,
        target: config.target,
      });
      if (!result.admitted) return null;
      gate = result;
      qualifiedProfile = p;
      qualifiedBinding = b;
      return await observe();
    },
    async observeInstalled({ profile_revision, context, enforcer_id }) {
      if (context !== "buildkit_builder" || qualifiedProfile?.revision !== profile_revision ||
          gate?.binding.enforcerId !== enforcer_id) return null;
      return await observe();
    },
  };
}
