/**
 * T09 (#612) — Woodpecker CI integration handlers (leases page, settings,
 * scaler start/stop), extracted verbatim from server.ts. The S01 (#275)
 * secret-handling property is preserved: stored apiToken/preProvisionedTokens
 * are NEVER echoed back into any form or response; blank secret fields on
 * save keep the stored credentials.
 */
import type { FastifyInstance } from "fastify";
import { esc, escAttr, flash, fmtTime, pager, paginate, pill, refreshButton, table } from "../pages.ts";
import { errFlash } from "../views.ts";
import { decodeWoodpeckerLeaseFeed } from "../ui-v2/integrations/woodpecker-feed.ts";
import { WoodpeckerSettingsSchema } from "../server-context.ts";
import type { AdminRouteRegistrar } from "../server-context.ts";
import type { WoodpeckerSettings } from "../server-types.ts";

export const registerWoodpeckerRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { store, runtime, cp, requireRole, canOperate, page, csrfField, audit } = ctx;

  app.get("/woodpecker", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    let feedTransportFailed = false;
    const rawFeed = await cp.listWoodpeckerLeases().catch(() => {
      feedTransportFailed = true;
      return null;
    });
    const leaseFeed = decodeWoodpeckerLeaseFeed(rawFeed, feedTransportFailed);
    const leases = leaseFeed.kind === "ready" ? [...leaseFeed.leases] : [];
    // ③ newest first + paginated
    const ordered = [...leases].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
    const PAGE_SIZE = 20;
    const { slice, page: pageNum, total } = paginate(ordered, q.page, PAGE_SIZE);
    const rows = slice.map((l) => [
      `<span class="mono">${esc(l.lease_id.slice(0, 14))}…</span>`,
      pill(l.state),
      `<span class="mono">${esc(l.agent_name ?? "")}</span>`,
      esc(l.resource_class),
      esc(l.idle_since ? fmtTime(l.idle_since) : "—"),
      fmtTime(l.created_at),
      canOperate(auth) && !["Released", "Failed", "Lost"].includes(l.state)
        ? `<form method="post" action="/leases/${escAttr(l.lease_id)}/release" class="inline">${csrfField(auth)}<input type="hidden" name="reason" value="admin woodpecker release"><button class="danger" type="submit">释放</button></form>`
        : "",
    ]);

    const settingsRaw = store.getSetting("woodpecker");
    let settings: WoodpeckerSettings | null = null;
    try {
      settings = settingsRaw ? WoodpeckerSettingsSchema.parse(JSON.parse(settingsRaw)) : null;
    } catch {
      settings = null;
    }
    const scaler = runtime.ciScaler?.status() ?? null;
    const isAdmin = auth.user.role === "admin";
    // S01 (#275): stored secrets are NEVER echoed back into the form (no
    // apiToken / preProvisionedTokens values in any response). Blank secret
    // fields on save keep the stored credentials (see POST /woodpecker/settings).
    const wpSettingsForm = `<form method="post" action="/woodpecker/settings">
          ${csrfField(auth)}
          <div class="form-row"><input name="serverUrl" placeholder="服务器地址，如 http://wp-host:8000" value="${escAttr(settings?.serverUrl ?? "")}" required style="flex:1;min-width:260px"></div>
          <div class="form-row"><input name="agentServerUrl" placeholder="Agent 回连地址（host:9000，不带 http://，容器内 localhost 不通时必填）" value="${escAttr(settings?.agentServerUrl ?? "")}" style="flex:1"></div>
          <div class="form-row"><input name="apiToken" placeholder="${settings?.apiToken ? "管理 API Token（Bearer）——已配置，留空保持不变" : "管理 API Token（Bearer）"}" value="" style="flex:1"></div>
          <div class="form-row"><input name="agentImage" placeholder='Agent 镜像（必须 digest 锁定）：woodpeckerci/woodpecker-agent:vX@sha256:…' value="${escAttr(settings?.agentImage ?? "")}" style="flex:1"></div>
          <div class="form-row"><textarea name="preProvisionedTokens" rows="4" placeholder="预置 Agent 密钥池（可选，一行一个）${settings && settings.preProvisionedTokens.length > 0 ? "——已配置，留空保持不变" : ""}——当 Woodpecker 不支持创建 Agent 的 API 时必填；即在 Woodpecker 侧预先创建的 agent token（WOODPECKER_AGENT_SECRET），一个 Agent 消耗一个"></textarea></div>
          <div class="form-row"><button type="submit">保存配置</button></div>
        </form>`;
    // 已配置则收起（data-key 供局部刷新后恢复开合状态）；未配置展开引导
    const settingsForm = !isAdmin
      ? `<h2>连接配置</h2><p class="muted">仅 admin 角色可修改。</p>`
      : settings
        ? `<details data-key="ci-settings"><summary>连接配置（已配置，点击修改）</summary>${wpSettingsForm}</details>`
        : `<details open><summary>连接配置</summary>${wpSettingsForm}</details>`;
    const scalerSection = runtime.ciScaler
      ? `<h2>扩缩容</h2>
        ${scaler?.running ? pill("Running") : pill("idle")}
        ${scaler?.last_error ? `<div class="flash err">${esc(scaler.last_error)}</div>` : ""}
        <div class="form-row">
        ${
          scaler?.running
            ? `<form method="post" action="/woodpecker/scaler/stop" class="inline">${csrfField(auth)}<button class="danger" type="submit">停止扩缩容</button></form>`
            : `<form method="post" action="/woodpecker/scaler/start" class="inline">${csrfField(auth)}<button type="submit">启动扩缩容</button></form>`
        }
        </div>
        ${scaler && scaler.audit.length > 0 ? `<h2>最近决策日志</h2><div class="logs">${scaler.audit.map((l) => `<div>${esc(l)}</div>`).join("")}</div>` : ""}`
      : `<h2>扩缩容</h2><p class="muted">内嵌扩缩容仅在 <code class="k">ecf admin</code> 启动的管理端可用。</p>`;

    return reply.type("text/html").send(
      page(
        auth,
        "CI 集成",
        "woodpecker",
        `<h1>CI 集成（Woodpecker 执行器）</h1>${errFlash(q.err)}${flash("ok", q.ok)}
        <p class="muted">Woodpecker CI 的流水线执行器以租约形式托管在 ECF 上：按队列积压自动扩容（每个执行器同时跑一条流水线），空闲自动缩容释放。</p>
        ${settings ? "" : `<div class="flash err">尚未配置 Woodpecker 连接——填下方「连接配置」后即可在管理端启停扩缩容。</div>`}
        ${settingsForm}
        ${scalerSection}
        <h2>执行器租约（${leaseFeed.kind === "ready" ? `${total} 条，倒序` : "状态未知"}）</h2>
        ${refreshButton()}
        ${leaseFeed.kind === "ready"
          ? `${table(["租约", "状态", "执行器", "规格", "空闲自", "创建", "操作"], rows)}${pager("/woodpecker", pageNum, PAGE_SIZE, total)}`
          : `<div class="flash err" role="status">控制面执行器租约状态不可用（${leaseFeed.reason}）。无法确认是否存在运行中的云执行器；请检查控制面连接，不能把未知视为零。</div>`}`,
        true,
      ),
    );
  });

  app.post("/woodpecker/settings", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    // S01 (#275): the form never carries the stored secrets back, so blank
    // secret fields mean "keep the previous credential" — never a wipe.
    let previous: WoodpeckerSettings | null = null;
    try {
      const raw = store.getSetting("woodpecker");
      previous = raw ? WoodpeckerSettingsSchema.parse(JSON.parse(raw)) : null;
    } catch {
      previous = null;
    }
    const preProvisionedRaw = (body.preProvisionedTokens ?? "").trim();
    const parsed = WoodpeckerSettingsSchema.safeParse({
      serverUrl: (body.serverUrl ?? "").trim(),
      agentServerUrl: (body.agentServerUrl ?? "").trim(),
      apiToken: (body.apiToken ?? "").trim() || previous?.apiToken || "",
      agentImage: (body.agentImage ?? "").trim(),
      preProvisionedTokens:
        preProvisionedRaw === "" && previous
          ? previous.preProvisionedTokens
          : preProvisionedRaw
            .split(/\r?\n/)
            .map((t) => t.trim())
            .filter(Boolean),
    });
    if (!parsed.success) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent("服务器地址必填"));
    }
    store.setSetting("woodpecker", JSON.stringify(parsed.data));
    audit(auth, "woodpecker.settings", parsed.data.serverUrl, "保存 CI 连接配置");
    return reply.redirect("/woodpecker?ok=" + encodeURIComponent("连接配置已保存"));
  });

  app.post("/woodpecker/scaler/start", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.ciScaler) return reply.status(404).send({ error: { code: "not_found", message: "ci scaler not injected" } });
    const raw = store.getSetting("woodpecker");
    let settings: WoodpeckerSettings;
    try {
      settings = WoodpeckerSettingsSchema.parse(raw ? JSON.parse(raw) : undefined);
    } catch {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent("请先正确填写连接配置（服务器地址必填）"));
    }
    const missing: string[] = [];
    if (!settings.apiToken) missing.push("管理 API Token");
    if (!settings.agentImage) missing.push("Agent 镜像（digest 锁定）");
    if (missing.length > 0) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent("缺少：" + missing.join("、")));
    }
    try {
      await runtime.ciScaler.start(settings);
      audit(auth, "woodpecker.scaler.start", settings.serverUrl, "启动 CI 扩缩容");
      return reply.redirect("/woodpecker?ok=" + encodeURIComponent("扩缩容已启动（每 15 秒对账一次队列）"));
    } catch (err) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/woodpecker/scaler/stop", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.ciScaler) return reply.status(404).send({ error: { code: "not_found", message: "ci scaler not injected" } });
    try {
      await runtime.ciScaler.stop();
      audit(auth, "woodpecker.scaler.stop", "", "停止 CI 扩缩容");
      return reply.redirect("/woodpecker?ok=" + encodeURIComponent("扩缩容已停止"));
    } catch (err) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });
};
