/**
 * `ecf woodpecker scale [--config f] [--cp url] [--interval ms]`
 *
 * Runs the §14/AC9 autoscaler loop: Woodpecker queue → desired agents → ECF
 * agent leases (HttpEcfLeaseClient against the control plane's woodpecker
 * lease endpoints) → bootstrap (digest-pinned agent image, G3) → idle
 * timeout → release. Audit trail entries (§22 E6) are printed as they occur.
 * SIGINT/SIGTERM stop the loop gracefully.
 */
import { parseArgs } from "node:util";
import { EcfError } from "@ecf/contracts";
import { AutoScaler, HttpEcfLeaseClient, HttpWoodpeckerClient, runAutoScaler } from "@ecf/woodpecker";
import type { ScaleAuditEntry } from "@ecf/woodpecker";
import { defaultControlPlaneUrl, loadConfig } from "../config.ts";
import { usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const sub = args[0];
  if (sub !== "scale") {
    throw usageError(`unknown woodpecker subcommand: ${sub ?? "(missing)"} — expected: scale`);
  }
  const { values } = parseArgs({
    args: args.slice(1),
    options: {
      config: { type: "string" },
      cp: { type: "string" },
      interval: { type: "string" },
    },
    allowPositionals: false,
  });

  const { config } = loadConfig(values.config, ctx.env);
  const wp = config.woodpecker;

  const serverUrl = wp?.serverUrl ?? ctx.env.ECF_WOODPECKER_URL;
  if (!serverUrl) {
    throw new EcfError(
      "validation",
      "woodpecker server URL missing: set ECF_WOODPECKER_URL, config.woodpecker.serverUrl, or pass it in ecf.config.json",
    );
  }
  const wpToken = ctx.env.ECF_WOODPECKER_TOKEN ?? wp?.token ?? "";
  if (!wpToken) ctx.stderr("[ecf] warning: no woodpecker token (ECF_WOODPECKER_TOKEN) — server API calls will likely 401");
  const agentImage = config.cell?.runtime.agentImageRef ?? wp?.agentImage ?? ctx.env.ECF_WOODPECKER_AGENT_IMAGE;
  if (!agentImage) {
    throw new EcfError(
      "validation",
      "woodpecker agentImage missing: set config.woodpecker.agentImage (digest-pinned `<image>[@tag]@sha256:<64hex>`, G3) or ECF_WOODPECKER_AGENT_IMAGE",
    );
  }

  const cpUrl = values.cp ?? ctx.env.ECF_CP_URL ?? wp?.controlPlaneUrl ?? defaultControlPlaneUrl(config);
  const adminToken = ctx.env.ECF_ADMIN_TOKEN ?? config.adminToken ?? "";

  // Pass through only the settings the operator actually configured; the
  // AutoScalerConfigSchema applies its own defaults for the rest.
  const scalerConfig: Record<string, unknown> = { serverUrl, agentImage };
  if (config.cell) {
    // Cell is the single authoritative selector/worker label source. The
    // Woodpecker backend is its executor backend (e.g. local), not the cloud
    // VM provider (e.g. aliyun); never silently infer or wildcard it.
    const extraLabels = config.cell.workers.labels;
    const backend = extraLabels.backend;
    if (!backend) {
      throw new EcfError("validation", "Cell workers.labels.backend required for Woodpecker routing");
    }
    // Every declared worker label is also a mandatory scheduling constraint:
    // buying a worker for a job requiring a different arch/capability is not
    // lawful Cell demand, even when cell/backend happen to match.
    const selector = {
      ...extraLabels,
      backend,
      cell: config.cell.cellId,
      "managed-by": "runx",
    };
    for (const capability of config.cell.workers.requiredCapabilities) {
      if (extraLabels[capability] == null) {
        throw new EcfError("validation", `Cell required capability ${capability} has no explicit scheduler label; cannot prove eligible demand`);
      }
    }
    for (const [key, value] of Object.entries(selector)) {
      if (extraLabels[key] != null && extraLabels[key] !== value) {
        throw new EcfError("validation", `Cell workers.labels.${key} conflicts with effective selector`);
      }
    }
    scalerConfig.selector = selector;
    scalerConfig.workerLabels = { ...extraLabels, ...selector };
    scalerConfig.minAgents = config.cell.scaling.minAgents;
    scalerConfig.maxAgents = config.cell.scaling.maxAgents;
    scalerConfig.idleTimeoutSeconds = config.cell.scaling.idleTimeoutSeconds;
    scalerConfig.scaleIntervalMs = config.cell.scaling.scaleIntervalMs;
    scalerConfig.leaseTtlSeconds = config.cell.scaling.leaseTtlSeconds;
    scalerConfig.agentResources = {
      cpu: config.cell.workers.resources.cpuCount,
      memoryGib: config.cell.workers.resources.memoryGib,
    };
    scalerConfig.egressClass = config.cell.topology.egressClass;
  }
  const agentServerUrl = wp?.agentServerUrl ?? ctx.env.ECF_WOODPECKER_AGENT_SERVER_URL;
  if (agentServerUrl) scalerConfig.agentServerUrl = agentServerUrl;
  if (wp?.agentNamePrefix != null) scalerConfig.agentNamePrefix = wp.agentNamePrefix;
  if (wp?.egressClass != null) scalerConfig.egressClass = wp.egressClass;
  if (!config.cell) {
    if (wp?.minAgents != null) scalerConfig.minAgents = wp.minAgents;
    if (wp?.maxAgents != null) scalerConfig.maxAgents = wp.maxAgents;
    if (wp?.idleTimeoutSeconds != null) scalerConfig.idleTimeoutSeconds = wp.idleTimeoutSeconds;
    if (wp?.leaseTtlSeconds != null) scalerConfig.leaseTtlSeconds = wp.leaseTtlSeconds;
    if (wp?.scaleIntervalMs != null) scalerConfig.scaleIntervalMs = wp.scaleIntervalMs;
  }
  if (wp?.env != null && Object.keys(wp.env).length > 0) scalerConfig.env = wp.env;
  if (!config.cell && (wp?.agentResources?.cpu != null || wp?.agentResources?.memory_gib != null)) {
    scalerConfig.agentResources = {
      ...(wp.agentResources.cpu != null ? { cpu: wp.agentResources.cpu } : {}),
      ...(wp.agentResources.memory_gib != null ? { memoryGib: wp.agentResources.memory_gib } : {}),
    };
  }
  if (values.interval !== undefined) {
    const n = Number(values.interval);
    if (!Number.isInteger(n) || n < 100) throw usageError(`--interval must be an integer >= 100 ms, got: ${values.interval}`);
    scalerConfig.scaleIntervalMs = n;
  }

  const auditSink = (entry: ScaleAuditEntry): void => {
    ctx.stdout(formatAudit(entry));
  };

  const scaler = new AutoScaler({
    woodpecker: new HttpWoodpeckerClient(serverUrl, wpToken),
    // A cold acquire (offers + stock + network + RunInstances) routinely
    // exceeds 10s — the default would spuriously time out while the CP
    // completes the lease server-side (live-observed in ap-southeast-1).
    leases: new HttpEcfLeaseClient(cpUrl, adminToken, undefined, { timeoutMs: 90_000 }),
    config: scalerConfig,
    auditSink,
  });

  ctx.stdout(`[ecf] woodpecker autoscaler starting`);
  ctx.stdout(`  woodpecker:    ${serverUrl}`);
  ctx.stdout(`  control plane: ${cpUrl}`);
  ctx.stdout(`  agent image:   ${agentImage}`);
  ctx.stdout(`  agents:        min=${scaler.config.minAgents} max=${scaler.config.maxAgents} idle_timeout=${scaler.config.idleTimeoutSeconds}s tick=${scaler.intervalMs}ms`);
  ctx.stdout("Press Ctrl+C to stop.");

  const ac = new AbortController();
  const onSignal = (sig: string): void => {
    ctx.stderr(`[ecf] ${sig} received — stopping autoscaler`);
    ac.abort();
  };
  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));
  const handle = runAutoScaler(scaler, { stopSignal: ac.signal });
  await handle.done;
  ctx.stdout(`[ecf] autoscaler stopped (audit entries: ${scaler.getAuditLog().length})`);
  return 0;
}

function formatAudit(e: ScaleAuditEntry): string {
  const parts = [
    `[audit ${e.at}]`,
    `desired=${e.desired}`,
    `current=${e.current}`,
    e.deficit > 0 ? `deficit=${e.deficit}` : null,
    e.surplus > 0 ? `surplus=${e.surplus}` : null,
    e.in_flight > 0 ? `in_flight=${e.in_flight}` : null,
    e.acquired.length > 0 ? `acquired=${JSON.stringify(e.acquired.map((a) => `${a.agent_name}:${a.lease_id}`))}` : null,
    e.released.length > 0 ? `released=${JSON.stringify(e.released.map((r) => r.lease_id))}` : null,
    e.skipped.length > 0 ? `skipped=${JSON.stringify(e.skipped)}` : null,
    e.reasons.length > 0 ? `reasons=${JSON.stringify(e.reasons)}` : null,
    e.error ? `ERROR=${e.error}` : null,
    e.queue ? `queue(pending=${e.queue.pending},running=${e.queue.running})` : null,
  ];
  return parts.filter((p) => p !== null).join(" ");
}
