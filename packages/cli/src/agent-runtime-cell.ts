/**
 * `ecf` Cell agent-runtime composition shell (A04, #663).
 *
 * CLI-side entry for the private-Cell agent runtime: parses the operator
 * environment into the STRICT runtime boundary (private NFS root + endpoints,
 * target session-DB path, expected ZCode version prefix) and validates it
 * fail-closed BEFORE any capability wiring — no public IP/NFS/SSH endpoint can
 * pass. All capability semantics (non-root NFS identity fences, per-capability
 * READY projection, session-DB restore from the private NFS snapshot, the
 * ZCode+NFS-RW+SSH readiness stage) live in @ecf/node-agent's
 * agent-state/cell-mount layer; this shell only composes and injects, so it
 * stays a thin, typechecked adapter with no duplicated trust decisions.
 *
 * Wiring note (honest scope): the runtime command registration and the real
 * probe implementations (POSIX stat/exec) are composed by the Cell runtime
 * entrypoint in the V03 lane; until then this module is importable and
 * typechecked with its defaults typed-UNAVAILABLE — never a silent partial
 * grant.
 */
/**
 * Local fail-closed plan/boundary error (the shared contracts error-code
 * enum stays A02-scoped; runtime planning is a CLI-boundary concern).
 */
export class AgentRuntimeCellPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentRuntimeCellPlanError";
  }
}

/**
 * Structural mirrors of the node-agent cell-mount surface (same pattern as
 * the MCP tool snapshots): the real implementation is injected by the Cell
 * runtime entrypoint; no cross-package import is introduced here.
 */
export interface CellEndpoint {
  kind: "nfs" | "ssh" | "proxy";
  host: string;
  port: number;
}
export interface CellCapabilityProbeMirror {
  capability: "nfs" | "ssh" | "proxy" | "zcode";
  ready: boolean;
  detail: string;
}
export interface CellRuntimeReadiness {
  ready: boolean;
  capabilities: readonly CellCapabilityProbeMirror[];
  notReady: readonly string[];
  sessionRestore: { restored: boolean; snapshotId: string | null; artifactSha256: string | null; detail: string };
}
export type CellRuntimeReadinessStageFn = (plan: AgentRuntimeCellPlan) => Promise<CellRuntimeReadiness>;

/** Operator environment keys consumed by the Cell runtime (no secrets). */
export interface AgentRuntimeCellEnv {
  /** Private Cell NFS root (e.g. /srv/cell/agent-state). */
  readonly RUNX_CELL_NFS_ROOT?: string;
  /** Private NFS endpoint host:port (validation only — mount already done). */
  readonly RUNX_CELL_NFS_ENDPOINT?: string;
  /** Private SSH gateway endpoint host:port (pinned trust, M05 lane). */
  readonly RUNX_CELL_SSH_ENDPOINT?: string;
  /** Optional private DeepSeek proxy endpoint host:port. */
  readonly RUNX_CELL_PROXY_ENDPOINT?: string;
  /** Live local ZCode session DB path the snapshot restores into. */
  readonly RUNX_CELL_SESSION_DB_PATH?: string;
  /** NFS manifest path for the A02 snapshot store. */
  readonly RUNX_CELL_MANIFEST_PATH?: string;
  /** Writer id for manifest appends. */
  readonly RUNX_CELL_WRITER_ID?: string;
  /** Optional expected ZCode version prefix (readiness gate). */
  readonly RUNX_CELL_ZCODE_VERSION_PREFIX?: string;
}

export interface AgentRuntimeCellPlan {
  nfs: { root: string; endpoint: CellEndpoint };
  ssh: CellEndpoint;
  proxy?: { endpoint: CellEndpoint };
  sessionDbPath: string;
  manifestPath: string;
  writerId: string;
  zcodeVersionPrefix?: string;
}

function parseEndpoint(kind: CellEndpoint["kind"], raw: string): CellEndpoint {
  const idx = raw.lastIndexOf(":");
  if (idx <= 0 || idx === raw.length - 1) {
    throw new AgentRuntimeCellPlanError(`${kind} endpoint "${raw}" must be host:port`);
  }
  const host = raw.slice(0, idx);
  const port = Number(raw.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new AgentRuntimeCellPlanError(`${kind} endpoint "${raw}" port is not valid`);
  }
  return { kind, host, port };
}

/**
 * Parse + validate the operator environment into the runtime plan. Fails
 * closed on missing mandatory fields; NEVER invents endpoints or paths.
 */
export function planAgentRuntimeCell(env: AgentRuntimeCellEnv): AgentRuntimeCellPlan {
  const required: readonly [keyof AgentRuntimeCellEnv, string][] = [
    ["RUNX_CELL_NFS_ROOT", "private NFS root"],
    ["RUNX_CELL_NFS_ENDPOINT", "private NFS endpoint"],
    ["RUNX_CELL_SSH_ENDPOINT", "private SSH endpoint"],
    ["RUNX_CELL_SESSION_DB_PATH", "local session DB path"],
    ["RUNX_CELL_MANIFEST_PATH", "NFS manifest path"],
    ["RUNX_CELL_WRITER_ID", "manifest writer id"],
  ];
  for (const [key, label] of required) {
    const value = env[key];
    if (typeof value !== "string" || value.trim() === "") {
      throw new AgentRuntimeCellPlanError(`Cell runtime requires ${label} (${String(key)})`);
    }
  }
  const plan: AgentRuntimeCellPlan = {
    nfs: {
      root: env.RUNX_CELL_NFS_ROOT as string,
      endpoint: parseEndpoint("nfs", env.RUNX_CELL_NFS_ENDPOINT as string),
    },
    ssh: parseEndpoint("ssh", env.RUNX_CELL_SSH_ENDPOINT as string),
    sessionDbPath: env.RUNX_CELL_SESSION_DB_PATH as string,
    manifestPath: env.RUNX_CELL_MANIFEST_PATH as string,
    writerId: env.RUNX_CELL_WRITER_ID as string,
    ...(env.RUNX_CELL_PROXY_ENDPOINT !== undefined && env.RUNX_CELL_PROXY_ENDPOINT !== ""
      ? { proxy: { endpoint: parseEndpoint("proxy", env.RUNX_CELL_PROXY_ENDPOINT) } }
      : {}),
    ...(env.RUNX_CELL_ZCODE_VERSION_PREFIX !== undefined && env.RUNX_CELL_ZCODE_VERSION_PREFIX !== ""
      ? { zcodeVersionPrefix: env.RUNX_CELL_ZCODE_VERSION_PREFIX }
      : {}),
  };
  return plan;
}

/** Typed-UNAVAILABLE readiness until the Cell runtime wiring is composed. */
export function unavailableRuntimeStage(reason: string): CellRuntimeReadinessStageFn {
  return async () => {
    throw new AgentRuntimeCellPlanError(`Cell runtime readiness stage is not wired: ${reason}`);
  };
}

/**
 * Run the readiness stage for a parsed plan via an injected stage function
 * (the real @ecf/node-agent implementation with POSIX probes is injected by
 * the Cell runtime entrypoint; tests inject fakes).
 */
export async function runAgentRuntimeCellReadiness(
  plan: AgentRuntimeCellPlan,
  stage: CellRuntimeReadinessStageFn,
): Promise<CellRuntimeReadiness> {
  return stage(plan);
}
