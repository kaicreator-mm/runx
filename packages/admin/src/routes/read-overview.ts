/** CQ05B Admin overview/search GET route handlers: injected finite reads only. */
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuthCtx, JobLike, LeaseLike } from "../server.ts";
import type { AdminRuntime } from "../server-types.ts";
import { card, esc, escAttr, flash, fmtTime, pill, table, refreshButton } from "../pages.ts";

/** This surface intentionally contains no raw CP client, AdminStore or mutations. */
export interface OverviewReadPorts {
  requireViewer(req: FastifyRequest, reply: FastifyReply): AuthCtx | undefined;
  tenantFilter(auth: AuthCtx): string;
  canOperate(auth: AuthCtx): boolean;
  listJobs(params?: {tenant?: string}): Promise<unknown>;
  listLeases(): Promise<unknown>;
  listPoolNodes(): Promise<unknown>;
  cpError(error: unknown): string;
  leaseTenant(lease: LeaseLike): string;
  activeLeaseSection(leases: LeaseLike[]): string;
  leaseFeedUnknown(): string;
  hasWoodpeckerSetting(): boolean;
  hasLocalNodes(): boolean;
  hasNodeImages(): boolean;
  hasSshKeys(): boolean;
  localNodes(): ReturnType<NonNullable<AdminRuntime["localNodes"]>["list"]> | undefined;
  nodeImages(): ReturnType<NonNullable<AdminRuntime["nodeImages"]>["revisions"]> | undefined;
  sshKeys(): ReturnType<NonNullable<AdminRuntime["sshKeys"]>["list"]> | undefined;
  providers(): NonNullable<AdminRuntime["providers"]>;
  embedded(): boolean;
  page(auth: AuthCtx, title: string, active: string, body: string, refresh?: boolean): string;
}

function asArray<T>(value: unknown, key?: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (key && value && typeof value === "object" && Array.isArray((value as Record<string, unknown>)[key])) {
    return (value as Record<string, unknown[]>)[key] as T[];
  }
  return [];
}

export function createReadOverviewHandler(ctx: OverviewReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    const tenant = ctx.tenantFilter(auth);
    let jobs: JobLike[] = [];
    let leases: LeaseLike[] = [];
    let nodes: { nodes?: { status?: string }[] } = {};
    let cpStatus = "ok";
    // S01 (#275 F293-01): each display feed fails independently — a CP error on
    // one feed renders an explicit unknown state, never a silent 0/empty.
    let leaseFeedError = false;
    try {
      const jobsRaw = await ctx.listJobs(tenant ? { tenant } : {});
      jobs = asArray<JobLike>(jobsRaw, "jobs");
    } catch (err) {
      cpStatus = ctx.cpError(err);
    }
    try {
      const leasesRaw = (await ctx.listLeases()) as { leases?: LeaseLike[] } | LeaseLike[];
      // S01 (#275 F293-01): effective-tenant pin BEFORE render — the
      // running-instances section never sees foreign-tenant rows (no foreign
      // instance/provider/region/cost metadata, no object-existence oracle).
      leases = asArray<LeaseLike>(leasesRaw, "leases").filter((l) => ctx.leaseTenant(l) === tenant);
    } catch (err) {
      cpStatus = ctx.cpError(err);
      leaseFeedError = true;
    }
    try {
      nodes = (await ctx.listPoolNodes()) as { nodes?: { status?: string }[] };
    } catch (err) {
      cpStatus = ctx.cpError(err);
    }
    const byState = new Map<string, number>();
    for (const j of jobs) byState.set(j.state ?? "?", (byState.get(j.state ?? "?") ?? 0) + 1);
    const active = leases.filter((l) => !["Released", "Failed", "Lost"].includes(l.state));
    const online = (nodes.nodes ?? []).filter((n) => n.status === "online").length;
    // 新手引导:五项全完成则整卡不渲染。数据全部来自本路由已拉取的 jobs/nodes 与
    // 本地 runtime/store,不新增 CP 往返。
    const checklist: { done: boolean; label: string; href: string }[] = [
      { done: (ctx.localNodes() ?? []).some((n) => n.running) || online > 0, label: "启动一个节点", href: "/nodes" },
      { done: jobs.length > 0, label: "提交第一个任务", href: "/jobs/new" },
      { done: jobs.some((j) => j.state === "Completed"), label: "查看调度依据(跑完一个任务)", href: "/jobs" },
      { done: Boolean(ctx.hasWoodpeckerSetting()), label: "配置 CI 集成(Woodpecker)", href: "/woodpecker" },
      { done: (ctx.sshKeys() ?? []).length > 0, label: "登记 SSH 公钥", href: "/settings" },
    ];
    const onboarding = checklist.every((c) => c.done)
      ? ""
      : `<div class="card" style="margin:0 0 18px"><b>新手引导</b> <span class="muted">${checklist.filter((c) => c.done).length}/${checklist.length} 已完成:</span>${checklist
          .map(
            (c) =>
              `<div style="display:flex;gap:8px;align-items:center;padding:2px 0${c.done ? ";color:var(--muted)" : ""}"><span style="width:14px;text-align:center">${c.done ? "✓" : "○"}</span><span>${esc(c.label)}</span><a href="${c.href}">${c.done ? "查看" : "前往"} →</a></div>`,
          )
          .join("")}</div>`;
    const providers = ctx.providers() ?? [];
    const allSimulated = providers.length > 0 && providers.every((p) => !p.real);
    const providerNote = providers.length > 0 ? ` · Provider：${providers.map((p) => `${esc(p.name)}（${p.real ? "真实云" : "模拟"}）`).join("、")}` : "";
    const embeddedBanner = ctx.embedded()
      ? flash(
          "ok",
          `内嵌控制面运行中（单进程模式，无需单独 ecf serve）${providerNote}` +
            (allSimulated ? "——本机节点上的任务是真实执行，仅弹性云溢出为模拟（配置云凭证后启用真实云）" : ""),
        )
      : "";
    const jobName = (j: JobLike): string => j.spec?.job?.idempotency_key ?? (j.job_id ?? j.id ?? "").slice(0, 12);
    const resultCell = (j: JobLike): string => {
      if (j.result?.exit_code != null) return `${(j.result.exit_code as number) === 0 ? "✓" : "✗"} 退出码 ${esc(j.result.exit_code)}`;
      if (j.state === "Failed") return esc(String(j.result?.message ?? "失败").slice(0, 60));
      return "—";
    };
    const recent = [...jobs]
      .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
      .slice(0, 12)
      .map((j) => [
        `<a href="/jobs/${escAttr(j.job_id ?? j.id)}" class="mono">${esc(jobName(j))}</a>`,
        pill(j.state),
        fmtTime(j.created_at),
        resultCell(j),
      ]);
    const quickActions = `<div class="actions">
      ${ctx.canOperate(auth) ? `<a class="btn" href="/jobs/new">＋ 提交任务</a>` : ""}
      ${ctx.hasLocalNodes() ? `<a class="btn ghost" href="/nodes">▶ 启动本机节点</a>` : ""}
      <a class="btn ghost" href="/jobs">查看全部任务</a>
    </div>${refreshButton()}`;
    return reply.type("text/html").send(
      ctx.page(
        auth,
        "概览",
        "dashboard",
        `${embeddedBanner}
        ${cpStatus !== "ok" ? flash("err", `控制面连接异常：${cpStatus}`) : ""}
        ${onboarding}
        ${quickActions}
        <div class="cards">
          ${card("运行中", byState.get("Running") ?? 0)}
          ${card("排队 / 调度中", (byState.get("Queued") ?? 0) + (byState.get("Placing") ?? 0) + (byState.get("Acquiring") ?? 0))}
          ${card("已完成", byState.get("Completed") ?? 0)}
          ${card("失败", byState.get("Failed") ?? 0)}
          ${card("在线节点", `${online}/${(nodes.nodes ?? []).length}`)}
          ${card("使用中的云资源", active.length)}
        </div>
        <h2>最近任务</h2>
        ${table(["任务", "状态", "提交时间", "结果"], recent, "还没有任务，点上方「提交任务」开始")}
        ${leaseFeedError ? ctx.leaseFeedUnknown() : ctx.activeLeaseSection(leases)}`,
        true,
      ),
    );
  };
}

export function createReadSearchHandler(ctx: OverviewReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    const q = String((req.query as Record<string, string>).q ?? "").trim();
    if (q === "") return reply.redirect("/");
    // 前缀快捷跳转:输入已知 ID 形态直接落到对应页面,不做文本匹配
    const prefixHops: [RegExp, string][] = [
      [/^job-/i, "/jobs"],
      [/^(ni-|m-|img-)/i, "/images"],
      [/^(l-|i-|ins-|skey-)/i, "/leases"],
      [/^(local-|node)/i, "/nodes"],
    ];
    for (const [re, target] of prefixHops) {
      if (re.test(q)) return reply.redirect(target);
    }
    const low = q.toLowerCase();
    const hit = (v: unknown): boolean => String(v ?? "").toLowerCase().includes(low);
    const cpDown = `<p class="muted">控制面不可达</p>`;

    // 任务:全量拉取后按 幂等键 / job_id / 租户 过滤(不区分大小写,最多 10 条)。
    // S01 (#275): rows are additionally pinned to the caller's deployment
    // tenant — search never surfaces foreign-tenant jobs/leases to anyone.
    const pinnedTenant = ctx.tenantFilter(auth);
    let jobErr = false;
    let jobRows: string[][] = [];
    try {
      const jobs = asArray<JobLike>(await ctx.listJobs(), "jobs");
      jobRows = jobs
        .filter((j) => (j.spec?.job?.tenant ?? j.tenant ?? "default") === pinnedTenant)
        .filter((j) => hit(j.spec?.job?.idempotency_key) || hit(j.job_id ?? j.id) || hit(j.tenant) || hit(j.spec?.job?.tenant))
        .slice(0, 10)
        .map((j) => [
          `<a href="/jobs/${escAttr(j.job_id ?? j.id)}" class="mono">${esc(j.spec?.job?.idempotency_key ?? (j.job_id ?? j.id ?? "").slice(0, 12))}</a>`,
          pill(j.state),
          esc(j.spec?.job?.tenant ?? j.tenant ?? ""),
          fmtTime(j.created_at),
        ]);
    } catch {
      jobErr = true;
    }

    // 租约:lease_id / resource_id 包含
    let leaseErr = false;
    let leaseRows: string[][] = [];
    try {
      const leases = asArray<LeaseLike>(await ctx.listLeases(), "leases");
      leaseRows = leases
        .filter((l) => ctx.leaseTenant(l) === pinnedTenant)
        .filter((l) => hit(l.lease_id) || hit(l.resource_id))
        .slice(0, 10)
        .map((l) => [
          `<a href="/leases" class="mono">${esc(l.lease_id)}</a>`,
          pill(l.state),
          esc(l.provider),
          l.resource_id ? `<a href="/instances/${escAttr(l.resource_id)}" class="mono">${esc(l.resource_id)}</a>` : `<span class="muted">—</span>`,
          esc(l.region ?? ""),
        ]);
    } catch {
      leaseErr = true;
    }

    // 本机节点 / 镜像 / SSH 公钥:来自本地 dev runtime,按名称包含过滤
    const nodeRows = (ctx.localNodes() ?? [])
      .filter((n) => hit(n.node_id))
      .slice(0, 10)
      .map((n) => [`<a href="/nodes" class="mono">${esc(n.node_id)}</a>`, pill(n.running ? "online" : "offline"), `${esc(n.cpu)}核 / ${esc(n.memory_gib)}GB`]);
    const imageRows = (ctx.nodeImages() ?? [])
      .filter((r) => hit(r.revision_id) || hit(r.notes))
      .slice(0, 10)
      .map((r) => [`<a href="/images" class="mono">${esc(r.revision_id)}</a>`, fmtTime(r.created_at), esc(r.notes || "")]);
    const keyRows = (ctx.sshKeys() ?? [])
      .filter((k) => hit(k.name))
      .slice(0, 10)
      .map((k) => [`<a href="/settings" class="mono">${esc(k.name)}</a>`, k.source === "env" ? "环境变量" : "手工添加"]);

    const nothing = !jobErr && !leaseErr && jobRows.length + leaseRows.length + nodeRows.length + imageRows.length + keyRows.length === 0;
    const body = `<h1>搜索 “${esc(q)}”</h1>
      ${nothing ? `<div class="flash">没有匹配——试试 <code class="k">job-</code> / <code class="k">i-</code> / <code class="k">ni-</code> 等前缀,直接跳转任务/租约/镜像页。</div>` : ""}
      <h2>任务</h2>${jobErr ? cpDown : table(["任务", "状态", "租户", "提交时间"], jobRows, "没有匹配的任务")}
      <h2>租约</h2>${leaseErr ? cpDown : table(["租约", "状态", "云商", "实例", "区域"], leaseRows, "没有匹配的租约")}
      ${ctx.hasLocalNodes() ? `<h2>本机节点</h2>${table(["节点", "状态", "容量"], nodeRows, "没有匹配的节点")}` : ""}
      ${ctx.hasNodeImages() ? `<h2>镜像</h2>${table(["Revision", "创建于", "备注"], imageRows, "没有匹配的镜像")}` : ""}
      ${ctx.hasSshKeys() ? `<h2>SSH 公钥</h2>${table(["名称", "来源"], keyRows, "没有匹配的公钥")}` : ""}`;
    return reply.type("text/html").send(ctx.page(auth, `搜索 ${q}`, "", body));
  };
}
