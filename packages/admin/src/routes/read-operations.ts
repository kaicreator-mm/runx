/** CQ05C: extracted seven existing operational/status GET handlers, F0 behavior preservation.
 * Auth/tenant, finite read capabilities and presentation belong to server.ts.
 * CQ07/CQ08 later own bounded inspection/probe changes. This registrar does not alter them.
 */
import type { FastifyRequest, FastifyReply } from "fastify";
import { EcfError } from "@ecf/contracts";
import { card, esc, escAttr, fmtTime, pill, refreshButton, table } from "../pages.ts";
import { projectJobSummary, projectReuseSource } from "../ui/console-observations.ts";
import { probeHttpListener } from "../inspection/listener-probe.ts";
import { inspectLocalStorage } from "../inspection/local-storage.ts";
import { listLocalReports, readLocalReport } from "../inspection/local-reports.ts";
import type { AuthCtx, JobLike, LeaseLike } from "../server.ts";

/** Named finite read ports; no raw CpClient/AdminStore/runtime or mutation handle. */
export interface OperationsReadPorts {
  requireViewer(req: FastifyRequest, reply: FastifyReply): AuthCtx | undefined;
  requireAdmin(req: FastifyRequest, reply: FastifyReply): AuthCtx | undefined;
  tenantFilter(auth: AuthCtx): string;
  cpError(error: unknown): string;
  listLeases(): Promise<unknown>;
  listJobs(params?: {tenant?: string}): Promise<unknown>;
  leaseTenant(lease: LeaseLike): string;
  leaseCost(lease: LeaseLike): {hourly:number|null;total:number;currency:string;hours:number};
  reportsDir(): string;
  listenerProbeUrl(): string | null;
  storageRoot(): string;
  effectiveTenant(): string | null;
  listAudit(): {at:string;actor:string;action:string;target:string;detail:string}[];
  page(auth: AuthCtx, title: string, active: string, body: string, refresh?: boolean): string;
}
function asArray<T>(value: unknown, key?: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (key && value && typeof value === "object" && Array.isArray((value as Record<string, unknown>)[key])) {
    return (value as Record<string, unknown[]>)[key] as T[];
  }
  return [];
}

/** Existing GET /network — previous Fastify status/body ordering retained. */
export function createReadNetworkHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    // CQ08: only a real HTTP Response establishes listener reachability.
    const configuredTarget = ctx.listenerProbeUrl();
    const listener = await probeHttpListener(configuredTarget);
    const listenerStatus = listener.state === "unknown" ? "未配置（未知）"
      : listener.state === "reachable"
        ? `已响应 HTTP ${listener.httpStatus ?? "?"}（仅证明监听器可达）`
        : "不可达（不能证明监听器健康）";
    // F299-01: render only the authenticated deployment tenant's workers.
    // CP outage is an error, never a false empty/zero result.
    const leasesRaw = (await ctx.listLeases().catch((err) => {
      throw new EcfError("provider_error", ctx.cpError(err));
    })) as { leases?: LeaseLike[] } | LeaseLike[];
    const workers = asArray<LeaseLike>(leasesRaw, "leases")
      .filter((l) => ctx.leaseTenant(l) === ctx.tenantFilter(auth))
      .filter((l) => !["Released", "Failed", "Lost"].includes(l.state));
    const workerNodes = workers.slice(0, 8).map((l) => {
      const cost = ctx.leaseCost(l);
      return `<div class="node"><b>${esc(l.resource_id ?? l.lease_id.slice(0, 12))}</b><span>${esc(l.region ?? "")} · ${esc(l.offer?.instance_type ?? l.resource_class)}${cost.hourly != null ? ` · ¥${cost.hourly.toFixed(4)}/h` : ""}</span></div>`;
    }).join("") || `<div class="node"><b>（无运行中 worker）</b><span>队列空闲时自动缩容到 0</span></div>`;
    return reply.type("text/html").send(
      ctx.page(
        auth,
        "出口与链路",
        "network",
        `<h1>网络（出口与链路）</h1>${refreshButton()}
        <div class="lane"><h3>HTTP 监听器可达性</h3><div class="nodes">
          <div class="node"><b>${configuredTarget ? esc(configuredTarget) : "未配置监听器"}</b>
            <span>${esc(listenerStatus)}${listener.latencyMs != null ? ` · ${listener.latencyMs}ms` : ""}</span></div>
        </div></div>
        <div class="lane"><h3>弹性 Worker（无公网 IP，VPC 内网）</h3><div class="nodes">${workerNodes}</div></div>
        <div class="lane"><h3>探测边界</h3>
          <p class="muted">HTTP 监听端点响应只代表监听器可达，不代表公网出口、DNS、SSH、云环境或端到端部署合格。</p>
        </div>`,
        true,
      ),
    );
  };
}

/** Existing GET /storage — previous Fastify status/body ordering retained. */
/** CQ07A: Admin-only storage-wide inspection; deny before ANY filesystem IO. */
export function createReadStorageHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireAdmin(req, reply);
    if (!auth) return reply;
    const root = ctx.storageRoot();
    const result = await inspectLocalStorage(root);
    const mb = (bytes: number): string => bytes >= 1024 ** 3
      ? (bytes / 1024 ** 3).toFixed(2) + " GB"
      : (bytes / 1024 ** 2).toFixed(1) + " MB";
    const state = result.state === "complete" ? "完整"
      : result.state === "truncated" ? "不完整（截断）" : "不可用（未知）";
    // A partial/failed inspection can NEVER be reported as a zero total.
    const totals = result.state === "complete" ? result.totals : null;
    const details = totals == null
      ? `<p class="muted">未获得可信总量：${esc(result.reason ?? "检查不完整")}。已检查条目数 ${result.scannedEntries}，错误 ${result.errors}；请勿将未知解读为零。</p>`
      : `<div class="cards">${card("总占用", mb(totals.totalBytes))}${card("任务目录", totals.jobDirs)}${card("产物文件", totals.byKind.artifacts.files)}${card("日志文件", totals.byKind.logs.files)}</div>`
        + table(["类别", "文件数", "大小"], (["artifacts", "logs", "source", "evidence"] as const).map((kind) => [
          esc(kind), String(totals.byKind[kind].files), mb(totals.byKind[kind].bytes),
        ]));
    return reply.type("text/html").send(ctx.page(
      auth, "产物与日志", "storage",
      `<h1>存储（管理员范围内的本地检查）</h1>${refreshButton()}
       <p class="muted">检查状态：${esc(state)}。文件路径范围：${esc(root)}。此处不按目录名推断租户归属。</p>${details}`,
      true,
    ));
  };
}
/** Existing GET /reports — previous Fastify status/body ordering retained. */
/** CQ07B — reports retain existing VIEWER authorization but no sync IO. */
export function createReadReportsHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    const result = await listLocalReports(ctx.reportsDir());
    const state = result.state === "complete" ? "完整"
      : result.state === "truncated" ? "不完整（部分报告未检查）" : "不可用（未知）";
    const rows = result.reports.map(({ name, summary }) => [
      `<a href="/reports/${encodeURIComponent(name)}" class="mono">${esc(name)}</a>`,
      esc(summary),
    ]);
    const warning = result.state === "complete" ? "" :
      `<p class="flash err">报告检查${esc(state)}：${esc(result.reason ?? "读取不完整")}；` +
      "显示的报告仅为已验证的部分结果，不代表全部报告，更不代表没有报告。</p>";
    return reply.type("text/html").send(ctx.page(
      auth, "验证报告", "reports",
      `<h1>验证证据（reports）</h1><p class="muted">检查状态：${esc(state)}；已检查 ${result.examined} 个目录项。</p>` +
      warning + table(["文件", "验证项"], rows, result.state === "complete" ? "暂无报告" : "未能完整读取报告"),
    ));
  };
}

/** CQ07B — finite pinned open, JSON-only redacted details, no path traversal. */
export function createReadReportFileHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    const file = (req.params as { file: string }).file ?? "";
    const report = await readLocalReport(ctx.reportsDir(), file);
    if (report.state !== "complete" || report.content === null || report.name === null) {
      const status = report.state === "not_found" ? 404
        : report.state === "too_large" ? 413 : report.state === "invalid" ? 422 : 503;
      const title = status === 404 ? "报告不存在" :
        status === 413 ? "报告超过安全大小限制" :
        status === 422 ? "报告 JSON 解析失败" : "报告暂不可用（未知）";
      return reply.status(status).type("text/html").send(
        ctx.page(auth, "Not found", "reports", `<div class="flash err">${esc(title)}</div>`),
      );
    }
    return reply.type("text/html").send(ctx.page(
      auth, report.name, "reports",
      `<h1>${esc(report.name)}</h1><pre class="evi">${esc(report.content)}</pre>`,
    ));
  };
}
/** Existing GET /audit — previous Fastify status/body ordering retained. */
export function createReadAuditHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireAdmin(req, reply);
    if (!auth) return reply;
    const rows = ctx.listAudit().map((e) => [
      fmtTime(e.at),
      esc(e.actor),
      pill(e.action),
      `<span class="mono" data-copy>${esc(e.target)}</span>`,
      esc(e.detail),
    ]);
    return reply
      .type("text/html")
      .send(
        ctx.page(
          auth,
          "审计日志",
          "audit",
          `<h1>审计日志</h1>
        <p class="muted">管理端所有改变状态的操作都会记录在案（最近 200 条，新的在前）。点击「对象」可复制，15 秒自动刷新。</p>
        ${table(["时间", "操作者", "动作", "对象", "说明"], rows, "暂无记录")}`,
          true,
        ),
      );
  };
}

/** Existing GET /api/v1/summary — previous Fastify status/body ordering retained. */
/** T01 (#604) F-A03: a CP failure is UNKNOWN, never an empty job set — the
 * client must receive an explicit failure marker (503) so it preserves,
 * rather than clears, failure indicators on data it never received. */
export function createReadSummaryHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    const tenant = ctx.tenantFilter(auth);
    let jobsRaw: unknown;
    try {
      jobsRaw = await ctx.listJobs(tenant ? { tenant } : {});
    } catch (err) {
      return reply.status(503).send({
        ok: false,
        error: { code: "unavailable", message: ctx.cpError(err) },
      });
    }
    const jobs = asArray<JobLike>(jobsRaw, "jobs");
    const byState: Record<string, number> = {};
    for (const j of jobs) byState[j.state ?? "?"] = (byState[j.state ?? "?"] ?? 0) + 1;
    return { jobs_total: jobs.length, by_state: byState, at: new Date().toISOString() };
  };
}

/** Existing GET /api/v1/console/observations — previous Fastify status/body ordering retained. */
export function createReadConsoleObservationsHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    // W01 security pin: even historical accounts with a valid session must
    // never turn a foreign AdminStore tenant into a CP owner read. Neither
    // the browser nor an old persisted user row may select a deployment.
    const effectiveTenant = ctx.effectiveTenant();
    if (!effectiveTenant) {
      return reply.status(503).send({
        ok: false, error: { code: "unavailable", message: "deployment-effective tenant is not configured" },
      });
    }
    if (auth.user.tenant !== effectiveTenant) {
      return reply.status(403).send({
        ok: false, error: { code: "forbidden", message: "deployment tenant mismatch" },
      });
    }
    const tenant = effectiveTenant;
    const observedAt = new Date().toISOString();
    let jobs;
    try {
      const raw = await ctx.listJobs({ tenant });
      const rows = asArray<JobLike>(raw, "jobs")
        .filter((j) => (j.spec?.job?.tenant ?? j.tenant ?? "default") === tenant);
      jobs = projectJobSummary({
        tenant, outcome: { kind: "ok" as const, value: rows, observedAt },
        now: observedAt, maxAgeSeconds: 60,
      });
    } catch {
      jobs = projectJobSummary({
        tenant, outcome: { kind: "transport_error" as const, message: "CP owner unavailable" },
      });
    }
    // Reuse has no authenticated owner port yet; never promote arbitrary
    // client-provided hits, saved_bytes, or weak telemetry labels to KNOWN.
    const reuse = (["oci", "npm", "pypi"] as const).map((ecosystem) =>
      projectReuseSource({ ecosystem, tenant, telemetry: null, configured: false, supported: false }),
    );
    return reply.send({ jobs, reuse });
  };
}
