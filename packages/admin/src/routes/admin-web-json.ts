/**
 * Admin-Web JSON boundary. Backend owns auth/tenant/status truth; no HTML.
 * Isolated cutover preparation: no replacement of existing /api/v1 contracts.
 */
import type { AdminRouteRegistrar, JobLike } from "../server-context.ts";
import { readSubmitDefaults } from "../services/submit-defaults.ts";
import { projectTenantLeases } from "../services/lease-projection.ts";
import { isAdminRole } from "../users.ts";
import { WoodpeckerSettingsSchema } from "../server-context.ts";

function verifiedJobOwner(job: JobLike): string | null {
  const raw = job as unknown as Record<string, unknown>;
  const topTenant = raw.tenant;
  if (topTenant !== undefined && (typeof topTenant !== "string" || topTenant.length === 0)) return null;
  let specTenant: unknown;
  if (raw.spec !== undefined) {
    if (!raw.spec || typeof raw.spec !== "object" || Array.isArray(raw.spec)) return null;
    const jobSpec = (raw.spec as Record<string, unknown>).job;
    if (jobSpec !== undefined) {
      if (!jobSpec || typeof jobSpec !== "object" || Array.isArray(jobSpec)) return null;
      specTenant = (jobSpec as Record<string, unknown>).tenant;
      if (specTenant !== undefined && (typeof specTenant !== "string" || specTenant.length === 0)) return null;
    }
  }
  if (topTenant !== undefined && specTenant !== undefined && topTenant !== specTenant) return null;
  const owner = topTenant ?? specTenant;
  return typeof owner === "string" && owner.length > 0 ? owner : null;
}

function decodeJobs(raw: unknown): JobLike[] | null {
  const rows = Array.isArray(raw) ? raw :
    raw !== null && typeof raw === "object" && Array.isArray((raw as { jobs?: unknown }).jobs)
      ? (raw as { jobs: unknown[] }).jobs : null;
  if (!rows) return null;
  const ids = new Set<string>();
  for (const value of rows) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const job = value as Record<string, unknown>;
    if ((job.job_id !== undefined && (typeof job.job_id !== "string" || !job.job_id)) ||
        (job.id !== undefined && (typeof job.id !== "string" || !job.id)) ||
        (job.job_id !== undefined && job.id !== undefined && job.job_id !== job.id) ||
        (typeof job.job_id !== "string" && typeof job.id !== "string") ||
        typeof job.state !== "string" || job.state.length === 0) return null;
    const id = (job.job_id ?? job.id) as string;
    if (ids.has(id)) return null;
    ids.add(id);
  }
  return rows as JobLike[];
}

/** Keep the existing CP list call tenant-pinned and reject unprovable owner. */
export function projectScopedJobList(raw: unknown, tenant: string):
  | { ok: true; jobs: readonly { id: string; state: string; createdAt: string | null }[] }
  | { ok: false; code: "invalid_cp_response" | "unverified_tenant" } {
  const rows = decodeJobs(raw);
  if (!rows) return { ok: false, code: "invalid_cp_response" };
  if (typeof tenant !== "string" || tenant.length === 0)
    return { ok: false, code: "unverified_tenant" };
  const jobs: { id: string; state: string; createdAt: string | null }[] = [];
  for (const job of rows) {
    if (verifiedJobOwner(job) !== tenant) return { ok: false, code: "unverified_tenant" };
    jobs.push({
      id: (job.job_id ?? job.id)!,
      state: job.state!,
      createdAt: typeof job.created_at === "string" ? job.created_at : null,
    });
  }
  return { ok: true, jobs };
}

export const registerAdminWebJsonRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { requireJsonRole, runtime, tenantFilter, cp, store, audit, config } = ctx;
  const noStore = (reply: { header(name: string, value: string): unknown }) => {
    reply.header("cache-control", "no-store");
    reply.header("vary", "Cookie, Authorization");
    reply.header("x-content-type-options", "nosniff");
  };

  app.get("/api/v2/admin/bootstrap", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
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

  /** Explicit tenant-safe summary for the only new Admin frontend. */
  app.get("/api/v2/admin/summary", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    const tenant = tenantFilter(auth);
    try {
      const outcome = projectScopedJobList(await cp.listJobs({ tenant }), tenant);
      if (!outcome.ok) return reply.status(503).send({ ok: false, error: { code: outcome.code } });
      const by_state: Record<string, number> = {};
      for (const job of outcome.jobs) by_state[job.state] = (by_state[job.state] ?? 0) + 1;
      return reply.send({ ok: true, jobs_total: outcome.jobs.length, by_state, at: new Date().toISOString() });
    } catch {
      return reply.status(503).send({ ok: false, error: { code: "control_plane_unavailable" } });
    }
  });

  app.get("/api/v2/admin/jobs", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    const query = req.query as Record<string, unknown>;
    if (Object.keys(query).some(key => key !== "state")) {
      return reply.status(400).send({ ok: false, error: { code: "invalid_query" } });
    }
    const rawState = query.state;
    if (rawState !== undefined && (typeof rawState !== "string" || rawState.length > 64 || !/^[A-Za-z]+$/.test(rawState))) {
      return reply.status(400).send({ ok: false, error: { code: "invalid_state" } });
    }
    const state = typeof rawState === "string" ? rawState : undefined;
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

  app.get("/api/v2/admin/leases", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (Object.keys((req.query ?? {}) as Record<string,unknown>).length > 0)
      return reply.status(400).send({ok:false,error:{code:"invalid_query"}});
    const tenant = tenantFilter(auth);
    try {
      const outcome = projectTenantLeases(await cp.listLeases(),tenant);
      if (!outcome.ok) return reply.status(503).send({ok:false,error:{code:outcome.code}});
      return reply.send({ ...outcome,observedAt:new Date().toISOString() });
    } catch {
      return reply.status(503).send({ok:false,error:{code:"control_plane_unavailable"}});
    }
  });

  /**
   * Configuration fields are a JSON API contract, not SSR form authority.
   * The frontend receives configured provider names only (no credentials).
   * Writes remain role+CSRF+server validated and audited.
   */
  const knownProviderNames = (): string[] =>
    [...new Set((runtime.providers ?? []).map(p => p.name)
      .filter(name => /^[a-z][a-z0-9_-]{0,63}$/.test(name)))];

  app.get("/api/v2/admin/settings/defaults", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    const tenant = tenantFilter(auth);
    if (!config.effectiveTenant || config.effectiveTenant !== tenant)
      return reply.status(503).send({ ok: false, error: { code: "deployment_tenant_unverified" } });
    const defaults = readSubmitDefaults(store);
    const providers = knownProviderNames();
    const stale = Boolean(defaults.provider && !providers.includes(defaults.provider));
    return reply.send({ ok: true, defaults, providers,
      schema: { revision: "submit-defaults-json-v1",
        fields: [
          { name: "provider", label: "默认云厂商", kind: "select", options: providers.map(value => ({value,label:value})) },
          { name: "regions", label: "默认区域（逗号分隔）", kind: "text", maxLength: 1024 },
          ...(stale ? [{ name: "confirmReplaceStale", label: "确认替换已失效的默认云厂商", kind: "checkbox" }] : []),
        ],
      },
    });
  });

  app.post("/api/v2/admin/settings/defaults", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("admin")(req, reply);
    if (!auth) return reply;
    if (auth.via !== "session")
      return reply.status(403).send({ ok: false, error: { code: "session_required" } });
    const tenant = tenantFilter(auth);
    if (!config.effectiveTenant || config.effectiveTenant !== tenant)
      return reply.status(503).send({ ok: false, error: { code: "deployment_tenant_unverified" } });
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const keys = Object.keys(raw);
    if (keys.some(k => !["_csrf","revision","provider","regions","confirmReplaceStale"].includes(k)) ||
        raw.revision !== "submit-defaults-json-v1" ||
        typeof raw.provider !== "string" || raw.provider.length > 64 ||
        typeof raw.regions !== "string" || raw.regions.length > 1024) {
      return reply.status(400).send({ ok: false, error: { code: "invalid_form" } });
    }
    const allowed = knownProviderNames();
    const provider = raw.provider.trim();
    if (provider && !allowed.includes(provider)) {
      return reply.status(422).send({ ok: false, error: { code: "unknown_provider" } });
    }
    const previous = readSubmitDefaults(store);
    if (previous.provider && !allowed.includes(previous.provider) && raw.confirmReplaceStale !== true) {
      return reply.status(409).send({ ok: false, error: { code: "stale_provider_confirmation_required" } });
    }
    const regions = [...new Set(raw.regions.split(/[,，\s]+/).filter(Boolean))];
    if (regions.length > 32 || regions.some(region => region.length > 96 || !/^[a-zA-Z0-9_-]+$/.test(region))) {
      return reply.status(422).send({ ok: false, error: { code: "invalid_region" } });
    }
    const defaults = { provider, regions };
    store.setSetting("submitDefaults", JSON.stringify(defaults));
    audit(auth,"settings.defaults",provider || "不限","JSON 管理端保存提交默认值");
    return reply.send({ ok: true, defaults });
  });

  /** Admin-only identity list: never return password hashes or foreign tenants. */
  /** API Token secrets are emitted only once, never as list values or URL params. */
  app.get("/api/v2/admin/tokens", async (req,reply) => {
    noStore(reply);
    const auth=requireJsonRole("operator")(req,reply);
    if(!auth)return reply;
    const tenant=tenantFilter(auth);
    const tokens=store.listApiTokens().filter(t=>t.tenant===tenant).map(t=>({
      id:t.id,name:t.name,role:t.role,createdAt:t.created_at,revoked:t.revoked_at!==null,
    }));
    return reply.send({ok:true,tokens,
      schema:{revision:"token-create-json-v1",fields:[
        {name:"name",label:"令牌名称",kind:"text",required:true},
        {name:"role",label:"角色",kind:"select",required:true,
          options:["viewer","operator",...(auth.user.role==="admin"?["admin"]:[])]
            .map(value=>({value,label:value}))},
      ]},
    });
  });

  app.post("/api/v2/admin/tokens", async (req,reply) => {
    noStore(reply);
    const auth=requireJsonRole("operator")(req,reply);
    if(!auth)return reply;
    // One-time credentials may be issued through interactive sessions only.
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    const body=(req.body??{}) as Record<string,unknown>;
    if(Object.keys(body).some(k=>!["_csrf","revision","name","role"].includes(k)) ||
      body.revision!=="token-create-json-v1" ||
      typeof body.name!=="string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(body.name) ||
      typeof body.role!=="string" || !isAdminRole(body.role) ||
      (body.role==="admin"&&auth.user.role!=="admin")) {
      return reply.status(400).send({ok:false,error:{code:"invalid_token_request"}});
    }
    const {token,info}=store.createApiToken(body.name,body.role,tenantFilter(auth));
    audit(auth,"token.create",body.name,"新 Admin-Web 签发本租户 API Token");
    return reply.status(201).send({ok:true,token,
      metadata:{id:info.id,name:info.name,role:info.role,createdAt:info.created_at}});
  });

  app.post("/api/v2/admin/tokens/:id/revoke", async (req,reply) => {
    noStore(reply);
    const auth=requireJsonRole("operator")(req,reply);
    if(!auth)return reply;
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    const id=Number((req.params as {id:string}).id);
    const raw=(req.body??{}) as Record<string,unknown>;
    if(!Number.isSafeInteger(id)||id<1||Object.keys(raw).some(k=>k!=="_csrf")) {
      return reply.status(400).send({ok:false,error:{code:"invalid_token_request"}});
    }
    const target=store.listApiTokens().find(t=>t.id===id&&t.tenant===tenantFilter(auth)&&!t.revoked_at);
    // Foreign, already revoked and absent tokens are indistinguishable.
    if(!target)return reply.status(404).send({ok:false,error:{code:"not_found"}});
    if(target.role==="admin"&&auth.user.role!=="admin")
      return reply.status(403).send({ok:false,error:{code:"forbidden"}});
    store.revokeApiToken(id);
    audit(auth,"token.revoke",String(id),"新 Admin-Web 吊销本租户 Token");
    return reply.send({ok:true});
  });

  app.get("/api/v2/admin/audit", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("admin")(req, reply);
    if (!auth) return reply;
    // Audit rows are deployment-wide and carry no independently verifiable
    // tenant field. Expose them only to the configured effective tenant.
    if (!config.effectiveTenant || config.effectiveTenant !== tenantFilter(auth))
      return reply.status(503).send({ ok: false, error: { code: "deployment_tenant_unverified" } });
    const entries = store.listAudit().slice(0, 200).map(entry => ({
      at: entry.at, actor: entry.actor, action: entry.action,
      target: entry.target, detail: entry.detail,
    }));
    return reply.send({ ok: true, entries });
  });

  /** Secret-free CI summary. Never infer worker lease health from scaler flags. */
  app.get("/api/v2/admin/woodpecker/status", async (req,reply) => {
    noStore(reply);
    const auth=requireJsonRole("viewer")(req,reply);
    if(!auth)return reply;
    if (!config.effectiveTenant || config.effectiveTenant !== tenantFilter(auth))
      return reply.status(503).send({ ok: false, error: { code: "deployment_tenant_unverified" } });
    let configured:"yes"|"no"|"unknown"="no";
    const raw=store.getSetting("woodpecker");
    if(raw){
      try { configured=WoodpeckerSettingsSchema.safeParse(JSON.parse(raw)).success?"yes":"unknown"; }
      catch { configured="unknown"; }
    }
    let scalerRunning:boolean|null=null;
    if(runtime.ciScaler){
      try { scalerRunning=runtime.ciScaler.status().running; }
      catch { return reply.status(503).send({ok:false,error:{code:"scaler_unavailable"}}); }
    }
    // Lease health and connected agents require a separate CP read; not claimed here.
    return reply.send({ok:true,configured,scalerRunning,leaseStatus:"unknown"});
  });

  app.get("/api/v2/admin/capabilities", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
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
