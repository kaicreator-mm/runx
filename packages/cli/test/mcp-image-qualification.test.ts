import { describe, expect, it } from "vitest";
import { isQuarantineAckCurrent, parseMcpQualificationBudget } from "../src/mcp-image-qualification.ts";

const NOW = Date.parse("2026-11-12T10:00:40Z");
const lease = {
  lease_id: "lease-q1", resource_id: "i-q1", epoch: 3,
  created_at: "2026-11-12T10:00:00Z", state: "Active" as const,
};
const ack = {
  ready: true, instance_id: "i-q1", lease_id: "lease-q1", epoch: 3,
  kernel: "6.6.0-ecf", node_version: "v24.21.0", kind: "zcode-llm-agent",
  handler_started_at: "2026-11-12T10:00:10Z",
  heartbeat_at: "2026-11-12T10:00:30Z", heartbeat_age_seconds: 10,
  capabilities: { nfs_rw: "yes", proxy_connect: "ok", zcode_cli: "yes", gateway_heartbeat: "yes" },
};
describe("MCP candidate image quarantine source (R4)", () => {
  it("accepts only current authenticated lease, instance, epoch and verified toolchain", () => {
    expect(isQuarantineAckCurrent(lease, ack, NOW)).toBe(true);
    expect(isQuarantineAckCurrent({ ...lease, state: "Bound" }, ack, NOW)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, epoch: 2 }, NOW)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, lease_id: "foreign" }, NOW)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, instance_id: "foreign" }, NOW)).toBe(false);
  });
  it("rejects stale/forged heartbeats and missing real capabilities", () => {
    expect(isQuarantineAckCurrent(lease, { ...ack, heartbeat_at: "2026-11-12T09:50:00Z" }, NOW)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, handler_started_at: "2026-11-12T09:50:00Z" }, NOW)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, capabilities: { ...ack.capabilities, gateway_heartbeat: "no" } }, NOW)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, capabilities: { ...ack.capabilities, zcode_cli: "no" } }, NOW)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, node_version: "v22.16.0" }, NOW)).toBe(false);
    expect(isQuarantineAckCurrent(lease, null, NOW)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { error: "corrupt ack" }, NOW)).toBe(false);
  });
  it("prohibits implicit paid qualification and any guessed authorization", () => {
    // Approval is checked in the in-process qualifier before a candidate
    // launch; runner tests separately prove the key gate happens pre-effect.
    expect(parseMcpQualificationBudget({ ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY: "" })).toBeNull();
    expect(() => parseMcpQualificationBudget({ ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY: "100" })).toThrow();
  });
  it("requires bounded explicit operator CNY authorization", () => {
    expect(parseMcpQualificationBudget({})).toBeNull();
    expect(parseMcpQualificationBudget({ ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY: "1.50" })).toBe(1.5);
    for (const value of ["0", "-1", "21", "Infinity", "NaN", "1e6", "1.234"]) {
      expect(() => parseMcpQualificationBudget({ ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY: value })).toThrow();
    }
  });
});
