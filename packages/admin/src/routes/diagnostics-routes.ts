/**
 * T09 (#612) — diagnostics handlers (selftest + system topology), extracted
 * verbatim from server.ts. The F299-01 topo feed guards (lease/job feeds fail
 * closed on CP outage; effective-tenant filter before any render fact) are
 * preserved line-for-line; auth/CSRF/tenant come from the injected policy.
 */
import type { FastifyInstance } from "fastify";
import { EcfError } from "@ecf/contracts";
import { esc, flash, pill, refreshButton, table } from "../pages.ts";
import { asArray, cpError, leaseTenant } from "../views.ts";
import type { AdminRouteRegistrar, JobLike, LeaseLike } from "../server-context.ts";
import type { SelfTestCheck } from "../server-types.ts";

export const registerDiagnosticsRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { runtime, cp, requireRole, tenantFilter, page, csrfField } = ctx;

  // ---- selftest (dev runtime) ----------------------------------------------------

  app.get("/selftest", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (req.headers.accept?.toLowerCase().includes("application/json") || ctx.config.enableAdminWebShell) {
      reply.header("cache-control", "no-store");
      return reply.send({ ok: true, available: Boolean(runtime.selfTest) });
    }
    const q = req.query as Record<string, string>;
    if (!runtime.selfTest) {
      return reply.type("text/html").send(
        page(
          auth,
          "Selftest",
          "selftest",
          `<h1>自检</h1><div class="flash err">自检仅在 <code class="k">ecf admin --dev</code> 模式下可用。</div>`,
        ),
      );
    }
    return reply.type("text/html").send(
      page(
        auth,
        "Selftest",
        "selftest",
        `<h1>本地自检（AC1 固定池 + AC2 弹性溢出）</h1>${flash("err", q.err)}${flash("ok", q.ok)}
        <p class="muted">在独立临时环境里完整跑一遍 提交→调度→执行→日志→产物→释放，不碰当前数据，约 30–60 秒。</p>
        <form method="post" action="/selftest">${csrfField(auth)}<button type="submit">运行自检</button></form>`,
      ),
    );
  });

  app.post("/selftest", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.selfTest) return reply.status(404).send({ error: { code: "not_found", message: "dev runtime not injected" } });
    const accept = typeof req.headers.accept === "string" ? req.headers.accept.toLowerCase() : "";
    const jsonMode = ctx.config.enableAdminWebJsonRoutes || ctx.config.enableAdminWebShell ||
      accept.includes("application/json");
    let result: { pass: boolean; checks: SelfTestCheck[] };
    try {
      result = await runtime.selfTest();
    } catch (err) {
      if (jsonMode) {
        reply.header("cache-control", "no-store");
        return reply.status(500).send({ ok: false, error: { code: "selftest_failed" } });
      }
      return reply.type("text/html").send(
        page(auth, "Selftest", "selftest", `<h1>自检失败</h1><div class="flash err">${esc(err instanceof Error ? err.message : String(err))}</div><a href="/selftest">返回</a>`),
      );
    }
    if (jsonMode) {
      reply.header("cache-control", "no-store");
      return reply.send({ ok: true, pass: result.pass, checks: result.checks });
    }
    const rows = result.checks.map((c) => [
      pill(c.pass ? "Completed" : "Failed"),
      `<span class="mono">${esc(c.name)}</span>`,
      esc(c.detail),
    ]);
    return reply.type("text/html").send(
      page(
        auth,
        "Selftest",
        "selftest",
        `<h1>自检结果 ${result.pass ? pill("Completed") : pill("Failed")}</h1>
        ${table(["结果", "检查项", "详情"], rows)}
        <p><a href="/selftest">← 重新运行</a></p>`,
      ),
    );
  });

  // ---- 系统拓扑 ------------------------------------------------------------------

  app.get("/topo", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const [poolRaw, leasesRaw, jobsRaw] = await Promise.all([
      cp.listPoolNodes().catch(() => ({ nodes: [] })),
      // F299-01: foreign lease and Job rows must never affect /topo labels,
      // counts, resource identifiers or costs. Fail closed on failed feeds.
      cp.listLeases().catch((err) => { throw new EcfError("provider_error", cpError(err)); }),
      cp.listJobs().catch((err) => { throw new EcfError("provider_error", cpError(err)); }),
    ]);
    const poolNodes = (asArray<{ node_id: string; status: string; cpu_total?: number; cpu_allocated?: number; memory_gib_total?: number; memory_gib_allocated?: number }>(poolRaw, "nodes")) ?? [];
    const tenant = tenantFilter(auth);
    const leases = asArray<LeaseLike>(leasesRaw, "leases").filter((l) => leaseTenant(l) === tenant);
    const jobs = asArray<JobLike>(jobsRaw, "jobs").filter((j) => (j.spec?.job?.tenant ?? j.tenant ?? "default") === tenant);
    const active = leases.filter((l) => !["Released", "Failed", "Lost"].includes(l.state));
    const byState = new Map<string, number>();
    for (const j of jobs) byState.set(j.state ?? "?", (byState.get(j.state ?? "?") ?? 0) + 1);
    const queued = (byState.get("Queued") ?? 0) + (byState.get("Placing") ?? 0) + (byState.get("Acquiring") ?? 0);
    const running = byState.get("Running") ?? 0;
    const done = byState.get("Completed") ?? 0;
    const lane = (title: string, inner: string): string => `<div class="lane"><h3>${esc(title)}</h3><div class="nodes">${inner}</div></div>`;
    const node = (b: string, sub: string): string => `<div class="node"><b>${esc(b)}</b><span>${esc(sub)}</span></div>`;
    const arrow = `<div class="muted" style="text-align:center;font-size:18px;line-height:1">↓</div>`;

    // 入口层：谁在使用平台
    const entries = lane("入口", node("CI（Woodpecker）", "ci.kaicreator.com · 队列驱动扩容") + node("浏览器 / CLI", "ecf.kaicreator.com · ecf-api.kaicreator.com"));
    // 控制面层
    const cpLane = lane("控制面（管理主机 47.79.240.83）",
      node("ECF 控制面", `${runtime.embedded ? "内嵌（--dev）" : "独立进程"} · :8787`) +
      node("管理后台", ":8788") +
      node("扩缩容循环", `${runtime.embedded ? "内嵌" : "systemd ecf-scale"}`) +
      node("出口代理 gost", ":3128（仅内网）") +
      node("网页终端 ttyd", ":7680-7689 槽位"));
    // 计算层：固定池 + 弹性
    const poolCells = poolNodes.slice(0, 6).map((n) => node(n.node_id, `${n.status === "online" ? "在线" : "离线"} · ${n.cpu_allocated ?? 0}/${n.cpu_total ?? 0}C`)).join("") || node("（无固定池节点）", "全部走弹性");
    const wpAgents = active.filter((l) => l.purpose === "woodpecker");
    const elasticCells = active.slice(0, 6).map((l) => node(l.resource_id ?? l.lease_id.slice(0, 10), `${l.provider} ${l.region ?? ""} · ${l.purpose === "woodpecker" ? "CI 执行器" : "任务"}${l.offer?.instance_type ? " · " + l.offer.instance_type : ""}`)).join("") || node("（弹性为 0）", "队列空闲，已缩容");
    const computeLane = lane(`计算（固定池 ${poolNodes.length} · 弹性 ${active.length}${wpAgents.length ? ` · CI 执行器 ${wpAgents.length}` : ""}）`, poolCells + elasticCells);
    // 网络层
    const netLane = lane("网络（共享 VPC 172.16.0.0/12）",
      node("Worker → 控制面", "gRPC 172.17.0.62:9000 内网直连") +
      node("Worker → 公网", "经出口代理（入向免费）") +
      node("浏览器 → Worker 终端", "ttyd 内网中转 SSH"));
    // 存储层
    const storageLane = lane("存储", node("fs（管理主机）", "/var/lib/ecf/storage · jobs/evidence") + node("任务管道", `排队 ${queued} · 运行 ${running} · 累计完成 ${done}`));

    return reply.type("text/html").send(
      page(
        auth,
        "拓扑",
        "topo",
        `<h1>系统拓扑（数据驱动）</h1>
        <p class="muted">按 入口 → 控制面 → 计算 → 网络 → 存储 分层；节点与数字全部来自实时数据（15 秒自动刷新）。</p>
        ${refreshButton("⟳ 立即刷新")}
        ${entries}${arrow}${cpLane}${arrow}${computeLane}${arrow}${netLane}${arrow}${storageLane}`,
        true,
      ),
    );
  });
};
