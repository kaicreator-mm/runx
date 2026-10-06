/**
 * UX002 Execution / History pages (#130): environment command execution form,
 * running/finished execution view (stdout/stderr escaped AND bounded with a
 * visible truncation marker, exit/result), execution history with
 * owner/generation/incarnation/op/gate diagnostics + revision digest.
 *
 * UI truth kernels (bound EXECUTION_CONTRACT §1, pack v0.4-UX002-fcd7eb4f-E1):
 * - UX002-K1: every rendered execution fact derives from the LAST POLLED
 *   API002 response. Submit acceptance renders only accepted/running
 *   (POST acceptance is structurally never terminal); terminal only via
 *   outcome.terminal === true; AMBIGUOUS renders as ambiguous/uncertain and
 *   is NEVER resolved client-side. No inference from elapsed time,
 *   timeout_seconds expiry or absence of error.
 * - UX002-K2: every API-derived string passes esc/escAttr at every
 *   interpolation; control characters are neutralized before escape; output
 *   rendering is capped by the declared presentation budget
 *   (OUTPUT_ENTRY_BUDGET_PER_STREAM entries + OUTPUT_LINE_CHAR_BUDGET chars
 *   per line) with a visible truncation marker naming the budget whenever
 *   hit — the page never claims completeness beyond the bound (binding Q2-A:
 *   the bound is presentation-owned; S0 has no server-side truncation field).
 * - UX002-K3: viewer role gets NO execute control (render-time DOM absence,
 *   not hiding); history/logs stay readable (requireViewer routes); history
 *   is tenant-scoped by construction (foreign envId renders plain not-found
 *   with zero foreign facts — the server decides).
 *
 * Stale/rejected truth (binding Q3-A): "current output" binds EXCLUSIVELY to
 * the execution whose owner_id/generation matches the current environment
 * detail view; every history row renders its own owner/generation/
 * incarnation labels so an older-generation row can never be mistaken for
 * current output. S0 has NO "rejected" execution status — the UI never
 * fabricates one.
 *
 * Transient evidence (binding Q4): the logs family is the ONLY output
 * channel this module consumes; no transient-evidence/signed_url surface is
 * fetched, rendered or persisted anywhere.
 *
 * Data path (inherited UX001 Q1-A): every read/mutation goes through
 * ctx.api(...) — the real API002 route stack via app.inject with the page
 * request's forwarded session (+ _csrf on mutations). No domain import.
 */
import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  APPLICATION_API_CONTRACT_VERSION,
  WORKSPACE_ROOT,
  admitApplicationEnvironmentOperation,
} from "@ecf/contracts";
import type {
  ApplicationEnvironmentView,
  ApplicationOperationPollResponse,
  EnvironmentExecution,
  RuntimeRevisionRecord,
} from "@ecf/contracts";
import { esc, escAttr, refreshButton } from "../pages.ts";
import type { UiAuth, UiModule, UiPageContext, UiApiResponse, UiTypedError } from "./menu.ts";
import { uiTypedError } from "./menu.ts";

// ---------------------------------------------------------------------------
// Presentation budget (binding Q2-A: presentation-owned; value is F2, the
// presence of the marker when hit is frozen). Named in every truncation
// marker so the page never claims completeness beyond the bound.
// ---------------------------------------------------------------------------

/** Max rendered log entries per stream (stdout / stderr independently). */
export const OUTPUT_ENTRY_BUDGET_PER_STREAM = 200;
/** Max rendered characters per output line; longer lines are cut + marked. */
export const OUTPUT_LINE_CHAR_BUDGET = 2000;
/** argv token inputs rendered in the execute form (one field per token). */
export const ARGV_INPUT_ROWS = 6;
/** env key/value rows rendered in the execute form. */
export const ENV_INPUT_ROWS = 3;

const EXEC_STATUS_LABEL: Record<string, string> = {
  ACCEPTED: "已受理",
  STARTED: "运行中",
  TERMINAL: "已结束",
  AMBIGUOUS: "结果不确定",
};

const OUTCOME_LABEL: Record<string, string> = {
  accepted: "已受理",
  running: "运行中",
  succeeded: "已成功",
  failed: "已失败",
  ambiguous: "结果不确定",
};

const SIDE_EFFECT_LABEL: Record<string, string> = {
  none: "无副作用（none）",
  idempotent: "幂等（idempotent）",
  external: "外部副作用（external）",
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

function canMutate(role: string): boolean {
  return role === "operator" || role === "admin";
}

/** Typed error region; conflict-class errors get a distinct presentation
 *  class from operation_failure/unavailable (UX002-N1). */
function typedErrorHtml(error: UiTypedError): string {
  const label = ERROR_LABEL[error.code] ?? error.code;
  const errorClass = error.code === "conflict" ? "conflict" : "failure";
  return `<div class="flash err" data-error-code="${escAttr(error.code)}" data-error-class="${escAttr(errorClass)}"><b>${esc(label)}</b>（${escAttr(error.code)}）：${esc(error.message)}</div>`;
}

/**
 * Neutralize C0/C1/DEL control characters for display (UX002-K2 / N4):
 * everything except \t and \n becomes U+FFFD (line splitting already
 * happened server-side; a stray \r is a control character, not a line break
 * the UI should honor), so ANSI CSI sequences and C0/C1 controls are
 * visible-as-text but inert. esc() afterwards handles the HTML-escape
 * boundary; the combination can never produce live markup.
 */
export function neutralizeControlChars(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "\uFFFD");
}

/** The mandatory escape path for ALL output text: neutralize + esc. */
function escapeOutputText(text: string): string {
  return esc(neutralizeControlChars(text));
}

/** Non-idle execution display (P0: one command at a time — UX002-N1). */
function isExecutionNonIdle(execution: Pick<EnvironmentExecution, "status">): boolean {
  return execution.status !== "TERMINAL";
}

function execStatusPill(status: string): string {
  return `<span class="pill ${escAttr(status)}" data-execution-status="${escAttr(status)}">${esc(EXEC_STATUS_LABEL[status] ?? status)}</span>`;
}

// ---------------------------------------------------------------------------
// Bounded output rendering (UX002-K2 bound half; N4/N4b).
// ---------------------------------------------------------------------------

interface StreamRender {
  stream: "stdout" | "stderr";
  lines: string[];
  truncated: boolean;
  total: number;
}

function renderStream(entries: { stream: string; text: string }[], stream: "stdout" | "stderr"): StreamRender {
  const of = entries.filter((entry) => entry.stream === stream);
  const capped = of.slice(0, OUTPUT_ENTRY_BUDGET_PER_STREAM);
  const lines = capped.map((entry) => {
    const neutralized = neutralizeControlChars(entry.text);
    if (neutralized.length <= OUTPUT_LINE_CHAR_BUDGET) return escapeOutputText(entry.text);
    return `${escapeOutputText(neutralized.slice(0, OUTPUT_LINE_CHAR_BUDGET))}<span class="muted" data-line-truncated>…（本行已按 ${OUTPUT_LINE_CHAR_BUDGET} 字符截断）</span>`;
  });
  return { stream, lines, truncated: of.length > capped.length, total: of.length };
}

function truncationMarker(stream: StreamRender): string {
  if (!stream.truncated) return "";
  return `<div class="flash" data-truncation-marker data-stream="${escAttr(stream.stream)}" data-budget-per-stream="${OUTPUT_ENTRY_BUDGET_PER_STREAM}" data-budget-line-chars="${OUTPUT_LINE_CHAR_BUDGET}" data-total-entries="${escAttr(String(stream.total))}"><b>输出已按展示预算截断（${esc(stream.stream)}）</b>：每流最多显示前 ${OUTPUT_ENTRY_BUDGET_PER_STREAM} 行（该流实际 ${stream.total} 行），每行最多 ${OUTPUT_LINE_CHAR_BUDGET} 字符。此处不是完整输出；完整输出请通过 API 日志通道获取。</div>`;
}

function renderOutputLane(logs: { entries: { stream: string; text: string }[] }): string {
  const streams = (["stdout", "stderr"] as const).map((stream) => renderStream(logs.entries, stream));
  const sections = streams
    .map((stream) => {
      if (stream.total === 0) {
        return `<div class="lane" data-output-stream="${escAttr(stream.stream)}" data-entry-count="0"><h4>${esc(stream.stream === "stdout" ? "标准输出（stdout）" : "标准错误（stderr）")}</h4><p class="muted">（该流暂无输出）</p></div>`;
      }
      return `${truncationMarker(stream)}<div class="lane" data-output-stream="${escAttr(stream.stream)}" data-entry-count="${escAttr(String(stream.lines.length))}"><h4>${esc(stream.stream === "stdout" ? "标准输出（stdout）" : "标准错误（stderr）")}<span class="muted">（展示 ${stream.lines.length} / 共 ${stream.total} 行）</span></h4><pre class="mono">${stream.lines.join("\n")}</pre></div>`;
    })
    .join("");
  return `<div class="lane" data-output-region><h3>输出（stdout / stderr，已转义并按预算截断）</h3>${sections}<p class="muted">输出条目来自 GET /api/v1/environments/:envId/executions/:executionId/logs（entries[].stream/text）；展示预算为页面常量（每流 ${OUTPUT_ENTRY_BUDGET_PER_STREAM} 行、每行 ${OUTPUT_LINE_CHAR_BUDGET} 字符）——S0 日志响应本身不携带截断信号，超出预算的部分仅在此处截断显示。</p></div>`;
}

// ---------------------------------------------------------------------------
// Spec echo (immutable argv/env/workdir/side_effects round-trip).
// ---------------------------------------------------------------------------

function renderSpecEcho(spec: EnvironmentExecution["spec"]): string {
  const argvTokens = spec.command
    .map((token, index) => `<span class="pill mono" data-argv-token data-argv-index="${escAttr(String(index))}">${esc(token)}</span>`)
    .join(" ");
  const envRows = Object.entries(spec.env)
    .map(([key, value]) => `<tr data-env-entry><td class="mono">${esc(key)}</td><td class="mono">${esc(value)}</td></tr>`)
    .join("");
  const envTable = envRows !== "" ? `<table><thead><tr><th>变量</th><th>值</th></tr></thead><tbody>${envRows}</tbody></table>` : `<p class="muted">（无环境变量）</p>`;
  const workdir = spec.workdir == null || spec.workdir === ""
    ? `<span data-workdir-value data-workdir-default="true">（默认：工作区根目录 ${esc(WORKSPACE_ROOT)}）</span>`
    : `<span class="mono" data-workdir-value data-workdir-default="false">${esc(spec.workdir)}</span>（${esc(WORKSPACE_ROOT)} 下的相对路径）`;
  return `<div class="lane" data-spec-echo>
<h3>执行规格（不可变回显，来自执行记录 spec）</h3>
<table>
<tr><td>命令（argv 分词显示）</td><td data-argv-split>${argvTokens}</td></tr>
<tr><td>超时（timeout_seconds）</td><td class="mono" data-timeout-seconds>${esc(String(spec.timeout_seconds))}</td></tr>
<tr><td>副作用（side_effects）</td><td data-side-effects>${esc(SIDE_EFFECT_LABEL[spec.side_effects] ?? spec.side_effects)}</td></tr>
<tr><td>工作目录（workdir）</td><td>${workdir}</td></tr>
</table>
<h4>环境变量（${Object.keys(spec.env).length} 项）</h4>
${envTable}
</div>`;
}

// ---------------------------------------------------------------------------
// Diagnostics (owner/generation/incarnation/op/gate + revision digest).
// ---------------------------------------------------------------------------

function renderExecutionDiagnostics(execution: EnvironmentExecution, revision: RuntimeRevisionRecord | null, revisionVisible: boolean): string {
  return `<div class="lane" data-execution-diagnostics>
<h3>诊断（来自执行记录 / 修订详情）</h3>
<table>
<tr><td>执行 ID</td><td class="mono" data-diag-execution-id>${esc(execution.execution_id)}</td></tr>
<tr><td>占用者（owner_id）</td><td class="mono" data-diag-owner-id>${esc(execution.owner_id)}</td></tr>
<tr><td>代（generation）</td><td class="mono" data-diag-generation>${esc(String(execution.generation))}</td></tr>
<tr><td>代理化身（agent_incarnation_id）</td><td class="mono" data-diag-incarnation>${esc(execution.agent_incarnation_id)}</td></tr>
<tr><td>操作（op_id）</td><td class="mono" data-diag-op-id>${esc(execution.op_id)}</td></tr>
<tr><td>网络门（gate_id）</td><td class="mono" data-diag-gate-id>${esc(execution.gate_id ?? "—")}</td></tr>
<tr><td>运行时修订摘要</td><td class="mono" data-diag-revision-digest>${revision != null ? `${esc(String(revision.repository ?? ""))}@${esc(String(revision.manifest_digest ?? ""))}` : revisionVisible ? "（修订详情不可用）" : "（修订不可见）"}</td></tr>
</table>
</div>`;
}

// ---------------------------------------------------------------------------
// Execution view (result route + logs route; the terminal truth).
// ---------------------------------------------------------------------------

export interface ExecutionViewInput {
  execution: EnvironmentExecution;
  outcome: ApplicationOperationPollResponse["outcome"];
  logs: { entries: { stream: string; text: string }[] } | null;
  logsError: UiTypedError | null;
  revision: RuntimeRevisionRecord | null;
  revisionVisible: boolean;
  /** Current environment detail view (owner/generation binding; Q3). */
  current: { generation: number; ownerId: string | null } | null;
}

/** Result lane: status from outcome.state + execution.status, terminal only
 *  via outcome.terminal, ambiguous rendered as ambiguous (UX002-K1/F1). */
function renderResultLane(input: ExecutionViewInput): { html: string; nonterminal: boolean } {
  const { execution, outcome } = input;
  const result = execution.result as { exitCode?: unknown } | null | undefined;
  const exitCode = result != null && typeof result.exitCode === "number" ? result.exitCode : null;
  let statusHtml: string;
  if (outcome.terminal && outcome.state === "succeeded") {
    statusHtml = `<div class="flash ok" data-terminal="true"><b>终态：已成功</b>（权威轮询 outcome.terminal=true）${exitCode != null ? `，退出码 <span class="mono" data-exit-code="${escAttr(String(exitCode))}">${esc(String(exitCode))}</span>` : ""}</div>`;
  } else if (outcome.terminal && outcome.state === "failed") {
    const error = outcome.error;
    statusHtml = `<div class="flash err" data-terminal="true" data-error-code="operation_failure"><b>终态：已失败</b>${exitCode != null ? `，退出码 <span class="mono" data-exit-code="${escAttr(String(exitCode))}">${esc(String(exitCode))}</span>` : ""}${error != null ? `：<span data-error-message>${esc(error.message)}</span>` : ""}</div>`;
  } else if (!outcome.terminal && outcome.state === "ambiguous") {
    statusHtml = `<div class="flash err" data-ambiguous-marker data-error-code="ambiguous"><b>结果不确定（ambiguous）</b>：执行结果未获权威确认——本页只显示权威轮询事实，绝不将其显示为成功或失败；不会显示退出码。轮询可在页面节奏继续，但绝不会在客户端“解决”不确定。</div>`;
  } else {
    statusHtml = `<div class="flash" data-progress-marker><b>执行进行中（${esc(OUTCOME_LABEL[outcome.state] ?? outcome.state)}）</b>：以上为受理/运行中的权威状态；未到终态前本页不会显示任何成功/失败结论或退出码。页面自动轮询刷新。</div>`;
  }
  const isCurrent = input.current != null
    && input.current.ownerId === execution.owner_id
    && input.current.generation === execution.generation;
  const binding = input.current != null
    ? isCurrent
      ? `<p data-current-binding="true">该执行的占用者/代（owner/generation）与环境当前占用一致——其输出可作为当前输出解读。</p>`
      : `<p data-current-binding="false">该执行为<b>历史代</b>（owner/generation 与环境当前占用不同）——其输出<b>不是当前输出</b>，仅作为带各自代号标签的历史记录展示。</p>`
    : "";
  const html = `<div class="lane" data-execution-view data-execution-id="${escAttr(execution.execution_id)}" data-execution-status="${escAttr(execution.status)}" data-outcome-state="${escAttr(outcome.state)}" data-terminal="${escAttr(String(outcome.terminal))}" data-current-binding="${escAttr(String(input.current != null ? isCurrent : false))}">
<h3>执行 ${esc(execution.execution_id)} ${execStatusPill(execution.status)} <span class="pill ${escAttr(outcome.state)}" data-outcome-state-pill>${esc(OUTCOME_LABEL[outcome.state] ?? outcome.state)}</span></h3>
${statusHtml}
${binding}
</div>`;
  return { html, nonterminal: !outcome.terminal && outcome.state !== "ambiguous" };
}

/** Render the execution view body (exported for direct-construction
 *  adversarial tests; the route handler drives the real API). */
export function renderExecutionView(input: ExecutionViewInput): { html: string; nonterminal: boolean } {
  const result = renderResultLane(input);
  const output = input.logs != null
    ? renderOutputLane(input.logs)
    : `<div class="lane" data-output-region data-output-unavailable>${input.logsError != null ? typedErrorHtml(input.logsError) : ""}<p class="muted">输出通道返回类型化错误——执行状态/退出码仍来自结果路由（GET .../executions/:executionId），本页不渲染任何推测输出。</p></div>`;
  const html = `${result.html}
${renderSpecEcho(input.execution.spec)}
${renderExecutionDiagnostics(input.execution, input.revision, input.revisionVisible)}
${output}
${refreshButton()}`;
  return { html, nonterminal: result.nonterminal };
}

// ---------------------------------------------------------------------------
// History page (list + execute form + optional ?op= acceptance progress).
// ---------------------------------------------------------------------------

const WORKDIR_DISCLOSURE = `<details class="workspace" data-workdir-disclosure open>
<summary>工作目录约定（Workspace Root 默认）</summary>
<div class="lane">
<p>工作目录留空表示在<b>工作区根目录</b> <code class="k mono" data-workspace-root-value>${esc(WORKSPACE_ROOT)}</code> 执行（默认）。非空值必须是 <code class="mono">${esc(WORKSPACE_ROOT)}</code> 下的<b>相对子路径</b>；绝对路径或包含 <code class="mono">..</code> 的值会被 Agent 以类型化错误拒绝（REFUSED_GATED_OCI_WORKDIR_ESCAPE）——表单不做客户端路径执行，服务端/Agent 判定并以原文显示其错误。</p>
</div>
</details>`;

interface ExecuteFormInput {
  view: ApplicationEnvironmentView;
  latestExecution: EnvironmentExecution | null;
  csrfFieldHtml: string;
  /** Re-fill from a rejected submit (user intent retention). */
  values: { command?: string[]; env?: Record<string, string>; timeout_seconds?: string; side_effects?: string; workdir?: string };
}

/** The execute form (operator+ only; K3 render-time omission for viewer).
 *  CAS fields auto-fill from the LAST POLLED detail response (Q1-iv). */
function renderExecuteForm(input: ExecuteFormInput): string {
  const env = input.view.environment;
  const values = input.values;
  const csrfFieldHtml = input.csrfFieldHtml;
  const command = (index: number): string => escAttr(values.command?.[index] ?? "");
  // Eligibility hint (presentation only): derived from the API state via the
  // exported pure helper — the server (API002) always decides.
  const admission = admitApplicationEnvironmentOperation(env, "EXECUTE", input.latestExecution ?? undefined);
  const hint = admission.admitted
    ? `<p class="muted" data-execute-hint data-admitted="true">资格提示：当前状态允许执行（仅提示，服务端判定）。</p>`
    : `<p class="muted" data-execute-hint data-admitted="false" data-deny-reason="${escAttr(admission.reason ?? "")}">资格提示：${esc(admission.reason ?? "当前状态不允许执行")}（仅提示；最终以服务端判定为准，仍可提交，服务端会以类型化错误回应）。</p>`;
  const commandRows = Array.from({ length: ARGV_INPUT_ROWS }, (_, index) =>
    `<div class="form-row"><label>argv 令牌 ${index + 1}${index === 0 ? "（至少 1 个，必填）" : ""}</label><input name="command_${index}" value="${command(index)}" class="mono" ${index === 0 ? "required" : ""} placeholder="${index === 0 ? "例如 echo" : "（留空忽略）"}"></div>`).join("");
  const envRows = Array.from({ length: ENV_INPUT_ROWS }, (_, index) => {
    const entries = Object.entries(values.env ?? {});
    const [key, value] = entries[index] ?? ["", ""];
    return `<div class="form-row"><label>环境变量 ${index + 1}（键）</label><input name="env_key_${index}" value="${escAttr(key)}" class="mono" placeholder="（留空忽略）"><label>值</label><input name="env_value_${index}" value="${escAttr(value)}" class="mono"></div>`;
  }).join("");
  return `${WORKDIR_DISCLOSURE}
<form method="post" action="/environments/${escAttr(env.env_id)}/execute" data-execute-form enctype="application/x-www-form-urlencoded">
${csrfFieldHtml}
<input type="hidden" name="expected_generation" value="${escAttr(String(env.generation))}" data-cas-generation>
<input type="hidden" name="expected_state_version" value="${escAttr(String(env.state_version))}" data-cas-state-version>
<div class="lane">
<h3>执行命令（argv 分词输入；提交后进入权威轮询，未到终态不显示成功）</h3>
${commandRows}
${hint}
</div>
<div class="lane">
<h3>执行参数</h3>
<div class="form-row"><label>超时秒数（timeout_seconds，必填，无默认）</label><input name="timeout_seconds" type="number" min="1" step="1" value="${escAttr(values.timeout_seconds ?? "")}" required placeholder="例如 60"></div>
<div class="form-row"><label>副作用（side_effects）</label><select name="side_effects">
${(["none", "idempotent", "external"] as const).map((option) => `<option value="${escAttr(option)}"${option === (values.side_effects ?? "none") ? " selected" : ""}>${esc(SIDE_EFFECT_LABEL[option])}</option>`).join("")}
</select></div>
<div class="form-row"><label>工作目录（workdir，留空 = 工作区根目录 ${esc(WORKSPACE_ROOT)}）</label><input name="workdir" value="${escAttr(values.workdir ?? "")}" class="mono" placeholder="留空 = ${escAttr(WORKSPACE_ROOT)}（默认）；仅相对子路径"></div>
${envRows}
<div class="form-row"><button type="submit">提交执行</button></div>
<p class="muted">expected_generation / expected_state_version 为隐藏 CAS 字段，自动取自最近一次环境详情读取（generation=${esc(String(env.generation))}，state_version=${esc(String(env.state_version))}）；若提交时状态已变化，服务端返回 409（CAS 过期），本页会用最新读取刷新后请你确认再重试——绝不会静默自动重提。</p>
</div>
</form>`;
}

/** Render the history table (exported for the Q3 direct-construction
 *  adversarial test: cross-generation binding the live API surfaces only
 *  through the full resume path). */
export function renderHistoryTable(executions: EnvironmentExecution[], current: { generation: number; ownerId: string | null } | null): string {
  const head = ["执行", "状态", "命令（argv）", "占用/代/化身", "操作", "当前输出绑定"].map((h) => `<th>${esc(h)}</th>`).join("");
  const rows = executions
    .map((execution) => {
      const isCurrent = current != null && current.ownerId === execution.owner_id && current.generation === execution.generation;
      const href = `/environments/${encodeURIComponent(execution.env_id)}/executions/${encodeURIComponent(execution.execution_id)}`;
      return `<tr data-exec-row data-execution-id="${escAttr(execution.execution_id)}" data-status="${escAttr(execution.status)}" data-owner-id="${escAttr(execution.owner_id)}" data-generation="${escAttr(String(execution.generation))}" data-incarnation="${escAttr(execution.agent_incarnation_id)}" data-op-id="${escAttr(execution.op_id)}" data-gate-id="${escAttr(execution.gate_id ?? "")}" data-current-binding="${escAttr(String(isCurrent))}">
<td><a href="${escAttr(href)}" class="mono">${esc(execution.execution_id)}</a></td>
<td>${execStatusPill(execution.status)}</td>
<td class="mono" data-argv-split>${execution.spec.command.map((token) => `<span class="pill mono" data-argv-token>${esc(token)}</span>`).join(" ")}</td>
<td class="mono"><span data-owner-label>${esc(execution.owner_id)}</span> · 代 <span data-generation-label>${esc(String(execution.generation))}</span> · <span data-incarnation-label>${esc(execution.agent_incarnation_id)}</span><br><span class="muted">op ${esc(execution.op_id)}${execution.gate_id != null ? ` · gate ${esc(execution.gate_id)}` : ""}</span></td>
<td class="mono"><a href="${escAttr(href)}">查看</a></td>
<td data-current-binding-cell>${isCurrent ? "当前代（与当前占用一致）" : "历史代（非当前输出）"}</td>
</tr>`;
    })
    .join("");
  const body = rows || `<tr><td colspan="6" class="muted">（暂无执行记录）</td></tr>`;
  return `<div class="table-wrap" data-execution-history><table>
<thead><tr>${head}</tr></thead>
<tbody>${body}</tbody>
</table></div>
<p class="muted">历史来自 GET /api/v1/environments/:envId/executions（租户内可见；每行含 owner/generation/化身/op/gate 诊断）。“当前输出绑定”表示该行的占用者/代与环境当前占用一致——历史代行仅作带标签的历史记录，绝不充当当前输出。</p>`;
}

/** Acceptance progress lane (?op=): renders ONLY the nested op poll route —
 *  a POST acceptance is never a success claim (UX002-K1 / DC-K1). */
function renderAcceptanceProgress(poll: ApplicationOperationPollResponse): { html: string; nonterminal: boolean } {
  const outcome = poll.outcome;
  const nonterminal = !outcome.terminal;
  let statusHtml: string;
  if (nonterminal && outcome.state === "ambiguous") {
    statusHtml = `<div class="flash err" data-ambiguous-marker data-error-code="ambiguous"><b>结果不确定（ambiguous）</b>：操作结果未获权威确认——不显示为成功或失败；轮询继续。</div>`;
  } else if (nonterminal) {
    statusHtml = `<div class="flash" data-progress-marker><b>操作进行中（${esc(OUTCOME_LABEL[outcome.state] ?? outcome.state)}）</b>：以上为受理/运行中的权威状态（GET .../operations/:opId）；未到终态前本页不会显示任何成功结论或退出码。页面自动轮询刷新。</div>`;
  } else if (outcome.state === "succeeded") {
    statusHtml = `<div class="flash ok" data-terminal="true"><b>终态：已成功</b>（权威轮询 outcome.terminal=true）——请查看对应执行记录的输出与退出码。</div>`;
  } else {
    const error = outcome.error;
    statusHtml = `<div class="flash err" data-terminal="true" data-error-code="operation_failure"><b>终态：已失败</b>${error != null ? `：<span data-error-message>${esc(error.message)}</span>` : ""}</div>`;
  }
  return {
    html: `<div class="lane" data-operation-progress data-op-id="${escAttr(poll.operation.op_id)}" data-outcome-state="${escAttr(outcome.state)}" data-terminal="${escAttr(String(outcome.terminal))}">
<h3>操作进度：执行 <span class="mono muted">${esc(poll.operation.op_id)}</span></h3>
${statusHtml}
<p>提交受理结果（ApplicationAcceptedOperation）在结构上不可能是终态；本页只依据权威轮询显示状态。</p>
</div>`,
    nonterminal,
  };
}

// ---------------------------------------------------------------------------
// Plain failure pages (zero fabricated facts).
// ---------------------------------------------------------------------------

function renderNotFound(): string {
  return `<h1>未找到</h1><p class="muted">请求的资源不可见或不存在。</p><a href="/executions">返回执行历史</a>`;
}

function renderApiFailure(error: UiTypedError): string {
  return `<h1>执行数据不可用</h1>${typedErrorHtml(error)}<p class="muted">以上为 API 返回的类型化错误原文；本页不渲染任何推测数据。${error.retryable ? "该错误可重试——稍后刷新页面。" : ""}</p>${refreshButton()}`;
}

// ---------------------------------------------------------------------------
// Route registration (S4 THIRD holder — through the UX001 ui/ seam only).
// ---------------------------------------------------------------------------

function formString(form: Record<string, unknown>, key: string): string {
  const value = form[key];
  return typeof value === "string" ? value : "";
}

/** Collect indexed form fields (command_N / env_key_N+env_value_N) in index
 *  order; blank command tokens are ignored (argv min-1 mirrored client-side
 *  and by S0 — an all-blank submit re-renders with a typed invalid error). */
function indexedStrings(form: Record<string, unknown>, prefix: string): string[] {
  const found: { index: number; value: string }[] = [];
  for (const [key, value] of Object.entries(form)) {
    if (!key.startsWith(prefix)) continue;
    const suffix = key.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    if (typeof value !== "string") continue;
    found.push({ index: Number(suffix), value });
  }
  found.sort((a, b) => a.index - b.index);
  return found.map((entry) => entry.value);
}

interface ParsedExecuteForm {
  command: string[];
  env: Record<string, string>;
  timeout_seconds: number;
  side_effects: "none" | "idempotent" | "external";
  workdir: string | null;
  expected_generation: number;
  expected_state_version: number;
}

function parseExecuteForm(form: Record<string, unknown>): { ok: true; value: ParsedExecuteForm } | { ok: false; error: UiTypedError; values: ExecuteFormInput["values"] } {
  const command = indexedStrings(form, "command_").map((token) => token.trim()).filter((token) => token !== "");
  const env: Record<string, string> = {};
  const keys = indexedStrings(form, "env_key_").map((key) => key.trim());
  const vals = indexedStrings(form, "env_value_");
  keys.forEach((key, index) => {
    if (key !== "") env[key] = vals[index] ?? "";
  });
  const timeoutRaw = formString(form, "timeout_seconds").trim();
  const sideEffectsRaw = formString(form, "side_effects");
  const workdirRaw = formString(form, "workdir").trim();
  const values: ExecuteFormInput["values"] = {
    command,
    env,
    timeout_seconds: timeoutRaw,
    side_effects: sideEffectsRaw,
    workdir: workdirRaw,
  };
  if (command.length < 1) {
    return { ok: false, error: { code: "invalid", message: "至少需要一个 argv 令牌（spec.command 最少 1 项）" }, values };
  }
  const timeout = Number(timeoutRaw);
  if (timeoutRaw === "" || !Number.isInteger(timeout) || timeout <= 0) {
    return { ok: false, error: { code: "invalid", message: "timeout_seconds 必填且为正整数（S0 无默认值）" }, values };
  }
  const sideEffects = sideEffectsRaw === "idempotent" || sideEffectsRaw === "external" ? sideEffectsRaw : "none";
  return {
    ok: true,
    value: {
      command,
      env,
      timeout_seconds: timeout,
      side_effects: sideEffects,
      workdir: workdirRaw === "" ? null : workdirRaw,
      expected_generation: Number(formString(form, "expected_generation")),
      expected_state_version: Number(formString(form, "expected_state_version")),
    },
  };
}

interface HistoryPageData {
  view: ApplicationEnvironmentView;
  executions: EnvironmentExecution[];
  poll?: ApplicationOperationPollResponse;
  revision: RuntimeRevisionRecord | null;
  revisionVisible: boolean;
}

async function fetchHistoryPageData(ctx: UiPageContext, auth: UiAuth, req: FastifyRequest, envId: string): Promise<{ status: number; error?: UiTypedError; data?: HistoryPageData }> {
  const call = ctx.api(auth, req);
  const detail = await call("GET", `/api/v1/environments/${encodeURIComponent(envId)}`);
  if (detail.status !== 200) {
    return { status: detail.status, error: uiTypedError(detail) ?? { code: "unavailable", message: "request could not be completed" } };
  }
  const view = (detail.body as { environment: ApplicationEnvironmentView }).environment;
  const history = await call("GET", `/api/v1/environments/${encodeURIComponent(envId)}/executions`);
  if (history.status !== 200) {
    return { status: history.status, error: uiTypedError(history) ?? { code: "unavailable", message: "request could not be completed" } };
  }
  const executions = (history.body as { executions?: EnvironmentExecution[] }).executions ?? [];
  const revisionRes = await call("GET", `/api/v1/runtime-revisions/${encodeURIComponent(view.environment.revision_id)}`);
  let revision: RuntimeRevisionRecord | null = null;
  if (revisionRes.status === 200) {
    revision = (revisionRes.body as { runtime_revision?: RuntimeRevisionRecord }).runtime_revision ?? null;
  }
  const query = (req.query ?? {}) as Record<string, unknown>;
  const opId = typeof query.op === "string" ? query.op : "";
  let poll: ApplicationOperationPollResponse | undefined;
  if (opId !== "") {
    const pollRes = await call("GET", `/api/v1/environments/${encodeURIComponent(envId)}/operations/${encodeURIComponent(opId)}`);
    if (pollRes.status === 200) poll = pollRes.body as ApplicationOperationPollResponse;
  }
  return { status: 200, data: { view, executions, poll, revision, revisionVisible: revisionRes.status !== 404 } };
}

/** Render the history page body (exported for the viewer-dom-absence
 *  direct-construction test across every environment state variant). */
export function renderHistoryBody(
  data: HistoryPageData,
  role: string,
  csrfFieldHtml: string,
  errorHtml: string,
  formValues: ExecuteFormInput["values"],
): { html: string; nonterminal: boolean } {
  const env = data.view.environment;
  const current = data.view.owner != null
    ? { generation: env.generation, ownerId: data.view.owner.owner_id }
    : { generation: env.generation, ownerId: null };
  const latest = data.executions[0] ?? null;
  const nonIdle = data.executions.filter(isExecutionNonIdle);
  const oneRunning = nonIdle.length > 0
    ? `<div class="flash" data-one-running-execution data-nonidle-count="${escAttr(String(nonIdle.length))}"><b>有一条执行尚未结束</b>（P0：一次仅一条命令）：${nonIdle.map((execution) => `<span class="mono">${esc(execution.execution_id)}</span>（${esc(EXEC_STATUS_LABEL[execution.status] ?? execution.status)}）`).join("、")}。此时新的执行提交会被服务端以类型化冲突拒绝。</div>`
    : "";
  const executeForm = !canMutate(role)
    ? `<div class="flash" data-viewer-no-mutation><b>只读视图</b>：执行命令需要 operator 及以上角色；当前角色不渲染任何执行入口。</div>`
    : renderExecuteForm({ view: data.view, latestExecution: latest, csrfFieldHtml, values: formValues });
  const revisionDiag = `<div class="lane" data-revision-digest><h3>运行时修订（环境当前修订）</h3><p class="mono">${data.revision != null ? `${esc(String(data.revision.repository ?? ""))}@${esc(String(data.revision.manifest_digest ?? ""))}` : data.revisionVisible ? "（修订详情不可用）" : "（修订不可见）"}</p><p class="muted">修订摘要来自 GET /api/v1/runtime-revisions/:revisionId；执行诊断中的修订即环境创建时绑定的修订。</p></div>`;
  const progress = data.poll != null ? renderAcceptanceProgress(data.poll) : undefined;
  const html = `${errorHtml}
${progress != null ? progress.html : ""}
${oneRunning}
${executeForm}
${revisionDiag}
${renderHistoryTable(data.executions, current)}
${refreshButton()}`;
  return { html, nonterminal: progress?.nonterminal ?? false };
}

export function registerExecutionPages(ctx: UiPageContext): void {
  const { app, page, requireRole, api, csrfField } = ctx;

  // -- Picker: environments of the tenant, each linking to its executions ---
  app.get("/executions", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const res = await api(auth, req)("GET", "/api/v1/environments");
    if (res.status !== 200) {
      const error = uiTypedError(res) ?? { code: "unavailable", message: "request could not be completed" };
      return reply.type("text/html").send(page(auth, "执行历史", "executions", renderApiFailure(error)));
    }
    const views = (res.body as { environments?: ApplicationEnvironmentView[] }).environments ?? [];
    const rows = views
      .map(({ environment }) => `<tr data-env-row data-env-id="${escAttr(environment.env_id)}" data-state="${escAttr(environment.state)}">
<td><a href="/environments/${encodeURIComponent(environment.env_id)}/executions" class="mono">${esc(environment.env_id)}</a><div class="muted">${esc(environment.tenant)}</div></td>
<td><span class="pill ${escAttr(environment.state)}">${esc(environment.state)}</span></td>
<td><a href="/environments/${encodeURIComponent(environment.env_id)}/executions">查看执行历史</a></td>
</tr>`)
      .join("");
    const body = `<div class="table-wrap"><table>
<thead><tr><th>环境</th><th>状态</th><th></th></tr></thead>
<tbody>${rows || `<tr><td colspan="3" class="muted">（暂无环境）</td></tr>`}</tbody>
</table></div>
<p class="muted">执行历史按环境组织（租户内可见）。选择一个环境进入其执行表单与历史。</p>`;
    return reply.type("text/html").send(page(auth, "执行历史", "executions", body));
  });

  // -- History (+ execute form + ?op= acceptance progress) ------------------
  app.get("/environments/:envId/executions", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const envId = String((req.params as { envId?: unknown }).envId ?? "");
    const fetched = await fetchHistoryPageData(ctx, auth, req, envId);
    if (fetched.status === 404) {
      return reply.status(404).type("text/html").send(page(auth, "未找到", "executions", renderNotFound()));
    }
    if (fetched.status !== 200 || fetched.data == null) {
      const error = fetched.error ?? { code: "unavailable", message: "request could not be completed" };
      return reply.type("text/html").send(page(auth, "执行历史", "executions", renderApiFailure(error)));
    }
    const { html, nonterminal } = renderHistoryBody(fetched.data, auth.user.role, csrfField(auth), "", {});
    return reply.type("text/html").send(page(auth, `执行历史 ${envId}`, "executions", html, nonterminal));
  });

  // -- Execute submit (thin controller over the API002 execute route) ------
  app.post("/environments/:envId/execute", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const envId = String((req.params as { envId?: unknown }).envId ?? "");
    const form = (req.body ?? {}) as Record<string, unknown>;
    const parsed = parseExecuteForm(form);
    const call = ctx.api(auth, req);
    const rerenderWithError = async (error: UiTypedError, values: ExecuteFormInput["values"], casReread: boolean) => {
      const fetched = await fetchHistoryPageData(ctx, auth, req, envId);
      if (fetched.status !== 200 || fetched.data == null) {
        return reply.type("text/html").send(page(auth, "执行历史", "executions", renderApiFailure(fetched.error ?? error)));
      }
      const casNote = casReread
        ? `<div class="flash" data-cas-reread><b>状态已变化（CAS 过期）</b>：表单的 expected_generation / expected_state_version 已用最新环境详情读取刷新（generation=${esc(String(fetched.data.view.environment.generation))}，state_version=${esc(String(fetched.data.view.environment.state_version))}）。请核对后重新提交——本页不会静默自动重提。</div>`
        : "";
      const { html, nonterminal } = renderHistoryBody(fetched.data, auth.user.role, ctx.csrfField(auth), `${casNote}${typedErrorHtml(error)}`, values);
      return reply.type("text/html").send(page(auth, `执行历史 ${envId}`, "executions", html, nonterminal));
    };

    if (!parsed.ok) {
      return rerenderWithError(parsed.error, parsed.values, false);
    }
    const res = await call("POST", `/api/v1/environments/${encodeURIComponent(envId)}/execute`, {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      env_id: envId,
      idempotency_key: `ui-exec-${randomUUID()}`,
      expected_generation: parsed.value.expected_generation,
      expected_state_version: parsed.value.expected_state_version,
      spec: {
        command: parsed.value.command,
        timeout_seconds: parsed.value.timeout_seconds,
        side_effects: parsed.value.side_effects,
        env: parsed.value.env,
        workdir: parsed.value.workdir,
      },
    });
    if (res.status === 200) {
      const operation = (res.body as { operation?: { op_id?: unknown } }).operation;
      const opId = operation != null && typeof operation.op_id === "string" ? operation.op_id : "";
      // The accepted operation is the acceptance render source (never the
      // POST body as success); redirect to the history page with ?op= which
      // polls the nested op route until terminal/ambiguous.
      return reply.redirect(`/environments/${encodeURIComponent(envId)}/executions${opId ? `?op=${encodeURIComponent(opId)}` : ""}`);
    }
    const error = uiTypedError(res) ?? { code: "unavailable", message: "request could not be completed" };
    // 409 CAS-stale: re-read affordance (fresh detail re-fills the CAS
    // fields) — NEVER a silent auto-resubmit (binding Q1-iv / FAILURE_MATRIX).
    const casReread = res.status === 409 && /stale/i.test(error.message);
    const retained: ExecuteFormInput["values"] = {
      command: parsed.value.command,
      env: parsed.value.env,
      timeout_seconds: String(parsed.value.timeout_seconds),
      side_effects: parsed.value.side_effects,
      workdir: parsed.value.workdir ?? "",
    };
    return rerenderWithError(error, retained, casReread);
  });

  // -- Execution view (result + logs; the terminal truth) -------------------
  app.get("/environments/:envId/executions/:executionId", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const params = req.params as { envId?: unknown; executionId?: unknown };
    const envId = String(params.envId ?? "");
    const executionId = String(params.executionId ?? "");
    const call = ctx.api(auth, req);
    const result = await call("GET", `/api/v1/environments/${encodeURIComponent(envId)}/executions/${encodeURIComponent(executionId)}`);
    if (result.status === 404) {
      return reply.status(404).type("text/html").send(page(auth, "未找到", "executions", renderNotFound()));
    }
    if (result.status !== 200) {
      const error = uiTypedError(result) ?? { code: "unavailable", message: "request could not be completed" };
      return reply.type("text/html").send(page(auth, "执行", "executions", renderApiFailure(error)));
    }
    const body = result.body as { execution: EnvironmentExecution; outcome: ApplicationOperationPollResponse["outcome"] };
    // Q3 current-owner/generation binding: the environment detail decides
    // whether this execution is the current generation's output.
    const detail = await call("GET", `/api/v1/environments/${encodeURIComponent(envId)}`);
    let current: { generation: number; ownerId: string | null } | null = null;
    let revision: RuntimeRevisionRecord | null = null;
    let revisionVisible = false;
    if (detail.status === 200) {
      const view = (detail.body as { environment: ApplicationEnvironmentView }).environment;
      current = { generation: view.environment.generation, ownerId: view.owner?.owner_id ?? null };
      const revisionRes = await call("GET", `/api/v1/runtime-revisions/${encodeURIComponent(view.environment.revision_id)}`);
      revisionVisible = revisionRes.status !== 404;
      if (revisionRes.status === 200) {
        revision = (revisionRes.body as { runtime_revision?: RuntimeRevisionRecord }).runtime_revision ?? null;
      }
    }
    // Logs family is the ONLY output channel (Q4); typed 503 renders
    // truthfully in the output region while status/exit still show from the
    // result route (FAILURE_MATRIX log rows).
    const logsRes = await call("GET", `/api/v1/environments/${encodeURIComponent(envId)}/executions/${encodeURIComponent(executionId)}/logs`);
    let logs: { entries: { stream: string; text: string }[] } | null = null;
    let logsError: UiTypedError | null = null;
    if (logsRes.status === 200) {
      const body = logsRes.body as { entries?: { stream: string; text: string }[] } | null;
      logs = { entries: body?.entries ?? [] };
    } else {
      logsError = uiTypedError(logsRes) ?? { code: "unavailable", message: "request could not be completed" };
    }
    const { html, nonterminal } = renderExecutionView({
      execution: body.execution,
      outcome: body.outcome,
      logs,
      logsError,
      revision,
      revisionVisible,
      current,
    });
    // Poll-stop predicate (K1): auto-refresh while nonterminal AND not the
    // stable ambiguous truth; ambiguous is rendered as-is, never resolved.
    return reply.type("text/html").send(page(auth, `执行 ${executionId}`, "executions", html, nonterminal));
  });
}

/** UX002 UI module: the S4 third holder's pages + nav (see ui/menu.ts). */
export function executionUiModule(): UiModule {
  return {
    id: "ux002-executions",
    nav: [{ href: "/executions", label: "执行历史", key: "executions" }],
    register(ctx) {
      registerExecutionPages(ctx);
    },
  };
}
