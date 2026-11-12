import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeImageRevisionSchema } from "@ecf/contracts";
import type { ImageBakingProvider, NodeImageRevision, Provider } from "@ecf/contracts";
import { createImageOperationTools } from "@ecf/mcp";
import { buildSystem } from "../src/compose.ts";
import { loadConfig } from "../src/config.ts";
import { createNodeImageAdmin, createNodeImageJournalPort, localRegistryClient } from "../src/node-images.ts";
import type {
  NodeImageJournalOperation,
  NodeImageJournalPort,
  NodeImageRegistryClient,
} from "../src/node-images.ts";

const BASE_REVISION = NodeImageRevisionSchema.parse({
  revision_id: "base-image",
  created_at: "2026-11-03T00:00:00Z",
  build_source: "fixture",
  kernel: "6.10",
  container_runtime: "containerd-1.9",
  node_agent_version: "0.1.0",
  system_disk_gib: 5,
  images: [{ provider: "aliyun", region: "cn-home", image_id: "img-base" }],
  digest: null,
  hot_layers: [],
  notes: "",
});

function makeRevision(revisionId: string, imageId: string): NodeImageRevision {
  return NodeImageRevisionSchema.parse({
    ...BASE_REVISION,
    revision_id: revisionId,
    images: [{ provider: "aliyun", region: "cn-home", image_id: imageId }],
  });
}

function rig(options: {
  status?: NodeImageJournalOperation["status"];
  requestKey?: string;
  output?: NodeImageJournalOperation["output"];
  revisions?: NodeImageRevision[];
} = {}) {
  const operation: NodeImageJournalOperation = {
    op_id: "rop-test",
    request_key: options.requestKey ?? "",
    status: options.status ?? "PENDING",
    operation_token: "token-test",
    input: null,
    output: options.output ?? null,
    error: null,
    created_at: "2026-11-03T00:00:00Z",
    updated_at: "2026-11-03T00:00:00Z",
  };
  const revisions = [...(options.revisions ?? [BASE_REVISION])];
  let active: string | null = null;
  const register = vi.fn((revision: NodeImageRevision, activate: boolean) => {
    if (!revisions.some((item) => item.revision_id === revision.revision_id)) revisions.push(revision);
    if (activate) active = revision.revision_id;
  });
  const registry: NodeImageRegistryClient = {
    list: () => [...revisions],
    activeRevisionId: () => active,
    register,
  };
  const provider = {
    acquire: vi.fn(async () => ({ status: "acquired" as const, resource_id: "instance-test" })),
    createImageFromInstance: vi.fn(async () => ({ imageId: "img-built" })),
    imageStatus: vi.fn(async () => "available" as const),
    imageDetails: vi.fn(async () => ({
      image_id: "img-built", platform: "linux" as const, arch: "x86_64" as const, system_disk_gib: 5,
    })),
  } as unknown as Provider & ImageBakingProvider;
  const calls = {
    createImageBuild: vi.fn((requestKey: string, input: unknown) => {
      const replay = operation.request_key !== "";
      if (!replay) operation.request_key = requestKey;
      operation.input = input as NodeImageJournalOperation["input"];
      return { kind: replay ? "replay" as const : "created" as const, operation: { ...operation } };
    }),
    startImageBuild: vi.fn((_opId: string, _token: string) => { operation.status = "RUNNING"; }),
    recordProviderResult: vi.fn((_opId: string, _token: string, result: { image_id?: string; instance_id?: string }) => {
      operation.output = { ...(operation.output ?? {}), ...result };
    }),
    markImageBuildOutcomeUnknown: vi.fn((_opId: string, _token: string, reason: string) => {
      operation.status = "OUTCOME_UNKNOWN";
      operation.error = reason;
    }),
    failImageBuild: vi.fn((_opId: string, _token: string, reason: string) => {
      operation.status = "FAILED";
      operation.error = reason;
    }),
    publishImageReady: vi.fn((_opId: string, _token: string, revision: NodeImageRevision, _activate: boolean) => {
      operation.status = "SUCCEEDED";
      operation.output = { ...(operation.output ?? {}), revision_id: revision.revision_id };
    }),
  };
  const journal: NodeImageJournalPort = {
    listImageBuilds: () => [operation],
    createImageBuild: calls.createImageBuild,
    startImageBuild: calls.startImageBuild,
    recordProviderResult: calls.recordProviderResult,
    markImageBuildOutcomeUnknown: calls.markImageBuildOutcomeUnknown,
    failImageBuild: calls.failImageBuild,
    publishImageReady: calls.publishImageReady,
  };
  const admin = createNodeImageAdmin({
    registry,
    getProvider: () => provider,
    operations: journal,
  }, () => {});
  return { admin, operation, calls, provider, registry, register, journal };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("M03 real CP/CLI/MCP image journal composition (#657)", () => {
  it("uses the real CP Store through Admin and MCP and survives process reconstruction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m03-real-composition-"));
    const config = loadConfig("", { ECF_DB_PATH: join(dir, "ecf.sqlite") }, {}).config;
    const system = buildSystem(config, { dev: true, env: {} });
    const tenant = system.cp.config.effectiveTenant;
    if (tenant == null || tenant.trim() === "") {
      await system.dispose();
      rmSync(dir, { recursive: true, force: true });
      throw new Error("test composition did not resolve a trusted tenant");
    }

    const provider = {
      createImageFromInstance: vi.fn(async () => ({ imageId: "img-real-composition" })),
      imageStatus: vi.fn(async () => "available" as const),
      imageDetails: vi.fn(async () => ({
        image_id: "img-real-composition",
        platform: "linux" as const,
        arch: "x86_64" as const,
        system_disk_gib: 5,
      })),
    } as unknown as Provider;
    const admin = createNodeImageAdmin({
      registry: localRegistryClient(system.cp.nodeImages),
      getProvider: () => provider,
      operations: createNodeImageJournalPort(system.cp.nodeImageOperations, tenant),
    }, () => {});
    const imageTools = createImageOperationTools(system.cp.nodeImageOperations, tenant, {
      provider: "aliyun", region: "cn-home", schedule: () => {},
    });
    const statusTool = imageTools.find((tool) => tool.name === "image_build_status");
    expect(statusTool).toBeDefined();
    expect(imageTools.some((tool) => tool.name === "image_build_create")).toBe(true);

    vi.useFakeTimers();
    let requestKey = "";
    try {
      const build = await admin.buildFromInstance({
        provider: "aliyun",
        region: "cn-home",
        instance_id: "instance-source",
        name: "real-composition-revision",
      });
      expect(build.id).toMatch(/^rop-/);
      await vi.runAllTimersAsync();

      const rows = system.cp.nodeImageOperations.listImageBuilds({ tenant });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("SUCCEEDED");
      requestKey = rows[0]?.request_key ?? "";
      expect(requestKey).not.toBe("");
      expect(system.cp.nodeImages.list().some((revision) =>
        revision.revision_id === "real-composition-revision" &&
        revision.images.some((image) => image.image_id === "img-real-composition"),
      )).toBe(true);

      const result = await statusTool!.run({ request_key: requestKey });
      expect(result).toMatchObject({
        found: true,
        operation: { status: "SUCCEEDED", request_key: requestKey },
      });
    } finally {
      vi.useRealTimers();
      await system.dispose();
    }

    const reopened = buildSystem(config, { dev: true, env: {} });
    try {
      const recovered = reopened.cp.nodeImageOperations.listImageBuilds({ tenant });
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.status).toBe("SUCCEEDED");
      expect(recovered[0]?.request_key).toBe(requestKey);
      expect(reopened.cp.nodeImages.list().some((revision) =>
        revision.revision_id === "real-composition-revision" &&
        revision.images.some((image) => image.image_id === "img-real-composition"),
      )).toBe(true);
    } finally {
      await reopened.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("M03 CLI image build journal wiring (#657)", () => {
  it("journals buildFromInstance before provider work and publishes READY through the journal", async () => {
    const x = rig();
    vi.useFakeTimers();
    const initial = await x.admin.buildFromInstance({
      provider: "aliyun", region: "cn-home", instance_id: "instance-source", name: "captured-image",
    });
    expect(initial.id).toBe("rop-test");
    expect(x.calls.createImageBuild).toHaveBeenCalledTimes(1);
    expect(x.calls.startImageBuild).toHaveBeenCalledTimes(1);
    expect(x.provider.createImageFromInstance).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect(x.operation.status).toBe("SUCCEEDED");
    expect(x.operation.output).toMatchObject({ image_id: "img-built", revision_id: "captured-image" });
    expect(x.register).toHaveBeenCalledTimes(1);
    expect(x.admin.builds()[0]?.state).toBe("available");
  });

  it("journals bakeFull with every command-affecting input and publishes READY", async () => {
    const x = rig();
    vi.useFakeTimers();
    await x.admin.bakeFull({
      provider: "aliyun", region: "cn-home", zone: "cn-home-a", name: "baked-image",
      script: "echo deterministic-fixture", waitSeconds: 60,
    });
    await vi.runAllTimersAsync();
    expect(x.provider.acquire).toHaveBeenCalledTimes(1);
    expect(x.provider.createImageFromInstance).toHaveBeenCalledTimes(1);
    expect(x.operation.input).toMatchObject({
      zone: "cn-home-a",
      script: "echo deterministic-fixture",
      wait_seconds: 60,
      base_revision_id: "base-image",
    });
    expect(x.operation.status).toBe("SUCCEEDED");
    expect(x.operation.output).toMatchObject({ instance_id: "instance-test", image_id: "img-built" });
  });

  it("does not redispatch a replayed RUNNING operation after restart", async () => {
    const x = rig({ status: "RUNNING", requestKey: "already-claimed" });
    const build = await x.admin.buildFromInstance({
      provider: "aliyun", region: "cn-home", instance_id: "instance-source", name: "captured-image",
    });
    expect(build.state).toBe("creating");
    expect(x.calls.startImageBuild).not.toHaveBeenCalled();
    expect(x.provider.createImageFromInstance).not.toHaveBeenCalled();
  });

  it("returns the original immutable revision for a SUCCEEDED register replay", async () => {
    const existing = makeRevision("existing-revision", "img-existing");
    const x = rig({
      status: "SUCCEEDED",
      requestKey: "register:aliyun:cn-home:img-existing",
      output: { revision_id: existing.revision_id, image_id: "img-existing" },
      revisions: [BASE_REVISION, existing],
    });
    const result = await x.admin.register({
      provider: "aliyun", region: "cn-home", image_id: "img-existing", notes: "different replay notes",
    });
    expect(result.revision_id).toBe(existing.revision_id);
    expect(x.register).not.toHaveBeenCalled();
    expect(x.calls.publishImageReady).not.toHaveBeenCalled();
  });

  it("fails closed for standalone v0.6 Admin without a durable CP journal", async () => {
    const x = rig();
    const standalone = createNodeImageAdmin({
      registry: x.registry,
      getProvider: () => x.provider,
      imagePolicy: "v06_qualified",
    }, () => {});
    await expect(standalone.buildFromInstance({
      provider: "aliyun", region: "cn-home", instance_id: "instance-source", name: "image",
    })).rejects.toThrow();
    await expect(standalone.bakeFull({
      provider: "aliyun", region: "cn-home", name: "image",
    })).rejects.toThrow();
    await expect(standalone.register({
      provider: "aliyun", region: "cn-home", image_id: "img-existing", activate: false,
    })).rejects.toThrow(/durable CP image journal/);
    expect(x.provider.createImageFromInstance).not.toHaveBeenCalled();
    expect(x.register).not.toHaveBeenCalled();
  });
});
