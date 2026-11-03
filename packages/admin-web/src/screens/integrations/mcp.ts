/**
 * SEP04-D (#731) — MCP integrations screen (browser module).
 * Read-only: capability/status comes ONLY from the admin JSON API, which in
 * turn reads only the authoritative registered MCP source. Unknown /
 * unavailable states are rendered as exactly that — never as healthy or as
 * an empty/zero tool catalogue.
 */
import { ApiFailure, requestJson } from "../../api.js";

export interface McpToolWire { name: string; description?: string }
export interface McpFeed {
  ok: true;
  state: "ready" | "unknown" | "unavailable";
  source: string | null;
  observedAt: string;
  healthy: boolean | null;
  tools: McpToolWire[] | null;
  reason?: string | null;
}

export interface McpView {
  state: "ready" | "unknown" | "unavailable";
  headline: string;
  healthyLabel: string;
  toolNames: string[];
  /** false when the authoritative source could not confirm the catalogue. */
  toolsKnown: boolean;
  source: string | null;
  observedAt: string | null;
}

/**
 * Pure projection: UNKNOWN/UNAVAILABLE feeds can never produce a "healthy"
 * headline, and an unknown tool catalogue renders as unknown — not as zero.
 */
export function projectMcpView(feed: McpFeed): McpView {
  const state = feed.state;
  const healthyLabel = state !== "ready"
    ? "未知"
    : feed.healthy === true ? "健康" : feed.healthy === false ? "不可用" : "未知";
  return {
    state,
    headline: state === "ready" ? "MCP 能力（权威来源）"
      : state === "unknown" ? "MCP 状态未知（未注册权威来源）"
      : "MCP 状态不可用",
    healthyLabel,
    toolNames: feed.tools === null ? [] : feed.tools.map((t) => t.name),
    toolsKnown: feed.tools !== null,
    source: feed.source,
    observedAt: state === "ready" ? feed.observedAt : null,
  };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text; // never interpolate server data into HTML
  if (className) node.className = className;
  return node;
}

export async function renderMcpScreen(container: HTMLElement): Promise<void> {
  container.replaceChildren(el("p", "正在读取权威状态…", "muted"));
  let feed: McpFeed;
  try {
    feed = await requestJson<McpFeed>("/api/v2/admin/integrations/mcp");
  } catch (error) {
    container.replaceChildren(el("p", error instanceof ApiFailure
      ? `无法读取 MCP 状态（${error.code}）。不能将未知当作健康或零。`
      : "与管理 API 的连接不可用；请检查部署与网络。", "error"));
    return;
  }
  const view = projectMcpView(feed);
  const panel = el("section", undefined, "panel");
  panel.append(el("h1", "MCP 能力 / 状态"));
  panel.append(el("p", view.headline, "muted"));
  const cards = el("div", undefined, "cards");
  cards.append(
    el("div", undefined, "card"),
    el("div", undefined, "card"),
    el("div", undefined, "card"),
  );
  const cardEls = Array.from(cards.children) as HTMLElement[];
  cardEls[0]!.append(el("span", "健康状态", "muted"), el("p", view.healthyLabel, "metric"));
  cardEls[1]!.append(el("span", "工具目录", "muted"),
    el("p", view.toolsKnown ? String(view.toolNames.length) : "未知", "metric"));
  cardEls[2]!.append(el("span", "权威来源", "muted"),
    el("p", view.source ?? "未知", "metric"));
  panel.append(cards);
  panel.append(el("p", view.observedAt ? `观测于 ${view.observedAt}` : "无新鲜时间戳；状态不能当作当前事实。", "muted"));
  if (view.toolsKnown) {
    const list = el("ul");
    for (const name of view.toolNames) list.append(el("li", name));
    if (!view.toolNames.length) list.append(el("li", "权威来源确认当前没有注册工具。"));
    panel.append(list);
  } else {
    panel.append(el("p", "工具目录未知：未注册权威 MCP 来源或来源不可用；不会将其显示为零。", "muted"));
  }
  container.replaceChildren(panel);
}
