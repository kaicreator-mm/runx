import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createV06LinuxUnixPeerVerifier, getV06LinuxPeerCredentials,
} from "../src/v06-ssh-linux-peercred.ts";

const compiler = spawnSync("cc", ["--version"], { timeout: 2000 });
const hasLinuxCompiler = process.platform === "linux" && compiler.status === 0;
describe("S3 Linux kernel peer credentials (native helper required)", () => {
  it("refuses to enable a verifier with missing/rejected helper or lookup account", () => {
    expect(() => createV06LinuxUnixPeerVerifier({
      nativeHelperPath: "/tmp/ssh-peercred",
      lookupUid: 0, expectedNodeExecutable: "/usr/bin/node",
      expectedAuthorizedKeysEntrypoint: "/usr/local/libexec/ssh-auth.ts",
    })).toThrow();
    expect(() => createV06LinuxUnixPeerVerifier({
      nativeHelperPath: "relative/binary",
      lookupUid: 1001, expectedNodeExecutable: "/usr/bin/node",
      expectedAuthorizedKeysEntrypoint: "/usr/local/libexec/ssh-auth.ts",
    })).toThrow();
  });
  it.skipIf(!hasLinuxCompiler)(
    "reads the actual kernel-authenticated accepted UNIX peer PID/UID through fd3",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "runx-peercred-"));
      const helper = join(dir, "peercred");
      const socket = join(dir, "accepted.sock");
      const source = fileURLToPath(new URL("../native/v06-ssh-peercred.c", import.meta.url));
      let server: ReturnType<typeof createServer> | null = null;
      let client: ReturnType<typeof createConnection> | null = null;
      try {
        const build = spawnSync("cc", [
          "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", source, "-o", helper,
        ], { encoding: "utf8", timeout: 5000 });
        expect(build.status, build.stderr).toBe(0);
        const verify = createV06LinuxUnixPeerVerifier({
          nativeHelperPath: helper, allowedTestHelperPath: helper,
          lookupUid: process.getuid!() === 0 ? 1 : process.getuid!(),
          expectedNodeExecutable: process.execPath,
          expectedAuthorizedKeysEntrypoint: "/nonexistent-root-owned-ssh-helper.ts",
        });
        const accepted = new Promise<{
          credentials: Awaited<ReturnType<typeof getV06LinuxPeerCredentials>>;
          admitted: Awaited<ReturnType<typeof verify>>;
        }>((resolve, reject) => {
          server = createServer(peer => {
            void (async () => ({
              credentials: await getV06LinuxPeerCredentials(peer, helper, helper),
              admitted: await verify(peer),
            }))().then(resolve, reject).finally(() => peer.destroy());
          });
          server.once("error", reject);
        });
        await new Promise<void>((resolve, reject) => {
          server!.once("error", reject);
          server!.listen(socket, resolve);
        });
        client = createConnection(socket);
        await new Promise<void>((resolve, reject) => {
          client!.once("connect", resolve);
          client!.once("error", reject);
        });
        const result = await accepted;
        expect(result.credentials).toEqual({
          pid: process.pid, uid: process.getuid!(), gid: process.getgid!(),
        });
        // A genuine kernel PID alone never proves the caller is running
        // under a dedicated runx sshd systemd unit; reject the test process.
        expect(result.admitted).toBeNull();
      } finally {
        client?.destroy();
        if (server != null) await new Promise<void>(resolve => server!.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
