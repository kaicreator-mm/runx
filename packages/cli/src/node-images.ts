/**
 * NodeImageAdminHandle implementation for the embedded admin: bakes cloud
 * machine images from RUNNING elastic instances (AC5 node images) entirely
 * from the admin UI.
 *
 * Flow: lease instance → provider CreateImage (async) → poll imageStatus
 * (~10s, 30min budget) → on Available, register the NodeImageRevision in the
 * control plane's registry and activate it — elastic VMs boot from it on the
 * next placement, no restart needed.
 *
 * Lives in the CLI (composition root §21) — only it may import provider types.
 */
import { EcfError, NodeImageRevisionSchema } from "@ecf/contracts";
import type { ImageBakingProvider } from "@ecf/contracts";
import type { NodeImageAdminHandle, NodeImageBuild } from "@ecf/admin";
import type { System } from "./compose.ts";

const POLL_INTERVAL_MS = 10_000;
const POLL_BUDGET_MS = 30 * 60_000;

function isImageBakingProvider(p: unknown): p is ImageBakingProvider {
  return typeof (p as ImageBakingProvider | undefined)?.createImageFromInstance === "function";
}

export function createNodeImageAdmin(system: System, log: (msg: string) => void): NodeImageAdminHandle {
  const builds = new Map<string, NodeImageBuild>();

  return {
    revisions() {
      return system.cp.nodeImages.list().map((r) => ({
        revision_id: r.revision_id,
        created_at: r.created_at,
        build_source: r.build_source,
        notes: r.notes,
        images: r.images.map((i) => ({ provider: i.provider, region: i.region, image_id: i.image_id })),
      }));
    },

    activeRevisionId(): string | null {
      return system.cp.nodeImages.activeRevisionId();
    },

    builds(): NodeImageBuild[] {
      return [...builds.values()].sort((a, b) => b.started_at.localeCompare(a.started_at));
    },

    async register(input: { provider: string; region: string; image_id: string; notes?: string; activate?: boolean }): Promise<ReturnType<NodeImageAdminHandle["revisions"]>[number]> {
      if (!system.registry.get(input.provider)) throw new EcfError("not_found", `provider ${input.provider} 未注册`);
      const revision = NodeImageRevisionSchema.parse({
        revision_id: `ni-${input.provider}-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${input.image_id.slice(-6).replace(/[^a-zA-Z0-9]/g, "")}`,
        created_at: new Date().toISOString(),
        build_source: "manual",
        images: [{ provider: input.provider, region: input.region, image_id: input.image_id }],
        notes: input.notes ?? "",
      });
      system.cp.nodeImages.register(revision, input.activate !== false);
      log(`[node-image] registered ${input.provider}/${input.region} ${input.image_id} → revision ${revision.revision_id}${input.activate !== false ? " (active)" : ""}`);
      return {
        revision_id: revision.revision_id,
        created_at: revision.created_at,
        build_source: revision.build_source,
        notes: revision.notes,
        images: revision.images.map((i) => ({ provider: i.provider, region: i.region, image_id: i.image_id })),
      };
    },

    async buildFromInstance(input: { provider: string; region: string; instance_id: string; name: string; notes?: string }): Promise<NodeImageBuild> {
      const provider = system.registry.get(input.provider);
      if (!provider) throw new EcfError("not_found", `provider ${input.provider} 未注册`);
      if (!isImageBakingProvider(provider)) {
        throw new EcfError("validation", `provider ${input.provider} 不支持从实例构建镜像（需要 aliyun/tencent）`);
      }
      const build: NodeImageBuild = {
        id: `b-${Date.now().toString(36)}`,
        provider: input.provider,
        region: input.region,
        instance_id: input.instance_id,
        name: input.name,
        image_id: null,
        state: "creating",
        error: null,
        started_at: new Date().toISOString(),
        revision_id: null,
      };
      builds.set(build.id, build);

      const { imageId } = await provider.createImageFromInstance({
        region: input.region,
        instanceId: input.instance_id,
        name: input.name,
      });
      build.image_id = imageId;
      log(`[node-image] CreateImage ok: ${input.provider}/${input.region} ${imageId} (from ${input.instance_id}) — polling`);

      // Fire-and-forget poller: the HTTP request returns immediately; the UI
      // watches build.state on the images page.
      void (async () => {
        const deadline = Date.now() + POLL_BUDGET_MS;
        for (;;) {
          await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
          if (Date.now() > deadline) {
            build.state = "failed";
            build.error = `构建超时（>${POLL_BUDGET_MS / 60000} 分钟），请在云控制台确认 ${imageId} 状态`;
            log(`[node-image] build ${build.id} timed out`);
            return;
          }
          const status = await provider.imageStatus({ region: input.region, imageId });
          if (status === "creating") continue;
          if (status === "failed") {
            build.state = "failed";
            build.error = `云侧构建失败（${imageId}）`;
            log(`[node-image] build ${build.id} failed`);
            return;
          }
          if (status === "available") {
            const revision = NodeImageRevisionSchema.parse({
              revision_id: input.name,
              created_at: new Date().toISOString(),
              build_source: `instance:${input.instance_id}`,
              images: [{ provider: input.provider, region: input.region, image_id: imageId }],
              notes: input.notes ?? "",
            });
            system.cp.nodeImages.register(revision, true);
            build.state = "available";
            build.revision_id = revision.revision_id;
            log(`[node-image] ${imageId} available → revision ${revision.revision_id} registered & activated`);
            return;
          }
          // unknown: keep polling until the budget expires
        }
      })();
      return { ...build };
    },
  };
}
