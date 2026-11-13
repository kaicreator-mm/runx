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
import { asArray, cpError, errFlash, leaseTenant } from "../views.ts";
import type { AdminRouteRegistrar, LeaseLike } from "../server-context.ts";

const IMAGE_PROVIDER_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const IMAGE_REGION = /^[A-Za-z0-9_-]{1,96}$/;
const IMAGE_ID = /^[A-Za-z0-9_.:/-]{1,192}$/;

export const registerImageRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { runtime, cp, requireRole, tenantFilter, audit } = ctx;

  // ---- 镜像（Node Image：从运行实例烘焙云机器开机镜像，AC5）------------------------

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
