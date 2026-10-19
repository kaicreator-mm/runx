/**
 * E01: post-launch *live* Service proof from the existing gated OCI runner.
 * This is an observation, not an execution/lease/health authority.
 *
 * A Service is never READY because its command was queued or because
 * ENV003 emitted ACCEPTED. Node must inspect exact running container and
 * holder identity, re-observe namespace and gate, then send the evidence
 * over the existing ENV003 authenticated transport (X01 composition).
 */
import type { GateExecutor } from "@ecf/network";
import { verifyNamespaceTargetCurrent } from "@ecf/network";
import type { OciGatedPrepared } from "./oci-gated-runtime.ts";

export interface V06AgentRunningProof {
  service_id: string;
  env_id: string;
  execution_id: string;
  owner_id: string;
  generation: number;
  lease_id: string;
  epoch: number;
  agent_incarnation_id: string;
  workload_container_id: string;
  enforcer_id: string;
  checked_at: string;
  live_container_and_gate_verified: true;
}

export async function observeV06AgentServiceRunning(input: {
  service_id: string;
  execution_id: string;
  lease_id: string;
  epoch: number;
  agent_incarnation_id: string;
  prepared: OciGatedPrepared;
  executor: Pick<GateExecutor, "exec">;
  now: () => string;
}): Promise<V06AgentRunningProof | null> {
  const p = input.prepared;
  if (p.owner.kind !== "environment" || p.workloadContainerId == null ||
      !input.execution_id || !input.lease_id || !input.agent_incarnation_id ||
      !Number.isSafeInteger(input.epoch) || input.epoch <= 0 ||
      p.gate.binding.status !== "ready") return null;
  const holder = await verifyNamespaceTargetCurrent(input.executor, p.target);
  if (!holder.ok) return null;
  const check = await input.executor.exec([
    "docker", "inspect", "--format", "{{json .}}", p.workloadContainerId,
  ], { timeoutMs: 10_000 });
  if (check.code !== 0) return null;
  let doc: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(check.stdout);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    doc = parsed as Record<string, unknown>;
  } catch { return null; }
  const state = doc.State as { Running?: unknown } | undefined;
  const config = doc.Config as { Labels?: Record<string,string> } | undefined;
  const host = doc.HostConfig as { NetworkMode?: unknown } | undefined;
  const labels = config?.Labels;
  if (doc.Id !== p.workloadContainerId || state?.Running !== true || labels == null ||
      host?.NetworkMode !== `container:${p.target.holderContainerId}` ||
      labels["ecf.net001.managed"] !== "true" ||
      labels["ecf.net001.role"] !== "workload" ||
      labels["ecf.net001.owner-kind"] !== "environment" ||
      labels["ecf.net001.env-id"] !== p.owner.envId ||
      labels["ecf.net001.owner-id"] !== p.owner.ownerId ||
      labels["ecf.net001.generation"] !== String(p.owner.generation)) return null;
  const tick = await p.gate.monitorTick();
  if (tick.kind !== "ok" || !await p.gate.heartbeat()) return null;
  // Existing gate enforces kernel policy; neither process health alone nor
  // a build artefact attests a live workload.
  return {
    service_id: input.service_id,
    env_id: p.owner.envId,
    execution_id: input.execution_id,
    owner_id: p.owner.ownerId,
    generation: p.owner.generation,
    lease_id: input.lease_id,
    epoch: input.epoch,
    agent_incarnation_id: input.agent_incarnation_id,
    workload_container_id: p.workloadContainerId,
    enforcer_id: p.gate.binding.enforcerId,
    checked_at: input.now(),
    live_container_and_gate_verified: true,
  };
}
