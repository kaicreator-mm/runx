import { describe, expect, it } from "vitest";
import {
  HeartbeatRequestSchema,
  WorkerSshHostKeySchema,
  parseSshEd25519PublicKey,
  workerSshAuthorizedKeyLine,
} from "../src/agent.ts";
import { createHash } from "node:crypto";

/** Build one structurally valid OpenSSH ssh-ed25519 public key line. */
export function makeEd25519PublicKeyLine(seed: number): string {
  const point = Buffer.alloc(32, seed);
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519", "utf8"),
    Buffer.from([0, 0, 0, 32]),
    point,
  ]);
  return `ssh-ed25519 ${blob.toString("base64")}`;
}

function fingerprintOf(line: string): string {
  const blob = Buffer.from(line.slice("ssh-ed25519 ".length), "base64");
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

describe("M05 parseSshEd25519PublicKey", () => {
  it("accepts a strict single-line ssh-ed25519 public key and derives its fingerprint", () => {
    const line = makeEd25519PublicKeyLine(7);
    const parsed = parseSshEd25519PublicKey(line);
    expect(parsed).not.toBeNull();
    expect(parsed!.type).toBe("ssh-ed25519");
    expect(parsed!.fingerprint).toBe(fingerprintOf(line));
    expect(parsed!.fingerprint.startsWith("SHA256:")).toBe(true);
  });

  it("accepts an optional trailing comment but normalizes it away in the authorized line", () => {
    const line = makeEd25519PublicKeyLine(9) + " operator@host";
    const parsed = parseSshEd25519PublicKey(line);
    expect(parsed).not.toBeNull();
    expect(workerSshAuthorizedKeyLine(line)).toBe(`${parsed!.type} ${parsed!.base64}`);
  });

  it("rejects private-key material, options, wrong types and malformed blobs", () => {
    for (const bad of [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
      "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQD",
      "ssh-ed25519 not-base64!!",
      "command=\"sh\" ssh-ed25519 AAAA",
      `ssh-ed25519 ${"A".repeat(68)}`, // parses to wrong blob shape
      `ecdsa-sha2-nistp256 ${"A".repeat(68)}`,
      makeEd25519PublicKeyLine(3) + "\n" + makeEd25519PublicKeyLine(4),
      "",
    ]) {
      expect(parseSshEd25519PublicKey(bad)).toBeNull();
      expect(workerSshAuthorizedKeyLine(bad)).toBeNull();
    }
  });

  it("rejects non-canonical base64 (round-trip guard)", () => {
    const line = makeEd25519PublicKeyLine(5);
    const encoded = line.slice("ssh-ed25519 ".length);
    // Same decoded blob, but a padded/aliased base64 form must not be trusted.
    const padded = encoded + "=";
    expect(parseSshEd25519PublicKey(`ssh-ed25519 ${padded}`)).toBeNull();
    expect(encoded).not.toBe(padded);
  });
});

describe("M05 heartbeat worker_ssh_host_key", () => {
  const base = {
    agent_id: "agent-1",
    lease_id: "lease-1",
    epoch: 1,
    role: "elastic",
    state: "idle",
    observed_at: "2026-11-07T10:00:00.000Z",
  };

  it("accepts heartbeats with a structurally valid host key", () => {
    const parsed = HeartbeatRequestSchema.safeParse({
      ...base,
      worker_ssh_host_key: makeEd25519PublicKeyLine(11),
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts legacy heartbeats without the field", () => {
    const parsed = HeartbeatRequestSchema.safeParse(base);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.worker_ssh_host_key).toBeUndefined();
  });

  it("fails closed on malformed and private-key-shaped host key fields", () => {
    for (const bad of [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      `ssh-ed25519 ${"A".repeat(68)}`,
      "ssh-rsa AAAAB3NzaC1yc2E",
      `ssh-ed25519 ${"A".repeat(68)}`,
    ]) {
      const parsed = HeartbeatRequestSchema.safeParse({ ...base, worker_ssh_host_key: bad });
      expect(parsed.success).toBe(false);
    }
    expect(WorkerSshHostKeySchema.safeParse(makeEd25519PublicKeyLine(13)).success).toBe(true);
  });
});
