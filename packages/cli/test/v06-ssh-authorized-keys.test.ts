import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createV06SshAuthorizedKeysAdapter, parseV06GatewayEd25519Key } from "../src/v06-ssh-authorized-keys.ts";
function key(byte: number) {
  const name = Buffer.from("ssh-ed25519");
  const pub = Buffer.alloc(32, byte);
  const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), name, Buffer.from([0, 0, 0, 32]), pub]);
  return {
    encoded: blob.toString("base64"),
    fingerprint: "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, ""),
  };
}
const sshKey = key(42);
const grant = {
  grant_id: "grant-a", effective_tenant: "tenant-a",
  deployment_id: "deployment-a", principal_ref: "user-a",
  instance_id: "instance-a", owner_id: "owner-a",
  generation: 2, lease_id: "lease-a", epoch: 4,
  agent_incarnation_id: "inc-a", gateway_id: "gateway-a",
  gateway_key_fingerprint: key(1).fingerprint,
  client_gateway_key_fingerprint: sshKey.fingerprint,
  target_private_ip: "10.20.0.15", target_ssh_port: 22 as const,
  target_host_key_fingerprint: key(2).fingerprint,
  issued_at: "2026-10-17T12:00:00Z",
  expires_at: "2026-10-17T12:05:00Z",
  state: "ACTIVE" as const, revision: 1,
};
function rig() {
  const admitGatewayKey = vi.fn(async (_fingerprint: string) =>
    ({ state: "ADMITTED" as const, grant }));
  const adapter = createV06SshAuthorizedKeysAdapter({
    gatewayAccount: "runx_access", now: () => "2026-10-17T12:01:00Z",
    admitGatewayKey,
  });
  return { adapter, admitGatewayKey };
}
const request = { requestedAccount: "runx_access", keyType: "ssh-ed25519", keyBlobBase64: sshKey.encoded };
describe("SSH S2 bounded OpenSSH keyline", () => {
  it("emits one bounded local forwarding authorization for the authenticating key", async () => {
    const x = rig();
    const result = await x.adapter.authorizedKeys(request);
    expect(result).toBe('restrict,port-forwarding,permitopen="10.20.0.15:22",expiry-time="20261017T120500Z" ssh-ed25519 ' + sshKey.encoded + "\n");
    expect(x.admitGatewayKey).toHaveBeenCalledExactlyOnceWith(sshKey.fingerprint);
  });
  it("rejects unknown accounts, malformed public keys, wrong key type before CP", async () => {
    const x = rig();
    for (const change of [
      { requestedAccount: "root" },
      { keyType: "ssh-rsa" },
      { keyBlobBase64: "AAAA" },
      { keyBlobBase64: sshKey.encoded + "\nAuthorizedKeysFile /tmp/evil" },
    ]) expect(await x.adapter.authorizedKeys({ ...request, ...change })).toBe("");
    expect(x.admitGatewayKey).not.toHaveBeenCalled();
    expect(parseV06GatewayEd25519Key("ssh-ed25519", sshKey.encoded)?.fingerprint).toBe(sshKey.fingerprint);
  });
  it("fails closed for expired/revoked/wrong-target keys and CP unavailable", async () => {
    for (const changes of [
      { state: "REVOKED" }, { target_private_ip: "8.8.8.8" },
      { target_ssh_port: 2222 }, { client_gateway_key_fingerprint: key(4).fingerprint },
      { expires_at: "2026-10-17T12:00:01Z" },
    ]) {
      const x = rig();
      x.admitGatewayKey.mockResolvedValueOnce({
        state: "ADMITTED", grant: { ...grant, ...changes },
      } as never);
      expect(await x.adapter.authorizedKeys(request)).toBe("");
    }
    const x = rig();
    x.admitGatewayKey.mockRejectedValueOnce(new Error("CP offline"));
    expect(await x.adapter.authorizedKeys(request)).toBe("");
  });
});
