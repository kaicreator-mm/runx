/**
 * T09 (#612) — fixed-pool node + local agent handlers, extracted verbatim
 * from server.ts. The S01 (#275 F293-01) lease-feed fail-closed semantics on
 * GET /nodes (explicit unknown state, effective-tenant pin BEFORE render)
 * are preserved line-for-line; auth/CSRF/tenant come from the injected policy.
 */
import type { FastifyInstance } from "fastify";
import { esc, escAttr, fmtTime, pill, table, card, flash, refreshButton } from "../pages.ts";
import { activeLeaseSection, asArray, cpError, errFlash, leaseFeedUnknown, leaseTenant } from "../views.ts";
import type { AdminRouteRegistrar, LeaseLike } from "../server-context.ts";

export const registerNodeRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { runtime, cp, requireRole, tenantFilter, page, csrfField, audit } = ctx;
  const wantsJson = (req: { headers: { accept?: string } }): boolean =>
    req.headers.accept?.toLowerCase().includes("application/json") === true;

  // ---- 节点：固定池节点 + 本机 Agent（dev）----------------------------------------

  app.get("/pool", async (_req, reply) => {
    return reply.redirect("/nodes");
  });

  app.get("/nodes", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    if (wantsJson(req) || ctx.config.enableAdminWebShell) {
      reply.header("cache-control", "no-store");
      if (!runtime.localNodes) return reply.send({ ok: true, available: false, nodes: null });
      try {
        return reply.send({ ok: true, available: true, nodes: runtime.localNodes.list() });
      } catch {
        return reply.status(503).send({ ok: false, error: { code: "local_nodes_unavailable" } });
      }
    }
    const q = req.query as Record<string, string>;
    const tenant = tenantFilter(auth);
    // S01 (#275 F293-01): a CP outage on the lease feed fails closed with an
    // explicit unknown state — never a silent empty success.
    let leaseFeedError = false;
    const [raw, leasesRaw] = await Promise.all([
      cp.listPoolNodes().catch(() => ({ nodes: [], state: undefined })),
      cp.listLeases().catch(() => {
        leaseFeedError = true;
        return { leases: [] };
      }),
    ]) as [
      {
        nodes?: { node_id: string; status: string; cpu_total: number; cpu_allocated: number; memory_gib_total: number; memory_gib_allocated: number; arch?: string; region?: string | null; last_heartbeat?: string | null; agent_id?: string | null; capabilities?: string[] }[];
        state?: { online_nodes?: number; free_cpu?: number; total_cpu?: number; free_memory_gib?: number; total_memory_gib?: number };
      },
      { leases?: LeaseLike[] },
    ];
    // S01 (#275 F293-01): effective-tenant pin BEFORE render — no foreign
    // lease/instance metadata reaches the running-instances section.
    const elasticLeases = asArray<LeaseLike>(leasesRaw, "leases").filter((l) => leaseTenant(l) === tenant);
    const poolRows = (raw.nodes ?? []).map((n) => [
      `<span class="mono">${esc(n.node_id)}</span>`,
      pill(n.status),
      `${esc(n.cpu_allocated)}/${esc(n.cpu_total)}`,
      `${esc(n.memory_gib_allocated)}/${esc(n.memory_gib_total)}`,
      esc(n.arch ?? ""),
      esc(n.region ?? ""),
      fmtTime(n.last_heartbeat),
    ]);
    const st = raw.state;

    const localSection = runtime.localNodes
      ? `<h2>本机 Agent（在本进程内跑任务）</h2>
        ${(() => {
          const nodes = runtime.localNodes!.list();
          const rows = nodes.map((n) => [
            `<span class="mono">${esc(n.node_id)}</span>`,
            pill(n.running ? "online" : "offline"),
            `${esc(n.cpu)}核 / ${esc(n.memory_gib)}GB`,
            esc(n.arch),
            fmtTime(n.started_at),
            n.running
              ? `<form method="post" action="/nodes/${escAttr(n.node_id)}/stop" class="inline">${csrfField(auth)}<button class="danger" type="submit">停止</button></form>`
              : `<span class="muted">（未运行）</span>`,
          ]);
          return `${table(["节点", "状态", "容量", "架构", "启动于", "操作"], rows, "尚未启动")}
          <form method="post" action="/nodes/start" class="form-row">
            ${csrfField(auth)}
            <input name="node_id" placeholder="节点名" value="local-1" required>
            <input name="cpu" type="number" min="1" value="4" required style="width:70px"> 核 CPU
            <input name="memory_gib" type="number" min="0.5" step="0.5" value="8" required style="width:70px"> GB 内存
            <input name="arch" placeholder="x86_64" value="x86_64" style="width:100px">
            <button type="submit">启动本机节点</button>
          </form>
          <p class="muted">启动后，提交的任务会被调度到本机真实执行（产物/日志落在内嵌存储）。</p>`;
        })()}`
      : "";

    const register = `<details><summary>手动注册一台已有机器到固定池（高级）</summary>
      <form method="post" action="/pool/register" class="form-row" style="margin-top:10px">
        ${csrfField(auth)}
        <input name="node_id" placeholder="node-id" required>
        <input name="cpu" placeholder="核 CPU" type="number" min="1" required style="width:80px">
        <input name="memory_gib" placeholder="GB 内存" type="number" min="1" step="0.5" required style="width:90px">
        <input name="arch" placeholder="x86_64" value="x86_64" style="width:100px">
        <input name="region" placeholder="区域（可选）">
        <button type="submit">注册</button>
      </form>
      <p class="muted">注册后还需在该机器上运行 <code class="k">ecf agent</code> 它才会真正执行任务。</p>
    </details>`;

    return reply.type("text/html").send(
      page(
        auth,
        "节点",
        "nodes",
        `<h1>节点</h1>${errFlash(q.err)}${flash("ok", q.ok)}
        <p class="muted">任务优先调度到固定池节点；池容量不足时自动溢出到云（见「云资源」）。</p>
        ${refreshButton()}
        ${st ? `<div class="cards">${card("在线节点", st.online_nodes ?? 0)}${card("空闲 CPU", `${st.free_cpu ?? "?"}/${st.total_cpu ?? "?"}`)}${card("空闲内存 (GB)", `${st.free_memory_gib ?? "?"}/${st.total_memory_gib ?? "?"}`)}</div>` : ""}
        <h2>固定池节点</h2>
        ${table(["节点", "状态", "CPU（已用/总）", "内存 GB（已用/总）", "架构", "区域", "最近心跳"], poolRows)}
        ${leaseFeedError ? leaseFeedUnknown() : activeLeaseSection(elasticLeases)}
        ${localSection}
        ${register}`,
        true,
      ),
    );
  });

  app.post("/pool/register", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    try {
      await cp.registerPoolNode({
        node_id: body.node_id,
        name: body.node_id,
        arch: body.arch || "x86_64",
        cpu_total: Number(body.cpu),
        memory_gib_total: Number(body.memory_gib),
        region: body.region || null,
      });
      return reply.redirect("/pool");
    } catch (err) {
      return reply.type("text/html").send(page(auth, "注册失败", "pool", `<div class="flash err">${esc(cpError(err))}</div><p><a href="/pool">返回</a></p>`));
    }
  });

  // ---- local node agent start/stop (dev runtime, injected by `ecf admin --dev`) ----

  app.post("/nodes/start", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const json = wantsJson(req);
    if (!runtime.localNodes) return reply.status(404).send({ error: { code: "not_found", message: "dev runtime not injected" } });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const cpuRaw = body.cpu;
    const memoryRaw = body.memory_gib;
    const cpu = typeof cpuRaw === "number" ? cpuRaw :
      typeof cpuRaw === "string" && /^\d+$/.test(cpuRaw) ? Number(cpuRaw) : Number.NaN;
    const memoryGib = typeof memoryRaw === "number" ? memoryRaw :
      typeof memoryRaw === "string" && /^\d+(?:\.\d+)?$/.test(memoryRaw) ? Number(memoryRaw) : Number.NaN;
    const nodeId = typeof body.node_id === "string" ? body.node_id : "";
    const arch = typeof body.arch === "string" ? body.arch.trim() : "";
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(nodeId) || nodeId === "." || nodeId === ".." ||
        !Number.isSafeInteger(cpu) || cpu < 1 || cpu > 128 ||
        !Number.isFinite(memoryGib) || memoryGib < 0.5 || memoryGib > 512 ||
        (arch !== "" && !/^[A-Za-z0-9_.-]{1,64}$/.test(arch))) {
      return json
        ? reply.status(422).send({ ok: false, error: { code: "invalid_local_node" } })
        : reply.redirect("/nodes?err=" + encodeURIComponent("参数无效：节点 ID、CPU（1–128）、内存（0.5–512 GiB）或架构无效"));
    }
    try {
      const n = await runtime.localNodes.start({ node_id: nodeId, cpu, memory_gib: memoryGib, arch: arch || undefined });
      audit(auth, "node.start", n.node_id, `本机节点已启动（${n.cpu}C/${n.memory_gib}G）`);
      return json ? reply.send({ ok: true, accepted: true, node: n })
        : reply.redirect("/nodes?ok=" + encodeURIComponent(`节点 ${n.node_id} 已启动（${n.cpu}C/${n.memory_gib}G）`));
    } catch (err) {
      return json
        ? reply.status(500).send({ ok: false, error: { code: "local_node_start_failed" } })
        : reply.redirect("/nodes?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/nodes/:id/stop", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const json = wantsJson(req);
    if (!runtime.localNodes) return reply.status(404).send({ error: { code: "not_found", message: "dev runtime not injected" } });
    const id = (req.params as { id: string }).id;
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id) || id === "." || id === "..") {
      return json
        ? reply.status(422).send({ ok: false, error: { code: "invalid_local_node_id" } })
        : reply.redirect("/nodes?err=" + encodeURIComponent("节点 ID 无效"));
    }
    try {
      await runtime.localNodes.stop(id);
      audit(auth, "node.stop", id, "本机节点已停止");
      return json ? reply.send({ ok: true, accepted: true, nodeId: id })
        : reply.redirect("/nodes?ok=" + encodeURIComponent(`节点 ${id} 的 Agent 已停止`));
    } catch (err) {
      return json
        ? reply.status(500).send({ ok: false, error: { code: "local_node_stop_failed" } })
        : reply.redirect("/nodes?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });
};
