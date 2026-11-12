import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createImageOperationTools } from "../src/tools/image.ts";
import type { ImageOperationsPort, ImageOperationSnapshot } from "../src/tools/image.ts";

const NOW = "2026-11-12T00:00:00.000Z";

function makeOperations() {
  const operation: ImageOperationSnapshot = {
    op_id: "rop-image-1",
    tenant: "tenant-1",
    request_key: "request-1",
    kind: "image_build",
    status: "PENDING",
    input_fingerprint: "a".repeat(64),
    input: null,
    output: null,
    error: null,
    created_at: NOW,
    updated_at: NOW,
  };
  const createImageBuild = vi.fn((input: { tenant: string; requestKey: string; input: unknown }) => ({
    kind: "created" as const,
    operation: { ...operation, request_key: input.requestKey },
  }));
  const operations: ImageOperationsPort = {
    createImageBuild,
    statusImageBuild: vi.fn(() => undefined),
    listImageBuilds: vi.fn(() => []),
  };
  return { operations, createImageBuild };
}

describe("M03 standard MCP image tools", () => {
  it("claims with trusted Cell provider/region and schedules the CP dispatcher", async () => {
    const x = makeOperations();
    const schedule = vi.fn();
    const tools = createImageOperationTools(x.operations, "tenant-1", {
      provider: "aliyun",
      region: "cn-home",
      schedule,
    });
    const create = tools.find((tool) => tool.name === "image_build_create");
    expect(create).toBeDefined();

    const result = await create!.run({
      request_key: "request-1",
      build_kind: "instance_capture",
      instance_id: "i-worker-1",
      image_name: "worker-image",
      // Even if an unvalidated caller payload is passed to run directly,
      // provider/region are not read from it.
      provider: "tencent",
      region: "cn-away",
    });
    expect(x.createImageBuild).toHaveBeenCalledWith({
      tenant: "tenant-1",
      requestKey: "request-1",
      input: expect.objectContaining({
        provider: "aliyun",
        region: "cn-home",
        build_kind: "instance_capture",
        instance_id: "i-worker-1",
        image_name: "worker-image",
        base_revision_id: null,
      }),
    });
    expect(schedule).toHaveBeenCalledWith("rop-image-1");
    expect(result).toMatchObject({ claim: "created", operation: { op_id: "rop-image-1" } });
  });

  it("canonicalizes absent and explicit-null base_revision_id identically", async () => {
    const x = makeOperations();
    const tools = createImageOperationTools(x.operations, "tenant-1", {
      provider: "aliyun", region: "cn-home", schedule: () => {},
    });
    const create = tools.find((tool) => tool.name === "image_build_create")!;
    await create.run({ request_key: "request-absent", build_kind: "instance_capture", instance_id: "i-1", image_name: "image" });
    await create.run({ request_key: "request-null", build_kind: "instance_capture", instance_id: "i-1", image_name: "image", base_revision_id: null });
    const first = x.createImageBuild.mock.calls[0]?.[0].input;
    const second = x.createImageBuild.mock.calls[1]?.[0].input;
    expect(first).toEqual(second);
  });

  it("rejects caller-supplied provider/region in the declared tool schema", () => {
    const x = makeOperations();
    const tools = createImageOperationTools(x.operations, "tenant-1", {
      provider: "aliyun", region: "cn-home", schedule: () => {},
    });
    const create = tools.find((tool) => tool.name === "image_build_create")!;
    const schema = z.object(create.inputSchema);
    expect(schema.safeParse({
      request_key: "request-1",
      build_kind: "instance_capture",
      provider: "tencent",
      region: "cn-away",
    }).success).toBe(false);
  });

  it("fails before journaling when no trusted effective Cell provider/region is composed", async () => {
    const x = makeOperations();
    const tools = createImageOperationTools(x.operations, "tenant-1", {
      provider: "", region: "", schedule: () => {},
    });
    const create = tools.find((tool) => tool.name === "image_build_create")!;
    await expect(create.run({ request_key: "request-1", build_kind: "instance_capture" })).rejects.toThrow(/trusted effective Cell/);
    expect(x.createImageBuild).not.toHaveBeenCalled();
  });
});
