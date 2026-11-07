/**
 * T09 (#612) — Node Image admin handlers (list/detail/register/build/bake),
 * extracted verbatim from server.ts. The F299-01 tenant guards (build
 * candidates filtered by the deployment-effective tenant; POST /images/build
 * authorizes the actual active lease BEFORE the cloud side effect, sharing
 * one denial for absent and foreign targets) are preserved line-for-line.
 * Auth/CSRF/tenant decisions come exclusively from the injected policy.
 */
import type { FastifyInstance } from "fastify";
import { EcfError } from "@ecf/contracts";
import { esc, escAttr, fmtTime, pill, table, card, flash } from "../pages.ts";
import { asArray, cpError, errFlash, leaseTenant } from "../views.ts";
import type { AdminRouteRegistrar, LeaseLike } from "../server-context.ts";

const IMAGE_PROVIDER_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const IMAGE_REGION = /^[A-Za-z0-9_-]{1,96}$/;
const IMAGE_ID = /^[A-Za-z0-9_.:/-]{1,192}$/;

export const registerImageRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { runtime, cp, requireRole, tenantFilter, page, csrfField, audit } = ctx;

  // ---- 镜像（Node Image：从运行实例烘焙云机器开机镜像，AC5）------------------------

  app.get("/images", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    if (!runtime.nodeImages) {
      return reply.type("text/html").send(
        page(
          auth,
          "镜像",
          "images",
          `<h1>镜像</h1><div class="flash err">镜像管理仅在 <code class="k">ecf admin --dev</code>（内嵌控制面）下可用。</div>`,
        ),
      );
    }
    const activeId = runtime.nodeImages.activeRevisionId();
    const revRows = runtime.nodeImages.revisions().map((r) => [
      `<a href="/images/${escAttr(r.revision_id)}" class="mono">${esc(r.revision_id)}</a>${r.revision_id === activeId ? ` ${pill("active")}` : ""}`,
      fmtTime(r.created_at),
      esc(r.build_source || "—"),
      r.images.map((i) => `${esc(i.provider)}/${esc(i.region)} <span class="mono" data-copy title="点击复制">${esc(i.image_id)}</span>`).join("<br>") || "—",
      esc(r.notes || ""),
    ]);
    const buildRows = runtime.nodeImages.builds().map((b) => [
      `<span class="mono">${esc(b.name)}</span>`,
      pill(b.state === "creating" ? "Creating" : b.state === "available" ? "Completed" : "Failed"),
      `${esc(b.provider)}/${esc(b.region)}`,
      `<span class="mono" data-copy title="点击复制">${esc(b.image_id ?? b.instance_id)}</span>`,
      fmtTime(b.started_at),
      esc(b.error ?? (b.revision_id ? `已登记为 ${b.revision_id}` : "云侧构建中…")),
    ]);
    // F299-01: legacy build-candidate metadata is never visible across tenants.
    // A CP outage is UNKNOWN, not an empty candidate list.
    const leasesRaw = (await cp.listLeases().catch((err) => {
      throw new EcfError("provider_error", cpError(err));
    })) as { leases?: LeaseLike[] } | LeaseLike[];
    const leases = asArray<LeaseLike>(leasesRaw, "leases");
    const candidates = leases.filter((l) =>
      leaseTenant(l) === tenantFilter(auth) && l.resource_id && ["Bound", "Active"].includes(l.state));
    const options = candidates
      .map(
        (l) =>
          `<option value="${escAttr(`${l.provider}|${l.region ?? ""}|${l.resource_id ?? ""}`)}">${esc(l.provider)} · ${esc(l.region ?? "?")} · ${esc(l.resource_id ?? "")}</option>`,
      )
      .join("");
    const buildForm =
      auth.user.role === "admin"
        ? `<h2>从运行实例构建镜像</h2>
        <p class="muted">把某台正在运行的弹性机器的系统盘制成自定义镜像（云侧异步，约几分钟）。完成后自动登记为新的 Node Image 并激活——之后开通的弹性机器都用它启动。</p>
        <form method="post" action="/images/build" class="form-row">
          ${csrfField(auth)}
          <select name="instance" required ${candidates.length === 0 ? "disabled" : ""}>
            <option value="">${candidates.length === 0 ? "（当前没有运行中的弹性实例——先跑一个会溢出到云的任务）" : "选择运行中的实例"}</option>
            ${options}
          </select>
          <input name="name" placeholder="镜像名（如 ni-20260921）" value="ni-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}" required style="width:180px">
          <button type="submit" ${candidates.length === 0 ? "disabled" : ""}>开始构建</button>
        </form>
        <p class="muted">提示：实例上的环境要先准备好（装好 agent 依赖等）；阿里云建议构建前确认数据已落盘。</p>
        <h2>手工登记已有镜像</h2>
        <p class="muted">把云账号里现成的镜像 ID（如公共 Ubuntu 24.04）登记进来即可开弹性实例——开机脚本自会装好环境。先用公共镜像开一台 → 在上面跑 <code class="k">scripts/prepare-woodpecker-image.sh</code> → 再用上面的"从运行实例构建"固化成秒启动镜像。</p>
        <form method="post" action="/images/register" class="form-row">
          ${csrfField(auth)}
          <select name="provider">
            ${(runtime.providers?.length ? runtime.providers : [{ name: "aliyun" }, { name: "tencent" }]).map((p) => `<option value="${escAttr(p.name)}">${esc(p.name)}</option>`).join("")}
          </select>
          <input name="region" placeholder="区域（如 cn-hongkong）" required style="width:150px">
          <input name="image_id" placeholder="镜像 ID（如 img-mmytdhbn）" required style="width:200px">
          <button type="submit">登记并激活</button>
        </form>`
        : `<h2>从运行实例构建镜像</h2><p class="muted">仅 admin 角色可发起构建。</p>`;
    const bakeForm =
      auth.user.role === "admin"
        ? `<h2>一键构建新镜像（开临时实例 → 定制 → 固化）</h2>
        <p class="muted">从当前激活镜像开一台一次性实例（Spot，用完自动销毁），执行下面的定制脚本后把整台机器固化成新镜像并激活。脚本用 <code class="k">#!/bin/sh</code>（Alpine/musl）。注意：LoongCollector 等 glibc-only 软件无法在 Alpine 上安装（官方脚本检测 musl 即退出）——需要时请先手工登记一个 glibc 基底镜像（如 Debian）再用一键构建。</p>
        <form method="post" action="/images/bake-full">
          ${csrfField(auth)}
          <div class="form-row">
            <select name="provider">${(runtime.providers?.length ? runtime.providers : [{ name: "aliyun" }]).map((p) => `<option value="${escAttr(p.name)}">${esc(p.name)}</option>`).join("")}</select>
            <input name="region" placeholder="区域（如 ap-southeast-1）" value="ap-southeast-1" required style="width:190px">
            <input name="zone" placeholder="可用区（可选，如 ap-southeast-1d）" value="" style="width:200px">
            <input name="name" placeholder="新镜像名（如 ni-loong-20260928）" value="ni-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}" required style="width:220px">
          </div>
          <div class="form-row"><textarea name="script" rows="4" placeholder="定制脚本（可选，sh）：在临时实例上执行——装监控 Agent、更新工具链等；执行完等待时间后固化"># 例：apk add --no-cache gcompat curl
# sh loongcollector.sh install ap-southeast-1-internet</textarea></div>
          <div class="form-row">
            <label class="muted">脚本等待</label>
            <input name="wait_minutes" type="number" min="1" max="30" value="5" style="width:70px"> 分钟
            <button type="submit" data-confirm="将开通一台临时云实例（Spot 计费）并制作镜像，确认执行？">开始一键构建</button>
          </div>
        </form>`
        : "";
    return reply.type("text/html").send(
      page(
        auth,
        "镜像",
        "images",
        `<h1>镜像（云机器开机镜像）</h1>${errFlash(q.err)}${flash("ok", q.ok)}
        <h2>当前 Node Image</h2>
        ${table(["Revision", "创建于", "来源", "镜像（厂商/区域 → ID）", "备注"], revRows, "尚未登记任何镜像")}
        ${buildForm}
        ${bakeForm}
        <h2>构建记录</h2>
        ${table(["名称", "状态", "厂商/区域", "镜像/实例", "发起于", "说明"], buildRows, "暂无构建记录")}`,
        true,
      ),
    );
  });

  app.get("/images/:id", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    if (!runtime.nodeImages) return reply.redirect("/images");
    const id = (req.params as { id: string }).id;
    const rev = runtime.nodeImages.revisions().find((r) => r.revision_id === id);
    if (!rev) return reply.redirect("/images?err=" + encodeURIComponent("revision 不存在"));
    const activeId = runtime.nodeImages.activeRevisionId();
    const build = runtime.nodeImages.builds().find((b) => b.name === id || b.revision_id === id) ?? null;
    const flow = rev.build_source.startsWith("instance:")
      ? "从运行实例固化：选择一台运行中的弹性实例 → 云侧 CreateImage → 轮询至 Available → 注册并激活。"
      : rev.build_source.startsWith("bake:")
        ? "一键构建：开一次性 Spot 实例 → 执行定制脚本 → 固化为镜像 → 注册激活 → 实例 TTL 自毁。"
        : "手工登记：把已有云镜像 ID 登记进 registry 并激活。";
    return reply.type("text/html").send(
      page(
        auth,
        `镜像 ${id}`,
        "images",
        `<h1>镜像详情 <span class="mono">${esc(rev.revision_id)}</span> ${rev.revision_id === activeId ? pill("active") : ""}</h1>
        <p><a href="/images">← 返回镜像列表</a></p>
        <div class="cards">
          ${card("登记时间", fmtTime(rev.created_at))}
          ${card("来源", rev.build_source.slice(0, 22))}
          ${card("云镜像", rev.images.map((i) => i.image_id).join(", ").slice(0, 20))}
        </div>
        <h2>构建流程</h2>
        <p class="muted">${esc(flow)}</p>
        <h2>镜像映射（厂商/区域 → ID）</h2>
        ${table(["厂商", "区域", "镜像 ID"], rev.images.map((i) => [esc(i.provider), esc(i.region), `<span class="mono" data-copy>${esc(i.image_id)}</span>`]))}
        ${build ? `<h2>关联构建记录</h2>${table(["名称", "状态", "实例", "发起于", "说明"], [[`<span class="mono">${esc(build.name)}</span>`, pill(build.state === "creating" ? "Creating" : build.state === "available" ? "Completed" : "Failed"), `<span class="mono">${esc(build.instance_id || (build.image_id ?? ""))}</span>`, fmtTime(build.started_at), esc(build.error ?? build.revision_id ?? "")]])}` : ""}
        <h2>备注 / 软件清单</h2>
        <pre class="evi">${esc(rev.notes || "（无备注）")}</pre>
        <p class="muted">软件清单约定：镜像内 <code class="k">/etc/ecf-image-manifest.txt</code> 记录安装清单（下一次一键构建起生效，脚本会写入 apk/node/go/python 版本摘要）；当前版本可在任一该镜像的实例里查看该文件。</p>`,
        true,
      ),
    );
  });

  app.post("/images/register", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.nodeImages) return reply.status(404).send({ error: { code: "not_found", message: "node images runtime not injected" } });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    const region = typeof body.region === "string" ? body.region.trim() : "";
    const imageId = typeof body.image_id === "string" ? body.image_id.trim() : "";
    const configuredProvider = runtime.providers?.some((item) => item.name === provider) === true;
    if (Object.keys(body).some((key) => !["_csrf", "provider", "region", "image_id"].includes(key)) ||
        !IMAGE_PROVIDER_NAME.test(provider) || !configuredProvider ||
        !IMAGE_REGION.test(region) || !IMAGE_ID.test(imageId)) {
      return reply.redirect("/images?err=" + encodeURIComponent("镜像登记参数无效或厂商未配置"));
    }
    try {
      const rev = await runtime.nodeImages.register({ provider, region, image_id: imageId });
      audit(auth, "image.register", imageId, `登记并激活镜像（${provider}/${region}，revision ${rev.revision_id}）`);
      return reply.redirect("/images?ok=" + encodeURIComponent(`镜像已登记并激活（revision ${rev.revision_id}）——弹性实例现在可以用 ${provider}/${region} 开机`));
    } catch {
      return reply.redirect("/images?err=" + encodeURIComponent("镜像登记结果未确认；请刷新镜像列表"));
    }
  });

  app.post("/images/build", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.nodeImages) return reply.status(404).send({ error: { code: "not_found", message: "node images runtime not injected" } });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const instanceParts = typeof body.instance === "string" ? body.instance.split("|") : [];
    const [provider, region = "", instanceId] = instanceParts;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (instanceParts.length !== 3 || !provider || !instanceId || !name ||
        name.length > 128 || /[\u0000-\u001f\u007f]/.test(name)) {
      return reply.redirect("/images?err=" + encodeURIComponent("请选择有效实例并填写不超过 128 字符的镜像名"));
    }
    // F299-01: an attacker can POST a guessed provider|region|instance_id
    // without using the filtered GET select. Authorize the actual active
    // Lease BEFORE the cloud image side effect; foreign and absent targets
    // deliberately share the same denial (no existence oracle).
    let targetLeasesRaw: { leases?: LeaseLike[] } | LeaseLike[];
    try {
      targetLeasesRaw = await cp.listLeases() as { leases?: LeaseLike[] } | LeaseLike[];
    } catch {
      return reply.redirect("/images?err=" + encodeURIComponent("无法确认实例归属；未发起构建"));
    }
    const authorizedTarget = asArray<LeaseLike>(targetLeasesRaw, "leases").some((l) =>
      leaseTenant(l) === tenantFilter(auth) &&
      l.resource_id === instanceId &&
      l.provider === provider &&
      (l.region ?? "") === region &&
      ["Bound", "Active"].includes(l.state));
    if (!authorizedTarget) {
      return reply.redirect("/images?err=" + encodeURIComponent("实例不存在或不可见"));
    }
    try {
      const build = await runtime.nodeImages.buildFromInstance({ provider, region, instance_id: instanceId, name });
      audit(auth, "image.build", name, `从 ${build.provider}/${build.region} 实例 ${instanceId} 构建开机镜像`);
      if (build.state === "failed") {
        return reply.redirect("/images?err=" + encodeURIComponent("构建失败；请查看镜像构建历史"));
      }
      if (build.error != null) {
        return reply.redirect("/images?err=" + encodeURIComponent("构建结果未确认；请刷新镜像状态"));
      }
      const resultMessage = build.state === "available"
        ? `镜像已就绪（${build.provider}/${build.region}，镜像 ${build.image_id ?? "已登记"}）`
        : `构建已受理（${build.provider}/${build.region}，镜像 ${build.image_id ?? "创建中"}）——任务可能需要几分钟，点击“刷新镜像状态”查看进度`;
      return reply.redirect("/images?ok=" + encodeURIComponent(resultMessage));
    } catch {
      return reply.redirect("/images?err=" + encodeURIComponent("构建结果未确认；请刷新镜像状态"));
    }
  });

  app.post("/images/bake-full", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.nodeImages) return reply.status(404).send({ error: { code: "not_found", message: "node images runtime not injected" } });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const region = typeof body.region === "string" ? body.region.trim() : "";
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    const zone = typeof body.zone === "string" ? body.zone.trim() : "";
    const script = typeof body.script === "string" ? body.script : "";
    const waitRaw = body.wait_minutes === undefined ? "5" :
      typeof body.wait_minutes === "string" ? body.wait_minutes : "";
    const validLocation = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
    const configuredProvider = runtime.providers?.some((item) => item.name === provider) === true;
    if (!name || name.length > 128 || /[\u0000-\u001f\u007f]/.test(name) ||
        !validLocation.test(region) || (zone !== "" && !validLocation.test(zone)) ||
        !configuredProvider || script.length > 16384 || script.includes("\u0000") ||
        !/^(?:[1-9]|[12][0-9]|30)$/.test(waitRaw)) {
      return reply.redirect("/images?err=" + encodeURIComponent("镜像名称、已配置厂商、区域或构建参数无效；等待时间必须为 1–30 分钟整数"));
    }
    const waitMinutes = Number(waitRaw);
    try {
      const build = await runtime.nodeImages.bakeFull({
        provider,
        region,
        zone: zone || undefined,
        name,
        script: script.trim() || undefined,
        waitSeconds: waitMinutes * 60,
      });
      audit(auth, "image.bakeFull", name, `一键构建（${provider}/${region}，等待 ${waitMinutes} 分钟）`);
      if (build.state === "failed") {
        return reply.redirect("/images?err=" + encodeURIComponent("一键构建失败；请查看镜像构建历史"));
      }
      if (build.error != null) {
        return reply.redirect("/images?err=" + encodeURIComponent("一键构建结果未确认；请刷新镜像状态"));
      }
      const resultMessage = build.state === "available"
        ? `一键构建已完成（${build.id}）`
        : `一键构建已受理（${build.id}）；点击“刷新镜像状态”查看进度`;
      return reply.redirect("/images?ok=" + encodeURIComponent(resultMessage));
    } catch {
      return reply.redirect("/images?err=" + encodeURIComponent("一键构建结果未确认；请刷新镜像状态"));
    }
  });
};
