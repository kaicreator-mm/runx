/**
 * SEP04-D (#731) — verification reports screen (browser module).
 * Read-only list of verification reports with provenance and freshness.
 * truncated/unavailable scan states are shown as exactly that — never as an
 * empty "all green" list.
 */
import { ApiFailure, requestJson } from "../../api.js";

export interface VerificationFeed {
  ok: true;
  state: "complete" | "truncated" | "unavailable";
  results: { name: string; verification: string }[];
  examined: number;
  reason: string | null;
  observedAt: string;
}

export interface VerificationView {
  stateLabel: string;
  results: { name: string; verification: string }[];
  /** null when the scan was not complete — an unknown count is not zero. */
  knownCount: number | null;
  examined: number;
  warning: string | null;
  observedAt: string;
}

export function projectVerificationView(feed: VerificationFeed): VerificationView {
  return {
    stateLabel: feed.state === "complete" ? "完整"
      : feed.state === "truncated" ? "不完整（部分报告未检查）" : "不可用（未知）",
    results: feed.results.map((r) => ({ name: r.name, verification: r.verification })),
    knownCount: feed.state === "complete" ? feed.results.length : null,
    examined: feed.examined,
    warning: feed.state === "complete" ? null
      : `报告检查${feed.state === "truncated" ? "不完整" : "不可用"}：${feed.reason ?? "读取不完整"}；显示的内容仅为已验证的部分结果。`,
    observedAt: feed.observedAt,
  };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text; // never interpolate server data into HTML
  if (className) node.className = className;
  return node;
}

function table(columns: readonly string[], rows: readonly (readonly string[])[]): HTMLElement {
  const wrap = el("div", undefined, "table-wrap"), tbl = el("table");
  const head = el("tr");
  for (const title of columns) head.append(el("th", title));
  const thead = el("thead"); thead.append(head);
  const tbody = el("tbody");
  for (const values of rows) {
    const row = el("tr");
    for (const value of values) row.append(el("td", value));
    tbody.append(row);
  }
  if (!rows.length) {
    const row = el("tr"), cell = el("td", "没有返回记录");
    cell.colSpan = columns.length; row.append(cell); tbody.append(row);
  }
  tbl.append(thead, tbody); wrap.append(tbl);
  return wrap;
}

export async function renderVerificationScreen(container: HTMLElement): Promise<void> {
  container.replaceChildren(el("p", "正在读取权威状态…", "muted"));
  let feed: VerificationFeed;
  try {
    feed = await requestJson<VerificationFeed>("/api/v2/admin/integrations/verification");
  } catch (error) {
    container.replaceChildren(el("p", error instanceof ApiFailure
      ? `无法读取验证报告（${error.code}）。不能将未知当作零或成功。`
      : "与管理 API 的连接不可用；请检查部署与网络。", "error"));
    return;
  }
  const view = projectVerificationView(feed);
  const panel = el("section", undefined, "panel");
  panel.append(el("h1", "验证报告"),
    el("p", `检查状态：${view.stateLabel}；已检查 ${String(view.examined)} 个目录项。观测于 ${view.observedAt}`, "muted"));
  if (view.warning) panel.append(el("p", view.warning, "error"));
  panel.append(el("p", view.knownCount === null
    ? "报告总数未知（检查不完整）；此处不显示假计数。"
    : `验证报告 ${String(view.knownCount)} 份。`, "muted"));
  panel.append(table(["文件", "验证结论"],
    view.results.map((r) => [r.name, r.verification === "" ? "未知" : r.verification])));
  container.replaceChildren(panel);
}
