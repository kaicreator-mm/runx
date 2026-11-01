import { describe, expect, it } from "vitest";
import { layout, esc, table } from "../../src/pages.ts";
import { ADMIN_SHELL_CSS } from "../../src/ui-v2/shell/styles.ts";

describe("UX03 Admin shell: industry familiar and truthful", () => {
  it("has single navigation, persistent workspace sidebar and accessible content landmark", () => {
    const html = layout({
      title: "负载", active: "jobs", user: { username: "alice", role: "viewer" },
    }, '<h1>负载</h1><p>当前队列</p>');
    expect(html).toContain('class="admin-shell"');
    expect(html).toContain('class="admin-sidebar"');
    expect(html).toContain('aria-label="主导航"');
    expect(html).toContain('class="admin-content"');
    expect(html).toContain('href="#main-content"');
    expect(html).toContain('id="main-content"');
    expect(html).toContain('aria-label="面包屑"');
    expect(html).toContain('aria-current="page"');
    expect(html.match(/aria-label="主导航"/g)).toHaveLength(1);
    expect(html).toContain('href="/jobs"');
    expect(html).toContain('href="/executions"');
    expect(html).toContain('href="/leases"');
    expect(html).toContain('href="/environments"');
    expect(html).toContain('href="/settings"');
  });
  it("opens the current group on load without requiring JavaScript", () => {
    const html = layout({ title: "设置", active: "settings" }, "<h1>设置</h1>");
    expect(html).toMatch(/<details class="nav-menu active" open>/);
    expect(html).toContain("系统配置");
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/settings"');
    // Honest pending capabilities are labels, never dead links.
    expect(html).toContain("NOT_CONFIGURED,U-gated");
    expect(html).not.toContain('href="/dependencies/cache"');
  });
  it("shows a focused login card without authenticated menus or search", () => {
    const html = layout({ title: "登录" }, '<form method="post" action="/login">登录</form>');
    expect(html).toContain('class="admin-v2 admin-auth"');
    expect(html).not.toContain('aria-label="主导航"');
    expect(html).not.toContain('action="/search"');
    expect(html).not.toContain('aria-label="面包屑"');
    expect(html).toContain('action="/login"');
    expect(ADMIN_SHELL_CSS).toContain(".admin-auth main.admin-content");
  });
  it("escapes identity and title; legacy content remains provided by page owners", () => {
    const html = layout({
      title: '<img src=x onerror="alert(1)">',
      active: "not-present",
      user: { username: '<svg onload="x">', role: "viewer" },
    }, "<p>trusted body from SSR owner</p>");
    expect(html).not.toContain('<img src=x onerror="alert(1)">');
    expect(html).not.toContain('<svg onload="x">');
    expect(html).toContain("&lt;svg");
    expect(html).toContain("&lt;img");
    expect(html).toContain("<p>trusted body from SSR owner</p>");
    expect(esc("<x>")).toBe("&lt;x&gt;");
  });
  it("preserves authenticated search route and real account links", () => {
    const html = layout({
      title: "审计", active: "audit", user: { username: "ops", role: "admin" },
    }, "<h1>审计</h1>");
    expect(html).toContain('action="/search" method="get"');
    expect(html).toContain('href="/account"');
    expect(html).toContain('action="/logout"');
    expect(html).toContain('href="/audit"');
  });
  it("preserves authenticated runtime extraNav current-page semantics", () => {
    const html = layout({ title: "v0.6 能力与配置", active: "v06", extraNav: [{ href: "/v06", label: "v0.6", key: "v06" }] }, "<h1>能力</h1>");
    expect(html).toContain('href="/v06" class="nav-item active" aria-current="page"');
    expect(html).not.toContain('class="nav-menu active"');
  });
  it("supports 390px, keyboard focus, reduced motion and readable data tables", () => {
    expect(ADMIN_SHELL_CSS).toContain("@media(max-width:640px)");
    expect(ADMIN_SHELL_CSS).toContain("min-width:320px");
    expect(ADMIN_SHELL_CSS).toContain(":focus-visible");
    expect(ADMIN_SHELL_CSS).toContain("prefers-reduced-motion");
    const html = layout({ title: "列表" }, table(["名称"], [["安全 & 稳定"]]));
    expect(html).toContain('class="table-wrap"');
    expect(html).toContain("安全 & 稳定");
    expect(html).toContain("管理控制台");
  });
});
