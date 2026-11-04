/**
 * SEP04-D (#731) — diagnostics reports screen (browser module).
 * Read-only report catalogue + single-report detail. Names and content are
 * rendered exclusively via textContent into a <pre> — there is no HTML sink,
 * so report bytes can never become markup. The browser never selects report
 * paths outside the server-pinned directory: the server rejects traversal
 * names and this client only requests names the server itself listed.
 */
import { ApiFailure, requestJson } from "../../api.js";

export interface ReportListFeed {
  ok: true;
  state: "complete" | "truncated" | "unavailable";
  reports: { name: string; summary: string }[];
  examined: number;
  reason: string | null;
  observedAt: string;
}
export interface ReportDetailFeed { ok: true; name: string; report: unknown; observedAt: string }

export interface ReportListView {
  stateLabel: string;
  rows: { name: string; summary: string }[];
  knownCount: number | null;
  examined: number;
  warning: string | null;
  observedAt: string;
}

export function projectReportListView(feed: ReportListFeed): ReportListView {
  return {
    stateLabel: feed.state === "complete" ? "完整"
      : feed.state === "truncated" ? "不完整（部分报告未检查）" : "不可用（未知）",
    rows: feed.reports.map((r) => ({ name: r.name, summary: r.summary })),
    knownCount: feed.state === "complete" ? feed.reports.length : null,
    examined: feed.examined,
    warning: feed.state === "complete" ? null
      : `报告读取${feed.state === "truncated" ? "不完整" : "不可用"}：${feed.reason ?? "读取不完整"}；显示的报告仅为已验证的部分结果。`,
    observedAt: feed.observedAt,
  };
}

/** JSON.stringify is display-only here; output lands in a textContent <pre>. */
export function formatReportDetail(report: unknown): string {
  try {
    return JSON.stringify(report, null, 2) ?? "";
  } catch {
    return "（报告内容无法序列化展示）";
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text; // never interpolate server data into HTML
  if (className) node.className = className;
  return node;
}

export async function renderReportsScreen(container: HTMLElement): Promise<void> {
  container.replaceChildren(el("p", "正在读取权威状态…", "muted"));
  let feed: ReportListFeed;
  try {
    feed = await requestJson<ReportListFeed>("/api/v2/admin/integrations/reports");
  } catch (error) {
    container.replaceChildren(el("p", error instanceof ApiFailure
      ? `无法读取报告列表（${error.code}）。不能将未知当作零或成功。`
      : "与管理 API 的连接不可用；请检查部署与网络。", "error"));
    return;
  }
  const view = projectReportListView(feed);
  const panel = el("section", undefined, "panel");
  panel.append(el("h1", "诊断报告"),
    el("p", `检查状态：${view.stateLabel}；观测于 ${view.observedAt}`, "muted"));
  if (view.warning) panel.append(el("p", view.warning, "error"));
  const list = el("ul");
  for (const row of view.rows) {
    const item = el("li");
    const open = el("button", row.name);
    open.className = "secondary";
    open.addEventListener("click", () => { void renderReportDetail(panel, row.name); });
    item.append(open, el("span", ` — ${row.summary === "" ? "未知" : row.summary}`));
    list.append(item);
  }
  if (!view.rows.length) {
    list.append(el("li", view.knownCount === null
      ? "报告目录状态未知；不显示假空列表。"
      : "目录完整且为空。"));
  }
  panel.append(list);
  container.replaceChildren(panel);
}

export async function renderReportDetail(container: HTMLElement, name: string): Promise<void> {
  container.append(el("p", `正在读取 ${name} …`, "muted"));
  let feed: ReportDetailFeed;
  try {
    feed = await requestJson<ReportDetailFeed>(
      "/api/v2/admin/integrations/reports/" + encodeURIComponent(name).replace(/\./g, "%2E"));
  } catch (error) {
    container.append(el("p", error instanceof ApiFailure
      ? `无法读取报告（${error.code}）。`
      : "与管理 API 的连接不可用；请检查部署与网络。", "error"));
    return;
  }
  const detail = el("section", undefined, "panel");
  detail.append(el("h2", feed.name), el("p", `观测于 ${feed.observedAt}`, "muted"),
    el("pre", formatReportDetail(feed.report)));
  container.append(detail);
}
