/**
 * Workspace Root / frozen exclusion disclosure (UX001-K3).
 *
 * The disclosure is DERIVED from the S0 contracts at runtime — never a
 * page-local copy that can drift: WORKSPACE_ROOT and the fixed 11-entry
 * exclusion projection come from @ecf/contracts, the same source the CP
 * gateway projects (application-gateway.ts workspaceSummary). Environment
 * Detail pages render from the response DTO's own `workspace` field; the
 * Create page renders from UI_WORKSPACE_SUMMARY (parsed against the frozen
 * ApplicationWorkspaceSummarySchema so any S0 drift fails loudly at startup
 * instead of silently in the page).
 */
import { ApplicationWorkspaceSummarySchema, WORKSPACE_ROOT, WorkspaceExcludedMetadataSchema } from "@ecf/contracts";
import { esc, escAttr } from "../pages.ts";

/** S0-derived workspace summary used on Create (K3) and API create bodies. */
export const UI_WORKSPACE_SUMMARY = ApplicationWorkspaceSummarySchema.parse({
  root: WORKSPACE_ROOT,
  excluded_metadata: [...WorkspaceExcludedMetadataSchema.options],
});

/**
 * The always-open Workspace Root disclosure (K3: present on EVERY Detail and
 * Create render, all states and roles — it is information, not a control).
 * `workspace` defaults to the S0-derived summary; Detail pages pass the DTO's
 * own workspace field.
 */
export function workspaceDisclosure(
  workspace: { root: string; excluded_metadata: readonly string[] } = UI_WORKSPACE_SUMMARY,
): string {
  return `<details class="workspace" data-workspace-disclosure data-workspace-root="${escAttr(workspace.root)}" open>
  <summary>工作区根目录与保留范围（Workspace Root，必读）</summary>
  <div class="lane">
    <p>工作区根目录为 <code class="k mono" data-workspace-root-value>${esc(workspace.root)}</code>。<strong>根目录之外的路径不会被 v0.4 延续性保留</strong>；以下特殊/不可保留元数据条目会在检查点保存时被排除或拒绝：</p>
    <ul class="mono" data-excluded-metadata>${workspace.excluded_metadata.map((entry) => `<li data-exclusion="${escAttr(entry)}">${esc(entry)}</li>`).join("")}</ul>
    <p class="muted">以上排除项为固定投影（S0 契约），共 ${workspace.excluded_metadata.length} 项。</p>
  </div>
</details>`;
}
