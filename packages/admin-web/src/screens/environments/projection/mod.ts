/**
 * SEP04-B (#729) — truthful view projections for the environment and
 * execution screens. Pure functions: accepted/queued/running/succeeded/
 * failed/cancelled/ambiguous stay distinct, and an unknown or missing outcome
 * is never rendered as success. HTTP acceptance alone never implies terminal.
 */

export type OperationTone = "pending" | "active" | "good" | "bad" | "warn";

export interface OperationView {
  state: "accepted" | "queued" | "running" | "succeeded" | "failed" | "cancelled" | "ambiguous";
  terminal: boolean;
  tone: OperationTone;
  /** zh label safe for display. */
  label: string;
}

const OUTCOME_VIEWS: Record<string, OperationView> = {
  accepted: { state: "accepted", terminal: false, tone: "pending", label: "已受理（未开始）" },
  running: { state: "running", terminal: false, tone: "active", label: "运行中" },
  succeeded: { state: "succeeded", terminal: true, tone: "good", label: "已成功（终态）" },
  failed: { state: "failed", terminal: true, tone: "bad", label: "已失败（终态）" },
  ambiguous: { state: "ambiguous", terminal: false, tone: "warn", label: "结果不明（不可当作成功）" },
};

/**
 * Classify an authority operation outcome. Unknown/absent states fail into
 * "ambiguous" — the one nonterminal state that can never be mistaken for
 * progress or success.
 */
export function classifyOutcome(outcome: { state?: unknown; terminal?: unknown } | null | undefined): OperationView {
  if (outcome && typeof outcome.state === "string" && outcome.state in OUTCOME_VIEWS) {
    const view = OUTCOME_VIEWS[outcome.state]!;
    // The terminal flag is derived from the state, never trusted from the wire.
    return { ...view, terminal: view.state === "succeeded" || view.state === "failed" };
  }
  return { state: "ambiguous", terminal: false, tone: "warn", label: "结果不明（不可当作成功）" };
}

export type EnvironmentTone = "good" | "active" | "pending" | "neutral";

export interface EnvironmentStateView {
  tone: EnvironmentTone;
  label: string;
  /** True while a lifecycle transition is in flight and no new work should start. */
  busy: boolean;
}

const ENVIRONMENT_STATE_VIEWS: Record<string, EnvironmentStateView> = {
  READY: { tone: "good", label: "READY（可执行）", busy: false },
  CREATING: { tone: "pending", label: "CREATING（创建中）", busy: true },
  SAVING: { tone: "active", label: "SAVING（保存中）", busy: true },
  RELEASING: { tone: "active", label: "RELEASING（释放中）", busy: true },
  RESUMING: { tone: "active", label: "RESUMING（恢复中）", busy: true },
  DELETING: { tone: "active", label: "DELETING（删除中）", busy: true },
  RELEASED: { tone: "neutral", label: "RELEASED（已释放）", busy: false },
  DELETED: { tone: "neutral", label: "DELETED（已删除）", busy: false },
};

/** Unknown environment states render as busy/unknown — never as READY. */
export function classifyEnvironmentState(state: unknown): EnvironmentStateView {
  if (typeof state === "string" && state in ENVIRONMENT_STATE_VIEWS) return ENVIRONMENT_STATE_VIEWS[state]!;
  return { tone: "pending", label: "未知状态（不可当作 READY）", busy: true };
}

export interface EnvironmentRow {
  id: string;
  state: EnvironmentStateView;
  generation: number;
  stateVersion: number;
  checkpointStatus: string;
  purgePending: boolean;
  allocated: boolean;
}

export type EnvironmentRowsResult =
  | { ok: true; rows: EnvironmentRow[] }
  | { ok: false; code: "invalid_environment_response" | "tenant_mismatch" };

/**
 * Project the v2 list feed (S0 environment views) to table rows. Foreign
 * tenants and malformed views poison the whole projection — no partial,
 * no fabricated empty success.
 */
export function projectEnvironmentRows(raw: unknown, tenant: string): EnvironmentRowsResult {
  if (!tenant || !raw || typeof raw !== "object" || Array.isArray(raw) ||
    !Array.isArray((raw as { environments?: unknown }).environments)) {
    return { ok: false, code: "invalid_environment_response" };
  }
  const views = (raw as { environments: unknown[] }).environments;
  const rows: EnvironmentRow[] = [];
  for (const value of views) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, code: "invalid_environment_response" };
    }
    const view = value as Record<string, unknown>;
    const env = view.environment;
    const checkpoint = view.checkpoint;
    if (!env || typeof env !== "object" || Array.isArray(env) ||
        !checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) {
      return { ok: false, code: "invalid_environment_response" };
    }
    const e = env as Record<string, unknown>;
    const c = checkpoint as Record<string, unknown>;
    if (e.tenant !== tenant) return { ok: false, code: "tenant_mismatch" };
    if (typeof e.env_id !== "string" || !e.env_id ||
        !Number.isSafeInteger(e.generation) || !Number.isSafeInteger(e.state_version) ||
        typeof c.status !== "string" || typeof view.purge_pending !== "boolean" ||
        typeof view.allocation !== "object" || view.allocation === null) {
      return { ok: false, code: "invalid_environment_response" };
    }
    const allocation = view.allocation as { allocated?: unknown };
    if (typeof allocation.allocated !== "boolean") return { ok: false, code: "invalid_environment_response" };
    rows.push({
      id: e.env_id,
      state: classifyEnvironmentState(e.state),
      generation: e.generation as number,
      stateVersion: e.state_version as number,
      checkpointStatus: c.status,
      purgePending: view.purge_pending,
      allocated: allocation.allocated,
    });
  }
  return { ok: true, rows };
}

export interface ExecutionRow {
  id: string;
  operationId: string;
  view: OperationView;
}

export type ExecutionRowsResult =
  | { ok: true; rows: ExecutionRow[] }
  | { ok: false; code: "invalid_execution_response" };

/** Execution history projection: distinct, status-derived, never optimistic. */
export function projectExecutionRows(raw: unknown): ExecutionRowsResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
    !Array.isArray((raw as { executions?: unknown }).executions)) {
    return { ok: false, code: "invalid_execution_response" };
  }
  const rows: ExecutionRow[] = [];
  for (const value of (raw as { executions: unknown[] }).executions) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, code: "invalid_execution_response" };
    }
    const execution = value as Record<string, unknown>;
    if (typeof execution.execution_id !== "string" || !execution.execution_id ||
        typeof execution.op_id !== "string" || !execution.op_id) {
      return { ok: false, code: "invalid_execution_response" };
    }
    rows.push({
      id: execution.execution_id,
      operationId: execution.op_id,
      view: classifyOutcomeFromStatus(execution.status),
    });
  }
  return { ok: true, rows };
}

/** Execution record status (ACCEPTED/STARTED/TERMINAL/AMBIGUOUS) to outcome view. */
export function classifyOutcomeFromStatus(status: unknown): OperationView {
  switch (status) {
    case "ACCEPTED": return { state: "accepted", terminal: false, tone: "pending", label: "已受理（未开始）" };
    case "STARTED": return { state: "running", terminal: false, tone: "active", label: "运行中" };
    case "TERMINAL": return { state: "succeeded", terminal: true, tone: "good", label: "已结束（终态）" };
    case "AMBIGUOUS": return { state: "ambiguous", terminal: false, tone: "warn", label: "结果不明（不可当作成功）" };
    default: return { state: "ambiguous", terminal: false, tone: "warn", label: "结果不明（不可当作成功）" };
  }
}
