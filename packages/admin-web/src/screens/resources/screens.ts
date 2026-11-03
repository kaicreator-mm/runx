/**
 * SEP04-A (#728) — standalone object-oriented resource screens. Each screen
 * renders one plane of the resource domain into a container element using
 * only textContent (never HTML interpolation), fails closed on unreadable
 * feeds, and treats action buttons as requests the server may still reject.
 *
 * These screens are deliberately NOT wired into main.ts; central navigation
 * composition is deferred to #760.
 */
import { ApiFailure } from "../../api.js";
import { resourceApi } from "./client.js";
import {
  leaseActionHints,
  leaseTableRow,
  nodeTableRow,
  planeView,
  topologyProvenance,
  topologySummary,
  UNKNOWN,
} from "./projection.js";
import type {
  AdminRole,
  ResourceLeaseFeed,
  ResourceLeaseRow,
  ResourceNodesFeed,
  ResourceTopologyFeed,
} from "./types.js";

export interface ScreenPrincipal { role: AdminRole; csrfToken: string }

export interface ResourceScreenDeps {
  principal: ScreenPrincipal;
  /** Confirmation gate for release/SSH actions; defaults to window.confirm. */
  confirm?: (message: string) => boolean;
  /** Opens the WebSSH terminal URL; defaults to window.open(url, "_blank"). */
  openUrl?: (url: string) => void;
}

type Api = typeof resourceApi;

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
  protected readonly api: Api;
  protected readonly principal: ScreenPrincipal;
  private readonly confirmGate: (message: string) => boolean;
  protected readonly openUrl: (url: string) => void;

  constructor(deps: ResourceScreenDeps, api: Api = resourceApi) {
    this.api = api;
    this.principal = deps.principal;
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
    container.replaceChildren(head, table,
      el("p", "释放、网页终端与 SSH 放行均需服务端重新鉴权；操作后请重新读取状态。", "muted"));
  }

  private attachActions(cell: Element | null, lease: ResourceLeaseRow, container: HTMLElement): Promise<void> | void {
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
      const close = el("button", "关闭放行");
      close.className = "secondary";
      close.addEventListener("click", () => {
        if (!this.confirmed(`确认撤销租约 ${lease.id} 的 SSH 放行并释放临时 EIP？`)) return;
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
      cell.append(open, close);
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
