/**
 * U01 — truthful v0.6 Admin projection.
 * This page takes already-authorized projection facts only. X01 owns server
 * route/auth wiring and must never pass provider credentials or raw host paths.
 */
import { esc, layout } from "./pages.ts";

export type V06UiQualification =
  | "QUALIFIED"
  | "NOT_QUALIFIED_DISABLED"
  | "BLOCKED_MISSING_EVIDENCE";
export type V06UiHealth = "UNKNOWN" | "HEALTHY" | "UNAVAILABLE";

export interface V06UiCapability {
  label: string;
  configured: boolean;
  qualification: V06UiQualification;
  health: V06UiHealth;
  profile_ref?: string | null;
  evidence_ref?: string | null;
}

export interface V06ProductPageInput {
  deployment_id: string;
  effective_tenant: string;
  capabilities: V06UiCapability[];
  public_exposure_enabled: boolean;
  ingress_provider?: "cloudflare" | "operator_proxy" | null;
  approved_cell_ingress_identity_ref?: string | null;
}

function statusText(item: V06UiCapability): string {
  if (item.qualification === "NOT_QUALIFIED_DISABLED") return "未资格化 / 已禁用";
  if (!item.configured) return "未启用";
  if (item.qualification === "BLOCKED_MISSING_EVIDENCE") return "缺少验证证据";
  if (item.health === "UNAVAILABLE") return "不可用";
  if (item.health === "UNKNOWN") return "状态未知";
  return "已资格化 / 可用";
}

export const V06_PAGE_TITLE = "v0.6 能力与配置";
/** Nav key of the runtime `/v06` entry (server extraNav). */
export const V06_NAV_KEY = "v06";

/** Standalone page (no session chrome). The Admin server renders the body via
 * its authenticated page() wrapper so the user/logout header and nav match. */
export function renderV06ProductPage(input: V06ProductPageInput): string {
  return layout({ title: V06_PAGE_TITLE, active: V06_NAV_KEY }, renderV06ProductBody(input));
}

export function renderV06ProductBody(input: V06ProductPageInput): string {
  const qualified = input.capabilities.filter((item) =>
    item.configured && item.qualification === "QUALIFIED" && item.health === "HEALTHY").length;
  const unavailable = input.capabilities.filter((item) =>
    item.qualification === "NOT_QUALIFIED_DISABLED" || item.health === "UNAVAILABLE").length;
  const notVerified = input.capabilities.length - qualified - unavailable;
  const rows = input.capabilities.map((item) => `
    <tr>
      <td>${esc(item.label)}</td>
      <td>${item.configured ? "已配置" : "未配置"}</td>
      <td>${esc(item.qualification)}</td>
      <td>${esc(item.health)}</td>
      <td>${esc(statusText(item))}</td>
      <td>${esc(item.profile_ref ?? "—")}</td>
      <td>${esc(item.evidence_ref ?? "—")}</td>
    </tr>`).join("");

  const displayRows = rows || `<tr><td colspan="7" class="muted">未收到能力投影记录；不能据此推断能力可用或已禁用。</td></tr>`;
  const ingress = input.ingress_provider == null
    ? "未配置"
    : `${esc(input.ingress_provider)} → ${esc(input.approved_cell_ingress_identity_ref ?? "未绑定 guard")}`;

  return `<h1>${esc(V06_PAGE_TITLE)}</h1>
      <div class="cards">
        <div class="card"><div class="lbl">Deployment</div><div>${esc(input.deployment_id)}</div></div>
        <div class="card"><div class="lbl">Effective tenant</div><div>${esc(input.effective_tenant)}</div></div>
        <div class="card"><div class="lbl">Ingress</div><div>${ingress}</div></div>
      </div>
      <section aria-label="能力资格摘要">
        <div class="cards">
          <div class="card"><div class="num">${input.capabilities.length}</div><div class="lbl">收到的能力记录</div></div>
          <div class="card"><div class="num">${qualified}</div><div class="lbl">已资格化且健康</div></div>
          <div class="card"><div class="num">${unavailable}</div><div class="lbl">不可用或已禁用</div></div>
          <div class="card"><div class="num">${notVerified}</div><div class="lbl">未知 / 证据不足 / 未配置</div></div>
        </div>
      </section>
      <p class="muted">配置存在不代表能力已资格化。UNKNOWN、UNAVAILABLE 和 NOT_QUALIFIED_DISABLED 必须保留原有证据语义；仅健康且资格化的记录计入可用。</p>
      <div class="table-wrap"><table>
        <caption class="muted">来自当前部署的权威只读能力投影</caption><thead><tr><th>能力</th><th>配置</th><th>资格</th><th>健康</th><th>结论</th><th>Profile</th><th>Evidence</th></tr></thead>
        <tbody>${displayRows}</tbody>
      </table></div>
      <h2>Service 公网暴露</h2>
      <p>${input.public_exposure_enabled
        ? "允许请求 public Exposure，但每次发布仍必须进行显式确认。"
        : "Public Exposure 已禁用；private / authenticated 仍受运行时策略与证据门禁约束。"}</p>`;
}
