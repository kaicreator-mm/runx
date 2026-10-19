import { describe, expect, it } from "vitest";
import {
  V06SshAccessGrantSchema, V06SshTargetSnapshotSchema,
  admitV06SshGrant, isV06PrivateSshTarget,
} from "../src/v06-ssh-access.ts";

const fp = "SHA256:" + "a".repeat(43);
const grant = {
  grant_id: "grant-1", effective_tenant: "tenant-a",
  deployment_id: "deployment-a", principal_ref: "user-a",
  instance_id: "instance-a", owner_id: "owner-a",
  generation: 2, lease_id: "lease-a", epoch: 4,
  agent_incarnation_id: "agent-a", gateway_id: "gateway-a",
  gateway_key_fingerprint: fp,
  client_gateway_key_fingerprint: "SHA256:" + "b".repeat(43),
  target_private_ip: "10.20.0.15", target_ssh_port: 22 as const,
  target_host_key_fingerprint: "SHA256:" + "c".repeat(43),
  issued_at: "2026-10-17T12:00:00Z",
  expires_at: "2026-10-17T12:05:00Z",
  state: "ACTIVE" as const, revision: 1,
};
const current = {
  instance_id: grant.instance_id, owner_id: grant.owner_id,
  generation: grant.generation, lease_id: grant.lease_id,
  epoch: grant.epoch, agent_incarnation_id: grant.agent_incarnation_id,
  target_private_ip: grant.target_private_ip, target_ssh_port: 22 as const,
  target_host_key_fingerprint: grant.target_host_key_fingerprint,
  public_ip: false as const,
};
const request = {
  grant, current, now: "2026-10-17T12:01:00Z",
  cp_currentness_available: true,
  authenticated_principal_ref: "user-a",
  effective_tenant: "tenant-a", deployment_id: "deployment-a",
  gateway_id: "gateway-a", gateway_key_fingerprint: fp,
  client_gateway_key_fingerprint: grant.client_gateway_key_fingerprint,
};

describe("SSH S1 strict Gateway Grant contract", () => {
  it("permits only the exact current CP-owned private instance", () => {
    expect(V06SshAccessGrantSchema.safeParse(grant).success).toBe(true);
    expect(V06SshTargetSnapshotSchema.safeParse(current).success).toBe(true);
    expect(admitV06SshGrant(request)).toEqual({
      admitted: true, instance_id: "instance-a", grant_id: "grant-1",
    });
  });
  it("denies foreign actor, tenant, deployment, gateway or key", () => {
    const edits = [
      { authenticated_principal_ref: "user-foreign" },
      { effective_tenant: "tenant-foreign" },
      { deployment_id: "foreign" },
      { gateway_id: "foreign" },
      { gateway_key_fingerprint: "SHA256:" + "d".repeat(43) },
      { client_gateway_key_fingerprint: "SHA256:" + "e".repeat(43) },
    ];
    for (const edit of edits) {
      expect(admitV06SshGrant({ ...request, ...edit })).toEqual({
        admitted: false, reason: "DENIED",
      });
    }
  });
  it("denies stale owner, lease, epoch, instance, backend and host identity", () => {
    const edits = [
      { owner_id: "owner-b" }, { generation: 3 },
      { lease_id: "lease-b" }, { epoch: 5 },
      { agent_incarnation_id: "agent-b" }, { instance_id: "instance-b" },
      { target_private_ip: "10.20.0.16" },
      { target_host_key_fingerprint: "SHA256:" + "d".repeat(43) },
    ];
    for (const edit of edits) {
      expect(admitV06SshGrant({
        ...request, current: { ...current, ...edit },
      })).toEqual({ admitted: false, reason: "STALE_TARGET" });
    }
  });
  it("requires live CP, active TTL and non-public current target", () => {
    expect(admitV06SshGrant({ ...request, cp_currentness_available: false }))
      .toEqual({ admitted: false, reason: "CP_UNAVAILABLE" });
    for (const g of [{ state: "REVOKED" }, { state: "EXPIRED" }]) {
      expect(admitV06SshGrant({ ...request, grant: { ...grant, ...g } }))
        .toMatchObject({ admitted: false });
    }
    expect(admitV06SshGrant({ ...request, now: grant.expires_at }))
      .toEqual({ admitted: false, reason: "DENIED" });
    expect(admitV06SshGrant({ ...request, current: { ...current, public_ip: true } }))
      .toEqual({ admitted: false, reason: "DENIED" });
  });
  it("rejects arbitrary TCP destinations, public IP, loopback and overlong grants", () => {
    for (const ip of ["8.8.8.8", "127.0.0.1", "0.0.0.0", "169.254.169.254", "::1", "10.0.0.999"]) {
      expect(isV06PrivateSshTarget(ip)).toBe(false);
      expect(V06SshTargetSnapshotSchema.safeParse({
        ...current, target_private_ip: ip,
      }).success).toBe(false);
    }
    expect(isV06PrivateSshTarget("172.16.2.3")).toBe(true);
    expect(isV06PrivateSshTarget("192.168.1.20")).toBe(true);
    expect(V06SshAccessGrantSchema.safeParse({
      ...grant, target_ssh_port: 2222,
    }).success).toBe(false);
    expect(V06SshAccessGrantSchema.safeParse({
      ...grant, expires_at: "2026-10-17T12:30:00Z",
    }).success).toBe(false);
    expect(V06SshAccessGrantSchema.safeParse({
      ...grant, private_key: "DO_NOT_ACCEPT",
    }).success).toBe(false);
  });
});
