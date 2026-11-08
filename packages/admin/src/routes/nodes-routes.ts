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
  // SEP05: GET /nodes is a JSON-only compatibility read for the single
  // Admin-Web UI (local agent status, never fabricated).
  app.get("/nodes", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    reply.header("cache-control", "no-store");
    if (!runtime.localNodes) return reply.send({ ok: true, available: false, nodes: null });
    try {
      return reply.send({ ok: true, available: true, nodes: runtime.localNodes.list() });
    } catch {
      return reply.status(503).send({ ok: false, error: { code: "local_nodes_unavailable" } });
    }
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
