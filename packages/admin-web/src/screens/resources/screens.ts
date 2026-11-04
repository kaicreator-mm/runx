/**
 * SEP04-A (#728) — standalone object-oriented resource screens, self-contained
 * module (the standalone static server only serves top-level modules, so this
 * file intentionally has no sibling relative imports; it reaches the shared
 * same-origin gateway helper via the deep, already-served ../../api.js).
 *
 * Layers inside this module:
 * - types: feed shapes mirroring packages/admin/src/api-v2/resources/.
 * - resourceApi: thin typed wrappers over the shared requestJson gateway; the
 *   browser only ever talks to the same-origin admin JSON API, never CP/providers.
 * - projections: pure, DOM-free view models. Truthfulness rules: a null/absent
 *   field renders as "未知", never as 0 or an invented healthy default; terminal
 *   leases keep their real state label; action availability is a presentation
 *   hint only — the server re-authorizes every mutation.
 * - screens: ResourceLeasesScreen / ResourceNodesScreen / ResourceTopologyScreen
 *   render one plane each into a container element using only textContent
 *   (never HTML interpolation), fail closed on unreadable feeds, and treat
 *   action buttons as requests the server may still reject.
 *
 * These screens are deliberately NOT wired into main.ts; central navigation
 * composition is deferred to #760.
 */
import { ApiFailure, requestJson } from "../../api.js";

// ---- types -----------------------------------------------------------------

export type AdminRole = "viewer" | "operator" | "admin";

export interface ResourceLeaseOffer {
  instanceType: string | null;
  pricePerHour: number | null;
  currency: string | null;
}

export interface ResourceLeaseRow {
  id: string;
  state: string;
  provider: string;
  resourceClass: string;
  region: string | null;
  resourceId: string | null;
  purpose: string | null;
  expiresAt: string | null;
  createdAt: string | null;
  offer: ResourceLeaseOffer | null;
  terminal: boolean;
}

export interface ResourceLeaseFeed {
  ok: true;
  leases: ResourceLeaseRow[];
  observedAt: string;
}

export interface ResourceNodeRow {
  id: string;
  status: string;
  cpuTotal: number;
  cpuAllocated: number;
  memoryGiB: number;
  memoryAllocatedGiB: number;
  arch: string | null;
  region: string | null;
  lastHeartbeat: string | null;
}

export interface ResourceNodesFeed {
  ok: true;
  kind: "fixed_pool";
  lifecycleNote: string;
  nodes: ResourceNodeRow[];
  observedAt: string;
}

export interface ResourceTopology {
  generatedAt: string;
  provenance: { source: string; tenantPinned: boolean; at: string }[];
  leases: {
    total: number;
    active: number;
    terminal: number;
    byState: Record<string, number>;
    byProvider: Record<string, number>;
    woodpeckerExecutors: number;
  };
  poolNodes: { total: number; byStatus: Record<string, number> };
}

export interface ResourcePlaneEvidence {
  plane: "network" | "storage";
  status: "unknown";
  evidence: null;
  note: string;
  at: string;
}

export interface ResourceTopologyFeed {
  ok: true;
  topology: ResourceTopology;
  network: ResourcePlaneEvidence;
  storage: ResourcePlaneEvidence;
}

export interface WebSshResult {
  ok: true;
  slot: number;
  url: string;
  expiresAt: string;
  note: string;
}

export interface SshOpenResult {
  ok: true;
  publicIp: string | null;
  port: number;
  eipAttached: boolean;
  note: string;
}

// ---- JSON client ------------------------------------------------------------

const enc = (id: string): string => encodeURIComponent(id).replace(/\./g, "%2E");

export const resourceApi = {
  leases: () => requestJson<ResourceLeaseFeed>("/api/v2/admin/resources/leases"),
  releaseLease: (id: string, body: { _csrf: string; confirm: true; expectedState: string; reason?: string }) =>
    requestJson<{ ok: true; accepted: true; code: "release_requested" }>(
      `/api/v2/admin/resources/leases/${enc(id)}/release`, { method: "POST", body }),
  openWebSsh: (id: string, csrf: string) =>
    requestJson<WebSshResult>(`/api/v2/admin/resources/leases/${enc(id)}/webssh`,
      { method: "POST", body: { _csrf: csrf, confirm: true } }),
  openSsh: (id: string, csrf: string, sourceIp: string) =>
    requestJson<SshOpenResult>(`/api/v2/admin/resources/leases/${enc(id)}/ssh-open`,
      { method: "POST", body: { _csrf: csrf, confirm: true, sourceIp } }),
  closeSsh: (id: string, csrf: string) =>
    requestJson<{ ok: true }>(`/api/v2/admin/resources/leases/${enc(id)}/ssh-close`,
      { method: "POST", body: { _csrf: csrf, confirm: true } }),
  nodes: () => requestJson<ResourceNodesFeed>("/api/v2/admin/resources/nodes"),
  topology: () => requestJson<ResourceTopologyFeed>("/api/v2/admin/resources/topology"),
  network: () => requestJson<ResourcePlaneEvidence & { ok: true }>("/api/v2/admin/resources/network"),
  storage: () => requestJson<ResourcePlaneEvidence & { ok: true }>("/api/v2/admin/resources/storage"),
};

export async function listResourceLeasesForImageBuild(): Promise<ResourceLeaseRow[]> {
  const feed = await resourceApi.leases();
  if (!feed.ok || !Array.isArray(feed.leases)) {
    throw new ApiFailure(503, "invalid_resource_lease_feed");
  }
  return feed.leases;
}

export type ResourceApi = typeof resourceApi;

// ---- projections (pure, DOM-free) -------------------------------------------

export const UNKNOWN = "未知";

export function known(value: string | null): string {
  return value === null || value === "" ? UNKNOWN : value;
}

export interface LeaseTableRow {
  id: string;
  state: string;
  provider: string;
  resourceClass: string;
  region: string;
  resourceId: string;
  purpose: string;
  expiresAt: string;
  price: string;
}

export function leaseTableRow(lease: ResourceLeaseRow): LeaseTableRow {
  const price = lease.offer && lease.offer.pricePerHour !== null
    ? `${lease.offer.pricePerHour.toFixed(4)} ${known(lease.offer.currency)}/h`
    : UNKNOWN;
  return {
    id: lease.id,
    state: lease.state,
    provider: lease.provider,
    resourceClass: lease.resourceClass,
    region: known(lease.region),
    resourceId: known(lease.resourceId),
    purpose: known(lease.purpose),
    expiresAt: known(lease.expiresAt),
    price,
  };
}

export interface LeaseActionHints {
  canRelease: boolean;
  canWebSsh: boolean;
  canSshOpen: boolean;
  /**
   * Independent of canSshOpen: a terminal lease may still hold a stranded
   * break-glass grant, but only a row with durable region+instance identity
   * can be cleaned up — the server re-checks and fails closed otherwise.
   */
  canSshClose: boolean;
}

/** Presentation hints derived from the projected row; the server re-checks. */
export function leaseActionHints(lease: ResourceLeaseRow, role: AdminRole): LeaseActionHints {
  const cleanupIdentity = lease.region !== null && lease.region !== "" && lease.resourceId !== null;
  return {
    canRelease: role !== "viewer" && !lease.terminal,
    canWebSsh: role !== "viewer" && !lease.terminal && lease.resourceId !== null,
    canSshOpen: role === "admin" && !lease.terminal && lease.resourceId !== null,
    canSshClose: role === "admin" && cleanupIdentity,
  };
}

export interface NodeTableRow {
  id: string;
  status: string;
  cpu: string;
  memoryGiB: string;
  arch: string;
  region: string;
  lastHeartbeat: string;
}

export function nodeTableRow(node: ResourceNodeRow): NodeTableRow {
  return {
    id: node.id,
    status: node.status,
    cpu: `${node.cpuAllocated}/${node.cpuTotal}`,
    memoryGiB: `${node.memoryAllocatedGiB}/${node.memoryGiB}`,
    arch: known(node.arch),
    region: known(node.region),
    lastHeartbeat: known(node.lastHeartbeat),
  };
}

export interface TopologySummaryEntry { label: string; value: string }

function countMap(map: Record<string, number>): string {
  const entries = Object.entries(map);
  return entries.length === 0 ? "无记录" : entries.map(([k, v]) => `${k}: ${v}`).join(" · ");
}

export function topologySummary(topology: ResourceTopology): TopologySummaryEntry[] {
  return [
    { label: "租约总数", value: String(topology.leases.total) },
    { label: "活跃租约", value: String(topology.leases.active) },
    { label: "已终结租约", value: String(topology.leases.terminal) },
    { label: "按状态", value: countMap(topology.leases.byState) },
    { label: "按云厂商", value: countMap(topology.leases.byProvider) },
    { label: "CI 执行器（Woodpecker 用途）", value: String(topology.leases.woodpeckerExecutors) },
    { label: "固定池节点", value: String(topology.poolNodes.total) },
    { label: "节点按状态", value: countMap(topology.poolNodes.byStatus) },
  ];
}

export function topologyProvenance(topology: ResourceTopology): string {
  return topology.provenance
    .map((p) => `${p.source}${p.tenantPinned ? "（租户钉死）" : "（部署级）"} @ ${p.at}`)
    .join("；");
}

/**
 * A network/storage plane renders as UNKNOWN when the server holds no
 * authoritative feed. There is deliberately no "healthy/configured/zero"
 * branch: those words may only come from real evidence, which this plane
 * by definition does not have here.
 */
export function planeView(plane: ResourcePlaneEvidence): { title: string; status: string; detail: string } {
  return {
    title: plane.plane === "network" ? "网络" : "存储",
    status: plane.status === "unknown" ? "未知（无权威数据源）" : plane.status,
    detail: plane.note,
  };
}

// ---- screens -----------------------------------------------------------------

export interface ScreenPrincipal { role: AdminRole; csrfToken: string }

export interface ResourceScreenDeps {
  principal: ScreenPrincipal;
  /** Optional resource ID selected by a legacy instance deep link. */
  selectedResourceId?: string | null;
  /** Confirmation gate for release/SSH actions; defaults to window.confirm. */
  confirm?: (message: string) => boolean;
  /** Opens the WebSSH terminal URL; defaults to window.open(url, "_blank"). */
  openUrl?: (url: string) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const nodeEl = document.createElement(tag);
  if (text !== undefined) nodeEl.textContent = text; // never interpolate server data into HTML
  if (className) nodeEl.className = className;
  return nodeEl;
}

function renderTable(columns: readonly string[], rows: readonly (readonly string[])[]): HTMLElement {
  const wrap = el("div", undefined, "table-wrap");
  const table = el("table");
  const header = el("tr");
  for (const title of columns) header.append(el("th", title));
  const thead = el("thead");
  thead.append(header);
  const tbody = el("tbody");
  for (const values of rows) {
    const row = el("tr");
    for (const value of values) row.append(el("td", value));
    tbody.append(row);
  }
  if (rows.length === 0) {
    const row = el("tr");
    const cell = el("td", "没有返回记录");
    cell.colSpan = columns.length;
    row.append(cell);
    tbody.append(row);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

function failureMessage(error: unknown): string {
  return error instanceof ApiFailure
    ? `无法读取权威状态（${error.code}）。不能将未知当作零或成功。`
    : "与管理 API 的连接不可用；请检查部署与网络。";
}

abstract class ResourceScreen {
  protected readonly api: ResourceApi;
  protected readonly principal: ScreenPrincipal;
  protected readonly selectedResourceId: string | null;
  private readonly confirmGate: (message: string) => boolean;
  protected readonly openUrl: (url: string) => void;

  constructor(deps: ResourceScreenDeps, api: ResourceApi = resourceApi) {
    this.api = api;
    this.principal = deps.principal;
    this.selectedResourceId = deps.selectedResourceId ?? null;
    this.confirmGate = deps.confirm ?? ((message: string) => window.confirm(message));
    this.openUrl = deps.openUrl ?? ((url: string) => { window.open(url, "_blank", "noopener"); });
  }

  protected confirmed(message: string): boolean {
    return this.confirmGate(message);
  }

  abstract render(container: HTMLElement): Promise<void>;
}

/** Lease inventory with bounded release / WebSSH / break-glass SSH actions. */
export class ResourceLeasesScreen extends ResourceScreen {
  async render(container: HTMLElement): Promise<void> {
    container.replaceChildren(el("p", "正在读取权威状态…", "muted"));
    let feed: ResourceLeaseFeed;
    try {
      feed = await this.api.leases();
    } catch (error) {
      container.replaceChildren(el("p", failureMessage(error), "error"));
      return;
    }
    if (!feed.ok || !Array.isArray(feed.leases)) {
      container.replaceChildren(el("p", "租约数据不可用；拒绝显示假空列表。", "error"));
      return;
    }
    const head = el("p", `观测时间：${feed.observedAt} · 仅当前租户的真实 Lease`, "muted");
    const columns = ["租约 ID", "状态", "云厂商", "资源类型", "区域", "实例", "用途", "到期时间", "单价", "操作"];
    const table = renderTable(columns, feed.leases.map((l) => {
      const row = leaseTableRow(l);
      return [row.id, row.state, row.provider, row.resourceClass, row.region, row.resourceId, row.purpose, row.expiresAt, row.price, ""] as const;
    }));
    const tbodyRows = table.querySelectorAll<HTMLTableRowElement>("tbody tr");
    feed.leases.forEach((lease, index) => this.attachActions(tbodyRows[index]?.lastElementChild ?? null, lease, container));
    const selectedPanel = this.selectedResourceId === null ? null : el("section", undefined, "panel");
    if (selectedPanel && this.selectedResourceId !== null) {
      const selected = feed.leases.filter(lease => lease.resourceId === this.selectedResourceId);
      selectedPanel.append(el("h3", `实例 ${this.selectedResourceId}`));
      if (selected.length === 0) {
        selectedPanel.append(el("p", "目标实例不存在或当前租户不可见。", "error"));
      } else {
        for (const lease of selected) {
          selectedPanel.append(
            el("p", `租约 ${lease.id} · ${lease.state}`),
            el("p", `${lease.provider} · ${lease.resourceClass} · ${lease.region ?? "未知区域"} · ${lease.purpose ?? "未知用途"}`, "muted"),
            el("p", `到期时间：${lease.expiresAt ?? "未知"}`, "muted"),
          );
        }
      }
    }
    container.replaceChildren(head, table,
      ...(selectedPanel ? [selectedPanel] : []),
      el("p", "释放、网页终端与 SSH 放行均需服务端重新鉴权；操作后请重新读取状态。", "muted"));
  }

  private attachActions(cell: Element | null, lease: ResourceLeaseRow, container: HTMLElement): void {
    if (!(cell instanceof HTMLElement) || cell.textContent !== "") return;
    const hints = leaseActionHints(lease, this.principal.role);
    const feedback = el("p");
    feedback.setAttribute("role", "status");
    const rerun = async (note: string): Promise<void> => {
      container.replaceChildren();
      await this.render(container);
      container.prepend(el("p", note, "muted"));
    };
    if (hints.canRelease) {
      const release = el("button", "释放");
      release.className = "secondary";
      release.addEventListener("click", () => {
        if (!this.confirmed(`确认向控制面释放租约 ${lease.id}？此操作不可撤销。`)) return;
        release.disabled = true;
        void this.api.releaseLease(lease.id, {
          _csrf: this.principal.csrfToken, confirm: true, expectedState: lease.state,
        }).then(() => rerun("释放请求已受理；最终状态以重新读取的控制面结果为准。"))
          .catch((error: unknown) => {
            release.disabled = false;
            feedback.className = "error";
            feedback.textContent = error instanceof ApiFailure
              ? `释放未确认（${error.code}），请重新读取租约状态。`
              : "释放结果未知，请刷新租约列表，不要重复提交。";
          });
      });
      cell.append(release);
    }
    if (hints.canWebSsh) {
      const terminal = el("button", "网页终端");
      terminal.className = "secondary";
      terminal.addEventListener("click", () => {
        if (!this.confirmed(`确认为租约 ${lease.id} 打开网页终端？URL 即凭证，15 分钟空闲自动关闭。`)) return;
        terminal.disabled = true;
        void this.api.openWebSsh(lease.id, this.principal.csrfToken).then((session) => {
          feedback.className = "status-healthy";
          feedback.textContent = `终端槽位 ${session.slot} 已打开（${session.expiresAt} 到期），正在新窗口打开。`;
          this.openUrl(session.url);
        }).catch((error: unknown) => {
          terminal.disabled = false;
          feedback.className = "error";
          feedback.textContent = error instanceof ApiFailure
            ? `终端打开未确认（${error.code}），请重新读取租约状态。`
            : "终端结果未知，请重新读取租约列表。";
        });
      });
      cell.append(terminal);
    }
    if (hints.canSshOpen) {
      const open = el("button", "SSH 放行");
      open.className = "secondary";
      open.addEventListener("click", () => {
        const sourceIp = window.prompt("填写你的出口 IPv4（仅对该 IP 放行高端口）");
        if (sourceIp === null) return;
        if (!this.confirmed(`确认为租约 ${lease.id} 临时放行 SSH（来源 ${sourceIp}）？`)) return;
        open.disabled = true;
        void this.api.openSsh(lease.id, this.principal.csrfToken, sourceIp).then((result) => {
          feedback.className = "status-healthy";
          feedback.textContent = result.note;
        }).catch((error: unknown) => {
          open.disabled = false;
          feedback.className = "error";
          feedback.textContent = error instanceof ApiFailure
            ? `SSH 放行未确认（${error.code}），请重新读取租约状态。`
            : "SSH 放行结果未知，请重新读取租约列表。";
        });
      });
      cell.append(open);
    }
    if (hints.canSshClose) {
      const close = el("button", lease.terminal ? "清理放行" : "关闭放行");
      close.className = "secondary";
      close.addEventListener("click", () => {
        if (!this.confirmed(lease.terminal
          ? `确认清理租约 ${lease.id}（已终结）残留的 SSH 放行并释放临时 EIP？仅撤销授权，不恢复租约。`
          : `确认撤销租约 ${lease.id} 的 SSH 放行并释放临时 EIP？`)) return;
        close.disabled = true;
        void this.api.closeSsh(lease.id, this.principal.csrfToken).then(() => {
          feedback.className = "status-healthy";
          feedback.textContent = "SSH 放行已关闭（规则撤销，临时 EIP 已释放）。";
        }).catch((error: unknown) => {
          close.disabled = false;
          feedback.className = "error";
          feedback.textContent = error instanceof ApiFailure
            ? `关闭未确认（${error.code}），请重新读取租约状态。`
            : "关闭结果未知，请重新读取租约列表。";
        });
      });
      cell.append(close);
    }
    cell.append(feedback);
  }
}

/** Fixed-pool node inventory; membership only, never worker lifecycle. */
export class ResourceNodesScreen extends ResourceScreen {
  async render(container: HTMLElement): Promise<void> {
    container.replaceChildren(el("p", "正在读取权威状态…", "muted"));
    let feed: ResourceNodesFeed;
    try {
      feed = await this.api.nodes();
    } catch (error) {
      container.replaceChildren(el("p", failureMessage(error), "error"));
      return;
    }
    if (!feed.ok || !Array.isArray(feed.nodes) || feed.kind !== "fixed_pool") {
      container.replaceChildren(el("p", "节点数据不可用；拒绝显示假空列表。", "error"));
      return;
    }
    const rows = feed.nodes.map((node) => {
      const row = nodeTableRow(node);
      return [row.id, row.status, row.cpu, row.memoryGiB, row.arch, row.region, row.lastHeartbeat] as const;
    });
    container.replaceChildren(
      el("p", `观测时间：${feed.observedAt}`, "muted"),
      el("p", feed.lifecycleNote, "muted"),
      renderTable(["节点", "状态", "CPU 已用/总", "内存 GiB 已用/总", "架构", "区域", "最近心跳"], rows));
  }
}

/** Compute topology derived from lease/pool evidence + unknown network/storage. */
export class ResourceTopologyScreen extends ResourceScreen {
  async render(container: HTMLElement): Promise<void> {
    container.replaceChildren(el("p", "正在读取权威状态…", "muted"));
    let feed: ResourceTopologyFeed;
    try {
      feed = await this.api.topology();
    } catch (error) {
      container.replaceChildren(el("p", failureMessage(error), "error"));
      return;
    }
    if (!feed.ok || !feed.topology) {
      container.replaceChildren(el("p", "拓扑数据不可用；拒绝显示假拓扑。", "error"));
      return;
    }
    const summary = el("section", undefined, "panel");
    const list = el("dl");
    for (const entry of topologySummary(feed.topology)) {
      list.append(el("dt", entry.label), el("dd", entry.value));
    }
    summary.append(el("h2", "计算面拓扑（仅来自权威投影）"), list,
      el("p", `数据来源：${topologyProvenance(feed.topology)}`, "muted"));
    const planes = el("section", undefined, "panel");
    planes.append(el("h2", "网络与存储"));
    for (const plane of [planeView(feed.network), planeView(feed.storage)]) {
      planes.append(el("h3", `${plane.title}：${plane.status}`), el("p", plane.detail, "muted"));
    }
    container.replaceChildren(summary, planes,
      el("p", `生成时间：${feed.topology.generatedAt}；${UNKNOWN} 不会被当作健康或零。`, "muted"));
  }
}
