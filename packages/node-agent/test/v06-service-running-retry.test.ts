import { describe, expect, it, vi } from "vitest";
import { retryV06ServiceRunning } from "../src/oci-gated-runtime.ts";
import type { V06AgentRunningProof } from "../src/v06-service-running-evidence.ts";

const proof = {
  service_id: "svc-one", env_id: "env-one", execution_id: "exec-one",
  owner_id: "owner-one", generation: 1, lease_id: "lease-one", epoch: 1,
  agent_incarnation_id: "inc-one", workload_container_id: "container-one",
  enforcer_id: "gate-one", checked_at: "2026-10-20T00:00:00Z",
  live_container_and_gate_verified: true,
} satisfies V06AgentRunningProof;

describe("#538 bounded Service running proof retry", () => {
  it("continues beyond previous five probes and requires fresh proof before publishing", async () => {
    const observe = vi.fn()
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(proof);
    const publish = vi.fn(async () => {});
    const sleep = vi.fn(async () => {});
    expect(await retryV06ServiceRunning({
      observe, publish, shouldContinue: () => true, sleep,
    })).toBe(true);
    expect(observe).toHaveBeenCalledTimes(7);
    expect(publish).toHaveBeenCalledExactlyOnceWith(proof);
    expect(sleep).toHaveBeenCalledTimes(6);
  });

  it("CP DENIED / network rejection retries, without caching old proof", async () => {
    const observe = vi.fn(async () => ({ ...proof, checked_at: new Date().toISOString() }));
    const publish = vi.fn(async (_p: V06AgentRunningProof): Promise<void> => {}).mockRejectedValueOnce(new Error("Service proof was not admitted"))
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce(undefined);
    expect(await retryV06ServiceRunning({
      observe, publish, shouldContinue: () => true, sleep: async () => {},
    })).toBe(true);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(observe).toHaveBeenCalledTimes(3);
    const args = publish.mock.calls;
    expect(args[2]?.[0]).not.toBe(args[0]?.[0]);
  });

  it("never publishes after process terminates and does not retry forever", async () => {
    let alive = true;
    const observe = vi.fn(async () => null);
    const publish = vi.fn(async () => {});
    const sleep = vi.fn(async () => { alive = false; });
    expect(await retryV06ServiceRunning({
      observe, publish, shouldContinue: () => alive, sleep,
    })).toBe(false);
    expect(observe).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();

    const boundedObserve = vi.fn(async () => null);
    expect(await retryV06ServiceRunning({
      observe: boundedObserve, publish, shouldContinue: () => true, sleep: async () => {},
    })).toBe(false);
    expect(boundedObserve).toHaveBeenCalledTimes(30);
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not publish if liveness is lost during Docker/gate observation", async () => {
    let alive = true;
    const publish = vi.fn(async () => {});
    const observe = vi.fn(async () => { alive = false; return proof; });
    expect(await retryV06ServiceRunning({
      observe, publish, shouldContinue: () => alive, sleep: async () => {},
    })).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });
});
