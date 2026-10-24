/**
 * T09 (#612) — workload/lease legacy handlers (jobs submit + cancel, lease
 * terminal access, instance detail), extracted verbatim from server.ts.
 *
 * Read-only siblings (GET /jobs, /jobs/new, /jobs/:id, /leases) stay in the
 * CQ05B read-workloads registrar. Auth/CSRF/tenant decisions come exclusively
 * from the injected policy closures (./auth-policy.ts) — no re-implementation
 * here. The S01 (#275) effective-tenant guards (authorize target BEFORE
 * effect; CP outage fails closed; foreign ids share the typed denial) are
 * preserved line-for-line.
 */
import type { FastifyInstance } from "fastify";
import { esc, escAttr, fmtTime, pill, refreshButton, table, card } from "../pages.ts";
import { asArray, cpError, leaseCost, leaseTenant } from "../views.ts";
import { CpError } from "../cp-client.ts";
import type { AdminRouteRegistrar, JobLike, LeaseLike } from "../server-context.ts";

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

/**
 * Legacy position: immediately after GET /jobs/new (CQ05B read registrar).
 * POST /jobs keeps its FORM/JSON dual-mode parsing and the S01 effective-
 * tenant submit pin verbatim.
 */
export const registerJobSubmitRoute: AdminRouteRegistrar = (app, ctx) => {
  const { cp, requireRole, tenantFilter } = ctx;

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
};

/**
 * Legacy position: immediately after GET /jobs/:id (CQ05B read registrar)
 * and before GET /leases. The S01 authorize-before-effect cancel guard is
 * verbatim (CP outage fails closed; foreign ids share the typed denial).
 */
export const registerJobCancelRoute: AdminRouteRegistrar = (app, ctx) => {
  const { cp, requireRole, audit } = ctx;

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
    } catch (err) {
      if (err instanceof CpError && err.code === "OUTCOME_UNKNOWN") {
        return reply.redirect(`/jobs?err=${encodeURIComponent("OUTCOME_UNKNOWN：操作结果未知。请先核查最新状态，勿直接重复提交")}`);
      }
      /* Preserve prior handling of non-deadline errors via the job page. */
    }
    return reply.redirect(`/jobs/${encodeURIComponent(id)}`);
  });
};

/**
 * Legacy position: immediately after GET /leases (CQ05B read registrar).
 * Lease terminal/firewall/release mutations plus the instance detail page;
 * every S01 authorize-before-effect guard is verbatim.
 */
export const registerLeaseOperationRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { runtime, cp, requireRole, canOperate, page, csrfField, audit } = ctx;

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
      canOperate(auth) && !["Released", "Failed", "Lost"].includes(lease.state)
        ? `<form method="post" action="/leases/${escAttr(lease.lease_id)}/release" class="inline">${csrfField(auth)}<input type="hidden" name="reason" value="instance detail release"><button class="danger" type="submit">释放租约</button></form>`
        : "",
      runtime.webSsh && canOperate(auth) && !["Released", "Failed", "Lost"].includes(lease.state)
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
    } catch (err) {
      if (err instanceof CpError && err.code === "OUTCOME_UNKNOWN") {
        return reply.redirect("/leases?err=" + encodeURIComponent("OUTCOME_UNKNOWN：操作结果未知。请先核查最新状态，勿直接重复提交"));
      }
      /* Preserve prior handling of other legacy release failures. */
    }
    return reply.redirect("/leases");
  });
};
