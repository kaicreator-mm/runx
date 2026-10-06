/**
 * UX001 Environment Management pages (#129): List / Create (context upload →
 * build → environment create) / Build status / Detail with Save,
 * Save-then-Release, Resume, Delete.
 *
 * UI truth kernels (bound EXECUTION_CONTRACT §1):
 * - K1: every rendered lifecycle fact comes from the LAST POLLED API002
 *   response (list/detail/poll/build-status). A POST acceptance is never
 *   rendered as success; the page polls (auto-refresh re-render) until
 *   outcome.terminal === true; failed/ambiguous/RELEASING/purge-pending are
 *   rendered truthfully (operationEnvironmentProjectionIsTruthful is mirrored
 *   by rendering exactly the poll response fields, never a projection of our
 *   own). No client script infers lifecycle success.
 * - K2: mutation controls are omitted at render time for viewer role
 *   (DOM absence, not hiding); eligibility hints derive ONLY from the API
 *   state through the exported pure helpers
 *   (admitApplicationEnvironmentOperation, checkpointStatusPermitsResume) —
 *   presentation only, the server (API002-K3) always decides.
 * - K3: the Workspace Root + frozen exclusion disclosure renders on EVERY
 *   Detail and Create (and build-status) response, from the DTO workspace
 *   field / S0-derived summary — never a page-local copy.
 *
 * Data path (binding Q1-A): every read/mutation below goes through
 * ctx.api(...) — the real API002 route stack via app.inject with the page
 * request's forwarded session (+ _csrf on mutations). No domain import.
 */
import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  APPLICATION_API_CONTRACT_VERSION,
  admitApplicationEnvironmentOperation,
  checkpointStatusPermitsResume,
} from "@ecf/contracts";
import type {
  ApplicationEnvironmentView,
  ApplicationOperationPollResponse,
  BuildOperation,
  RuntimeRevisionRecord,
} from "@ecf/contracts";
import { esc, escAttr, fmtTime, refreshButton } from "../pages.ts";
import type { UiAuth, UiModule, UiPageContext, UiTypedError } from "./menu.ts";
import { uiTypedError } from "./menu.ts";
import { UI_WORKSPACE_SUMMARY, workspaceDisclosure } from "./workspace.ts";

// ---------------------------------------------------------------------------
// Vocabulary (product words only — never Lease/provider internals).
// ---------------------------------------------------------------------------

const ENV_STATE_LABEL: Record<string, string> = {
  CREATING: "创建中",
  READY: "就绪",
  SAVING: "保存中",
  RELEASING: "释放中",
  RESUMING: "恢复中",
  DELETING: "删除中",
  RELEASED: "已释放",
  DELETED: "已删除",
};

const CHECKPOINT_STATUS_LABEL: Record<string, string> = {
  current: "当前可用",
  absent: "无检查点",
  missing: "检查点缺失",
  corrupt: "检查点损坏",
  wrong_environment: "检查点属其他环境",
  wrong_runtime: "运行时不匹配",
  unavailable: "不可用",
};

const OP_KIND_LABEL: Record<string, string> = {
  CREATE: "创建",
  EXECUTE: "执行",
  SAVE: "保存",
  RELEASE: "保存并释放（Save-then-Release）",
  RESUME: "恢复（Resume）",
  DELETE: "删除",
};

const OUTCOME_LABEL: Record<string, string> = {
  accepted: "已受理",
  running: "执行中",
  succeeded: "已成功",
  failed: "已失败",
  ambiguous: "结果不确定",
};

const BUILD_PHASE_LABEL: Record<string, string> = {
  BUILDING: "构建中",
  PUSHING: "推送中",
  PUBLISHED: "已发布",
  FAILED: "构建失败",
  PUBLICATION_AMBIGUOUS: "发布结果不确定",
};

const ERROR_LABEL: Record<string, string> = {
  invalid: "请求无效",
  unauthenticated: "未认证",
  forbidden: "无权限",
  not_visible: "资源不可见",
  conflict: "冲突",
  unsupported: "不支持",
  unavailable: "服务不可用",
  ambiguous: "结果不确定",
  operation_failure: "操作失败",
};

function envStatePill(state: string): string {
  return `<span class="pill ${escAttr(state)}" data-state="${escAttr(state)}">${esc(ENV_STATE_LABEL[state] ?? state)}</span>`;
}

function checkpointPill(status: string): string {
  return `<span class="pill ${escAttr(status)}" data-checkpoint-status="${escAttr(status)}">${esc(CHECKPOINT_STATUS_LABEL[status] ?? status)}</span>`;
}

/** Typed error region; conflict gets a distinct class (UX001-N3). */
function typedErrorHtml(error: UiTypedError): string {
  const label = ERROR_LABEL[error.code] ?? error.code;
  const errorClass = error.code === "conflict" ? "conflict" : "failure";
  return `<div class="flash err" data-error-code="${escAttr(error.code)}" data-error-class="${escAttr(errorClass)}"><b>${esc(label)}</b>（${escAttr(error.code)}）：${esc(error.message)}</div>`;
}

function canMutate(role: string): boolean {
  return role === "operator" || role === "admin";
}

// ---------------------------------------------------------------------------
// List page.
// ---------------------------------------------------------------------------

interface ListRow {
  view: ApplicationEnvironmentView;
}

function renderEnvironmentList(rows: ListRow[], mutatable: boolean, csrfFieldHtml: string): string {
  const head = ["环境", "状态", "计算资源", "当前检查点", "清理", "操作"].map((h) => `<th>${esc(h)}</th>`).join("");
  const body = rows
    .map(({ view }) => {
      const env = view.environment;
      const href = `/environments/${encodeURIComponent(env.env_id)}`;
      const actions: string[] = [`<a href="${escAttr(href)}">查看</a>`];
      if (mutatable) {
        const fence = `<input type="hidden" name="expected_generation" value="${escAttr(String(env.generation))}"><input type="hidden" name="expected_state_version" value="${escAttr(String(env.state_version))}">`;
        // Eligibility hints are presentation only (K2): derived from the API
        // state via the exported pure helpers; the server always decides.
        const resumeOk =
          admitApplicationEnvironmentOperation(env, "RESUME").admitted && checkpointStatusPermitsResume(view.checkpoint.status);
        if (resumeOk) {
          actions.push(
            `<form class="inline" method="post" action="${escAttr(href)}/resume">${csrfFieldHtml}${fence}<button type="submit">恢复</button></form>`,
          );
        }
        if (admitApplicationEnvironmentOperation(env, "DELETE").admitted) {
          actions.push(
            `<form class="inline" method="post" action="${escAttr(href)}/delete">${csrfFieldHtml}${fence}<button type="submit" class="danger">删除</button></form>`,
          );
        }
      }
      const checkpointCell = view.checkpoint.current_checkpoint != null
        ? `${checkpointPill(view.checkpoint.status)} <span class="mono muted">${esc(view.checkpoint.current_checkpoint.checkpoint_id)} · r${esc(String(view.checkpoint.current_checkpoint.checkpoint_revision))}</span>`
        : checkpointPill(view.checkpoint.status);
      return `<tr data-env-row data-env-id="${escAttr(env.env_id)}" data-state="${escAttr(env.state)}" data-allocated="${escAttr(String(view.allocation.allocated))}" data-checkpoint-status="${escAttr(view.checkpoint.status)}" data-purge-pending="${escAttr(String(view.purge_pending))}">
<td><a href="${escAttr(href)}" class="mono">${esc(env.env_id)}</a><div class="muted">${esc(env.tenant)}</div></td>
<td>${envStatePill(env.state)}</td>
<td data-allocated="${escAttr(String(view.allocation.allocated))}">${view.allocation.allocated ? "已分配" : "未分配"}</td>
<td>${checkpointCell}</td>
<td>${view.purge_pending ? `<span class="pill" data-purge-pending="true">清理待执行</span>` : "—"}</td>
<td>${actions.join(" ")}</td>
</tr>`;
    })
    .join("");
  const rowsHtml = body || `<tr><td colspan="6" class="muted">（暂无环境）</td></tr>`;
  const createEntry = mutatable
    ? `<div class="actions"><a class="btn" href="/environments/new" data-create-entry>新建环境（上传构建上下文）</a></div>`
    : "";
  return `${createEntry}
<div class="table-wrap" data-env-list><table>
<thead><tr>${head}</tr></thead>
<tbody>${rowsHtml}</tbody>
</table></div>
<p class="muted">本页状态来自最近一次 API 读取（GET /api/v1/environments）；进行中的操作请进入详情页查看权威轮询进度。</p>`;
}

// ---------------------------------------------------------------------------
// Detail page.
// ---------------------------------------------------------------------------

export interface DetailInput {
  view: ApplicationEnvironmentView;
  /** Last polled operation (GET .../operations/:opId) when the request carries ?op=. */
  poll?: ApplicationOperationPollResponse;
  revision?: RuntimeRevisionRecord | null;
  revisionVisible: boolean;
  role: string;
  csrfFieldHtml: string;
}

/** K1: the rendered state pill is the LAST POLLED authoritative state. */
function detailState(input: DetailInput): { state: string; source: "poll" | "view" } {
  if (input.poll != null) return { state: input.poll.environment_state, source: "poll" };
  return { state: input.view.environment.state, source: "view" };
}

function renderOperationProgress(poll: ApplicationOperationPollResponse): { html: string; nonterminal: boolean } {
  const outcome = poll.outcome;
  const kind = OP_KIND_LABEL[poll.operation.kind] ?? poll.operation.kind;
  const nonterminal = !outcome.terminal;
  let statusHtml: string;
  if (nonterminal && outcome.state === "ambiguous") {
    statusHtml = `<div class="flash err" data-error-code="ambiguous" data-ambiguous-marker><b>结果不确定（ambiguous）</b>：操作结果未获权威确认——本页只显示权威轮询事实，绝不将其显示为成功或失败；轮询继续。</div>`;
  } else if (nonterminal) {
    statusHtml = `<div class="flash" data-progress-marker><b>操作进行中（${esc(OUTCOME_LABEL[outcome.state] ?? outcome.state)}）</b>：以上为受理/执行中的权威状态，未到终态前本页不会显示任何成功结论；页面自动轮询刷新。</div>`;
  } else if (outcome.state === "succeeded") {
    statusHtml = `<div class="flash ok" data-terminal="true"><b>终态：已成功</b>（权威轮询 outcome.terminal=true）</div>`;
  } else {
    const error = outcome.error;
    statusHtml = error != null
      ? typedErrorHtml({ code: error.code, message: error.message, retryable: error.retryable })
      : `<div class="flash err" data-error-code="operation_failure"><b>终态：已失败</b></div>`;
  }
  const html = `<div class="lane" data-operation-progress data-op-id="${escAttr(poll.operation.op_id)}" data-outcome-state="${escAttr(outcome.state)}" data-terminal="${escAttr(String(outcome.terminal))}" data-environment-state="${escAttr(poll.environment_state)}">
<h3>操作进度：${esc(kind)} <span class="mono muted">${esc(poll.operation.op_id)}</span></h3>
${statusHtml}
<p>操作后环境状态（权威轮询 environment_state）：${envStatePill(poll.environment_state)}</p>
</div>`;
  return { html, nonterminal };
}

/** Render the Environment Detail body (exported for direct-construction
 *  adversarial tests: state/purge variants the live API cannot surface). */
export function renderEnvironmentDetail(input: DetailInput): string {
  const { view } = input;
  const env = view.environment;
  const state = detailState(input);
  const mutatable = canMutate(input.role);
  const fence = `<input type="hidden" name="expected_generation" value="${escAttr(String(env.generation))}"><input type="hidden" name="expected_state_version" value="${escAttr(String(env.state_version))}">`;
  const saveAdmission = admitApplicationEnvironmentOperation(env, "SAVE");
  const releaseAdmission = admitApplicationEnvironmentOperation(env, "RELEASE");
  const resumeAdmission = admitApplicationEnvironmentOperation(env, "RESUME");
  const deleteAdmission = admitApplicationEnvironmentOperation(env, "DELETE");
  const resumeCheckpointOk = checkpointStatusPermitsResume(view.checkpoint.status);

  const progress = input.poll != null ? renderOperationProgress(input.poll) : undefined;

  const purgeBanner = view.purge_pending
    ? `<div class="flash err" data-purge-pending="true"><b>清理待执行（purge pending）</b>：逻辑删除已完成，底层产物清理尚未执行；在物理清理完成前不视为彻底删除，本页不会显示清理完成结论。</div>`
    : "";

  const revisionCard = input.revision != null
    ? `<tr><td>运行时修订</td><td class="mono">${esc(input.revision.revision_id)} <span class="muted">${esc(input.revision.state)}</span></td></tr>
<tr><td>镜像</td><td class="mono" data-revision-state="${escAttr(input.revision.state)}" data-revision-digest="${escAttr(String(input.revision.manifest_digest ?? ""))}">${esc(String(input.revision.repository ?? ""))}@${esc(String(input.revision.manifest_digest ?? ""))}</td></tr>`
    : `<tr><td>运行时修订</td><td class="mono">${esc(env.revision_id)} <span class="muted">${input.revisionVisible ? "（修订详情不可用）" : "（修订不可见）"}</span></td></tr>`;

  const ownerCard = view.owner != null
    ? `<tr><td>当前占用</td><td class="mono">${esc(view.owner.owner_id)} <span class="muted">节点 ${esc(view.owner.node_id)} · 代 ${esc(String(view.owner.generation))}</span></td></tr>`
    : `<tr><td>当前占用</td><td class="muted">无</td></tr>`;

  const checkpointDescriptor = view.checkpoint.current_checkpoint != null
    ? `<p class="mono muted">${esc(view.checkpoint.current_checkpoint.checkpoint_id)} · revision ${esc(String(view.checkpoint.current_checkpoint.checkpoint_revision))} · ${esc(fmtTime(view.checkpoint.current_checkpoint.committed_at))}</p>`
    : "";

  const mutationControls = !mutatable
    ? ""
    : `<div class="lane" data-mutation-controls>
<h3>生命周期操作（受理后进入权威轮询；未到终态不显示成功）</h3>
<div class="actions">
<form class="inline" method="post" action="/environments/${escAttr(env.env_id)}/save">${input.csrfFieldHtml}${fence}<button type="submit" ${saveAdmission.admitted ? "" : "disabled title=\"保存需要就绪空闲状态\""}>保存（Save）</button></form>
<form class="inline" method="post" action="/environments/${escAttr(env.env_id)}/release">${input.csrfFieldHtml}${fence}<button type="submit" ${releaseAdmission.admitted ? "" : "disabled title=\"释放需要就绪空闲状态\""}>保存并释放（Save-then-Release）</button></form>
<form class="inline" method="post" action="/environments/${escAttr(env.env_id)}/resume">${input.csrfFieldHtml}${fence}<button type="submit" ${resumeAdmission.admitted && resumeCheckpointOk ? "" : "disabled title=\"恢复需要已释放状态且检查点当前可用\""}>恢复（Resume）</button></form>
<form class="inline" method="post" action="/environments/${escAttr(env.env_id)}/delete" data-confirm="删除会先完成逻辑删除（清理待执行）；确定删除该环境？">${input.csrfFieldHtml}${fence}<button type="submit" class="danger" ${deleteAdmission.admitted ? "" : "disabled"}>删除（Delete）</button></form>
</div>
<p class="muted">禁用按钮为状态资格提示（展示层）；最终以服务端 API002 判定为准。</p>
</div>`;

  return `${purgeBanner}
${progress != null ? progress.html : ""}
<div class="lane" data-env-detail data-env-id="${escAttr(env.env_id)}" data-state="${escAttr(state.state)}" data-state-source="${escAttr(state.source)}" data-allocated="${escAttr(String(view.allocation.allocated))}" data-checkpoint-status="${escAttr(view.checkpoint.status)}" data-purge-pending="${escAttr(String(view.purge_pending))}" data-generation="${escAttr(String(env.generation))}" data-state-version="${escAttr(String(env.state_version))}">
<h3>环境 ${esc(env.env_id)} <span class="muted">${esc(env.tenant)}</span> ${envStatePill(state.state)}</h3>
<table>
<tr><td>环境 ID</td><td class="mono">${esc(env.env_id)}</td></tr>
${revisionCard}
${ownerCard}
<tr><td>计算资源</td><td data-allocated="${escAttr(String(view.allocation.allocated))}">${view.allocation.allocated ? "已分配" : "未分配"} <span class="muted">（声明：${esc(String(env.compute.cpu))} vCPU / ${esc(String(env.compute.memory_gib))} GiB / ${esc(String(env.compute.max_seconds))}s）</span></td></tr>
<tr><td>活跃操作</td><td class="mono">${env.active_operation_id != null ? esc(env.active_operation_id) : "无"}</td></tr>
${env.deleted_at != null ? `<tr><td>逻辑删除时间</td><td>${esc(fmtTime(env.deleted_at))}</td></tr>` : ""}
</table>
</div>
<div class="lane">
<h3>当前检查点 ${checkpointPill(view.checkpoint.status)}</h3>
${checkpointDescriptor}
<p class="muted">恢复（Resume）资格提示：${resumeCheckpointOk ? "检查点当前可用，可从当前检查点恢复" : "检查点状态不允许恢复（需 current）"}（仅提示，服务端判定）。</p>
</div>
${workspaceDisclosure(view.workspace)}
${mutationControls}
${refreshButton()}`;
}

// ---------------------------------------------------------------------------
// Create page (context upload → build) + build status page.
// ---------------------------------------------------------------------------

const CONTEXT_FILE_JS = `<script>
(function () {
  "use strict";
  /* 渐进增强：选择文件后转为 base64 填入 context_b64 输入框（可手动粘贴替代）。
     仅做输入转换，不做任何生命周期推断。 */
  var file = document.querySelector("input[type=file][data-context-file]");
  var target = document.getElementById("context-b64");
  if (!file || !target) return;
  file.addEventListener("change", function () {
    var f = file.files && file.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () { target.value = String(reader.result).split(",")[1] || ""; };
    reader.readAsDataURL(f);
  });
})();
</script>`;

interface CreateFormValues {
  context_b64?: string;
  dockerfile_path?: string;
  platform?: string;
  target?: string;
  args?: string;
}

function renderCreatePage(mutatable: boolean, csrfFieldHtml: string, values: CreateFormValues = {}, error?: UiTypedError): string {
  const disclosure = workspaceDisclosure();
  const value = (key: keyof CreateFormValues): string => escAttr(values[key] ?? "");
  const form = !mutatable
    ? `<div class="flash" data-viewer-no-mutation><b>只读视图</b>：创建环境需要 operator 及以上角色；当前角色不渲染任何变更入口。</div>`
    : `<form method="post" action="/environments/new" data-create-form enctype="application/x-www-form-urlencoded">
${csrfFieldHtml}
<div class="lane">
<h3>① 构建上下文（经 API 上传，服务端生成租户隔离的 context_ref）</h3>
<div class="form-row"><label>上下文文件（tar 等，≤64MiB）</label><input type="file" data-context-file></div>
<div class="form-row"><label>或粘贴 base64</label><textarea id="context-b64" name="context_b64" rows="4" placeholder="选择文件自动填充，或直接粘贴标准 base64">${value("context_b64")}</textarea></div>
<div class="form-row"><label>Dockerfile 路径（上下文内相对路径）</label><input name="dockerfile_path" value="${value("dockerfile_path") || "Dockerfile"}" required></div>
</div>
<div class="lane">
<h3>② 构建参数</h3>
<div class="form-row"><label>平台</label><input name="platform" value="${value("platform") || "linux/amd64"}" required></div>
<div class="form-row"><label>目标（target，可空）</label><input name="target" value="${value("target")}"></div>
<div class="form-row"><label>构建参数（每行 key=value）</label><textarea name="args" rows="3" placeholder="KEY=value">${value("args")}</textarea></div>
<div class="form-row"><button type="submit">上传上下文并开始构建</button></div>
<p class="muted">提交后进入构建进度页：构建状态来自 GET /api/v1/builds/:operationId 的权威轮询；未到终态（PUBLISHED）不会显示成功，也不会创建环境。</p>
</div>
</form>
${CONTEXT_FILE_JS}`;
  return `${error != null ? typedErrorHtml(error) : ""}
${disclosure}
${form}`;
}

export interface BuildStatusInput {
  operation: BuildOperation;
  revision?: RuntimeRevisionRecord | null;
  mutatable: boolean;
  csrfFieldHtml: string;
  createValues?: { cpu?: string; memory_gib?: string; max_seconds?: string; egress_class?: string };
}

/** Render the build-status body (exported for the nonterminal-build direct
 *  construction: the fixture backend converges builds synchronously, so the
 *  BUILDING/PUSHING render is proven on the pure renderer). */
export function renderBuildStatusPage(input: BuildStatusInput): { html: string; nonterminal: boolean } {
  const op = input.operation;
  const nonterminal = op.phase === "BUILDING" || op.phase === "PUSHING";
  const phasePill = `<span class="pill ${escAttr(op.phase)}" data-build-phase="${escAttr(op.phase)}">${esc(BUILD_PHASE_LABEL[op.phase] ?? op.phase)}</span>`;
  let lane: string;
  if (op.phase === "PUBLISHED") {
    const revision = input.revision;
    lane = `<div class="flash ok" data-terminal="true" data-build-phase="PUBLISHED"><b>终态：已发布（PUBLISHED）</b>（权威轮询）</div>
<div class="lane" data-build-revision>${revision != null ? `<h3>运行时修订就绪</h3>
<table>
<tr><td>修订 ID</td><td class="mono" data-revision-id="${escAttr(revision.revision_id)}">${esc(revision.revision_id)}</td></tr>
<tr><td>状态</td><td data-revision-state="${escAttr(revision.state)}">${esc(revision.state)}</td></tr>
<tr><td>镜像</td><td class="mono" data-revision-digest="${escAttr(String(revision.manifest_digest ?? ""))}">${esc(String(revision.repository ?? ""))}@${esc(String(revision.manifest_digest ?? ""))}</td></tr>
</table>` : "<p>修订详情不可用。</p>"}</div>
${input.mutatable ? renderEnvironmentCreateForm(input.csrfFieldHtml, op.build_id, revision?.revision_id ?? "", input.createValues) : `<div class="flash" data-viewer-no-mutation>只读视图：创建环境需要 operator 及以上角色。</div>`}`;
  } else if (op.phase === "FAILED") {
    lane = `<div class="flash err" data-error-code="operation_failure"><b>终态：构建失败</b>：${esc(String(op.error ?? "build failed"))}</div>
<p class="muted">失败信息来自构建操作的净化错误（S0）；请修正上下文/Dockerfile 后重新提交。未创建任何环境。</p>`;
  } else if (op.phase === "PUBLICATION_AMBIGUOUS") {
    lane = `<div class="flash err" data-error-code="ambiguous" data-ambiguous-marker><b>发布结果不确定（PUBLICATION_AMBIGUOUS）</b>：${esc(String(op.error ?? "publication outcome is ambiguous"))}——不显示为成功或失败；以权威轮询为准。</div>`;
  } else {
    lane = `<div class="flash" data-progress-marker><b>构建进行中（${esc(BUILD_PHASE_LABEL[op.phase] ?? op.phase)}）</b>：状态来自 GET /api/v1/builds/:operationId 权威轮询；未到终态不显示成功。</div>`;
  }
  const html = `<div class="lane" data-build-status data-build-op="${escAttr(op.build_id)}" data-build-phase="${escAttr(op.phase)}">
<h3>构建 ${esc(op.build_id)} ${phasePill}</h3>
<table>
<tr><td>构建 ID</td><td class="mono">${esc(op.build_id)}</td></tr>
<tr><td>平台</td><td class="mono">${esc(op.platform)}</td></tr>
<tr><td>目标（target）</td><td class="mono">${op.target != null && op.target !== "" ? esc(op.target) : "—"}</td></tr>
<tr><td>后端</td><td class="mono">${esc(op.backend_id)} ${esc(op.backend_version)}</td></tr>
</table>
</div>
${lane}
${workspaceDisclosure()}
${refreshButton()}`;
  return { html, nonterminal };
}

function renderEnvironmentCreateForm(csrfFieldHtml: string, buildOpId: string, revisionId: string, values?: { cpu?: string; memory_gib?: string; max_seconds?: string; egress_class?: string }): string {
  return `<div class="lane" data-env-create-form>
<h3>③ 用该修订创建环境</h3>
<form method="post" action="/environments">
${csrfFieldHtml}
<input type="hidden" name="revision_id" value="${escAttr(revisionId)}">
<input type="hidden" name="build_op" value="${escAttr(buildOpId)}">
<div class="form-row"><label>修订</label><input value="${escAttr(revisionId)}" readonly class="mono"></div>
<div class="form-row"><label>vCPU</label><input name="cpu" type="number" min="1" value="${escAttr(values?.cpu ?? "1")}" required></div>
<div class="form-row"><label>内存 GiB</label><input name="memory_gib" type="number" min="0.5" step="0.5" value="${escAttr(values?.memory_gib ?? "2")}" required></div>
<div class="form-row"><label>最长运行秒数</label><input name="max_seconds" type="number" min="1" value="${escAttr(values?.max_seconds ?? "600")}" required></div>
<div class="form-row"><label>网络出口</label><select name="egress_class">
${["none", "internal", "registries", "allowlist", "internet"].map((c) => `<option value="${escAttr(c)}"${c === (values?.egress_class ?? "registries") ? " selected" : ""}>${esc(c)}</option>`).join("")}
</select></div>
<div class="form-row"><button type="submit">创建环境</button></div>
<p class="muted">提交后进入环境详情页并轮询创建操作到终态；未到终态不会显示就绪。</p>
</form>
</div>`;
}

// ---------------------------------------------------------------------------
// Plain pages (no fabricated facts).
// ---------------------------------------------------------------------------

function renderNotFound(): string {
  return `<h1>未找到</h1><p class="muted">请求的资源不可见或不存在。</p><a href="/environments">返回环境列表</a>`;
}

function renderApiFailure(error: UiTypedError): string {
  return `<h1>环境数据不可用</h1>${typedErrorHtml(error)}<p class="muted">以上为 API 返回的类型化错误原文；本页不渲染任何推测数据。${error.retryable ? "该错误可重试——稍后刷新页面。" : ""}</p>${refreshButton()}`;
}

// ---------------------------------------------------------------------------
// Route registration.
// ---------------------------------------------------------------------------

function formString(form: Record<string, unknown>, key: string): string {
  const value = form[key];
  return typeof value === "string" ? value : "";
}

function formNumber(form: Record<string, unknown>, key: string): number {
  return Number(formString(form, key));
}

/** "KEY=value" per line → Record (malformed lines are ignored; S0 still decides). */
function parseBuildArgs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1);
    if (key) out[key] = value;
  }
  return out;
}

/** Shared mutation controller: inject the API002 mutation, then redirect to the
 *  detail page which renders from the nested poll route (never the POST body
 *  as success). Typed failures re-render the detail with the last-polled state
 *  unchanged plus the typed error region. */
function lifecycleMutation(
  ctx: UiPageContext,
  uiAction: "save" | "release" | "resume" | "delete",
  apiAction: "save" | "save_then_release" | "resume_current" | "delete",
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireRole("operator")(req, reply);
    if (!auth) return reply;
    const envId = String((req.params as { envId?: unknown }).envId ?? "");
    const form = (req.body ?? {}) as Record<string, unknown>;
    const call = ctx.api(auth, req);
    const res = await call("POST", `/api/v1/environments/${encodeURIComponent(envId)}/${uiAction}`, {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      action: apiAction,
      env_id: envId,
      idempotency_key: `ui-${uiAction}-${randomUUID()}`,
      expected_generation: formNumber(form, "expected_generation"),
      expected_state_version: formNumber(form, "expected_state_version"),
    });
    if (res.status === 200) {
      const operation = (res.body as { operation?: { op_id?: unknown } }).operation;
      const opId = operation != null && typeof operation.op_id === "string" ? operation.op_id : "";
      return reply.redirect(`/environments/${encodeURIComponent(envId)}${opId ? `?op=${encodeURIComponent(opId)}` : ""}`);
    }
    const error = uiTypedError(res) ?? { code: "unavailable", message: "request could not be completed" };
    const detail = await call("GET", `/api/v1/environments/${encodeURIComponent(envId)}`);
    let body: string;
    if (detail.status === 200) {
      // Re-render the detail from the fresh authoritative read: the state pill
      // stays the last-polled truth; only the typed error region is added.
      body = await renderDetailBody(ctx, auth, detail.body as { environment: ApplicationEnvironmentView }, req, error);
    } else {
      body = renderApiFailure(error);
    }
    return reply.type("text/html").send(ctx.page(auth, `环境 ${envId}`, "environments", body, false));
  };
}

/** Assemble the detail body (view + optional ?op= poll + revision detail). */
async function renderDetailBody(
  ctx: UiPageContext,
  auth: UiAuth,
  detailBody: { environment: ApplicationEnvironmentView },
  req: FastifyRequest,
  error?: UiTypedError,
): Promise<string> {
  const view = detailBody.environment;
  const env = view.environment;
  const call = ctx.api(auth, req);
  const query = (req.query ?? {}) as Record<string, unknown>;
  const opId = typeof query.op === "string" ? query.op : "";
  let poll: ApplicationOperationPollResponse | undefined;
  if (opId) {
    const pollRes = await call("GET", `/api/v1/environments/${encodeURIComponent(env.env_id)}/operations/${encodeURIComponent(opId)}`);
    if (pollRes.status === 200) poll = pollRes.body as ApplicationOperationPollResponse;
  }
  const revisionRes = await call("GET", `/api/v1/runtime-revisions/${encodeURIComponent(env.revision_id)}`);
  let revision: RuntimeRevisionRecord | null = null;
  if (revisionRes.status === 200) {
    revision = (revisionRes.body as { runtime_revision?: RuntimeRevisionRecord }).runtime_revision ?? null;
  }
  const errorHtml = error != null ? typedErrorHtml(error) : "";
  const detailHtml = renderEnvironmentDetail({
    view,
    poll,
    revision,
    revisionVisible: revisionRes.status !== 404,
    role: auth.user.role,
    csrfFieldHtml: ctx.csrfField(auth),
  });
  const nonterminal = poll != null && !poll.outcome.terminal;
  return `${errorHtml}${detailHtml}`;
}

export function registerEnvironmentPages(ctx: UiPageContext): void {
  const { app, page, requireRole, api, csrfField } = ctx;

  // -- List -------------------------------------------------------------------
  app.get("/environments", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const query = (req.query ?? {}) as Record<string, unknown>;
    const params = new URLSearchParams();
    if (typeof query.tenant === "string" && query.tenant !== "") params.set("tenant", query.tenant);
    if (typeof query.audit_reason === "string" && query.audit_reason !== "") params.set("audit_reason", query.audit_reason);
    const url = `/api/v1/environments${params.size > 0 ? `?${params.toString()}` : ""}`;
    const res = await api(auth, req)("GET", url);
    if (res.status !== 200) {
      const error = uiTypedError(res) ?? { code: "unavailable", message: "request could not be completed" };
      return reply.type("text/html").send(page(auth, "环境管理", "environments", renderApiFailure(error)));
    }
    const views = ((res.body as { environments?: ApplicationEnvironmentView[] }).environments ?? []);
    const adminSelection = auth.user.role === "admin"
      ? `<form method="get" action="/environments" class="form-row"><label>租户（审计跨租户选择）</label><input name="tenant" value="${escAttr(typeof query.tenant === "string" ? query.tenant : "")}" placeholder="默认本租户"><label>审计原因</label><input name="audit_reason" value="${escAttr(typeof query.audit_reason === "string" ? query.audit_reason : "")}" placeholder="必填（跨租户读取）"><button type="submit" class="ghost">应用</button></form><p class="muted">跨租户读取需携带审计原因；服务端判定并记录审计。</p>`
      : "";
    const body = `${adminSelection}${renderEnvironmentList(views.map((view) => ({ view })), canMutate(auth.user.role), csrfField(auth))}`;
    return reply.type("text/html").send(page(auth, "环境管理", "environments", body));
  });

  // -- Create (context upload → build) -----------------------------------------
  app.get("/environments/new", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const body = renderCreatePage(canMutate(auth.user.role), csrfField(auth));
    return reply.type("text/html").send(page(auth, "新建环境", "environments", body));
  });

  app.post("/environments/new", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const form = (req.body ?? {}) as Record<string, unknown>;
    const formValues: Required<CreateFormValues> = {
      context_b64: formString(form, "context_b64"),
      dockerfile_path: formString(form, "dockerfile_path"),
      platform: formString(form, "platform"),
      target: formString(form, "target"),
      args: formString(form, "args"),
    };
    const values: CreateFormValues = formValues;
    const call = api(auth, req);
    const rerender = (error: UiTypedError) =>
      reply.type("text/html").send(page(auth, "新建环境", "environments", renderCreatePage(true, csrfField(auth), values, error)));

    if (formValues.context_b64.trim() === "" || formValues.dockerfile_path.trim() === "") {
      return rerender({ code: "invalid", message: "缺少构建上下文（base64）或 Dockerfile 路径" });
    }
    // ① real CTX1 context upload surface → CP-derived tenant-scoped context_ref
    const upload = await call("POST", "/api/v1/builds/context", {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      context_b64: formValues.context_b64.trim(),
      dockerfile_path: formValues.dockerfile_path.trim(),
    });
    if (upload.status !== 200) {
      return rerender(uiTypedError(upload) ?? { code: "unavailable", message: "context upload failed" });
    }
    const uploaded = upload.body as {
      context_ref: string;
      context_hash: string;
      uploaded_by: string;
      dockerfile_path: string;
    };
    // ② build create with the uploaded reference (server derives tenant)
    const build = await call("POST", "/api/v1/builds", {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      idempotency_key: `ui-build-${randomUUID()}`,
      build: {
        request_id: `ui-req-${randomUUID()}`,
        source: {
          source_id: `ui-src-${randomUUID()}`,
          tenant: auth.user.tenant,
          context_ref: uploaded.context_ref,
          context_hash: uploaded.context_hash,
          dockerfile_path: uploaded.dockerfile_path,
          uploaded_by: uploaded.uploaded_by,
          source_revision: null,
        },
        target: formValues.target.trim() === "" ? null : formValues.target.trim(),
        args: parseBuildArgs(formValues.args),
        platform: formValues.platform.trim() === "" ? "linux/amd64" : formValues.platform.trim(),
        secrets: [],
      },
    });
    if (build.status !== 200) {
      return rerender(uiTypedError(build) ?? { code: "unavailable", message: "build create failed" });
    }
    const buildId = (build.body as { operation?: { build_id?: unknown } }).operation?.build_id;
    if (typeof buildId !== "string") return rerender({ code: "unavailable", message: "build create returned no operation" });
    // Redirect to the build page: progress renders ONLY from the poll route.
    return reply.redirect(`/environments/builds/${encodeURIComponent(buildId)}`);
  });

  // -- Build status (poll GET /api/v1/builds/:operationId) ---------------------
  app.get("/environments/builds/:operationId", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const operationId = String((req.params as { operationId?: unknown }).operationId ?? "");
    const res = await api(auth, req)("GET", `/api/v1/builds/${encodeURIComponent(operationId)}`);
    if (res.status === 404) {
      return reply.status(404).type("text/html").send(page(auth, "构建未找到", "environments", renderNotFound()));
    }
    if (res.status !== 200) {
      const error = uiTypedError(res) ?? { code: "unavailable", message: "request could not be completed" };
      return reply.type("text/html").send(page(auth, "构建状态", "environments", renderApiFailure(error)));
    }
    const status = res.body as { operation: BuildOperation; runtime_revision?: RuntimeRevisionRecord | null };
    const { html, nonterminal } = renderBuildStatusPage({
      operation: status.operation,
      revision: status.runtime_revision ?? null,
      mutatable: canMutate(auth.user.role),
      csrfFieldHtml: csrfField(auth),
    });
    return reply.type("text/html").send(page(auth, `构建 ${operationId}`, "environments", html, nonterminal));
  });

  // -- Environment create (revision from a PUBLISHED build) --------------------
  app.post("/environments", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const form = (req.body ?? {}) as Record<string, unknown>;
    const revisionId = formString(form, "revision_id");
    const buildOp = formString(form, "build_op");
    const values = {
      cpu: formString(form, "cpu"),
      memory_gib: formString(form, "memory_gib"),
      max_seconds: formString(form, "max_seconds"),
      egress_class: formString(form, "egress_class"),
    };
    const call = api(auth, req);
    const res = await call("POST", "/api/v1/environments", {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      idempotency_key: `ui-create-${randomUUID()}`,
      revision_id: revisionId,
      workspace: UI_WORKSPACE_SUMMARY,
      compute: {
        cpu: Number(values.cpu || "1"),
        memory_gib: Number(values.memory_gib || "2"),
        max_seconds: Number(values.max_seconds || "600"),
      },
      network: { egress_class: values.egress_class || "registries" },
    });
    if (res.status === 200) {
      const operation = (res.body as { operation?: { op_id?: unknown; env_id?: unknown } }).operation;
      const opId = operation != null && typeof operation.op_id === "string" ? operation.op_id : "";
      const envId = operation != null && typeof operation.env_id === "string" ? operation.env_id : "";
      if (envId === "") return reply.redirect("/environments");
      return reply.redirect(`/environments/${encodeURIComponent(envId)}${opId ? `?op=${encodeURIComponent(opId)}` : ""}`);
    }
    const error = uiTypedError(res) ?? { code: "unavailable", message: "request could not be completed" };
    // re-render the build page (create form retained) with the typed error
    if (buildOp !== "") {
      const buildRes = await call("GET", `/api/v1/builds/${encodeURIComponent(buildOp)}`);
      if (buildRes.status === 200) {
        const status = buildRes.body as { operation: BuildOperation; runtime_revision?: RuntimeRevisionRecord | null };
        const { html, nonterminal } = renderBuildStatusPage({
          operation: status.operation,
          revision: status.runtime_revision ?? null,
          mutatable: true,
          csrfFieldHtml: csrfField(auth),
          createValues: values,
        });
        return reply.type("text/html").send(page(auth, `构建 ${buildOp}`, "environments", `${typedErrorHtml(error)}${html}`, nonterminal));
      }
    }
    return reply
      .type("text/html")
      .send(page(auth, "创建环境", "environments", renderApiFailure(error)));
  });

  // -- Detail (poll ?op= through the nested operation route) -------------------
  app.get("/environments/:envId", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const envId = String((req.params as { envId?: unknown }).envId ?? "");
    const res = await api(auth, req)("GET", `/api/v1/environments/${encodeURIComponent(envId)}`);
    if (res.status === 404) {
      return reply.status(404).type("text/html").send(page(auth, "环境未找到", "environments", renderNotFound()));
    }
    if (res.status !== 200) {
      const error = uiTypedError(res) ?? { code: "unavailable", message: "request could not be completed" };
      return reply.type("text/html").send(page(auth, "环境", "environments", renderApiFailure(error)));
    }
    const body = await renderDetailBody(ctx, auth, res.body as { environment: ApplicationEnvironmentView }, req);
    const query = (req.query ?? {}) as Record<string, unknown>;
    const opId = typeof query.op === "string" ? query.op : "";
    const nonterminal = opId !== "" && body.includes('data-terminal="false"');
    return reply.type("text/html").send(page(auth, `环境 ${envId}`, "environments", body, nonterminal));
  });

  // -- Mutations (thin controllers over the API002 routes) ---------------------
  app.post("/environments/:envId/save", lifecycleMutation(ctx, "save", "save"));
  app.post("/environments/:envId/release", lifecycleMutation(ctx, "release", "save_then_release"));
  app.post("/environments/:envId/resume", lifecycleMutation(ctx, "resume", "resume_current"));
  app.post("/environments/:envId/delete", lifecycleMutation(ctx, "delete", "delete"));
}

/** UX001 UI module: the S4 second holder's pages + nav (see ui/menu.ts). */
export function environmentUiModule(): UiModule {
  return {
    id: "ux001-environments",
    nav: [{ href: "/environments", label: "环境", key: "environments" }],
    register(ctx) {
      registerEnvironmentPages(ctx);
    },
  };
}
