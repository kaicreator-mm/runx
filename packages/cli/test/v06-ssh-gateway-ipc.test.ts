import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createV06SshAuthorizedKeysAdapter } from "../src/v06-ssh-authorized-keys.ts";
import {
  createV06SshGatewayAuthSocket, queryV06SshAuthorizedKeys, removeStaleV06GatewayAuthSocket,
} from "../src/v06-ssh-gateway-ipc.ts";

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

const staleListenerScript = fileURLToPath(
  new URL("./fixtures/v06-ssh-watchdog/stale-listener.mjs", import.meta.url));
/** Leave a REAL stale AF_UNIX socket file: a helper Node process binds the
 * path and is then SIGKILLed, so no atexit/close() unlinks it — exactly the
 * residue a crashed Gateway predecessor leaves behind. (An in-process
 * server.close() unlinks its own socket on Linux, so it cannot be used to
 * manufacture staleness.) */
async function leaveDeadListenerSocket(socketPath: string): Promise<void> {
  const helper = spawn(process.execPath, [staleListenerScript, socketPath],
    { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("stale listener did not start")), 15_000);
      helper.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("READY")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      helper.once("error", reject);
    });
  } catch (err) {
    helper.kill("SIGKILL");
    throw err;
  }
  helper.stdout?.resume();
  helper.kill("SIGKILL");
  // Settle: the kernel keeps accepting on the socket for a short window
  // after SIGKILL (the process is already a zombie while teardown drains),
  // so a cleanup probe racing that window would truthfully report "live".
  // Wait until the socket is provably dead — the state a real crashed
  // predecessor is in by the time a restart probes it.
  await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 10_000;
    const attempt = (): void => {
      const probe = createConnection(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        if (Date.now() >= deadline) reject(new Error("stale listener socket stayed live after SIGKILL"));
        else setTimeout(attempt, 25);
      });
      probe.once("error", () => resolve());
    };
    attempt();
  });
}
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
  // PLATFORM GATE (T12, F-I03): AF_UNIX domain sockets and POSIX directory
  // mode-bit checks do not exist on Windows; this suite runs fully in the
  // Linux profile (test:linux) and is a VISIBLE skip here, never deleted.
  it.skipIf(process.platform !== "linux")("returns exactly one one-target CP-authorized keyline through a local socket", async () => {
    const x = await fixture();
    try {
      const line = await queryV06SshAuthorizedKeys({ socketPath: x.socketPath, ...command });
      expect(line).toBe('restrict,port-forwarding,permitopen="10.20.0.15:22",expiry-time="20261017120500Z" ssh-ed25519 ' + k.encoded + "\n");
      expect(x.admitGatewayKey).toHaveBeenCalledExactlyOnceWith(k.fingerprint);
    } finally { await x.stop(); }
  });
  // PLATFORM GATE (T12, F-I03): AF_UNIX domain sockets and POSIX directory
  // mode-bit checks do not exist on Windows; this suite runs fully in the
  // Linux profile (test:linux) and is a VISIBLE skip here, never deleted.
  it.skipIf(process.platform !== "linux")("denies other SSH account, bad key and CP refusal with no broad authorization", async () => {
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
  // PLATFORM GATE (T12, F-I03): AF_UNIX domain sockets and POSIX directory
  // mode-bit checks do not exist on Windows; this suite runs fully in the
  // Linux profile (test:linux) and is a VISIBLE skip here, never deleted.
  it.skipIf(process.platform !== "linux")("denies absent/unreachable socket and does not replace an existing path", async () => {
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

describe("stale Gateway auth socket cleanup on restart (T07)", () => {
  it("removes nothing when the path is missing and never deletes a non-socket path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-ssh-stale-"));
    try {
      expect(await removeStaleV06GatewayAuthSocket({ socketPath: join(dir, "absent.sock") }))
        .toBe(true);
      const regular = join(dir, "regular.txt");
      writeFileSync(regular, "not a socket");
      await expect(removeStaleV06GatewayAuthSocket({ socketPath: regular }))
        .rejects.toThrow(/non-socket/);
      expect(existsSync(regular)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // Real AF_UNIX socket files cannot be created on this Windows profile
  // (same platform gate as the Linux peer-credentials suite).
  it.skipIf(process.platform !== "linux")("removes only an exact, provably dead socket file so a restart converges", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-ssh-stale-dead-"));
    const socketPath = join(dir, "ssh_auth.sock");
    try {
      // A crashed predecessor: SIGKILLed helper leaves the socket file
      // behind with no listener, which wedges createV06SshGatewayAuthSocket.
      await leaveDeadListenerSocket(socketPath);
      expect(existsSync(socketPath)).toBe(true);
      expect(await removeStaleV06GatewayAuthSocket({ socketPath })).toBe(true);
      expect(existsSync(socketPath)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform !== "linux")("never touches a live listener that denies the probe (fail closed on ambiguous probe errors)", async () => {
    const x = await fixture();
    try {
      // A live listener whose socket denies this user (mode 000, as another
      // account's intake would): the connect probe answers EACCES, which is
      // NOT proof of death. The socket must be left untouched.
      chmodSync(x.socketPath, 0o000);
      expect(await removeStaleV06GatewayAuthSocket({ socketPath: x.socketPath })).toBe(false);
      expect(existsSync(x.socketPath)).toBe(true);
      // Restoring the mode brings the untouched listener back to service.
      chmodSync(x.socketPath, 0o660);
      expect(await queryV06SshAuthorizedKeys({ socketPath: x.socketPath, ...command }))
        .toContain("permitopen");
    } finally { await x.stop(); }
  });
  it.skipIf(process.platform !== "linux")("never touches a live listener", async () => {
    const x = await fixture();
    try {
      expect(await removeStaleV06GatewayAuthSocket({ socketPath: x.socketPath })).toBe(false);
      // The live listener is untouched and still answers.
      expect(await queryV06SshAuthorizedKeys({ socketPath: x.socketPath, ...command }))
        .toContain("permitopen");
    } finally { await x.stop(); }
  });
});
