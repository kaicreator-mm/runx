import { describe, expect, it, vi } from "vitest";
import type { ImageBakingProvider, NodeImageRevision } from "@ecf/contracts";
import { createNodeImageAdmin } from "../src/node-images.ts";
import type { NodeImageRegistryClient } from "../src/node-images.ts";
import { qualifyV06ProviderImage } from "../src/v06-image-qualification.ts";
import type { V06ImageQualificationHost } from "../src/v06-image-qualification.ts";

const INPUT = {
  provider: "aliyun", region: "cn-hangzhou", arch: "x86_64" as const,
  source_instance_id: "src-vm-01", revision_id: "node-v06-01",
  name: "test-qualified-v06", fingerprint_sha256: "a".repeat(64),
};

function rig(options: {
  prepCompleted?: boolean;
  bootId?: string;
  agentReady?: boolean;
  imageState?: "available" | "creating" | "failed";
  cleanupFails?: boolean;
} = {}) {
  const register = vi.fn((_revision: NodeImageRevision, _activate: boolean) => {});
  const registry: NodeImageRegistryClient = {
    list: () => [], activeRevisionId: () => null,
    register,
  };
  const imageStatus = vi.fn(async () => options.imageState ?? "available" as const);
  const createImageFromInstance = vi.fn(async () => ({ imageId: "img-qualified-01" }));
  const providerApi = { createImageFromInstance, imageStatus } as unknown as ImageBakingProvider;
  const proof = { approved: true, proof_ref: "evidence:host-trusted" };
  const cleanup = vi.fn(async () => {
    if (options.cleanupFails) throw new Error("provider cleanup failed");
  });
  const host: V06ImageQualificationHost = {
    prepare: vi.fn(async () => ({
      completed: options.prepCompleted !== false,
      exit_code: options.prepCompleted === false ? 1 : 0,
      proof,
    })),
    scrubSecrets: vi.fn(async () => proof),
    quiesce: vi.fn(async () => proof),
    bootFresh: vi.fn(async () => ({ instance_id: options.bootId ?? "fresh-vm-02", proof })),
    verifyFresh: vi.fn(async () => ({
      provider: INPUT.provider, region: INPUT.region,
      image_id: "img-qualified-01", arch: INPUT.arch,
      agent_ready: options.agentReady !== false, abi_compatible: true,
      network_gate_verified: true, isolation_verified: true,
      disk_minimum_met: true, proof,
    })),
    cleanup,
  };
  return { providerApi, registry, register, host, cleanup, createImageFromInstance, imageStatus };
}

describe("v0.6 B01 fresh boot image qualification", () => {
  it("requires real preparation and distinct healthy fresh-boot before inactive registration", async () => {
    const x = rig();
    const result = await qualifyV06ProviderImage({
      input: INPUT, providerApi: x.providerApi, host: x.host, registry: x.registry,
      sleep: async () => {}, maxPolls: 2,
    });
    expect(result.image_id).toBe("img-qualified-01");
    expect(result.evidence_refs).toHaveLength(5);
    expect(x.createImageFromInstance).toHaveBeenCalledTimes(1);
    expect(x.register).toHaveBeenCalledTimes(1);
    expect(x.register.mock.calls[0]?.[1]).toBe(false);
    expect(x.cleanup).toHaveBeenCalledWith("src-vm-01");
    expect(x.cleanup).toHaveBeenCalledWith("fresh-vm-02");
  });

  it("does not snapshot when preparation script fails", async () => {
    const x = rig({ prepCompleted: false });
    await expect(qualifyV06ProviderImage({
      input: INPUT, providerApi: x.providerApi, host: x.host, registry: x.registry,
    })).rejects.toThrow();
    expect(x.createImageFromInstance).not.toHaveBeenCalled();
    expect(x.register).not.toHaveBeenCalled();
    expect(x.cleanup).toHaveBeenCalledWith("src-vm-01");
  });

  it("rejects same-instance boot and unhealthy fresh VM despite image AVAILABLE", async () => {
    for (const options of [{ bootId: INPUT.source_instance_id }, { agentReady: false }]) {
      const x = rig(options);
      await expect(qualifyV06ProviderImage({
        input: INPUT, providerApi: x.providerApi, host: x.host, registry: x.registry,
      })).rejects.toThrow();
      expect(x.register).not.toHaveBeenCalled();
    }
  });

  it("fails closed on pending snapshot, timeout and failed cloud image", async () => {
    for (const state of ["creating", "failed"] as const) {
      const x = rig({ imageState: state });
      await expect(qualifyV06ProviderImage({
        input: INPUT, providerApi: x.providerApi, host: x.host, registry: x.registry,
        sleep: async () => {}, maxPolls: 1,
      })).rejects.toThrow();
      expect(x.register).not.toHaveBeenCalled();
    }
  });

  it("refuses qualification when cleanup fails, even after positive boot", async () => {
    const x = rig({ cleanupFails: true });
    await expect(qualifyV06ProviderImage({
      input: INPUT, providerApi: x.providerApi, host: x.host, registry: x.registry,
    })).rejects.toThrow(/cleanup/);
    expect(x.register).not.toHaveBeenCalled();
  });

  it("v0.6 admin mode denies legacy timer bake, AVAILABLE auto-promotion and manual activation", async () => {
    const x = rig();
    const admin = createNodeImageAdmin({
      registry: x.registry,
      getProvider: () => x.providerApi as never,
      imagePolicy: "v06_qualified",
    }, () => {});
    await expect(admin.bakeFull({ provider: INPUT.provider, region: INPUT.region, name: INPUT.name }))
      .rejects.toThrow();
    await expect(admin.buildFromInstance({
      provider: INPUT.provider, region: INPUT.region,
      instance_id: INPUT.source_instance_id, name: INPUT.name,
    })).rejects.toThrow();
    await expect(admin.register({
      provider: INPUT.provider, region: INPUT.region, image_id: "img-01",
    })).rejects.toThrow();
    expect(x.register).not.toHaveBeenCalled();
  });
});
