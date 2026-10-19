import { accessSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createV06LinuxUnixPeerVerifier } from "../src/v06-ssh-peer-credentials-linux.ts";

const runnable = process.platform === "linux" &&
  (() => { try { accessSync("/usr/bin/python3"); return true; } catch { return false; } })();

async function withAcceptedPeer(onPeer: (peer: Socket) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "runx-peercred-"));
  const socketPath = join(dir, "t.sock");
  let server: ReturnType<typeof createServer> | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      server = createServer(peer => {
        void onPeer(peer).finally(() => {
          peer.destroy();
          server?.close();
        });
      });
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const client = createConnection(socketPath);
    await new Promise<void>((resolve, reject) => {
      client.once("connect", resolve);
      client.once("error", reject);
    });
    await new Promise<void>(resolve => server?.on("close", resolve));
    client.destroy();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!runnable)("S3 real Linux SO_PEERCRED peer verifier", () => {
  it("refuses a genuine peer that is NOT inside a dedicated runx-ssh@ unit", async () => {
    const verify = createV06LinuxUnixPeerVerifier({ userManager: true });
    await withAcceptedPeer(async peer => {
      // Real kernel ucred and real /proc read: this test process never runs
      // under runx-ssh@, so the only honest outcome is fail-closed null.
      expect(await verify(peer)).toBeNull();
    });
  });
  it("refuses a socket with no live kernel fd and never throws", async () => {
    const verify = createV06LinuxUnixPeerVerifier();
    expect(await verify({} as Socket)).toBeNull();
  });
});
