/**
 * createAgentConfig factory contract (#802): the three CLI AgentConfig
 * construction sites (e2e self-test, admin local nodes, journey tests)
 * resolve agent identity themselves and therefore cannot use
 * `loadAgentConfig` (env/token parsing). These tests pin what the migration
 * relies on: the C03 `worker_readiness_*` schema defaults, explicit override
 * preservation, resolved pool identity with a null lease, and the existing
 * fail-closed trusted-Cell superRefine rules (no readiness semantics are
 * changed by the factory itself).
 */
import { describe, expect, it } from "vitest";
import { createAgentConfig } from "../src/agent-config.ts";

const base = {
  control_plane_url: "http://127.0.0.1:8080",
  agent_token: "agent:lease:1:deadbeef",
  work_dir: "/tmp/ecf-agent-config-test",
};

describe("createAgentConfig", () => {
  it("applies the C03 worker_readiness schema defaults", () => {
    const cfg = createAgentConfig({ ...base, agent_id: "a1", role: "pool", epoch: 1, lease_id: null });
    expect(cfg.worker_readiness_enabled).toBe(false);
    expect(cfg.worker_readiness_timeout_ms).toBe(5_000);
    expect(cfg.worker_readiness_backoff_base_ms).toBe(1_000);
    expect(cfg.worker_readiness_backoff_max_ms).toBe(30_000);
  });

  it("preserves explicit valid fields and readiness overrides", () => {
    const cfg = createAgentConfig({
      ...base,
      agent_id: "a2",
      role: "elastic",
      epoch: 3,
      lease_id: "lease-1",
      heartbeat_interval_seconds: 2,
      worker_readiness_timeout_ms: 8_000,
      worker_readiness_backoff_base_ms: 2_000,
      worker_readiness_backoff_max_ms: 60_000,
    });
    expect(cfg.worker_readiness_enabled).toBe(false);
    expect(cfg.worker_readiness_timeout_ms).toBe(8_000);
    expect(cfg.worker_readiness_backoff_base_ms).toBe(2_000);
    expect(cfg.worker_readiness_backoff_max_ms).toBe(60_000);
    expect(cfg.heartbeat_interval_seconds).toBe(2);
  });

  it("preserves resolved pool identity including lease_id=null", () => {
    const cfg = createAgentConfig({ ...base, agent_id: "pool-1", role: "pool", epoch: 1, lease_id: null });
    expect(cfg.agent_id).toBe("pool-1");
    expect(cfg.role).toBe("pool");
    expect(cfg.epoch).toBe(1);
    expect(cfg.lease_id).toBeNull();
    // the null lease must not leak into the schema input as a string field
    expect(Object.hasOwn(cfg, "lease_id")).toBe(true);
  });

  it("rejects trusted Cell identity while worker readiness stays disabled (fail-closed)", () => {
    expect(() =>
      createAgentConfig({ ...base, agent_id: "a3", role: "pool", epoch: 1, lease_id: null, cell_id: "cell-1" })
    ).toThrow(/trusted Cell identity cannot disable worker readiness/);
  });

  it("rejects enabled readiness without the full trusted Cell identity", () => {
    expect(() =>
      createAgentConfig({ ...base, agent_id: "a4", role: "pool", epoch: 1, lease_id: null, worker_readiness_enabled: true })
    ).toThrow(/Cell id is required when worker readiness is enabled/);
  });
});
