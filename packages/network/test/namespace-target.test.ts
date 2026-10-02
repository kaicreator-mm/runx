/**
 * NET001 namespace-target seam tests: the structural target schema, the
 * nsenter/readlink argv shapes, and the K1/N12 inode verification semantics
 * (holder-missing / holder-inode-changed / current). Scripted executor only —
 * no real namespaces here (real-kernel truth is the WSL tuple).
 */
import { describe, expect, it } from "vitest";
import {
  GatedWorkloadOwnerSchema,
  NetworkNamespaceTargetSchema,
  observeNamespaceInode,
  parseNetnsInode,
  targetEnterArgv,
  verifyNamespaceTargetCurrent,
  type NetworkNamespaceTarget,
} from "../src/namespace-target.ts";
import type { GateExecOptions, GateExecResult, GateExecutor } from "../src/gate-runtime.ts";

const OWNER = { kind: "job", jobId: "job-1", leaseId: "lease-1", epoch: 2 } as const;

function target(overrides: Partial<NetworkNamespaceTarget> = {}): NetworkNamespaceTarget {
  return {
    holderContainerId: "ctr-holder-abc123",
    namespacePid: 4321,
    namespaceInode: 4026539999,
    owner: { ...OWNER },
    ...overrides,
  };
}

/** Minimal scripted executor: readlink answers from a pid→inode map. */
class ReadlinkKernel implements GateExecutor {
  readonly log: string[][] = [];
  inodes = new Map<number, number>();

  exec(argv: readonly string[], _opts: GateExecOptions = {}): Promise<GateExecResult> {
    this.log.push([...argv].map(String));
    if (argv[0] === "readlink") {
      const m = /^\/proc\/(\d+)\/ns\/net$/.exec(String(argv[1] ?? ""));
      const inode = m ? this.inodes.get(Number(m[1])) : undefined;
      if (inode !== undefined) {
        return Promise.resolve({ code: 0, stdout: `net:[${inode}]\n`, stderr: "" });
      }
      return Promise.resolve({ code: 1, stdout: "", stderr: `readlink: ${String(argv[1])}: No such file or directory` });
    }
    return Promise.resolve({ code: 127, stdout: "", stderr: `unsupported ${String(argv[0])}` });
  }
}

describe("namespace-target schemas", () => {
  it("accepts the job and environment owner variants (consumer-neutral)", () => {
    expect(GatedWorkloadOwnerSchema.parse({ kind: "job", jobId: "j", leaseId: "l", epoch: 1 })).toMatchObject({ kind: "job" });
    expect(
      GatedWorkloadOwnerSchema.parse({ kind: "environment", envId: "e", ownerId: "o", generation: 3 }),
    ).toMatchObject({ kind: "environment" });
    expect(GatedWorkloadOwnerSchema.safeParse({ kind: "job", jobId: "j", leaseId: "l", epoch: 0 }).success).toBe(false);
    expect(GatedWorkloadOwnerSchema.safeParse({ kind: "other", x: 1 }).success).toBe(false);
  });

  it("accepts a well-formed target and rejects degenerate pids/inodes/ids", () => {
    expect(NetworkNamespaceTargetSchema.parse(target())).toMatchObject({ namespacePid: 4321 });
    expect(NetworkNamespaceTargetSchema.safeParse(target({ namespacePid: 0 })).success).toBe(false);
    expect(NetworkNamespaceTargetSchema.safeParse(target({ namespaceInode: 0 })).success).toBe(false);
    expect(NetworkNamespaceTargetSchema.safeParse(target({ holderContainerId: "" })).success).toBe(false);
  });
});

describe("argv + parsing helpers", () => {
  it("targetEnterArgv enters ONLY the net namespace of the recorded pid", () => {
    expect(targetEnterArgv(target(), "nft", "-j", "list", "ruleset")).toEqual([
      "nsenter", "-t", "4321", "-n", "nft", "-j", "list", "ruleset",
    ]);
  });

  it("parseNetnsInode parses the /proc ns symlink shape, rejects garbage and inode 0", () => {
    expect(parseNetnsInode("net:[4026533087]\n")).toBe(4026533087);
    expect(parseNetnsInode("  net:[4026533087]")).toBe(4026533087);
    expect(parseNetnsInode("mnt:[4026533087]")).toBeNull();
    expect(parseNetnsInode("net:[0]")).toBeNull();
    expect(parseNetnsInode("garbage")).toBeNull();
  });

  it("observeNamespaceInode reads through the executor seam; a dead pid is null", async () => {
    const k = new ReadlinkKernel();
    k.inodes.set(4321, 4026539999);
    expect(await observeNamespaceInode(k, 4321)).toBe(4026539999);
    expect(await observeNamespaceInode(k, 9999)).toBeNull();
    expect(k.log[0]).toEqual(["readlink", "/proc/4321/ns/net"]);
  });
});

describe("verifyNamespaceTargetCurrent (K1/N12 inode leg)", () => {
  it("current: the re-observed inode equals the recorded one", async () => {
    const k = new ReadlinkKernel();
    k.inodes.set(4321, 4026539999);
    const r = await verifyNamespaceTargetCurrent(k, target());
    expect(r).toEqual({ ok: true });
  });

  it("holder-missing: the recorded pid is gone", async () => {
    const k = new ReadlinkKernel();
    const r = await verifyNamespaceTargetCurrent(k, target());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("holder-missing");
  });

  it("holder-inode-changed: the namespace was recreated under the same pid", async () => {
    const k = new ReadlinkKernel();
    k.inodes.set(4321, 4026530001); // different from the recorded 4026539999
    const r = await verifyNamespaceTargetCurrent(k, target());
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("holder-inode-changed");
      expect(r.detail).toContain("4026539999");
    }
  });
});
