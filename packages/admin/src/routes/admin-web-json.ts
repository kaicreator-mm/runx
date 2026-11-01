/**
 * Admin-Web JSON boundary. Backend owns auth/tenant/status truth; no HTML.
 * Isolated cutover preparation: no replacement of existing /api/v1 contracts.
 */
import type { AdminRouteRegistrar, JobLike } from "../server-context.ts";

type JobsWire = { jobs: JobLike[] } | JobLike[];
function decodeJobs(raw: unknown): JobLike[] | null {
  const rows = Array.isArray(raw) ? raw :
    raw !== null && typeof raw === "object" && Array.isArray((raw as { jobs?: unknown }).jobs)
      ? (raw as { jobs: unknown[] }).jobs : null;
  if (!rows || !rows.every(j =>
    j !== null && typeof j === "object" && !Array.isArray(j) &&
    typeof j.job_id === "string" && typeof j.state === "string")) return null;
  return rows as JobLike[];
}

/** Keep the existing CP list call tenant-pinned and reject unprovable owner. */
export function projectScopedJobList(raw: unknown, tenant: string):
  | { ok: true; jobs: readonly { id: string; state: string; createdAt: string | null }[] }
  | { ok: false; code: "invalid_cp_response" | "unverified_tenant" } {
  const rows = decodeJobs(raw);
  if (!rows) return { ok: false, code: "invalid_cp_response" };
  const jobs: { id: string; state: string; createdAt: string | null }[] = [];
  for (const job of rows) {
    const owner = job.spec?.job?.tenant ?? job.tenant;
    if (owner !== tenant) return { ok: false, code: "unverified_tenant" };
    jobs.push({
      id: job.job_id,
      state: job.state,
      createdAt: typeof job.created_at === "string" ? job.created_at : null,
    });
  }
  return { ok: true, jobs };
}

export const registerAdminWebJsonRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { requireRole, runtime, tenantFilter, cp } = ctx;
  const noStore = (reply: { header(name: string, value: string): unknown }) => {
    reply.header("cache-control", "no-store");
    reply.header("vary", "Cookie, Authorization");
    reply.header("x-content-type-options", "nosniff");
  };

  app.get("/api/v2/admin/bootstrap", async (req, reply) => {
    noStore(reply);
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    // CSRF token is session-only, never a Bearer token substitute.
    return reply.send({
      ok: true,
      principal: { username: auth.user.username, role: auth.user.role, tenant: tenantFilter(auth) },
      session: auth.via === "session",
      csrfToken: auth.via === "session" ? auth.csrf : null,
      capabilities: { workloadList: true, v06Projection: Boolean(runtime.v06Projection) },
    });
  });

  app.get("/api/v2/admin/jobs", async (req, reply) => {
    noStore(reply);
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const query = req.query as Record<string, unknown>;
    if (Object.keys(query).some(key => key !== "state")) {
      return reply.status(400).send({ ok: false, error: { code: "invalid_query" } });
    }
    const state = query.state;
    if (state !== undefined && (typeof state !== "string" || state.length > 64 || !/^[A-Za-z]+$/.test(state))) {
      return reply.status(400).send({ ok: false, error: { code: "invalid_state" } });
    }
    const tenant = tenantFilter(auth);
    try {
      const raw: unknown = await cp.listJobs({ tenant, ...(state ? { state } : {}) });
      const outcome = projectScopedJobList(raw, tenant);
      if (!outcome.ok) {
        return reply.status(503).send({ ok: false, error: { code: outcome.code } });
      }
      return reply.send({ ...outcome, observedAt: new Date().toISOString() });
    } catch {
      return reply.status(503).send({ ok: false, error: { code: "control_plane_unavailable" } });
    }
  });

  app.get("/api/v2/admin/capabilities", async (req, reply) => {
    noStore(reply);
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    if (!runtime.v06Projection) {
      return reply.status(503).send({ ok: false, error: { code: "not_configured" } });
    }
    try {
      const projected = runtime.v06Projection();
      // Projection tenant is not request-controlled; never expose another deployment.
      if (projected.effective_tenant !== tenantFilter(auth)) {
        return reply.status(403).send({ ok: false, error: { code: "tenant_mismatch" } });
      }
      return reply.send({ ok: true, ...projected });
    } catch {
      return reply.status(503).send({ ok: false, error: { code: "projection_unavailable" } });
    }
  });
};
