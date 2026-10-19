/**
 * ECF Admin backend — Fastify server: login/session auth, RBAC
 * (admin/operator/viewer), tenant scoping, server-rendered pages for
 * jobs/leases/pool/woodpecker/users/tokens/verification-reports.
 */
import { renderV06ProductBody, V06_NAV_KEY, V06_PAGE_TITLE } from "./v06-product-page.ts";
import type { V06ProductPageInput } from "./v06-product-page.ts";
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join, basename } from "node:path";
import { EcfError } from "@ecf/contracts";
import { AdminStore } from "./users.ts";
import type { AdminRole, AdminUser } from "./users.ts";
import { CpClient, CpError } from "./cp-client.ts";
import { APPLICATION_ASSERTION_KEY_ID, createApplicationAssertionTransport, registerApplicationApiRoutes } from "./application-api.ts";
import type { ApplicationApiRouteRegistrar } from "./application-api.ts";
import { layout, table, pill, card, flash, esc, escAttr, fmtTime, pager, paginate, refreshButton } from "./pages.ts";
// UX001 Environment Management UI (S4 second holder, #129): shared registration
// seam — later UI packs register through packages/admin/src/ui/ with one
// createUiRouter().use(...) call, never a second inline region here.
import { createUiRouter } from "./ui/menu.ts";
import { environmentUiModule } from "./ui/environment-pages.ts";
// UX002 Execution / History UI (S4 THIRD holder, #130): additive module import
// for the single use() call below (one registration through the UX001 seam).
import { executionUiModule } from "./ui/execution-pages.ts";
import { workloadCreateUiModule } from "./ui/console-workload-create.ts";
import { ADMIN_JFR_API_PATH, createAdminJobFromRevisionFacade } from "./job-from-revision-api.ts";
import { projectJobSummary, projectReuseSource } from "./ui/console-observations.ts";

/**
 * 把底层原始报错翻译成人话：按已知模式（前缀/包含匹配，大小写不敏感）给出
 * 中文说明与可选跳转链接，未命中原样返回。
 */
export function friendlyError(raw: string): { msg: string; hint?: string; href?: string } {
  const s = String(raw ?? "");
  const low = s.toLowerCase();
  if (low.includes("econnrefused") || low.includes("etimedout") || low.includes("fetch failed") || low.includes("getaddrinfo")) {
    return { msg: "连接不上目标服务（拒绝/超时）" };
  }
  if (low.includes("provider_image") || low.includes("provider_image_id") || low.includes("node_image")) {
    return { msg: "没有可用的云开机镜像——先在镜像页登记一个", hint: "前往镜像页", href: "/images" };
  }
  if (low.includes("ssh key") || low.includes("ssh 密钥")) {
    return { msg: "SSH 密钥不存在——在设置页添加", hint: "前往设置页", href: "/settings" };
  }
  if (low.includes("idempotentparametermismatch") || low.includes("conflict")) {
    return { msg: "资源已存在（幂等冲突），通常可直接重试" };
  }
  if (low.includes("throttling") || low.includes("rate limit") || low.includes("限流")) {
    return { msg: "请求被云厂商限流，稍后重试或调大轮询间隔", hint: "查看报价轮询", href: "/market" };
  }
  return { msg: s };
}

/** err flash 渲染：走 friendlyError，命中规则且带链接时在消息后附跳转。 */
function errFlash(raw: string | undefined): string {
  if (!raw) return "";
  const f = friendlyError(raw);
  const link = f.hint && f.href ? `　<a href="${escAttr(f.href)}">${esc(f.hint)} →</a>` : "";
  return `<div class="flash err">${esc(f.msg)}${link}</div>`;
}

/**
 * 任务详情页的状态时间线：固定阶段顺序，当前及之前阶段高亮；
 * Failed 在末尾追加红色"失败"点；Cancelled/Interrupted/未知状态全部置灰不崩溃。
 */
const JOB_STAGES: [string, string][] = [
  ["Queued", "排队"], ["Placing", "调度"], ["Acquiring", "开通"], ["Preparing", "准备"],
  ["Running", "运行"], ["Collecting", "收集"], ["Completed", "完成"],
];

function jobSteps(state: string | undefined): string {
  const failed = state === "Failed";
  const dead = state === "Cancelled" || state === "Interrupted";
  const idx = JOB_STAGES.findIndex(([key]) => key === state);
  const items = JOB_STAGES.map(([key, label], i) => {
    let cls = "step";
    if (!failed && !dead && idx >= 0) {
      if (i < idx) cls += " done";
      else if (i === idx) cls += " current";
    }
    return `<div class="${cls}">${esc(label)}</div>`;
  });
  if (failed) items.push(`<div class="step fail">失败</div>`);
  return `<div class="steps">${items.join("")}</div>`;
}

/** 宽松解析 evidence.decision.estimated_cost，坏数据返回 null 不崩页面。 */
function estimatedCost(evidenceRaw: unknown): { total: number; currency: string; elastic: boolean } | null {
  const decision = (evidenceRaw as { decision?: { estimated_cost?: { total?: unknown; currency?: unknown }; selected?: { kind?: unknown } } } | undefined)?.decision;
  const total = Number(decision?.estimated_cost?.total);
  if (!Number.isFinite(total) || total <= 0) return null;
  return {
    total,
    currency: typeof decision?.estimated_cost?.currency === "string" ? decision.estimated_cost.currency : "",
    elastic: decision?.selected?.kind === "elastic",
  };
}

/** 手写迷你走势 SVG（报价页）：极值归一化折线；有效点 <2 显示 "—"。 */
function sparkline(values: (number | null)[], width = 120, height = 28): string {
  const pts = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (pts.length < 2) return "—";
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min || 1;
  const pad = 2;
  const step = (width - pad * 2) / (pts.length - 1);
  const poly = pts
    .map((v, i) => {
      const x = pad + i * step;
      const y = height - pad - ((v - min) / span) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" style="vertical-align:middle" role="img" aria-label="最低 Spot 走势"><polyline points="${poly}" fill="none" stroke="var(--accent)" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

export const AdminServerConfigSchema = z.object({
  host: z.string().default("127.0.0.1"),
  port: z.number().int().min(0).max(65535).default(8788),
  dbPath: z.string().default(".ecf/admin.sqlite"),
  controlPlaneUrl: z.string().default("http://127.0.0.1:8787"),
  controlPlaneAdminToken: z.string().default(""),
  // API002 authenticated application API (bound Q1/Q3): operator-configured
  // shared assertion-channel credential; unset => the application routes fail
  // closed with typed 503 (legacy routes unchanged).
  applicationAssertionSecret: z.string().nullish(),
  applicationAssertionKeyId: z.string().default(APPLICATION_ASSERTION_KEY_ID),
  /** T01 W01: explicit deployment-effective tenant for the successor lane. */
  effectiveTenant: z.string().min(1).nullish(),
  reportsDir: z.string().default("verify-reports"),
  bootstrapPassword: z.string().nullish(),
  autoRefreshSeconds: z.number().int().positive().default(15),
});
export type AdminServerConfig = z.infer<typeof AdminServerConfigSchema>;

/**
 * Runtime capabilities injected by the composition root (`ecf admin --dev`).
 * Keeping them as interfaces keeps @ecf/admin free of heavy workspace deps —
 * the CLI owns process/embedded-control-plane management and hands it in.
 */
export interface LocalNodeStatus {
  node_id: string;
  cpu: number;
  memory_gib: number;
  arch: string;
  running: boolean;
  started_at: string | null;
}

/** Starts/stops in-process worker agents on this machine (dev mode). */
export interface LocalNodeManager {
  list(): LocalNodeStatus[];
  start(input: { node_id: string; cpu: number; memory_gib: number; arch?: string }): Promise<LocalNodeStatus>;
  stop(node_id: string): Promise<void>;
}

export interface SelfTestCheck {
  name: string;
  pass: boolean;
  detail: string;
}

/** Runs the local end-to-end self-test and resolves with its checks. */
export type SelfTestFn = () => Promise<{ pass: boolean; checks: SelfTestCheck[] }>;

/** Woodpecker connection config, persisted in the admin store (settings table). */
export const WoodpeckerSettingsSchema = z.object({
  /** Woodpecker server URL the scaler calls (queue/agents API), e.g. http://host:8000. */
  serverUrl: z.string().min(1),
  /** URL agents use for WOODPECKER_SERVER — host:9000, no protocol prefix; empty = serverUrl. */
  agentServerUrl: z.string().default(""),
  /** Admin API token (Bearer) for the Woodpecker API. */
  apiToken: z.string().default(""),
  /** Digest-pinned agent image `woodpeckerci/woodpecker-agent:vX@sha256:<64 hex>`. */
  agentImage: z.string().default(""),
  /** Fallback per-agent tokens (WOODPECKER_AGENT_SECRET) for servers without POST /api/agents; one per agent. */
  preProvisionedTokens: z.array(z.string()).default([]),
});
export type WoodpeckerSettings = z.infer<typeof WoodpeckerSettingsSchema>;

export interface CiScalerStatus {
  running: boolean;
  started_at: string | null;
  last_error: string | null;
  audit: string[];
}

/** Embedded CI autoscaler control (implemented by the CLI composition root). */
export interface CiScalerHandle {
  status(): CiScalerStatus;
  start(cfg: WoodpeckerSettings): Promise<void>;
  stop(): Promise<void>;
}

export interface NodeImageRevisionInfo {
  revision_id: string;
  created_at: string;
  build_source: string;
  notes: string;
  images: { provider: string; region: string; image_id: string }[];
}

export interface NodeImageBuild {
  id: string;
  provider: string;
  region: string;
  instance_id: string;
  name: string;
  image_id: string | null;
  state: "creating" | "available" | "failed";
  error: string | null;
  started_at: string;
  revision_id: string | null;
}

/** Node-image baking from running instances (implemented by the CLI root). */
export interface NodeImageAdminHandle {
  revisions(): NodeImageRevisionInfo[];
  activeRevisionId(): string | null;
  builds(): NodeImageBuild[];
  buildFromInstance(input: { provider: string; region: string; instance_id: string; name: string; notes?: string }): Promise<NodeImageBuild>;
  /**
   * ⑥ One-click full bake: launch a THROWAWAY instance from the active
   * revision (or a given base image), let its user-data customization run,
   * snapshot it into a new image, register + activate the revision, and
   * release the instance. Entirely from the admin UI.
   */
  bakeFull(input: {
    provider: string;
    region: string;
    zone?: string;
    name: string;
    notes?: string;
    /** Extra cloud-init shell appended to the instance user-data (e.g. install agents). */
    script?: string;
    /** How long to wait for the script before snapshotting (default 5 min). */
    waitSeconds?: number;
  }): Promise<NodeImageBuild>;
  /** Register an existing cloud image id (public or baked) for elastic launches. */
  register(input: { provider: string; region: string; image_id: string; notes?: string; activate?: boolean }): Promise<NodeImageRevisionInfo>;
}

export interface MarketOfferInfo {
  instance_type: string;
  vcpu: number;
  memory_gib: number;
  billing: string;
  price_per_hour: number;
  currency: string;
  interruption_rate: number | null;
}

export interface MarketRegionSnapshot {
  provider: string;
  region: string;
  offers: number;
  top: MarketOfferInfo[];
  error: string | null;
}

/** One history point per completed poll round: cheapest spot price per provider×region. */
export interface MarketHistoryPoint {
  at: string;
  regions: { provider: string; region: string; min_spot: number | null }[];
}

export interface MarketPollerStatus {
  running: boolean;
  intervalMs: number;
  runs: number;
  lastRunAt: string | null;
  lastError: string | null;
  durationMs: number | null;
  regions: MarketRegionSnapshot[];
  /** 每轮一条,环形缓冲,最多 200 条。 */
  history?: MarketHistoryPoint[];
}

/** Periodic provider×region offer polling (报价 page, implemented by the CLI root). */
export interface MarketPollerHandle {
  status(): MarketPollerStatus;
  start(intervalMs: number): void;
  stop(): void;
  pollNow(): Promise<void>;
}

/** Live cloud state of one instance (② detail page). */
export interface InstanceProbeHandle {
  observe(input: { provider: string; region: string; lease_id: string; instance_id: string }): Promise<{
    status: string;
    private_ip: string | null;
    public_ip: string | null;
    interrupt_at: string | null;
    message: string | null;
  }>;
}

/** Browser terminal into a worker, relayed by the admin host (① web SSH). */
export interface WebSshSessionInfo {
  slot: number;
  url: string;
  user: string;
  pass: string;
  expiresAt: string;
}

export interface WebSshHandle {
  open(input: { provider: string; region: string; lease_id: string; instance_id: string }): Promise<WebSshSessionInfo>;
  list(): { slot: number; lease_id: string; instance_id: string; idleSeconds: number }[];
  close(leaseId: string): void;
}

/** Temporary break-glass SSH to a running elastic instance (§10.1). */
export interface SshAccessControl {
  open(input: { provider: string; region: string; lease_id: string; instance_id: string; source_ip: string }): Promise<{ publicIp: string | null; port: number; eipAttached: boolean }>;
  close(input: { provider: string; region: string; lease_id: string; instance_id: string }): Promise<void>;
}

/** Multiple break-glass SSH keys, one default (implemented by the CLI root). */
export interface SshKeyHandle {
  list(): { name: string; publicKey: string; source: "manual" | "env"; isDefault: boolean }[];
  add(name: string, publicKey: string): Promise<void>;
  remove(name: string): Promise<void>;
  setDefault(name: string | null): Promise<void>;
  resolvePublicKey(name?: string): string | undefined;
}

export interface AdminRuntime {
  /** Control plane runs embedded in the same process (dev). */
  embedded?: boolean;
  /** Active elastic providers, marked real cloud vs simulated. */
  providers?: { name: string; real: boolean }[];
  localNodes?: LocalNodeManager;
  selfTest?: SelfTestFn;
  ciScaler?: CiScalerHandle;
  nodeImages?: NodeImageAdminHandle;
  sshAccess?: SshAccessControl;
  sshKeys?: SshKeyHandle;
  marketPoller?: MarketPollerHandle;
  webSsh?: WebSshHandle;
  instanceProbe?: InstanceProbeHandle;
  /** X01: already-authorized, secret-free v0.6 projection facts. */
  v06Projection?: () => V06ProductPageInput;
}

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
  created_at?: string;
  updated_at?: string;
  /** Lease offer snapshot (price for ⑦ per-instance cost). */
  offer?: { instance_type?: string; price_per_hour?: number; currency?: string } | null;
}

/** Per-instance running cost (⑦): offer price × elapsed (live) or full lifetime. */
function leaseCost(l: LeaseLike): { hourly: number | null; total: number; currency: string; hours: number } {
  const hourly = typeof l.offer?.price_per_hour === "number" ? l.offer.price_per_hour : null;
  const currency = l.offer?.currency ?? "CNY";
  const start = Date.parse(l.created_at ?? "");
  const endMs = ["Released", "Failed", "Lost"].includes(l.state)
    ? Date.parse(l.updated_at ?? l.expires_at ?? "")
    : Date.now();
  const hours = Number.isFinite(start) && Number.isFinite(endMs) && endMs > start ? (endMs - start) / 3_600_000 : 0;
  return { hourly, total: hourly != null ? hourly * hours : 0, currency, hours };
}

/** S01 (#275): a lease without an explicit tenant belongs to "default". */
function leaseTenant(l: LeaseLike): string {
  return l.tenant ?? "default";
}

/**
 * ④ Shared "running cloud instances" block for 概览/拓扑/节点 pages: live
 * elastic leases with instance, region, age and running cost — the thing an
 * operator wants to see the moment a scale-out happens.
 */
function activeLeaseSection(leases: LeaseLike[], limit = 10): string {
  const active = leases
    .filter((l) => !["Released", "Failed", "Lost"].includes(l.state) && l.resource_id)
    .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  if (active.length === 0) return "";
  const rows = active.slice(0, limit).map((l) => {
    const cost = leaseCost(l);
    return [
      `<a href="/instances/${escAttr(l.resource_id ?? "")}" class="mono" title="实例详情">${esc(l.resource_id ?? "")}</a>`,
      pill(l.state),
      esc(l.purpose === "woodpecker" ? "CI 执行器" : (l.purpose ?? "任务")),
      esc(l.provider),
      esc(l.region ?? ""),
      esc(l.offer?.instance_type ?? l.resource_class),
      cost.hourly != null ? `¥${cost.hourly.toFixed(4)}/h · 已 ¥${cost.total.toFixed(3)}` : "—",
      fmtTime(l.created_at),
    ];
  });
  const more = active.length > limit ? `<p class="muted">…以及另外 ${active.length - limit} 台，<a href="/leases">查看全部</a></p>` : "";
  return `<h2>运行中的云实例（${active.length}）</h2>${refreshButton()}${table(["实例", "状态", "用途", "云商", "区域", "规格", "费用", "开通于"], rows)}${more}`;
}

/**
 * S01 (#275 F293-01): fail-closed placeholder for the shared running-instances
 * feed when the control plane is unreachable — an explicit unknown state is
 * rendered, never a silent 0/empty success.
 */
function leaseFeedUnknown(): string {
  return `<h2>运行中的云实例（未知）</h2>${flash("err", "控制面不可达，弹性实例列表暂不可用（fail-closed，不显示为 0）。")}`;
}

export function createAdminServer(
  configInput: Partial<AdminServerConfig> = {},
  runtime: AdminRuntime = {},
): {
  app: FastifyInstance;
  store: AdminStore;
  config: AdminServerConfig;
} {
  const config = AdminServerConfigSchema.parse(configInput);
  const store = new AdminStore(config.dbPath);
  let bootstrap: { username: string; created: boolean };
  try {
    // S001 fail-closed: fresh DB without an explicit non-empty secret throws
    // here — construction fails, no listener can ever bind.
    bootstrap = store.ensureBootstrapAdmin(config.bootstrapPassword ?? undefined);
  } catch (err) {
    store.close(); // fail closed without leaking the DB handle
    throw err;
  }
  let showBootstrapHint = bootstrap.created;
  const cp = new CpClient(config.controlPlaneUrl, { adminToken: config.controlPlaneAdminToken });
  const app = Fastify({ logger: false });
  // 审计页固定在导航里（pages.ts 的 NAV 为只读共享层，经 extraNav 追加到末尾）。
  const extraNav: { href: string; label: string; key: string }[] = [{ href: "/audit", label: "审计", key: "audit" }];
  if (runtime.selfTest) extraNav.push({ href: "/selftest", label: "自检", key: "selftest" });
  if (runtime.v06Projection) extraNav.push({ href: "/v06", label: "v0.6", key: V06_NAV_KEY });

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
  // S01 (#275) RESERVATION — legacy security handler range (auth helpers +
  // jobs/leases/users/tokens/woodpecker handlers below): task/v0.5.1-s01-275
  // is the SOLE writer of these ranges for W1; the W01 central route writer
  // MUST NOT edit this file until S01 review+merge (issue #275 admission,
  // serial-merge window before W01).
  //
  // Effective-tenant pin (single-tenant Product Amendment §2 ST-SEC01): every
  // principal — session user or Bearer API token, ANY role including admin —
  // is pinned to its own stored tenant as the immutable deployment-effective
  // tenant. Privileged effects authorize the target object AND its current
  // state FIRST; denies are typed and leave zero CP/worker side effects; a CP
  // outage fails closed (never a fake-empty success).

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
        void reply.status(403).type("text/html").send(page403(auth));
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

  // S01 (#275): the pin applies to EVERY role — admin no longer widens tenant
  // reach at the admin plane (deployment-effective principal).
  function tenantFilter(auth: AuthCtx): string {
    return auth.user.tenant;
  }

  function page(auth: AuthCtx, title: string, active: string, body: string, refresh = false): string {
    return layout(
      { title, user: auth.user, active, autoRefreshSeconds: refresh ? config.autoRefreshSeconds : undefined, extraNav },
      body,
    );
  }

  function cpError(err: unknown): string {
    if (err instanceof CpError) return `控制面错误 ${err.status}: ${err.message}`;
    return err instanceof Error ? err.message : String(err);
  }

  const csrfField = (auth: AuthCtx) => `<input type="hidden" name="_csrf" value="${escAttr(auth.csrf)}">`;

  /** 审计埋点：记录操作者为当前登录用户，只在路由成功路径调用。 */
  const audit = (auth: AuthCtx, action: string, target: string, detail = ""): void => {
    store.addAudit(auth.user.username, action, target, detail);
  };

  // ---- auth routes ----------------------------------------------------------

  app.get("/login", async (req, reply) => {
    const next = (req.query as Record<string, string>).next ?? "/";
    return reply.type("text/html").send(
      layout(
        { title: "登录" },
        `<h1>ECF Admin 登录</h1>
      ${showBootstrapHint ? `<div class="flash ok">首次启动：已通过 <code class="k">ECF_ADMIN_BOOTSTRAP_PASSWORD</code> 创建管理员账号 <code class="k">admin</code>，请用你设置的该密码登录（建议登录后在 /account 修改）。</div>` : ""}
      <form method="post" action="/login" style="max-width:340px">
        <input type="hidden" name="next" value="${escAttr(next)}">
        <div class="form-row"><input name="username" placeholder="用户名" autofocus required style="width:100%"></div>
        <div class="form-row"><input name="password" type="password" placeholder="密码" required style="width:100%"></div>
        <div class="form-row"><button type="submit" style="width:100%">登录</button></div>
      </form>`,
      ),
    );
  });

  app.post("/login", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string>;
    const user = store.authenticate(body.username ?? "", body.password ?? "");
    if (!user) {
      return reply.status(401).type("text/html").send(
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

  // ---- v0.6 truthful projection (X01) ---------------------------------------
  if (runtime.v06Projection) {
    app.get("/v06", async (req, reply) => {
      const auth = requireRole("viewer")(req, reply);
      if (!auth) return reply;
      return reply.type("text/html").send(
        page(auth, V06_PAGE_TITLE, V06_NAV_KEY, renderV06ProductBody(runtime.v06Projection!())),
      );
    });
  }

  // ---- dashboard -------------------------------------------------------------

  app.get("/", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const tenant = tenantFilter(auth);
    let jobs: JobLike[] = [];
    let leases: LeaseLike[] = [];
    let nodes: { nodes?: { status?: string }[] } = {};
    let cpStatus = "ok";
    // S01 (#275 F293-01): each display feed fails independently — a CP error on
    // one feed renders an explicit unknown state, never a silent 0/empty.
    let leaseFeedError = false;
    try {
      const jobsRaw = await cp.listJobs(tenant ? { tenant } : {});
      jobs = asArray<JobLike>(jobsRaw, "jobs");
    } catch (err) {
      cpStatus = cpError(err);
    }
    try {
      const leasesRaw = (await cp.listLeases()) as { leases?: LeaseLike[] } | LeaseLike[];
      // S01 (#275 F293-01): effective-tenant pin BEFORE render — the
      // running-instances section never sees foreign-tenant rows (no foreign
      // instance/provider/region/cost metadata, no object-existence oracle).
      leases = asArray<LeaseLike>(leasesRaw, "leases").filter((l) => leaseTenant(l) === tenant);
    } catch (err) {
      cpStatus = cpError(err);
      leaseFeedError = true;
    }
    try {
      nodes = (await cp.listPoolNodes()) as { nodes?: { status?: string }[] };
    } catch (err) {
      cpStatus = cpError(err);
    }
    const byState = new Map<string, number>();
    for (const j of jobs) byState.set(j.state ?? "?", (byState.get(j.state ?? "?") ?? 0) + 1);
    const active = leases.filter((l) => !["Released", "Failed", "Lost"].includes(l.state));
    const online = (nodes.nodes ?? []).filter((n) => n.status === "online").length;
    // 新手引导:五项全完成则整卡不渲染。数据全部来自本路由已拉取的 jobs/nodes 与
    // 本地 runtime/store,不新增 CP 往返。
    const checklist: { done: boolean; label: string; href: string }[] = [
      { done: (runtime.localNodes?.list() ?? []).some((n) => n.running) || online > 0, label: "启动一个节点", href: "/nodes" },
      { done: jobs.length > 0, label: "提交第一个任务", href: "/jobs/new" },
      { done: jobs.some((j) => j.state === "Completed"), label: "查看调度依据(跑完一个任务)", href: "/jobs" },
      { done: Boolean(store.getSetting("woodpecker")), label: "配置 CI 集成(Woodpecker)", href: "/woodpecker" },
      { done: (runtime.sshKeys?.list() ?? []).length > 0, label: "登记 SSH 公钥", href: "/settings" },
    ];
    const onboarding = checklist.every((c) => c.done)
      ? ""
      : `<div class="card" style="margin:0 0 18px"><b>新手引导</b> <span class="muted">${checklist.filter((c) => c.done).length}/${checklist.length} 已完成:</span>${checklist
          .map(
            (c) =>
              `<div style="display:flex;gap:8px;align-items:center;padding:2px 0${c.done ? ";color:var(--muted)" : ""}"><span style="width:14px;text-align:center">${c.done ? "✓" : "○"}</span><span>${esc(c.label)}</span><a href="${c.href}">${c.done ? "查看" : "前往"} →</a></div>`,
          )
          .join("")}</div>`;
    const providers = runtime.providers ?? [];
    const allSimulated = providers.length > 0 && providers.every((p) => !p.real);
    const providerNote = providers.length > 0 ? ` · Provider：${providers.map((p) => `${esc(p.name)}（${p.real ? "真实云" : "模拟"}）`).join("、")}` : "";
    const embeddedBanner = runtime.embedded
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
      ${ROLE_RANK[auth.user.role] >= ROLE_RANK.operator ? `<a class="btn" href="/jobs/new">＋ 提交任务</a>` : ""}
      ${runtime.localNodes ? `<a class="btn ghost" href="/nodes">▶ 启动本机节点</a>` : ""}
      <a class="btn ghost" href="/jobs">查看全部任务</a>
    </div>${refreshButton()}`;
    return reply.type("text/html").send(
      page(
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
        ${leaseFeedError ? leaseFeedUnknown() : activeLeaseSection(leases)}`,
        true,
      ),
    );
  });

  // ---- 全局搜索 -----------------------------------------------------------------

  app.get("/search", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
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
    const pinnedTenant = tenantFilter(auth);
    let jobErr = false;
    let jobRows: string[][] = [];
    try {
      const jobs = asArray<JobLike>(await cp.listJobs(), "jobs");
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
      const leases = asArray<LeaseLike>(await cp.listLeases(), "leases");
      leaseRows = leases
        .filter((l) => leaseTenant(l) === pinnedTenant)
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
    const nodeRows = (runtime.localNodes?.list() ?? [])
      .filter((n) => hit(n.node_id))
      .slice(0, 10)
      .map((n) => [`<a href="/nodes" class="mono">${esc(n.node_id)}</a>`, pill(n.running ? "online" : "offline"), `${esc(n.cpu)}核 / ${esc(n.memory_gib)}GB`]);
    const imageRows = (runtime.nodeImages?.revisions() ?? [])
      .filter((r) => hit(r.revision_id) || hit(r.notes))
      .slice(0, 10)
      .map((r) => [`<a href="/images" class="mono">${esc(r.revision_id)}</a>`, fmtTime(r.created_at), esc(r.notes || "")]);
    const keyRows = (runtime.sshKeys?.list() ?? [])
      .filter((k) => hit(k.name))
      .slice(0, 10)
      .map((k) => [`<a href="/settings" class="mono">${esc(k.name)}</a>`, k.source === "env" ? "环境变量" : "手工添加"]);

    const nothing = !jobErr && !leaseErr && jobRows.length + leaseRows.length + nodeRows.length + imageRows.length + keyRows.length === 0;
    const body = `<h1>搜索 “${esc(q)}”</h1>
      ${nothing ? `<div class="flash">没有匹配——试试 <code class="k">job-</code> / <code class="k">i-</code> / <code class="k">ni-</code> 等前缀,直接跳转任务/租约/镜像页。</div>` : ""}
      <h2>任务</h2>${jobErr ? cpDown : table(["任务", "状态", "租户", "提交时间"], jobRows, "没有匹配的任务")}
      <h2>租约</h2>${leaseErr ? cpDown : table(["租约", "状态", "云商", "实例", "区域"], leaseRows, "没有匹配的租约")}
      ${runtime.localNodes ? `<h2>本机节点</h2>${table(["节点", "状态", "容量"], nodeRows, "没有匹配的节点")}` : ""}
      ${runtime.nodeImages ? `<h2>镜像</h2>${table(["Revision", "创建于", "备注"], imageRows, "没有匹配的镜像")}` : ""}
      ${runtime.sshKeys ? `<h2>SSH 公钥</h2>${table(["名称", "来源"], keyRows, "没有匹配的公钥")}` : ""}`;
    return reply.type("text/html").send(page(auth, `搜索 ${q}`, "", body));
  });

  // ---- jobs ------------------------------------------------------------------

  app.get("/jobs", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    // S01 (#275): the tenant query parameter is dead — every caller (admin
    // included) is pinned to the deployment-effective tenant; no foreign
    // lookup is ever issued from this page.
    const tenant = tenantFilter(auth);
    const jobsRaw = await cp.listJobs({ state: q.state || undefined, tenant }).catch((err) => {
      throw new EcfError("provider_error", cpError(err));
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
      ROLE_RANK[auth.user.role] >= ROLE_RANK.operator && !["Completed", "Failed", "Interrupted", "Cancelled"].includes(j.state ?? "")
        ? `<form method="post" action="/jobs/${escAttr(j.job_id ?? j.id ?? "")}/cancel" class="inline">${csrfField(auth)}<button class="danger" type="submit">取消</button></form>`
        : "",
    ]);
    const states = ["", "Queued", "Placing", "Acquiring", "Preparing", "Running", "Collecting", "Completed", "Failed", "Interrupted", "Cancelled"];
    const stateLabel = (s: string): string => (s === "" ? "全部状态" : s);
    const filter = `<form method="get" class="form-row">
      <select name="state">${states.map((s) => `<option value="${s}"${q.state === s ? " selected" : ""}>${stateLabel(s)}</option>`).join("")}</select>
      <button type="submit" class="ghost">筛选</button>
      ${ROLE_RANK[auth.user.role] >= ROLE_RANK.operator ? `<a href="/jobs/new" class="btn">＋ 提交任务</a>` : ""}
    </form>`;
    return reply.type("text/html").send(
      page(
        auth,
        "任务",
        "jobs",
        `<h1>任务</h1>${filter}${flash("err", q.err)}${flash("ok", q.ok)}${table(["任务", "状态", "提交时间", "结果", "操作"], rows, "还没有任务，点「＋ 提交任务」开始")}`,
        true,
      ),
    );
  });

  /** Minimal shell-like splitter: whitespace-separated, "…" / '…' group args. */
  function splitCommand(input: string): string[] {
    const out: string[] = [];
    let cur = "";
    let quote: '"' | "'" | null = null;
    for (const ch of input) {
      if (quote) {
        if (ch === quote) quote = null;
        else cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (cur) {
          out.push(cur);
          cur = "";
        }
      } else cur += ch;
    }
    if (cur) out.push(cur);
    return out;
  }

  app.get("/jobs/new", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    if (q.mode === "json") {
      const sample = JSON.stringify(
        {
          job: { idempotency_key: `admin-${Date.now()}`, tenant: tenantFilter(auth) },
          compute: { cpu: 2, memory_gib: 4, max_seconds: 600, interruptible: true },
          runtime: { image: "registry.internal/example/node", digest: `sha256:${"0".repeat(64)}` },
          network: { egress_class: "registries" },
          execution: { command: ["node", "-e", "console.log('hello')"], timeout_seconds: 300, side_effects: "none" },
        },
        null,
        1,
      );
      return reply.type("text/html").send(
        page(
          auth,
          "提交 Job",
          "jobs",
          `<h1>提交 Job（JSON）</h1>${errFlash(q.err)}${flash("ok", q.ok)}
          <p class="muted"><a href="/jobs/new">← 返回简易表单</a> · JobSpec 全字段见 docs/USAGE.md</p>
          <form method="post" action="/jobs">
            ${csrfField(auth)}
            <input type="hidden" name="mode" value="json">
            <textarea name="spec" rows="18" required>${esc(sample)}</textarea>
            <div class="form-row"><button type="submit">提交（幂等键去重, AC8）</button></div>
          </form>`,
        ),
      );
    }
    const key = `admin-${Date.now()}`;
    const d = submitDefaults();
    // 报价页「用此规格」带 cpu/mem/regions 查询参数进来，回填资源输入框（非法值回落默认）
    const qCpu = Number(q.cpu);
    const qMem = Number(q.mem);
    const cpuVal = Number.isFinite(qCpu) && qCpu > 0 ? String(qCpu) : "2";
    const memVal = Number.isFinite(qMem) && qMem > 0 ? String(qMem) : "4";
    const sshKeys = runtime.sshKeys?.list() ?? [];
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
      page(
        auth,
        "提交任务",
        "jobs",
        `<h1>提交任务</h1>${errFlash(q.err)}${flash("ok", q.ok)}
        <p class="muted">填「要执行的命令」和所需资源即可，其余保持默认。任务会优先调度到固定池节点，不够时溢出到云。</p>
        <form method="post" action="/jobs">
          ${csrfField(auth)}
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
                ${(runtime.providers?.length ? runtime.providers : [{ name: "aliyun" }, { name: "tencent" }]).map((p) => `<option value="${escAttr(p.name)}"${(q.provider || d.provider) === p.name ? " selected" : ""}>${esc(p.name)}</option>`).join("")}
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
  });

  app.post("/jobs", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    const back = (msg: string): void => {
      void reply.redirect(`/jobs/new?err=${encodeURIComponent(msg)}`);
    };
    // S01 (#275): the submission tenant is the deployment-effective tenant —
    // foreign-tenant FORM/JSON bodies are rejected BEFORE any CP submit.
    const pinnedTenant = tenantFilter(auth);
    let spec: unknown;
    if (body.mode === "json") {
      try {
        spec = JSON.parse(body.spec ?? "");
      } catch {
        return back("JobSpec 不是合法 JSON");
      }
      const specObj = (spec ?? null) as { job?: { tenant?: unknown } } | null;
      if (specObj != null && typeof specObj === "object" && specObj.job != null && typeof specObj.job === "object") {
        const requested = specObj.job.tenant;
        if (typeof requested === "string" && requested !== "" && requested !== pinnedTenant) {
          return back("任务租户固定为本部署租户，拒绝跨租户提交");
        }
        specObj.job.tenant = pinnedTenant;
      }
    } else {
      const command = splitCommand(body.command ?? "");
      const cpu = Number(body.cpu);
      const memoryGib = Number(body.memory_gib);
      const timeout = Number(body.timeout_seconds);
      if (!Number.isInteger(cpu) || cpu < 1) return back("CPU 必须是 ≥1 的整数");
      if (!(memoryGib > 0)) return back("内存必须是正数");
      if (!(timeout > 0)) return back("超时必须是正数");
      if (command.length === 0) return back("命令不能为空");
      if (body.tenant != null && body.tenant !== "" && body.tenant !== pinnedTenant) {
        return back("任务租户固定为本部署租户，拒绝跨租户提交");
      }
      const regions = (body.regions ?? "")
        .split(/[,，\s]+/)
        .map((r) => r.trim())
        .filter(Boolean);
      spec = {
        job: {
          idempotency_key: (body.idempotency_key ?? "").trim() || `admin-${Date.now()}`,
          tenant: pinnedTenant,
          source: "admin",
          ssh_key: (body.ssh_key ?? "").trim(),
        },
        compute: {
          cpu,
          memory_gib: memoryGib,
          max_seconds: timeout,
          interruptible: body.interruptible === "on",
          billing: body.interruptible === "on" ? ["spot", "on_demand"] : ["on_demand"],
          ...(body.provider ? { provider: body.provider } : {}),
          ...(regions.length > 0 ? { regions } : {}),
        },
        runtime: { image: body.image || "registry.internal/example/node", digest: `sha256:${"a".repeat(64)}` },
        network: { egress_class: "registries" },
        execution: { command, timeout_seconds: timeout, side_effects: "none" },
      };
    }
    try {
      const resp = (await cp.submitJob(spec)) as { job?: JobLike; created?: boolean } | JobLike;
      // CP returns { job, created } — unwrap before reading the id.
      const createdJob = (resp as { job?: JobLike }).job ?? (resp as JobLike);
      return reply.redirect(`/jobs/${encodeURIComponent(createdJob.job_id ?? createdJob.id ?? "")}`);
    } catch (err) {
      return back(cpError(err));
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
    // S01 (#275): tenant isolation for EVERY role — a guessed foreign job id
    // is denied (typed 403) before the logs/evidence/artifacts fan-out below.
    const jobTenant = j.spec?.job?.tenant ?? j.tenant ?? "default";
    if (jobTenant !== auth.user.tenant) {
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
    const cost = estimatedCost(evidenceRaw);
    const costCards = cost
      ? `<div class="cards">${card("估算成本", `${cost.total} ${cost.currency}`.trim())}${card("计费", cost.elastic ? "弹性云（Spot 优先）" : "固定池")}</div>`
      : "";
    const cancelBtn =
      ROLE_RANK[auth.user.role] >= ROLE_RANK.operator && !["Completed", "Failed", "Interrupted", "Cancelled"].includes(j.state ?? "")
        ? `<form method="post" action="/jobs/${escAttr(id)}/cancel" class="inline">${csrfField(auth)}<button class="danger" type="submit">取消任务</button></form>`
        : "";
    const bodyHtml = `
      <h1>任务 <span class="mono" data-copy title="点击复制">${esc(j.spec?.job?.idempotency_key ?? id.slice(0, 12))}</span> ${pill(j.state)}</h1>
      ${jobSteps(j.state)}
      <p class="muted">提交于 ${fmtTime(j.created_at)}${j.updated_at ? ` · 更新于 ${fmtTime(j.updated_at)}` : ""} · 第 ${esc(j.attempt ?? 1)} 次尝试 · 租户 <code class="k">${esc(j.spec?.job?.tenant ?? j.tenant ?? "")}</code>${j.lease_id ? ` · 运行在租约 <a href="/leases" title="前往云资源页"><span class="mono" data-copy title="点击复制">${esc(j.lease_id.slice(0, 14))}…</span></a>` : ""}</p>
      <div class="form-row">${cancelBtn}</div>
      <h2>运行输出</h2>
      <p class="muted">日志 3 秒自动跟随（上滚暂停）</p>
      <div class="logs" id="logs" data-follow="1">${logs || '<span class="muted">（暂无输出）</span>'}</div>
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
    return reply.type("text/html").send(page(auth, `任务 ${id.slice(0, 12)}`, "jobs", bodyHtml, !["Completed", "Failed", "Interrupted", "Cancelled"].includes(j.state ?? "")));
  });

  app.post("/jobs/:id/cancel", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id: string }).id;
    // S01 (#275): authorize the target object BEFORE the privileged effect —
    // the job must be readable and belong to the pinned tenant. A CP outage
    // fails closed (typed error, NO cancel call) and is never converted into
    // a fake success.
    let jobTenant: string;
    try {
      const job = (await cp.getJob(id)) as JobLike;
      const j = (job as { job?: JobLike }).job ?? job;
      jobTenant = j.spec?.job?.tenant ?? j.tenant ?? "default";
    } catch (err) {
      return reply.redirect(`/jobs?err=${encodeURIComponent(cpError(err))}`);
    }
    if (jobTenant !== auth.user.tenant) {
      return reply.redirect(`/jobs?err=${encodeURIComponent("任务不存在或不可见")}`);
    }
    try {
      await cp.cancelJob(id);
      audit(auth, "job.cancel", id, "取消任务");
    } catch {
      /* surface via job page state */
    }
    return reply.redirect(`/jobs/${encodeURIComponent(id)}`);
  });

  // ---- leases ------------------------------------------------------------------

  app.get("/leases", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    const leasesRaw = (await cp.listLeases().catch((err) => {
      throw new EcfError("provider_error", cpError(err));
    })) as { leases?: LeaseLike[] } | LeaseLike[];
    const leases = asArray<LeaseLike>(leasesRaw, "leases");
    // S01 (#275): tenant pin for EVERY role — admins see their own deployment
    // tenant only (guessed foreign lease ids stay invisible).
    const scoped = leases.filter((l) => leaseTenant(l) === auth.user.tenant);
    // ① newest first + paginated
    const ordered = [...scoped].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
    const PAGE_SIZE = 20;
    const { slice, page: pageNum, total } = paginate(ordered, q.page, PAGE_SIZE);
    const liveCount = ordered.filter((l) => !["Released", "Failed", "Lost"].includes(l.state)).length;
    const liveSpend = ordered
      .filter((l) => !["Released", "Failed", "Lost"].includes(l.state))
      .reduce((acc, l) => acc + leaseCost(l).total, 0);
    const rows = slice.map((l) => {
      const cost = leaseCost(l);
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
          ROLE_RANK[auth.user.role] >= ROLE_RANK.operator && !["Released", "Failed", "Lost"].includes(l.state)
            ? `<form method="post" action="/leases/${escAttr(l.lease_id)}/release" class="inline">${csrfField(auth)}<input type="hidden" name="reason" value="admin manual release"><button class="danger" type="submit">释放</button></form>`
            : "",
          runtime.sshAccess && auth.user.role === "admin" && l.resource_id && !["Released", "Failed", "Lost"].includes(l.state)
            ? `<form method="post" action="/leases/${escAttr(l.lease_id)}/ssh-open" class="inline">${csrfField(auth)}<input name="source_ip" placeholder="你的出口 IP" required size="12" style="width:130px;padding:4px 6px" data-remember><button type="submit" title="临时放行 SSH（随机高端口 + 临时公网 IP）">SSH ▸</button></form>` +
              `<form method="post" action="/leases/${escAttr(l.lease_id)}/ssh-close" class="inline">${csrfField(auth)}<button class="ghost" type="submit" title="撤销放行并释放临时 EIP">关闭</button></form>`
            : "",
          runtime.webSsh && ROLE_RANK[auth.user.role] >= ROLE_RANK.operator && l.resource_id && !["Released", "Failed", "Lost"].includes(l.state)
            ? `<form method="post" action="/leases/${escAttr(l.lease_id)}/webssh" class="inline" target="_blank">${csrfField(auth)}<button type="submit" title="浏览器终端（经管理主机内网中转，15 分钟空闲自动断开）">⌨ 终端</button></form>` +
              `<form method="post" action="/leases/${escAttr(l.lease_id)}/webssh-close" class="inline">${csrfField(auth)}<button class="ghost" type="submit" title="立即关闭网页终端">断开</button></form>`
            : "",
        ].filter(Boolean).join(" "),
      ];
    });
    return reply
      .type("text/html")
      .send(
        page(
          auth,
          "云资源",
          "leases",
          `<h1>云资源（弹性租约）</h1>
          ${errFlash(q.err)}${flash("ok", q.ok)}
          <p class="muted">固定池不够用时，系统会在云端临时开通机器（优先 Spot），任务结束后自动释放。这里查看/管理这些租约。共 ${total} 条（运行中 ${liveCount} 台，累计费用 ¥${liveSpend.toFixed(3)}），按创建时间倒序。</p>
          ${runtime.sshAccess ? `<p class="muted">SSH ▸：临时放行 SSH——随机高端口只对你的出口 IP 开放，实例无公网 IP 时自动临时绑定 EIP（关闭时释放）。需要在配置里设置 SSH 公钥（<code class="k">ssh.publicKey</code>）并在镜像内应用端口（scripts/node-image-prepare.sh）。</p>` : ""}
          ${refreshButton()}
          ${table(["租约", "状态", "用途", "云商", "规格", "区域", "实例", "到期时间", "费用", "操作"], rows)}
          ${pager("/leases", pageNum, PAGE_SIZE, total)}`,
          true,
        ),
      );
  });

  app.post("/leases/:id/webssh", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    if (!runtime.webSsh) return reply.redirect("/leases?err=" + encodeURIComponent("网页终端未注入（需在管理主机安装 ttyd 并由 ecf admin 启用）"));
    const id = (req.params as { id: string }).id;
    const leasesRaw = (await cp.listLeases().catch(() => ({ leases: [] }))) as { leases?: LeaseLike[] } | LeaseLike[];
    const lease = asArray<LeaseLike>(leasesRaw, "leases").find((l) => l.lease_id === id);
    // S01 (#275): authorize the target lease BEFORE opening the terminal — a
    // guessed foreign lease id yields the typed not-found, zero worker effect.
    if (!lease || leaseTenant(lease) !== auth.user.tenant || !lease.resource_id || ["Released", "Failed", "Lost"].includes(lease.state)) {
      return reply.redirect("/leases?err=" + encodeURIComponent("租约不存在、已结束或没有关联实例"));
    }
    try {
      const session = await runtime.webSsh.open({ provider: lease.provider, region: lease.region ?? "", lease_id: lease.lease_id, instance_id: lease.resource_id });
      audit(auth, "webssh.open", lease.resource_id ?? id, `槽位 ${session.slot}，15 分钟空闲自动关闭`);
      // Auth-by-URL: the random token in the path IS the credential —
      // the browser opens the terminal directly, no basic-auth popup.
      return reply.redirect(session.url);
    } catch (err) {
      return reply.redirect("/leases?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/leases/:id/webssh-close", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    if (!runtime.webSsh) return reply.redirect("/leases");
    const id = (req.params as { id: string }).id;
    // S01 (#275): authorize the lease target before the close effect.
    const leasesRaw = (await cp.listLeases().catch(() => ({ leases: [] }))) as { leases?: LeaseLike[] } | LeaseLike[];
    const lease = asArray<LeaseLike>(leasesRaw, "leases").find((l) => l.lease_id === id);
    if (!lease || leaseTenant(lease) !== auth.user.tenant) {
      return reply.redirect("/leases?err=" + encodeURIComponent("租约不存在或不可见"));
    }
    runtime.webSsh.close(id);
    audit(auth, "webssh.close", id, "关闭网页终端");
    return reply.redirect("/leases?ok=" + encodeURIComponent("网页终端已关闭"));
  });

  // ---- 实例详情（②）---------------------------------------------------------------

  app.get("/instances/:id", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id: string }).id;
    const leasesRaw = (await cp.listLeases().catch(() => ({ leases: [] }))) as { leases?: LeaseLike[] } | LeaseLike[];
    const all = asArray<LeaseLike>(leasesRaw, "leases");
    const lease = all.find((l) => l.resource_id === id);
    // S01 (#275): a foreign-tenant instance renders the same not-found page as
    // an absent one — no existence confirmation, no foreign facts.
    if (!lease || leaseTenant(lease) !== auth.user.tenant) {
      return reply.type("text/html").send(page(auth, "实例未找到", "leases", `<h1>实例未找到</h1><p class="muted">没有租约关联实例 <span class="mono">${esc(id)}</span>（可能已释放且记录滚动）。</p><p><a href="/leases">← 返回云资源</a></p>`));
    }
    const cost = leaseCost(lease);
    // Live cloud state (best-effort; released instances may 404).
    let live: { status: string; private_ip: string | null; public_ip: string | null; interrupt_at: string | null; message: string | null } | null = null;
    let liveErr = "";
    if (runtime.instanceProbe && !["Released", "Failed", "Lost"].includes(lease.state)) {
      try {
        live = await runtime.instanceProbe.observe({ provider: lease.provider, region: lease.region ?? "", lease_id: lease.lease_id, instance_id: id });
      } catch (err) {
        liveErr = err instanceof Error ? err.message : String(err);
      }
    }
    const actions = [
      ROLE_RANK[auth.user.role] >= ROLE_RANK.operator && !["Released", "Failed", "Lost"].includes(lease.state)
        ? `<form method="post" action="/leases/${escAttr(lease.lease_id)}/release" class="inline">${csrfField(auth)}<input type="hidden" name="reason" value="instance detail release"><button class="danger" type="submit">释放租约</button></form>`
        : "",
      runtime.webSsh && ROLE_RANK[auth.user.role] >= ROLE_RANK.operator && !["Released", "Failed", "Lost"].includes(lease.state)
        ? `<form method="post" action="/leases/${escAttr(lease.lease_id)}/webssh" class="inline" target="_blank">${csrfField(auth)}<button type="submit">⌨ 网页终端</button></form>` +
          `<form method="post" action="/leases/${escAttr(lease.lease_id)}/webssh-close" class="inline">${csrfField(auth)}<button class="ghost" type="submit">断开终端</button></form>`
        : "",
      runtime.sshAccess && auth.user.role === "admin" && !["Released", "Failed", "Lost"].includes(lease.state)
        ? `<form method="post" action="/leases/${escAttr(lease.lease_id)}/ssh-open" class="inline">${csrfField(auth)}<input name="source_ip" placeholder="你的出口 IP" required size="12" style="width:130px;padding:4px 6px" data-remember><button type="submit">SSH ▸ 公网放行</button></form>`
        : "",
    ].filter(Boolean).join(" ");
    return reply.type("text/html").send(
      page(
        auth,
        `实例 ${id.slice(0, 16)}`,
        "leases",
        `<h1>实例 <span class="mono" data-copy>${esc(id)}</span> ${pill(lease.state)}</h1>
        <p><a href="/leases">← 返回云资源</a></p>${refreshButton()}
        <div class="cards">
          ${card("云商 / 区域", `${lease.provider} / ${lease.region ?? "—"}`)}
          ${card("用途", lease.purpose === "woodpecker" ? "CI 执行器" : (lease.purpose ?? "任务"))}
          ${card("规格", lease.offer?.instance_type ?? lease.resource_class)}
          ${card("单价", cost.hourly != null ? `¥${cost.hourly.toFixed(4)}/h` : "—")}
          ${card("累计费用", cost.hourly != null ? `¥${cost.total.toFixed(3)}` : "—")}
          ${card("存活时长", `${cost.hours.toFixed(1)}h`)}
        </div>
        <h2>云侧实时状态</h2>
        ${live ? table(["状态", "内网 IP", "公网 IP", "中断计划", "说明"], [[pill(live.status), `<span class="mono">${esc(live.private_ip ?? "—")}</span>`, `<span class="mono">${esc(live.public_ip ?? "—")}</span>`, esc(live.interrupt_at ?? "—"), esc(live.message ?? "—")]]) : `<p class="muted">${liveErr ? `探测失败：${esc(liveErr)}` : "已释放或无探测能力"}</p>`}
        <h2>租约</h2>
        ${table(["租约", "状态", "计费", "创建", "到期"], [[`<a href="/leases" class="mono">${esc(lease.lease_id.slice(0, 16))}…</a>`, pill(lease.state), esc(lease.billing ?? "—"), fmtTime(lease.created_at), fmtTime(lease.expires_at)]])}
        ${actions ? `<h2>操作</h2><div class="actions">${actions}</div>` : ""}`,
        true,
      ),
    );
  });

  app.post("/leases/:id/ssh-open", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.sshAccess) return reply.status(404).send({ error: { code: "not_found", message: "ssh access not injected" } });
    const id = (req.params as { id: string }).id;
    const sourceIp = (((req.body ?? {}) as Record<string, string>).source_ip ?? "").trim();
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(sourceIp)) {
      return reply.redirect("/leases?err=" + encodeURIComponent("请填写有效的来源 IPv4（你的出口 IP）"));
    }
    // Resolve the lease via the CP to get provider/region/instance.
    const leasesRaw = (await cp.listLeases().catch(() => ({ leases: [] }))) as { leases?: LeaseLike[] } | LeaseLike[];
    const lease = asArray<LeaseLike>(leasesRaw, "leases").find((l) => l.lease_id === id);
    // S01 (#275): authorize the pinned lease target BEFORE the firewall effect.
    if (!lease || leaseTenant(lease) !== auth.user.tenant || !lease.resource_id) {
      return reply.redirect("/leases?err=" + encodeURIComponent("租约不存在或没有关联实例"));
    }
    try {
      const r = await runtime.sshAccess.open({
        provider: lease.provider,
        region: lease.region ?? "",
        lease_id: lease.lease_id,
        instance_id: lease.resource_id,
        source_ip: sourceIp,
      });
      const how = r.publicIp
        ? `ssh root@${r.publicIp} -p ${r.port}`
        : "实例无公网 IP（EIP 绑定失败）——规则已放行，请确认公网地址";
      audit(auth, "ssh.open", id, `来源 IP ${sourceIp}${r.publicIp ? ` → ssh -p ${r.port} ${r.publicIp}` : "（无公网 IP）"}`);
      return reply.redirect(
        "/leases?ok=" + encodeURIComponent(`${how}${r.eipAttached ? "（已临时绑定 EIP，关闭时自动释放）" : ""}`),
      );
    } catch (err) {
      return reply.redirect("/leases?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/leases/:id/ssh-close", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.sshAccess) return reply.status(404).send({ error: { code: "not_found", message: "ssh access not injected" } });
    const id = (req.params as { id: string }).id;
    const leasesRaw = (await cp.listLeases().catch(() => ({ leases: [] }))) as { leases?: LeaseLike[] } | LeaseLike[];
    const lease = asArray<LeaseLike>(leasesRaw, "leases").find((l) => l.lease_id === id);
    // S01 (#275): authorize the pinned lease target BEFORE the close effect.
    if (!lease || leaseTenant(lease) !== auth.user.tenant || !lease.resource_id) {
      return reply.redirect("/leases?err=" + encodeURIComponent("租约不存在或没有关联实例"));
    }
    try {
      await runtime.sshAccess.close({ provider: lease.provider, region: lease.region ?? "", lease_id: lease.lease_id, instance_id: lease.resource_id });
      audit(auth, "ssh.close", id, "撤销 SSH 放行并释放临时 EIP");
      return reply.redirect("/leases?ok=" + encodeURIComponent("SSH 放行已关闭（规则撤销，临时 EIP 已释放）"));
    } catch (err) {
      return reply.redirect("/leases?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/leases/:id/release", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id: string }).id;
    const reason = ((req.body ?? {}) as Record<string, string>).reason ?? "admin manual release";
    // S01 (#275): authorize the target lease BEFORE the privileged release —
    // a CP outage fails closed (typed error, NO release call) and is never
    // converted into a silent success; a guessed foreign lease id is denied.
    let lease: LeaseLike | undefined;
    try {
      const leasesRaw = (await cp.listLeases()) as { leases?: LeaseLike[] } | LeaseLike[];
      lease = asArray<LeaseLike>(leasesRaw, "leases").find((l) => l.lease_id === id);
    } catch (err) {
      return reply.redirect("/leases?err=" + encodeURIComponent(cpError(err)));
    }
    if (!lease || leaseTenant(lease) !== auth.user.tenant) {
      return reply.redirect("/leases?err=" + encodeURIComponent("租约不存在或不可见"));
    }
    try {
      await cp.releaseLease(id, reason);
      audit(auth, "lease.release", id, `释放原因：${reason}`);
    } catch {
      /* idempotent by design */
    }
    return reply.redirect("/leases");
  });

  // ---- 镜像（Node Image：从运行实例烘焙云机器开机镜像，AC5）------------------------

  app.get("/images", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    if (!runtime.nodeImages) {
      return reply.type("text/html").send(
        page(
          auth,
          "镜像",
          "images",
          `<h1>镜像</h1><div class="flash err">镜像管理仅在 <code class="k">ecf admin --dev</code>（内嵌控制面）下可用。</div>`,
        ),
      );
    }
    const activeId = runtime.nodeImages.activeRevisionId();
    const revRows = runtime.nodeImages.revisions().map((r) => [
      `<a href="/images/${escAttr(r.revision_id)}" class="mono">${esc(r.revision_id)}</a>${r.revision_id === activeId ? ` ${pill("active")}` : ""}`,
      fmtTime(r.created_at),
      esc(r.build_source || "—"),
      r.images.map((i) => `${esc(i.provider)}/${esc(i.region)} <span class="mono" data-copy title="点击复制">${esc(i.image_id)}</span>`).join("<br>") || "—",
      esc(r.notes || ""),
    ]);
    const buildRows = runtime.nodeImages.builds().map((b) => [
      `<span class="mono">${esc(b.name)}</span>`,
      pill(b.state === "creating" ? "Creating" : b.state === "available" ? "Completed" : "Failed"),
      `${esc(b.provider)}/${esc(b.region)}`,
      `<span class="mono" data-copy title="点击复制">${esc(b.image_id ?? b.instance_id)}</span>`,
      fmtTime(b.started_at),
      esc(b.error ?? (b.revision_id ? `已登记为 ${b.revision_id}` : "云侧构建中…")),
    ]);
    // F299-01: legacy build-candidate metadata is never visible across tenants.
    // A CP outage is UNKNOWN, not an empty candidate list.
    const leasesRaw = (await cp.listLeases().catch((err) => {
      throw new EcfError("provider_error", cpError(err));
    })) as { leases?: LeaseLike[] } | LeaseLike[];
    const leases = asArray<LeaseLike>(leasesRaw, "leases");
    const candidates = leases.filter((l) =>
      leaseTenant(l) === tenantFilter(auth) && l.resource_id && ["Bound", "Active"].includes(l.state));
    const options = candidates
      .map(
        (l) =>
          `<option value="${escAttr(`${l.provider}|${l.region ?? ""}|${l.resource_id ?? ""}`)}">${esc(l.provider)} · ${esc(l.region ?? "?")} · ${esc(l.resource_id ?? "")}</option>`,
      )
      .join("");
    const buildForm =
      auth.user.role === "admin"
        ? `<h2>从运行实例构建镜像</h2>
        <p class="muted">把某台正在运行的弹性机器的系统盘制成自定义镜像（云侧异步，约几分钟）。完成后自动登记为新的 Node Image 并激活——之后开通的弹性机器都用它启动。</p>
        <form method="post" action="/images/build" class="form-row">
          ${csrfField(auth)}
          <select name="instance" required ${candidates.length === 0 ? "disabled" : ""}>
            <option value="">${candidates.length === 0 ? "（当前没有运行中的弹性实例——先跑一个会溢出到云的任务）" : "选择运行中的实例"}</option>
            ${options}
          </select>
          <input name="name" placeholder="镜像名（如 ni-20260921）" value="ni-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}" required style="width:180px">
          <button type="submit" ${candidates.length === 0 ? "disabled" : ""}>开始构建</button>
        </form>
        <p class="muted">提示：实例上的环境要先准备好（装好 agent 依赖等）；阿里云建议构建前确认数据已落盘。</p>
        <h2>手工登记已有镜像</h2>
        <p class="muted">把云账号里现成的镜像 ID（如公共 Ubuntu 24.04）登记进来即可开弹性实例——开机脚本自会装好环境。先用公共镜像开一台 → 在上面跑 <code class="k">scripts/prepare-woodpecker-image.sh</code> → 再用上面的"从运行实例构建"固化成秒启动镜像。</p>
        <form method="post" action="/images/register" class="form-row">
          ${csrfField(auth)}
          <select name="provider">
            ${(runtime.providers?.length ? runtime.providers : [{ name: "aliyun" }, { name: "tencent" }]).map((p) => `<option value="${escAttr(p.name)}">${esc(p.name)}</option>`).join("")}
          </select>
          <input name="region" placeholder="区域（如 cn-hongkong）" required style="width:150px">
          <input name="image_id" placeholder="镜像 ID（如 img-mmytdhbn）" required style="width:200px">
          <button type="submit">登记并激活</button>
        </form>`
        : `<h2>从运行实例构建镜像</h2><p class="muted">仅 admin 角色可发起构建。</p>`;
    const bakeForm =
      auth.user.role === "admin"
        ? `<h2>一键构建新镜像（开临时实例 → 定制 → 固化）</h2>
        <p class="muted">从当前激活镜像开一台一次性实例（Spot，用完自动销毁），执行下面的定制脚本后把整台机器固化成新镜像并激活。脚本用 <code class="k">#!/bin/sh</code>（Alpine/musl）。注意：LoongCollector 等 glibc-only 软件无法在 Alpine 上安装（官方脚本检测 musl 即退出）——需要时请先手工登记一个 glibc 基底镜像（如 Debian）再用一键构建。</p>
        <form method="post" action="/images/bake-full">
          ${csrfField(auth)}
          <div class="form-row">
            <select name="provider">${(runtime.providers?.length ? runtime.providers : [{ name: "aliyun" }]).map((p) => `<option value="${escAttr(p.name)}">${esc(p.name)}</option>`).join("")}</select>
            <input name="region" placeholder="区域（如 ap-southeast-1）" value="ap-southeast-1" required style="width:190px">
            <input name="zone" placeholder="可用区（可选，如 ap-southeast-1d）" value="" style="width:200px">
            <input name="name" placeholder="新镜像名（如 ni-loong-20260928）" value="ni-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}" required style="width:220px">
          </div>
          <div class="form-row"><textarea name="script" rows="4" placeholder="定制脚本（可选，sh）：在临时实例上执行——装监控 Agent、更新工具链等；执行完等待时间后固化"># 例：apk add --no-cache gcompat curl
# sh loongcollector.sh install ap-southeast-1-internet</textarea></div>
          <div class="form-row">
            <label class="muted">脚本等待</label>
            <input name="wait_minutes" type="number" min="1" max="30" value="5" style="width:70px"> 分钟
            <button type="submit" data-confirm="将开通一台临时云实例（Spot 计费）并制作镜像，确认执行？">开始一键构建</button>
          </div>
        </form>`
        : "";
    return reply.type("text/html").send(
      page(
        auth,
        "镜像",
        "images",
        `<h1>镜像（云机器开机镜像）</h1>${errFlash(q.err)}${flash("ok", q.ok)}
        <h2>当前 Node Image</h2>
        ${table(["Revision", "创建于", "来源", "镜像（厂商/区域 → ID）", "备注"], revRows, "尚未登记任何镜像")}
        ${buildForm}
        ${bakeForm}
        <h2>构建记录</h2>
        ${table(["名称", "状态", "厂商/区域", "镜像/实例", "发起于", "说明"], buildRows, "暂无构建记录")}`,
        true,
      ),
    );
  });

  app.get("/images/:id", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    if (!runtime.nodeImages) return reply.redirect("/images");
    const id = (req.params as { id: string }).id;
    const rev = runtime.nodeImages.revisions().find((r) => r.revision_id === id);
    if (!rev) return reply.redirect("/images?err=" + encodeURIComponent("revision 不存在"));
    const activeId = runtime.nodeImages.activeRevisionId();
    const build = runtime.nodeImages.builds().find((b) => b.name === id || b.revision_id === id) ?? null;
    const flow = rev.build_source.startsWith("instance:")
      ? "从运行实例固化：选择一台运行中的弹性实例 → 云侧 CreateImage → 轮询至 Available → 注册并激活。"
      : rev.build_source.startsWith("bake:")
        ? "一键构建：开一次性 Spot 实例 → 执行定制脚本 → 固化为镜像 → 注册激活 → 实例 TTL 自毁。"
        : "手工登记：把已有云镜像 ID 登记进 registry 并激活。";
    return reply.type("text/html").send(
      page(
        auth,
        `镜像 ${id}`,
        "images",
        `<h1>镜像详情 <span class="mono">${esc(rev.revision_id)}</span> ${rev.revision_id === activeId ? pill("active") : ""}</h1>
        <p><a href="/images">← 返回镜像列表</a></p>
        <div class="cards">
          ${card("登记时间", fmtTime(rev.created_at))}
          ${card("来源", rev.build_source.slice(0, 22))}
          ${card("云镜像", rev.images.map((i) => i.image_id).join(", ").slice(0, 20))}
        </div>
        <h2>构建流程</h2>
        <p class="muted">${esc(flow)}</p>
        <h2>镜像映射（厂商/区域 → ID）</h2>
        ${table(["厂商", "区域", "镜像 ID"], rev.images.map((i) => [esc(i.provider), esc(i.region), `<span class="mono" data-copy>${esc(i.image_id)}</span>`]))}
        ${build ? `<h2>关联构建记录</h2>${table(["名称", "状态", "实例", "发起于", "说明"], [[`<span class="mono">${esc(build.name)}</span>`, pill(build.state === "creating" ? "Creating" : build.state === "available" ? "Completed" : "Failed"), `<span class="mono">${esc(build.instance_id || (build.image_id ?? ""))}</span>`, fmtTime(build.started_at), esc(build.error ?? build.revision_id ?? "")]])}` : ""}
        <h2>备注 / 软件清单</h2>
        <pre class="evi">${esc(rev.notes || "（无备注）")}</pre>
        <p class="muted">软件清单约定：镜像内 <code class="k">/etc/ecf-image-manifest.txt</code> 记录安装清单（下一次一键构建起生效，脚本会写入 apk/node/go/python 版本摘要）；当前版本可在任一该镜像的实例里查看该文件。</p>`,
        true,
      ),
    );
  });

  app.post("/images/register", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.nodeImages) return reply.status(404).send({ error: { code: "not_found", message: "node images runtime not injected" } });
    const body = (req.body ?? {}) as Record<string, string>;
    if (!body.provider || !body.region || !body.image_id) {
      return reply.redirect("/images?err=" + encodeURIComponent("厂商、区域、镜像 ID 都必填"));
    }
    try {
      const rev = await runtime.nodeImages.register({ provider: body.provider, region: body.region, image_id: body.image_id.trim() });
      audit(auth, "image.register", body.image_id.trim(), `登记并激活镜像（${body.provider}/${body.region}，revision ${rev.revision_id}）`);
      return reply.redirect("/images?ok=" + encodeURIComponent(`镜像已登记并激活（revision ${rev.revision_id}）——弹性实例现在可以用 ${body.provider}/${body.region} 开机`));
    } catch (err) {
      return reply.redirect("/images?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/images/build", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.nodeImages) return reply.status(404).send({ error: { code: "not_found", message: "node images runtime not injected" } });
    const body = (req.body ?? {}) as Record<string, string>;
    const [provider, region = "", instanceId] = (body.instance ?? "").split("|");
    const name = (body.name ?? "").trim();
    if (!provider || !instanceId || !name) {
      return reply.redirect("/images?err=" + encodeURIComponent("请选择实例并填写镜像名"));
    }
    // F299-01: an attacker can POST a guessed provider|region|instance_id
    // without using the filtered GET select. Authorize the actual active
    // Lease BEFORE the cloud image side effect; foreign and absent targets
    // deliberately share the same denial (no existence oracle).
    const targetLeasesRaw = (await cp.listLeases().catch((err) => {
      throw new EcfError("provider_error", cpError(err));
    })) as { leases?: LeaseLike[] } | LeaseLike[];
    const authorizedTarget = asArray<LeaseLike>(targetLeasesRaw, "leases").some((l) =>
      leaseTenant(l) === tenantFilter(auth) &&
      l.resource_id === instanceId &&
      l.provider === provider &&
      (l.region ?? "") === region &&
      ["Bound", "Active"].includes(l.state));
    if (!authorizedTarget) {
      return reply.redirect("/images?err=" + encodeURIComponent("实例不存在或不可见"));
    }
    try {
      const build = await runtime.nodeImages.buildFromInstance({ provider, region, instance_id: instanceId, name });
      audit(auth, "image.build", name, `从 ${build.provider}/${build.region} 实例 ${instanceId} 构建开机镜像`);
      return reply.redirect(
        "/images?ok=" + encodeURIComponent(`构建已发起（${build.provider}/${build.region}，镜像 ${build.image_id ?? "创建中"}）——云侧约需几分钟，下方自动刷新进度`),
      );
    } catch (err) {
      return reply.redirect("/images?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/images/bake-full", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.nodeImages) return reply.status(404).send({ error: { code: "not_found", message: "node images runtime not injected" } });
    const body = (req.body ?? {}) as Record<string, string>;
    const name = (body.name ?? "").trim();
    const region = (body.region ?? "").trim();
    const provider = (body.provider ?? "").trim();
    if (!name || !region || !provider) {
      return reply.redirect("/images?err=" + encodeURIComponent("镜像名、厂商、区域必填"));
    }
    const waitMinutes = Math.min(30, Math.max(1, Number.parseInt(body.wait_minutes ?? "5", 10) || 5));
    try {
      const build = await runtime.nodeImages.bakeFull({
        provider,
        region,
        zone: (body.zone ?? "").trim() || undefined,
        name,
        script: (body.script ?? "").trim() || undefined,
        waitSeconds: waitMinutes * 60,
      });
      audit(auth, "image.bakeFull", name, `一键构建（${provider}/${region}，等待 ${waitMinutes} 分钟）`);
      return reply.redirect("/images?ok=" + encodeURIComponent(`一键构建已发起（${build.id}）：开临时实例 → 执行脚本 → 固化镜像，全程 10-40 分钟，下方构建记录实时显示进度`));
    } catch (err) {
      return reply.redirect("/images?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  // ---- 节点：固定池节点 + 本机 Agent（dev）----------------------------------------

  app.get("/pool", async (_req, reply) => {
    return reply.redirect("/nodes");
  });

  app.get("/nodes", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    const tenant = tenantFilter(auth);
    // S01 (#275 F293-01): a CP outage on the lease feed fails closed with an
    // explicit unknown state — never a silent empty success.
    let leaseFeedError = false;
    const [raw, leasesRaw] = await Promise.all([
      cp.listPoolNodes().catch(() => ({ nodes: [], state: undefined })),
      cp.listLeases().catch(() => {
        leaseFeedError = true;
        return { leases: [] };
      }),
    ]) as [
      {
        nodes?: { node_id: string; status: string; cpu_total: number; cpu_allocated: number; memory_gib_total: number; memory_gib_allocated: number; arch?: string; region?: string | null; last_heartbeat?: string | null; agent_id?: string | null; capabilities?: string[] }[];
        state?: { online_nodes?: number; free_cpu?: number; total_cpu?: number; free_memory_gib?: number; total_memory_gib?: number };
      },
      { leases?: LeaseLike[] },
    ];
    // S01 (#275 F293-01): effective-tenant pin BEFORE render — no foreign
    // lease/instance metadata reaches the running-instances section.
    const elasticLeases = asArray<LeaseLike>(leasesRaw, "leases").filter((l) => leaseTenant(l) === tenant);
    const poolRows = (raw.nodes ?? []).map((n) => [
      `<span class="mono">${esc(n.node_id)}</span>`,
      pill(n.status),
      `${esc(n.cpu_allocated)}/${esc(n.cpu_total)}`,
      `${esc(n.memory_gib_allocated)}/${esc(n.memory_gib_total)}`,
      esc(n.arch ?? ""),
      esc(n.region ?? ""),
      fmtTime(n.last_heartbeat),
    ]);
    const st = raw.state;

    const localSection = runtime.localNodes
      ? `<h2>本机 Agent（在本进程内跑任务）</h2>
        ${(() => {
          const nodes = runtime.localNodes!.list();
          const rows = nodes.map((n) => [
            `<span class="mono">${esc(n.node_id)}</span>`,
            pill(n.running ? "online" : "offline"),
            `${esc(n.cpu)}核 / ${esc(n.memory_gib)}GB`,
            esc(n.arch),
            fmtTime(n.started_at),
            n.running
              ? `<form method="post" action="/nodes/${escAttr(n.node_id)}/stop" class="inline">${csrfField(auth)}<button class="danger" type="submit">停止</button></form>`
              : `<span class="muted">（未运行）</span>`,
          ]);
          return `${table(["节点", "状态", "容量", "架构", "启动于", "操作"], rows, "尚未启动")}
          <form method="post" action="/nodes/start" class="form-row">
            ${csrfField(auth)}
            <input name="node_id" placeholder="节点名" value="local-1" required>
            <input name="cpu" type="number" min="1" value="4" required style="width:70px"> 核 CPU
            <input name="memory_gib" type="number" min="0.5" step="0.5" value="8" required style="width:70px"> GB 内存
            <input name="arch" placeholder="x86_64" value="x86_64" style="width:100px">
            <button type="submit">启动本机节点</button>
          </form>
          <p class="muted">启动后，提交的任务会被调度到本机真实执行（产物/日志落在内嵌存储）。</p>`;
        })()}`
      : "";

    const register = `<details><summary>手动注册一台已有机器到固定池（高级）</summary>
      <form method="post" action="/pool/register" class="form-row" style="margin-top:10px">
        ${csrfField(auth)}
        <input name="node_id" placeholder="node-id" required>
        <input name="cpu" placeholder="核 CPU" type="number" min="1" required style="width:80px">
        <input name="memory_gib" placeholder="GB 内存" type="number" min="1" step="0.5" required style="width:90px">
        <input name="arch" placeholder="x86_64" value="x86_64" style="width:100px">
        <input name="region" placeholder="区域（可选）">
        <button type="submit">注册</button>
      </form>
      <p class="muted">注册后还需在该机器上运行 <code class="k">ecf agent</code> 它才会真正执行任务。</p>
    </details>`;

    return reply.type("text/html").send(
      page(
        auth,
        "节点",
        "nodes",
        `<h1>节点</h1>${errFlash(q.err)}${flash("ok", q.ok)}
        <p class="muted">任务优先调度到固定池节点；池容量不足时自动溢出到云（见「云资源」）。</p>
        ${refreshButton()}
        ${st ? `<div class="cards">${card("在线节点", st.online_nodes ?? 0)}${card("空闲 CPU", `${st.free_cpu ?? "?"}/${st.total_cpu ?? "?"}`)}${card("空闲内存 (GB)", `${st.free_memory_gib ?? "?"}/${st.total_memory_gib ?? "?"}`)}</div>` : ""}
        <h2>固定池节点</h2>
        ${table(["节点", "状态", "CPU（已用/总）", "内存 GB（已用/总）", "架构", "区域", "最近心跳"], poolRows)}
        ${leaseFeedError ? leaseFeedUnknown() : activeLeaseSection(elasticLeases)}
        ${localSection}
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

  // ---- local node agent start/stop (dev runtime, injected by `ecf admin --dev`) ----

  app.post("/nodes/start", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    if (!runtime.localNodes) return reply.status(404).send({ error: { code: "not_found", message: "dev runtime not injected" } });
    const body = (req.body ?? {}) as Record<string, string>;
    const cpu = Number(body.cpu);
    const memoryGib = Number(body.memory_gib);
    if (!body.node_id || !Number.isInteger(cpu) || cpu < 1 || !(memoryGib > 0)) {
      return reply.redirect("/nodes?err=" + encodeURIComponent("参数无效：node_id 必填，CPU ≥1 整数，内存 >0"));
    }
    try {
      const n = await runtime.localNodes.start({ node_id: body.node_id, cpu, memory_gib: memoryGib, arch: body.arch || undefined });
      audit(auth, "node.start", n.node_id, `本机节点已启动（${n.cpu}C/${n.memory_gib}G）`);
      return reply.redirect("/nodes?ok=" + encodeURIComponent(`节点 ${n.node_id} 已启动（${n.cpu}C/${n.memory_gib}G）`));
    } catch (err) {
      return reply.redirect("/nodes?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/nodes/:id/stop", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    if (!runtime.localNodes) return reply.status(404).send({ error: { code: "not_found", message: "dev runtime not injected" } });
    const id = (req.params as { id: string }).id;
    try {
      await runtime.localNodes.stop(id);
      audit(auth, "node.stop", id, "本机节点已停止");
      return reply.redirect("/nodes?ok=" + encodeURIComponent(`节点 ${id} 的 Agent 已停止`));
    } catch (err) {
      return reply.redirect("/nodes?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  // ---- selftest (dev runtime) ----------------------------------------------------

  app.get("/selftest", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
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
    let result: { pass: boolean; checks: SelfTestCheck[] };
    try {
      result = await runtime.selfTest();
    } catch (err) {
      return reply.type("text/html").send(
        page(auth, "Selftest", "selftest", `<h1>自检失败</h1><div class="flash err">${esc(err instanceof Error ? err.message : String(err))}</div><a href="/selftest">返回</a>`),
      );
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

  // ---- 网络页（② 出口与链路）------------------------------------------------------

  app.get("/network", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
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
    const leasesRaw = (await cp.listLeases().catch((err) => {
      throw new EcfError("provider_error", cpError(err));
    })) as { leases?: LeaseLike[] } | LeaseLike[];
    const workers = asArray<LeaseLike>(leasesRaw, "leases")
      .filter((l) => leaseTenant(l) === tenantFilter(auth))
      .filter((l) => !["Released", "Failed", "Lost"].includes(l.state));
    const workerNodes = workers.slice(0, 8).map((l) => {
      const cost = leaseCost(l);
      return `<div class="node"><b>${esc(l.resource_id ?? l.lease_id.slice(0, 12))}</b><span>${esc(l.region ?? "")} · ${esc(l.offer?.instance_type ?? l.resource_class)}${cost.hourly != null ? ` · ¥${cost.hourly.toFixed(4)}/h` : ""}</span></div>`;
    }).join("") || `<div class="node"><b>（无运行中 worker）</b><span>队列空闲时自动缩容到 0</span></div>`;
    return reply.type("text/html").send(
      page(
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
  });

  // ---- 存储页（⑤）：产物/日志统计 -------------------------------------------------

  app.get("/storage", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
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
      page(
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
  });

  // ---- 设置：SSH 公钥 + 提交默认值 ----------------------------------------------

  interface SubmitDefaults {
    provider: string;
    regions: string[];
  }

  function submitDefaults(): SubmitDefaults {
    try {
      const raw = store.getSetting("submitDefaults");
      const parsed = raw ? (JSON.parse(raw) as Partial<SubmitDefaults>) : {};
      return { provider: typeof parsed.provider === "string" ? parsed.provider : "", regions: Array.isArray(parsed.regions) ? parsed.regions.map(String) : [] };
    } catch {
      return { provider: "", regions: [] };
    }
  }

  app.get("/settings", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    const isAdmin = auth.user.role === "admin";
    const keys = runtime.sshKeys?.list() ?? [];
    const keyRows = keys.map((k) => [
      `<span class="mono">${esc(k.name)}</span>${k.isDefault ? ` ${pill("active")}` : ""}`,
      `<span class="mono" style="word-break:break-all">${esc(k.publicKey.slice(0, 40))}…</span>`,
      k.source === "env" ? "环境变量（只读）" : "手工添加",
      isAdmin
        ? (k.isDefault ? "" : `<form method="post" action="/settings/keys/default" class="inline">${csrfField(auth)}<input type="hidden" name="name" value="${escAttr(k.name)}"><button class="ghost" type="submit">设为默认</button></form> `) +
          (k.source === "manual"
            ? `<form method="post" action="/settings/keys/delete" class="inline">${csrfField(auth)}<input type="hidden" name="name" value="${escAttr(k.name)}"><button class="danger" type="submit">删除</button></form>`
            : "")
        : "",
    ]);
    const keysSection = runtime.sshKeys
      ? `<h2>SSH 公钥（临时登录弹性实例用，§10.1）</h2>
        ${table(["名称", "公钥", "来源", "操作"], keyRows, keys.length === 0 ? "还没有公钥——添加一个，或在环境变量 ECF_SSH_PUBLIC_KEY(S) 里配置" : "")}
        ${
          isAdmin
            ? `<form method="post" action="/settings/keys/add" class="form-row">
              ${csrfField(auth)}
              <input name="name" placeholder="名称（如 ops-2026）" required style="width:160px">
              <input name="publicKey" placeholder="ssh-ed25519 AAAA… you@host" required style="flex:1;min-width:300px">
              <label style="color:var(--muted)"><input type="checkbox" name="makeDefault" checked> 设为默认</label>
              <button type="submit">添加</button>
            </form>
            <p class="muted">默认公钥会绑定到新创建的弹性实例；提交任务时也可按任务另选。环境变量密钥删除请清理对应变量。</p>`
            : `<p class="muted">仅 admin 角色可管理公钥。</p>`
        }`
      : `<h2>SSH 公钥</h2><p class="muted">公钥管理仅在 <code class="k">ecf admin --dev</code> 模式下可用。</p>`;
    const d = submitDefaults();
    const defaultsSection = isAdmin
      ? `<h2>提交任务的默认值</h2>
        <form method="post" action="/settings/defaults" class="form-row">
          ${csrfField(auth)}
          默认云厂商
          <select name="provider">
            <option value="">不限</option>
            ${(runtime.providers?.length ? runtime.providers : [{ name: "aliyun" }, { name: "tencent" }]).map((p) => `<option value="${escAttr(p.name)}"${d.provider === p.name ? " selected" : ""}>${esc(p.name)}</option>`).join("")}
          </select>
          默认区域 <input name="regions" placeholder="留空=主地域；多个逗号分隔" value="${escAttr(d.regions.join(", "))}" style="flex:1;min-width:200px">
          <button type="submit">保存</button>
        </form>`
      : "";
    return reply.type("text/html").send(
      page(
        auth,
        "设置",
        "settings",
        `<h1>设置</h1>${flash("err", q.err)}${flash("ok", q.ok)}
        ${keysSection}
        ${defaultsSection}`,
      ),
    );
  });

  app.post("/settings/keys/add", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.sshKeys) return reply.status(404).send({ error: { code: "not_found", message: "ssh keys runtime not injected" } });
    const body = (req.body ?? {}) as Record<string, string>;
    try {
      await runtime.sshKeys.add(body.name ?? "", body.publicKey ?? "");
      if (body.makeDefault === "on") await runtime.sshKeys.setDefault(body.name ?? "");
      audit(auth, "sshkey.add", body.name ?? "", body.makeDefault === "on" ? "添加公钥并设为默认" : "添加公钥");
      return reply.redirect("/settings?ok=" + encodeURIComponent(`公钥 ${body.name} 已添加`));
    } catch (err) {
      return reply.redirect("/settings?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/settings/keys/delete", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.sshKeys) return reply.status(404).send({ error: { code: "not_found", message: "ssh keys runtime not injected" } });
    const name = ((req.body ?? {}) as Record<string, string>).name ?? "";
    try {
      await runtime.sshKeys.remove(name);
      audit(auth, "sshkey.delete", name, "删除公钥");
      return reply.redirect("/settings?ok=" + encodeURIComponent(`公钥 ${name} 已删除`));
    } catch (err) {
      return reply.redirect("/settings?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/settings/keys/default", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.sshKeys) return reply.status(404).send({ error: { code: "not_found", message: "ssh keys runtime not injected" } });
    const name = ((req.body ?? {}) as Record<string, string>).name ?? "";
    try {
      await runtime.sshKeys.setDefault(name);
      audit(auth, "sshkey.default", name, "切换默认公钥");
      return reply.redirect("/settings?ok=" + encodeURIComponent(`默认公钥已切换为 ${name}`));
    } catch (err) {
      return reply.redirect("/settings?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/settings/defaults", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    const regions = (body.regions ?? "")
      .split(/[,，\s]+/)
      .map((r) => r.trim())
      .filter(Boolean);
    store.setSetting("submitDefaults", JSON.stringify({ provider: body.provider ?? "", regions }));
    audit(auth, "settings.defaults", body.provider || "不限", `保存提交默认值（默认区域 ${regions.join("、") || "—"}）`);
    return reply.redirect("/settings?ok=" + encodeURIComponent("提交默认值已保存"));
  });

  // ---- 报价（市场行情轮询）--------------------------------------------------------

  app.get("/market", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    if (!runtime.marketPoller) {
      return reply.type("text/html").send(
        page(auth, "报价", "market", `<h1>报价</h1><div class="flash err">行情轮询仅在 <code class="k">ecf admin --dev</code> 模式下可用。</div>`),
      );
    }
    const st = runtime.marketPoller.status();
    const saved = (() => {
      try {
        const raw = store.getSetting("marketPoller");
        return raw ? (JSON.parse(raw) as { intervalSeconds?: number }) : {};
      } catch {
        return {};
      }
    })();
    // 报价走势：从轮询历史里取该 provider/region 的 min_spot 序列（≤ 最近 50 点）画 sparkline
    const history = st.history ?? [];
    const spotSeries = new Map<string, (number | null)[]>();
    for (const h of history) {
      for (const r of h.regions) {
        const key = `${r.provider}|${r.region}`;
        const arr = spotSeries.get(key) ?? [];
        arr.push(r.min_spot);
        spotSeries.set(key, arr);
      }
    }
    const rows = st.regions.map((r) => [
      esc(r.provider),
      esc(r.region),
      String(r.offers),
      r.error
        ? `<span style="color:var(--bad)">${esc(r.error)}</span>`
        : r.top
            .map(
              (o) =>
                `<div>${esc(o.instance_type)} ${o.vcpu}C/${o.memory_gib}G · <b>${esc(o.price_per_hour)} ${esc(o.currency)}/h</b>${o.billing === "spot" ? ` · 中断率 ${o.interruption_rate != null ? esc(o.interruption_rate) : "?"}` : " · 按量"} <a href="/jobs/new?cpu=${escAttr(o.vcpu)}&mem=${escAttr(o.memory_gib)}&regions=${escAttr(r.region)}" title="以此规格预填提交表单">用此规格</a></div>`,
            )
            .join("") || '<span class="muted">（无报价）</span>',
      sparkline((spotSeries.get(`${r.provider}|${r.region}`) ?? []).slice(-50)),
    ]);
    const isAdmin = auth.user.role === "admin";
    const controls = isAdmin
      ? `<div class="form-row">
          <form method="post" action="/market/poller/start" class="inline">
            ${csrfField(auth)}
            轮询间隔 <input name="interval_seconds" type="number" min="30" max="86400" value="${Math.round((saved.intervalSeconds ?? st.intervalMs / 1000))}" required style="width:90px"> 秒
            <button type="submit">${st.running ? "应用并重启轮询" : "启动轮询"}</button>
          </form>
          ${
            st.running
              ? `<form method="post" action="/market/poller/stop" class="inline">${csrfField(auth)}<button class="danger" type="submit">停止</button></form>`
              : ""
          }
          <form method="post" action="/market/poller/now" class="inline">${csrfField(auth)}<button class="ghost" type="submit">立即刷新</button></form>
        </div>`
      : "";
    return reply.type("text/html").send(
      page(
        auth,
        "报价",
        "market",
        `<h1>报价（云市场行情）</h1>${errFlash(q.err)}${flash("ok", q.ok)}
        <p class="muted">定时轮询各厂商各区域的实例报价（与调度器同源的市场数据）。间隔可调（30 秒 - 24 小时），最小 30 秒以免触发云厂商限流。</p>
        <div class="cards">
          ${card("状态", st.running ? "轮询中" : "已停止")}
          ${card("间隔", `${Math.round(st.intervalMs / 1000)} 秒`)}
          ${card("已轮询", `${st.runs} 次`)}
          ${card("上次耗时", st.durationMs != null ? `${st.durationMs} ms` : "—")}
          ${card("上次时间", st.lastRunAt ? fmtTime(st.lastRunAt) : "—")}
        </div>
        ${st.lastError ? flash("err", `上次轮询有错误：${esc(st.lastError)}`) : ""}
        ${controls}
        <h2>最新快照${st.lastRunAt ? `（${fmtTime(st.lastRunAt)}）` : ""}</h2>
        ${table(["云商", "区域", "报价数", "最便宜的三档", "最低 Spot 走势"], rows, st.runs === 0 ? "尚未轮询——点「启动轮询」或「立即刷新」" : "")}`,
        st.running,
      ),
    );
  });

  app.post("/market/poller/start", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.marketPoller) return reply.status(404).send({ error: { code: "not_found", message: "market poller not injected" } });
    const body = (req.body ?? {}) as Record<string, string>;
    const seconds = Number(body.interval_seconds);
    if (!Number.isFinite(seconds) || seconds < 30 || seconds > 86400) {
      return reply.redirect("/market?err=" + encodeURIComponent("轮询间隔需在 30 秒 - 86400 秒之间"));
    }
    runtime.marketPoller.start(seconds * 1000);
    store.setSetting("marketPoller", JSON.stringify({ intervalSeconds: seconds }));
    audit(auth, "market.start", `${seconds}s`, `启动报价轮询（每 ${seconds} 秒一次）`);
    return reply.redirect("/market?ok=" + encodeURIComponent(`轮询已启动（每 ${seconds} 秒一次），立即执行了首次轮询`));
  });

  app.post("/market/poller/stop", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.marketPoller) return reply.status(404).send({ error: { code: "not_found", message: "market poller not injected" } });
    runtime.marketPoller.stop();
    audit(auth, "market.stop", "", "停止报价轮询");
    return reply.redirect("/market?ok=" + encodeURIComponent("轮询已停止"));
  });

  app.post("/market/poller/now", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.marketPoller) return reply.status(404).send({ error: { code: "not_found", message: "market poller not injected" } });
    try {
      await runtime.marketPoller.pollNow();
      return reply.redirect("/market?ok=" + encodeURIComponent("已刷新"));
    } catch (err) {
      return reply.redirect("/market?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  // ---- woodpecker ------------------------------------------------------------

  app.get("/woodpecker", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    const leases = asArray<{ lease_id: string; state: string; agent_name?: string | null; resource_class: string; idle_since?: string | null; created_at?: string }>(
      await cp.listWoodpeckerLeases().catch(() => []),
    );
    // ③ newest first + paginated
    const ordered = [...leases].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
    const PAGE_SIZE = 20;
    const { slice, page: pageNum, total } = paginate(ordered, q.page, PAGE_SIZE);
    const rows = slice.map((l) => [
      `<span class="mono">${esc(l.lease_id.slice(0, 14))}…</span>`,
      pill(l.state),
      `<span class="mono">${esc(l.agent_name ?? "")}</span>`,
      esc(l.resource_class),
      esc(l.idle_since ? fmtTime(l.idle_since) : "—"),
      fmtTime(l.created_at),
      ROLE_RANK[auth.user.role] >= ROLE_RANK.operator && !["Released", "Failed", "Lost"].includes(l.state)
        ? `<form method="post" action="/leases/${escAttr(l.lease_id)}/release" class="inline">${csrfField(auth)}<input type="hidden" name="reason" value="admin woodpecker release"><button class="danger" type="submit">释放</button></form>`
        : "",
    ]);

    const settingsRaw = store.getSetting("woodpecker");
    let settings: WoodpeckerSettings | null = null;
    try {
      settings = settingsRaw ? WoodpeckerSettingsSchema.parse(JSON.parse(settingsRaw)) : null;
    } catch {
      settings = null;
    }
    const scaler = runtime.ciScaler?.status() ?? null;
    const isAdmin = auth.user.role === "admin";
    // S01 (#275): stored secrets are NEVER echoed back into the form (no
    // apiToken / preProvisionedTokens values in any response). Blank secret
    // fields on save keep the stored credentials (see POST /woodpecker/settings).
    const wpSettingsForm = `<form method="post" action="/woodpecker/settings">
          ${csrfField(auth)}
          <div class="form-row"><input name="serverUrl" placeholder="服务器地址，如 http://wp-host:8000" value="${escAttr(settings?.serverUrl ?? "")}" required style="flex:1;min-width:260px"></div>
          <div class="form-row"><input name="agentServerUrl" placeholder="Agent 回连地址（host:9000，不带 http://，容器内 localhost 不通时必填）" value="${escAttr(settings?.agentServerUrl ?? "")}" style="flex:1"></div>
          <div class="form-row"><input name="apiToken" placeholder="${settings?.apiToken ? "管理 API Token（Bearer）——已配置，留空保持不变" : "管理 API Token（Bearer）"}" value="" style="flex:1"></div>
          <div class="form-row"><input name="agentImage" placeholder='Agent 镜像（必须 digest 锁定）：woodpeckerci/woodpecker-agent:vX@sha256:…' value="${escAttr(settings?.agentImage ?? "")}" style="flex:1"></div>
          <div class="form-row"><textarea name="preProvisionedTokens" rows="4" placeholder="预置 Agent 密钥池（可选，一行一个）${settings && settings.preProvisionedTokens.length > 0 ? "——已配置，留空保持不变" : ""}——当 Woodpecker 不支持创建 Agent 的 API 时必填；即在 Woodpecker 侧预先创建的 agent token（WOODPECKER_AGENT_SECRET），一个 Agent 消耗一个"></textarea></div>
          <div class="form-row"><button type="submit">保存配置</button></div>
        </form>`;
    // 已配置则收起（data-key 供局部刷新后恢复开合状态）；未配置展开引导
    const settingsForm = !isAdmin
      ? `<h2>连接配置</h2><p class="muted">仅 admin 角色可修改。</p>`
      : settings
        ? `<details data-key="ci-settings"><summary>连接配置（已配置，点击修改）</summary>${wpSettingsForm}</details>`
        : `<details open><summary>连接配置</summary>${wpSettingsForm}</details>`;
    const scalerSection = runtime.ciScaler
      ? `<h2>扩缩容</h2>
        ${scaler?.running ? pill("Running") : pill("idle")}
        ${scaler?.last_error ? `<div class="flash err">${esc(scaler.last_error)}</div>` : ""}
        <div class="form-row">
        ${
          scaler?.running
            ? `<form method="post" action="/woodpecker/scaler/stop" class="inline">${csrfField(auth)}<button class="danger" type="submit">停止扩缩容</button></form>`
            : `<form method="post" action="/woodpecker/scaler/start" class="inline">${csrfField(auth)}<button type="submit">启动扩缩容</button></form>`
        }
        </div>
        ${scaler && scaler.audit.length > 0 ? `<h2>最近决策日志</h2><div class="logs">${scaler.audit.map((l) => `<div>${esc(l)}</div>`).join("")}</div>` : ""}`
      : `<h2>扩缩容</h2><p class="muted">内嵌扩缩容仅在 <code class="k">ecf admin</code> 启动的管理端可用。</p>`;

    return reply.type("text/html").send(
      page(
        auth,
        "CI 集成",
        "woodpecker",
        `<h1>CI 集成（Woodpecker 执行器）</h1>${errFlash(q.err)}${flash("ok", q.ok)}
        <p class="muted">Woodpecker CI 的流水线执行器以租约形式托管在 ECF 上：按队列积压自动扩容（每个执行器同时跑一条流水线），空闲自动缩容释放。</p>
        ${settings ? "" : `<div class="flash err">尚未配置 Woodpecker 连接——填下方「连接配置」后即可在管理端启停扩缩容。</div>`}
        ${settingsForm}
        ${scalerSection}
        <h2>执行器租约（${total} 条，倒序）</h2>
        ${refreshButton()}
        ${table(["租约", "状态", "执行器", "规格", "空闲自", "创建", "操作"], rows)}
        ${pager("/woodpecker", pageNum, PAGE_SIZE, total)}`,
        true,
      ),
    );
  });

  app.post("/woodpecker/settings", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    // S01 (#275): the form never carries the stored secrets back, so blank
    // secret fields mean "keep the previous credential" — never a wipe.
    let previous: WoodpeckerSettings | null = null;
    try {
      const raw = store.getSetting("woodpecker");
      previous = raw ? WoodpeckerSettingsSchema.parse(JSON.parse(raw)) : null;
    } catch {
      previous = null;
    }
    const preProvisionedRaw = (body.preProvisionedTokens ?? "").trim();
    const parsed = WoodpeckerSettingsSchema.safeParse({
      serverUrl: (body.serverUrl ?? "").trim(),
      agentServerUrl: (body.agentServerUrl ?? "").trim(),
      apiToken: (body.apiToken ?? "").trim() || previous?.apiToken || "",
      agentImage: (body.agentImage ?? "").trim(),
      preProvisionedTokens:
        preProvisionedRaw === "" && previous
          ? previous.preProvisionedTokens
          : preProvisionedRaw
            .split(/\r?\n/)
            .map((t) => t.trim())
            .filter(Boolean),
    });
    if (!parsed.success) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent("服务器地址必填"));
    }
    store.setSetting("woodpecker", JSON.stringify(parsed.data));
    audit(auth, "woodpecker.settings", parsed.data.serverUrl, "保存 CI 连接配置");
    return reply.redirect("/woodpecker?ok=" + encodeURIComponent("连接配置已保存"));
  });

  app.post("/woodpecker/scaler/start", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.ciScaler) return reply.status(404).send({ error: { code: "not_found", message: "ci scaler not injected" } });
    const raw = store.getSetting("woodpecker");
    let settings: WoodpeckerSettings;
    try {
      settings = WoodpeckerSettingsSchema.parse(raw ? JSON.parse(raw) : undefined);
    } catch {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent("请先正确填写连接配置（服务器地址必填）"));
    }
    const missing: string[] = [];
    if (!settings.apiToken) missing.push("管理 API Token");
    if (!settings.agentImage) missing.push("Agent 镜像（digest 锁定）");
    if (missing.length > 0) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent("缺少：" + missing.join("、")));
    }
    try {
      await runtime.ciScaler.start(settings);
      audit(auth, "woodpecker.scaler.start", settings.serverUrl, "启动 CI 扩缩容");
      return reply.redirect("/woodpecker?ok=" + encodeURIComponent("扩缩容已启动（每 15 秒对账一次队列）"));
    } catch (err) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/woodpecker/scaler/stop", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.ciScaler) return reply.status(404).send({ error: { code: "not_found", message: "ci scaler not injected" } });
    try {
      await runtime.ciScaler.stop();
      audit(auth, "woodpecker.scaler.stop", "", "停止 CI 扩缩容");
      return reply.redirect("/woodpecker?ok=" + encodeURIComponent("扩缩容已停止"));
    } catch (err) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  // ---- users (admin only) -----------------------------------------------------

  app.get("/users", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    // S01 (#275 F293-03): the listing is pinned to the deployment-effective
    // tenant — foreign-tenant user rows (usernames/roles/metadata) never render
    // for any admin principal, and the pins for foreign users in the round-1
    // mutation guards keep the no-existence-oracle property (one shared deny).
    const tenant = tenantFilter(auth);
    const rows = store.listUsers()
      .filter((u) => u.tenant === tenant)
      .map((u) => [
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
        "用户",
        "users",
        `<h1>用户管理</h1>${flash("err", q.err)}${flash("ok", q.ok)}
        ${table(["用户名", "角色", "租户", "创建", "状态", "操作"], rows)}
        <h2>新建用户</h2>
        <form method="post" action="/users" class="form-row">
          ${csrfField(auth)}
          <input name="username" placeholder="用户名" required>
          <input name="password" placeholder="初始密码" type="password" required minlength="8">
          <select name="role">${["viewer", "operator", "admin"].map((r) => `<option value="${r}">${r}</option>`).join("")}</select>
          <input name="tenant" placeholder="租户 (default)" value="${escAttr(auth.user.tenant)}">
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
      // S01 (#275): user identities are pinned to the deployment-effective
      // tenant — a foreign-tenant creation is rejected before any store write.
      if (body.tenant != null && body.tenant !== "" && body.tenant !== auth.user.tenant) {
        throw new Error("用户租户固定为本部署租户，拒绝跨租户创建");
      }
      if ((body.password ?? "").length < 8) throw new Error("密码至少 8 位");
      store.createUser(body.username ?? "", body.password ?? "", body.role as AdminRole, body.tenant || auth.user.tenant);
      audit(auth, "user.create", body.username ?? "", `创建用户（角色 ${body.role}，租户 ${body.tenant || auth.user.tenant}）`);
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
    // S01 (#275): authorize the target user's tenant before the mutation.
    const target = store.findUser(name);
    if (!target || target.tenant !== auth.user.tenant) {
      return reply.redirect("/users?err=" + encodeURIComponent("用户不存在或不可见"));
    }
    store.setUserDisabled(name, action === "disable");
    audit(auth, action === "disable" ? "user.disable" : "user.enable", name, action === "disable" ? "禁用账号" : "启用账号");
    return reply.redirect("/users");
  });

  app.post("/users/:name/password", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const { name } = req.params as { name: string };
    const body = (req.body ?? {}) as Record<string, string>;
    // S01 (#275): authorize the target user's tenant before the rotation.
    const target = store.findUser(name);
    if (!target || target.tenant !== auth.user.tenant) {
      return reply.redirect("/users?err=" + encodeURIComponent("用户不存在或不可见"));
    }
    if ((body.password ?? "").length < 8) {
      return reply.redirect("/users?err=" + encodeURIComponent("密码至少 8 位"));
    }
    store.setPassword(name, body.password ?? "");
    audit(auth, "user.password", name, "重置登录密码");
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

  // S01 (#275): the tokens page body is shared by GET and POST — a minted
  // token's one-time plaintext renders in the POST RESPONSE ONLY, never in a
  // redirect Location (no token material in any URL).
  function tokensPageBody(auth: AuthCtx, minted?: string): string {
    const qNew = minted != null
      ? `<div class="flash ok">新令牌（仅显示一次）：<code class="k mono">${esc(minted)}</code></div>`
      : "";
    // S01 (#275 F293-03): pinned listing — foreign-tenant token rows (names,
    // roles, metadata) never render, on GET and on the mint response alike.
    const tenant = tenantFilter(auth);
    const rows = store.listApiTokens()
      .filter((t) => t.tenant === tenant)
      .map((t) => [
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
          <input name="tenant" placeholder="租户" value="${escAttr(auth.user.tenant)}">
          <button type="submit">签发</button>
        </form>
        <p class="muted">Bearer 用法：<code class="k">Authorization: Bearer ecf-...</code>（明文仅显示一次）。</p>`
        : "";
    return `<h1>API 令牌</h1>${qNew}${table(["名称", "角色", "租户", "创建", "状态", "操作"], rows)}${createForm}`;
  }

  app.get("/tokens", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    return reply.type("text/html").send(page(auth, "API 令牌", "tokens", tokensPageBody(auth)));
  });

  app.post("/tokens", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    const role = body.role as AdminRole;
    if (role === "admin" && auth.user.role !== "admin") {
      return reply.redirect("/tokens?err=" + encodeURIComponent("仅 admin 可签发 admin token"));
    }
    // S01 (#275): token credentials are pinned to the deployment-effective
    // tenant — a foreign-tenant mint is rejected before any store write.
    const tenant = tenantFilter(auth);
    if (body.tenant != null && body.tenant !== "" && body.tenant !== tenant) {
      return reply.redirect("/tokens?err=" + encodeURIComponent("令牌租户固定为本部署租户，拒绝跨租户签发"));
    }
    const { token } = store.createApiToken(body.name ?? "token", role, tenant);
    audit(auth, "token.create", body.name ?? "token", `签发 API 令牌（角色 ${role}，租户 ${tenant}）`);
    return reply.type("text/html").send(page(auth, "API 令牌", "tokens", tokensPageBody(auth, token)));
  });

  app.post("/tokens/:id/revoke", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id: string }).id;
    // S01 (#275): a foreign-tenant token cannot be revoked through this route.
    const target = store.listApiTokens().find((t) => t.id === Number(id));
    if (target && target.tenant !== auth.user.tenant) {
      return reply.redirect("/tokens?err=" + encodeURIComponent("令牌不存在或不可见"));
    }
    store.revokeApiToken(Number(id));
    audit(auth, "token.revoke", id, "吊销 API 令牌");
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

  // ---- 审计日志 -----------------------------------------------------------------

  app.get("/audit", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const rows = store.listAudit().map((e) => [
      fmtTime(e.at),
      esc(e.actor),
      pill(e.action),
      `<span class="mono" data-copy>${esc(e.target)}</span>`,
      esc(e.detail),
    ]);
    return reply
      .type("text/html")
      .send(
        page(
          auth,
          "审计日志",
          "audit",
          `<h1>审计日志</h1>
        <p class="muted">管理端所有改变状态的操作都会记录在案（最近 200 条，新的在前）。点击「对象」可复制，15 秒自动刷新。</p>
        ${table(["时间", "操作者", "动作", "对象", "说明"], rows, "暂无记录")}`,
          true,
        ),
      );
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

  // W01 U02 trusted origin: CP I/O occurs inside authenticated Admin,
  // caller-supplied telemetry provenance labels are never accepted as proof.
  app.get("/api/v1/console/observations", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    // W01 security pin: even historical accounts with a valid session must
    // never turn a foreign AdminStore tenant into a CP owner read. Neither
    // the browser nor an old persisted user row may select a deployment.
    if (!config.effectiveTenant) {
      return reply.status(503).send({
        ok: false, error: { code: "unavailable", message: "deployment-effective tenant is not configured" },
      });
    }
    if (auth.user.tenant !== config.effectiveTenant) {
      return reply.status(403).send({
        ok: false, error: { code: "forbidden", message: "deployment tenant mismatch" },
      });
    }
    const tenant = config.effectiveTenant;
    const observedAt = new Date().toISOString();
    let jobs;
    try {
      const raw = await cp.listJobs({ tenant });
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
  });
  // ---- API002 authenticated application API (S4 first holder, #127) ---------
  // Additive registration only: the existing legacy routes above are
  // untouched. The application routes resolve principals through the same
  // authFrom/requireRole machinery and carry a signed request-bound assertion
  // to the control-plane application gateway (verified BEFORE domain entry).

  const applicationTransport = createApplicationAssertionTransport({
    baseUrl: config.controlPlaneUrl,
    channel: {
      secret: config.applicationAssertionSecret ?? null,
      keyId: config.applicationAssertionKeyId,
    },
  });
  registerApplicationApiRoutes(
    app as unknown as ApplicationApiRouteRegistrar,
    {
      transport: applicationTransport,
      audit: (auth, action, target, detail) => store.addAudit(auth.user.username, action, target, detail),
    },
    {
      requireViewer: requireRole("viewer"),
      requireOperator: requireRole("operator"),
    },
  );

  // W01 successor Admin route: authenticate the ACTUAL stored session or
  // Bearer principal via legacy requireRole BEFORE calling the leaf facade.
  // Reuse its CSRF check, no body/query-supplied tenant, role or identity.
  const jobFromRevisionFacade = createAdminJobFromRevisionFacade({
    effectiveTenant: config.effectiveTenant ?? "",
    controlPlaneUrl: config.controlPlaneUrl,
    channel: {
      secret: config.applicationAssertionSecret ?? null,
      keyId: config.applicationAssertionKeyId,
    },
  });
  app.post(ADMIN_JFR_API_PATH, async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    if (!config.effectiveTenant) {
      return reply.status(503).send({
        ok: false, error: { code: "unavailable", message: "deployment-effective tenant is not configured" },
      });
    }
    const requestPath = req.url.split("?")[0] ?? "";
    const answer = await jobFromRevisionFacade.handle({
      auth,
      method: req.method,
      path: requestPath,
      query: (req.query ?? {}) as Record<string, unknown>,
      body: req.body,
      csrfVerified: auth.via === "token" || (req.body != null &&
        typeof req.body === "object" &&
        (req.body as Record<string, unknown>)["_csrf"] === auth.csrf),
    });
    return reply.status(answer.status).send(answer.body);
  });

  // ---- UX001 Environment Management UI (S4 SECOND holder, #129) -----------
  // Additive registration only, through the shared ui/ seam: the legacy routes
  // and the API002 block above are untouched. UX002 (S4 third holder) later
  // registers with exactly one additional createUiRouter().use(...) call here.
  // Nav: the registered modules' entries append through the EXISTING extraNav
  // plumbing (same mechanism as 审计/自检) so every page — legacy and UI —
  // renders the identical nav; the shared pages.ts NAV_GROUPS stay untouched.
  // Data path (binding Q1-A): every UI read/mutation goes through the real
  // API002 route stack via app.inject with the page request's session cookie
  // (and Authorization) forwarded; forwarded mutations carry the page request's
  // _csrf. UI code never imports domain services or the CP client.
  const uiParseJson = (raw: string | Buffer | null): unknown => {
    if (raw == null) return undefined;
    try {
      return JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return undefined;
    }
  };
  const uiRouter = createUiRouter();
  uiRouter.use(environmentUiModule());
  // UX002 (S4 third holder, #130): the ONE additive registration call through
  // the UX001 ui/ seam — execution form, execution view (escaped + bounded
  // output), execution history with diagnostics. Legacy routes, the API002
  // block and the UX001 module above stay untouched.
  uiRouter.use(executionUiModule());
  // W01 is the only production mount of the merged U03 leaf. Keep the
  // legacy /jobs/new and /environments routes unchanged.
  uiRouter.use(workloadCreateUiModule());
  uiRouter.registerAll({
    app,
    page,
    requireRole,
    csrfField,
    api: (auth, pageRequest) => (method, url, body) => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      const cookieHeader = pageRequest.headers.cookie;
      if (typeof cookieHeader === "string" && cookieHeader !== "") headers.cookie = cookieHeader;
      const authorizationHeader = pageRequest.headers.authorization;
      if (typeof authorizationHeader === "string" && authorizationHeader !== "") headers.authorization = authorizationHeader;
      const payload =
        method === "POST" ? JSON.stringify({ ...(body ?? {}), _csrf: auth.via === "session" ? auth.csrf : "" }) : undefined;
      return app
        .inject({ method, url, payload, headers })
        .then((res) => ({ status: res.statusCode, body: uiParseJson(res.body) }));
    },
  });
  for (const link of uiRouter.navLinks()) extraNav.push(link);

  return { app, store, config };
}

export async function main(): Promise<void> {
  const config = AdminServerConfigSchema.parse({
    host: process.env.ECF_ADMIN_HOST ?? undefined,
    port: process.env.ECF_ADMIN_PORT ? Number(process.env.ECF_ADMIN_PORT) : undefined,
    dbPath: process.env.ECF_ADMIN_DB ?? undefined,
    controlPlaneUrl: process.env.ECF_CP_URL ?? undefined,
    controlPlaneAdminToken: process.env.ECF_ADMIN_TOKEN ?? process.env.ECF_CP_ADMIN_TOKEN ?? undefined,
    applicationAssertionSecret: process.env.ECF_APPLICATION_ASSERTION_SECRET ?? undefined,
    applicationAssertionKeyId: process.env.ECF_APPLICATION_ASSERTION_KEY_ID ?? undefined,
    // Standalone direct server() has no authorized CLI/Store tenant proof:
    // successor writes remain fail-closed unless the operator passes a
    // trusted effectiveTenant through createAdminServer (CLI composition).
    reportsDir: process.env.ECF_REPORTS_DIR ?? undefined,
    bootstrapPassword: process.env.ECF_ADMIN_BOOTSTRAP_PASSWORD ?? undefined,
  });
  let app: FastifyInstance;
  let store: AdminStore;
  try {
    ({ app, store } = createAdminServer(config));
  } catch (err) {
    // S001 fail-closed: no listener is bound when bootstrap preconditions fail.
    console.error(`ECF Admin failed to start: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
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
