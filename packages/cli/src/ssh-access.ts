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
 *   persist REQUESTED intent (write-ahead, before any provider mutation)
 *   -> provider open under a deterministic operation identity
 *   -> persist observed allocation identity immediately
 *   -> persist ASSOCIATED
 *   on close/restart: read durable record -> provider rediscovery + positive
 *   ownership proof -> RELEASING -> released
 *
 * A failed open/close keeps a nonterminal record so a retry (or a restarted
 * process) reconciles instead of allocating a duplicate EIP. Destructive
 * cleanup always belongs to the provider's ownership-proven path.
 *
 * Lives in the CLI (composition root §21) — only it may import providers.
 */
import { breakGlassOperationId, EcfError, sshPortFor } from "@ecf/contracts";
import type { SshAccessProvider } from "@ecf/contracts";
import type { SshAccessControl } from "@ecf/admin";
import type { System } from "./compose.ts";
import type { BreakGlassRecord } from "@ecf/control-plane";

function isSshAccessProvider(p: unknown): p is SshAccessProvider {
  return typeof (p as SshAccessProvider | undefined)?.openSsh === "function";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

  /** One break-glass lifecycle identity: deterministic per target + generation. */
  const operationIdFor = (provider: string, leaseId: string, instanceId: string): string => {
    const ctx = { deployment: system.config.deployment, provider, leaseId, instanceId };
    const prior = store().listBreakGlassByTarget(ctx.deployment, ctx.provider, ctx.leaseId, ctx.instanceId);
    return breakGlassOperationId({ ...ctx, generation: prior.length + 1 });
  };

  const nowIso = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  return {
    async open(input) {
      const { provider, port } = resolve(input.provider);
      const p = port(input.lease_id);
      const src = `${input.source_ip}/32`;
      // D001 write-ahead: reuse the live record after a restart/failed attempt,
      // otherwise mint the next deterministic generation BEFORE any provider
      // mutation — a crash from here on is recoverable by reconciliation.
      let record: BreakGlassRecord | undefined = store().findLiveBreakGlassByTarget(
        system.config.deployment,
        input.provider,
        input.lease_id,
        input.instance_id,
      );
      if (!record) {
        record = {
          operation_id: operationIdFor(input.provider, input.lease_id, input.instance_id),
          deployment: system.config.deployment,
          provider: input.provider,
          region: input.region,
          lease_id: input.lease_id,
          instance_id: input.instance_id,
          ssh_port: p,
          source_cidr: src,
          provider_identity: null,
          allocation_id: null,
          public_ip: null,
          ownership_source: "ecf_allocated",
          state: "requested",
          last_error: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        };
        store().createBreakGlassIntent(record);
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
        // before the caller sees success (crash window closes here).
        if (r.allocationId !== undefined || r.providerIdentity !== undefined || r.publicIp !== undefined) {
          store().updateBreakGlassObservedAllocation(record.operation_id, {
            allocationId: r.allocationId ?? null,
            publicIp: r.publicIp ?? null,
            providerIdentity: r.providerIdentity ?? null,
          });
        }
        store().updateBreakGlassState(record.operation_id, "associated");
        return { publicIp: r.publicIp, port: p, eipAttached: r.eipAttached };
      } catch (err) {
        // Nonterminal + last_error: a retry reconciles (provider rediscovery
        // by deterministic identity) instead of allocating a duplicate EIP.
        store().updateBreakGlassState(record.operation_id, "error", errorMessage(err));
        throw err;
      }
    },

    async close(input) {
      const { provider, port } = resolve(input.provider);
      const p = port(input.lease_id);
      const record = store().findLiveBreakGlassByTarget(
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
      store().updateBreakGlassState(record.operation_id, "releasing");
      try {
        const r = await provider.closeSsh({
          region: input.region,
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
    },
  };
}
