/**
 * UX03-Shell — one visual system for the server-rendered Admin console.
 * Overrides the v0.5 legacy stylesheet without changing its HTML helpers or
 * route/API authority. Extract + remove old CSS only after full migration.
 */
export const ADMIN_SHELL_CSS = `
:root {
  color-scheme:light;
  --bg:#f5f7fb; --panel:#ffffff; --border:#dce4ef;
  --text:#182438; --muted:#5d6e85; --accent:#265ad8;
  --ok:#087f55; --warn:#985704; --bad:#bf3030;
  --nav-bg:#111d31; --nav-text:#dce7fa; --nav-dim:#a7b8d2;
  --radius:10px; --shadow:0 2px 12px rgba(21,37,64,.05);
}
body.admin-v2 {
  min-width:320px; min-height:100vh; background:var(--bg);
  color:var(--text); font:14px/1.55 ui-sans-serif,system-ui,"Segoe UI",
  Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
}
.admin-shell {
  display:grid; grid-template-columns:240px minmax(0,1fr);
  grid-template-rows:64px minmax(calc(100vh - 64px),auto);
  grid-template-areas:"topbar topbar" "sidebar content";
  min-height:100vh;
}
.skip-to-content {
  position:absolute; z-index:100; top:-80px; left:16px; padding:10px 16px;
  border-radius:8px; background:#fff; color:#132c6a;
}
.skip-to-content:focus { top:8px; }
header.admin-topbar {
  grid-area:topbar; position:sticky; top:0; z-index:25;
  display:flex; align-items:center; gap:22px; padding:0 26px 0 20px;
  background:#fff; color:var(--text); border-bottom:1px solid var(--border);
  box-shadow:0 1px 5px rgba(21,37,64,.035); min-width:0;
}
header.admin-topbar .brand {
  display:flex; align-items:center; gap:10px; min-width:188px;
  font-size:18px; line-height:1; letter-spacing:-.02em; color:#10213d;
}
header.admin-topbar .brand-mark {
  display:inline-grid; place-items:center; width:31px; height:31px;
  border-radius:9px; color:white; background:#245bdf; font-size:17px;
}
header.admin-topbar .brand span { color:#245bdf; }
header.admin-topbar .brand small { font-size:12px; font-weight:500; color:var(--muted); letter-spacing:0; }
.admin-topbar .search { flex:1 1 360px; max-width:420px; margin:0; }
.admin-topbar .search input {
  width:100%; max-width:none; height:38px; padding:8px 14px; border-radius:8px;
  background:#f8fafd; border:1px solid var(--border); color:var(--text);
}
.admin-topbar .search input:focus { width:100%; outline:2px solid #8cb2ff; border-color:#3269dc; }
.admin-topbar .who { margin-left:auto; white-space:nowrap; color:var(--muted); }
.admin-topbar .who a { color:#265ad8; text-underline-offset:3px; }
.admin-topbar .who a:hover { color:#123eaf; }
.admin-auth .admin-shell {
  grid-template-columns:minmax(0,1fr);
  grid-template-areas:"topbar" "content";
}
.admin-auth .admin-sidebar { display:none; }
.admin-auth main.admin-content {
  width:min(100% - 32px,480px); margin:48px auto 0;
  align-self:start; padding:30px; border:1px solid var(--border);
  border-radius:14px; background:#fff; box-shadow:var(--shadow);
}
.admin-auth main.admin-content form { max-width:100%; }
.admin-auth .admin-breadcrumb { display:none; }
.admin-sidebar {
  grid-area:sidebar; align-self:start; position:sticky; top:64px;
  height:calc(100vh - 64px); overflow-y:auto; background:var(--nav-bg);
  color:var(--nav-text); padding:18px 12px 28px; min-width:0;
}
.admin-sidebar .sidebar-title {
  font-size:11px; font-weight:700; text-transform:uppercase;
  letter-spacing:.1em; padding:4px 12px 12px; color:var(--nav-dim);
}
.admin-sidebar nav {
  display:flex; flex-direction:column; gap:5px; align-items:stretch;
  width:100%; margin:0; min-width:0;
}
.admin-sidebar .nav-menu {
  display:block; margin:0; padding:0; width:100%;
  background:transparent; border:0; border-radius:8px;
}
.admin-sidebar .nav-summary {
  display:flex; align-items:center; justify-content:space-between; gap:8px;
  padding:10px 12px; border-radius:8px; font-size:13px;
  font-weight:600; color:var(--nav-text); outline-offset:2px;
}
.admin-sidebar .nav-summary:after { content:"›"; color:var(--nav-dim); font-size:17px; line-height:1; }
.admin-sidebar .nav-menu[open] .nav-summary:after { transform:rotate(90deg); }
.admin-sidebar .nav-menu.active > .nav-summary {
  color:#fff; box-shadow:none; background:#203554;
}
.admin-sidebar .nav-summary:hover, .admin-sidebar .nav-menu[open] > .nav-summary {
  background:#203554; color:#fff;
}
.admin-sidebar .nav-panel {
  position:static; min-width:0; background:transparent; border:0;
  box-shadow:none; border-radius:0; padding:6px 0 8px 10px;
  display:flex; gap:2px; flex-direction:column;
}
.admin-sidebar .nav-item {
  display:block; padding:8px 11px; font-size:13px;
  border-radius:7px; color:var(--nav-dim); min-width:0;
  overflow-wrap:anywhere; white-space:normal;
}
.admin-sidebar a.nav-item:hover { color:#fff; background:#273c5b; text-decoration:none; }
.admin-sidebar a.nav-item.active { color:#fff; background:#2c59b8; font-weight:600; }
.admin-sidebar .nav-subhead {
  font-size:10px; font-weight:700; letter-spacing:.09em;
  color:var(--nav-dim); margin:10px 10px 4px;
}
.admin-sidebar .nav-pending { opacity:.64; cursor:not-allowed; }
.admin-sidebar .nav-pending:hover { color:var(--nav-dim); background:transparent; }
main.admin-content {
  grid-area:content; width:100%; min-width:0; max-width:1480px;
  padding:26px clamp(16px,3vw,40px) 56px;
  margin:0 auto; color:var(--text);
}
.admin-breadcrumb {
  display:flex; align-items:center; gap:8px;
  color:var(--muted); font-size:12px; margin-bottom:16px;
}
.admin-breadcrumb a { color:#466287; }
.admin-breadcrumb [aria-current="page"] { color:#1c2d47; font-weight:600; }
.admin-breadcrumb .separator { color:#9badc5; }
main.admin-content h1 { font-size:25px; font-weight:700; letter-spacing:-.025em; margin:0 0 18px; }
main.admin-content h2 { font-size:16px; color:#273950; margin:24px 0 12px; }
main.admin-content h3 { color:var(--text); }
main.admin-content a { color:#265ad8; }
.card,.lane,table,details:not(.nav-menu) {
  background:var(--panel); border:1px solid var(--border);
  border-radius:var(--radius); box-shadow:var(--shadow);
}
.card { padding:18px 20px; }
.card .num { font-weight:750; color:#172a48; }
.card .lbl { color:var(--muted); }
.lane h3 { color:#244d9b; }
.node,code.k { background:#f0f4fa; color:var(--text); border-color:var(--border); }
table { box-shadow:var(--shadow); }
th { background:#f6f8fc; color:#4f627e; font-size:12px; }
th,td { padding:11px 13px; }
tr:hover td { background:#f6f9ff; }
.table-wrap { max-width:100%; border-radius:var(--radius); }
input,select,textarea {
  min-height:38px; max-width:100%; color:var(--text);
  background:#fff; border:1px solid #b9c8dc; border-radius:7px;
}
input:focus-visible,select:focus-visible,textarea:focus-visible,
button:focus-visible,a:focus-visible,summary:focus-visible {
  outline:3px solid #7da7ff; outline-offset:2px;
}
button,.btn { min-height:38px; padding:8px 15px; border-radius:7px; background:var(--accent); }
button:hover,.btn:hover { filter:brightness(.96); }
button.danger { background:#b42332; color:#fff; }
button.ghost { background:#fff; border:1px solid #b9c8dc; color:#25436f; }
.pill { border-radius:999px; font-weight:600; padding:2px 9px; }
.pill.Completed,.pill.Active,.pill.online,.pill.success,.pill.Running {
  color:#006c46; background:#e9faf1; border-color:#a7dec7;
}
.pill.Failed,.pill.Lost,.pill.failure,.pill.offline {
  color:#a22020; background:#fff0f0; border-color:#edc2c2;
}
.pill.Queued,.pill.Placing,.pill.Acquiring,.pill.Preparing,.pill.Bound,.pill.pending {
  color:#865600; background:#fff6dc; border-color:#edd18b;
}
.flash { background:#fff; }
.flash.ok { background:#f1fbf6; border-color:#a7dec7; }
.flash.err { background:#fff2f2; border-color:#edc2c2; }
.logs,pre.evi { color:#e1eafb; background:#101c30; border-color:#2b4368; }
.logs .system { color:#a5b9d7; }
.logs .stderr { color:#fbc277; }
[data-copy]:hover { color:#1f5add; }
@media(max-width:900px){
  .admin-shell { grid-template-columns:208px minmax(0,1fr); }
  .admin-topbar .search { max-width:280px; }
}
@media(max-width:640px){
  .admin-shell {
    display:flex; flex-direction:column; min-height:100vh;
  }
  header.admin-topbar {
    position:relative; top:auto; flex-wrap:wrap; padding:12px 14px; gap:10px;
  }
  header.admin-topbar .brand { min-width:0; flex:1 1 150px; }
  header.admin-topbar .brand small { display:none; }
  header.admin-topbar .who { order:2; margin:0; }
  header.admin-topbar .search { order:3; flex:1 0 100%; max-width:none; }
  .admin-sidebar {
    position:static; top:auto; height:auto; width:100%; overflow:visible;
    padding:10px 10px; border-bottom:1px solid #32465f;
  }
  .admin-sidebar .sidebar-title { padding:0 8px 6px; }
  .admin-sidebar nav {
    display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:4px 8px;
    overflow:visible; flex-wrap:nowrap;
  }
  .admin-sidebar .nav-menu { min-width:0; }
  .admin-sidebar .nav-summary { padding:9px 10px; font-size:12.5px; }
  .admin-sidebar .nav-panel { padding:4px 0 6px; }
  .admin-sidebar .nav-item { padding:6px 8px; font-size:12px; }
  main.admin-content { padding:18px 12px 40px; }
  main.admin-content h1 { font-size:22px; }
  .card { padding:14px; }
  th,td { padding:9px 10px; }
  .actions,.form-row { flex-wrap:wrap; }
}
@media(prefers-reduced-motion:reduce) {
  *,*::before,*::after { scroll-behavior:auto !important; transition:none !important; animation:none !important; }
}
`;
