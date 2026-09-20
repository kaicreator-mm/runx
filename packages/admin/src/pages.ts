/**
 * Server-rendered HTML for the admin backend. Plain template literals + a tiny
 * layout shell; progressive enhancement via a small vanilla JS refresh snippet.
 * No build step, no framework (matches the repo's native-TS philosophy).
 */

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
}

const NAV: { href: string; label: string; key: string }[] = [
  { href: "/", label: "Dashboard", key: "dashboard" },
  { href: "/jobs", label: "Jobs", key: "jobs" },
  { href: "/leases", label: "Leases", key: "leases" },
  { href: "/pool", label: "Fixed Pool", key: "pool" },
  { href: "/woodpecker", label: "Woodpecker", key: "woodpecker" },
  { href: "/reports", label: "Verification", key: "reports" },
  { href: "/users", label: "Users", key: "users" },
  { href: "/tokens", label: "API Tokens", key: "tokens" },
];

export function layout(opts: PageOptions, body: string): string {
  const nav = NAV.map(
    (n) =>
      `<a href="${n.href}" class="nav-item${opts.active === n.key ? " active" : ""}">${n.label}</a>`,
  ).join("");
  const refresh =
    opts.autoRefreshSeconds != null
      ? `<script>setTimeout(() => location.reload(), ${opts.autoRefreshSeconds * 1000});</script>`
      : "";
  return `<!doctype html>
<html lang="zh">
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
  header nav { display:flex; gap:4px; flex-wrap:wrap; }
  .nav-item { color:var(--muted); text-decoration:none; padding:5px 10px; border-radius:6px; }
  .nav-item:hover { color:var(--text); background:#232c42; }
  .nav-item.active { color:#fff; background:var(--accent); }
  header .who { margin-left:auto; color:var(--muted); font-size:13px; }
  header .who a { color:var(--muted); margin-left:10px; }
  main { padding:20px; max-width:1280px; margin:0 auto; }
  h1 { font-size:20px; margin:4px 0 16px; }
  h2 { font-size:16px; margin:22px 0 10px; color:var(--muted); }
  .cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:18px; }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:14px 16px; }
  .card .num { font-size:26px; font-weight:700; }
  .card .lbl { color:var(--muted); font-size:12px; margin-top:2px; }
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
  code.k { background:#0b0f1a; padding:1px 6px; border-radius:4px; border:1px solid var(--border); }
</style>
</head>
<body>
<header>
  <div class="brand">ECF <span>Admin</span></div>
  <nav>${nav}</nav>
  <div class="who">${opts.user ? `<a href="/account">${esc(opts.user.username)}</a> <span class="muted">(${esc(opts.user.role)})</span> <a href="/logout" onclick="event.preventDefault();document.getElementById('lo').submit()">退出</a><form id="lo" method="post" action="/logout" style="display:none"></form>` : ""}</div>
</header>
<main>
${body}
</main>
${refresh}
</body>
</html>`;
}

export function pill(value: unknown): string {
  const v = String(value ?? "");
  return `<span class="pill ${escAttr(v)}">${esc(v)}</span>`;
}

export function flash(kind: "ok" | "err", message: string | undefined | null): string {
  if (!message) return "";
  return `<div class="flash ${kind}">${esc(message)}</div>`;
}

export function table(headers: string[], rows: string[][]): string {
  const head = headers.map((h) => `<th>${esc(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${headers.length}" class="muted">(空)</td></tr>`}</tbody></table>`;
}

export function card(label: string, value: unknown, sub = ""): string {
  return `<div class="card"><div class="num">${esc(value)}</div><div class="lbl">${esc(label)}${sub ? ` · ${esc(sub)}` : ""}</div></div>`;
}
