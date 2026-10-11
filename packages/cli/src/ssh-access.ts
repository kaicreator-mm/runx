/**
 * SshAccessControl for the embedded admin: one-click temporary SSH into a
 * running elastic instance (§10.1 break-glass). Port is derived from the
 * lease id (sshPortFor), so the SG rule, the sshd config (applied by the node
 * image bootstrap) and the admin UI always agree — no state.
 *
 * D001 (#34): this is the composition boundary between the Control Plane
 * SQLite store (durable BreakGlass ownership authority) and the selected
 * provider. Every break-glass lifecycle is:
 *
 *   claim the single live operation atomically (write-ahead, before any
 *   provider mutation; races converge on one operation identity)
 *   -> provider open under a deterministic operation identity
 *   -> persist observed allocation identity immediately (monotonic — never
 *      cleared, never rebound)
 *   -> persist ASSOCIATED (compare-and-set; a close that raced the open
 *      keeps the record nonterminal with the allocation retained)
 *   on close/restart: read durable record -> reconcile against the RECORDED
 *   region (drift fails closed) -> provider rediscovery + positive ownership
 *   proof -> RELEASING -> released
 *
 * A failed open/close keeps a nonterminal record so a retry (or a restarted
 * process) reconciles instead of allocating a duplicate EIP. Destructive
 * cleanup always belongs to the provider's ownership-proven path.
 *
 * Lives in the CLI (composition root §21) — only it may import providers.
 */
import { breakGlassOperationId, EcfError, sanitizeErrorText, sshPortFor } from "@ecf/contracts";
import type { SshAccessProvider } from "@ecf/contracts";
import type { SshAccessControl } from "@ecf/admin";
import type { System } from "./compose.ts";
import type { BreakGlassRecord } from "@ecf/control-plane";

function isSshAccessProvider(p: unknown): p is SshAccessProvider {
  return typeof (p as SshAccessProvider | undefined)?.openSsh === "function";
}

/**
 * Secret-safe bounded error text for durable `last_error` (D001 review
 * P2-02): raw thrown messages can embed SDK request dumps — redact and
 * bound before anything is persisted.
 */
function errorMessage(err: unknown): string {
  return sanitizeErrorText(err instanceof Error ? err.message : String(err));
}

/**
 * #76 same-target effect fence.
 *
 * D003 guarantees one active file-backed Store owner process. Inside that
 * admitted process, multiple SshAccess facades may still race on the same
 * target. Opens are shared because the provider operation is deterministic by
 * operation_id and existing D001 tests require racing opens to converge.
 * Close is exclusive: it cannot commit RELEASED while ANY open/reconcile call
 * for that target is still awaiting a provider outcome, and no new open can
 * start while close owns the target.
 *
 * This fence deliberately does NOT replace durable ownership. It closes the
 * only remaining intra-process window in which a released g1 could allow g2 to
 * be minted before an older g1 provider call returns. A process crash drops
 * the fence, but also drops the in-flight caller; the durable nonterminal g1
 * record remains the restart/reconciliation authority.
 */
interface BreakGlassEffectFence {
  openers: number;
  closing: boolean;
}

const breakGlassEffectFences = new WeakMap<object, Map<string, BreakGlassEffectFence>>();

function effectFenceMap(store: object): Map<string, BreakGlassEffectFence> {
  let map = breakGlassEffectFences.get(store);
  if (map == null) {
    map = new Map();
    breakGlassEffectFences.set(store, map);
  }
  return map;
}

function breakGlassTargetKey(
  deployment: string,
  provider: string,
  leaseId: string,
  instanceId: string,
): string {
  return JSON.stringify([deployment, provider, leaseId, instanceId]);
}

function acquireOpenEffectFence(store: object, key: string): () => void {
  const map = effectFenceMap(store);
  const fence = map.get(key) ?? { openers: 0, closing: false };
  if (fence.closing) {
    throw new EcfError(
      "conflict",
      "break-glass target is closing; refusing a concurrent open/reconcile effect (D001 fail-closed)",
    );
  }
  fence.openers += 1;
  map.set(key, fence);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fence.openers -= 1;
    if (fence.openers === 0 && !fence.closing) map.delete(key);
  };
}

function acquireCloseEffectFence(store: object, key: string): () => void {
  const map = effectFenceMap(store);
  const fence = map.get(key) ?? { openers: 0, closing: false };
  if (fence.closing || fence.openers > 0) {
    throw new EcfError(
      "conflict",
      "break-glass target has an open/reconcile effect in flight; refusing concurrent close (D001 fail-closed)",
    );
  }
  fence.closing = true;
  map.set(key, fence);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fence.closing = false;
    if (fence.openers === 0) map.delete(key);
  };
}

export function createSshAccess(system: System): SshAccessControl {
  const resolve = (providerName: string): { provider: SshAccessProvider; port: (leaseId: string) => number } => {
    const provider = system.registry.get(providerName);
    if (!provider) throw new EcfError("not_found", `provider ${providerName} 未注册`);
    if (!isSshAccessProvider(provider)) {
      throw new EcfError("validation", `provider ${providerName} 不支持 SSH 放行（需要 aliyun/tencent）`);
    }
    return { provider, port: sshPortFor };
  };

  const store = () => system.cp.store;

  const nowIso = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  return {
    async open(input) {
      const { provider, port } = resolve(input.provider);
      const p = port(input.lease_id);
      const src = `${input.source_ip}/32`;
      const durableStore = store();
      const targetKey = breakGlassTargetKey(
        system.config.deployment,
        input.provider,
        input.lease_id,
        input.instance_id,
      );
      const releaseEffectFence = acquireOpenEffectFence(durableStore, targetKey);
      try {
      // D001 write-ahead + P1-06 atomic claim: the single live operation for
      // this target is claimed in one IMMEDIATE transaction — a restart/failed
      // attempt resumes it, and two racing openers converge on the SAME
      // operation identity instead of minting g1/g2 (two EIPs). Region drift
      // against the persisted record fails closed (P1-03).
      const record = store().claimBreakGlassOperation({
        deployment: system.config.deployment,
        provider: input.provider,
        leaseId: input.lease_id,
        instanceId: input.instance_id,
        region: input.region,
        sshPort: p,
        sourceCidr: src,
        operationIdForGeneration: (generation) =>
          breakGlassOperationId({
            deployment: system.config.deployment,
            provider: input.provider,
            leaseId: input.lease_id,
            instanceId: input.instance_id,
            generation,
          }),
        createdAt: nowIso(),
      });
      if (record.state === "releasing") {
        // A close is in flight for this operation; an open must not overrun
        // it (P1-06). Retry after the close settles.
        throw new EcfError(
          "conflict",
          `break-glass 操作 ${record.operation_id} 正在关闭（releasing），拒绝并行重开；请稍后重试（D001 fail-closed）`,
        );
      }
      try {
        const r = await provider.openSsh({
          region: input.region,
          instanceId: input.instance_id,
          port: p,
          sourceCidr: src,
          operationId: record.operation_id,
          allocationId: record.allocation_id,
        });
        // Persist the observed provider identity as soon as it is observed —
        // before the caller sees success (crash window closes here). Null
        // observations are omitted (P1-04): an already-proven allocation or
        // identity must never be erased by a "public IP now present" result.
        const observed: { allocationId?: string; publicIp?: string; providerIdentity?: string } = {};
        if (r.allocationId != null) observed.allocationId = r.allocationId;
        if (r.publicIp != null) observed.publicIp = r.publicIp;
        if (r.providerIdentity != null) observed.providerIdentity = r.providerIdentity;
        if (Object.keys(observed).length > 0) {
          store().updateBreakGlassObservedAllocation(record.operation_id, observed);
        }
        try {
          store().updateBreakGlassState(record.operation_id, "associated");
        } catch (stateErr) {
          // The close raced this open (releasing/released reached first).
          // Keep whatever allocation identity was observed VISIBLE and
          // nonterminal so reconciliation releases it — never a silent
          // terminal record over a live EIP (P1-06).
          const current = store().getBreakGlassByOperation(record.operation_id);
          const observedAlloc = r.allocationId ?? null;
          if (current?.state === "released" && observedAlloc != null) {
            store().reactivateBreakGlassAfterRacedRelease(
              record.operation_id,
              {
                allocationId: observedAlloc,
                providerIdentity: r.providerIdentity ?? null,
                publicIp: r.publicIp ?? null,
              },
              "close 在 open 分配期间提交了 released（竞态）；已凭观察到的分配身份重新激活为非终态，等待调和释放（D001）",
            );
          } else {
            store().updateBreakGlassState(
              record.operation_id,
              "error",
              "close 与 open 竞态（releasing）；分配身份已保留，等待调和释放（D001）",
            );
          }
          throw stateErr;
        }
        return { publicIp: r.publicIp, port: p, eipAttached: r.eipAttached };
      } catch (err) {
        // Nonterminal + sanitized last_error: a retry reconciles (provider
        // rediscovery by deterministic identity) instead of allocating a
        // duplicate EIP. A terminal-released record must not be rewritten.
        const current = store().getBreakGlassByOperation(record.operation_id);
        if (!current || current.state !== "released") {
          store().updateBreakGlassState(record.operation_id, "error", errorMessage(err));
        }
        throw err;
      }
      } finally {
        releaseEffectFence();
      }
    },

    async close(input) {
      const { provider, port } = resolve(input.provider);
      const p = port(input.lease_id);
      const durableStore = store();
      const targetKey = breakGlassTargetKey(
        system.config.deployment,
        input.provider,
        input.lease_id,
        input.instance_id,
      );
      const releaseEffectFence = acquireCloseEffectFence(durableStore, targetKey);
      try {
      const record = durableStore.findLiveBreakGlassByTarget(
        system.config.deployment,
        input.provider,
        input.lease_id,
        input.instance_id,
      );
      if (!record) {
        // No durable record (pre-D001 session, or already fully closed): the
        // SG revocation is still safe (ECF-marker guarded) and the provider's
        // ownership gate decides on the EIP — nothing unproven is released.
        await provider.closeSsh({
          region: input.region,
          instanceId: input.instance_id,
          port: p,
          operationId: breakGlassOperationId({
            deployment: system.config.deployment,
            provider: input.provider,
            leaseId: input.lease_id,
            instanceId: input.instance_id,
          }),
        });
        return;
      }
      if (record.region !== input.region) {
        // P1-03: the durable record is the authority — reconciling region A's
        // EIP against region B would observe absence and falsely mark released.
        throw new EcfError(
          "conflict",
          `break-glass 记录绑定 region ${record.region}，拒绝以 ${input.region} 关闭（D001 fail-closed）；请用记录的 region 重试`,
        );
      }
      if (record.state === "requested") {
        // P1-06: an open may still be in flight (provider outcome unknown);
        // closing now could observe a not-yet-allocated EIP, conclude
        // already_gone and commit released right before the allocate lands.
        throw new EcfError(
          "conflict",
          `break-glass 操作 ${record.operation_id} 处于 requested（open 结果未知，可能仍在进行），拒绝关闭；请先重试 open 让其落定，或稍后重试 close（D001 fail-closed）`,
        );
      }
      store().updateBreakGlassState(record.operation_id, "releasing");
      try {
        const r = await provider.closeSsh({
          region: record.region, // persisted authority region (P1-03)
          instanceId: input.instance_id,
          port: p,
          operationId: record.operation_id,
          allocationId: record.allocation_id,
          providerIdentity: record.provider_identity,
        });
        if (r.allocationId) {
          store().updateBreakGlassObservedAllocation(record.operation_id, { allocationId: r.allocationId });
        }
        store().updateBreakGlassState(record.operation_id, "released");
      } catch (err) {
        // SG revoke may have succeeded while the EIP release failed — the
        // record stays nonterminal (releasing/error) so close is retryable and
        // never claims terminal success (D001 T08).
        store().updateBreakGlassState(record.operation_id, "error", errorMessage(err));
        throw err;
      }
      } finally {
        releaseEffectFence();
      }
    },
  };
}
