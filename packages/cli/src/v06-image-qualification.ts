/**
 * runx v0.6 B01 — opt-in provider image qualification.
 *
 * This is NOT the legacy admin image-bake flow: cloud AVAILABLE means only
 * that the provider finished snapshot creation, not that an image is safe for
 * execution. Only a distinct fresh-instance boot + exact pinned observations
 * can make a candidate qualified; registration is non-active until separate
 * authorized promotion. Q04 must test the trusted host adapter against real
 * Aliyun/Tencent hosts before production admission.
 */
import { EcfError, NodeImageRevisionSchema } from "@ecf/contracts";
import type { ImageBakingProvider, NodeImageRevision } from "@ecf/contracts";
import type { NodeImageRegistryClient } from "./node-images.ts";

export interface V06CloudImageEvidence {
  proof_ref: string;
  /** Provenance created by trusted host adapter, not request JSON. */
  approved: boolean;
}
export interface V06ImageQualificationHost {
  prepare(input: { instance_id: string; fingerprint: string }): Promise<{ completed: boolean; exit_code: number; proof: V06CloudImageEvidence }>;
  scrubSecrets(instanceId: string): Promise<V06CloudImageEvidence>;
  quiesce(instanceId: string): Promise<V06CloudImageEvidence>;
  bootFresh(input: { provider: string; region: string; image_id: string; arch: "x86_64" | "arm64" }): Promise<{ instance_id: string; proof: V06CloudImageEvidence }>;
  verifyFresh(input: { instance_id: string; image_id: string; provider: string; region: string; arch: "x86_64" | "arm64" }): Promise<{
    provider: string; region: string; image_id: string; arch: "x86_64" | "arm64";
    agent_ready: boolean; abi_compatible: boolean; network_gate_verified: boolean;
    isolation_verified: boolean; disk_minimum_met: boolean;
    proof: V06CloudImageEvidence;
  }>;
  cleanup(instanceId: string): Promise<void>;
}

export interface V06ImageQualificationInput {
  provider: string;
  region: string;
  arch: "x86_64" | "arm64";
  source_instance_id: string;
  revision_id: string;
  name: string;
  fingerprint_sha256: string;
}

/** Small source verification helper; not a substitute for immutable provider IDs. */
function validId(v: string): boolean {
  return typeof v === "string" && v.length > 0 && v.length <= 256 &&
    v.trim() === v && /^[a-zA-Z0-9._:-]+$/.test(v);
}
function verified(proof: V06CloudImageEvidence): void {
  if (proof?.approved !== true || !validId(proof.proof_ref)) {
    throw new EcfError("provider_error", "v0.6 image qualification lacks trusted host proof");
  }
}

export async function qualifyV06ProviderImage(deps: {
  input: V06ImageQualificationInput;
  providerApi: ImageBakingProvider;
  host: V06ImageQualificationHost;
  registry: NodeImageRegistryClient;
  /** Testable bounded polling; defaults to real clock and actual delay. */
  sleep?: (ms: number) => Promise<void>;
  maxPolls?: number;
}): Promise<{ revision: NodeImageRevision; image_id: string; evidence_refs: readonly string[] }> {
  const { input, providerApi, host, registry } = deps;
  for (const value of [input.provider, input.region, input.source_instance_id, input.revision_id, input.name]) {
    if (!validId(value)) throw new EcfError("validation", "invalid immutable v0.6 image input");
  }
  if (!/^[a-f0-9]{64}$/.test(input.fingerprint_sha256)) {
    throw new EcfError("validation", "image fingerprint must be sha256");
  }
  if (input.arch !== "x86_64" && input.arch !== "arm64") {
    throw new EcfError("validation", "unsupported image architecture");
  }
  const evidence: string[] = [];
  let freshInstance: string | null = null;
  let candidate: NodeImageRevision | null = null;
  let imageId: string | null = null;
  // Cleanup must be attempted even on prepare/script failure. Never publish
  // while a fresh instance or preparation secret remains unresolved.
  try {
    const prep = await host.prepare({ instance_id: input.source_instance_id, fingerprint: input.fingerprint_sha256 });
    if (!prep.completed || prep.exit_code !== 0) throw new EcfError("provider_error", "image preparation not complete");
    verified(prep.proof);
    evidence.push(prep.proof.proof_ref);
    const scrub = await host.scrubSecrets(input.source_instance_id);
    verified(scrub);
    evidence.push(scrub.proof_ref);
    const quiesce = await host.quiesce(input.source_instance_id);
    verified(quiesce);
    evidence.push(quiesce.proof_ref);

    const created = await providerApi.createImageFromInstance({
      region: input.region, instanceId: input.source_instance_id, name: input.name,
    });
    if (!validId(created.imageId)) throw new EcfError("provider_error", "provider did not return immutable image ID");
    imageId = created.imageId;
    const pollMax = deps.maxPolls ?? 180;
    if (!Number.isSafeInteger(pollMax) || pollMax < 1 || pollMax > 180) throw new EcfError("validation", "image polling budget invalid");
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let available = false;
    for (let count = 0; count < pollMax; count += 1) {
      const state = await providerApi.imageStatus({ region: input.region, imageId });
      if (state === "available") { available = true; break; }
      if (state === "failed") throw new EcfError("provider_error", "cloud image creation failed");
      if (state !== "creating") throw new EcfError("provider_error", "unknown cloud image state");
      if (count + 1 < pollMax) await sleep(10_000);
    }
    if (!available) throw new EcfError("provider_error", "cloud image availability timed out");
    // Provider AVAILABLE is NOT qualification: fresh boot MUST be distinct.
    const boot = await host.bootFresh({
      provider: input.provider, region: input.region, image_id: imageId, arch: input.arch,
    });
    if (!validId(boot.instance_id) || boot.instance_id === input.source_instance_id) {
      throw new EcfError("provider_error", "image fresh-instance identity is not distinct");
    }
    freshInstance = boot.instance_id;
    verified(boot.proof);
    evidence.push(boot.proof.proof_ref);
    const tested = await host.verifyFresh({
      instance_id: freshInstance, image_id: imageId,
      provider: input.provider, region: input.region, arch: input.arch,
    });
    if (tested.provider !== input.provider || tested.region !== input.region ||
        tested.image_id !== imageId || tested.arch !== input.arch ||
        !tested.agent_ready || !tested.abi_compatible || !tested.network_gate_verified ||
        !tested.isolation_verified || !tested.disk_minimum_met) {
      throw new EcfError("provider_error", "fresh-instance image qualification failed");
    }
    verified(tested.proof);
    evidence.push(tested.proof.proof_ref);
    candidate = NodeImageRevisionSchema.parse({
      revision_id: input.revision_id,
      created_at: new Date().toISOString(),
      build_source: `bake:${input.source_instance_id}`,
      images: [{ provider: input.provider, region: input.region, image_id: imageId }],
      notes: "v0.6 qualified candidate (inactive; promotion separate)",
    });
  } finally {
    // A leaked test VM or source VM is NOT an admitted qualification.
    // All cleanup failures prevent the post-finally registration.
    const cleanup: string[] = [];
    if (freshInstance != null) {
      try { await host.cleanup(freshInstance); } catch { cleanup.push("fresh instance"); }
    }
    try { await host.cleanup(input.source_instance_id); } catch { cleanup.push("source instance"); }
    if (cleanup.length !== 0) throw new EcfError("provider_error", "image qualification cleanup was unverified");
  }
  if (candidate == null || imageId == null) {
    throw new EcfError("provider_error", "image qualification incomplete");
  }
  // Never activate a per-application image globally from a build side effect.
  registry.register(candidate, false);
  return { revision: candidate, image_id: imageId, evidence_refs: evidence };
}
