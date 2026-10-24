import { describe, expect, it, vi } from "vitest";
import type { V06SshAccessGrant } from "@ecf/contracts";
import {
  createV06SshSessionFencer, parseV06SshdCgroup, parseV06SystemdSshUnit,
} from "../src/v06-ssh-session-fencing.ts";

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
  it("reads a grant once at bind and once per sweep tick, preserving live owner checks", async () => {
    const x = rig();
    expect((await x.fencer.bind(grant, session("one"))).state).toBe("BOUND");
    expect(x.readGrant).toHaveBeenCalledTimes(1);
    expect(x.isStillAdmitted).toHaveBeenCalledTimes(1);
    expect(await x.fencer.sweep()).toEqual([]);
    expect(x.readGrant).toHaveBeenCalledTimes(2);
    expect(x.isStillAdmitted).toHaveBeenCalledTimes(2);
    x.grants.set("grant-a", { ...grant, revision: 2, state: "REVOKED" });
    expect((await x.fencer.sweep()).map(outcome => outcome.state)).toEqual(["FENCED"]);
    expect(x.readGrant).toHaveBeenCalledTimes(3);
  });

  it("final CP revision read fences a revoke racing asynchronous owner check", async () => {
    const x = rig();
    x.isStillAdmitted.mockImplementationOnce(async () => {
      x.grants.set("grant-a", { ...grant, revision: 2, state: "REVOKED" });
      return true;
    });
    expect((await x.fencer.bind(grant, session("one"))).state).toBe("DENIED");
    expect(x.readGrant).toHaveBeenCalledOnce();
    expect(x.fencer.knownUnitCount()).toBe(0);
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
    x.isStillAdmitted.mockResolvedValueOnce(false);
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
