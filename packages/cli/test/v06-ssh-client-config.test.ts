import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { renderV06SshClientProfile } from "../src/v06-ssh-client-config.ts";

function hostKey(byte: number) {
  const name = Buffer.from("ssh-ed25519");
  const publicBlob = Buffer.alloc(32, byte);
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, name.length]), name,
    Buffer.from([0, 0, 0, publicBlob.length]), publicBlob,
  ]);
  return {
    key: "ssh-ed25519 " + blob.toString("base64"),
    fingerprint: "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, ""),
  };
}
const gw = hostKey(1), instance = hostKey(2);
const grant = {
  grant_id: "grant-a", effective_tenant: "tenant-a",
  deployment_id: "deployment-a", principal_ref: "user-a",
  instance_id: "instance-a", owner_id: "owner-a", generation: 2,
  lease_id: "lease-a", epoch: 4, agent_incarnation_id: "inc-a",
  gateway_id: "gateway-a", gateway_key_fingerprint: gw.fingerprint,
  client_gateway_key_fingerprint: hostKey(3).fingerprint,
  target_private_ip: "10.20.0.15", target_ssh_port: 22,
  target_host_key_fingerprint: instance.fingerprint,
  issued_at: "2026-10-17T12:00:00Z",
  expires_at: "2026-10-17T12:05:00Z",
  state: "ACTIVE", revision: 1,
};
const input = {
  grant, now: "2026-10-17T12:01:00Z",
  gatewayHostname: "gateway.example.com",
  gatewayUsername: "runx-access", instanceUsername: "ubuntu",
  gatewayIdentityFile: "~/.ssh/runx-gateway-key",
  instanceIdentityFile: "~/.ssh/instance-key",
  knownHostsFile: "~/.ssh/runx-known_hosts",
  gatewayHostPublicKey: gw.key, instanceHostPublicKey: instance.key,
};

describe("SSH S2 standard client ProxyJump config with pinned known_hosts", () => {
  it("renders two independently pinned SSH hops without embedding secrets", () => {
    const result = renderV06SshClientProfile(input);
    expect(result.sshHost).toBe("runx-instance-instance-a");
    expect(result.config).toContain("  ProxyJump runx-gw-gateway-a");
    expect(result.config).toContain("  HostName 10.20.0.15");
    expect(result.config).toContain("  HostName gateway.example.com");
    expect(result.config.match(/StrictHostKeyChecking yes/g)).toHaveLength(2);
    expect(result.config).not.toMatch(/StrictHostKeyChecking no|ProxyCommand|PasswordAuthentication yes/);
    expect(result.knownHosts).toContain("runx-gw-gateway-a " + gw.key);
    expect(result.knownHosts).toContain("runx-instance-instance-a " + instance.key);
    expect(result.knownHosts).not.toContain("PRIVATE KEY");
  });
  it("rejects host-key mismatch or malformed untrusted SSH key bytes", () => {
    for (const change of [
      { gatewayHostPublicKey: instance.key },
      { instanceHostPublicKey: gw.key },
      { instanceHostPublicKey: "ssh-ed25519 notakey" },
      { instanceHostPublicKey: "ssh-rsa " + hostKey(4).key.split(" ")[1] },
    ]) {
      expect(() => renderV06SshClientProfile({ ...input, ...change })).toThrow();
    }
  });
  it("blocks config injection in hostname, user, path and logical aliases", () => {
    for (const change of [
      { gatewayHostname: "gw\nProxyCommand evil" },
      { gatewayUsername: "user\nPermitLocalCommand yes" },
      { instanceUsername: "user other" },
      { knownHostsFile: "~/.ssh/../evil" },
      { instanceIdentityFile: "~/.ssh/key\nIdentityFile /tmp/foo" },
      { grant: { ...grant, instance_id: "app\nProxyJump bad" } },
    ]) {
      expect(() => renderV06SshClientProfile({ ...input, ...change })).toThrow();
    }
  });
  it("never generates access material from expired/revoked public grants", () => {
    for (const change of [
      { state: "REVOKED" }, { state: "EXPIRED" },
      { target_private_ip: "8.8.8.8" }, { target_ssh_port: 80 },
      { expires_at: "2026-10-17T13:00:00Z" },
    ]) {
      expect(() => renderV06SshClientProfile({
        ...input, grant: { ...grant, ...change },
      })).toThrow();
    }
    expect(() => renderV06SshClientProfile({ ...input, now: grant.expires_at })).toThrow();
  });
});
