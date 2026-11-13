/**
 * SEP04-B (#729) — dynamic Admin-Web screens for the environment and
 * execution lifecycle. Schema-driven forms with a mandatory review/impact
 * step before any mutation; accepted/queued/running/succeeded/failed/
 * cancelled/ambiguous states stay distinct; HTTP acceptance is never shown
 * as completion. These screens are import-only modules — central navigation
 * wiring is the SEP04 #760 composition task.
 */
import { ApiFailure } from "../../../api.js";
import { renderUiForm } from "../../../form.js";
import type { UiField, UiFormSchema } from "../../../form.js";
import { environmentsApi } from "../client/mod.js";
import type { BuildStatus, EnvironmentAccepted } from "../client/mod.js";
import {
  classifyEnvironmentState,
  classifyBuildPhase,
  classifyOutcome,
  environmentActionsForState,
  projectEnvironmentRows,
  projectExecutionRows,
  readyRevisionForBuild,
} from "../projection/mod.js";
import type { EnvironmentAction, OperationView } from "../projection/mod.js";
import { planBuildSubmission, planCreateSubmission, planExecuteSubmission, planLifecycleSubmission } from "../plans/mod.js";
import type { LifecycleFormDescriptor } from "../plans/mod.js";

export interface ScreenSession {
  csrfToken: string;
  principal: { username: string; role: "viewer" | "operator" | "admin"; tenant: string };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function showError(target: HTMLElement, message: string): void {
  target.replaceChildren(el("p", message, "error"));
}

function failureText(action: string, error: unknown): string {
  return error instanceof ApiFailure
    ? `${action}未确认（${error.code}）；请重新读取权威状态，不要当作成功。`
    : `${action}结果未知；请重新读取权威状态，不要重复提交。`;
}

/** Render an operation outcome truthfully; accepted/running are never success. */
function renderOperationState(target: HTMLElement, outcome: OperationView, operationId: string): void {
  target.replaceChildren(
    el("p", `操作 ${operationId}：${outcome.label}`, `status-${outcome.tone}`),
  );
}

interface FormDescriptor {
  revision: string;
  action: string;
  destructive: boolean;
  title: string;
  impact: string;
  fields: readonly UiField[];
}

/**
 * Mount a schema-driven form with a two-step flow: values -> submission plan
 * -> review/impact confirmation -> POST. The submit only fires after the
 * review has been rendered and the operator confirmed it.
 */
function mountReviewedForm<T>(
  host: HTMLElement,
  session: ScreenSession,
  descriptor: FormDescriptor,
  plan: (values: Readonly<Record<string, string>>) =>
    | { ok: true; payload: Record<string, unknown>; review: { label: string; value: string }[] }
    | { ok: false; code: string; field?: string },
  submit: (payload: Record<string, unknown>) => Promise<T>,
  onAccepted: (accepted: T) => void,
  initial: Readonly<Record<string, string>> = {},
): void {
  const feedback = el("p"); feedback.setAttribute("role", "status");
  const reviewBox = el("section", undefined, "panel");
  const schema: UiFormSchema = { id: `env_${descriptor.action}`, title: descriptor.title, fields: descriptor.fields };
  const form = renderUiForm(schema, "预览影响", async (values) => {
    feedback.className = ""; feedback.textContent = "";
    const planned = plan(values);
    if (!planned.ok) {
      feedback.className = "error";
      feedback.textContent = planned.code === "confirmation_required"
        ? "该操作具有破坏性：必须勾选确认后才能提交。"
        : planned.code === "invalid_integer"
          ? `字段 ${planned.field ?? ""} 需要合法整数。`
          : planned.code === "invalid_context"
            ? "上下文必须是标准 padded base64，Dockerfile 必须是无父目录跳转的相对路径。"
            : planned.code === "invalid_build_args"
              ? "构建参数必须每行使用唯一的 KEY=value，且 KEY 为合法标识符。"
            : planned.code === "invalid_command"
            ? "命令不能为空。"
            : `字段 ${planned.field ?? ""} 为必填项。`;
      reviewBox.replaceChildren();
      return;
    }
    reviewBox.replaceChildren(el("h3", "提交前确认"));
    for (const item of planned.review) {
      reviewBox.append(el("p", `${item.label}：${item.value}`));
    }
    const confirm = el("button", descriptor.destructive ? "我已了解影响，确认提交" : "确认提交");
    const reviewFeedback = el("p"); reviewFeedback.setAttribute("role", "status");
    confirm.addEventListener("click", () => {
      confirm.disabled = true;
      void submit({ ...planned.payload, _csrf: session.csrfToken }).then((accepted) => {
        reviewBox.replaceChildren(el("p", "请求已被权威服务端受理；这不代表操作完成。", "muted"));
        onAccepted(accepted);
      }).catch((error: unknown) => {
        confirm.disabled = false;
        reviewFeedback.className = "error";
        reviewFeedback.textContent = failureText("提交", error);
      });
    });
    reviewBox.append(confirm, reviewFeedback);
  }, initial);
  host.append(form, reviewBox, feedback);
}

/** Poll one operation until a terminal state, rendering every state distinctly. */
async function pollOperation(
  target: HTMLElement,
  envId: string,
  operationId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    try {
      const feed = await environmentsApi.poll(envId, operationId);
      const view = classifyOutcome(feed.outcome);
      renderOperationState(target, view, operationId);
      if (view.terminal || view.state === "ambiguous") return;
    } catch (error) {
      target.replaceChildren(el("p",
        error instanceof ApiFailure
          ? `状态读取失败（${error.code}）；操作结果未知，不能当作成功。`
          : "状态读取失败；操作结果未知，不能当作成功。", "error"));
      return;
    }
  }
  target.append(el("p", "轮询超时：操作仍未达终态，结果未知。", "warn"));
}

function renderBuildProgress(target: HTMLElement, status: BuildStatus, onReady: (revisionId: string) => void): void {
  const view = classifyBuildPhase(status.operation.phase);
  target.replaceChildren(
    el("h3", `构建 ${status.operation.build_id}`),
    el("p", view.label, `status-${view.tone}`),
    el("p", `请求 ${status.operation.request_id}；源 ${status.operation.source_id}；平台 ${status.operation.platform}`, "muted"),
  );
  const evidenceRefs = status.private_evidence == null
    ? []
    : [...status.private_evidence.log_refs,
      ...(status.private_evidence.evidence_ref == null ? [] : [status.private_evidence.evidence_ref])];
  if (evidenceRefs.length > 0) {
    target.append(el("p", `持久证据引用（不可 URL 化）：${evidenceRefs.join("；")}`, "muted"));
  }
  if (status.operation.error) target.append(el("p", status.operation.error, "error"));
  const readyRevision = readyRevisionForBuild(status);
  if (readyRevision != null) {
    target.append(el("p", `运行时修订 ${readyRevision} 已明确 READY；创建环境仍需再次预览并由服务端检查。`, "status-good"));
    const use = el("button", "将该 READY 修订填入创建环境表单");
    use.setAttribute("data-ready-revision", readyRevision);
    use.addEventListener("click", () => onReady(readyRevision));
    target.append(use);
  } else if (status.operation.phase === "PUBLISHED") {
    target.append(el("p", "构建已发布，但 READY 修订详情不可用；不能据此创建环境。", "warn"));
  }
}

async function pollBuild(
  target: HTMLElement,
  operationId: string,
  onReady: (revisionId: string) => void,
): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    try {
      const status = await environmentsApi.buildStatus(operationId);
      renderBuildProgress(target, status, onReady);
      const view = classifyBuildPhase(status.operation.phase);
      if (view.terminal || view.state === "ambiguous") return;
    } catch (error) {
      target.replaceChildren(el("p", failureText("构建状态读取", error), "error"));
      return;
    }
  }
  target.append(el("p", "轮询超时：构建仍未达终态，结果未知。", "warn"));
}

function envIdOf(value: unknown): string | null {
  return typeof value === "string" && value !== "." && value !== ".." &&
    /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;
}

/** Extract the nested environment record from a detail view, fail closed. */
function recordOf(view: unknown): { env_id?: unknown; state?: unknown; generation?: unknown; state_version?: unknown } | null {
  if (!view || typeof view !== "object") return null;
  const record = (view as { environment?: unknown }).environment;
  if (!record || typeof record !== "object") return null;
  return record as { env_id?: unknown; state?: unknown; generation?: unknown; state_version?: unknown };
}

const LIFECYCLE_LABELS: Record<string, string> = {
  save: "保存", save_then_release: "保存并释放", resume_current: "恢复", delete: "删除",
};
let pendingReadyRevision: { tenant: string; id: string } | null = null;

/** Environment list screen: truthful rows + schema-driven create form. */
export async function renderEnvironmentsScreen(
  root: HTMLElement,
  session: ScreenSession,
  view: "instances" | "build" | "executions" = "instances",
): Promise<void> {
  root.replaceChildren(el("h1", view === "build" ? "构建运行时" : view === "executions" ? "执行历史 · 选择环境" : "环境实例"));
  root.append(el("p", "状态来自 API002 权威投影；创建与生命周期操作均为异步受理，受理不等于完成。", "muted"));
  const panel = el("section");
  if(view!=="build")root.append(panel);
  let forms: { build: FormDescriptor; create: FormDescriptor; lifecycle: Record<string, FormDescriptor> } | null = null;
  if (view !== "executions") {
    try {
      const schemaFeed = await environmentsApi.schema();
      forms = schemaFeed.forms as { build: FormDescriptor; create: FormDescriptor; lifecycle: Record<string, FormDescriptor> };
    } catch {
      forms = null;
    }
  }
  if (view !== "build") {
    try {
      const feed = await environmentsApi.list();
    const projected = projectEnvironmentRows({ environments: feed.environments }, session.principal.tenant);
    if (!projected.ok) throw new ApiFailure(503, projected.code);
    const table = el("table");
    const head = el("tr");
    for (const title of ["环境", "状态", "分配", "检查点", "代 / 版本", "清理", "操作"]) head.append(el("th", title));
    const thead = el("thead"); thead.append(head);
    const tbody = el("tbody");
    for (const row of projected.rows) {
      const tr = el("tr");
      tr.append(
        el("td", row.id), el("td", row.state.label),
        el("td", row.allocated ? "已分配" : "未分配"),
        el("td", row.checkpointStatus),
        el("td", `${row.generation} / ${row.stateVersion}`),
        el("td", row.purgePending ? "清理待执行" : "无"),
      );
      const actions = el("td");
      const detail = el("button", "详情与操作"); detail.className = "secondary";
      detail.addEventListener("click", () => {
        window.history.pushState(null, "", `/environments?id=${encodeURIComponent(row.id)}`);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      actions.append(detail);
      tr.append(actions);
      tbody.append(tr);
    }
    if (!projected.rows.length) {
      const tr = el("tr"), cell = el("td", "没有返回记录"); cell.colSpan = 7; tr.append(cell); tbody.append(tr);
    }
    table.append(thead, tbody);
    panel.replaceChildren(el("p", `观测于 ${feed.observedAt}`, "muted"));
    const wrap = el("div", undefined, "table-wrap"); wrap.append(table);
    panel.append(wrap);
    } catch (error) {
      showError(panel, error instanceof ApiFailure
        ? `无法读取环境列表（${error.code}）；未知绝不显示为空或成功。`
        : "环境列表读取失败；未知绝不显示为空或成功。");
    }
  }
  if (view === "executions") return;
  if (session.principal.role === "viewer") {
    root.append(el("p", "当前角色为只读，不能创建或变更环境。", "muted"));
    return;
  }
  if (!forms) {
    root.append(el("p", "表单 schema 不可用；不能安全渲染创建表单。", "error"));
    return;
  }
  const createPanel = el("section", undefined, "panel");
  createPanel.append(el("h2", "创建环境（需 READY 运行时修订）"));
  const fillRevision = (revisionId: string): void => {
    if(view==="build")pendingReadyRevision={tenant:session.principal.tenant,id:revisionId};
    const input = createPanel.querySelector<HTMLInputElement>('[name="revision_id"]');
    if (input) {
      input.value = revisionId;
      input.focus();
    }
    if(view==="build"){
      const ready=el("div",undefined,"panel");
      ready.append(el("p","运行时修订 "+revisionId+" 已就绪；可进入环境实例创建页面。","status-healthy"));
      const next=el("button","前往创建环境");
      next.type="button";
      next.addEventListener("click",()=>{
        window.history.pushState(null,"","/environments");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      ready.append(next);
      buildPanel.append(ready);
    }
  };
  const buildPanel = el("section", undefined, "panel");
  buildPanel.append(el("h2", "上传上下文并构建"));
  mountReviewedForm(
    buildPanel, session, forms.build,
    (values) => planBuildSubmission(values, forms!.build),
    async (payload) => {
      const uploaded = await environmentsApi.uploadBuildContext({
        _csrf: payload._csrf,
        revision: payload.revision,
        context_b64: payload.context_b64,
        dockerfile_path: payload.dockerfile_path,
        source_revision: payload.source_revision,
      });
      return environmentsApi.createBuild({
        _csrf: payload._csrf,
        revision: payload.revision,
        context_ref: uploaded.context_ref,
        context_hash: uploaded.context_hash,
        uploaded_by: uploaded.uploaded_by,
        dockerfile_path: uploaded.dockerfile_path,
        source_revision: payload.source_revision,
        platform: payload.platform,
        target: payload.target,
        args: payload.args,
      });
    },
    (status) => {
      const progress = el("div"); progress.setAttribute("role", "status");
      buildPanel.append(progress);
      renderBuildProgress(progress, status, fillRevision);
      const view = classifyBuildPhase(status.operation.phase);
      if (!view.terminal && view.state !== "ambiguous") {
        void pollBuild(progress, status.operation.build_id, fillRevision);
      }
    },
  );
  mountReviewedForm(
    createPanel, session, forms.create,
    (values) => planCreateSubmission(values, forms!.create),
    (payload) => environmentsApi.create(payload),
    (accepted) => {
      pendingReadyRevision = null;
      const status = el("p"); status.setAttribute("role", "status");
      renderOperationState(status, classifyOutcome(accepted.outcome), accepted.operation.op_id);
      createPanel.append(status);
      void pollOperation(status, accepted.operation.env_id, accepted.operation.op_id).then(() => {
        void renderEnvironmentsScreen(root, session);
      });
    },
    { revision_id: pendingReadyRevision?.tenant === session.principal.tenant ? pendingReadyRevision.id : "" },
  );
  root.append(view==="build"?buildPanel:createPanel);
}

async function renderExecutionEvidence(host: HTMLElement, envId: string, executionId: string): Promise<void> {
  host.replaceChildren(el("p", "正在读取权威执行结果与日志……", "muted"));
  try {
    const result = await environmentsApi.executionResult(envId, executionId);
    if (result.execution.execution_id !== executionId || result.execution.env_id !== envId ||
        result.outcome.operation_id !== result.execution.op_id) {
      throw new ApiFailure(503, "object_mismatch");
    }
    const execution = result.execution;
    const outcome = classifyOutcome(result.outcome);
    host.replaceChildren(
      el("h3", `执行 ${executionId}`),
      el("p", outcome.label, `status-${outcome.tone}`),
      el("p", `环境 ${envId}；操作 ${execution.op_id}；owner ${execution.owner_id}；代 ${execution.generation}；化身 ${execution.agent_incarnation_id}`, "muted"),
      el("p", `命令（argv）：${execution.spec.command.join(" ")}`),
      el("p", `超时 ${execution.spec.timeout_seconds}s；副作用 ${execution.spec.side_effects}；环境变量键 ${Object.keys(execution.spec.env).join(", ") || "（无）"}（值不回显）`, "muted"),
    );
    const exitCode = execution.result != null && typeof execution.result === "object" &&
      Number.isInteger((execution.result as { exitCode?: unknown }).exitCode)
      ? (execution.result as { exitCode: number }).exitCode : null;
    if (outcome.terminal && exitCode != null) host.append(el("p", `权威退出码：${exitCode}`));
    const refs = [
      ["stdout", execution.stdout_ref],
      ["stderr", execution.stderr_ref],
    ] as const;
    for (const [stream, ref] of refs) {
      if (ref != null) host.append(el("p", `${stream} 持久引用：${ref}（内容仅经日志包装读取）`, "muted"));
    }
    const logsPanel = el("section", undefined, "panel");
    logsPanel.append(el("h4", "执行日志"));
    try {
      const logs = await environmentsApi.executionLogs(envId, executionId);
      const visible = logs.entries.slice(-200);
      logsPanel.append(el("p", `共 ${logs.entries.length} 条；显示最后 ${visible.length} 条。日志以纯文本渲染。`, "muted"));
      for (const entry of visible) {
        const row = el("div");
        row.append(el("span", `${entry.at} ${entry.stream}`, "muted"), el("pre", entry.text));
        logsPanel.append(row);
      }
    } catch (error) {
      logsPanel.append(el("p", failureText("日志读取", error), "error"));
    }
    host.append(logsPanel);
  } catch (error) {
    showError(host, failureText("执行详情读取", error));
  }
}

function isLoopbackArtifactHost(hostname: string): boolean {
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

export function safeArtifactUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    const secureProtocol = url.protocol === "https:";
    const loopbackDevelopment = url.protocol === "http:" && isLoopbackArtifactHost(url.hostname);
    if ((!secureProtocol && !loopbackDevelopment) || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Optional exact deep-link target inside an environment detail screen. */
export interface EnvironmentDetailSelection {
  executionId?: string;
  operationId?: string;
}

/** Environment detail screen: state, lifecycle forms, execute form, executions. */
export async function renderEnvironmentDetail(
  root: HTMLElement,
  session: ScreenSession,
  envId: string,
  selection: EnvironmentDetailSelection = {},
): Promise<void> {
  const id = envIdOf(envId);
  root.replaceChildren();
  if (id === null) {
    showError(root, "环境 ID 无效；请从环境列表进入。");
    return;
  }
  root.append(el("h1", `环境 ${id}`));
  const back = el("button", "返回环境列表"); back.className = "secondary";
  back.addEventListener("click", () => {
    window.history.pushState(null, "", "/environments");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  root.append(back);
  const panel = el("section", undefined, "panel");
  root.append(panel);
  let forms: { execute: FormDescriptor; lifecycle: Record<string, FormDescriptor> } | null = null;
  try {
    const schemaFeed = await environmentsApi.schema();
    forms = schemaFeed.forms as { execute: FormDescriptor; lifecycle: Record<string, FormDescriptor> };
  } catch {
    forms = null;
  }
  try {
    const feed = await environmentsApi.detail(id);
    const record = recordOf(feed.environment);
    if (!record || record.env_id !== id) throw new ApiFailure(503, "invalid_authority_response");
    const state = classifyEnvironmentState(record.state);
    const checkpointStatus = (feed.environment as { checkpoint?: { status?: unknown } }).checkpoint?.status;
    const allowedActions = environmentActionsForState(record.state, checkpointStatus);
    const card = el("div", undefined, "card");
    card.append(el("span", "状态", "muted"), el("p", state.label, "metric"));
    const card2 = el("div", undefined, "card");
    card2.append(el("span", "代 / 状态版本", "muted"),
      el("p", `${String(record.generation ?? "未知")} / ${String(record.state_version ?? "未知")}`, "metric"));
    const cardsRow = el("div", undefined, "cards");
    cardsRow.append(card, card2);
    panel.replaceChildren(el("p", `观测于 ${feed.observedAt}`, "muted"), cardsRow);
    panel.append(el("p", `状态读取时间 ${feed.observedAt}；忙碌状态下不应发起新的执行。`, "muted"));

    if (selection.operationId) {
      const operationPanel = el("section", undefined, "panel");
      operationPanel.append(el("h2", `操作 ${selection.operationId}`));
      try {
        const operation = await environmentsApi.poll(id, selection.operationId);
        if (operation.operation.op_id !== selection.operationId) {
          throw new ApiFailure(503, "object_mismatch");
        }
        renderOperationState(operationPanel, classifyOutcome(operation.outcome), selection.operationId);
        operationPanel.append(el("p", `环境状态：${operation.environment_state}；观测于 ${operation.observedAt}`, "muted"));
      } catch (error) {
        showError(operationPanel, failureText("操作详情读取", error));
      }
      panel.append(operationPanel);
    }

    const checkpoint = (feed.environment as {
      checkpoint?: {
        status?: unknown;
        current_checkpoint?: { checkpoint_id?: unknown; archive?: { sha256?: unknown; size_bytes?: unknown } } | null;
      };
    }).checkpoint;
    const checkpointId = checkpoint?.current_checkpoint?.checkpoint_id;
    if (checkpoint?.status === "current" && typeof checkpointId === "string") {
      const artifactPanel = el("section", undefined, "panel");
      artifactPanel.append(el("h2", "检查点制品与来源"));
      const archive = checkpoint.current_checkpoint?.archive;
      artifactPanel.append(el("p",
        `checkpoint ${checkpointId}；archive sha256=${String(archive?.sha256 ?? "未知")}；size=${String(archive?.size_bytes ?? "未知")} bytes`, "muted"));
      const accessButton = el("button", "获取短时制品访问"); accessButton.className = "secondary";
      const accessStatus = el("p"); accessStatus.setAttribute("role", "status");
      accessButton.addEventListener("click", () => {
        accessButton.disabled = true;
        void environmentsApi.checkpointArtifact(id).then((access) => {
          if (access.checkpoint_id !== checkpointId || access.artifact.durable_ref !== `checkpoint:${checkpointId}`) {
            throw new ApiFailure(503, "object_mismatch");
          }
          const href = safeArtifactUrl(access.artifact.signed_url);
          if (href == null) throw new ApiFailure(503, "invalid_authority_response");
          const link = el("a", `打开短时制品（过期时间 ${access.artifact.expires_at}）`);
          link.href = href;
          link.target = "_blank";
          link.rel = "noopener noreferrer nofollow";
          link.referrerPolicy = "no-referrer";
          accessStatus.replaceChildren(link, el("span", "；URL 不在页面文本或审计中回显。", "muted"));
        }).catch((error: unknown) => {
          accessButton.disabled = false;
          accessStatus.textContent = failureText("制品访问", error);
          accessStatus.className = "error";
        });
      });
      artifactPanel.append(accessButton, accessStatus);
      panel.append(artifactPanel);
    }

    if (session.principal.role === "viewer") {
      panel.append(el("p", "当前角色为只读。", "muted"));
    } else if (state.busy) {
      panel.append(el("p", "环境正处于迁移状态；请等待终态后再操作。", "muted"));
    } else if (forms) {
      const generation = typeof record.generation === "number" ? String(record.generation) : "";
      const stateVersion = typeof record.state_version === "number" ? String(record.state_version) : "";
      const initial = { expected_generation: generation, expected_state_version: stateVersion };

      if (allowedActions.includes("execute")) {
        const execPanel = el("section", undefined, "panel");
        execPanel.append(el("h2", "执行命令"));
        mountReviewedForm(
          execPanel, session, forms.execute,
          (values) => planExecuteSubmission(values, forms!.execute),
          (payload) => environmentsApi.execute(id, payload),
          (accepted) => {
            const status = el("p"); status.setAttribute("role", "status");
            execPanel.append(status);
            renderOperationState(status, classifyOutcome(accepted.outcome), accepted.operation.op_id);
            void pollOperation(status, id, accepted.operation.op_id);
          },
          initial,
        );
        panel.append(execPanel);
      }

      const lifecyclePanel = el("section", undefined, "panel");
      lifecyclePanel.append(el("h2", "生命周期操作"));
      for (const [action, descriptor] of Object.entries(forms.lifecycle)) {
        if (!allowedActions.includes(action as EnvironmentAction)) continue;
        const box = el("div", undefined, "panel");
        box.append(el("h3", LIFECYCLE_LABELS[action] ?? action));
        const lifecycleDescriptor: LifecycleFormDescriptor = {
          revision: descriptor.revision,
          action: action as LifecycleFormDescriptor["action"],
          destructive: descriptor.destructive,
          impact: descriptor.impact,
        };
        const submit = (payload: Record<string, unknown>): Promise<EnvironmentAccepted> => {
          switch (action) {
            case "save": return environmentsApi.save(id, payload);
            case "save_then_release": return environmentsApi.release(id, payload);
            case "resume_current": return environmentsApi.resume(id, payload);
            default: return environmentsApi.delete(id, payload);
          }
        };
        mountReviewedForm(
          box, session, descriptor,
          (values) => planLifecycleSubmission(values, lifecycleDescriptor),
          submit,
          (accepted) => {
            const status = el("p"); status.setAttribute("role", "status");
            box.append(status);
            renderOperationState(status, classifyOutcome(accepted.outcome), accepted.operation.op_id);
            void pollOperation(status, id, accepted.operation.op_id).then(() =>
              renderEnvironmentDetail(root, session, id));
          },
          initial,
        );
        lifecyclePanel.append(box);
      }
      if (allowedActions.some((action) => action !== "execute")) {
        panel.append(lifecyclePanel);
      } else if (allowedActions.length === 0) {
        panel.append(el("p", "当前状态没有可用的变更操作。", "muted"));
      }
    }

    const historyPanel = el("section", undefined, "panel");
    historyPanel.append(el("h2", "执行历史"));
    try {
      const history = await environmentsApi.executions(id);
      const projected = projectExecutionRows({ executions: history.executions });
      if (!projected.ok) throw new ApiFailure(503, projected.code);
      const table = el("table");
      const head = el("tr");
      for (const title of ["执行", "操作", "状态", "证据"]) head.append(el("th", title));
      const thead = el("thead"); thead.append(head);
      const tbody = el("tbody");
      const executionDetail = el("section", undefined, "panel");
      for (const row of projected.rows) {
        const tr = el("tr");
        const evidenceAction = el("td");
        const evidenceButton = el("button", "结果 / 日志"); evidenceButton.className = "secondary";
        evidenceButton.addEventListener("click", () => {
          void renderExecutionEvidence(executionDetail, id, row.id);
        });
        evidenceAction.append(evidenceButton);
        tr.append(el("td", row.id), el("td", row.operationId), el("td", row.view.label), evidenceAction);
        tbody.append(tr);
      }
      if (!projected.rows.length) {
        const tr = el("tr"), cell = el("td", "没有返回记录"); cell.colSpan = 4; tr.append(cell); tbody.append(tr);
      }
      table.append(thead, tbody);
      const historyTableWrap = el("div", undefined, "table-wrap");
      historyTableWrap.append(table);
      historyPanel.append(historyTableWrap, executionDetail);
      if (selection.executionId) {
        // Resolve the exact deep-linked execution through the tenant-bound
        // detail API; it may be older than the currently projected list page.
        await renderExecutionEvidence(executionDetail, id, selection.executionId);
      }
    } catch (error) {
      historyPanel.append(el("p", failureText("执行历史读取", error), "error"));
    }
    panel.append(historyPanel);
  } catch (error) {
    showError(panel, error instanceof ApiFailure
      ? `无法读取环境详情（${error.code}）。`
      : "环境详情读取失败。");
  }
}

/** Read-only build detail target used by legacy deep-link aliases. */
export async function renderBuildDetail(root: HTMLElement, buildId: string): Promise<void> {
  const id = envIdOf(buildId);
  root.replaceChildren();
  if (id === null) {
    showError(root, "构建 ID 无效；请从构建历史进入。");
    return;
  }
  root.append(el("h1", `构建详情 ${id}`));
  const back = el("button", "返回环境列表");
  back.className = "secondary";
  back.addEventListener("click", () => {
    window.history.pushState(null, "", "/environments");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  root.append(back);
  const panel = el("section", undefined, "panel");
  root.append(panel);
  try {
    const status = await environmentsApi.buildStatus(id);
    if (!status || !status.operation || status.operation.build_id !== id ||
        typeof status.operation.phase !== "string") {
      throw new ApiFailure(503, "object_mismatch");
    }
    const view = classifyBuildPhase(status.operation.phase);
    panel.append(
      el("h2", `构建 ${id}`),
      el("p", view.label, `status-${view.tone}`),
      el("p", `请求 ${status.operation.request_id}；源 ${status.operation.source_id}；平台 ${status.operation.platform}`, "muted"),
      el("p", `观测于 ${status.observedAt}`, "muted"),
    );
    if (status.operation.error) panel.append(el("p", status.operation.error, "error"));
    const evidenceRefs = status.private_evidence == null
      ? []
      : [...status.private_evidence.log_refs,
        ...(status.private_evidence.evidence_ref == null ? [] : [status.private_evidence.evidence_ref])];
    if (evidenceRefs.length > 0) {
      panel.append(el("p", `持久证据引用（不可 URL 化）：${evidenceRefs.join("；")}`, "muted"));
    }
    const readyRevision = readyRevisionForBuild(status);
    if (readyRevision !== null) {
      panel.append(el("p", `运行时修订 ${readyRevision} 已明确 READY；创建环境仍需再次预览并由服务端检查。`, "status-good"));
    } else if (status.operation.phase === "PUBLISHED") {
      panel.append(el("p", "构建已发布，但 READY 修订详情不可用；不能据此创建环境。", "warn"));
    }
  } catch (error) {
    showError(panel, failureText("构建详情读取", error));
  }
}
