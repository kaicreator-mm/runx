import { describe, expect, it } from "vitest";
import { decodeWoodpeckerLeaseFeed } from "../../src/ui-v2/integrations/woodpecker-feed.ts";

const good = { lease_id: "lease-1", state: "Active", resource_class: "vm", agent_name: "agent-1" };

describe("UX03 Woodpecker CP feed truth", () => {
  it("accepts genuinely empty successful arrays as known zero", () => {
    expect(decodeWoodpeckerLeaseFeed([])).toEqual({ kind: "ready", leases: [] });
    expect(decodeWoodpeckerLeaseFeed({ leases: [] })).toEqual({ kind: "ready", leases: [] });
  });
  it("preserves valid populated lease identity", () => {
    expect(decodeWoodpeckerLeaseFeed({ leases: [good] })).toEqual({ kind: "ready", leases: [good] });
  });
  it("never converts transport exceptions into a healthy zero list", () => {
    expect(decodeWoodpeckerLeaseFeed([], true)).toEqual({ kind: "unavailable", reason: "transport" });
    expect(decodeWoodpeckerLeaseFeed(null, true)).toEqual({ kind: "unavailable", reason: "transport" });
  });
  it("rejects schema drift, missing or malformed leases and partial response", () => {
    for (const wire of [null, undefined, {}, { leases: null }, { leases: "[]" }, { leases: [good, {}] }, [null],
      [{ lease_id: "x", state: "", resource_class: "vm" }]]) {
      expect(decodeWoodpeckerLeaseFeed(wire), JSON.stringify(wire))
        .toEqual({ kind: "unavailable", reason: "invalid_response" });
    }
  });
});
