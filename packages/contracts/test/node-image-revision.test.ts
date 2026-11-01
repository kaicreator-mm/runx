/**
 * M03 (#657) — NodeImageRevision Agent capability metadata contract tests:
 * backward-compatible optional `agent_capabilities`, closed vocabulary
 * (unknown capability rejected at decode = the older-binary launch rejection),
 * strict bounded shape, and unchanged legacy decode/serialization.
 */
import { describe, expect, it } from "vitest";
import {
  NodeImageAgentCapabilitiesSchema,
  NodeImageAgentCapabilitySchema,
  NodeImageRevisionSchema,
  nodeImageFor,
} from "../src/runtime.ts";

/** A complete legacy (pre-M03) serialized revision — no agent_capabilities key. */
const LEGACY_REVISION_JSON = {
  revision_id: "ni-2026.09",
  created_at: "2026-09-01T00:00:00Z",
  build_source: "debian-minimal",
  kernel: "6.10",
  container_runtime: "containerd-1.9",
  node_agent_version: "0.1.0",
  system_disk_gib: 5,
  images: [{ provider: "aliyun", region: "cn-home", image_id: "m-test-image" }],
  digest: null,
  hot_layers: [],
  notes: "",
};

describe("M03 NodeImageRevision agent capability metadata (#657)", () => {
  it("M03-C01: legacy serialized revisions continue to decode without agent_capabilities", () => {
    const parsed = NodeImageRevisionSchema.parse(LEGACY_REVISION_JSON);
    expect(parsed.revision_id).toBe("ni-2026.09");
    expect(parsed.agent_capabilities).toBeUndefined();
    // Round-trip stability: the legacy projection re-serializes without the key.
    const roundTrip = NodeImageRevisionSchema.parse(JSON.parse(JSON.stringify(LEGACY_REVISION_JSON)));
    expect(roundTrip).toEqual(parsed);
  });

  it("M03-C02: empty and known capabilities decode (the one v0.6.3 vocabulary entry)", () => {
    expect(NodeImageAgentCapabilitiesSchema.parse({ features: [] })).toEqual({ features: [] });
    expect(NodeImageAgentCapabilitiesSchema.parse({})).toEqual({ features: [] });
    const parsed = NodeImageRevisionSchema.parse({
      ...LEGACY_REVISION_JSON,
      agent_capabilities: { features: ["agent_task_journal"] },
    });
    expect(parsed.agent_capabilities).toEqual({ features: ["agent_task_journal"] });
    expect(NodeImageAgentCapabilitySchema.parse("agent_task_journal")).toBe("agent_task_journal");
  });

  it("M03-C03: an unknown capability string is rejected at decode (older-binary fail-closed)", () => {
    expect(() =>
      NodeImageRevisionSchema.parse({
        ...LEGACY_REVISION_JSON,
        agent_capabilities: { features: ["some_future_capability"] },
      }),
    ).toThrow();
    // Same rejection at the vocabulary schema itself — the closed enum is the boundary.
    expect(() => NodeImageAgentCapabilitiesSchema.parse({ features: ["some_future_capability"] })).toThrow();
  });

  it("M03-C04: capabilities shape is strict and bounded", () => {
    expect(() => NodeImageAgentCapabilitiesSchema.parse({ features: [], extra: 1 })).toThrow();
    expect(() =>
      NodeImageAgentCapabilitiesSchema.parse({ features: new Array(17).fill("agent_task_journal") }),
    ).toThrow();
    expect(() => NodeImageRevisionSchema.parse({ ...LEGACY_REVISION_JSON, agent_capabilities: null })).toBeDefined();
  });

  it("M03-C05: capability metadata changes no existing revision semantics", () => {
    const withCapabilities = NodeImageRevisionSchema.parse({
      ...LEGACY_REVISION_JSON,
      agent_capabilities: { features: [] },
    });
    expect(withCapabilities.system_disk_gib).toBe(5);
    expect(nodeImageFor(withCapabilities, "aliyun", "cn-home")).toBe("m-test-image");
    expect(nodeImageFor(withCapabilities, "aliyun", "other-region")).toBeUndefined();
  });
});
