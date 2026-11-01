/**
 * U03 (#283) — SSR workload creation from a VERIFIED published RuntimeRevision.
 *
 * Pure UI leaf; W01 mounts this UiModule after installing A01 and C02
 * production routes. No independent Scheduler/Workload owner, image/digest
 * override, tenant picker, background client script or optimistic terminal.
 */
import { randomUUID } from "node:crypto";
import {
  JOB_FROM_REVISION_CONTRACT_VERSION,
  JobFromRevisionResultSchema,
  parseJobFromRevisionRequest,
  type RuntimeRevisionRecord,
} from "@ecf/contracts";
import { esc, escAttr } from "../pages.ts";
import { renderDynamicFields } from "../ui-v2/forms/render.ts";
import type { FormDefinition } from "../ui-v2/forms/schema.ts";
import type { UiAuth, UiApiCall, UiApiResponse, UiModule } from "./menu.ts";

export const WORKLOAD_CREATE_PATH = "/workloads/new";
export const ADMIN_JFR_PATH = "/api/v1/jobs/from-revision";
const MAX_ARGV_LINES = 20;

/** View descriptor only; the exact C01/A01 request parser remains authoritative. */
const WORKLOAD_UI_FIELDS: FormDefinition = {
  id: "workload_create", revision: "workload-ui-v2-r1", title: "资源与执行参数",
  fields: [
    { name: "cpu", kind: "integer", label: "vCPU", required: true, min: 1, max: 128 },
    { name: "memory_gib", kind: "decimal", label: "内存 GiB", required: true, min: 0.5, max: 512 },
    { name: "max_seconds", kind: "integer", label: "最长运行秒数", required: true, min: 1, max: 86400 },
    { name: "timeout_seconds", kind: "integer", label: "命令超时秒数", required: true, min: 1, max: 86400 },
    { name: "argv", kind: "textarea", label: "执行参数（每行一个 argv token）", required: true,
      help: "直接传递 argv；不进行 shell 字符串拼接。最多 20 个参数，由控制面再次验证。" },
  ],
};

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

function allowedToSubmit(role: string): boolean {
  return role === "operator" || role === "admin";
}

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

function defaultForm(revisionId: string, key = `ui-workload-${randomUUID()}`): WorkloadForm {
  return {
    revisionId,
    idempotencyKey: key,
    cpu: "1",
    memoryGiB: "2",
    maxSeconds: "600",
    timeoutSeconds: "600",
    argv: "node\n--version",
  };
}

function field(input: WorkloadForm, name: keyof WorkloadForm): string {
  return escAttr(input[name]);
}

const STATUS_TEXT: Record<string, string> = {
  invalid_request: "负载参数无效，未提交",
  unauthenticated: "需要重新登录",
  forbidden: "当前身份无权执行操作",
  not_visible: "修订不存在或不可见",
  conflict: "幂等键对应的负载内容冲突",
  unavailable: "服务暂不可用，结果未知；可以使用相同幂等键重试",
  not_ready: "该修订尚未达到经权威验证的 READY 发布状态，禁止提交",
};

export function renderWorkloadCreate(input: {
  role: string;
  csrfFieldHtml: string;
  revision: RuntimeRevisionRecord | null;
  form: WorkloadForm;
  errorCode?: string;
  accepted?: { jobId: string; created: boolean; idempotencyKey: string };
}): string {
  const { form, revision } = input;
  const canPost = allowedToSubmit(input.role) && revision != null;
  const warning = input.errorCode != null
    ? `<div class="flash err" data-error-code="${escAttr(input.errorCode)}">${esc(STATUS_TEXT[input.errorCode] ?? STATUS_TEXT.unavailable)}</div>`
    : "";
  const accepted = input.accepted != null
    ? `<div class="flash ok" data-job-accepted data-job-terminal="false" data-job-state="Queued">
        <b>请求已受理（Queued，非终态）</b>：
        <a href="/jobs/${encodeURIComponent(input.accepted.jobId)}" class="mono">${esc(input.accepted.jobId)}</a>
        <p class="muted"> ${input.accepted.created ? "新负载已创建" : "同一幂等键已存在，返回原负载"}；
          后续状态请查看权威 Job 详情，不推断已完成。</p>
      </div>`
    : "";
  const revNotice = revision != null
    ? `<div class="flash ok" data-verified-ready="true" data-revision-id="${escAttr(revision.revision_id)}">
          已确认 READY RuntimeRevision：<span class="mono">${esc(revision.revision_id)}</span>。
          最终授权和镜像来源由控制面在提交时再次校验。
       </div>`
    : `<div class="flash" data-verified-ready="false">没有可用的已验证 READY 修订。
       PENDING、FAILED、PUBLICATION_AMBIGUOUS 或不可见的修订均不可提交。</div>`;
  const submit = canPost ? `
     <form method="post" action="${WORKLOAD_CREATE_PATH}" data-ssr-workload-form>
       ${input.csrfFieldHtml}
       <input type="hidden" name="revision_id" value="${field(form, "revisionId")}">
       <input type="hidden" name="idempotency_key" value="${field(form, "idempotencyKey")}">
       <div class="lane" style="max-width:100%;box-sizing:border-box">
         <h3>创建负载（基于已验证修订）</h3>
         <p class="muted">幂等键固定为 <code class="mono">${esc(form.idempotencyKey)}</code>；
           网络重试或浏览器再次提交保持同一键，绝不提交自选 OCI 镜像摘要。</p>
         <div class="form-row" style="display:flex;flex-wrap:wrap;gap:12px;align-items:start">
           ${renderDynamicFields(WORKLOAD_UI_FIELDS, {
             canSubmit: true,
             values: {
               cpu: form.cpu, memory_gib: form.memoryGiB,
               max_seconds: form.maxSeconds, timeout_seconds: form.timeoutSeconds,
               argv: form.argv,
             },
           })}
         </div>
         <p class="muted">固定 side_effects=none。租户、角色、镜像仓库及 digest 均由后端权威确定。</p>
         <button type="submit">提交负载（POST，支持无 JavaScript）</button>
       </div>
     </form>` : `<div class="flash" data-submit-blocked>
       ${allowedToSubmit(input.role) ? "必须先获取权威 READY 修订。" : "只读角色不能创建负载。"}</div>`;
  return `<section data-workload-create data-ssr-only="true">
    <h1>创建负载</h1>
    <p>① <a href="/environments/new">上传 Dockerfile/构建上下文并开始构建</a>；
       通过现有构建进度页确认权威发布状态。也可使用<a href="/environments">已有运行环境</a>。</p>
    <p>② 输入已发布修订 ID，重新读取权威状态（不是客户端自称 READY）：</p>
    <form method="get" action="${WORKLOAD_CREATE_PATH}" class="form-row" style="display:flex;flex-wrap:wrap;gap:8px">
      <label>RuntimeRevision ID <input name="revision_id" class="mono" value="${field(form, "revisionId")}" required></label>
      <input name="idempotency_key" type="hidden" value="${field(form, "idempotencyKey")}">
      <button type="submit">检查 READY 修订</button>
    </form>
    ${warning}${accepted}${revNotice}
    <p>③ 获准后仅通过签名 A01 → C02 接口创建 Job，不创建第二套负载状态。</p>
    ${submit}
    <p><a href="/jobs">返回负载列表</a> · <a href="/environments">返回环境</a></p>
  </section>`;
}

export type RevisionTruth =
  | { kind: "ready"; revision: RuntimeRevisionRecord }
  | { kind: "not_ready" | "not_visible" | "unavailable" };

/** Distinguish inaccessible, pending and CP-unavailable without leaking owner identity. */
export async function readWorkloadRevisionTruth(
  api: UiApiCall,
  revisionId: string,
  tenant: string,
): Promise<RevisionTruth> {
  if (revisionId.length === 0 || revisionId.length > 256 || !/^[a-zA-Z0-9._:-]+$/.test(revisionId)) {
    return { kind: "not_visible" };
  }
  let res: UiApiResponse;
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
  api: UiApiCall,
  revisionId: string,
  tenant: string,
): Promise<RuntimeRevisionRecord | null> {
  const result = await readWorkloadRevisionTruth(api, revisionId, tenant);
  return result.kind === "ready" ? result.revision : null;
}

const INPUT_KEYS = new Set(["_csrf", "revision_id", "idempotency_key", "cpu", "memory_gib", "max_seconds", "timeout_seconds", "argv"]);

function formFromRecord(body: Record<string, unknown>): WorkloadForm {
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

export function workloadCreateUiModule(): UiModule {
  return {
    id: "v051-workload-create",
    nav: [{ href: WORKLOAD_CREATE_PATH, label: "基于修订创建负载", key: "jobs" }],
    register(ctx) {
      const { app, page, requireRole, csrfField, api } = ctx;
      app.get(WORKLOAD_CREATE_PATH, async (req, reply) => {
        const auth = requireRole("viewer")(req, reply);
        if (!auth) return reply;
        const q = record(req.query) ? req.query : {};
        const id = string(q["revision_id"]);
        const key = string(q["idempotency_key"]);
        const form = defaultForm(id, key.length > 0 ? key : undefined);
        const truth = id ? await readWorkloadRevisionTruth(api(auth, req), id, auth.user.tenant)
          : { kind: "not_visible" as const };
        const rev = truth.kind === "ready" ? truth.revision : null;
        const errorCode = id && truth.kind !== "ready" ? truth.kind : undefined;
        return reply.type("text/html").send(page(auth, "创建负载", "jobs",
          renderWorkloadCreate({ role: auth.user.role, csrfFieldHtml: csrfField(auth), revision: rev, form, errorCode })));
      });
      app.post(WORKLOAD_CREATE_PATH, async (req, reply) => {
        const auth = requireRole("operator")(req, reply);
        if (!auth) return reply;
        const parsed = parseWorkloadCreateForm(req.body);
        const { form } = parsed;
        const call = api(auth, req);
        // A stale browser form is never sufficient: recheck READY + owner.
        const truth = await readWorkloadRevisionTruth(call, form.revisionId, auth.user.tenant);
        const rev = truth.kind === "ready" ? truth.revision : null;
        let errorCode: string | undefined;
        let accepted: { jobId: string; created: boolean; idempotencyKey: string } | undefined;
        if (req.url.includes("?")) errorCode = "forbidden";
        else if (!parsed.ok) errorCode = parsed.errorCode;
        else if (!rev) errorCode = truth.kind;
        else {
          try {
            const response = await call("POST", ADMIN_JFR_PATH, parsed.request);
            if (response.status === 202 && record(response.body) && response.body["ok"] === true) {
              const acceptedWire = JobFromRevisionResultSchema.safeParse(response.body["result"]);
              if (acceptedWire.success &&
                  acceptedWire.data.revision_id === form.revisionId &&
                  acceptedWire.data.idempotency_key === form.idempotencyKey) {
                accepted = {
                  jobId: acceptedWire.data.job_id,
                  created: acceptedWire.data.created,
                  idempotencyKey: acceptedWire.data.idempotency_key,
                };
              } else errorCode = "unavailable";
            } else if (record(response.body) && record(response.body["error"]) &&
                       typeof response.body["error"]["code"] === "string") {
              const code = response.body["error"]["code"];
              errorCode = Object.hasOwn(STATUS_TEXT, code) ? code : "unavailable";
            } else errorCode = "unavailable";
          } catch {
            errorCode = "unavailable";
          }
        }
        const html = renderWorkloadCreate({
          role: auth.user.role, csrfFieldHtml: csrfField(auth), revision: rev,
          form, errorCode, accepted,
        });
        return reply.status(accepted ? 202 : errorCode === "invalid_request" ? 400 :
          errorCode === "not_visible" ? 404 : errorCode === "forbidden" ? 403 :
          errorCode === "unauthenticated" ? 401 : errorCode === "not_ready" || errorCode === "conflict" ? 409 : 503)
          .type("text/html").send(page(auth, "创建负载", "jobs", html));
      });
    },
  };
}
