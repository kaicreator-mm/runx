/**
 * computeScaleDecision — pure decision math without I/O (§14 autoscaler
 * semantics, §22 E6 exact lease accounting).
 */
import { describe, expect, it } from "vitest";
import { classifyLease, computeScaleDecision, DEFAULT_DESIRED_FROM_QUEUE } from "../src/scaler.ts";
import type { ScaleDecisionConfig } from "../src/scaler.ts";
import type { QueueInfo, WpAgent } from "../src/client.ts";
import type { AgentLeaseInfo } from "../src/types.ts";

const NOW = Date.parse("2026-09-20T12:00:00Z");
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

const baseConfig: ScaleDecisionConfig = {
  desiredFromQueue: DEFAULT_DESIRED_FROM_QUEUE,
  minAgents: 0,
  maxAgents: 8,
  idleTimeoutSeconds: 300,
};

const q = (pending: number, running: number, waitingOnDeps = 0): QueueInfo => ({ pending, running, waitingOnDeps });

const lease = (id: string, over: Partial<AgentLeaseInfo> = {}): AgentLeaseInfo => ({
  lease_id: id,
  state: "Active",
  created_at: iso(3_600_000),
  resource_class: "elastic",
  ...over,
});

describe("computeScaleDecision — acquire side", () => {
  it("3 pending + 1 running with 0 leases acquires 4 (default desiredFromQueue = pending + running)", () => {
    const d = computeScaleDecision(q(3, 1), [], 0, baseConfig, NOW);
    expect(d.desired).toBe(4);
    expect(d.current).toBe(0);
    expect(d.toAcquire).toBe(4);
    expect(d.toRelease).toEqual([]);
  });

  it("caps acquire at maxAgents", () => {
    const d = computeScaleDecision(q(3, 1), [], 0, { ...baseConfig, maxAgents: 2 }, NOW);
    expect(d.desired).toBe(2);
    expect(d.toAcquire).toBe(2);
  });

  it("does not count waitingOnDeps by default (M7 single-workflow concurrency per agent)", () => {
    const d = computeScaleDecision(q(0, 0, 5), [], 0, baseConfig, NOW);
    expect(d.desired).toBe(0);
    expect(d.toAcquire).toBe(0);
  });

  it("lifts desired to the minAgents floor", () => {
    const d = computeScaleDecision(q(0, 0), [], 0, { ...baseConfig, minAgents: 2 }, NOW);
    expect(d.desired).toBe(2);
    expect(d.toAcquire).toBe(2);
  });

  it("counts in-flight acquires toward current (no double-acquire)", () => {
    const leases = [lease("l1"), lease("l2")];
    const d = computeScaleDecision(q(3, 1), leases, 2, baseConfig, NOW);
    expect(d.current).toBe(4);
    expect(d.toAcquire).toBe(0);
  });

  it("ignores leases in non-counted states (Released/Failed/Releasing)", () => {
    const leases = [lease("l1", { state: "Released" }), lease("l2", { state: "Failed" }), lease("l3", { state: "Releasing" })];
    const d = computeScaleDecision(q(1, 0), leases, 0, baseConfig, NOW);
    expect(d.current).toBe(0);
    expect(d.toAcquire).toBe(1);
  });

  it("supports a custom desiredFromQueue", () => {
    const cfg: ScaleDecisionConfig = {
      ...baseConfig,
      desiredFromQueue: (queue) => queue.pending + queue.running + queue.waitingOnDeps,
    };
    const d = computeScaleDecision(q(1, 1, 3), [], 0, cfg, NOW);
    expect(d.desired).toBe(5);
    expect(d.toAcquire).toBe(5);
  });
});

describe("computeScaleDecision — release side (M7 idle timeout)", () => {
  it("empty queue releases idle-expired leases only, most idle first", () => {
    const leases = [
      lease("l1", { idle_since: iso(600_000) }), // idle 600s >= 300s -> release
      lease("l2", { idle_since: iso(900_000) }), // idle 900s -> release FIRST (most idle)
      lease("l3", { idle_since: iso(60_000) }), // idle 60s < 300s -> keep
    ];
    const d = computeScaleDecision(q(0, 0), leases, 0, baseConfig, NOW);
    expect(d.surplus).toBe(3);
    expect(d.toRelease).toEqual(["l2", "l1"]);
    expect(d.releaseReasons["l2"]).toMatch(/idle_timeout/);
    expect(d.releaseReasons["l2"]).toMatch(/source: idle_since/);
  });

  it("keeps recently-idle leases despite surplus (release trigger is the idle timeout)", () => {
    const leases = [
      lease("l1", { idle_since: iso(60_000) }),
      lease("l2", { idle_since: iso(120_000) }),
      lease("l3", { idle_since: iso(10_000) }),
      lease("l4", { idle_since: iso(299_000) }),
    ];
    const d = computeScaleDecision(q(0, 0), leases, 0, baseConfig, NOW);
    expect(d.surplus).toBe(4);
    expect(d.toRelease).toEqual([]);
  });

  it("never releases leases while any workflow is running (queue.running > 0), even when surplus", () => {
    const agents: WpAgent[] = [
      { id: 1, name: "a1", lastContactUnix: NOW / 1000 - 5, lastWorkUnix: NOW / 1000 - 9999 },
      { id: 2, name: "a2", lastContactUnix: NOW / 1000 - 5, lastWorkUnix: NOW / 1000 - 9999 },
    ];
    // two leases, desired = running(1) → surplus 1, but workflows are running
    const leases = [lease("l1", { agent_name: "a1" }), lease("l2", { agent_name: "a2" })];
    const d = computeScaleDecision(q(0, 1), leases, 0, baseConfig, NOW, agents);
    expect(d.surplus).toBe(1);
    expect(d.toRelease).toEqual([]);
  });

  it("protects a connected quiescent agent whose last workflow just finished", () => {
    const agents: WpAgent[] = [{ id: 1, name: "a1", lastContactUnix: NOW / 1000 - 5, lastWorkUnix: NOW / 1000 - 60 }];
    const leases = [lease("l1", { agent_name: "a1" })];
    const d = computeScaleDecision(q(0, 0), leases, 0, baseConfig, NOW, agents);
    // idle since last_work (60s ago) < idleTimeout (300s) → not released yet
    expect(d.toRelease).toEqual([]);
  });

  it("releases a connected agent idle past the timeout since its last workflow", () => {
    const agents: WpAgent[] = [{ id: 1, name: "a1", lastContactUnix: NOW / 1000 - 5, lastWorkUnix: NOW / 1000 - 600 }];
    const leases = [lease("l1", { agent_name: "a1" })];
    const d = computeScaleDecision(q(0, 0), leases, 0, baseConfig, NOW, agents);
    expect(d.toRelease).toEqual(["l1"]);
    expect(d.releaseReasons["l1"]).toMatch(/source: quiescent_agent/);
  });

  it("falls back to stale last-contact as idle-since when idle_since is absent", () => {
    const agents: WpAgent[] = [{ id: 1, name: "a1", lastContactUnix: NOW / 1000 - 900 }];
    const leases = [lease("l1", { agent_name: "a1" })];
    const d = computeScaleDecision(q(0, 0), leases, 0, baseConfig, NOW, agents);
    expect(d.toRelease).toEqual(["l1"]);
    expect(d.releaseReasons["l1"]).toMatch(/source: stale_contact/);
  });

  it("protects leases with no idle signal at all (no release without evidence)", () => {
    const d = computeScaleDecision(q(0, 0), [lease("l1")], 0, baseConfig, NOW, []);
    expect(d.toRelease).toEqual([]);
  });

  it("respects the minAgents floor when releasing", () => {
    const leases = [
      lease("l1", { idle_since: iso(900_000) }),
      lease("l2", { idle_since: iso(800_000) }),
      lease("l3", { idle_since: iso(700_000) }),
      lease("l4", { idle_since: iso(600_000) }),
    ];
    const d = computeScaleDecision(q(0, 0), leases, 0, { ...baseConfig, minAgents: 2 }, NOW);
    expect(d.toRelease).toEqual(["l1", "l2"]); // two most idle; floor keeps 2
    expect(d.reasons.join("\n")).toMatch(/min floor/);
  });
});

describe("classifyLease", () => {
  it("uses control-plane idle_since as the authoritative idle signal", () => {
    const activity = classifyLease(lease("l1", { idle_since: iso(600_000) }), [], NOW, 300);
    expect(activity).toEqual({ busy: false, idleSinceMs: NOW - 600_000, source: "idle_since" });
  });

  it("treats Acquiring leases and fresh Bound leases as booting (busy)", () => {
    expect(classifyLease(lease("l1", { state: "Acquiring" }), [], NOW, 300)).toEqual({ busy: true, source: "booting" });
    expect(classifyLease(lease("l1", { state: "Bound", created_at: iso(60_000) }), [], NOW, 300)).toEqual({
      busy: true,
      source: "booting",
    });
  });

  it("releases an old Bound lease whose agent never registered (dead weight)", () => {
    // Pool-path leases stay Bound forever (no dedicated heartbeat flips them
    // Active) — the booting protection is time-boxed by the idle window.
    const activity = classifyLease(lease("l1", { state: "Bound", created_at: iso(3_600_000) }), [], NOW, 300);
    expect(activity).toEqual({ busy: false, idleSinceMs: NOW - 3_600_000, source: "never_worked" });
  });

  it("maps woodpecker agents by agent_name: connected + quiescent → idle since last_work", () => {
    const agents: WpAgent[] = [{ id: 1, name: "wp-a", lastContactUnix: NOW / 1000 - 10, lastWorkUnix: NOW / 1000 - 60 }];
    expect(classifyLease(lease("l1", { agent_name: "wp-a" }), agents, NOW, 300)).toEqual({
      busy: false,
      idleSinceMs: NOW - 60_000,
      source: "quiescent_agent",
    });
    // ...and busy while any workflow runs on the server
    expect(classifyLease(lease("l1", { agent_name: "wp-a" }), agents, NOW, 300, 2)).toEqual({
      busy: true,
      source: "workflows_running",
    });
  });

  it("treats a connected agent that never worked as idle since lease creation", () => {
    const agents: WpAgent[] = [{ id: 1, name: "wp-a", lastContactUnix: NOW / 1000 - 10 }];
    expect(classifyLease(lease("l1", { agent_name: "wp-a", created_at: iso(120_000) }), agents, NOW, 300)).toEqual({
      busy: false,
      idleSinceMs: NOW - 120_000,
      source: "never_worked",
    });
  });
});
