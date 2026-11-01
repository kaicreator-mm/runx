/**
 * U01 — Six-menu SSR navigation (Issue #264, Task Pack U01, W0).
 *
 * Rendered-HTML oracles over the shared SSR layout shell (packages/admin/src/
 * pages.ts layout()) at unit level: no server, no browser. Every label and
 * group mapping is checked against the frozen Product IA
 * (docs/implementation/v0.5.1/PRODUCT-FREEZE-v0.5.1.md §3) and the L2 R1 §10
 * six-menu route matrix. Old roots 计算/网络/存储/应用/配置 must disappear as
 * TOP-LEVEL groups (计算/存储/网络 legitimately survive as second-level
 * subheads under 资源, per the frozen IA).
 *
 * Explicit non-goals (recorded as NOT_RUN, not faked):
 *  - E3 real-browser qualification (390px drawer/focus walk) is Q02 scope.
 *  - 网关 / 依赖与缓存 / 接入 have no dedicated SSR route in the owning
 *    server; they render as honest non-link placeholders (nav-pending), never
 *    as dead hrefs.
 */

import { describe, expect, it } from "vitest";
import { layout } from "../src/pages.ts";

/** Extract the <nav>…</nav> block from a rendered layout(). */
function navBlock(opts: Parameters<typeof layout>[0] = { title: "t" }): string {
  const html = layout(opts, "<p>body</p>");
  const m = /<nav[^>]*>([\s\S]*?)<\/nav>/.exec(html);
  expect(m).toBeTruthy();
  return m?.[1] ?? "";
}

/** Extract the <details> panel of one top-level group from the nav block. */
function groupPanel(nav: string, group: string): string {
  const m = new RegExp(`<details[^>]*>\\s*<summary[^>]*>${group}</summary>([\\s\\S]*?)</details>`).exec(nav);
  expect(m, `nav group ${group} must exist as a <details> disclosure`).toBeTruthy();
  return m?.[1] ?? "";
}

const SIX_GROUPS = ["概览", "负载", "资源", "环境", "集成", "设置"];
const LEGACY_GET_LINKS = ["/jobs", "/nodes", "/leases", "/network", "/storage", "/environments", "/woodpecker", "/settings", "/users", "/tokens"];

describe("U01 six-menu SSR nav — frozen Product IA", () => {
  it("renders exactly the six frozen top-level groups in order", () => {
    const nav = navBlock();
    const summaries = [...nav.matchAll(/<summary[^>]*>([^<]*)<\/summary>/g)].map((m) => m[1]);
    expect(summaries).toEqual(SIX_GROUPS);
  });

  it("old roots 计算/网络/存储/应用/配置 are gone as top-level groups", () => {
    const nav = navBlock();
    const summaries = [...nav.matchAll(/<summary[^>]*>([^<]*)<\/summary>/g)].map((m) => m[1]);
    for (const old of ["计算", "网络", "存储", "应用", "配置"]) {
      expect(summaries).not.toContain(old);
    }
    // no legacy flat nav-group spans remain at all
    expect(nav).not.toContain('class="nav-group"');
  });

  it("概览 offers the 平台总览 destination at /", () => {
    const nav = navBlock();
    const panel = groupPanel(nav, "概览");
    expect(panel).toContain('href="/"');
    expect(panel).toContain("平台总览");
  });

  it("负载 nests 负载列表 / 创建负载 / 执行记录 with real GET links", () => {
    const panel = groupPanel(navBlock(), "负载");
    expect(panel).toContain("负载列表");
    expect(panel).toContain('href="/jobs"');
    expect(panel).toContain("创建负载");
    expect(panel).toContain('href="/jobs/new"');
    expect(panel).toContain("执行记录");
    expect(panel).toContain('href="/executions"');
  });

  it("资源 nests 计算 / 存储 / 网络 with 网关 under 网络", () => {
    const panel = groupPanel(navBlock(), "资源");
    // second-level subheads in frozen order
    const heads = [...panel.matchAll(/nav-subhead">([^<]*)</g)].map((m) => m[1]);
    expect(heads).toEqual(["计算", "存储", "网络"]);
    // 计算 links
    for (const href of ["/nodes", "/leases", "/images", "/market"]) {
      expect(panel).toContain(`href="${href}"`);
    }
    // 存储 link
    expect(panel).toContain('href="/storage"');
    // 网络 links
    for (const href of ["/topo", "/network"]) {
      expect(panel).toContain(`href="${href}"`);
    }
    // 网关 sits under the 网络 subhead and is NOT a dead anchor: it renders
    // as an honest non-link placeholder (no dedicated SSR route exists).
    expect(panel.indexOf('nav-subhead">网络<')).toBeLessThan(panel.indexOf(">网关<"));
    expect(panel).toMatch(/<span class="nav-item nav-pending"[^>]*>网关<\/span>/);
    expect(panel).not.toMatch(/<a[^>]*>网关<\/a>/);
  });

  it("环境 nests 运行环境 (link) and 依赖与缓存 (placeholder, not a dead link)", () => {
    const panel = groupPanel(navBlock(), "环境");
    expect(panel).toContain("运行环境");
    expect(panel).toContain('href="/environments"');
    expect(panel).toMatch(/<span class="nav-item nav-pending"[^>]*>依赖与缓存<\/span>/);
  });

  it("集成 nests 接入 (placeholder) and 接出 with the Woodpecker link", () => {
    const panel = groupPanel(navBlock(), "集成");
    const heads = [...panel.matchAll(/nav-subhead">([^<]*)</g)].map((m) => m[1]);
    expect(heads).toEqual(["接入", "接出"]);
    expect(panel).toMatch(/<span class="nav-item nav-pending"[^>]*>/);
    expect(panel).toContain('href="/woodpecker"');
  });

  it("设置 nests 系统配置 / 用户与权限 / 审计与诊断 with all preserved links", () => {
    const panel = groupPanel(navBlock(), "设置");
    const heads = [...panel.matchAll(/nav-subhead">([^<]*)</g)].map((m) => m[1]);
    expect(heads).toEqual(["系统配置", "用户与权限", "审计与诊断"]);
    expect(panel).toContain('href="/settings"');
    expect(panel).toContain('href="/users"');
    expect(panel).toContain('href="/tokens"');
    expect(panel).toContain('href="/audit"');
    expect(panel).toContain('href="/reports"');
  });

  it("preserves every existing legacy GET link exactly once", () => {
    const nav = navBlock();
    for (const href of LEGACY_GET_LINKS) {
      expect(nav, `legacy GET link ${href} must be preserved`).toContain(`href="${href}"`);
      expect((nav.match(new RegExp(`href="${href.replace("/", "\\/")}"`, "g")) ?? []).length).toBe(1);
    }
  });
});

describe("U01 six-menu SSR nav — no-JS / safety / accessibility contract", () => {
  it("nav works without JS: native disclosure, plain GET anchors, no POST, no scripts", () => {
    const nav = navBlock();
    // disclosure is native <details>/<summary> — toggleable and keyboard
    // operable without any script
    expect(nav).toContain("<summary");
    expect((nav.match(/<details/g) ?? []).length).toBe(6);
    // no forms / POST / inline handlers / script inside the nav region
    expect(nav).not.toContain("<form");
    expect(nav).not.toContain("method=");
    expect(nav).not.toContain("method=\"post\"");
    expect(nav.toLowerCase()).not.toContain("onclick");
    expect(nav.toLowerCase()).not.toContain("<script");
    // every href in nav is a same-origin GET path
    for (const href of nav.matchAll(/href="([^"]*)"/g)) {
      expect((href[1] ?? "").startsWith("/")).toBe(true);
    }
  });

  it("escapes labels and attributes everywhere (extraNav untrusted label)", () => {
    const nav = navBlock({
      title: "t",
      extraNav: [{ href: "/selftest", label: '<script>alert("x")</script>', key: "selftest" }],
    });
    expect(nav).not.toContain("<script>alert");
    expect(nav).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    // title attribute of the pending placeholders must be attribute-escaped
    const html = layout({ title: '"><b>bad</b>' }, "x");
    expect(html).not.toContain('"><b>bad</b>');
  });

  it("active mapping: current sidebar section expands server-side and retains aria-current", () => {
    const nav = navBlock({ title: "任务", active: "jobs" });
    const m = /<details([^>]*)>\s*<summary[^>]*>负载<\/summary>([\s\S]*?)<\/details>/.exec(nav);
    expect(m).toBeTruthy();
    expect(m?.[1]).toContain('class="nav-menu active"');
    // UI-v2 sidebar panels are in document flow, so the current section can stay open.
    expect(m?.[1]).toMatch(/\bopen\b/);
    expect(m?.[2]).toContain('href="/jobs"');
    expect(m?.[2]).toContain("active");
    expect(m?.[2]).toContain('aria-current="page"');
    // other groups stay closed
    const other = /<details([^>]*)>\s*<summary[^>]*>资源<\/summary>/.exec(nav);
    expect(other?.[1] ?? "").not.toContain("open");
    expect(other?.[1] ?? "").not.toContain("active");
  });

  it("extraNav integration: seam entries for grouped links dedupe, ungrouped entries survive", () => {
    const nav = navBlock({
      title: "t",
      extraNav: [
        { href: "/environments", label: "环境", key: "environments" }, // UX001 seam entry, now grouped under 环境
        { href: "/executions", label: "执行记录", key: "executions" }, // UX002 seam entry, now grouped under 负载
        { href: "/audit", label: "审计", key: "audit" }, // legacy extraNav, now grouped under 设置
        { href: "/selftest", label: "自检", key: "selftest" }, // dev-only, no group — must survive
      ],
    });
    for (const href of ["/environments", "/executions", "/audit"]) {
      expect((nav.match(new RegExp(`href="${href.replace("/", "\\/")}"`, "g")) ?? []).length, `${href} must render exactly once`).toBe(1);
    }
    expect(nav).toContain('href="/selftest"');
    // the seam keys still drive active state inside their groups
    const jobs = navBlock({ title: "x", active: "executions" });
    expect(jobs).toContain('aria-current="page"');
  });

  it("390px responsive basics: a small-viewport media query adjusts the nav in CSS", () => {
    const html = layout({ title: "t" }, "x");
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
    // among all max-width media queries, one must target a breakpoint that
    // covers 390px phone widths, and its block must restyle the nav
    const queries = [...style.matchAll(/@media\s*\(\s*max-width:\s*(\d+)px\s*\)/g)];
    expect(queries.length).toBeGreaterThan(0);
    const small = queries.filter((q) => Number(q[1]) >= 390 && Number(q[1]) <= 768);
    expect(small.length).toBeGreaterThan(0);
    for (const q of small) {
      expect(style.slice(q.index ?? 0)).toContain("nav");
    }
  });
});
