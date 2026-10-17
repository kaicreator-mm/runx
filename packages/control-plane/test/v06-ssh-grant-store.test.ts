import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteStore } from "../src/store/sqlite.ts";

const gatewayFingerprint = "SHA256:" + "a".repeat(43);
const clientFingerprint = "SHA256:" + "b".repeat(43);
const hostFingerprint = "SHA256:" + "c".repeat(43);
const grant = {
  grant_id: "grant-a", effective_tenant: "tenant-a",
  deployment_id: "deployment-a", principal_ref: "user-a",
  instance_id: "instance-a", owner_id: "owner-a",
  generation: 2, lease_id: "lease-a", epoch: 4,
  agent_incarnation_id: "inc-a", gateway_id: "gateway-a",
  gateway_key_fingerprint: gatewayFingerprint,
  client_gateway_key_fingerprint: clientFingerprint,
  target_private_ip: "10.20.0.15", target_ssh_port: 22 as const,
  target_host_key_fingerprint: hostFingerprint,
  issued_at: "2026-10-17T12:00:00Z",
  expires_at: "2026-10-17T12:05:00Z",
  state: "ACTIVE" as const, revision: 1,
};
const selector = {
  gateway_id: "gateway-a", client_gateway_key_fingerprint: clientFingerprint,
};

describe("S1 durable Gateway SSH grant CAS", () => {
  it("persists exact active grant and permits only identical creation replay", () => {
    const store = new SqliteStore(":memory:");
    try {
      expect(store.getV06SshAccessGrant("grant-a")).toBeUndefined();
      expect(store.createV06SshAccessGrant(grant)).toEqual(grant);
      expect(store.createV06SshAccessGrant(grant)).toEqual(grant);
      expect(store.getActiveV06SshAccessGrantByGatewayKey(selector)).toEqual(grant);
      expect(() => store.createV06SshAccessGrant({
        ...grant, grant_id: "grant-b", instance_id: "instance-b",
      })).toThrow();
      expect(store.getV06SshAccessGrant("grant-b")).toBeUndefined();
      expect(() => store.createV06SshAccessGrant({
        ...grant, instance_id: "instance-b",
      })).toThrow();
    } finally { store.close(); }
  });

  it("revocation is CAS-fenced, frees key and cannot replay to reopen", () => {
    const store = new SqliteStore(":memory:");
    try {
      store.createV06SshAccessGrant(grant);
      expect(store.transitionV06SshAccessGrant({
        grant_id: "grant-a", expected_revision: 1,
        terminal_state: "REVOKED", updated_at: "2026-10-17T12:02:00Z",
      })).toEqual({ ...grant, state: "REVOKED", revision: 2 });
      expect(store.getActiveV06SshAccessGrantByGatewayKey(selector)).toBeUndefined();
      expect(() => store.transitionV06SshAccessGrant({
        grant_id: "grant-a", expected_revision: 1,
        terminal_state: "EXPIRED", updated_at: "2026-10-17T12:03:00Z",
      })).toThrow();
      expect(() => store.createV06SshAccessGrant(grant)).toThrow();
      const second = {
        ...grant, grant_id: "grant-b", instance_id: "instance-b",
      };
      expect(store.createV06SshAccessGrant(second)).toEqual(second);
      expect(store.getActiveV06SshAccessGrantByGatewayKey(selector)).toEqual(second);
    } finally { store.close(); }
  });

  it("preserves grants across independent SQLite reopen with one active key", () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-ssh-grant-"));
    const path = join(dir, "store.sqlite");
    try {
      const first = new SqliteStore(path);
      try { first.createV06SshAccessGrant(grant); }
      finally { first.close(); }
      const reopened = new SqliteStore(path);
      try {
        expect(reopened.getActiveV06SshAccessGrantByGatewayKey(selector)).toEqual(grant);
        expect(() => reopened.createV06SshAccessGrant({
          ...grant, grant_id: "grant-b",
        })).toThrow();
      } finally { reopened.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("fails closed for malformed keys, non-private target and non-active creation", () => {
    const store = new SqliteStore(":memory:");
    try {
      for (const invalid of [
        { target_private_ip: "8.8.8.8" },
        { target_ssh_port: 2222 },
        { state: "REVOKED" },
        { revision: 2 },
        { private_key: "not allowed" },
      ]) {
        expect(() => store.createV06SshAccessGrant({
          ...grant, ...invalid,
        } as never)).toThrow();
      }
      expect(store.getV06SshAccessGrant("grant-a")).toBeUndefined();
    } finally { store.close(); }
  });
});
