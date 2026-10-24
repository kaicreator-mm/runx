/**
 * T09 (#612) — admin presentation and pure data-shaping helpers, extracted
 * verbatim from server.ts. No route registration, no auth decisions, no I/O:
 * every function here is a pure (or read-only) renderer/formatter over data
 * the callers already own. HTML escaping stays inside these helpers so that
 * no route re-implements it.
 *
 * `friendlyError`, `JobLike` and `LeaseLike` (now in ./server-context.ts)
 * were previously declared here and in server.ts; the server facade
 * re-exports them unchanged, so every prior import keeps resolving.
 */
import { esc, escAttr, flash, fmtTime, pill, refreshButton, table } from "./pages.ts";
import { CpError } from "./cp-client.ts";
import type { LeaseLike } from "./server-context.ts";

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
export function errFlash(raw: string | undefined): string {
  if (!raw) return "";
  const f = friendlyError(raw);
  const link = f.hint && f.href ? `　<a href="${escAttr(f.href)}">${esc(f.hint)} →</a>` : "";
  return `<div class="flash err">${esc(f.msg)}${link}</div>`;
}

/** 控制面错误 → 页面可读字符串（fail-closed 展示，不吞类型）。 */
export function cpError(err: unknown): string {
  if (err instanceof CpError) return `控制面错误 ${err.status}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/**
 * 任务详情页的状态时间线：固定阶段顺序，当前及之前阶段高亮；
 * Failed 在末尾追加红色"失败"点；Cancelled/Interrupted/未知状态全部置灰不崩溃。
 */
const JOB_STAGES: [string, string][] = [
  ["Queued", "排队"], ["Placing", "调度"], ["Acquiring", "开通"], ["Preparing", "准备"],
  ["Running", "运行"], ["Collecting", "收集"], ["Completed", "完成"],
];

export function jobSteps(state: string | undefined): string {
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
export function estimatedCost(evidenceRaw: unknown): { total: number; currency: string; elastic: boolean } | null {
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
export function sparkline(values: (number | null)[], width = 120, height = 28): string {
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

/** Per-instance running cost (⑦): offer price × elapsed (live) or full lifetime. */
export function leaseCost(l: LeaseLike): { hourly: number | null; total: number; currency: string; hours: number } {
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
export function leaseTenant(l: LeaseLike): string {
  return l.tenant ?? "default";
}

/**
 * ④ Shared "running cloud instances" block for 概览/拓扑/节点 pages: live
 * elastic leases with instance, region, age and running cost — the thing an
 * operator wants to see the moment a scale-out happens.
 */
export function activeLeaseSection(leases: LeaseLike[], limit = 10): string {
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
export function leaseFeedUnknown(): string {
  return `<h2>运行中的云实例（未知）</h2>${flash("err", "控制面不可达，弹性实例列表暂不可用（fail-closed，不显示为 0）。")}`;
}

/**
 * CP 回复的宽松数组解包：接受裸数组或 { key: [...] } 信封，其余视为空。
 * （与 read-workloads.ts 内的同名副本语义一致。）
 */
export function asArray<T>(value: unknown, key?: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (key && value && typeof value === "object" && Array.isArray((value as Record<string, unknown>)[key])) {
    return (value as Record<string, unknown[]>)[key] as T[];
  }
  return [];
}
