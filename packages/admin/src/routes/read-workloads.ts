/** CQ05B extracted GET /jobs read handler; no route mutation or side-effect capability. */
import type { FastifyReply, FastifyRequest } from "fastify";
import { EcfError } from "@ecf/contracts";
import { esc, escAttr, flash, fmtTime, pill, table } from "../pages.ts";
import type { AuthCtx, JobLike } from "../server.ts";

/** Finite typed read method; a whole CP client or arbitrary transport is prohibited. */
export interface JobsReadPort {
  listJobs(params: { state?: string; tenant: string }): Promise<unknown>;
}
/** Server-owned authorization/tenant decisions are injected, never recomputed. */
export interface JobsReadAuthorization {
  requireViewer(req: FastifyRequest, reply: FastifyReply): AuthCtx | undefined;
  tenantFilter(auth: AuthCtx): string;
  canOperate(auth: AuthCtx): boolean;
}
/** Presentation-owned functions preserve exactly the legacy HTML and CSRF. */
export interface JobsReadPresentation {
  page(auth: AuthCtx, title: string, active: string, body: string, refresh?: boolean): string;
  csrfField(auth: AuthCtx): string;
  cpError(error: unknown): string;
}

function asArray<T>(value: unknown, key?: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (key && value && typeof value === "object" && Array.isArray((value as Record<string, unknown>)[key])) {
    return (value as Record<string, unknown[]>)[key] as T[];
  }
  return [];
}

export function createReadJobsHandler(
  reads: JobsReadPort,
  authz: JobsReadAuthorization,
  present: JobsReadPresentation,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = authz.requireViewer(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    // S01 (#275): the tenant query parameter is dead — every caller (admin
    // included) is pinned to the deployment-effective tenant; no foreign
    // lookup is ever issued from this page.
    const tenant = authz.tenantFilter(auth);
    const jobsRaw = await reads.listJobs({ state: q.state || undefined, tenant }).catch((err) => {
      throw new EcfError("provider_error", present.cpError(err));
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
      authz.canOperate(auth) && !["Completed", "Failed", "Interrupted", "Cancelled"].includes(j.state ?? "")
        ? `<form method="post" action="/jobs/${escAttr(j.job_id ?? j.id ?? "")}/cancel" class="inline">${present.csrfField(auth)}<button class="danger" type="submit">取消</button></form>`
        : "",
    ]);
    const states = ["", "Queued", "Placing", "Acquiring", "Preparing", "Running", "Collecting", "Completed", "Failed", "Interrupted", "Cancelled"];
    const stateLabel = (s: string): string => (s === "" ? "全部状态" : s);
    const filter = `<form method="get" class="form-row">
      <select name="state">${states.map((s) => `<option value="${s}"${q.state === s ? " selected" : ""}>${stateLabel(s)}</option>`).join("")}</select>
      <button type="submit" class="ghost">筛选</button>
      ${authz.canOperate(auth) ? `<a href="/jobs/new" class="btn">＋ 提交任务</a>` : ""}
    </form>`;
    return reply.type("text/html").send(
      present.page(
        auth,
        "任务",
        "jobs",
        `<h1>任务</h1>${filter}${flash("err", q.err)}${flash("ok", q.ok)}${table(["任务", "状态", "提交时间", "结果", "操作"], rows, "还没有任务，点「＋ 提交任务」开始")}`,
        true,
      ),
    );
  };
}
