/**
 * Server-rendered HTML for the admin backend. Plain template literals + a tiny
 * layout shell; progressive enhancement via a small vanilla JS refresh snippet.
 * No build step, no framework (matches the repo's native-TS philosophy).
 */
import { ADMIN_SHELL_CSS } from "./ui-v2/shell/styles.ts";
import { DYNAMIC_FORM_CLIENT_JS, DYNAMIC_FORM_CSS } from "./ui-v2/forms/render.ts";

export function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function escAttr(value: unknown): string {
  return esc(value);
}

export interface PageOptions {
  title: string;
  user?: { username: string; role: string };
  active?: string;
  autoRefreshSeconds?: number;
  /** Runtime-dependent nav entries (local nodes / selftest, dev mode only). */
  extraNav?: { href: string; label: string; key: string }[];
}

interface NavItem { href: string; label: string; key: string }
/** Sub-destination without a dedicated SSR route yet: honest placeholder, never a dead href. */
interface NavPending { label: string; note: string }
/** Second-level sub-destination (e.g. 资源 → 计算/存储/网络). */
interface NavSection { head: string; items: (NavItem | NavPending)[] }
type NavEntry = NavItem | NavPending | NavSection;

/**
 * ⑤ Grouped navigation — frozen v0.5.1 six-menu IA (PRODUCT-FREEZE-v0.5.1 §3,
 * L2 R1 §10 route matrix): 概览 / 负载 / 资源 / 环境 / 集成 / 设置.
 * Old roots 计算/网络/存储/应用/配置 are gone as top-level groups; 计算/存储/网络
 * survive only as second-level subheads under 资源, 网关 under 网络.
 * Placeholder entries (网关 / 依赖与缓存 / 接入) mark U-gated sub-views that
 * have no dedicated SSR route in the owning server — they render as non-link
 * spans, never as dead hrefs.
 */
const NAV_GROUPS: { group: string; entries: NavEntry[] }[] = [
  { group: "概览", entries: [{ href: "/", label: "平台总览", key: "dashboard" }] },
  { group: "负载", entries: [
    { href: "/jobs", label: "负载列表", key: "jobs" },
    { href: "/jobs/new", label: "创建负载", key: "jobs" },
    { href: "/executions", label: "执行记录", key: "executions" },
  ] },
  { group: "资源", entries: [
    { head: "计算", items: [
      { href: "/nodes", label: "节点", key: "nodes" },
      { href: "/leases", label: "云资源", key: "leases" },
      { href: "/images", label: "镜像", key: "images" },
      { href: "/market", label: "报价", key: "market" },
    ] },
    { head: "存储", items: [
      { href: "/storage", label: "产物与日志", key: "storage" },
    ] },
    { head: "网络", items: [
      { href: "/topo", label: "拓扑", key: "topo" },
      { href: "/network", label: "出口与链路", key: "network" },
      { label: "网关", note: "网关为网络子视图,独立视图尚未提供(U-gated)" },
    ] },
  ] },
  { group: "环境", entries: [
    { href: "/environments", label: "运行环境", key: "environments" },
    { label: "依赖与缓存", note: "依赖注册与缓存视图尚未提供(NOT_CONFIGURED,U-gated)" },
  ] },
  { group: "集成", entries: [
    { head: "接入", items: [
      { label: "云接入 / 固定池状态", note: "接入能力状态视图尚未提供(U-gated)" },
    ] },
    { head: "接出", items: [
      { href: "/woodpecker", label: "CI 集成", key: "woodpecker" },
    ] },
  ] },
  { group: "设置", entries: [
    { head: "系统配置", items: [
      { href: "/settings", label: "设置", key: "settings" },
    ] },
    { head: "用户与权限", items: [
      { href: "/users", label: "用户", key: "users" },
      { href: "/tokens", label: "API 令牌", key: "tokens" },
    ] },
    { head: "审计与诊断", items: [
      { href: "/audit", label: "审计", key: "audit" },
      { href: "/reports", label: "验证报告", key: "reports" },
    ] },
  ] },
];

/** Platform enums → human labels (the raw value still drives the CSS class). */
const STATE_LABEL: Record<string, string> = {
  Queued: "排队中", Placing: "调度中", Acquiring: "开通资源中", Preparing: "准备中",
  Running: "运行中", Collecting: "收集中", Completed: "已完成", Failed: "失败",
  Interrupted: "已中断", Cancelled: "已取消",
  Bound: "已绑定", Active: "使用中", Released: "已释放", Lost: "已丢失",
  online: "在线", offline: "离线", active: "启用中", disabled: "已禁用", revoked: "已吊销",
  pending: "等待中", success: "成功", failure: "失败", killed: "已终止",
  admin: "管理员", operator: "操作员", viewer: "观察者",
};

/** ISO timestamp → "MM-DD HH:mm:ss" (local-ish cut; empty → —). */
export function fmtTime(iso: unknown): string {
  const s = String(iso ?? "");
  return s ? s.replace("T", " ").slice(5, 19) : "—";
}

/**
 * Client-side interaction layer, injected into every layout() page. Plain
 * ES2020 vanilla JS (no build step, no framework). Conventions other server
 * code can rely on:
 *  - Auto-refresh: when layout() gets autoRefreshSeconds, <html data-autorefresh="N">
 *    marks it; the script polls location.href and swaps only <main> innerHTML
 *    (skipped while hidden / any element focused / fetch failed).
 *  - Danger confirm: any submit whose form contains button.danger, or whose form
 *    carries data-confirm ("text" = custom message), asks window.confirm first.
 *  - One-click copy: elements with data-copy copy their textContent on click
 *    (clipboard API, execCommand fallback) and flash a "已复制" title for 1.5s.
 *  - Input memory: inputs with data-remember persist their value to
 *    localStorage "remember:<name>" on submit and are refilled on load if empty.
 */
const CLIENT_JS = `<script>
(function () {
  "use strict";
  /* ---- 局部自动刷新:只替换 <main>,不整页 reload ---- */
  var interval = parseInt(document.documentElement.getAttribute("data-autorefresh") || "", 10) * 1000 || 0;
  var fetching = false;
  function openDetailsState(root) {
    var state = {};
    root.querySelectorAll("details[open]").forEach(function (d, i) {
      state[d.dataset.key || String(i)] = true;
    });
    return state;
  }
  function restoreOpenDetails(root, state) {
    var all = root.querySelectorAll("details");
    Object.keys(state).forEach(function (key) {
      var el = /^[0-9]+$/.test(key)
        ? all[Number(key)]
        : root.querySelector("details[data-key=\\"" + key.replace(/"/g, '') + "\\"]");
      if (el && !el.open) el.setAttribute("open", "");
    });
  }
  async function refreshPartial(force) {
    if (!force && (document.hidden || fetching)) return; // 后台标签页暂停;上一轮未结束则跳过
    var ae = document.activeElement;
    if (!force && ae && ae !== document.body && ae !== document.documentElement) return; // 任何元素持有焦点(含输入框)都跳过本轮
    fetching = true;
    try {
      var resp = await fetch(location.href);
      if (!resp.ok) return;
      var doc = new DOMParser().parseFromString(await resp.text(), "text/html");
      var fresh = doc.querySelector("main");
      var main = document.querySelector("main");
      if (!fresh || !main) return;
      var opened = openDetailsState(main);
      main.innerHTML = fresh.innerHTML; // 只换内容,滚动位置天然保留
      restoreOpenDetails(main, opened);
    } catch (_) {
      /* 网络或解析失败静默跳过,下一轮再试 */
    } finally {
      fetching = false;
    }
  }
  if (interval) setInterval(refreshPartial, interval);

  /* ---- 日志跟随:页面存在 #logs[data-follow] 时每 3 秒拉取最新内容 ----
     T06 F-G02 增量分页:容器带 data-last-seq 游标时,每轮只拉 after_seq=游标
     之后的有界一页并追加(传输量恒有界,不再整段历史重传/重渲);
     无游标的旧页面保持整段替换行为。仅贴底时拉取/追加,上滚暂停,
     重新滚到底即恢复并一次补齐。追加后 DOM 超过 MAX_DOM_LINES 时裁掉最旧的。 */
  var followBusy = false;
  var MAX_DOM_LINES = 4000;
  setInterval(async function () {
    if (document.hidden || followBusy) return;
    var logs = document.querySelector('#logs[data-follow]');
    if (!logs) return;
    var cursor = logs.getAttribute("data-last-seq");
    if (cursor == null) {
      // 旧版整段替换(无游标页面,行为不变)。
      var atBottom0 = logs.scrollTop + logs.clientHeight >= logs.scrollHeight - 30;
      followBusy = true;
      try {
        var resp0 = await fetch(location.href);
        if (!resp0.ok) return;
        var doc0 = new DOMParser().parseFromString(await resp0.text(), "text/html");
        var fresh0 = doc0.querySelector('#logs[data-follow]');
        logs = document.querySelector('#logs[data-follow]'); // 拉取期间 main 可能已被局部刷新替换,重新取
        if (!fresh0 || !logs) return;
        if (fresh0.innerHTML === logs.innerHTML) {
          if (atBottom0) logs.scrollTop = logs.scrollHeight;
          return;
        }
        if (!atBottom0) return; // 用户上滚中,暂停
        logs.innerHTML = fresh0.innerHTML;
        logs.scrollTop = logs.scrollHeight; // 保持贴底
      } catch (_) {
        /* 网络/解析失败静默跳过,下一轮再试 */
      } finally {
        followBusy = false;
      }
      return;
    }
    // 增量分支:只取游标之后的新行。
    var atBottom = logs.scrollTop + logs.clientHeight >= logs.scrollHeight - 30;
    if (!atBottom) return; // 上滚中暂停,游标保持不动,滚回底部后一次补齐
    followBusy = true;
    try {
      var url = new URL(location.href);
      if (cursor !== "") {
        url.searchParams.set("after_seq", cursor); // 真实游标:取 seq > cursor 的一页
      } else {
        url.searchParams.delete("after_seq"); // 空游标=从头取第一页(谓词是 seq > after_seq,字面 0 会漏掉 seq 0)
      }
      var resp = await fetch(url);
      if (!resp.ok) return;
      var doc = new DOMParser().parseFromString(await resp.text(), "text/html");
      var fresh = doc.querySelector('#logs[data-follow]');
      logs = document.querySelector('#logs[data-follow]'); // 拉取期间 main 可能已被局部刷新替换,重新取
      if (!fresh || !logs) return;
      var freshCursor = fresh.getAttribute("data-last-seq");
      if (freshCursor == null) return; // 服务端页面无游标:不追加,下一轮再试
      // 首批新行到达时移除「暂无输出」占位符(唯一非 DIV 子元素)。
      if (logs.children.length === 1 && logs.children[0].tagName !== "DIV") {
        logs.removeChild(logs.children[0]);
      }
      var added = 0;
      for (var i = 0; i < fresh.children.length; i++) {
        var node = fresh.children[i];
        if (node.tagName !== "DIV") continue; // 跳过「暂无输出」占位符
        logs.appendChild(document.importNode(node, true));
        added++;
      }
      if (added > 0) {
        logs.setAttribute("data-last-seq", freshCursor);
        while (logs.children.length > MAX_DOM_LINES) logs.removeChild(logs.firstElementChild);
        logs.scrollTop = logs.scrollHeight; // 保持贴底
      }
    } catch (_) {
      /* 网络/解析失败静默跳过,下一轮再试 */
    } finally {
      followBusy = false;
    }
  }, 3000);

  /* ---- 任务失败红点:每 60 秒查一次 /api/v1/summary,Failed>0 给「任务」导航加红点 ----
     红点挂在 header 导航上,局部自动刷新只替换 <main>,不受影响;401/网络失败静默跳过。 */
  async function refreshFailDot() {
    if (document.hidden) return;
    try {
      var resp = await fetch("/api/v1/summary");
      if (!resp.ok) return; // 未登录(401)/CP 故障(503)等静默跳过,保留现有红点
      var data = await resp.json();
      // F-A03: 未知形态的数据绝不能清空失败指示——只有真实收到的
      // well-formed 空结果才允许移除红点。
      if (!data || typeof data !== "object" || typeof data.jobs_total !== "number" ||
          !data.by_state || typeof data.by_state !== "object") return;
      var failed = data.by_state.Failed || 0;
      var link = document.querySelector('nav a.nav-item[href="/jobs"]');
      if (!link) return;
      var dot = link.querySelector("span.dot");
      if (failed > 0 && !dot) {
        var s = document.createElement("span");
        s.className = "dot";
        s.title = failed + " 个失败任务";
        link.appendChild(s);
      } else if (failed <= 0 && dot) {
        dot.remove();
      }
    } catch (_) {
      /* 网络/解析失败静默跳过,下一轮再试 */
    }
  }
  refreshFailDot();
  setInterval(refreshFailDot, 60000);

  /* ---- 危险操作确认 + 输入记忆(同一 submit 拦截) ---- */
  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    form.querySelectorAll("[data-remember]").forEach(function (el) {
      var key = el.name || el.id;
      if (!key) return;
      try { localStorage.setItem("remember:" + key, el.value); } catch (_) {}
    });
    if (form.querySelector("button.danger") || form.hasAttribute("data-confirm")) {
      var msg = form.getAttribute("data-confirm") || "该操作不可逆,确定执行?";
      if (!window.confirm(msg)) e.preventDefault();
    }
  });

  /* ---- 手工刷新:data-refresh 按钮立即触发一轮局部刷新（与自动刷新同一通道） ---- */
  document.addEventListener("click", function (e) {
    var el = e.target instanceof Element ? e.target.closest("[data-refresh]") : null;
    if (!el) return;
    el.setAttribute("disabled", "disabled");
    el.textContent = "刷新中…";
    // refreshPartial 在下方定义（同一 IIFE 作用域）；手动触发不受焦点/隐藏限制
    Promise.resolve(refreshPartial(true)).finally(function () {
      el.removeAttribute("disabled");
      el.textContent = el.dataset.label || "⟳ 刷新";
    });
  });

  /* ---- 一键复制:data-copy 元素点击复制 textContent ---- */
  function copyFallback(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }
  function copyHint(el) {
    var old = el.getAttribute("title");
    el.setAttribute("title", "已复制");
    setTimeout(function () {
      if (old === null) el.removeAttribute("title");
      else el.setAttribute("title", old);
    }, 1500);
  }
  document.addEventListener("click", function (e) {
    var t = e.target;
    var el = t instanceof Element ? t.closest("[data-copy]") : null;
    if (!el) return;
    var text = el.textContent || "";
    var p = navigator.clipboard && navigator.clipboard.writeText
      ? navigator.clipboard.writeText(text)
      : Promise.reject(new Error("clipboard unavailable"));
    p.then(
      function () { copyHint(el); },
      function () { if (copyFallback(text)) copyHint(el); }
    );
  });

  /* ---- 页面加载:回填记忆的输入值(仅当输入框为空) ---- */
  document.querySelectorAll("input[data-remember]").forEach(function (el) {
    var key = el.name || el.id;
    if (!key || el.value) return;
    try {
      var saved = localStorage.getItem("remember:" + key);
      if (saved) el.value = saved;
    } catch (_) {}
  });
})();
</script>`;

export function layout(opts: PageOptions, body: string): string {
  const isAuthPage = opts.title === "登录" || opts.title === "登录失败";
  const isLink = (e: NavEntry): e is NavItem => "href" in e;
  const isSection = (e: NavEntry): e is NavSection => "head" in e;
  const isPending = (e: NavEntry): e is NavPending => !isLink(e) && !isSection(e);
  const groupLinksForNav = (entries: NavEntry[]): NavItem[] =>
    entries.flatMap((e) => (isLink(e) ? [e] : isSection(e) ? e.items.filter(isLink) : []));
  /** All real links of a group, for active-state and extraNav dedupe. */
  const groupLinks = (entries: NavEntry[]): NavItem[] =>
    entries.flatMap((e) => (isLink(e) ? [e] : isSection(e) ? e.items.filter(isLink) : []));
  /** At most one link may claim current-page status for a shared domain key. */
  const preferredActive = NAV_GROUPS.flatMap((g) => groupLinksForNav(g.entries))
    .filter((entry) => entry.key === opts.active);
  const preferredHref = (preferredActive.find((entry) => entry.label === opts.title) ?? preferredActive[0])?.href;
  const navLink = (n: NavItem): string => {
    const active = opts.active === n.key && n.href === preferredHref;
    return `<a href="${n.href}" class="nav-item${active ? " active" : ""}"${active ? ' aria-current="page"' : ""}>${esc(n.label)}</a>`;
  };
  const navPending = (p: NavPending): string =>
    `<span class="nav-item nav-pending" title="${escAttr(p.note)}">${esc(p.label)}</span>`;
  const navEntry = (e: NavEntry): string =>
    isLink(e) ? navLink(e) : isPending(e) ? navPending(e) : `<span class="nav-subhead">${esc(e.head)}</span>${e.items.map(navEntry).join("")}`;
  const groupActive = (g: { group: string; entries: NavEntry[] }): boolean =>
    groupLinks(g.entries).some((l) => l.key === opts.active);
  const ownedHrefs = new Set(NAV_GROUPS.flatMap((g) => groupLinks(g.entries).map((l) => l.href)));
  const nav = [
    ...NAV_GROUPS.map((g) => {
      // The panel is an absolute overlay: opening the active group on load
      // would cover the page body, so it only gets an active marker.
      const active = groupActive(g) ? " active" : "";
      return `<details class="nav-menu${active}"${active ? " open" : ""}><summary class="nav-summary">${esc(g.group)}</summary><div class="nav-panel">${g.entries.map(navEntry).join("")}</div></details>`;
    }),
    // extraNav: seam/runtime entries whose href is already grouped render once
    // inside their group (same key drives active state); ungrouped entries
    // (dev selftest, future modules) keep appending flat as before.
    ...(opts.extraNav ?? []).filter((n) => !ownedHrefs.has(n.href)).map(navLink),
  ].join("");
  const currentGroup = NAV_GROUPS.find((group) => groupActive(group));
  const breadcrumbGroup = currentGroup?.group ?? "工作台";
  const currentLabel = currentGroup
    ? groupLinks(currentGroup.entries).find((link) => link.key === opts.active)?.label ?? opts.title
    : opts.title;
  const breadcrumbs = `<nav class="admin-breadcrumb" aria-label="面包屑">
    <a href="/">工作台</a><span class="separator" aria-hidden="true">/</span>
    <span>${esc(breadcrumbGroup)}</span><span class="separator" aria-hidden="true">/</span>
    <span aria-current="page">${esc(currentLabel)}</span>
  </nav>`;
  const autoRefresh =
    opts.autoRefreshSeconds != null ? ` data-autorefresh="${opts.autoRefreshSeconds}"` : "";
  return `<!doctype html>
<html lang="zh"${autoRefresh}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)} · ECF Admin</title>
<style>
  :root { --bg:#0f1420; --panel:#1a2233; --border:#2a3550; --text:#dce4f5; --muted:#8a96b3; --accent:#4f8cff; --ok:#3ecf8e; --warn:#ffb454; --bad:#ff6b6b; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.5 ui-sans-serif,system-ui,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--text); }
  header { display:flex; align-items:center; gap:16px; padding:10px 20px; background:var(--panel); border-bottom:1px solid var(--border); position:sticky; top:0; z-index:5; }
  header .brand { font-weight:700; letter-spacing:.5px; }
  header .brand span { color:var(--accent); }
  header nav { display:flex; gap:4px; flex-wrap:wrap; align-items:center; }
  .nav-item { color:var(--muted); text-decoration:none; padding:5px 10px; border-radius:6px; position:relative; }
  .nav-item:hover { color:var(--text); background:#232c42; }
  .nav-item.active { color:#fff; background:var(--accent); }
  /* ⑥ Six-menu SSR nav: native <details> disclosure, no JS required. */
  .nav-menu { position:relative; }
  .nav-summary { color:var(--muted); padding:5px 10px; border-radius:6px; cursor:pointer; user-select:none; list-style:none; }
  .nav-summary::-webkit-details-marker { display:none; }
  .nav-summary:hover { color:var(--text); background:#232c42; }
  .nav-menu[open] > .nav-summary { color:var(--text); background:#232c42; }
  .nav-menu.active > .nav-summary { color:#fff; box-shadow:inset 0 -2px 0 var(--accent); }
  .nav-panel { position:absolute; top:calc(100% + 6px); left:0; min-width:190px; display:flex; flex-direction:column; gap:2px; background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:8px; box-shadow:0 8px 24px rgba(0,0,0,.45); z-index:20; }
  .nav-panel .nav-item { display:block; white-space:nowrap; }
  .nav-subhead { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.5px; margin:6px 10px 2px; opacity:.75; user-select:none; }
  .nav-subhead:first-child { margin-top:0; }
  .nav-pending { opacity:.6; cursor:default; }
  .nav-pending:hover { background:none; color:var(--muted); }
  .lane { border:1px solid var(--border); border-radius:12px; padding:12px 14px; margin:10px 0; background:var(--panel); }
  .lane h3 { margin:0 0 8px; font-size:13px; color:var(--accent); }
  .lane .nodes { display:flex; gap:10px; flex-wrap:wrap; }
  .node { border:1px solid var(--border); background:#0b0f1a; border-radius:8px; padding:8px 12px; min-width:130px; }
  .node b { display:block; font-size:12.5px; }
  .node span { color:var(--muted); font-size:11.5px; }
  /* 任务失败红点:CLIENT_JS 轮询 /api/v1/summary 后插到「任务」链接右上角 */
  .nav-item .dot { position:absolute; top:2px; right:2px; width:6px; height:6px; border-radius:50%; background:var(--bad); }
  header form.search input { width:180px; border-radius:99px; padding:5px 12px; font-size:13px; transition:width .15s, border-color .15s; }
  header form.search input:focus { width:240px; border-color:var(--accent); outline:none; }
  header .who { margin-left:auto; color:var(--muted); font-size:13px; }
  header .who a { color:var(--muted); margin-left:10px; }
  main { padding:20px; max-width:1280px; margin:0 auto; }
  h1 { font-size:20px; margin:4px 0 16px; }
  h2 { font-size:16px; margin:22px 0 10px; color:var(--muted); }
  .cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:18px; }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:14px 16px; }
  .card .num { font-size:26px; font-weight:700; }
  .card .lbl { color:var(--muted); font-size:12px; margin-top:2px; }
  .table-wrap { overflow-x:auto; }
  table { width:100%; border-collapse:collapse; background:var(--panel); border:1px solid var(--border); border-radius:10px; overflow:hidden; }
  th, td { text-align:left; padding:8px 12px; border-bottom:1px solid var(--border); font-size:13px; vertical-align:top; }
  th { color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:.4px; }
  tr:last-child td { border-bottom:none; }
  tr:hover td { background:#202941; }
  a { color:var(--accent); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .pill { display:inline-block; padding:1px 9px; border-radius:99px; font-size:12px; border:1px solid var(--border); }
  .pill.Completed, .pill.Active, .pill.online, .pill.success, .pill.Running { color:var(--ok); border-color:var(--ok); }
  .pill.Failed, .pill.Lost, .pill.failure, .pill.offline { color:var(--bad); border-color:var(--bad); }
  .pill.Queued, .pill.Placing, .pill.Acquiring, .pill.Preparing, .pill.Bound, .pill.pending { color:var(--warn); border-color:var(--warn); }
  .pill.Cancelled, .pill.Released, .pill.killed { color:var(--muted); }
  .muted { color:var(--muted); }
  .mono { font-family:ui-monospace,Consolas,monospace; font-size:12.5px; }
  .logs { background:#0b0f1a; border:1px solid var(--border); border-radius:10px; padding:12px; font-family:ui-monospace,Consolas,monospace; font-size:12.5px; white-space:pre-wrap; max-height:480px; overflow:auto; }
  .logs .stderr { color:var(--warn); }
  .logs .system { color:var(--muted); }
  pre.evi { background:#0b0f1a; border:1px solid var(--border); border-radius:10px; padding:12px; font-size:12px; overflow:auto; max-height:420px; }
  form.inline { display:inline; }
  input, select, textarea { background:#0b0f1a; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font:inherit; }
  textarea { width:100%; font-family:ui-monospace,Consolas,monospace; font-size:12.5px; }
  button, .btn { background:var(--accent); color:#fff; border:none; border-radius:6px; padding:7px 14px; font:inherit; cursor:pointer; }
  button.danger { background:#a33; }
  button.ghost { background:transparent; border:1px solid var(--border); color:var(--text); }
  .form-row { display:flex; gap:10px; align-items:center; margin:8px 0; flex-wrap:wrap; }
  .flash { padding:10px 14px; border-radius:8px; margin-bottom:14px; border:1px solid var(--border); }
  .flash.ok { color:var(--ok); border-color:var(--ok); }
  .flash.err { color:var(--bad); border-color:var(--bad); }
  .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:16px; }
  @media (max-width:900px){ .grid2 { grid-template-columns:1fr; } }
  /* 窄屏(含 390px 手机):主导航整行横向滚动,菜单面板改为文档流内展开 */
  @media (max-width:640px){
    header { flex-wrap:wrap; padding:8px 12px; gap:8px; }
    header nav { order:3; width:100%; flex-wrap:nowrap; overflow-x:auto; }
    .nav-panel { position:static; box-shadow:none; margin:4px 0 8px; min-width:0; }
    .nav-panel .nav-item { white-space:normal; }
    main { padding:12px; }
  }
  code.k { background:#0b0f1a; padding:1px 6px; border-radius:4px; border:1px solid var(--border); }
  .pager { display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin:12px 0; }
  .pager .pg { padding:3px 10px; border:1px solid var(--border); border-radius:6px; color:var(--muted); text-decoration:none; font-size:12.5px; }
  .pager a.pg:hover { color:var(--text); border-color:var(--accent); }
  .pager .pg.cur { color:#fff; background:var(--accent); border-color:var(--accent); }
  details { border:1px solid var(--border); border-radius:10px; padding:10px 14px; background:var(--panel); margin:12px 0; }
  details summary { cursor:pointer; color:var(--muted); user-select:none; }
  [data-copy] { cursor:pointer; }
  [data-copy]:hover { text-decoration:underline dashed; }
  .actions { display:flex; gap:10px; margin:0 0 16px; flex-wrap:wrap; }
  /* 任务详情状态时间线：圆点 + 连线；done/current 绿，fail 红，其余灰 */
  .steps { display:flex; align-items:center; flex-wrap:wrap; margin:0 0 14px; }
  .step { display:flex; align-items:center; color:var(--muted); font-size:12.5px; white-space:nowrap; }
  .step::before { content:""; width:9px; height:9px; border-radius:50%; background:var(--border); margin-right:6px; flex:none; }
  .step:not(:last-child)::after { content:""; width:24px; height:1px; background:var(--border); margin:0 10px; }
  .step.done, .step.current { color:var(--text); }
  .step.done::before, .step.current::before { background:var(--ok); }
  .step.current { font-weight:600; }
  .step.fail { color:var(--bad); font-weight:600; }
  .step.fail::before { background:var(--bad); }
  ${ADMIN_SHELL_CSS}
  ${DYNAMIC_FORM_CSS}
</style>
</head>
<body class="admin-v2${isAuthPage ? " admin-auth" : ""}">
<a href="#main-content" class="skip-to-content">跳转到主内容</a>
<div class="admin-shell">
<header class="admin-topbar">
  <div class="brand"><span class="brand-mark" aria-hidden="true">R</span>runx <small>管理控制台</small></div>
  ${isAuthPage ? "" : `<form class="search" action="/search" method="get" role="search"><input name="q" placeholder="搜索任务、实例、租约或镜像" aria-label="全局搜索"></form>`}
  <div class="who">${opts.user ? `<a href="/account">${esc(opts.user.username)}</a> <span class="muted">(${esc(opts.user.role)})</span> <a href="/logout" onclick="event.preventDefault();document.getElementById('lo').submit()">退出</a><form id="lo" method="post" action="/logout" style="display:none"></form>` : ""}</div>
</header>
<aside class="admin-sidebar" aria-label="功能导航">
  ${isAuthPage ? "" : `<div class="sidebar-title">资源与工作负载</div><nav aria-label="主导航">${nav}</nav>`}
</aside>
<main id="main-content" class="admin-content" tabindex="-1">
${isAuthPage ? "" : breadcrumbs}
${body}
</main>
</div>
${CLIENT_JS}
${DYNAMIC_FORM_CLIENT_JS}
</body>
</html>`;
}

export function pill(value: unknown): string {
  const v = String(value ?? "");
  const label = STATE_LABEL[v] ?? v;
  return `<span class="pill ${escAttr(v)}">${esc(label)}</span>`;
}

export function flash(kind: "ok" | "err", message: string | undefined | null): string {
  if (!message) return "";
  return `<div class="flash ${kind}">${esc(message)}</div>`;
}

export function table(headers: string[], rows: string[][], emptyLabel = "暂无数据"): string {
  const head = headers.map((h) => `<th>${esc(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("");
  const tbl = `<table><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${headers.length}" class="muted">（${esc(emptyLabel)}）</td></tr>`}</tbody></table>`;
  // 横向滚动包裹层:窄屏下表格出横向滚动条而不是撑破布局
  return `<div class="table-wrap">${tbl}</div>`;
}

export function card(label: string, value: unknown, sub = ""): string {
  return `<div class="card"><div class="num">${esc(value)}</div><div class="lbl">${esc(label)}${sub ? ` · ${esc(sub)}` : ""}</div></div>`;
}

/**
 * Pagination footer for server-rendered tables. Keeps existing query params
 * (err/ok/state filters), renders « 上一步 1 … n n+1 … total 下一步 ».
 */
export function pager(baseUrl: string, page: number, pageSize: number, total: number): string {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages <= 1) return "";
  const keep = (p: number): string => {
    const [path, qs] = baseUrl.split("?");
    const params = new URLSearchParams(qs ?? "");
    params.set("page", String(p));
    return `${path}?${params.toString()}`;
  };
  const cur = Math.min(Math.max(1, page), pages);
  const win: number[] = [];
  for (let p = Math.max(1, cur - 2); p <= Math.min(pages, cur + 2); p++) win.push(p);
  const cells: string[] = [
    cur > 1 ? `<a class="pg" href="${escAttr(keep(cur - 1))}">‹ 上一页</a>` : `<span class="pg muted">‹ 上一页</span>`,
    ...(win[0] !== undefined && win[0] > 1 ? [`<a class="pg" href="${escAttr(keep(1))}">1</a>`, win[0] > 2 ? `<span class="pg muted">…</span>` : ""] : []),
    ...win.map((p) =>
      p === cur ? `<span class="pg cur">${p}</span>` : `<a class="pg" href="${escAttr(keep(p))}">${p}</a>`,
    ),
    ...(win.length > 0 && (win[win.length - 1] as number) < pages
      ? [(win[win.length - 1] as number) < pages - 1 ? `<span class="pg muted">…</span>` : "", `<a class="pg" href="${escAttr(keep(pages))}">${pages}</a>`]
      : []),
    cur < pages ? `<a class="pg" href="${escAttr(keep(cur + 1))}">下一页 ›</a>` : `<span class="pg muted">下一页 ›</span>`,
    `<span class="pg muted">共 ${total} 条 / ${pages} 页</span>`,
  ];
  return `<div class="pager">${cells.filter(Boolean).join("")}</div>`;
}

/** Slice helper: newest-first page view for server-rendered lists. */
export function paginate<T>(rows: T[], page: unknown, pageSize: number): { slice: T[]; page: number; total: number } {
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const p = Math.min(Math.max(1, Number.parseInt(String(page ?? "1"), 10) || 1), pages);
  return { slice: rows.slice((p - 1) * pageSize, p * pageSize), page: p, total };
}

/** Manual refresh button (④): triggers the partial refresh from CLIENT_JS. */
export function refreshButton(label = "⟳ 刷新"): string {
  return `<button type="button" class="ghost" data-refresh data-label="${escAttr(label)}" style="margin:0 0 12px">${esc(label)}</button>`;
}
