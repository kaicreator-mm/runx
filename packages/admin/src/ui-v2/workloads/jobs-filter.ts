/** UX03 workload list filters — GET-only presentation; CP remains authoritative. */
import type { FormDefinition } from "../forms/schema.ts";
import { renderDynamicFields, formEsc } from "../forms/render.ts";

const STATES = [
  "Queued", "Placing", "Acquiring", "Preparing", "Running", "Collecting",
  "Completed", "Failed", "Interrupted", "Cancelled",
] as const;

export const jobFilterDefinition: FormDefinition = {
  id: "jobs_filter", revision: "jobs-filter-ui-v2-r1", title: "筛选负载",
  fields: [{
    name: "state", label: "负载状态", kind: "select", emptyLabel: "全部状态",
    help: "按控制面返回的真实任务状态筛选。未知状态不会被当成已完成。",
    options: STATES.map((value) => ({ value, label: value })),
  }],
};

export function isKnownJobFilter(state: unknown): state is string {
  return typeof state === "string" &&
    (state === "" || STATES.some((known) => known === state));
}

/** Unknown URL parameter is disclosed rather than represented as a known filter. */
export function renderJobListFilter(input: {
  state: string | undefined;
  canOperate: boolean;
}): string {
  const unknown = input.state && !isKnownJobFilter(input.state);
  const fields = renderDynamicFields(jobFilterDefinition, {
    canSubmit: true,
    values: { state: unknown ? "" : (input.state ?? "") },
  });
  return `<section class="ux-jobs-list-filters" aria-label="负载筛选">
    ${unknown ? `<p class="flash err" role="status">筛选状态“${formEsc(input.state)}”不可识别，已显示全部状态。请重新选择。</p>` : ""}
    <form method="get" action="/jobs" class="ux-form-row">
      ${fields}
      <button type="submit" class="ghost">筛选</button>
      ${input.canOperate ? '<a href="/jobs/new" class="btn">＋ 提交任务</a>' : ""}
    </form>
  </section>`;
}
