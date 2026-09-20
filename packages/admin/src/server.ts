/**
 * ECF Admin backend — Fastify server: login/session auth, RBAC
 * (admin/operator/viewer), tenant scoping, server-rendered pages for
 * jobs/leases/pool/woodpecker/users/tokens/verification-reports.
 */
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { EcfError } from "@ecf/contracts";
import { AdminStore } from "./users.ts";
import type { AdminRole, AdminUser } from "./users.ts";
import { CpClient, CpError } from "./cp-client.ts";
import { layout, table, pill, card, flash, esc, escAttr } from "./pages.ts";

export const AdminServerConfigSchema = z.object({
  host: z.string().default("127.0.0.1"),
  port: z.number().int().min(0).max(65535).default(8788),
  dbPath: z.string().default(".ecf/admin.sqlite"),
  controlPlaneUrl: z.string().default("http://127.0.0.1:8787"),
  controlPlaneAdminToken: z.string().default(""),
  reportsDir: z.string().default("verify-reports"),
  bootstrapPassword: z.string().nullish(),
  autoRefreshSeconds: z.number().int().positive().default(15),
});
export type AdminServerConfig = z.infer<typeof AdminServerConfigSchema>;

interface AuthCtx {
  user: AdminUser;
  csrf: string;
  via: "session" | "token";
}

const ROLE_RANK: Record<AdminRole, number> = { viewer: 0, operator: 1, admin: 2 };

function parseCookies(req: FastifyRequest): Record<string, string> {
  const header = req.headers.cookie ?? "";
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function asArray<T>(value: unknown, key?: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (key && value && typeof value === "object" && Array.isArray((value as Record<string, unknown>)[key])) {
    return (value as Record<string, unknown[]>)[key] as T[];
  }
  return [];
}

interface JobLike {
  job_id?: string;
  id?: string;
  state?: string;
  tenant?: string;
  created_at?: string;
  updated_at?: string;
  attempt?: number;
  spec?: { job?: { idempotency_key?: string; tenant?: string; source?: string }; compute?: { cpu?: number; memory_gib?: number }; runtime?: { image?: string; digest?: string }; execution?: { command?: string[] } };
  lease_id?: string | null;
  result?: { state?: string; exit_code?: number | null; message?: string | null } | null;
}

interface LeaseLike {
  lease_id: string;
  state: string;
  provider: string;
  resource_class: string;
  resource_id?: string | null;
  region?: string | null;
  purpose?: string;
  billing?: string;
  expires_at?: string;
  epoch?: number;
  tenant?: string;
}

export function createAdminServer(configInput: Partial<AdminServerConfig> = {}): {
  app: FastifyInstance;
  store: AdminStore;
  config: AdminServerConfig;
} {
  const config = AdminServerConfigSchema.parse(configInput);
  const store = new AdminStore(config.dbPath);
  const bootstrap = store.ensureBootstrapAdmin(config.bootstrapPassword ?? undefined);
  let showBootstrapHint = bootstrap.created;
  const cp = new CpClient(config.controlPlaneUrl, { adminToken: config.controlPlaneAdminToken });
  const app = Fastify({ logger: false });

  // HTML forms post application/x-www-form-urlencoded; Fastify doesn't parse it
  // out of the box (would 415 without this).
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  // ---- auth helpers ---------------------------------------------------------

  function authFrom(req: FastifyRequest): AuthCtx | undefined {
    const bearer = /^Bearer\s+(.+)$/.exec(req.headers.authorization ?? "");
    if (bearer) {
      const owner = store.resolveApiToken(bearer[1] as string);
      if (owner) {
        return {
          user: { id: -1, username: `token:${owner.name}`, role: owner.role, tenant: owner.tenant, created_at: "", disabled: false },
          csrf: "",
          via: "token",
        };
      }
      return undefined;
    }
    const token = parseCookies(req)["ecf_session"];
    if (!token) return undefined;
    const session = store.getSession(token);
    if (!session) return undefined;
    return { user: session.user, csrf: session.csrf, via: "session" };
  }

  function requireRole(min: AdminRole) {
    return (req: FastifyRequest, reply: FastifyReply): AuthCtx | undefined => {
      const auth = authFrom(req);
      if (!auth) {
        if (req.method === "GET" && !req.url.startsWith("/api/")) {
          void reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);
        } else {
          void reply.status(401).send({ error: { code: "unauthorized", message: "login required" } });
        }
        return undefined;
      }
      if (ROLE_RANK[auth.user.role] < ROLE_RANK[min]) {
        void reply.status(403).send(page403(auth));
        return undefined;
      }
      // CSRF: session-authenticated state changes must carry the per-session token
      if (auth.via === "session" && req.method === "POST") {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (body["_csrf"] !== auth.csrf) {
          void reply.status(403).send({ error: { code: "forbidden", message: "bad csrf token" } });
          return undefined;
        }
      }
      return auth;
    };
  }

  function page403(auth: AuthCtx): string {
    return layout({ title: "Forbidden", user: auth.user }, `<h1>403 — 权限不足</h1><p class="muted">当前角色 <code class="k">${esc(auth.user.role)}</code> 无权执行此操作。</p>`);
  }

  function tenantFilter(auth: AuthCtx): string | undefined {
    return auth.user.role === "admin" ? undefined : auth.user.tenant;
  }

  function page(auth: AuthCtx, title: string, active: string, body: string, refresh = false): string {
    return layout(
      { title, user: auth.user, active, autoRefreshSeconds: refresh ? config.autoRefreshSeconds : undefined },
      body,
    );
  }

  function cpError(err: unknown): string {
    if (err instanceof CpError) return `控制面错误 ${err.status}: ${err.message}`;
    return err instanceof Error ? err.message : String(err);
  }

  const csrfField = (auth: AuthCtx) => `<input type="hidden" name="_csrf" value="${escAttr(auth.csrf)}">`;

  // ---- auth routes ----------------------------------------------------------

  app.get("/login", async (req) => {
    const next = (req.query as Record<string, string>).next ?? "/";
    return layout(
      { title: "登录" },
      `<h1>ECF Admin 登录</h1>
      ${showBootstrapHint ? `<div class="flash ok">首次启动：已创建管理员 <code class="k">admin</code>，初始密码 <code class="k">${esc(bootstrap.password)}</code>（仅本次显示，登录后即隐藏）。</div>` : ""}
      <form method="post" action="/login" style="max-width:340px">
        <input type="hidden" name="next" value="${escAttr(next)}">
        <div class="form-row"><input name="username" placeholder="用户名" autofocus required style="width:100%"></div>
        <div class="form-row"><input name="password" type="password" placeholder="密码" required style="width:100%"></div>
        <div class="form-row"><button type="submit" style="width:100%">登录</button></div>
      </form>`,
    );
  });

  app.post("/login", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string>;
    const user = store.authenticate(body.username ?? "", body.password ?? "");
    if (!user) {
      return reply.status(401).send(
        layout(
          { title: "登录失败" },
          `<div class="flash err">用户名或密码错误（或账号已禁用）。</div><p><a href="/login">返回登录</a></p>`,
        ),
      );
    }
    const session = store.createSession(user.id);
    showBootstrapHint = false; // never show the bootstrap password again
    void reply.header("set-cookie", `ecf_session=${encodeURIComponent(session.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${8 * 3600}`);
    const next = typeof body.next === "string" && body.next.startsWith("/") ? body.next : "/";
    return reply.redirect(next);
  });

  app.post("/logout", async (req, reply) => {
    const token = parseCookies(req)["ecf_session"];
    if (token) store.deleteSession(token);
    void reply.header("set-cookie", "ecf_session=; Path=/; HttpOnly; Max-Age=0");
    return reply.redirect("/login");
  });

  // ---- dashboard -------------------------------------------------------------

  app.get("/", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const tenant = tenantFilter(auth);
    let jobs: JobLike[] = [];
    let leases: LeaseLike[] = [];
    let nodes: { nodes?: { status?: string }[] } = {};
    let cpStatus = "ok";
    try {
      const jobsRaw = await cp.listJobs(tenant ? { tenant } : {});
      jobs = asArray<JobLike>(jobsRaw, "jobs");
      const leasesRaw = (await cp.listLeases()) as { leases?: LeaseLike[] } | LeaseLike[];
      leases = asArray<LeaseLike>(leasesRaw, "leases");
      nodes = (await cp.listPoolNodes()) as { nodes?: { status?: string }[] };
    } catch (err) {
      cpStatus = cpError(err);
    }
    const byState = new Map<string, number>();
    for (const j of jobs) byState.set(j.state ?? "?", (byState.get(j.state ?? "?") ?? 0) + 1);
    const active = leases.filter((l) => !["Released", "Failed", "Lost"].includes(l.state));
    const online = (nodes.nodes ?? []).filter((n) => n.status === "online").length;
    const recent = [...jobs]
      .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
      .slice(0, 12)
      .map((j) => [
        `<a href="/jobs/${escAttr(j.job_id ?? j.id)}" class="mono">${esc((j.job_id ?? j.id ?? "").slice(0, 18))}…</a>`,
        pill(j.state),
        esc(j.spec?.job?.tenant ?? j.tenant ?? ""),
        esc(j.spec?.job?.source ?? ""),
        esc(String(j.created_at ?? "").replace("T", " ").slice(0, 19)),
      ]);
    return reply.type("text/html").send(
      page(
        auth,
        "Dashboard",
        "dashboard",
        `${cpStatus !== "ok" ? flash("err", `控制面连接异常：${cpStatus}`) : ""}
        <div class="cards">
          ${card("Jobs 总数", jobs.length)}
          ${card("运行中", byState.get("Running") ?? 0)}
          ${card("排队/调度中", (byState.get("Queued") ?? 0) + (byState.get("Placing") ?? 0) + (byState.get("Acquiring") ?? 0))}
          ${card("活跃 Lease", active.length)}
          ${card("在线池节点", `${online}/${(nodes.nodes ?? []).length}`)}
          ${card("失败", byState.get("Failed") ?? 0)}
        </div>
        <h2>最近 Jobs</h2>
        ${table(["Job", "状态", "租户", "来源", "创建时间"], recent)}`,
        true,
      ),
    );
  });

  // ---- jobs ------------------------------------------------------------------

  app.get("/jobs", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    const tenant = tenantFilter(auth) ?? q.tenant;
    const jobsRaw = await cp.listJobs({ state: q.state || undefined, tenant }).catch((err) => {
      throw new EcfError("provider_error", cpError(err));
    });
    const jobs = asArray<JobLike>(jobsRaw, "jobs");
    const rows = jobs.map((j) => [
      `<a href="/jobs/${escAttr(j.job_id ?? j.id)}" class="mono">${esc((j.job_id ?? j.id ?? "").slice(0, 20))}…</a>`,
      pill(j.state),
      `<span class="mono">${esc(j.spec?.job?.idempotency_key ?? "")}</span>`,
      esc(j.spec?.job?.tenant ?? j.tenant ?? ""),
      esc(j.spec?.job?.source ?? ""),
      `${esc(j.spec?.compute?.cpu ?? "")}C/${esc(j.spec?.compute?.memory_gib ?? "")}G`,
      `<span class="mono">${esc((j.spec?.runtime?.digest ?? "").slice(0, 19))}…</span>`,
      esc(String(j.created_at ?? "").replace("T", " ").slice(0, 19)),
    ]);
    const states = ["", "Queued", "Placing", "Acquiring", "Preparing", "Running", "Collecting", "Completed", "Failed", "Interrupted", "Cancelled"];
    const filter = `<form method="get" class="form-row">
      <select name="state">${states.map((s) => `<option value="${s}"${q.state === s ? " selected" : ""}>${s || "全部状态"}</option>`).join("")}</select>
      ${auth.user.role === "admin" ? `<input name="tenant" placeholder="租户" value="${escAttr(q.tenant ?? "")}">` : ""}
      <button type="submit" class="ghost">筛选</button>
      ${ROLE_RANK[auth.user.role] >= ROLE_RANK.operator ? `<a href="/jobs/new" class="btn">+ 提交 Job</a>` : ""}
    </form>`;
    return reply.type("text/html").send(
      page(auth, "Jobs", "jobs", `<h1>Jobs</h1>${filter}${table(["Job", "状态", "幂等键", "租户", "来源", "规格", "Runtime digest", "创建时间"], rows)}`, true),
    );
  });

  app.get("/jobs/new", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const sample = JSON.stringify(
      {
        job: { idempotency_key: `admin-${Date.now()}`, tenant: tenantFilter(auth) ?? "default" },
        compute: { cpu: 2, memory_gib: 4, max_seconds: 600, interruptible: true },
        runtime: { image: "registry.internal/example/node", digest: `sha256:${"0".repeat(64)}` },
        network: { egress_class: "registries" },
        execution: { command: ["node", "-e", "console.log('hello')"], timeout_seconds: 300, side_effects: "none" },
      },
      null,
      1,
    );
    const q = req.query as Record<string, string>;
    return reply.type("text/html").send(
      page(
        auth,
        "提交 Job",
        "jobs",
        `<h1>提交 Job</h1>${flash("err", q.err)}${flash("ok", q.ok)}
        <form method="post" action="/jobs">
          ${csrfField(auth)}
          <textarea name="spec" rows="18" required>${esc(sample)}</textarea>
          <div class="form-row"><button type="submit">提交（幂等键去重, AC8）</button></div>
        </form>`,
      ),
    );
  });

  app.post("/jobs", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    let spec: unknown;
    try {
      spec = JSON.parse(body.spec ?? "");
    } catch {
      return reply.redirect(`/jobs/new?err=${encodeURIComponent("JobSpec 不是合法 JSON")}`);
    }
    try {
      const resp = (await cp.submitJob(spec)) as { job?: JobLike; created?: boolean } | JobLike;
      // CP returns { job, created } — unwrap before reading the id.
      const createdJob = (resp as { job?: JobLike }).job ?? (resp as JobLike);
      return reply.redirect(`/jobs/${encodeURIComponent(createdJob.job_id ?? createdJob.id ?? "")}`);
    } catch (err) {
      return reply.redirect(`/jobs/new?err=${encodeURIComponent(cpError(err))}`);
    }
  });

  app.get("/jobs/:id", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id: string }).id;
    let job: JobLike & { lease?: unknown; placement?: unknown };
    try {
      job = (await cp.getJob(id)) as typeof job;
    } catch (err) {
      return reply.status(404).type("text/html").send(page(auth, "Not found", "jobs", `<div class="flash err">${esc(cpError(err))}</div>`));
    }
    const j = (job as { job?: JobLike }).job ?? job;
    // Tenant isolation: non-admin roles only see their own tenant's jobs.
    const jobTenant = j.spec?.job?.tenant ?? j.tenant ?? "default";
    if (auth.user.role !== "admin" && jobTenant !== auth.user.tenant) {
      return reply.status(403).type("text/html").send(page403(auth));
    }
    const [logsRaw, evidenceRaw, artifactsRaw] = await Promise.all([
      cp.getJobLogs(id).catch(() => undefined),
      cp.getJobEvidence(id).catch(() => undefined),
      cp.getJobArtifacts(id).catch(() => undefined),
    ]);
    const logs = asArray<{ seq?: number; stream?: string; text?: string; at?: string }>(logsRaw, "logs")
      .map((l) => `<div class="${escAttr(l.stream ?? "")}"><span class="muted">${esc(String(l.at ?? "").slice(11, 19))}</span> ${esc(l.text)}</div>`)
      .join("");
    const artifacts = asArray<{ id?: string; kind?: string; uri?: string; size_bytes?: number | null; sha256?: string | null }>(artifactsRaw, "artifacts").map((a) => [
      esc(a.kind ?? ""),
      `<span class="mono">${esc(a.uri ?? "")}</span>`,
      esc(a.size_bytes ?? ""),
      `<span class="mono">${esc((a.sha256 ?? "").slice(0, 16))}…</span>`,
    ]);
    const spec = j.spec;
    const cancelBtn =
      ROLE_RANK[auth.user.role] >= ROLE_RANK.operator && !["Completed", "Failed", "Interrupted", "Cancelled"].includes(j.state ?? "")
        ? `<form method="post" action="/jobs/${escAttr(id)}/cancel" class="inline">${csrfField(auth)}<button class="danger" type="submit">取消 Job</button></form>`
        : "";
    const bodyHtml = `
      <h1>Job <span class="mono">${esc(id)}</span> ${pill(j.state)}</h1>
      <p class="muted">幂等键 <code class="k">${esc(j.spec?.job?.idempotency_key ?? "")}</code> · 租户 <code class="k">${esc(j.spec?.job?.tenant ?? j.tenant ?? "")}</code> · 来源 <code class="k">${esc(j.spec?.job?.source ?? "")}</code> · attempt <code class="k">${esc(j.attempt ?? 1)}</code>${j.lease_id ? ` · lease <code class="k mono">${esc(j.lease_id)}</code>` : ""}</p>
      <div class="form-row">${cancelBtn}</div>
      <div class="grid2">
        <div>
          <h2>规格</h2>
          <pre class="evi">${esc(JSON.stringify(spec, null, 1))}</pre>
        </div>
        <div>
          <h2>结果</h2>
          <pre class="evi">${esc(JSON.stringify(j.result ?? { state: j.state, attempt: j.attempt, lease_id: j.lease_id }, null, 1))}</pre>
        </div>
      </div>
      <h2>Placement Evidence（§19/AC10）</h2>
      <pre class="evi">${esc(evidenceRaw ? JSON.stringify(evidenceRaw, null, 1) : "（暂无）")}</pre>
      <h2>Artifacts</h2>
      ${table(["类型", "URI", "大小", "sha256"], artifacts)}
      <h2>日志</h2>
      <div class="logs" id="logs">${logs || '<span class="muted">（暂无日志）</span>'}</div>`;
    return reply.type("text/html").send(page(auth, `Job ${id.slice(0, 12)}`, "jobs", bodyHtml, !["Completed", "Failed", "Interrupted", "Cancelled"].includes(j.state ?? "")));
  });

  app.post("/jobs/:id/cancel", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id: string }).id;
    try {
      await cp.cancelJob(id);
    } catch {
      /* surface via job page state */
    }
    return reply.redirect(`/jobs/${encodeURIComponent(id)}`);
  });

  // ---- leases ------------------------------------------------------------------

  app.get("/leases", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const leasesRaw = (await cp.listLeases().catch((err) => {
      throw new EcfError("provider_error", cpError(err));
    })) as { leases?: LeaseLike[] } | LeaseLike[];
    const leases = asArray<LeaseLike>(leasesRaw, "leases");
    // Tenant isolation for non-admin roles.
    const scoped = auth.user.role === "admin" ? leases : leases.filter((l) => (l.tenant ?? "default") === auth.user.tenant);
    const rows = scoped.map((l) => [
      `<span class="mono">${esc(l.lease_id.slice(0, 20))}…</span>`,
      pill(l.state),
      esc(l.purpose ?? "job"),
      esc(l.provider),
      esc(l.resource_class),
      `<span class="mono">${esc(l.resource_id ?? "")}</span>`,
      esc(l.region ?? ""),
      esc(l.billing ?? ""),
      esc(String(l.expires_at ?? "").replace("T", " ").slice(0, 19)),
      ROLE_RANK[auth.user.role] >= ROLE_RANK.operator && !["Released", "Failed", "Lost"].includes(l.state)
        ? `<form method="post" action="/leases/${escAttr(l.lease_id)}/release" class="inline">${csrfField(auth)}<input type="hidden" name="reason" value="admin manual release"><button class="danger" type="submit">释放</button></form>`
        : "",
    ]);
    return reply
      .type("text/html")
      .send(page(auth, "Leases", "leases", `<h1>Compute Leases</h1>${table(["Lease", "状态", "用途", "Provider", "类别", "资源", "Region", "计费", "过期", "操作"], rows)}`, true));
  });

  app.post("/leases/:id/release", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id: string }).id;
    const reason = ((req.body ?? {}) as Record<string, string>).reason ?? "admin manual release";
    try {
      await cp.releaseLease(id, reason);
    } catch {
      /* idempotent by design */
    }
    return reply.redirect("/leases");
  });

  // ---- pool ------------------------------------------------------------------

  app.get("/pool", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const raw = (await cp.listPoolNodes().catch(() => ({ nodes: [], state: undefined }))) as {
      nodes?: { node_id: string; status: string; cpu_total: number; cpu_allocated: number; memory_gib_total: number; memory_gib_allocated: number; arch?: string; region?: string | null; last_heartbeat?: string | null; agent_id?: string | null; capabilities?: string[] }[];
      state?: { online_nodes?: number; free_cpu?: number; total_cpu?: number; free_memory_gib?: number; total_memory_gib?: number };
    };
    const nodes = raw.nodes ?? [];
    const rows = nodes.map((n) => [
      `<span class="mono">${esc(n.node_id)}</span>`,
      pill(n.status),
      `${esc(n.cpu_allocated)}/${esc(n.cpu_total)}`,
      `${esc(n.memory_gib_allocated)}/${esc(n.memory_gib_total)}`,
      esc(n.arch ?? ""),
      esc(n.region ?? ""),
      esc((n.capabilities ?? []).join(", ")),
      esc(String(n.last_heartbeat ?? "").replace("T", " ").slice(0, 19)),
    ]);
    const register =
      ROLE_RANK[auth.user.role] >= ROLE_RANK.operator
        ? `<h2>注册节点</h2>
        <form method="post" action="/pool/register" class="form-row">
          ${csrfField(auth)}
          <input name="node_id" placeholder="node-id" required>
          <input name="cpu" placeholder="vCPU" type="number" min="1" required style="width:90px">
          <input name="memory_gib" placeholder="GiB" type="number" min="1" step="0.5" required style="width:90px">
          <input name="arch" placeholder="x86_64" value="x86_64" style="width:110px">
          <input name="region" placeholder="region（可选）">
          <button type="submit">注册</button>
        </form>`
        : "";
    const st = raw.state;
    return reply.type("text/html").send(
      page(
        auth,
        "Fixed Pool",
        "pool",
        `<h1>固定池（§8.1, P4 优先）</h1>
        ${st ? `<div class="cards">${card("在线节点", st.online_nodes ?? 0)}${card("空闲 vCPU", `${st.free_cpu ?? "?"}/${st.total_cpu ?? "?"}`)}${card("空闲内存 GiB", `${st.free_memory_gib ?? "?"}/${st.total_memory_gib ?? "?"}`)}</div>` : ""}
        ${table(["节点", "状态", "vCPU(用/总)", "内存(用/总)", "Arch", "Region", "能力", "心跳"], rows)}
        ${register}`,
        true,
      ),
    );
  });

  app.post("/pool/register", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    try {
      await cp.registerPoolNode({
        node_id: body.node_id,
        name: body.node_id,
        arch: body.arch || "x86_64",
        cpu_total: Number(body.cpu),
        memory_gib_total: Number(body.memory_gib),
        region: body.region || null,
      });
      return reply.redirect("/pool");
    } catch (err) {
      return reply.type("text/html").send(page(auth, "注册失败", "pool", `<div class="flash err">${esc(cpError(err))}</div><p><a href="/pool">返回</a></p>`));
    }
  });

  // ---- woodpecker ------------------------------------------------------------

  app.get("/woodpecker", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const leases = asArray<{ lease_id: string; state: string; agent_name?: string | null; resource_class: string; idle_since?: string | null; created_at?: string }>(
      await cp.listWoodpeckerLeases().catch(() => []),
    );
    const rows = leases.map((l) => [
      `<span class="mono">${esc(l.lease_id.slice(0, 20))}…</span>`,
      pill(l.state),
      `<span class="mono">${esc(l.agent_name ?? "")}</span>`,
      esc(l.resource_class),
      esc(l.idle_since ? String(l.idle_since).replace("T", " ").slice(0, 19) : "—"),
      esc(String(l.created_at ?? "").replace("T", " ").slice(0, 19)),
      ROLE_RANK[auth.user.role] >= ROLE_RANK.operator && !["Released", "Failed", "Lost"].includes(l.state)
        ? `<form method="post" action="/leases/${escAttr(l.lease_id)}/release" class="inline">${csrfField(auth)}<input type="hidden" name="reason" value="admin woodpecker release"><button class="danger" type="submit">释放</button></form>`
        : "",
    ]);
    return reply.type("text/html").send(
      page(
        auth,
        "Woodpecker",
        "woodpecker",
        `<h1>Woodpecker Agents（§14: lease = agent）</h1>
        <p class="muted">队列驱动的 desired agent 数由 autoscaler 维护（<code class="k">ecf woodpecker scale</code>）。</p>
        ${table(["Lease", "状态", "Agent", "资源类别", "空闲自", "创建", "操作"], rows)}`,
        true,
      ),
    );
  });

  // ---- users (admin only) -----------------------------------------------------

  app.get("/users", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    const rows = store.listUsers().map((u) => [
      `<span class="mono">${esc(u.username)}</span>`,
      pill(u.role),
      esc(u.tenant),
      esc(String(u.created_at).slice(0, 10)),
      u.disabled ? pill("disabled") : pill("active"),
      u.username !== auth.user.username
        ? `<form method="post" action="/users/${escAttr(u.username)}/${u.disabled ? "enable" : "disable"}" class="inline">${csrfField(auth)}<button class="${u.disabled ? "" : "danger"}" type="submit">${u.disabled ? "启用" : "禁用"}</button></form>
           <form method="post" action="/users/${escAttr(u.username)}/password" class="inline">${csrfField(auth)}<input name="password" type="password" placeholder="新密码" required minlength="8" style="width:110px"><button class="ghost" type="submit">重置密码</button></form>`
        : `<span class="muted">（当前账号）</span>`,
    ]);
    return reply.type("text/html").send(
      page(
        auth,
        "Users",
        "users",
        `<h1>用户管理</h1>${flash("err", q.err)}${flash("ok", q.ok)}
        ${table(["用户名", "角色", "租户", "创建", "状态", "操作"], rows)}
        <h2>新建用户</h2>
        <form method="post" action="/users" class="form-row">
          ${csrfField(auth)}
          <input name="username" placeholder="用户名" required>
          <input name="password" placeholder="初始密码" type="password" required minlength="8">
          <select name="role">${["viewer", "operator", "admin"].map((r) => `<option value="${r}">${r}</option>`).join("")}</select>
          <input name="tenant" placeholder="租户 (default)" value="default">
          <button type="submit">创建</button>
        </form>`,
      ),
    );
  });

  app.post("/users", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    try {
      if ((body.password ?? "").length < 8) throw new Error("密码至少 8 位");
      store.createUser(body.username ?? "", body.password ?? "", body.role as AdminRole, body.tenant || "default");
      return reply.redirect("/users?ok=" + encodeURIComponent(`已创建 ${body.username}`));
    } catch (err) {
      return reply.redirect("/users?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/users/:name/:action", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const { name, action } = req.params as { name: string; action: string };
    if (name === auth.user.username) return reply.redirect("/users?err=" + encodeURIComponent("不能禁用自己"));
    store.setUserDisabled(name, action === "disable");
    return reply.redirect("/users");
  });

  app.post("/users/:name/password", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const { name } = req.params as { name: string };
    const body = (req.body ?? {}) as Record<string, string>;
    if ((body.password ?? "").length < 8) {
      return reply.redirect("/users?err=" + encodeURIComponent("密码至少 8 位"));
    }
    store.setPassword(name, body.password ?? "");
    return reply.redirect("/users?ok=" + encodeURIComponent(`已重置 ${name} 的密码`));
  });

  // ---- own account (any role) -------------------------------------------------

  app.get("/account", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    return reply.type("text/html").send(
      page(
        auth,
        "我的账号",
        "",
        `<h1>我的账号</h1>${flash("err", q.err)}${flash("ok", q.ok)}
        <p>用户 <code class="k">${esc(auth.user.username)}</code> · 角色 <code class="k">${esc(auth.user.role)}</code> · 租户 <code class="k">${esc(auth.user.tenant)}</code></p>
        <h2>修改密码</h2>
        <form method="post" action="/account/password" class="form-row">
          ${csrfField(auth)}
          <input name="old_password" type="password" placeholder="当前密码" required>
          <input name="new_password" type="password" placeholder="新密码（至少 8 位）" required minlength="8">
          <button type="submit">修改</button>
        </form>`,
      ),
    );
  });

  app.post("/account/password", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    if ((body.new_password ?? "").length < 8) {
      return reply.redirect("/account?err=" + encodeURIComponent("新密码至少 8 位"));
    }
    if (!store.authenticate(auth.user.username, body.old_password ?? "")) {
      return reply.redirect("/account?err=" + encodeURIComponent("当前密码不正确"));
    }
    store.setPassword(auth.user.username, body.new_password ?? "");
    return reply.redirect("/account?ok=" + encodeURIComponent("密码已更新"));
  });

  // ---- api tokens --------------------------------------------------------------

  app.get("/tokens", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    const rows = store.listApiTokens().map((t) => [
      `<span class="mono">${esc(t.name)}</span>`,
      pill(t.role),
      esc(t.tenant),
      esc(String(t.created_at).slice(0, 10)),
      t.revoked_at ? pill("revoked") : pill("active"),
      !t.revoked_at
        ? `<form method="post" action="/tokens/${t.id}/revoke" class="inline">${csrfField(auth)}<button class="danger" type="submit">吊销</button></form>`
        : "",
    ]);
    const createForm =
      ROLE_RANK[auth.user.role] >= ROLE_RANK.operator
        ? `<h2>签发 Token</h2>
        <form method="post" action="/tokens" class="form-row">
          ${csrfField(auth)}
          <input name="name" placeholder="名称（如 ci-bot）" required>
          <select name="role">${["viewer", "operator", ...(auth.user.role === "admin" ? ["admin"] : [])].map((r) => `<option value="${r}">${r}</option>`).join("")}</select>
          <input name="tenant" placeholder="租户" value="${escAttr(tenantFilter(auth) ?? "default")}">
          <button type="submit">签发</button>
        </form>
        <p class="muted">Bearer 用法：<code class="k">Authorization: Bearer ecf-...</code>（明文仅显示一次）。</p>`
        : "";
    return reply.type("text/html").send(
      page(
        auth,
        "API Tokens",
        "tokens",
        `<h1>API Tokens</h1>${q.new ? `<div class="flash ok">新 Token（仅显示一次）：<code class="k mono">${esc(q.new)}</code></div>` : ""}
        ${table(["名称", "角色", "租户", "创建", "状态", "操作"], rows)}
        ${createForm}`,
      ),
    );
  });

  app.post("/tokens", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    const role = body.role as AdminRole;
    if (role === "admin" && auth.user.role !== "admin") {
      return reply.redirect("/tokens?err=" + encodeURIComponent("仅 admin 可签发 admin token"));
    }
    const tenant = tenantFilter(auth) ?? (body.tenant || "default");
    const { token } = store.createApiToken(body.name ?? "token", role, tenant);
    return reply.redirect("/tokens?new=" + encodeURIComponent(token));
  });

  app.post("/tokens/:id/revoke", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    store.revokeApiToken(Number((req.params as { id: string }).id));
    return reply.redirect("/tokens");
  });

  // ---- verification reports -----------------------------------------------------

  app.get("/reports", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const dir = config.reportsDir;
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
      .send(page(auth, "验证报告", "reports", `<h1>验证证据（verify-reports/）</h1>${table(["文件", "验证项"], rows)}`));
  });

  app.get("/reports/:file", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const file = basename((req.params as { file: string }).file);
    const path = join(config.reportsDir, file);
    if (!existsSync(path) || !file.endsWith(".json")) {
      return reply.status(404).type("text/html").send(page(auth, "Not found", "reports", `<div class="flash err">报告不存在</div>`));
    }
    let content = "";
    try {
      content = JSON.stringify(JSON.parse(readFileSync(path, "utf8")), null, 1);
    } catch {
      content = readFileSync(path, "utf8");
    }
    return reply
      .type("text/html")
      .send(page(auth, file, "reports", `<h1>${esc(file)}</h1><pre class="evi">${esc(content)}</pre>`));
  });

  // ---- JSON API (token/session authed, for integrations + auto-refresh) ----------

  app.get("/api/v1/me", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    return { username: auth.user.username, role: auth.user.role, tenant: auth.user.tenant };
  });

  app.get("/api/v1/summary", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const tenant = tenantFilter(auth);
    const jobsRaw = await cp.listJobs(tenant ? { tenant } : {}).catch(() => []);
    const jobs = asArray<JobLike>(jobsRaw, "jobs");
    const byState: Record<string, number> = {};
    for (const j of jobs) byState[j.state ?? "?"] = (byState[j.state ?? "?"] ?? 0) + 1;
    return { jobs_total: jobs.length, by_state: byState, at: new Date().toISOString() };
  });

  return { app, store, config };
}

export async function main(): Promise<void> {
  const config = AdminServerConfigSchema.parse({
    host: process.env.ECF_ADMIN_HOST ?? undefined,
    port: process.env.ECF_ADMIN_PORT ? Number(process.env.ECF_ADMIN_PORT) : undefined,
    dbPath: process.env.ECF_ADMIN_DB ?? undefined,
    controlPlaneUrl: process.env.ECF_CP_URL ?? undefined,
    controlPlaneAdminToken: process.env.ECF_ADMIN_TOKEN ?? process.env.ECF_CP_ADMIN_TOKEN ?? undefined,
    reportsDir: process.env.ECF_REPORTS_DIR ?? undefined,
    bootstrapPassword: process.env.ECF_ADMIN_BOOTSTRAP_PASSWORD ?? undefined,
  });
  const { app, store } = createAdminServer(config);
  const addr = await app.listen({ host: config.host, port: config.port });
  console.log(`ECF Admin listening on ${addr}`);
  console.log(`  control plane: ${config.controlPlaneUrl}`);
  console.log(`  db: ${config.dbPath}`);
  const shutdown = async () => {
    await app.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

const isMain = process.argv[1] != null && import.meta.url.endsWith(process.argv[1].replaceAll("\\", "/"));
if (isMain) {
  void main();
}
