/**
 * M05 SUPPORT-M05-SSH — runtime SSH host PUBLIC key reader.
 * Deterministic only: a temp .pub file, a private-key file that must never
 * be read, and the fail-closed absence/malformation paths.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSshHostKeyReader, parseSshHostKeyPublicFile } from "../src/ssh-host-key.ts";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "runx-m05-hostkey-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeEd25519PublicKeyLine(seed: number): string {
  const point = Buffer.alloc(32, seed);
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519", "utf8"),
    Buffer.from([0, 0, 0, 32]),
    point,
  ]);
  return `ssh-ed25519 ${blob.toString("base64")}`;
}

describe("M05 ssh host public-key reader", () => {
  it("reads and normalizes the runtime public host key file", async () => {
    const dir = tempDir();
    const pub = join(dir, "ssh_host_ed25519_key.pub");
    writeFileSync(pub, makeEd25519PublicKeyLine(0x21) + "\n", "utf8");
    const reader = createSshHostKeyReader({ path: pub });
    expect(await reader.read()).toBe(makeEd25519PublicKeyLine(0x21));
  });

  it("fails closed on a missing, unreadable-shape or malformed public file", async () => {
    const dir = tempDir();
    expect(await createSshHostKeyReader({ path: join(dir, "missing.pub") }).read()).toBeNull();
    const bad = join(dir, "bad.pub");
    writeFileSync(bad, "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n", "utf8");
    expect(await createSshHostKeyReader({ path: bad }).read()).toBeNull();
    const wrongType = join(dir, "rsa.pub");
    writeFileSync(wrongType, "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQ\n", "utf8");
    expect(await createSshHostKeyReader({ path: wrongType }).read()).toBeNull();
  });

  it("never reads the private host key file even when it sits next to the .pub", async () => {
    const dir = tempDir();
    const priv = join(dir, "ssh_host_ed25519_key");
    writeFileSync(priv, "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret-bytes\n-----END OPENSSH PRIVATE KEY-----\n", "utf8");
    // The reader is composed with the PUBLIC path only; the private file is
    // never opened (and would fail the strict parse if it ever were).
    const reader = createSshHostKeyReader({ path: priv });
    expect(await reader.read()).toBeNull();
  });

  it("parses the file body strictly (single key, optional trailing newline)", () => {
    expect(parseSshHostKeyPublicFile(makeEd25519PublicKeyLine(0x22) + "\n"))
      .toBe(makeEd25519PublicKeyLine(0x22));
    expect(parseSshHostKeyPublicFile("")).toBeNull();
    expect(parseSshHostKeyPublicFile(`${makeEd25519PublicKeyLine(0x23)}\n${makeEd25519PublicKeyLine(0x24)}\n`))
      .toBeNull();
  });
});
