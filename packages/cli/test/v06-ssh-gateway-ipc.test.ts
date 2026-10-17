import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createV06SshAuthorizedKeysAdapter } from "../src/v06-ssh-authorized-keys.ts";
import { createV06SshGatewayAuthSocket, queryV06SshAuthorizedKeys } from "../src/v06-ssh-gateway-ipc.ts";

function key(value: number) {
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, value),
  ]);
  return {
    encoded: blob.toString("base64"),
    fingerprint: "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, ""),
  };
}
const k = key(55);
const grant = {
  grant_id: "grant-one", effective_tenant: "tenant-a",
  deployment_id: "deployment-a", principal_ref: "principal-a",
  instance_id: "instance-a", owner_id: "owner-a", generation: 1,
  lease_id: "lease-a", epoch: 1, agent_incarnation_id: "inc-a",
  gateway_id: "gateway-a", gateway_key_fingerprint: key(1).fingerprint,
  client_gateway_key_fingerprint: k.fingerprint,
  target_private_ip: "10.20.0.15", target_ssh_port: 22 as const,
  target_host_key_fingerprint: key(2).fingerprint,
  issued_at: "2026-10-17T12:00:00Z", expires_at: "2026-10-17T12:05:00Z",
  state: "ACTIVE" as const, revision: 1,
};
const command = { requestedAccount: "runx_access", keyType: "ssh-ed25519", keyBlobBase64: k.encoded };
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "runx-gateway-ipc-"));
  const socketPath = join(dir, "ssh_auth.sock");
  const admitGatewayKey = vi.fn(async (_fingerprint: string) => ({
    state: "ADMITTED" as const, grant,
  }));
  const adapter = createV06SshAuthorizedKeysAdapter({
    gatewayAccount: "runx_access", now: () => "2026-10-17T12:01:00Z",
    admitGatewayKey,
  });
  const server = createV06SshGatewayAuthSocket({
    socketPath, authorizedKeys: adapter.authorizedKeys,
  });
  await server.listen();
  return { dir, socketPath, admitGatewayKey, server,
    async stop() {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
describe("SSH S2 sshd helper unix-socket transport", () => {
  it("returns exactly one one-target CP-authorized keyline through a local socket", async () => {
    const x = await fixture();
    try {
      const line = await queryV06SshAuthorizedKeys({ socketPath: x.socketPath, ...command });
      expect(line).toBe('restrict,port-forwarding,permitopen="10.20.0.15:22",expiry-time="20261017120500Z" ssh-ed25519 ' + k.encoded + "\n");
      expect(x.admitGatewayKey).toHaveBeenCalledExactlyOnceWith(k.fingerprint);
    } finally { await x.stop(); }
  });
  it("denies other SSH account, bad key and CP refusal with no broad authorization", async () => {
    const x = await fixture();
    try {
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, ...command, requestedAccount: "root",
      })).toBe("");
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, ...command, keyBlobBase64: "unsafe",
      })).toBe("");
      expect(x.admitGatewayKey).not.toHaveBeenCalled();
      x.admitGatewayKey.mockRejectedValueOnce(new Error("CP unavailable"));
      expect(await queryV06SshAuthorizedKeys({ socketPath: x.socketPath, ...command })).toBe("");
    } finally { await x.stop(); }
  });
  it("denies absent/unreachable socket and does not replace an existing path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-ssh-absent-"));
    try {
      const socketPath = join(dir, "not-here.sock");
      expect(await queryV06SshAuthorizedKeys({ socketPath, ...command })).toBe("");
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const x = await fixture();
    try {
      expect(() => createV06SshGatewayAuthSocket({
        socketPath: x.socketPath, authorizedKeys: async () => "",
      })).toThrow(/existing socket/);
    } finally { await x.stop(); }
  });
});
