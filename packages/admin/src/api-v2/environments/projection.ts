/**
 * SEP04-B (#729) — environment/execution authority-response projection.
 *
 * The control plane (through the API002 signed application transport) is the
 * only authority for environment lifecycle truth. These projectors parse the
 * S0 response DTOs and re-check tenant/object ownership BEFORE any byte is
 * forwarded to the Admin-Web JSON boundary: malformed, partial, foreign-owned
 * or identity-mismatched authority data fails closed here and is never
 * projected as healthy, empty, ready or successful.
 */
import {
  ApplicationAcceptedOperationSchema,
  ApplicationCheckpointSummaryResponseSchema,
  ApplicationEnvironmentDetailResponseSchema,
  ApplicationEnvironmentListResponseSchema,
  ApplicationExecutionHistoryResponseSchema,
  ApplicationExecutionLogResponseSchema,
  ApplicationExecutionResultResponseSchema,
  ApplicationOperationPollResponseSchema,
} from "@ecf/contracts";
import type { z } from "zod";

export type Projected<T> = { ok: true; value: T } | { ok: false; code: string };

const INVALID_AUTHORITY = "invalid_authority_response";
const TENANT_MISMATCH = "tenant_mismatch";
const OBJECT_MISMATCH = "object_mismatch";

function parseWith<S extends z.ZodType>(
  schema: S,
  raw: unknown,
): Projected<z.infer<S>> {
  const result = schema.safeParse(raw);
  if (!result.success) return { ok: false, code: INVALID_AUTHORITY };
  return { ok: true, value: result.data };
}

/**
 * POST acceptance must reference a nonterminal durable operation; never 200-as-success.
 *
 * Identity invariants (LOCAL_REPAIR B-ACCEPTED-OPERATION-IDENTITY, #729):
 * - the outcome must reference the same durable operation as the admitted
 *   operation (`outcome.operation_id === operation.op_id`), and
 * - for execute/lifecycle mutations the operation must be bound to the
 *   environment the caller named in the route (`expectedEnvId`); creation has
 *   no caller-supplied env id — the authority generates it — so only the
 *   presence of that generated identity is validated.
 */
export function projectAcceptedOperation(
  raw: unknown,
  expectedEnvId?: string,
): Projected<{
  operation: { op_id: string; env_id: string; kind: string; phase: string };
  outcome: { operation_id: string; state: string; terminal: boolean };
}> {
  const parsed = parseWith(ApplicationAcceptedOperationSchema, raw);
  if (!parsed.ok) return parsed;
  if (parsed.value.outcome.terminal) return { ok: false, code: INVALID_AUTHORITY };
  if (parsed.value.outcome.operation_id !== parsed.value.operation.op_id) {
    return { ok: false, code: INVALID_AUTHORITY };
  }
  if (expectedEnvId !== undefined) {
    if (parsed.value.operation.env_id !== expectedEnvId) return { ok: false, code: OBJECT_MISMATCH };
  } else if (parsed.value.operation.env_id.length === 0) {
    return { ok: false, code: INVALID_AUTHORITY };
  }
  return { ok: true, value: parsed.value };
}

/** Every listed view must belong to the pinned tenant; one foreign row poisons the list. */
export function projectEnvironmentList(
  raw: unknown,
  tenant: string,
): Projected<{ environments: unknown[] }> {
  const parsed = parseWith(ApplicationEnvironmentListResponseSchema, raw);
  if (!parsed.ok) return parsed;
  for (const view of parsed.value.environments) {
    const env = (view as { environment: { tenant?: unknown } }).environment;
    if (!env || env.tenant !== tenant) return { ok: false, code: TENANT_MISMATCH };
  }
  return { ok: true, value: parsed.value };
}

export function projectEnvironmentDetail(
  raw: unknown,
  tenant: string,
  envId: string,
): Projected<{ environment: unknown }> {
  const parsed = parseWith(ApplicationEnvironmentDetailResponseSchema, raw);
  if (!parsed.ok) return parsed;
  // The detail payload's `environment` is the EnvironmentView; the ownership
  // fields live on the nested environment record.
  const record = (parsed.value.environment as { environment?: { tenant?: unknown; env_id?: unknown } }).environment;
  if (!record || record.tenant !== tenant) return { ok: false, code: TENANT_MISMATCH };
  if (record.env_id !== envId) return { ok: false, code: OBJECT_MISMATCH };
  return { ok: true, value: parsed.value };
}

export function projectOperationPoll(
  raw: unknown,
  envId: string,
): Projected<{ operation: unknown; outcome: unknown; environment_state: string }> {
  const parsed = parseWith(ApplicationOperationPollResponseSchema, raw);
  if (!parsed.ok) return parsed;
  if (parsed.value.operation.env_id !== envId) return { ok: false, code: OBJECT_MISMATCH };
  return { ok: true, value: parsed.value };
}

export function projectExecutionHistory(
  raw: unknown,
  envId: string,
): Projected<{ executions: unknown[] }> {
  const parsed = parseWith(ApplicationExecutionHistoryResponseSchema, raw);
  if (!parsed.ok) return parsed;
  if (parsed.value.env_id !== envId) return { ok: false, code: OBJECT_MISMATCH };
  return { ok: true, value: parsed.value };
}

export function projectExecutionResult(
  raw: unknown,
  envId: string,
): Projected<{ execution: unknown; outcome: unknown }> {
  const parsed = parseWith(ApplicationExecutionResultResponseSchema, raw);
  if (!parsed.ok) return parsed;
  const execution = parsed.value.execution as { env_id?: unknown };
  if (execution.env_id !== envId) return { ok: false, code: OBJECT_MISMATCH };
  return { ok: true, value: parsed.value };
}

export function projectExecutionLogs(
  raw: unknown,
  envId: string,
): Projected<{ entries: unknown[] }> {
  const parsed = parseWith(ApplicationExecutionLogResponseSchema, raw);
  if (!parsed.ok) return parsed;
  if (parsed.value.env_id !== envId) return { ok: false, code: OBJECT_MISMATCH };
  return { ok: true, value: parsed.value };
}

export function projectCheckpointSummary(
  raw: unknown,
  envId: string,
): Projected<{ checkpoint: unknown }> {
  const parsed = parseWith(ApplicationCheckpointSummaryResponseSchema, raw);
  if (!parsed.ok) return parsed;
  if (parsed.value.env_id !== envId) return { ok: false, code: OBJECT_MISMATCH };
  return { ok: true, value: parsed.value };
}
