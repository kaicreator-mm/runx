import { describe, expect, it, vi } from "vitest";
import type { V06SshAccessGrant } from "@ecf/contracts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { createV06SshGrantService } from "../src/v06-ssh-grant-service.ts";

const fp = (x: string) => "SHA256:" + x.repeat(43);
const target = {
  instance_id: "instance-a", owner_id: "owner-a",
  generation: 2, lease_id: "lease-a", epoch: 4,
  agent_incarnation_id: "inc-a", target_private_ip: "10.20.0.15",
  target_ssh_port: 22 as const, target_host_key_fingerprint: fp("c"),
  public_ip: false as const,
};
const principal = {
  principal_id: "user-a", role: "operator" as const,
  authenticated_principal_tenant: "tenant-a",
  signed_assertion_tenant: "tenant-a",
  deployment_id: "deployment-a", request_id: "request-a",
};
const input = { instance_id: "instance-a", client_gateway_key_fingerprint: fp("b") };

function rig(fence?: (grant: V06SshAccessGrant) =>
  Promise<"FENCED" | "ALREADY_GONE" | "UNKNOWN">) {
  const store = new SqliteStore(":memory:");
  let current = target;
  let calls = 0;
  let fail = false;
  let canAccess = true;
  let approvedKey = true;
  let isCurrent = true;
  let clock = "2026-10-17T12:01:00Z";
  const reader = {
    readTarget: vi.fn(async () => {
      calls++;
      if (fail) return { available: false as const, reason: "CP_UNAVAILABLE" as const };
      return { available: true as const, target: current };
    }),
  };
  const acl = vi.fn(async () => canAccess);
  const keyApproved = vi.fn(async () => approvedKey);
  const present = vi.fn(async () => isCurrent);
  let id = 0;
  const service = createV06SshGrantService({
    deployment: { tenant: "tenant-a", deployment_id: "deployment-a" },
    gateway: { id: "gateway-a", host_key_fingerprint: fp("a") },
    store, reader, canAccessInstance: acl,
    isClientGatewayKeyApproved: keyApproved, isPrincipalCurrent: present,
    now: () => clock,
    newGrantId: () => "grant-" + ++id,
    ...(fence == null ? {} : { fenceRevokedGrant: fence }),
  });
  return { store, service, reader, acl, keyApproved, present, get calls() { return calls; },
    setCurrent(next: typeof target) { current = next; },
    setDown(value: boolean) { fail = value; },
    setAccess(value: boolean) { canAccess = value; },
    setKeyApproved(value: boolean) { approvedKey = value; },
    setPrincipalCurrent(value: boolean) { isCurrent = value; },
    setNow(value: string) { clock = value; },
    close() { store.close(); },
  };
}

describe("SSH S1 CP Grant issuer and Gateway currentness", () => {
  it("only issues a per-instance Grant after verified tenant, ACL and fresh target", async () => {
    const x = rig();
    try {
      const issued = await x.service.issue(principal, input);
      expect(issued.state).toBe("ISSUED");
      if (issued.state !== "ISSUED") throw new Error("not issued");
      expect(issued.grant).toMatchObject({
        grant_id: "grant-1", effective_tenant: "tenant-a",
        principal_ref: "user-a", instance_id: "instance-a",
        target_private_ip: "10.20.0.15", target_ssh_port: 22, epoch: 4,
      });
      expect(x.calls).toBe(2);
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("ADMITTED");
      expect(x.acl).toHaveBeenCalledOnce();
      expect(x.present).toHaveBeenCalledOnce();
      expect((await x.service.issue(principal, input)).state).toBe("DENIED");
      expect((await x.service.admitGatewayKey(fp("d"))).state).toBe("DENIED");
    } finally { x.close(); }
  });

  it("refuses viewer, missing assertion, wrong tenant and wrong deployment BEFORE target read", async () => {
    for (const edit of [
      { role: "viewer" as const },
      { signed_assertion_tenant: null },
      { authenticated_principal_tenant: "foreign" },
      { deployment_id: "foreign" },
    ]) {
      const x = rig();
      try {
        expect((await x.service.issue({ ...principal, ...edit }, input)).state).toBe("DENIED");
        expect(x.calls).toBe(0);
      } finally { x.close(); }
    }
  });

  it("requires an approved user-bound client Gateway key before reading any instance", async () => {
    const x = rig();
    try {
      x.setKeyApproved(false);
      expect((await x.service.issue(principal, input)).state).toBe("DENIED");
      expect(x.calls).toBe(0);
      expect(x.keyApproved).toHaveBeenCalledExactlyOnceWith({
        principal_ref: "user-a", effective_tenant: "tenant-a",
        deployment_id: "deployment-a", client_gateway_key_fingerprint: fp("b"),
      });
      x.keyApproved.mockRejectedValueOnce(new Error("credential registry unavailable"));
      expect((await x.service.issue(principal, input)).state).toBe("UNAVAILABLE");
      expect(x.calls).toBe(0);
    } finally { x.close(); }
  });
  it("requires the explicit trusted instance ACL; CP unavailable never issues", async () => {
    const x = rig();
    try {
      x.setAccess(false);
      expect((await x.service.issue(principal, input)).state).toBe("DENIED");
      x.setAccess(true);
      x.setDown(true);
      expect((await x.service.issue(principal, input)).state).toBe("UNAVAILABLE");
      expect(x.store.getActiveV06SshAccessGrantByGatewayKey({
        gateway_id: "gateway-a", client_gateway_key_fingerprint: fp("b"),
      })).toBeUndefined();
    } finally { x.close(); }
  });

  it("revokes the new grant if owner epoch changes between precheck and postcheck", async () => {
    const x = rig();
    try {
      x.reader.readTarget.mockImplementationOnce(async () =>
        ({ available: true as const, target }));
      x.reader.readTarget.mockImplementationOnce(async () =>
        ({ available: true as const, target: { ...target, epoch: 5 } }));
      expect((await x.service.issue(principal, input)).state).toBe("UNAVAILABLE");
      expect(x.store.getV06SshAccessGrant("grant-1")?.state).toBe("REVOKED");
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("DENIED");
    } finally { x.close(); }
  });

  it("revalidates owner, principal right and CP health on every Gateway admission", async () => {
    const x = rig();
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      x.setPrincipalCurrent(false);
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("DENIED");
      x.setPrincipalCurrent(true);
      x.setCurrent({ ...target, owner_id: "owner-b" });
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("DENIED");
      x.setDown(true);
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("UNAVAILABLE");
    } finally { x.close(); }
  });

  it("denies new Gateway admission after previously approved client SSH key is withdrawn", async () => {
    const x = rig();
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      x.setKeyApproved(false);
      expect(await x.service.admitGatewayKey(fp("b"))).toEqual({
        state: "DENIED", reason: "Gateway key approval withdrawn",
      });
      // Durable Grant remains ACTIVE, but a revoked delegated key never gets
      // a new OpenSSH AuthorizedKeysCommand line until explicitly reapproved.
      expect(x.store.getV06SshAccessGrant("grant-1")?.state).toBe("ACTIVE");
      x.setKeyApproved(true);
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("ADMITTED");
    } finally { x.close(); }
  });

  it("fails closed when client-key registry is unavailable or Grant revokes during key lookup", async () => {
    const x = rig();
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      x.keyApproved.mockRejectedValueOnce(new Error("secret registry outage"));
      expect(await x.service.admitGatewayKey(fp("b"))).toEqual({
        state: "UNAVAILABLE", reason: "Gateway key approval unavailable",
      });
      x.keyApproved.mockImplementationOnce(async () => {
        x.store.transitionV06SshAccessGrant({
          grant_id: "grant-1", expected_revision: 1,
          terminal_state: "REVOKED", updated_at: "2026-10-17T12:02:00Z",
        });
        return true;
      });
      expect(await x.service.admitGatewayKey(fp("b"))).toEqual({
        state: "DENIED", reason: "grant revoked during admission",
      });
    } finally { x.close(); }
  });

  it("denies a grant revoked while asynchronous principal-currentness is checked", async () => {
    const x = rig();
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      x.present.mockImplementationOnce(async () => {
        x.store.transitionV06SshAccessGrant({
          grant_id: "grant-1", expected_revision: 1,
          terminal_state: "REVOKED", updated_at: "2026-10-17T12:02:00Z",
        });
        return true;
      });
      expect((await x.service.admitGatewayKey(fp("b")))).toEqual({
        state: "DENIED", reason: "grant revoked during admission",
      });
    } finally { x.close(); }
  });

  it("returns only the caller-owned CURRENT grant after live CP/Lease/key checks", async () => {
    const x = rig();
    try {
      const issued = await x.service.issue(principal, input);
      expect(issued.state).toBe("ISSUED");
      if (issued.state !== "ISSUED") throw Error("not issued");
      expect(await x.service.currentGrant(principal, issued.grant.grant_id))
        .toEqual({ state: "CURRENT", grant: issued.grant });
      expect(x.present).toHaveBeenCalled();
      expect(x.keyApproved).toHaveBeenCalled();
    } finally { x.close(); }
  });

  it("never returns foreign principal, missing signed assertion or unknown grant", async () => {
    const x = rig();
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      const before = x.calls;
      for (const p of [
        { ...principal, principal_id: "other" },
        { ...principal, role: "admin" as const, principal_id: "other" },
        { ...principal, signed_assertion_tenant: null },
        { ...principal, authenticated_principal_tenant: "another-tenant" },
        { ...principal, deployment_id: "other-deployment" },
      ]) {
        expect((await x.service.currentGrant(p, "grant-1")).state).toBe("DENIED");
      }
      expect((await x.service.currentGrant(principal, "missing-grant")).state).toBe("DENIED");
      expect(x.calls).toBe(before);
    } finally { x.close(); }
  });

  it("refuses stale owner, revoked key, CP outage and revoked durable Grant", async () => {
    const x = rig();
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      x.setCurrent({ ...target, epoch: 5 });
      expect((await x.service.currentGrant(principal, "grant-1")).state).toBe("DENIED");
      x.setCurrent(target);
      x.setKeyApproved(false);
      expect((await x.service.currentGrant(principal, "grant-1")).state).toBe("DENIED");
      x.setKeyApproved(true);
      x.setDown(true);
      expect((await x.service.currentGrant(principal, "grant-1")).state).toBe("UNAVAILABLE");
      x.setDown(false);
      expect((await x.service.revoke(principal, "grant-1")).state).toBe("REVOKED");
      expect((await x.service.currentGrant(principal, "grant-1")).state).toBe("DENIED");
    } finally { x.close(); }
  });

  it("rechecks terminal CAS after a concurrent revoke during key policy await", async () => {
    const x = rig();
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      x.keyApproved.mockImplementationOnce(async () => {
        x.store.transitionV06SshAccessGrant({
          grant_id: "grant-1", expected_revision: 1,
          terminal_state: "REVOKED", updated_at: "2026-10-17T12:02:00Z",
        });
        return true;
      });
      expect(await x.service.currentGrant(principal, "grant-1"))
        .toEqual({ state: "DENIED", reason: "Grant changed during currentness read" });
    } finally { x.close(); }
  });

  it("only bound principal or verified admin can revoke; revoked cannot be admitted", async () => {
    const x = rig();
    try {
      const issued = await x.service.issue(principal, input);
      expect(issued.state).toBe("ISSUED");
      expect((await x.service.revoke({ ...principal, principal_id: "other" }, "grant-1")).state)
        .toBe("DENIED");
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("ADMITTED");
      expect((await x.service.revoke(principal, "grant-1")).state).toBe("REVOKED");
      expect((await x.service.revoke(principal, "grant-1")).state).toBe("REVOKED");
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("DENIED");
    } finally { x.close(); }
  });
});

describe("SSH grant expiry frees the unique ACTIVE Gateway-key slot", () => {
  it("retires a lapsed ACTIVE grant as EXPIRED and re-issues for the same key", async () => {
    const x = rig();
    try {
      const first = await x.service.issue(principal, input);
      expect(first.state).toBe("ISSUED");
      // Still inside the 5-minute window: the live grant keeps the slot.
      x.setNow("2026-10-17T12:05:59Z");
      expect((await x.service.issue(principal, input)).state).toBe("DENIED");
      expect(x.store.getV06SshAccessGrant("grant-1")?.state).toBe("ACTIVE");
      // Exactly at expires_at the old grant is lapsed and must not lock the key.
      x.setNow("2026-10-17T12:06:00Z");
      const second = await x.service.issue(principal, input);
      expect(second.state).toBe("ISSUED");
      if (second.state !== "ISSUED") throw new Error("not issued");
      expect(second.grant.grant_id).not.toBe("grant-1");
      expect(x.store.getV06SshAccessGrant("grant-1")).toMatchObject({
        state: "EXPIRED", revision: 2,
      });
      expect(x.store.getActiveV06SshAccessGrantByGatewayKey({
        gateway_id: "gateway-a", client_gateway_key_fingerprint: fp("b"),
      })?.grant_id).toBe(second.grant.grant_id);
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("ADMITTED");
    } finally { x.close(); }
  });

  it("does not mask a Store read fault as a live-key conflict", async () => {
    const x = rig();
    try {
      const read = vi.spyOn(x.store, "getActiveV06SshAccessGrantByGatewayKey")
        .mockImplementationOnce(() => { throw new Error("invalid durable grant"); });
      expect(await x.service.issue(principal, input)).toMatchObject({ state: "UNAVAILABLE" });
      expect(read).toHaveBeenCalledOnce();
      expect(x.store.getV06SshAccessGrant("grant-1")).toBeUndefined();
    } finally { x.close(); }
  });

  it("does not expire anything when issuance is refused before the Store write", async () => {
    const x = rig();
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      x.setNow("2026-10-17T12:10:00Z");
      x.setAccess(false);
      expect((await x.service.issue(principal, input)).state).toBe("DENIED");
      expect(x.store.getV06SshAccessGrant("grant-1")?.state).toBe("ACTIVE");
    } finally { x.close(); }
  });
});

describe("SSH revoke fence callback (T07 #535 re-derivation)", () => {
  type FencePort = (grant: V06SshAccessGrant) =>
    Promise<"FENCED" | "ALREADY_GONE" | "UNKNOWN">;
  function fenceRig(fence?: FencePort) {
    const x = rig(fence);
    return x;
  }

  it("runs physical fencing only after the durable CAS revoke and reports the outcome", async () => {
    let storeStateAtFence: string | null = null;
    const fenced: string[] = [];
    const x = fenceRig(async (grant) => {
      fenced.push(grant.grant_id);
      storeStateAtFence = x.store.getV06SshAccessGrant("grant-1")?.state ?? null;
      return "FENCED";
    });
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      expect(await x.service.revoke(principal, "grant-1")).toEqual({
        state: "REVOKED", fence: "FENCED",
      });
      // CAS revoke precedes physical fencing: the durable row is already
      // terminal when the OS kill is attempted.
      expect(storeStateAtFence).toBe("REVOKED");
      expect(fenced).toEqual(["grant-1"]);
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("DENIED");
    } finally { x.close(); }
  });

  it("reports UNKNOWN truthfully when OS termination is unconfirmed or the callback fails", async () => {
    const x = fenceRig(async () => "UNKNOWN");
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      expect(await x.service.revoke(principal, "grant-1")).toEqual({
        state: "REVOKED", fence: "UNKNOWN",
        fence_reason: "physical session fencing unconfirmed",
      });
      // Durable intent stays REVOKED even though the physical fence is
      // unconfirmed; a same-key retry is the reattempt path.
      expect(x.store.getV06SshAccessGrant("grant-1")?.state).toBe("REVOKED");
      expect((await x.service.admitGatewayKey(fp("b"))).state).toBe("DENIED");
    } finally { x.close(); }
    const y = fenceRig(async () => {
      throw new Error("gateway IPC lost");
    });
    try {
      expect((await y.service.issue(principal, input)).state).toBe("ISSUED");
      expect(await y.service.revoke(principal, "grant-1")).toMatchObject({
        state: "REVOKED", fence: "UNKNOWN",
      });
    } finally { y.close(); }
  });

  it("reattempts physical fencing when a same-key retry revokes an already-revoked grant", async () => {
    let attempts = 0;
    const x = fenceRig(async () => {
      attempts += 1;
      return attempts === 1 ? "UNKNOWN" : "FENCED";
    });
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      expect(await x.service.revoke(principal, "grant-1"))
        .toMatchObject({ fence: "UNKNOWN" });
      const retry = await x.service.revoke(principal, "grant-1");
      expect(retry).toEqual({ state: "REVOKED", fence: "FENCED" });
      expect(attempts).toBe(2);
    } finally { x.close(); }
  });

  it("never fences a refused revocation and reports NOT_COMPOSED without a callback", async () => {
    let attempts = 0;
    const x = fenceRig(async () => { attempts += 1; return "FENCED"; });
    try {
      expect((await x.service.issue(principal, input)).state).toBe("ISSUED");
      expect((await x.service.revoke({ ...principal, principal_id: "other" }, "grant-1")).state)
        .toBe("DENIED");
      expect(attempts).toBe(0);
    } finally { x.close(); }
    const y = fenceRig();
    try {
      expect((await y.service.issue(principal, input)).state).toBe("ISSUED");
      // Old behavior (silent, unfenced revoke) is now visible and truthful.
      expect(await y.service.revoke(principal, "grant-1")).toEqual({
        state: "REVOKED", fence: "NOT_COMPOSED",
      });
    } finally { y.close(); }
  });
});
