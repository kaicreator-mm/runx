/**
 * SshAccessControl for the embedded admin: one-click temporary SSH into a
 * running elastic instance (§10.1 break-glass). Port is derived from the
 * lease id (sshPortFor), so the SG rule, the sshd config (applied by the node
 * image bootstrap) and the admin UI always agree — no state.
 *
 * Lives in the CLI (composition root §21) — only it may import providers.
 */
import { EcfError, sshPortFor } from "@ecf/contracts";
import type { SshAccessProvider } from "@ecf/contracts";
import type { SshAccessControl } from "@ecf/admin";
import type { System } from "./compose.ts";

function isSshAccessProvider(p: unknown): p is SshAccessProvider {
  return typeof (p as SshAccessProvider | undefined)?.openSsh === "function";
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
  return {
    async open(input) {
      const { provider, port } = resolve(input.provider);
      const p = port(input.lease_id);
      const src = `${input.source_ip}/32`;
      const r = await provider.openSsh({ region: input.region, instanceId: input.instance_id, port: p, sourceCidr: src });
      return { publicIp: r.publicIp, port: p, eipAttached: r.eipAttached };
    },
    async close(input) {
      const { provider, port } = resolve(input.provider);
      await provider.closeSsh({ region: input.region, instanceId: input.instance_id, port: port(input.lease_id) });
    },
  };
}
