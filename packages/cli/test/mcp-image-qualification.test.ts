import { describe, expect, it } from "vitest";
import { isQuarantineAckCurrent, parseMcpQualificationBudget } from "../src/mcp-image-qualification.ts";

const NOW = Date.parse("2026-11-12T10:00:40Z");
const lease = {
  lease_id: "lease-q1", resource_id: "i-q1", epoch: 3,
  created_at: "2026-11-12T10:00:00Z", state: "Active" as const,
};
const authenticatedAgent = {
  agent_id: "iid-i-q1", lease_id: "lease-q1", epoch: 3,
  last_seen: "2026-11-12T10:00:35Z",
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
    expect(isQuarantineAckCurrent(lease, ack, NOW, authenticatedAgent)).toBe(true);
    expect(isQuarantineAckCurrent({ ...lease, state: "Bound" }, ack, NOW, authenticatedAgent)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, epoch: 2 }, NOW, authenticatedAgent)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, lease_id: "foreign" }, NOW, authenticatedAgent)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, instance_id: "foreign" }, NOW, authenticatedAgent)).toBe(false);
  });
  it("rejects internally inconsistent guest timestamps and missing real capabilities", () => {
    // heartbeat BEFORE handler start is impossible, whatever the clocks say.
    expect(isQuarantineAckCurrent(lease, { ...ack, heartbeat_at: "2026-11-12T09:50:00Z" }, NOW, authenticatedAgent)).toBe(false);
    // A guest clock running +8h ahead while `date -u` labels it Z (the real
    // R9 physical E3 finding) is ACCEPTED: guest timestamps are never
    // compared against CP wall-clock time, and the CP-authenticated heartbeat
    // below is current.
    expect(isQuarantineAckCurrent(lease, {
      ...ack,
      handler_started_at: "2026-11-12T18:00:10Z",
      heartbeat_at: "2026-11-12T18:00:30Z",
    }, NOW, authenticatedAgent)).toBe(true);
    expect(isQuarantineAckCurrent(lease, { ...ack, capabilities: { ...ack.capabilities, gateway_heartbeat: "no" } }, NOW, authenticatedAgent)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, capabilities: { ...ack.capabilities, zcode_cli: "no" } }, NOW, authenticatedAgent)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { ...ack, node_version: "v22.16.0" }, NOW, authenticatedAgent)).toBe(false);
    expect(isQuarantineAckCurrent(lease, null, NOW, authenticatedAgent)).toBe(false);
    expect(isQuarantineAckCurrent(lease, { error: "corrupt ack" }, NOW, authenticatedAgent)).toBe(false);
  });
  it("rejects stale, absent or forged CP authentication even with a fresh writable guest ACK", () => {
    // Guest-owned NFS truth is never sufficient by itself.
    expect(isQuarantineAckCurrent(lease, ack, NOW)).toBe(false);
    expect(isQuarantineAckCurrent(lease, ack, NOW, null)).toBe(false);
    expect(isQuarantineAckCurrent(lease, ack, NOW, { ...authenticatedAgent, agent_id: "iid-foreign" })).toBe(false);
    expect(isQuarantineAckCurrent(lease, ack, NOW, { ...authenticatedAgent, lease_id: "lease-foreign" })).toBe(false);
    expect(isQuarantineAckCurrent(lease, ack, NOW, { ...authenticatedAgent, epoch: 4 })).toBe(false);
    expect(isQuarantineAckCurrent(lease, ack, NOW, { ...authenticatedAgent, last_seen: "2026-11-12T09:55:00Z" })).toBe(false);
    expect(isQuarantineAckCurrent(lease, ack, NOW, { ...authenticatedAgent, last_seen: "2026-11-12T09:59:00Z" })).toBe(false);
    expect(isQuarantineAckCurrent(lease, ack, NOW, { ...authenticatedAgent, last_seen: "2026-11-12T10:02:00Z" })).toBe(false);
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
