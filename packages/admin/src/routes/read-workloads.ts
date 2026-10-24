/** CQ05B extracted GET /jobs read handler; no route mutation or side-effect capability. */
import type { FastifyReply, FastifyRequest } from "fastify";
import { EcfError } from "@ecf/contracts";
import { card, esc, escAttr, flash, fmtTime, pager, paginate, pill, refreshButton, table } from "../pages.ts";
import type { AuthCtx, JobLike, LeaseLike } from "../server.ts";
import type { AdminRuntime } from "../server-types.ts";

/** Finite typed read method; a whole CP client or arbitrary transport is prohibited. */
export interface JobsReadPort {
  listJobs(params: { state?: string; tenant: string }): Promise<unknown>;
}
/** Server-owned authorization/tenant decisions are injected, never recomputed. */
export interface JobsReadAuthorization {
  requireViewer(req: FastifyRequest, reply: FastifyReply): AuthCtx | undefined;
  tenantFilter(auth: AuthCtx): string;
  canOperate(auth: AuthCtx): boolean;
}
/** Presentation-owned functions preserve exactly the legacy HTML and CSRF. */
export interface JobsReadPresentation {
  page(auth: AuthCtx, title: string, active: string, body: string, refresh?: boolean): string;
  csrfField(auth: AuthCtx): string;
  cpError(error: unknown): string;
}

/**
 * T06 F-G02: the Admin log view is a bounded incremental page, never a
 * whole-history transfer. Every render and every 3s follow poll transfers at
 * most this many entries; the browser follow continues from the rendered
 * `data-last-seq` cursor. Well below the CP log limit ceiling.
 */
export const JOB_LOG_PAGE_LIMIT = 200;

/**
 * T06 F-G02 continuation cursor. The CP/store predicate is `seq > after_seq`
 * (log seqs are 0-based), so the FIRST window must omit the cursor entirely —
 * a literal 0 would silently skip seq 0. Garbage/hostile values fall back to
 * the beginning; a present value is a real boundary (0 included, e.g. the
 * second window after seq 0).
 */
function parseAfterSeq(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function asArray<T>(value: unknown, key?: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (key && value && typeof value === "object" && Array.isArray((value as Record<string, unknown>)[key])) {
    return (value as Record<string, unknown[]>)[key] as T[];
  }
  return [];
}

export function createReadJobsHandler(
  reads: JobsReadPort,
  authz: JobsReadAuthorization,
  present: JobsReadPresentation,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = authz.requireViewer(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    // S01 (#275): the tenant query parameter is dead — every caller (admin
    // included) is pinned to the deployment-effective tenant; no foreign
    // lookup is ever issued from this page.
    const tenant = authz.tenantFilter(auth);
    const jobsRaw = await reads.listJobs({ state: q.state || undefined, tenant }).catch((err) => {
      throw new EcfError("provider_error", present.cpError(err));
    });
    const jobs = asArray<JobLike>(jobsRaw, "jobs");
    const resultCell = (j: JobLike): string => {
      if (j.result?.exit_code != null) return `${(j.result.exit_code as number) === 0 ? "✓" : "✗"} 退出码 ${esc(j.result.exit_code)}`;
      if (j.state === "Failed") return esc(String(j.result?.message ?? "失败").slice(0, 60));
      return "—";
    };
    const rows = jobs.map((j) => [
      `<a href="/jobs/${escAttr(j.job_id ?? j.id)}" class="mono">${esc(j.spec?.job?.idempotency_key ?? (j.job_id ?? j.id ?? "").slice(0, 12))}</a>`,
      pill(j.state),
      fmtTime(j.created_at),
      resultCell(j),
      authz.canOperate(auth) && !["Completed", "Failed", "Interrupted", "Cancelled"].includes(j.state ?? "")
        ? `<form method="post" action="/jobs/${escAttr(j.job_id ?? j.id ?? "")}/cancel" class="inline">${present.csrfField(auth)}<button class="danger" type="submit">取消</button></form>`
        : "",
    ]);
    const states = ["", "Queued", "Placing", "Acquiring", "Preparing", "Running", "Collecting", "Completed", "Failed", "Interrupted", "Cancelled"];
    const stateLabel = (s: string): string => (s === "" ? "全部状态" : s);
    const filter = `<form method="get" class="form-row">
      <select name="state">${states.map((s) => `<option value="${s}"${q.state === s ? " selected" : ""}>${stateLabel(s)}</option>`).join("")}</select>
      <button type="submit" class="ghost">筛选</button>
      ${authz.canOperate(auth) ? `<a href="/jobs/new" class="btn">＋ 提交任务</a>` : ""}
    </form>`;
    return reply.type("text/html").send(
      present.page(
        auth,
        "任务",
        "jobs",
        `<h1>任务</h1>${filter}${flash("err", q.err)}${flash("ok", q.ok)}${table(["任务", "状态", "提交时间", "结果", "操作"], rows, "还没有任务，点「＋ 提交任务」开始")}`,
        true,
      ),
    );
  };
}

/** Additional finite read capabilities for existing GET workload routes only. */
export interface WorkloadReadContext extends JobsReadAuthorization, JobsReadPresentation {
  requireOperator(req: FastifyRequest, reply: FastifyReply): AuthCtx | undefined;
  getJob(id: string): Promise<unknown>;
  /** T06 F-G02: bounded incremental log page (afterSeq cursor + limit cap). */
  getJobLogs(id: string, afterSeq?: number, limit?: number): Promise<unknown>;
  getJobEvidence(id: string): Promise<unknown>;
  getJobArtifacts(id: string): Promise<unknown>;
  listLeases(): Promise<unknown>;
  leaseTenant(lease: LeaseLike): string;
  leaseCost(lease: LeaseLike): {hourly:number|null;total:number;currency:string;hours:number};
  sshAccessAvailable(): boolean;
  webSshAvailable(): boolean;
  /** Read current capability presence per request; absence is explicit. */
  sshKeys?: () => ReturnType<NonNullable<AdminRuntime["sshKeys"]>["list"]> | undefined;
  providers(): AdminRuntime["providers"];
  submitDefaults(): {provider:string;regions:string[]};
  errFlash(error?: string): string;
  page403(auth: AuthCtx): string;
  estimatedCost(evidence: unknown): {total:number;currency:string;elastic:boolean}|null;
  jobSteps(state?: string): string;
}
export function createReadNewJobHandler(ctx: WorkloadReadContext) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireOperator(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    if (q.mode === "json") {
      const sample = JSON.stringify(
        {
          job: { idempotency_key: `admin-${Date.now()}`, tenant: ctx.tenantFilter(auth) },
          compute: { cpu: 2, memory_gib: 4, max_seconds: 600, interruptible: true },
          runtime: { image: "registry.internal/example/node", digest: `sha256:${"0".repeat(64)}` },
          network: { egress_class: "registries" },
          execution: { command: ["node", "-e", "console.log('hello')"], timeout_seconds: 300, side_effects: "none" },
        },
        null,
        1,
      );
      return reply.type("text/html").send(
        ctx.page(
          auth,
          "提交 Job",
          "jobs",
          `<h1>提交 Job（JSON）</h1>${ctx.errFlash(q.err)}${flash("ok", q.ok)}
          <p class="muted"><a href="/jobs/new">← 返回简易表单</a> · JobSpec 全字段见 docs/USAGE.md</p>
          <form method="post" action="/jobs">
            ${ctx.csrfField(auth)}
            <input type="hidden" name="mode" value="json">
            <textarea name="spec" rows="18" required>${esc(sample)}</textarea>
            <div class="form-row"><button type="submit">提交（幂等键去重, AC8）</button></div>
          </form>`,
        ),
      );
    }
    const key = `admin-${Date.now()}`;
    const d = ctx.submitDefaults();
    // 报价页「用此规格」带 cpu/mem/regions 查询参数进来，回填资源输入框（非法值回落默认）
    const qCpu = Number(q.cpu);
    const qMem = Number(q.mem);
    const cpuVal = Number.isFinite(qCpu) && qCpu > 0 ? String(qCpu) : "2";
    const memVal = Number.isFinite(qMem) && qMem > 0 ? String(qMem) : "4";
    const sshKeys = ctx.sshKeys?.() ?? [];
    const sshSelect =
      sshKeys.length > 0
        ? `<div class="form-row">
            SSH 公钥
            <select name="ssh_key">
              <option value="">默认（平台默认公钥）</option>
              ${sshKeys.map((k) => `<option value="${escAttr(k.name)}"${q.ssh_key === k.name ? " selected" : ""}>${esc(k.name)}${k.isDefault ? "（默认）" : ""}</option>`).join("")}
            </select>
            <span class="muted">创建弹性实例时绑定该密钥（云资源页可临时放行 SSH 登录）</span>
          </div>`
        : "";
    return reply.type("text/html").send(
      ctx.page(
        auth,
        "提交任务",
        "jobs",
        `<h1>提交任务</h1>${ctx.errFlash(q.err)}${flash("ok", q.ok)}
        <p class="muted">填「要执行的命令」和所需资源即可，其余保持默认。任务会优先调度到固定池节点，不够时溢出到云。</p>
        <form method="post" action="/jobs">
          ${ctx.csrfField(auth)}
          <input type="hidden" name="mode" value="form">
          <div class="form-row">
            <input name="idempotency_key" placeholder="任务名（留空自动生成）" value="${escAttr(key)}" style="flex:1;min-width:240px">
          </div>
          <div class="form-row"><input name="command" required placeholder='要执行的命令，如 node -e "console.log(1)"（引号可分组参数）' style="flex:1;min-width:70%"></div>
          <div class="form-row">
            <input name="cpu" type="number" min="1" value="${escAttr(cpuVal)}" required style="width:80px"> 核 CPU
            <input name="memory_gib" type="number" min="0.5" step="0.5" value="${escAttr(memVal)}" required style="width:80px"> GB 内存
            <input name="timeout_seconds" type="number" min="1" value="600" required style="width:90px"> 秒最长运行
          </div>
          <details><summary>高级选项</summary>
            <div class="form-row" style="margin-top:10px">
              <label style="color:var(--muted)"><input type="checkbox" name="interruptible" checked> 允许被中断（可用更便宜的云 Spot 机器）</label>
            </div>
            <div class="form-row">
              云厂商
              <select name="provider">
                <option value="">不限（固定池优先，溢出选最优）</option>
                ${(ctx.providers()?.length ? ctx.providers()! : [{ name: "aliyun" }, { name: "tencent" }]).map((p) => `<option value="${escAttr(p.name)}"${(q.provider || d.provider) === p.name ? " selected" : ""}>${esc(p.name)}</option>`).join("")}
              </select>
              区域 <input name="regions" placeholder="留空=主地域；多个用逗号分隔" value="${escAttr(q.regions || d.regions.join(", "))}" style="flex:1;min-width:200px">
            </div>
            ${sshSelect}
            <p class="muted">指定云厂商后，固定池（本机/常驻节点）不受影响，仅云上弹性机器限定为该厂商。</p>
            <div class="form-row"><input name="image" value="registry.internal/example/node" placeholder="容器镜像（本地进程运行时仅记录身份）" style="flex:1"></div>
          </details>
          <div class="form-row"><button type="submit">提交任务</button>　<a href="/jobs/new?mode=json">JSON 高级模式 →</a>（全部字段）</div>
        </form>`,
      ),
    );
  };
}

export function createReadJobDetailHandler(ctx: WorkloadReadContext) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id: string }).id;
    let job: JobLike & { lease?: unknown; placement?: unknown };
    try {
      job = (await ctx.getJob(id)) as typeof job;
    } catch (err) {
      return reply.status(404).type("text/html").send(ctx.page(auth, "Not found", "jobs", `<div class="flash err">${esc(ctx.cpError(err))}</div>`));
    }
    const j = (job as { job?: JobLike }).job ?? job;
    // S01 (#275): tenant isolation for EVERY role — a guessed foreign job id
    // is denied (typed 403) before the logs/evidence/artifacts fan-out below.
    const jobTenant = j.spec?.job?.tenant ?? j.tenant ?? "default";
    if (jobTenant !== auth.user.tenant) {
      return reply.status(403).type("text/html").send(ctx.page403(auth));
    }
    // T06 F-G02: bounded incremental log window — `?after_seq` is the
    // continuation cursor (validated; absent/garbage = first window from the
    // very beginning), the page size is server-fixed.
    const afterSeq = parseAfterSeq((req.query as Record<string, unknown>).after_seq);
    const [logsRaw, evidenceRaw, artifactsRaw] = await Promise.all([
      ctx.getJobLogs(id, afterSeq, JOB_LOG_PAGE_LIMIT).catch(() => undefined),
      ctx.getJobEvidence(id).catch(() => undefined),
      ctx.getJobArtifacts(id).catch(() => undefined),
    ]);
    const logEntries = asArray<{ seq?: number; stream?: string; text?: string; at?: string }>(logsRaw, "logs");
    const lastLog = logEntries.length > 0 ? logEntries[logEntries.length - 1] : undefined;
    const lastSeq = lastLog && Number.isSafeInteger(lastLog.seq) ? (lastLog as { seq: number }).seq : undefined;
    const firstSeq = logEntries.length > 0 && Number.isSafeInteger(logEntries[0]?.seq)
      ? (logEntries[0] as { seq: number }).seq
      : undefined;
    // Follow-loop cursor rendered back to the browser: the last seq seen, or
    // "" for "beginning" when the first window was empty (never a literal 0 —
    // that would skip seq 0 once logs appear).
    const cursorAttr = lastSeq !== undefined ? String(lastSeq) : afterSeq !== undefined ? String(afterSeq) : "";
    const logs = logEntries
      .map((l) => `<div class="${escAttr(l.stream ?? "")}"><span class="muted">${esc(String(l.at ?? "").slice(11, 19))}</span> ${esc(l.text)}</div>`)
      .join("");
    // History pager: bounded windows only, anchored on the continuation
    // cursor. Under `seq > after_seq` the correct next-window cursor is the
    // LAST SEQ of this window (after_seq=lastSeq+1 would skip that entry).
    const jobBase = `/jobs/${escAttr(id)}`;
    const olderLink = typeof afterSeq === "number" && afterSeq > 0
      ? (afterSeq - JOB_LOG_PAGE_LIMIT > 0
          ? `<a class="pg" href="${jobBase}?after_seq=${afterSeq - JOB_LOG_PAGE_LIMIT}">‹ 更早</a>`
          : `<a class="pg" href="${jobBase}">‹ 更早</a>`)
      : `<span class="pg muted">‹ 更早</span>`;
    const newerLink = logEntries.length === JOB_LOG_PAGE_LIMIT && lastSeq !== undefined
      ? `<a class="pg" href="${jobBase}?after_seq=${lastSeq}">更新 ›</a>`
      : `<span class="pg muted">更新 ›</span>`;
    const rangeLabel = firstSeq !== undefined && lastSeq !== undefined
      ? `<span class="pg muted">seq ${firstSeq}–${lastSeq}${afterSeq === undefined ? "（最早）" : ""}</span>`
      : "";
    const artifacts = asArray<{ id?: string; kind?: string; uri?: string; size_bytes?: number | null; sha256?: string | null }>(artifactsRaw, "artifacts").map((a) => [
      esc(a.kind ?? ""),
      `<span class="mono">${esc(a.uri ?? "")}</span>`,
      esc(a.size_bytes ?? ""),
      `<span class="mono">${esc((a.sha256 ?? "").slice(0, 16))}…</span>`,
    ]);
    const spec = j.spec;
    const cost = ctx.estimatedCost(evidenceRaw);
    const costCards = cost
      ? `<div class="cards">${card("估算成本", `${cost.total} ${cost.currency}`.trim())}${card("计费", cost.elastic ? "弹性云（Spot 优先）" : "固定池")}</div>`
      : "";
    const cancelBtn =
      ctx.canOperate(auth) && !["Completed", "Failed", "Interrupted", "Cancelled"].includes(j.state ?? "")
        ? `<form method="post" action="/jobs/${escAttr(id)}/cancel" class="inline">${ctx.csrfField(auth)}<button class="danger" type="submit">取消任务</button></form>`
        : "";
    const bodyHtml = `
      <h1>任务 <span class="mono" data-copy title="点击复制">${esc(j.spec?.job?.idempotency_key ?? id.slice(0, 12))}</span> ${pill(j.state)}</h1>
      ${ctx.jobSteps(j.state)}
      <p class="muted">提交于 ${fmtTime(j.created_at)}${j.updated_at ? ` · 更新于 ${fmtTime(j.updated_at)}` : ""} · 第 ${esc(j.attempt ?? 1)} 次尝试 · 租户 <code class="k">${esc(j.spec?.job?.tenant ?? j.tenant ?? "")}</code>${j.lease_id ? ` · 运行在租约 <a href="/leases" title="前往云资源页"><span class="mono" data-copy title="点击复制">${esc(j.lease_id.slice(0, 14))}…</span></a>` : ""}</p>
      <div class="form-row">${cancelBtn}</div>
      <h2>运行输出</h2>
      <p class="muted">日志 3 秒自动跟随（上滚暂停；分页加载，每次最多 ${JOB_LOG_PAGE_LIMIT} 条）</p>
      <div class="pager">${olderLink}${newerLink}${rangeLabel}</div>
      <div class="logs" id="logs" data-follow="1" data-last-seq="${escAttr(cursorAttr)}">${logs || '<span class="muted">（暂无输出）</span>'}</div>
      ${costCards}
      <h2>结果</h2>
      <pre class="evi">${esc(JSON.stringify(j.result ?? { state: j.state, attempt: j.attempt, lease_id: j.lease_id }, null, 1))}</pre>
      <h2>产物</h2>
      ${table(["类型", "位置", "大小", "校验 (sha256)"], artifacts, "该任务没有产物")}
      <details>
        <summary>调度依据（Placement Evidence）——为什么用这台机器</summary>
        <pre class="evi">${esc(evidenceRaw ? JSON.stringify(evidenceRaw, null, 1) : "（暂无）")}</pre>
      </details>
      <details>
        <summary>任务规格（JobSpec 原始 JSON）</summary>
        <pre class="evi">${esc(JSON.stringify(spec, null, 1))}</pre>
      </details>`;
    return reply.type("text/html").send(ctx.page(auth, `任务 ${id.slice(0, 12)}`, "jobs", bodyHtml, !["Completed", "Failed", "Interrupted", "Cancelled"].includes(j.state ?? "")));
  };
}

export function createReadLeasesHandler(ctx: WorkloadReadContext) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    const leasesRaw = (await ctx.listLeases().catch((err) => {
      throw new EcfError("provider_error", ctx.cpError(err));
    })) as { leases?: LeaseLike[] } | LeaseLike[];
    const leases = asArray<LeaseLike>(leasesRaw, "leases");
    // S01 (#275): tenant pin for EVERY role — admins see their own deployment
    // tenant only (guessed foreign lease ids stay invisible).
    const scoped = leases.filter((l) => ctx.leaseTenant(l) === auth.user.tenant);
    // ① newest first + paginated
    const ordered = [...scoped].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
    const PAGE_SIZE = 20;
    const { slice, page: pageNum, total } = paginate(ordered, q.page, PAGE_SIZE);
    const liveCount = ordered.filter((l) => !["Released", "Failed", "Lost"].includes(l.state)).length;
    const liveSpend = ordered
      .filter((l) => !["Released", "Failed", "Lost"].includes(l.state))
      .reduce((acc, l) => acc + ctx.leaseCost(l).total, 0);
    const rows = slice.map((l) => {
      const cost = ctx.leaseCost(l);
      const costCell =
        cost.hourly != null
          ? `<div>¥${cost.hourly.toFixed(4)}/h</div><div class="muted">累计 ¥${cost.total.toFixed(3)} · ${cost.hours.toFixed(1)}h</div>`
          : `<span class="muted">—</span>`;
      return [
        `<span class="mono" data-copy title="点击复制">${esc(l.lease_id.slice(0, 14))}…</span>`,
        pill(l.state),
        esc(l.purpose === "woodpecker" ? "CI 执行器" : (l.purpose ?? "任务")),
        esc(l.provider),
        esc(l.resource_class),
        esc(l.region ?? ""),
        l.resource_id ? `<a href="/instances/${escAttr(l.resource_id)}" class="mono" title="实例详情">${esc(l.resource_id)}</a>` : `<span class="muted">—</span>`,
        fmtTime(l.expires_at),
        costCell,
        [
          ctx.canOperate(auth) && !["Released", "Failed", "Lost"].includes(l.state)
            ? `<form method="post" action="/leases/${escAttr(l.lease_id)}/release" class="inline">${ctx.csrfField(auth)}<input type="hidden" name="reason" value="admin manual release"><button class="danger" type="submit">释放</button></form>`
            : "",
          ctx.sshAccessAvailable() && auth.user.role === "admin" && l.resource_id && !["Released", "Failed", "Lost"].includes(l.state)
            ? `<form method="post" action="/leases/${escAttr(l.lease_id)}/ssh-open" class="inline">${ctx.csrfField(auth)}<input name="source_ip" placeholder="你的出口 IP" required size="12" style="width:130px;padding:4px 6px" data-remember><button type="submit" title="临时放行 SSH（随机高端口 + 临时公网 IP）">SSH ▸</button></form>` +
              `<form method="post" action="/leases/${escAttr(l.lease_id)}/ssh-close" class="inline">${ctx.csrfField(auth)}<button class="ghost" type="submit" title="撤销放行并释放临时 EIP">关闭</button></form>`
            : "",
          ctx.webSshAvailable() && ctx.canOperate(auth) && l.resource_id && !["Released", "Failed", "Lost"].includes(l.state)
            ? `<form method="post" action="/leases/${escAttr(l.lease_id)}/webssh" class="inline" target="_blank">${ctx.csrfField(auth)}<button type="submit" title="浏览器终端（经管理主机内网中转，15 分钟空闲自动断开）">⌨ 终端</button></form>` +
              `<form method="post" action="/leases/${escAttr(l.lease_id)}/webssh-close" class="inline">${ctx.csrfField(auth)}<button class="ghost" type="submit" title="立即关闭网页终端">断开</button></form>`
            : "",
        ].filter(Boolean).join(" "),
      ];
    });
    return reply
      .type("text/html")
      .send(
        ctx.page(
          auth,
          "云资源",
          "leases",
          `<h1>云资源（弹性租约）</h1>
          ${ctx.errFlash(q.err)}${flash("ok", q.ok)}
          <p class="muted">固定池不够用时，系统会在云端临时开通机器（优先 Spot），任务结束后自动释放。这里查看/管理这些租约。共 ${total} 条（运行中 ${liveCount} 台，累计费用 ¥${liveSpend.toFixed(3)}），按创建时间倒序。</p>
          ${ctx.sshAccessAvailable() ? `<p class="muted">SSH ▸：临时放行 SSH——随机高端口只对你的出口 IP 开放，实例无公网 IP 时自动临时绑定 EIP（关闭时释放）。需要在配置里设置 SSH 公钥（<code class="k">ssh.publicKey</code>）并在镜像内应用端口（scripts/node-image-prepare.sh）。</p>` : ""}
          ${refreshButton()}
          ${table(["租约", "状态", "用途", "云商", "规格", "区域", "实例", "到期时间", "费用", "操作"], rows)}
          ${pager("/leases", pageNum, PAGE_SIZE, total)}`,
          true,
        ),
      );
  };
}
