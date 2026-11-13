/**
 * pages.ts — SEP05 (#732) cutover compatibility layer.
 *
 * The old server-rendered Admin UI (layout chrome, NAV_GROUPS, page
 * templates) was REMOVED in the atomic single-UI cutover: no route may
 * serve these pages anymore and the Admin-Web SPA is the only browser
 * presentation. What remains here are the pure, non-presentational string
 * utilities (escaping, time formatting, pagination) that the preserved
 * route registrars and the CQ05 read-renderer oracles still use, plus
 * inert minimal stubs for the former HTML fragment builders so out-of-write-
 * set owners (auth-policy page403, inert CQ05 renderers) keep compiling.
 * The stubs render NO product UI — a bare escaped document/fragment only.
 */

/** HTML-escape a value for text nodes. */
export function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** HTML-escape a value for double-quoted attribute contexts. */
export function escAttr(value: unknown): string {
  return esc(value);
}

/** Former page chrome options; only title is still consumed (error docs). */
export interface PageOptions {
  title: string;
  user?: { username: string; role: string };
  active?: string;
  autoRefreshSeconds?: number;
  /** Former runtime nav entries — inert in the single-UI composition. */
  extraNav?: readonly { href: string; label: string; key: string }[];
}

/** Format an ISO timestamp defensively (pure helper, kept verbatim). */
export function fmtTime(iso: unknown): string {
  if (typeof iso !== "string" || iso.length === 0) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  return new Date(t).toLocaleString("zh-CN", { hour12: false });
}

/**
 * NON-PRESENTATIONAL stub replacing the former full SSR layout. The old
 * nav/chrome/CSS is gone; this renders only a minimal escaped error-style
 * document for the few preserved owners that must return an HTML string
 * (auth-policy 403). It is never a routable product page.
 */
export function layout(opts: PageOptions, body: string): string {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${esc(opts.title)}</title></head><body><main>${body}</main></body></html>`;
}

/** Inert stub: the old status pill markup is not product UI anymore. */
export function pill(value: unknown): string {
  return `<span>${esc(value)}</span>`;
}

/** Inert stub for one-line flash markup. */
export function flash(kind: "ok" | "err", message: string | undefined | null): string {
  return `<p data-flash="${kind}">${esc(message ?? "")}</p>`;
}

/** Inert stub for a table fragment (CQ05 oracles assert its escaping). */
export function table(headers: string[], rows: string[][], emptyLabel = "暂无数据"): string {
  const head = headers.map((h) => `<th>${esc(h)}</th>`).join("");
  const body = rows.length === 0
    ? `<tr><td colspan="${headers.length}">${esc(emptyLabel)}</td></tr>`
    : rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/** Inert stub for a metric card fragment. */
export function card(label: string, value: unknown, sub = ""): string {
  return `<section><span>${esc(label)}</span><p>${esc(value)}</p>${sub ? `<small>${esc(sub)}</small>` : ""}</section>`;
}

/** Inert stub for a pager fragment. */
export function pager(baseUrl: string, page: number, pageSize: number, total: number): string {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return `<nav data-pager="${esc(baseUrl)}" data-page="${page}" data-pages="${pages}"></nav>`;
}

/** Pure pagination helper (kept verbatim — used by preserved code and tests). */
export function paginate<T>(rows: T[], page: unknown, pageSize: number): { slice: T[]; page: number; total: number } {
  const total = rows.length;
  const maxPage = Math.max(1, Math.ceil(total / pageSize));
  const parsed = typeof page === "string" || typeof page === "number" ? Math.floor(Number(page)) : NaN;
  const current = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), maxPage) : 1;
  return { slice: rows.slice((current - 1) * pageSize, current * pageSize), page: current, total };
}

/** Inert stub replacing the former auto-refresh button. */
export function refreshButton(label = "⟳ 刷新"): string {
  return `<span data-refresh>${esc(label)}</span>`;
}
