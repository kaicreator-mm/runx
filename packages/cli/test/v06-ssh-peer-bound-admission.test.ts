import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { V06SshAccessGrant } from "@ecf/contracts";
import { createV06PeerBoundSshAuthorizedKeys } from "../src/v06-ssh-bound-authorized-keys.ts";
import { createV06SshGatewayAuthSocket, queryV06SshAuthorizedKeys } from "../src/v06-ssh-gateway-ipc.ts";

function key(fill: number) {
  const name = Buffer.from("ssh-ed25519");
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]), name,
    Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill),
  ]);
  return {
    encoded: blob.toString("base64"),
    fingerprint: "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, ""),
  };
}
const client = key(7);
const grant = {
  grant_id: "grant-a", effective_tenant: "tenant-a",
  deployment_id: "deployment-a", principal_ref: "user-a",
  instance_id: "instance-a", owner_id: "owner-a", generation: 1,
  lease_id: "lease-a", epoch: 1, agent_incarnation_id: "inc-a",
  gateway_id: "gateway-a", gateway_key_fingerprint: key(1).fingerprint,
  client_gateway_key_fingerprint: client.fingerprint,
  target_private_ip: "10.20.0.15", target_ssh_port: 22 as const,
  target_host_key_fingerprint: key(2).fingerprint,
  issued_at: "2026-10-18T08:50:00Z",
  expires_at: "2026-10-18T08:55:00Z",
  state: "ACTIVE" as const, revision: 1,
};
const session = {
  unit: "runx-ssh@one.service",
  cgroup: "/system.slice/runx-ssh@one.service",
  invocation_id: "a".repeat(32),
};
const request = {
  requestedAccount: "runx_access", keyType: "ssh-ed25519",
  keyBlobBase64: client.encoded,
};
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "runx-bound-peer-"));
  const socketPath = join(dir, "lookup.sock");
  const verifyUnixPeer = vi.fn(async (_peer: Socket): Promise<typeof session | null> => session);
  const admitGatewayKey = vi.fn(async (_key: string) =>
    ({ state: "ADMITTED" as const, grant }));
  const bindSession = vi.fn(async (_grant: V06SshAccessGrant, _session: typeof session) =>
    ({ state: "BOUND" as const, grant_id: grant.grant_id, unit: session.unit }));
  const adapter = createV06PeerBoundSshAuthorizedKeys({
    gatewayAccount: "runx_access", verifyUnixPeer,
    admitGatewayKey, bindSession, now: () => "2026-10-18T08:51:00Z",
  });
  const server = createV06SshGatewayAuthSocket({
    socketPath, authorizedKeysForPeer: adapter.authorizedKeysForPeer,
  });
  await server.listen();
  return {
    server, dir, socketPath, verifyUnixPeer, admitGatewayKey, bindSession,
    async close() {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
describe("S3 UNIX peer-bound SSH authorization", () => {
  // PLATFORM GATE (T12, F-I03): AF_UNIX sockets plus POSIX mode-bit socket-dir
  // protection do not exist on Windows; runs fully in the Linux profile
  // (test:linux), VISIBLE skip here, never deleted.
  it.skipIf(process.platform !== "linux")("issues the exact PermitOpen line only after CP grant and OS unit binding", async () => {
    const x = await fixture();
    try {
      const result = await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, ...request,
      });
      expect(result).toContain('permitopen="10.20.0.15:22"');
      expect(x.verifyUnixPeer).toHaveBeenCalledOnce();
      expect(x.admitGatewayKey).toHaveBeenCalledExactlyOnceWith(client.fingerprint);
      expect(x.bindSession).toHaveBeenCalledOnce();
      expect(x.bindSession.mock.calls[0]?.[0]).toEqual(grant);
      expect(x.bindSession.mock.calls[0]?.[1]).toEqual(session);
    } finally { await x.close(); }
  });
  // PLATFORM GATE (T12, F-I03): AF_UNIX sockets plus POSIX mode-bit socket-dir
  // protection do not exist on Windows; runs fully in the Linux profile
  // (test:linux), VISIBLE skip here, never deleted.
  it.skipIf(process.platform !== "linux")("denies when native kernel peer attestation is absent, without CP access", async () => {
    const x = await fixture();
    try {
      x.verifyUnixPeer.mockResolvedValueOnce(null);
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, ...request,
      })).toBe("");
      expect(x.admitGatewayKey).not.toHaveBeenCalled();
      expect(x.bindSession).not.toHaveBeenCalled();
    } finally { await x.close(); }
  });
  // PLATFORM GATE (T12, F-I03): AF_UNIX sockets plus POSIX mode-bit socket-dir
  // protection do not exist on Windows; runs fully in the Linux profile
  // (test:linux), VISIBLE skip here, never deleted.
  it.skipIf(process.platform !== "linux")("denies failed binding, changed unit and CP refusal without returning keyline", async () => {
    const x = await fixture();
    try {
      x.bindSession.mockResolvedValueOnce({ state: "DENIED", reason: "OS unit drift" } as never);
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, ...request,
      })).toBe("");
      x.bindSession.mockResolvedValueOnce({
        state: "BOUND", grant_id: "grant-other", unit: session.unit,
      } as never);
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, ...request,
      })).toBe("");
      x.admitGatewayKey.mockRejectedValueOnce(new Error("CP unavailable"));
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, ...request,
      })).toBe("");
    } finally { await x.close(); }
  });
  // PLATFORM GATE (T12, F-I03): AF_UNIX sockets plus POSIX mode-bit socket-dir
  // protection do not exist on Windows; runs fully in the Linux profile
  // (test:linux), VISIBLE skip here, never deleted.
  it.skipIf(process.platform !== "linux")("never invokes OS verifier for unrecognized login user or malformed key", async () => {
    const x = await fixture();
    try {
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, ...request, requestedAccount: "root",
      })).toBe("");
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, ...request, keyBlobBase64: "garbage",
      })).toBe("");
      expect(x.verifyUnixPeer).not.toHaveBeenCalled();
    } finally { await x.close(); }
  });
});
