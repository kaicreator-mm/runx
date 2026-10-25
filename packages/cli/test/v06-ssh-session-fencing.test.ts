import { describe, expect, it, vi } from "vitest";
import type { V06SshAccessGrant } from "@ecf/contracts";
import {
  createV06SshSessionFencer, parseV06SshdCgroup, parseV06SystemdSshUnit,
  startV06SshSweepWatchdog,
} from "../src/v06-ssh-session-fencing.ts";
import type { V06SshSweepTickEvent } from "../src/v06-ssh-session-fencing.ts";

const fp = (c: string) => "SHA256:" + c.repeat(43);
const now = "2026-10-18T09:00:00Z";
const grant = {
  grant_id: "grant-a", effective_tenant: "tenant-a",
  deployment_id: "deployment-a", principal_ref: "user-a",
  instance_id: "instance-a", owner_id: "owner-a", generation: 2,
  lease_id: "lease-a", epoch: 4, agent_incarnation_id: "inc-a",
  gateway_id: "gateway-a", gateway_key_fingerprint: fp("a"),
  client_gateway_key_fingerprint: fp("b"),
  target_private_ip: "10.20.0.15", target_ssh_port: 22 as const,
  target_host_key_fingerprint: fp("c"),
  issued_at: "2026-10-18T08:55:00Z",
  expires_at: "2026-10-18T09:05:00Z",
  state: "ACTIVE" as const, revision: 1,
};
const session = (instance: string) => ({
  unit: "runx-ssh@" + instance + ".service",
  cgroup: "/system.slice/runx-ssh@" + instance + ".service",
  invocation_id: (instance === "one" ? "a" : "b").repeat(32),
});
function rig() {
  const active = new Set(["runx-ssh@one.service", "runx-ssh@two.service"]);
  const grants: Map<string, V06SshAccessGrant> = new Map([["grant-a", grant], ["grant-b", {
    ...grant, grant_id: "grant-b", instance_id: "instance-b",
    client_gateway_key_fingerprint: fp("d"),
  }]]);
  let ownerHealthy = true;
  const terminateUnit = vi.fn(async (unit: string): Promise<"TERMINATED" | "ALREADY_GONE" | "UNKNOWN"> => {
    const had = active.delete(unit);
    return had ? "TERMINATED" as const : "ALREADY_GONE" as const;
  });
  const isStillAdmitted = vi.fn(async () => ownerHealthy);
  const readGrant = vi.fn(async (id: string) => grants.get(id) ?? null);
  const attestUnit = vi.fn(async ({ unit, cgroup }: { unit: string; cgroup: string }) =>
    active.has(unit) && cgroup === "/system.slice/" + unit);
  const unitAlive = vi.fn(async (unit: string) => active.has(unit));
  const fencer = createV06SshSessionFencer({
    readGrant, isStillAdmitted, attestUnit, unitAlive, terminateUnit, now: () => now,
  });
  return {
    active, grants, terminateUnit, isStillAdmitted, readGrant, attestUnit,
    unitAlive, fencer, setOwnerHealthy(value: boolean) { ownerHealthy = value; },
  };
}
describe("SSH S3 narrow per-grant OS/systemd session fencing", () => {
  it("extracts only OS systemd per-connection service identities", () => {
    expect(parseV06SshdCgroup("0::/system.slice/runx-ssh@one.service\n")).toEqual({
      unit: "runx-ssh@one.service", cgroup: "/system.slice/runx-ssh@one.service",
    });
    for (const raw of [
      "0::/system.slice/sshd.service",
      "0::/system.slice/runx-ssh@one.service/malicious.service",
      "0::/system.slice/runx-ssh@../etc.service",
      "1:name=systemd:/system.slice/runx-ssh@one.service",
      "0::/system.slice/runx-ssh@one.service\n0::/system.slice/runx-ssh@two.service",
    ]) expect(parseV06SshdCgroup(raw)).toBeNull();
    expect(parseV06SystemdSshUnit("runx-ssh@one.service")).toBe("runx-ssh@one.service");
    // Real systemd socket activation (Accept=yes) embeds the connection tuple
    // with literal colons — these units must parse or live sessions look foreign.
    expect(parseV06SystemdSshUnit("runx-ssh@0-10.0.0.1:2222-192.0.2.8:51000.service"))
      .toBe("runx-ssh@0-10.0.0.1:2222-192.0.2.8:51000.service");
    for (const bad of ["ssh.service", "runx-ssh@../../foo.service", "runx-ssh@one.service;rm", "runx-ssh@*.service"])
      expect(parseV06SystemdSshUnit(bad)).toBeNull();
  });
  it("binds distinct OS-attested units and terminates ONLY revoked Grant A", async () => {
    const x = rig();
    const second = x.grants.get("grant-b");
    if (!second) throw Error("missing second grant");
    expect(await x.fencer.bind(grant, session("one"))).toEqual({
      state: "BOUND", unit: "runx-ssh@one.service", grant_id: "grant-a",
    });
    expect(await x.fencer.bind(second, session("two"))).toMatchObject({ state: "BOUND" });
    expect(x.fencer.knownUnitCount()).toBe(2);
    expect(await x.fencer.fenceGrant("grant-a")).toEqual([{
      state: "FENCED", unit: "runx-ssh@one.service", grant_id: "grant-a",
    }]);
    expect(x.terminateUnit).toHaveBeenCalledExactlyOnceWith("runx-ssh@one.service");
    expect(x.active.has("runx-ssh@one.service")).toBe(false);
    expect(x.active.has("runx-ssh@two.service")).toBe(true);
    expect(x.fencer.knownUnitCount()).toBe(1);
  });
  it("sweeps stale epoch, CP outage and owner revocation without collateral units", async () => {
    const x = rig();
    const b = x.grants.get("grant-b");
    if (!b) throw Error("missing grant B");
    await x.fencer.bind(grant, session("one"));
    await x.fencer.bind(b, session("two"));
    x.grants.set("grant-a", { ...grant, state: "REVOKED", revision: 2 });
    expect((await x.fencer.sweep()).map(x => x.unit)).toEqual(["runx-ssh@one.service"]);
    expect(x.active.has("runx-ssh@two.service")).toBe(true);
    x.readGrant.mockRejectedValueOnce(new Error("CP offline"));
    expect((await x.fencer.sweep()).map(x => x.unit)).toEqual(["runx-ssh@two.service"]);
    expect(x.active.size).toBe(0);
  });
  it("refuses unverified or duplicate cross-Grant unit binding", async () => {
    const x = rig();
    const b = x.grants.get("grant-b");
    if (!b) throw Error("missing grant B");
    expect((await x.fencer.bind(grant, {
      unit: "runx-ssh@one.service",
      cgroup: "/system.slice/runx-ssh@two.service",
      invocation_id: "a".repeat(32),
    })).state).toBe("DENIED");
    expect((await x.fencer.bind(grant, session("one"))).state).toBe("BOUND");
    expect((await x.fencer.bind(b, session("one"))).state).toBe("DENIED");
    expect(x.fencer.knownUnitCount()).toBe(1);
    expect(x.terminateUnit).not.toHaveBeenCalled();
  });
  it("never kills a reused systemd unit whose InvocationID changed", async () => {
    const x = rig();
    expect((await x.fencer.bind(grant, session("one"))).state).toBe("BOUND");
    x.attestUnit.mockResolvedValueOnce(false);
    const outcome = await x.fencer.fenceGrant("grant-a");
    expect(outcome).toMatchObject([{ state: "UNKNOWN",
      reason: "bound OS invocation lost or replaced; cannot terminate safely" }]);
    expect(x.terminateUnit).not.toHaveBeenCalled();
    expect(x.active.has("runx-ssh@one.service")).toBe(true);
    expect(x.fencer.knownUnitCount()).toBe(1);
  });
  it("fails closed on CP owner drift during bind; unknown termination is NOT success", async () => {
    const x = rig();
    x.isStillAdmitted.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await x.fencer.bind(grant, session("one"))).state).toBe("DENIED");
    expect(x.fencer.knownUnitCount()).toBe(0);
    x.isStillAdmitted.mockResolvedValue(true);
    expect((await x.fencer.bind(grant, session("one"))).state).toBe("BOUND");
    x.terminateUnit.mockResolvedValueOnce("UNKNOWN");
    expect(await x.fencer.fenceGrant("grant-a")).toMatchObject([{
      state: "UNKNOWN", reason: "OS session termination unconfirmed",
    }]);
    expect(x.fencer.knownUnitCount()).toBe(1);
  });
});

describe("bind/revoke linearization (T07 R5)", () => {
  async function until(cond: () => boolean, ms = 2000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error("linearization condition not reached");
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  function linearRig() {
    const active = new Set(["runx-ssh@one.service"]);
    const store = new Map<string, V06SshAccessGrant>([["grant-a", { ...grant }]]);
    let readCalls = 0;
    let attestCalls = 0;
    let releaseParked: (() => void) | null = null;
    const parkedAt = { read: -1, attest: -1 };
    const fencer = createV06SshSessionFencer({
      readGrant: async (id: string) => {
        readCalls += 1;
        if (readCalls === parkedAt.read) {
          await new Promise<void>((r) => { releaseParked = r; });
        }
        return store.get(id) ?? null;
      },
      isStillAdmitted: async () => true,
      attestUnit: async (s: { unit: string }) => {
        attestCalls += 1;
        if (attestCalls === parkedAt.attest) {
          await new Promise<void>((r) => { releaseParked = r; });
        }
        return active.has(s.unit);
      },
      unitAlive: async (u: string) => active.has(u),
      terminateUnit: async (u: string) =>
        active.delete(u) ? "TERMINATED" as const : "ALREADY_GONE" as const,
      now: () => now,
    });
    return {
      active, store, fencer,
      get readCalls() { return readCalls; },
      get attestCalls() { return attestCalls; },
      parkRead(n: number) { parkedAt.read = n; },
      parkAttest(n: number) { parkedAt.attest = n; },
      release() { releaseParked?.(); },
    };
  }

  it("revoke committing after the binding lands but before the post-set check fences the unit, and the bind is denied", async () => {
    const x = linearRig();
    // Park the bind's POST-SET readGrant (the 3rd read): by then the
    // binding is already recorded, but the grant has not been re-proven.
    x.parkRead(3);
    const bound = x.fencer.bind(grant, session("one"));
    await until(() => x.readCalls >= 3);
    // The revoke commits NOW: it sees the landed binding and fences it.
    x.store.set("grant-a", { ...grant, state: "REVOKED", revision: 2 });
    const fenced = await x.fencer.fenceGrant("grant-a");
    expect(fenced).toMatchObject([{
      state: "FENCED", unit: "runx-ssh@one.service", grant_id: "grant-a",
    }]);
    expect(x.active.has("runx-ssh@one.service")).toBe(false);
    // Let the parked post-set check observe the revoked store: the bind
    // must take its own binding back and deny (no keyline for a revoked
    // grant). Without the post-set check this bind returned BOUND.
    x.release();
    expect(await bound).toMatchObject({ state: "DENIED" });
    expect(x.fencer.knownUnitCount()).toBe(0);
  });

  it("a revoke that lands before the set observes no binding; the post-set check still denies the bind", async () => {
    const x = linearRig();
    // Park the SECOND pre-set readGrant: no binding exists yet, so the
    // revoke legitimately observes nothing (ALREADY_GONE) and must still
    // win the race.
    x.parkRead(2);
    const bound = x.fencer.bind(grant, session("one"));
    await until(() => x.readCalls >= 2);
    x.store.set("grant-a", { ...grant, state: "REVOKED", revision: 2 });
    expect(await x.fencer.fenceGrant("grant-a")).toEqual([]); // nothing bound yet
    x.release();
    expect(await bound).toMatchObject({ state: "DENIED" });
    expect(x.fencer.knownUnitCount()).toBe(0);
    expect(x.active.size).toBe(1); // nothing was ever terminated
  });

  it("two concurrent binds of different grants for one unit: exactly one wins, never last-writer-wins", async () => {
    const x = linearRig();
    const other: V06SshAccessGrant = {
      ...grant, grant_id: "grant-b", client_gateway_key_fingerprint: fp("d"),
    };
    x.store.set("grant-b", other);
    // Park BOTH binds at their first OS attest: both legitimately pass the
    // pre-await existing check while the map is still empty.
    x.parkAttest(1);
    x.parkAttest(2);
    const first = x.fencer.bind(grant, session("one"));
    const second = x.fencer.bind(other, session("one"));
    await until(() => x.attestCalls >= 2);
    x.release();
    const [a, b] = await Promise.all([first, second]);
    expect([a.state, b.state].sort()).toEqual(["BOUND", "DENIED"]);
    expect(x.fencer.knownUnitCount()).toBe(1);
    // The first linearized bind (grant-a) owns the unit: fencing grant-b
    // finds nothing, fencing grant-a kills exactly it.
    expect(await x.fencer.fenceGrant("grant-b")).toEqual([]);
    expect((await x.fencer.fenceGrant("grant-a"))[0])
      .toMatchObject({ state: "FENCED", unit: "runx-ssh@one.service" });
    expect(x.active.size).toBe(0);
  });

  it("a revoke committing after the post-set check still sees the binding and fences it", async () => {
    const x = linearRig();
    expect(await x.fencer.bind(grant, session("one"))).toMatchObject({ state: "BOUND" });
    x.store.set("grant-a", { ...grant, state: "REVOKED", revision: 2 });
    expect((await x.fencer.fenceGrant("grant-a"))[0]).toMatchObject({ state: "FENCED" });
    expect(x.active.size).toBe(0);
    expect(x.fencer.knownUnitCount()).toBe(0);
  });
});

describe("SSH S3 sweep freshness economics (T07 #539 re-derivation)", () => {
  it("performs exactly ONE fresh CP read per bound unit per sweep and preserves verdicts", async () => {
    const x = rig();
    const b = x.grants.get("grant-b");
    if (!b) throw Error("missing grant B");
    await x.fencer.bind(grant, session("one"));
    await x.fencer.bind(b, session("two"));
    x.readGrant.mockClear();
    // Both grants healthy: both stay bound (reply correctness preserved).
    expect(await x.fencer.sweep()).toEqual([]);
    // Old behavior read each grant TWICE per sweep (direct read + the
    // re-read inside stillCurrent): 4 calls for 2 units.
    expect(x.readGrant).toHaveBeenCalledTimes(2);
    // A revoked grant is still fenced through the single-read checkpoint.
    x.grants.set("grant-a", { ...grant, state: "REVOKED", revision: 2 });
    expect((await x.fencer.sweep()).map(o => o.unit)).toEqual(["runx-ssh@one.service"]);
    expect(x.active.has("runx-ssh@two.service")).toBe(true);
  });

  it("bounds each sweep to the given batch and resumes the remainder on the next call", async () => {
    const x = rig();
    const b = x.grants.get("grant-b");
    if (!b) throw Error("missing grant B");
    x.grants.set("grant-c", { ...grant, grant_id: "grant-c", instance_id: "instance-c" });
    const c = x.grants.get("grant-c");
    if (!c) throw Error("missing grant C");
    x.active.add("runx-ssh@three.service");
    await x.fencer.bind(grant, session("one"));
    await x.fencer.bind(b, session("two"));
    await x.fencer.bind(c, session("three"));
    // Revoke all three so every sweep batch has fencing work.
    for (const id of ["grant-a", "grant-b", "grant-c"]) {
      const g = x.grants.get(id);
      if (g == null) throw Error("missing " + id);
      x.grants.set(id, { ...g, state: "REVOKED", revision: g.revision + 1 });
    }
    expect((await x.fencer.sweep(2)).map(o => o.grant_id).sort())
      .toEqual(["grant-a", "grant-b"]);
    expect(x.fencer.knownUnitCount()).toBe(1);
    expect(x.active.size).toBe(1);
    expect((await x.fencer.sweep(2)).map(o => o.grant_id)).toEqual(["grant-c"]);
    expect(x.fencer.knownUnitCount()).toBe(0);
    expect(x.active.size).toBe(0);
  });
});

describe("bounded independent SSH sweep watchdog", () => {
  function manualScheduler() {
    const pending: Array<{ fn: () => void | Promise<void>; ms: number }> = [];
    return {
      pending,
      schedule(fn: () => void | Promise<void>, ms: number): unknown {
        const entry = { fn, ms };
        pending.push(entry);
        return entry;
      },
      cancel(handle: unknown): void {
        const i = pending.indexOf(handle as { fn: () => void | Promise<void>; ms: number });
        if (i >= 0) pending.splice(i, 1);
      },
      async fire(): Promise<void> {
        const next = pending.shift();
        if (next == null) throw Error("nothing scheduled");
        await next.fn();
      },
    };
  }
  it("sweeps on a fixed interval with the bounded batch and keeps running across CP outages", async () => {
    const x = rig();
    const b = x.grants.get("grant-b");
    if (!b) throw Error("missing grant B");
    await x.fencer.bind(grant, session("one"));
    await x.fencer.bind(b, session("two"));
    const sched = manualScheduler();
    const ticks: V06SshSweepTickEvent[] = [];
    const wd = startV06SshSweepWatchdog({
      fencer: x.fencer, intervalMs: 5000, batchLimit: 8,
      onTick: (e) => ticks.push(e), schedule: sched.schedule, cancel: sched.cancel,
    });
    try {
      expect(wd.running()).toBe(true);
      expect(wd.ticks()).toBe(0);
      expect(sched.pending).toHaveLength(1);
      expect(sched.pending[0]?.ms).toBe(5000);
      // First tick: CP outage must NOT stop the watchdog; the session whose
      // read fails is fenced (fail closed), the healthy one stays.
      x.readGrant.mockRejectedValueOnce(new Error("CP offline"));
      await sched.fire();
      expect(wd.ticks()).toBe(1);
      expect(wd.running()).toBe(true);
      expect(sched.pending).toHaveLength(1);
      expect(x.active.has("runx-ssh@one.service")).toBe(false);
      expect(x.active.has("runx-ssh@two.service")).toBe(true);
      // Second tick: healthy unit survives (fresh checks, no collateral kill).
      await sched.fire();
      expect(wd.ticks()).toBe(2);
      expect(x.active.has("runx-ssh@two.service")).toBe(true);
      expect(ticks.filter(t => t.state === "SWEPT")).toHaveLength(2);
    } finally { await wd.stop(); }
    expect(wd.running()).toBe(false);
    expect(sched.pending).toHaveLength(0);
  });
  it("survives sweep errors, clamps interval and batch, and never runs after stop()", async () => {
    const sched = manualScheduler();
    const sweeps = vi.fn(async () => { throw new Error("sweeper exploded"); });
    const ticks: V06SshSweepTickEvent[] = [];
    const wd = startV06SshSweepWatchdog({
      fencer: { sweep: sweeps, knownUnitCount: () => 0 },
      intervalMs: 0, batchLimit: 100000,
      onTick: (e) => ticks.push(e), schedule: sched.schedule, cancel: sched.cancel,
    });
    try {
      expect(sched.pending[0]?.ms).toBeGreaterThanOrEqual(200);
      await sched.fire();
      expect(wd.running()).toBe(true);
      expect(wd.ticks()).toBe(1);
      expect(ticks[0]).toMatchObject({ state: "ERROR" });
      expect(sched.pending).toHaveLength(1);
    } finally { await wd.stop(); }
    expect(wd.running()).toBe(false);
    // Bounded batch actually reaches the sweeper (clamped to <= 256).
    const bounded = manualScheduler();
    const seen: Array<number | undefined> = [];
    const wd2 = startV06SshSweepWatchdog({
      fencer: { sweep: async (limit) => { seen.push(limit); return []; }, knownUnitCount: () => 0 },
      batchLimit: 100000, schedule: bounded.schedule, cancel: bounded.cancel,
    });
    try {
      await bounded.fire();
      expect(seen[0]).toBeLessThanOrEqual(256);
      expect(seen[0]).toBeGreaterThanOrEqual(1);
    } finally { await wd2.stop(); }
    const late = manualScheduler();
    const wd3 = startV06SshSweepWatchdog({
      fencer: { sweep: sweeps, knownUnitCount: () => 0 },
      schedule: late.schedule, cancel: late.cancel,
    });
    await wd3.stop();
    expect(late.pending).toHaveLength(0);
  });
});
