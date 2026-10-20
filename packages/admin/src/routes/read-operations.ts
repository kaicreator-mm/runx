/** CQ05C: extracted seven existing operational/status GET handlers, F0 behavior preservation.
 * Auth/tenant, finite read capabilities and presentation belong to server.ts.
 * CQ07/CQ08 later own bounded inspection/probe changes. This registrar does not alter them.
 */
import type { FastifyRequest, FastifyReply } from "fastify";
import type { Dirent } from "node:fs";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { EcfError } from "@ecf/contracts";
import { card, esc, escAttr, fmtTime, pill, refreshButton, table } from "../pages.ts";
import { projectJobSummary, projectReuseSource } from "../ui/console-observations.ts";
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
    // The admin process runs ON the egress host: probe the local gost proxy
    // and report the shared-VPC wiring as seen from here.
    let proxyOk = false;
    let proxyLatencyMs: number | null = null;
    const t0 = Date.now();
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 2500);
      await fetch("http://172.17.0.62:3128/", { signal: controller.signal }).catch(() => undefined);
      // Any HTTP response (even 400) proves the listener is alive.
      proxyOk = Date.now() - t0 < 2500;
      proxyLatencyMs = Date.now() - t0;
    } catch {
      proxyOk = false;
    }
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
        <div class="lane"><h3>公网出口（管理主机，全平台共用）</h3><div class="nodes">
          <div class="node"><b>47.79.240.83</b><span>公网入口（CI/API/控制台/终端）</span></div>
          <div class="node"><b>172.17.0.62</b><span>VPC 内网地址（同 VPC 172.16/12）</span></div>
          <div class="node"><b>gost 正向代理 :3128</b><span>${proxyOk ? `✓ 在线（${proxyLatencyMs ?? "?"}ms）` : "✗ 不可达"} · 仅内网监听</span></div>
          <div class="node"><b>流量账</b><span>下载走出口入向（免费）；上行极小</span></div>
        </div></div>
        <div class="lane"><h3>弹性 Worker（无公网 IP，VPC 内网）</h3><div class="nodes">${workerNodes}</div></div>
        <div class="lane"><h3>链路说明</h3>
          <p class="muted" style="margin:4px 0">Worker → 控制面 gRPC：<code class="k">172.17.0.62:9000</code>（内网直连）</p>
          <p class="muted" style="margin:4px 0">Worker → 公网（git/npm/pypi）：<code class="k">http://172.17.0.62:3128</code>（经出口主机代理，no_proxy=172.16.0.0/12）</p>
          <p class="muted" style="margin:4px 0">浏览器 → Worker 网页终端：ttyd 槽位 <code class="k">/ws0-9</code>（出口主机内网中转 SSH，break-glass 高位端口）</p>
        </div>`,
        true,
      ),
    );
  };
}

/** Existing GET /storage — previous Fastify status/body ordering retained. */
export function createReadStorageHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    // Storage root layout is the CP's contract: jobs/{id}/artifacts|logs|source
    // plus evidence/. Admin runs on the same host — a directory walk is cheap.
    const root = "/var/lib/ecf/storage";
    let exists = true;
    try { statSync(root); } catch { exists = false; }
    let total = 0;
    const byKind = { artifacts: { bytes: 0, files: 0 }, logs: { bytes: 0, files: 0 }, source: { bytes: 0, files: 0 }, evidence: { bytes: 0, files: 0 } };
    let jobDirs = 0;
    if (exists) {
      const walk = (dir: string, kind: keyof typeof byKind | null, depth: number): void => {
        let entries: Dirent[] = [];
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const p = join(dir, e.name);
          if (e.isDirectory()) {
            const asKind = (n: string): keyof typeof byKind | null => (n === "artifacts" || n === "logs" || n === "source" || n === "evidence" ? n : null);
            if (depth === 1 && asKind(e.name)) { walk(p, asKind(e.name), depth + 1); continue; }
            if (depth === 0 && e.name === "jobs") { jobDirs = 0; walk(p, null, 1); continue; }
            if (depth === 0 && e.name === "evidence") { walk(p, "evidence", 1); continue; }
            if (depth === 1) jobDirs++;
            walk(p, kind, depth + 1);
          } else if (kind) {
            try { const b = statSync(p).size; const acc = byKind[kind]; if (acc) { acc.bytes += b; acc.files++; total += b; } } catch { /* raced */ }
          }
        }
      };
      walk(root, null, 0);
    }
    const mb = (b: number): string => (b >= 1024 * 1024 * 1024 ? (b / 1024 ** 3).toFixed(2) + " GB" : (b / 1024 ** 2).toFixed(1) + " MB");
    return reply.type("text/html").send(
      ctx.page(
        auth,
        "产物与日志",
        "storage",
        `<h1>存储（产物与日志）</h1>${refreshButton()}
        <p class="muted">fs 后端：<code class="k">${esc(root)}</code>${exists ? "" : "（目录不存在——控制面尚未产生数据）"} · 布局 jobs/{id}/artifacts|logs|source 与 evidence/，随租约/任务销毁不丢失（P7）。</p>
        <div class="cards">${card("总占用", exists ? mb(total) : "—")}${card("任务目录", jobDirs)}${card("产物文件", byKind.artifacts.files)}${card("日志文件", byKind.logs.files)}</div>
        ${table(["类别", "文件数", "大小"], [
          ["产物 artifacts", String(byKind.artifacts.files), mb(byKind.artifacts.bytes)],
          ["日志 logs", String(byKind.logs.files), mb(byKind.logs.bytes)],
          ["源码 source", String(byKind.source.files), mb(byKind.source.bytes)],
          ["证据 evidence", String(byKind.evidence.files), mb(byKind.evidence.bytes)],
        ])}`,
        true,
      ),
    );
  };
}

/** Existing GET /reports — previous Fastify status/body ordering retained. */
export function createReadReportsHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    const dir = ctx.reportsDir();
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse() : [];
    const rows = files.map((f) => {
      let summary = "";
      try {
        const j = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>;
        summary = String(j["verification"] ?? j["RESULT"] ?? "").slice(0, 80);
      } catch {
        summary = "（解析失败）";
      }
      return [`<a href="/reports/${escAttr(f)}" class="mono">${esc(f)}</a>`, esc(summary)];
    });
    return reply
      .type("text/html")
      .send(ctx.page(auth, "验证报告", "reports", `<h1>验证证据（verify-reports/）</h1>${table(["文件", "验证项"], rows)}`));
  };
}

/** Existing GET /reports/:file — previous Fastify status/body ordering retained. */
export function createReadReportFileHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    const file = basename((req.params as { file: string }).file);
    const path = join(ctx.reportsDir(), file);
    if (!existsSync(path) || !file.endsWith(".json")) {
      return reply.status(404).type("text/html").send(ctx.page(auth, "Not found", "reports", `<div class="flash err">报告不存在</div>`));
    }
    let content = "";
    try {
      content = JSON.stringify(JSON.parse(readFileSync(path, "utf8")), null, 1);
    } catch {
      content = readFileSync(path, "utf8");
    }
    return reply
      .type("text/html")
      .send(ctx.page(auth, file, "reports", `<h1>${esc(file)}</h1><pre class="evi">${esc(content)}</pre>`));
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
export function createReadSummaryHandler(ctx: OperationsReadPorts) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = ctx.requireViewer(req, reply);
    if (!auth) return reply;
    const tenant = ctx.tenantFilter(auth);
    const jobsRaw = await ctx.listJobs(tenant ? { tenant } : {}).catch(() => []);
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
