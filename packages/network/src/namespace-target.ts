/**
 * NET001 namespace-target seam (W1-R2; Execution Pack v0.4-NET001-2e2720ca-E1).
 *
 * A structural, consumer-neutral description of a PRE-EXISTING trusted holder
 * network namespace (created and lifecycle-owned outside the gate — by the
 * node-agent's OCI adapter as an inert container) onto which the complete
 * existing N001/N002 enforcement is installed by
 * `GateRuntime.prepareNamespaceTarget`.
 *
 * The target carries facts to VERIFY, not to trust: the exact holder container
 * id, a host-pid namespace handle, the namespace inode observed at record time
 * and the typed workload owner identity. This module holds no policy
 * semantics, no alternative compiler and no lifecycle authority — it is the
 * additive seam the gate runtime, the watchdog and the adapter share.
 */
import { z } from "zod";
import type { GateExecResult, GateExecutor } from "./gate-runtime.ts";

// ---------------------------------------------------------------------------
// Typed workload owner identity (consumer-neutral; mirrors the identity
// fields of ENV001 AllocationConsumerSchema without importing contracts —
// S0 stays read-only and the network package stays contracts-light).
// ---------------------------------------------------------------------------

export const GatedWorkloadOwnerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("job"),
    jobId: z.string().min(1),
    leaseId: z.string().min(1),
    epoch: z.number().int().min(1),
  }),
  z.object({
    kind: z.literal("environment"),
    envId: z.string().min(1),
    ownerId: z.string().min(1),
    generation: z.number().int().min(1),
  }),
]);
export type GatedWorkloadOwner = z.infer<typeof GatedWorkloadOwnerSchema>;

// ---------------------------------------------------------------------------
// NetworkNamespaceTarget
// ---------------------------------------------------------------------------

export const NetworkNamespaceTargetSchema = z.object({
  /** Exact holder container identity (docker container id or exact name). */
  holderContainerId: z.string().min(1),
  /** Host pid of the holder's init process — the nsenter/`ip ... netns` handle. */
  namespacePid: z.number().int().min(1),
  /** Inode of /proc/<namespacePid>/ns/net observed when the target was recorded. */
  namespaceInode: z.number().int().min(1),
  /** Typed workload owner identity the gate admission must match. */
  owner: GatedWorkloadOwnerSchema,
});
export type NetworkNamespaceTarget = z.infer<typeof NetworkNamespaceTargetSchema>;

// ---------------------------------------------------------------------------
// Host-executor helpers
// ---------------------------------------------------------------------------

/** argv that runs `cmd` inside the target's network namespace (host fs stays
 *  visible — the same probe/readback binaries as the legacy netns path). */
export function targetEnterArgv(target: Pick<NetworkNamespaceTarget, "namespacePid">, ...cmd: string[]): string[] {
  return ["nsenter", "-t", String(target.namespacePid), "-n", ...cmd];
}

/** Parses a `readlink /proc/<pid>/ns/net` line ("net:[4026533087]") into an inode. */
export function parseNetnsInode(readlinkOut: string): number | null {
  const m = /^\s*net:\[(\d+)\]\s*$/.exec(readlinkOut);
  if (!m || !m[1]) return null;
  const inode = Number(m[1]);
  return Number.isSafeInteger(inode) && inode >= 1 ? inode : null;
}

/** Freshly observe the netns inode of a live pid through the executor seam. */
export async function observeNamespaceInode(
  executor: GateExecutor,
  pid: number,
  timeoutMs = 10_000,
): Promise<number | null> {
  const r: GateExecResult = await executor.exec(["readlink", `/proc/${pid}/ns/net`], { timeoutMs });
  if (r.code !== 0) return null;
  return parseNetnsInode(r.stdout);
}

export type NamespaceTargetVerification =
  | { ok: true }
  | { ok: false; reason: "holder-missing" | "holder-inode-changed"; detail: string };

/**
 * The K1/N12 target check: re-observe the holder namespace inode and compare
 * it against the recorded one. A dead holder (pid gone) is "holder-missing";
 * a pid whose namespace was recreated is "holder-inode-changed". Both refuse
 * before any workload process creation.
 */
export async function verifyNamespaceTargetCurrent(
  executor: GateExecutor,
  target: NetworkNamespaceTarget,
  timeoutMs = 10_000,
): Promise<NamespaceTargetVerification> {
  const inode = await observeNamespaceInode(executor, target.namespacePid, timeoutMs);
  if (inode === null) {
    return {
      ok: false,
      reason: "holder-missing",
      detail: `holder namespace /proc/${target.namespacePid}/ns/net is not observable (holder ${target.holderContainerId} dead or pid reused)`,
    };
  }
  if (inode !== target.namespaceInode) {
    return {
      ok: false,
      reason: "holder-inode-changed",
      detail: `holder namespace inode changed: recorded ${target.namespaceInode}, observed ${inode} (holder ${target.holderContainerId})`,
    };
  }
  return { ok: true };
}
