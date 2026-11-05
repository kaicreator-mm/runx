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
  ApplicationBuildStatusResponseSchema,
  ApplicationCheckpointSummaryResponseSchema,
  ApplicationContextUploadResponseSchema,
  ApplicationEnvironmentDetailResponseSchema,
  ApplicationEnvironmentListResponseSchema,
  ApplicationExecutionHistoryResponseSchema,
  ApplicationExecutionLogResponseSchema,
  ApplicationExecutionResultResponseSchema,
  ApplicationOperationPollResponseSchema,
  ApplicationTransientEvidenceAccessSchema,
  isPublicationReady,
  DurablePrivateReferenceSchema,
} from "@ecf/contracts";
import type { z } from "zod";

export type Projected<T> = { ok: true; value: T } | { ok: false; code: string };

const INVALID_AUTHORITY = "invalid_authority_response";
const TENANT_MISMATCH = "tenant_mismatch";
const OBJECT_MISMATCH = "object_mismatch";
const REDACTED_EXECUTION_VALUE = "[REDACTED]";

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

function redactExecutionOperationResult(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return {
    ...(typeof record.executionId === "string" ? { executionId: record.executionId } : {}),
    ...(typeof record.exitCode === "number" && Number.isSafeInteger(record.exitCode)
      ? { exitCode: record.exitCode }
      : {}),
    ...(typeof record.ambiguous === "boolean" ? { ambiguous: record.ambiguous } : {}),
  };
}

export function projectOperationPoll(
  raw: unknown,
  envId: string,
  opId: string,
  redactExecutionDetails = false,
): Projected<{ operation: unknown; outcome: unknown; environment_state: string }> {
  const parsed = parseWith(ApplicationOperationPollResponseSchema, raw);
  if (!parsed.ok) return parsed;
  if (parsed.value.operation.env_id !== envId || parsed.value.operation.op_id !== opId) {
    return { ok: false, code: OBJECT_MISMATCH };
  }
  const operation = parsed.value.operation;
  if (!redactExecutionDetails || operation.kind !== "EXECUTE") {
    return { ok: true, value: parsed.value };
  }
  return {
    ok: true,
    value: {
      ...parsed.value,
      operation: {
        ...operation,
        result: redactExecutionOperationResult(operation.result),
        error: operation.error == null ? operation.error : REDACTED_EXECUTION_VALUE,
      },
      outcome: {
        ...parsed.value.outcome,
        error: parsed.value.outcome.error == null
          ? parsed.value.outcome.error
          : { ...parsed.value.outcome.error, message: REDACTED_EXECUTION_VALUE },
      },
    },
  };
}

function executionOutputRefsAreDurable(execution: {
  stdout_ref?: string | null;
  stderr_ref?: string | null;
}): boolean {
  return [execution.stdout_ref, execution.stderr_ref]
    .every((ref) => ref == null || DurablePrivateReferenceSchema.safeParse(ref).success);
}

/** Execution read DTOs never return env values or argv; both can carry credentials. */
type ExecutionRecord = z.infer<typeof ApplicationExecutionHistoryResponseSchema>["executions"][number];
function redactExecutionReadFields(execution: ExecutionRecord): ExecutionRecord {
  const rawResult = execution.result;
  const result = rawResult !== null && typeof rawResult === "object" &&
      Number.isInteger((rawResult as { exitCode?: unknown }).exitCode)
    ? { exitCode: (rawResult as { exitCode: number }).exitCode }
    : null;
  return {
    ...execution,
    spec: {
      ...execution.spec,
      command: execution.spec.command.map(() => REDACTED_EXECUTION_VALUE),
      env: Object.fromEntries(
        Object.keys(execution.spec.env).map((key) => [key, REDACTED_EXECUTION_VALUE]),
      ),
    },
    result,
  };
}

export function projectExecutionHistory(
  raw: unknown,
  envId: string,
): Projected<{ executions: unknown[] }> {
  const parsed = parseWith(ApplicationExecutionHistoryResponseSchema, raw);
  if (!parsed.ok) return parsed;
  if (parsed.value.env_id !== envId) return { ok: false, code: OBJECT_MISMATCH };
  for (const execution of parsed.value.executions) {
    if (execution.env_id !== envId) return { ok: false, code: OBJECT_MISMATCH };
    if (!executionOutputRefsAreDurable(execution)) return { ok: false, code: INVALID_AUTHORITY };
  }
  return {
    ok: true,
    value: {
      ...parsed.value,
      executions: parsed.value.executions.map(redactExecutionReadFields),
    },
  };
}

export function projectExecutionResult(
  raw: unknown,
  envId: string,
  executionId: string,
  redactErrorMessage = false,
): Projected<{ execution: unknown; outcome: unknown }> {
  const parsed = parseWith(ApplicationExecutionResultResponseSchema, raw);
  if (!parsed.ok) return parsed;
  const execution = parsed.value.execution as { env_id?: unknown; execution_id?: unknown };
  if (execution.env_id !== envId || execution.execution_id !== executionId) {
    return { ok: false, code: OBJECT_MISMATCH };
  }
  if (!executionOutputRefsAreDurable(parsed.value.execution)) return { ok: false, code: INVALID_AUTHORITY };
  return {
    ok: true,
    value: {
      ...parsed.value,
      execution: redactExecutionReadFields(parsed.value.execution),
      outcome: redactErrorMessage && parsed.value.outcome.error != null
        ? {
            ...parsed.value.outcome,
            error: { ...parsed.value.outcome.error, message: REDACTED_EXECUTION_VALUE },
          }
        : parsed.value.outcome,
    },
  };
}

export function projectExecutionLogs(
  raw: unknown,
  envId: string,
  executionId: string,
  redactText = false,
): Projected<{ entries: unknown[] }> {
  const parsed = parseWith(ApplicationExecutionLogResponseSchema, raw);
  if (!parsed.ok) return parsed;
  if (parsed.value.env_id !== envId || parsed.value.execution_id !== executionId) {
    return { ok: false, code: OBJECT_MISMATCH };
  }
  let totalTextBytes = 0;
  if (parsed.value.entries.length > 2000) return { ok: false, code: INVALID_AUTHORITY };
  for (const entry of parsed.value.entries) {
    totalTextBytes += Buffer.byteLength(entry.text, "utf8");
    if (Buffer.byteLength(entry.text, "utf8") > 64 * 1024 || totalTextBytes > 2 * 1024 * 1024) {
      return { ok: false, code: INVALID_AUTHORITY };
    }
  }
  return {
    ok: true,
    value: redactText
      ? {
          ...parsed.value,
          entries: parsed.value.entries.map((entry) => ({
            ...entry,
            text: REDACTED_EXECUTION_VALUE,
          })),
        }
      : parsed.value,
  };
}

export function projectCheckpointSummary(
  raw: unknown,
  envId: string,
  tenant: string,
): Projected<{ checkpoint: unknown }> {
  const parsed = parseWith(ApplicationCheckpointSummaryResponseSchema, raw);
  if (!parsed.ok) return parsed;
  if (parsed.value.env_id !== envId) return { ok: false, code: OBJECT_MISMATCH };
  const checkpoint = parsed.value.checkpoint.current_checkpoint;
  if (checkpoint != null) {
    if (checkpoint.env_id !== envId) return { ok: false, code: OBJECT_MISMATCH };
    if (checkpoint.tenant !== tenant) return { ok: false, code: TENANT_MISMATCH };
  }
  return { ok: true, value: parsed.value };
}

export function projectContextUpload(
  raw: unknown,
  expected: { tenant: string; uploadedBy: string; dockerfilePath: string },
): Projected<{
  context_ref: string;
  context_hash: string;
  uploaded_by: string;
  dockerfile_path: string;
}> {
  const parsed = parseWith(ApplicationContextUploadResponseSchema, raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  const expectedRef = `build-contexts/tenants/${expected.tenant}/sha256/${value.context_hash}/context.bin`;
  if (value.context_ref !== expectedRef || value.uploaded_by !== expected.uploadedBy ||
      value.dockerfile_path !== expected.dockerfilePath) {
    return { ok: false, code: OBJECT_MISMATCH };
  }
  return { ok: true, value };
}

function durableRefsMatchBuildOperation(value: {
  operation: {
    private_log_refs: string[];
    private_evidence_ref?: string | null;
  };
  private_evidence?: { log_refs: string[]; evidence_ref?: string | null } | null;
}): boolean {
  const refs = [
    ...value.operation.private_log_refs,
    ...(value.operation.private_evidence_ref == null ? [] : [value.operation.private_evidence_ref]),
  ];
  if (refs.some((ref) => !DurablePrivateReferenceSchema.safeParse(ref).success)) return false;
  const evidence = value.private_evidence ?? null;
  if ((evidence?.evidence_ref ?? null) !== (value.operation.private_evidence_ref ?? null)) return false;
  if (evidence != null &&
      JSON.stringify(evidence.log_refs) !== JSON.stringify(value.operation.private_log_refs)) return false;
  return true;
}

export function projectBuildStatus(
  raw: unknown,
  expected: { operationId?: string; requestId?: string; sourceId?: string; tenant: string },
): Projected<{
  operation: {
    build_id: string;
    request_id: string;
    source_id: string;
    phase: string;
  };
  runtime_revision?: unknown | null;
  private_evidence?: unknown | null;
}> {
  const parsed = parseWith(ApplicationBuildStatusResponseSchema, raw);
  if (!parsed.ok) return parsed;
  const operation = parsed.value.operation;
  if ((expected.operationId !== undefined && operation.build_id !== expected.operationId) ||
      (expected.requestId !== undefined && operation.request_id !== expected.requestId) ||
      (expected.sourceId !== undefined && operation.source_id !== expected.sourceId)) {
    return { ok: false, code: OBJECT_MISMATCH };
  }
  const runtimeRevision = parsed.value.runtime_revision ?? null;
  if (runtimeRevision !== null &&
      (runtimeRevision.tenant !== expected.tenant ||
       runtimeRevision.source_kind !== "dockerfile" ||
       runtimeRevision.source_id !== operation.source_id ||
       runtimeRevision.build_id !== operation.build_id)) {
    return { ok: false, code: OBJECT_MISMATCH };
  }
  if (!durableRefsMatchBuildOperation(parsed.value)) return { ok: false, code: INVALID_AUTHORITY };
  return {
    ok: true,
    value: {
      ...parsed.value,
      runtime_revision: runtimeRevision !== null &&
        operation.phase === "PUBLISHED" && isPublicationReady(runtimeRevision)
        ? runtimeRevision
        : null,
    },
  };
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  const unbracketed = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  const normalized = unbracketed.endsWith(".") ? unbracketed.slice(0, -1) : unbracketed;
  const parts = normalized.split(".");
  const ipv4Loopback = parts.length === 4 && parts[0] === "127" &&
    parts.slice(1).every((part) => part !== "" && String(Number(part)) === part &&
      Number.isInteger(Number(part)) && Number(part) >= 0 && Number(part) <= 255);
  return normalized === "localhost" || normalized.endsWith(".localhost") ||
    normalized === "::1" || ipv4Loopback;
}

export function projectCheckpointArtifact(
  raw: unknown,
  checkpointId: string,
  nowMs = Date.now(),
): Projected<{ durable_ref: string; signed_url: string; expires_at: string }> {
  const parsed = parseWith(ApplicationTransientEvidenceAccessSchema, raw);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (value.durable_ref !== `checkpoint:${checkpointId}` || value.signed_url.length > 4096) {
    return { ok: false, code: OBJECT_MISMATCH };
  }
  let url: URL;
  try {
    url = new URL(value.signed_url);
  } catch {
    return { ok: false, code: INVALID_AUTHORITY };
  }
  const expiresMs = Date.parse(value.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs || expiresMs > nowMs + 301_000 ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname))) ||
      url.username !== "" || url.password !== "") {
    return { ok: false, code: INVALID_AUTHORITY };
  }
  return { ok: true, value };
}
