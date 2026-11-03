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
import type { EnvironmentAccepted } from "../client/mod.js";
import {
  classifyEnvironmentState,
  classifyOutcome,
  projectEnvironmentRows,
  projectExecutionRows,
} from "../projection/mod.js";
import type { OperationView } from "../projection/mod.js";
import { planCreateSubmission, planExecuteSubmission, planLifecycleSubmission } from "../plans/mod.js";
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
function mountReviewedForm(
  host: HTMLElement,
  session: ScreenSession,
  descriptor: FormDescriptor,
  plan: (values: Readonly<Record<string, string>>) =>
    | { ok: true; payload: Record<string, unknown>; review: { label: string; value: string }[] }
    | { ok: false; code: string; field?: string },
  submit: (payload: Record<string, unknown>) => Promise<EnvironmentAccepted>,
  onAccepted: (accepted: EnvironmentAccepted) => void,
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
  });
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

function envIdOf(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;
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

/** Environment list screen: truthful rows + schema-driven create form. */
export async function renderEnvironmentsScreen(root: HTMLElement, session: ScreenSession): Promise<void> {
  root.replaceChildren(el("h1", "环境管理"));
  root.append(el("p", "状态来自 API002 权威投影；创建与生命周期操作均为异步受理，受理不等于完成。", "muted"));
  const panel = el("section");
  root.append(panel);
  let forms: { create: FormDescriptor; lifecycle: Record<string, FormDescriptor> } | null = null;
  try {
    const schemaFeed = await environmentsApi.schema();
    forms = schemaFeed.forms as { create: FormDescriptor; lifecycle: Record<string, FormDescriptor> };
  } catch {
    forms = null;
  }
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
  if (session.principal.role === "viewer") {
    root.append(el("p", "当前角色为只读，不能创建或变更环境。", "muted"));
    return;
  }
  if (!forms) {
    root.append(el("p", "表单 schema 不可用；不能安全渲染创建表单。", "error"));
    return;
  }
  const createPanel = el("section", undefined, "panel");
  createPanel.append(el("h2", "创建环境"));
  mountReviewedForm(
    createPanel, session, forms.create,
    (values) => planCreateSubmission(values, forms!.create),
    (payload) => environmentsApi.create(payload),
    (accepted) => {
      const status = el("p"); status.setAttribute("role", "status");
      renderOperationState(status, classifyOutcome(accepted.outcome), accepted.operation.op_id);
      createPanel.append(status);
      void pollOperation(status, accepted.operation.env_id, accepted.operation.op_id).then(() => {
        void renderEnvironmentsScreen(root, session);
      });
    },
  );
  root.append(createPanel);
}

/** Environment detail screen: state, lifecycle forms, execute form, executions. */
export async function renderEnvironmentDetail(
  root: HTMLElement,
  session: ScreenSession,
  envId: string,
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
    const card = el("div", undefined, "card");
    card.append(el("span", "状态", "muted"), el("p", state.label, "metric"));
    const card2 = el("div", undefined, "card");
    card2.append(el("span", "代 / 状态版本", "muted"),
      el("p", `${String(record.generation ?? "未知")} / ${String(record.state_version ?? "未知")}`, "metric"));
    const cardsRow = el("div", undefined, "cards");
    cardsRow.append(card, card2);
    panel.replaceChildren(el("p", `观测于 ${feed.observedAt}`, "muted"), cardsRow);
    panel.append(el("p", `状态读取时间 ${feed.observedAt}；忙碌状态下不应发起新的执行。`, "muted"));

    if (session.principal.role === "viewer") {
      panel.append(el("p", "当前角色为只读。", "muted"));
    } else if (state.busy) {
      panel.append(el("p", "环境正处于迁移状态；请等待终态后再操作。", "muted"));
    } else if (forms) {
      const generation = typeof record.generation === "number" ? String(record.generation) : "";
      const stateVersion = typeof record.state_version === "number" ? String(record.state_version) : "";
      const initial = { expected_generation: generation, expected_state_version: stateVersion };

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
      );
      panel.append(execPanel);

      const lifecyclePanel = el("section", undefined, "panel");
      lifecyclePanel.append(el("h2", "生命周期操作"));
      for (const [action, descriptor] of Object.entries(forms.lifecycle)) {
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
        );
        lifecyclePanel.append(box);
      }
      panel.append(lifecyclePanel);
    }

    const historyPanel = el("section", undefined, "panel");
    historyPanel.append(el("h2", "执行历史"));
    try {
      const history = await environmentsApi.executions(id);
      const projected = projectExecutionRows({ executions: history.executions });
      if (!projected.ok) throw new ApiFailure(503, projected.code);
      const table = el("table");
      const head = el("tr");
      for (const title of ["执行", "操作", "状态"]) head.append(el("th", title));
      const thead = el("thead"); thead.append(head);
      const tbody = el("tbody");
      for (const row of projected.rows) {
        const tr = el("tr");
        tr.append(el("td", row.id), el("td", row.operationId), el("td", row.view.label));
        tbody.append(tr);
      }
      if (!projected.rows.length) {
        const tr = el("tr"), cell = el("td", "没有返回记录"); cell.colSpan = 3; tr.append(cell); tbody.append(tr);
      }
      table.append(thead, tbody);
      historyPanel.append(table);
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
