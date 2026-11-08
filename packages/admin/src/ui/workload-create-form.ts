/**
 * U03 (#283) — workload creation form helpers (PURE leaf, no rendering).
 *
 * SEP05 (#732): the old SSR workload-create page was removed in the single-UI
 * cutover; what remains here are the pure form parsing and authoritative
 * READY-revision truth helpers. The compatibility POST action that uses them
 * lives in ./compat-post-routes.ts; the Admin-Web SPA has its own
 * schema-driven create flow. No independent Scheduler/Workload owner, no
 * image/digest override, no tenant picker, no optimistic terminal state.
 */
import {
  JOB_FROM_REVISION_CONTRACT_VERSION,
  parseJobFromRevisionRequest,
  type RuntimeRevisionRecord,
} from "@ecf/contracts";

export const WORKLOAD_CREATE_PATH = "/workloads/new";
export const ADMIN_JFR_PATH = "/api/v1/jobs/from-revision";
const MAX_ARGV_LINES = 20;

/** One API002 response as observed by a leaf (HTTP status + parsed JSON body). */
export interface CompatApiResponse<T = unknown> {
  status: number;
  body: T;
}

export type CompatApiCall = (
  method: "GET" | "POST",
  url: string,
  body?: Record<string, unknown>,
) => Promise<CompatApiResponse>;

export interface WorkloadForm {
  revisionId: string;
  idempotencyKey: string;
  cpu: string;
  memoryGiB: string;
  maxSeconds: string;
  timeoutSeconds: string;
  argv: string;
}

function record(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

function string(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Role gate shared by the pure helpers (operator/admin may submit). */
export function allowedToSubmit(role: string): boolean {
  return role === "operator" || role === "admin";
}

export const WORKLOAD_STATUS_TEXT: Record<string, string> = {
  invalid_request: "负载参数无效，未提交",
  unauthenticated: "需要重新登录",
  forbidden: "当前身份无权执行操作",
  not_visible: "修订不存在或不可见",
  conflict: "幂等键对应的负载内容冲突",
  unavailable: "服务暂不可用，结果未知；可以使用相同幂等键重试",
  not_ready: "该修订尚未达到经权威验证的 READY 发布状态，禁止提交",
};

/** Fail-closed READY+publication gate over an authoritative CP revision read. */
export function verifiedReadyRevision(value: unknown, tenant: string): RuntimeRevisionRecord | null {
  if (!record(value)) return null;
  const candidate = record(value["runtime_revision"]) ? value["runtime_revision"] : value;
  if (!record(candidate) || candidate["tenant"] !== tenant || candidate["state"] !== "READY") return null;
  const pub = candidate["publication"];
  if (!record(pub) || pub["complete"] !== true || pub["platform_verified"] !== true ||
      typeof pub["verified_at"] !== "string" || !Number.isFinite(Date.parse(pub["verified_at"]))) {
    return null;
  }
  // This is a UI eligibility hint from the latest authoritative CP read.
  // A01/C02 must recheck the tenant and revision at actual admission.
  return candidate as unknown as RuntimeRevisionRecord;
}

export type RevisionTruth =
  | { kind: "ready"; revision: RuntimeRevisionRecord }
  | { kind: "not_ready" | "not_visible" | "unavailable" };

/** Distinguish inaccessible, pending and CP-unavailable without leaking owner identity. */
export async function readWorkloadRevisionTruth(
  api: CompatApiCall,
  revisionId: string,
  tenant: string,
): Promise<RevisionTruth> {
  if (revisionId.length === 0 || revisionId.length > 256 || !/^[a-zA-Z0-9._:-]+$/.test(revisionId)) {
    return { kind: "not_visible" };
  }
  let res: CompatApiResponse;
  try {
    res = await api("GET", `/api/v1/runtime-revisions/${encodeURIComponent(revisionId)}`);
  } catch {
    return { kind: "unavailable" };
  }
  if (res.status === 404 || res.status === 403 || res.status === 401) return { kind: "not_visible" };
  if (res.status !== 200) return { kind: "unavailable" };
  const raw = record(res.body) && record(res.body["runtime_revision"])
    ? res.body["runtime_revision"] : null;
  if (!raw || raw["tenant"] !== tenant || raw["revision_id"] !== revisionId) {
    return { kind: "not_visible" };
  }
  const ready = verifiedReadyRevision(res.body, tenant);
  return ready == null ? { kind: "not_ready" } : { kind: "ready", revision: ready };
}

/** Read-only compatibility helper for callers interested only in READY. */
export async function readVerifiedWorkloadRevision(
  api: CompatApiCall,
  revisionId: string,
  tenant: string,
): Promise<RuntimeRevisionRecord | null> {
  const result = await readWorkloadRevisionTruth(api, revisionId, tenant);
  return result.kind === "ready" ? result.revision : null;
}

const INPUT_KEYS = new Set(["_csrf", "revision_id", "idempotency_key", "cpu", "memory_gib", "max_seconds", "timeout_seconds", "argv"]);

export function formFromRecord(body: Record<string, unknown>): WorkloadForm {
  return {
    revisionId: string(body["revision_id"]),
    idempotencyKey: string(body["idempotency_key"]),
    cpu: string(body["cpu"]),
    memoryGiB: string(body["memory_gib"]),
    maxSeconds: string(body["max_seconds"]),
    timeoutSeconds: string(body["timeout_seconds"]),
    argv: string(body["argv"]),
  };
}

/** Strict form parser: never accepts tenant, role, image or digest from input. */
export function parseWorkloadCreateForm(raw: unknown):
  | { ok: true; form: WorkloadForm; request: Record<string, unknown> }
  | { ok: false; form: WorkloadForm; errorCode: string } {
  const body = record(raw) ? raw : {};
  const form = formFromRecord(body);
  if (!record(raw) || Object.keys(body).some((key) => !INPUT_KEYS.has(key)) ||
      form.revisionId.length < 1 || form.revisionId.length > 256 ||
      form.idempotencyKey.length < 1 || form.idempotencyKey.length > 128) {
    return { ok: false, form, errorCode: "invalid_request" };
  }
  const argv = form.argv.split(/\r?\n/).map((part) => part.trim()).filter((part) => part.length > 0);
  const cpu = Number(form.cpu);
  const memory = Number(form.memoryGiB);
  const maxSeconds = Number(form.maxSeconds);
  const timeout = Number(form.timeoutSeconds);
  if (argv.length < 1 || argv.length > MAX_ARGV_LINES || argv.some((part) => part.length > 1024) ||
      !Number.isSafeInteger(cpu) || cpu < 1 || cpu > 128 ||
      !Number.isFinite(memory) || memory < 0.5 || memory > 512 ||
      !Number.isSafeInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 86400 ||
      !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 86400) {
    return { ok: false, form, errorCode: "invalid_request" };
  }
  const request = {
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: form.revisionId,
    idempotency_key: form.idempotencyKey,
    compute: { cpu, memory_gib: memory, max_seconds: maxSeconds },
    execution: { command: argv, timeout_seconds: timeout, side_effects: "none", env: {}, workdir: null },
  };
  const parsed = parseJobFromRevisionRequest(request);
  if (!parsed.ok) return { ok: false, form, errorCode: "invalid_request" };
  return { ok: true, form, request: parsed.request };
}
