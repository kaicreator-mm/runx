/**
 * CiScalerHandle implementation for the embedded admin: runs the §14/AC9
 * autoscaler loop in-process against the control plane, driven entirely from
 * the Woodpecker settings saved in the admin UI (server URL, API token,
 * digest-pinned agent image, optional pre-provisioned agent-secret pool for
 * Woodpecker servers without POST /api/agents).
 *
 * Lives in the CLI (composition root §21) — only it may import @ecf/woodpecker.
 */
import { EcfError } from "@ecf/contracts";
import { AutoScaler, HttpEcfLeaseClient, HttpWoodpeckerClient, runAutoScaler } from "@ecf/woodpecker";
import type { AutoScalerHandle } from "@ecf/woodpecker";
import type { CiScalerHandle, CiScalerStatus, WoodpeckerSettings } from "@ecf/admin";

const AUDIT_TAIL = 50;

export function createCiScaler(cpUrl: string, cpAdminToken: string, log: (msg: string) => void): CiScalerHandle {
  let handle: AutoScalerHandle | null = null;
  let abort: AbortController | null = null;
  let startedAt: string | null = null;
  let lastError: string | null = null;
  let audit: string[] = [];

  return {
    status(): CiScalerStatus {
      return { running: handle != null, started_at: startedAt, last_error: lastError, audit: [...audit] };
    },

    async start(cfg: WoodpeckerSettings): Promise<void> {
      if (handle) throw new EcfError("conflict", "扩缩容已在运行，先停止再启动");
      lastError = null;
      const scaler = new AutoScaler({
        config: {
          serverUrl: cfg.serverUrl,
          ...(cfg.agentServerUrl ? { agentServerUrl: cfg.agentServerUrl } : {}),
          agentImage: cfg.agentImage,
          preProvisionedTokens: cfg.preProvisionedTokens,
        },
        woodpecker: new HttpWoodpeckerClient(cfg.serverUrl, cfg.apiToken),
        leases: new HttpEcfLeaseClient(cpUrl, cpAdminToken),
        // E6/AC9 audit: keep a tail for the UI, mirror to the process log.
        auditSink: (entry: unknown) => {
          const line = `${new Date().toISOString().slice(11, 19)} ${JSON.stringify(entry)}`;
          audit.push(line);
          if (audit.length > AUDIT_TAIL) audit = audit.slice(-AUDIT_TAIL);
          log(`[ci-scaler] ${line}`);
        },
      });
      abort = new AbortController();
      try {
        handle = runAutoScaler(scaler, { stopSignal: abort.signal });
      } catch (err) {
        handle = null;
        throw err;
      }
      startedAt = new Date().toISOString();
      log(`[ci-scaler] started → woodpecker ${cfg.serverUrl} · cp ${cpUrl}`);
    },

    async stop(): Promise<void> {
      if (!handle) return;
      const h = handle;
      handle = null;
      abort?.abort();
      abort = null;
      try {
        await h.done;
      } finally {
        startedAt = null;
        log("[ci-scaler] stopped");
      }
    },
  };
}
