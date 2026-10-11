/**
 * D001 (#34) CLI orchestration tests: `createSshAccess` must persist the
 * break-glass intent BEFORE the provider mutation, persist observed allocation
 * identity immediately, keep failed open/close retryable (nonterminal), and —
 * after a full process restart (new provider instance + same file-backed
 * Control Plane store) — still release the owned EIP via the durable record.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "@ecf/control-plane";
import type { BreakGlassRecord, Store } from "@ecf/control-plane";
import type { SshAccessProvider } from "@ecf/contracts";
import { createSshAccess } from "../src/ssh-access.ts";
import type { System } from "../src/compose.ts";

const OPEN_INPUT = {
  provider: "aliyun",
  region: "cn-test",
  lease_id: "lease-1",
  instance_id: "i-1",
  source_ip: "1.2.3.4",
} as const;
const CLOSE_INPUT = { provider: "aliyun", region: "cn-test", lease_id: "lease-1", instance_id: "i-1" } as const;

/**
 * Fake SshAccessProvider with an injectable cloud state — the cloud is a
 * SEPARATE process from the CLI, so a "restart" keeps the cloud alive while
 * the provider/store instances are brand new (D001 review P2-01). Knobs make
 * open/close fail on demand, hold an open in flight (P1-06), or return the
 * "instance now has a public IP" nulls result (P1-04).
 */
function makeCloud() {
  return {
    allocations: new Map<string, { allocationId: string; publicIp: string }>(),
    released: new Set<string>(),
  };
}

function makeFakeProvider(cloud: ReturnType<typeof makeCloud> = makeCloud()) {
  const state = {
    cloud,
    openCalls: [] as any[],
    closeCalls: [] as any[],
    failNextOpen: null as string | null,
    failNextClose: null as string | null,
    /** Awaited (when set) before the allocation happens — models an in-flight open. */
    openGate: null as Promise<void> | null,
    /** When set, the next open returns the no-EIP public-IP result (nulls). */
    nextOpenReturnsNulls: false,
  };
  const provider: SshAccessProvider = {
    async openSsh(input) {
      state.openCalls.push(input);
      if (state.openGate) await state.openGate;
      if (state.failNextOpen) {
        const msg = state.failNextOpen;
        state.failNextOpen = null;
        throw new Error(msg);
      }
      if (state.nextOpenReturnsNulls) {
        state.nextOpenReturnsNulls = false;
        return { publicIp: "198.51.100.9", eipAttached: false, allocationId: null, providerIdentity: null };
      }
      let alloc = state.cloud.allocations.get(input.operationId);
      if (!alloc) {
        if (input.allocationId) {
          // resume recorded allocation (restart path)
          alloc = { allocationId: input.allocationId, publicIp: "203.0.113.7" };
        } else {
          alloc = { allocationId: `eip-${state.cloud.allocations.size + 1}`, publicIp: "203.0.113.7" };
        }
        state.cloud.allocations.set(input.operationId, alloc);
      }
      return {
        publicIp: alloc.publicIp,
        eipAttached: true,
        allocationId: alloc.allocationId,
        providerIdentity: `ecf-ssh-${input.operationId}`,
      };
    },
    async closeSsh(input) {
      state.closeCalls.push(input);
      if (state.failNextClose) {
        const msg = state.failNextClose;
        state.failNextClose = null;
        throw new Error(msg);
      }
      const alloc = state.cloud.allocations.get(input.operationId);
      if (!alloc || state.cloud.released.has(input.operationId)) {
        return { outcome: "already_gone" as const, allocationId: input.allocationId ?? null };
      }
      state.cloud.released.add(input.operationId);
      state.cloud.allocations.delete(input.operationId); // the cloud resource is gone
      return { outcome: "released" as const, allocationId: alloc.allocationId };
    },
  };
  return { provider, state };
}

function makeSystem(store: Store, provider: SshAccessProvider, deployment = "dep-1"): System {
  return {
    config: { deployment } as System["config"],
    registry: { get: (name: string) => (name === "aliyun" ? provider : undefined) } as System["registry"],
    cp: { store } as System["cp"],
  } as unknown as System;
}

/** listNonterminalBreakGlass()[0] with the presence assertion tests need. */
function soleRecord(store: Store): BreakGlassRecord {
  const rows = store.listNonterminalBreakGlass();
  expect(rows).toHaveLength(1);
  return rows[0] as BreakGlassRecord;
}

/** Event-order probe wrapping a real store (durable-before-mutation proof). */
function recordingStore(base: Store): { store: Store; events: string[] } {
  const events: string[] = [];
  const store = new Proxy(base, {
    get(target, prop: string) {
      const value = (target as unknown as Record<string, unknown>)[prop];
      if (typeof value === "function") {
        const fn = value as (...a: unknown[]) => unknown;
        if (prop === "claimBreakGlassOperation") {
          return (...args: unknown[]) => {
            events.push("store:claimBreakGlassOperation");
            return fn.apply(target, args);
          };
        }
        return (...args: unknown[]) => fn.apply(target, args);
      }
      return value;
    },
  }) as Store;
  return { store, events };
}

describe("CLI break-glass orchestration (D001)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ecf-ssh-access-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("D001-T01: same-process open persists intent+observation, close releases and terminates the record", async () => {
    const store = new SqliteStore(":memory:");
    const { provider, state } = makeFakeProvider();
    const access = createSshAccess(makeSystem(store, provider));
    try {
      const r = await access.open({ ...OPEN_INPUT });
      expect(r.eipAttached).toBe(true);
      expect(state.openCalls).toHaveLength(1);

      const record = soleRecord(store);
      expect(record).toMatchObject({
        state: "associated",
        allocation_id: "eip-1",
        public_ip: "203.0.113.7",
        deployment: "dep-1",
        provider: "aliyun",
        lease_id: "lease-1",
        instance_id: "i-1",
        ssh_port: record.ssh_port,
        source_cidr: "1.2.3.4/32",
        ownership_source: "ecf_allocated",
      });
      expect(record.provider_identity).toBe(`ecf-ssh-${record.operation_id}`);

      await access.close({ ...CLOSE_INPUT });
      expect(state.closeCalls[0]).toMatchObject({
        operationId: record.operation_id,
        allocationId: "eip-1",
        providerIdentity: record.provider_identity,
      });
      expect(store.getBreakGlassByOperation(record.operation_id)?.state).toBe("released");
      expect(store.listNonterminalBreakGlass()).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("DURABLE_BEFORE_PROVIDER_MUTATION: the REQUESTED intent is written before the provider is called", async () => {
    const base = new SqliteStore(":memory:");
    const { store, events } = recordingStore(base);
    const { provider } = makeFakeProvider();
    const spyProvider: SshAccessProvider = {
      openSsh: async (input) => {
        events.push("provider:openSsh");
        return provider.openSsh(input);
      },
      closeSsh: async (input) => provider.closeSsh(input),
    };
    const access = createSshAccess(makeSystem(store, spyProvider));
    try {
      await access.open({ ...OPEN_INPUT });
      expect(events).toEqual(["store:claimBreakGlassOperation", "provider:openSsh"]);
    } finally {
      base.close();
    }
  });

  it("D001-T02/T12: after a full restart (new provider + same store) close still releases the owned EIP", async () => {
    const path = join(dir, "cp.sqlite");
    const cloud = makeCloud(); // the cloud is NOT part of the CLI process
    const firstStore = new SqliteStore(path);
    const firstProvider = makeFakeProvider(cloud);
    const a = createSshAccess(makeSystem(firstStore, firstProvider.provider));
    const opened = await a.open({ ...OPEN_INPUT });
    const operationId = soleRecord(firstStore).operation_id;
    firstStore.close(); // process dies — only the file-backed store survives
    expect(cloud.allocations.size).toBe(1); // the EIP SURVIVES in the cloud

    // "Restart": brand-new provider instance (sharing the surviving cloud),
    // same store file.
    const secondStore = new SqliteStore(path);
    const secondProvider = makeFakeProvider(cloud);
    const b = createSshAccess(makeSystem(secondStore, secondProvider.provider));
    try {
      await b.close({ ...CLOSE_INPUT });
      const closeCall = secondProvider.state.closeCalls[0];
      expect(closeCall).toMatchObject({ operationId, allocationId: opened.publicIp ? "eip-1" : null, providerIdentity: `ecf-ssh-${operationId}` });
      expect(closeCall.allocationId).toBe("eip-1");
      expect(secondStore.getBreakGlassByOperation(operationId)?.state).toBe("released");
      expect(secondStore.listNonterminalBreakGlass()).toHaveLength(0);
      // P2-01: the EIP that survived the restart was ACTUALLY released in the
      // cloud fixture — not merely reported released against an empty provider.
      expect(cloud.allocations.size).toBe(0);
    } finally {
      secondStore.close();
    }
  });

  it("D001-T03: a failed open keeps a retryable record and the retry resumes the same operation", async () => {
    const store = new SqliteStore(":memory:");
    const { provider, state } = makeFakeProvider();
    state.failNextOpen = "ambiguous allocate";
    const access = createSshAccess(makeSystem(store, provider));
    try {
      await expect(access.open({ ...OPEN_INPUT })).rejects.toThrowError(/ambiguous/);

      const record = soleRecord(store);
      expect(record.state).toBe("error");
      expect(record.allocation_id).toBeNull();
      expect(record.last_error).toContain("ambiguous");

      const retry = await access.open({ ...OPEN_INPUT });
      expect(retry.eipAttached).toBe(true);
      expect(state.openCalls[1].operationId).toBe(record.operation_id); // same lifecycle
      expect(store.listNonterminalBreakGlass()).toHaveLength(1); // no duplicate record
      expect(store.getBreakGlassByOperation(record.operation_id)?.state).toBe("associated");
    } finally {
      store.close();
    }
  });

  it("D001-T08: failed EIP release keeps the record retryable; a later close finishes it", async () => {
    const store = new SqliteStore(":memory:");
    const { provider, state } = makeFakeProvider();
    state.failNextClose = "release throttled";
    const access = createSshAccess(makeSystem(store, provider));
    try {
      await access.open({ ...OPEN_INPUT });
      await expect(access.close({ ...CLOSE_INPUT })).rejects.toThrowError(/release throttled/);

      const record = soleRecord(store);
      expect(record.state).toBe("error"); // nonterminal — close is retryable
      expect(record.last_error).toContain("release throttled");

      await access.close({ ...CLOSE_INPUT });
      expect(store.getBreakGlassByOperation(record.operation_id)?.state).toBe("released");
      expect(state.closeCalls).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("D001-T06: provider ownership refusal propagates and never marks the record released", async () => {
    const store = new SqliteStore(":memory:");
    const { provider } = makeFakeProvider();
    const refusing: SshAccessProvider = {
      openSsh: provider.openSsh,
      closeSsh: async () => {
        throw new Error("EIP eip-9 不携带 ECF 确定性身份（foreign/unproven），拒绝释放（D001）");
      },
    };
    const access = createSshAccess(makeSystem(store, refusing));
    try {
      await access.open({ ...OPEN_INPUT });
      await expect(access.close({ ...CLOSE_INPUT })).rejects.toThrowError(/foreign/);

      const record = soleRecord(store);
      expect(record.state).toBe("error");
      expect(record.allocation_id).toBe("eip-1"); // evidence retained (no credentials)
    } finally {
      store.close();
    }
  });

  it("D001-T09: reopen after a fully closed lifecycle creates a fresh generation, not a duplicate row pile", async () => {
    const store = new SqliteStore(":memory:");
    const { provider, state } = makeFakeProvider();
    const access = createSshAccess(makeSystem(store, provider));
    try {
      await access.open({ ...OPEN_INPUT });
      await access.close({ ...CLOSE_INPUT });
      await access.open({ ...OPEN_INPUT }); // genuinely new lifecycle
      await access.close({ ...CLOSE_INPUT });

      const rows = store.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1");
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.state === "released")).toBe(true);
      const first = rows[0] as BreakGlassRecord;
      const second = rows[1] as BreakGlassRecord;
      expect(first.operation_id).not.toBe(second.operation_id);
      expect(rows.some((r) => r.operation_id.endsWith("-g1"))).toBe(true);
      expect(rows.some((r) => r.operation_id.endsWith("-g2"))).toBe(true);

      // And the two opens used distinct deterministic identities.
      expect(new Set(state.openCalls.map((c) => c.operationId)).size).toBe(2);
    } finally {
      store.close();
    }
  });

  it("close without any durable record still delegates (SG revoke path, ownership stays provider-gated)", async () => {
    const store = new SqliteStore(":memory:");
    const { provider, state } = makeFakeProvider();
    const access = createSshAccess(makeSystem(store, provider));
    try {
      await access.close({ ...CLOSE_INPUT });
      expect(state.closeCalls).toHaveLength(1);
      expect(state.closeCalls[0].allocationId).toBeUndefined();
      expect(store.listNonterminalBreakGlass()).toHaveLength(0); // nothing was invented
    } finally {
      store.close();
    }
  });

  // -------------------------------------------------------------------------
  // D001 review P1-03 / P1-04 / P1-06 / P2-01 / P2-02 adversarial cases
  // -------------------------------------------------------------------------

  it("P1-03: close with a mismatched region fails closed — the recorded region is the authority", async () => {
    const path = join(dir, "cp.sqlite");
    const cloud = makeCloud();
    const firstStore = new SqliteStore(path);
    const first = makeFakeProvider(cloud);
    const a = createSshAccess(makeSystem(firstStore, first.provider));
    await a.open({ ...OPEN_INPUT });
    const operationId = soleRecord(firstStore).operation_id;
    firstStore.close();

    const secondStore = new SqliteStore(path);
    const second = makeFakeProvider(cloud);
    const b = createSshAccess(makeSystem(secondStore, second.provider));
    try {
      await expect(b.close({ ...CLOSE_INPUT, region: "cn-OTHER" })).rejects.toThrowError(/region/);
      // No provider close ran, the record stays nonterminal, the EIP survives.
      expect(second.state.closeCalls).toHaveLength(0);
      expect(secondStore.getBreakGlassByOperation(operationId)?.state).not.toBe("released");
      expect(cloud.allocations.size).toBe(1);

      // Closing with the RECORDED region then succeeds and really releases.
      await b.close({ ...CLOSE_INPUT });
      expect(cloud.allocations.size).toBe(0);
      expect(secondStore.getBreakGlassByOperation(operationId)?.state).toBe("released");
    } finally {
      secondStore.close();
    }
  });

  it("P1-06: two racing openers (same store) converge on ONE operation and ONE cloud allocation", async () => {
    const store = new SqliteStore(":memory:");
    const cloud = makeCloud();
    const p1 = makeFakeProvider(cloud);
    const p2 = makeFakeProvider(cloud);
    const a = createSshAccess(makeSystem(store, p1.provider));
    const b = createSshAccess(makeSystem(store, p2.provider));
    try {
      const [ra, rb] = await Promise.all([a.open({ ...OPEN_INPUT }), b.open({ ...OPEN_INPUT })]);
      expect(ra.publicIp).toBe(rb.publicIp);
      expect(store.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1")).toHaveLength(1);
      const operationIds = new Set([...p1.state.openCalls, ...p2.state.openCalls].map((c) => c.operationId));
      expect(operationIds.size).toBe(1); // same deterministic identity — no g1/g2 split
      expect(cloud.allocations.size).toBe(1); // exactly one EIP
    } finally {
      store.close();
    }
  });

  it("P1-06/D003: a second concurrent file-backed Store connection is REFUSED (single-active); same-Store racers still converge on ONE operation", async () => {
    const path = join(dir, "cp.sqlite");
    const cloud = makeCloud();
    const store1 = new SqliteStore(path);
    // D003 single-active boundary: pre-D003 this test opened a SECOND
    // concurrent `new SqliteStore(path)` on the same file — intentionally
    // incompatible with the v0.3 single-active contract. The second
    // concurrent file-backed connection must now fail closed...
    expect(() => new SqliteStore(path)).toThrowError(/single-active \/ database busy/);
    // ...and the failed contender must not have disturbed the owner.
    expect(store1.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1")).toHaveLength(0);
    // Cross-'process' convergence (P1-06 semantics) is preserved through the
    // SAME durable store — two SshAccess instances racing on the one
    // admitted file-backed Store, plus its unique live-target index/CAS
    // coverage, keep the D001 guarantee under the exclusive lock.
    const p1 = makeFakeProvider(cloud);
    const p2 = makeFakeProvider(cloud);
    const a = createSshAccess(makeSystem(store1, p1.provider));
    const b = createSshAccess(makeSystem(store1, p2.provider));
    try {
      const [ra, rb] = await Promise.all([a.open({ ...OPEN_INPUT }), b.open({ ...OPEN_INPUT })]);
      expect(ra.publicIp).toBe(rb.publicIp);
      const rows = store1.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1");
      expect(rows).toHaveLength(1);
      const operationIds = new Set([...p1.state.openCalls, ...p2.state.openCalls].map((c) => c.operationId));
      expect(operationIds.size).toBe(1); // same deterministic identity — no g1/g2 split
      expect(cloud.allocations.size).toBe(1); // exactly one EIP
      // Unique live-target index still enforced by the database itself.
      expect(() =>
        store1.createBreakGlassIntent({
          operation_id: "bg-0123456789abcdef01234567-g9",
          deployment: "dep-1",
          provider: "aliyun",
          region: "cn-test",
          lease_id: "lease-1",
          instance_id: "i-1",
          ssh_port: 35217,
          source_cidr: "1.2.3.4/32",
          provider_identity: null,
          allocation_id: null,
          public_ip: null,
          ownership_source: "ecf_allocated",
          state: "requested",
          last_error: null,
          created_at: rows[0]?.created_at ?? "",
          updated_at: rows[0]?.updated_at ?? "",
        }),
      ).toThrowError(/unique/i);
    } finally {
      store1.close();
    }
  });

  it("P1-06: close during an in-flight open (requested) is refused; after settle, close releases", async () => {
    const store = new SqliteStore(":memory:");
    const { provider, state } = makeFakeProvider();
    let releaseOpen!: () => void;
    state.openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const access = createSshAccess(makeSystem(store, provider));
    try {
      const openPromise = access.open({ ...OPEN_INPUT }); // claimed (requested), provider call pending
      // #76 fence: the close is refused at the same-target effect fence, before
      // the record is even read — same fail-closed outcome, earlier checkpoint.
      await expect(access.close({ ...CLOSE_INPUT })).rejects.toThrowError(
        /requested|结果未知|open\/reconcile effect in flight/,
      );
      expect(state.closeCalls).toHaveLength(0); // no provider close was attempted

      releaseOpen();
      await openPromise; // open settles → associated
      await access.close({ ...CLOSE_INPUT }); // now close succeeds
      expect(state.cloud.allocations.size).toBe(0);
      const rows = store.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.state).toBe("released");
    } finally {
      store.close();
    }
  });

  it("P3-76: retry-open fences close and prevents a third open from minting g2 before g1 settles", async () => {
    const store = new SqliteStore(":memory:");
    const cloud = makeCloud();
    const first = makeFakeProvider(cloud);
    const accessA = createSshAccess(makeSystem(store, first.provider));
    const accessB = createSshAccess(makeSystem(store, first.provider));
    const accessC = createSshAccess(makeSystem(store, first.provider));
    try {
      // Establish a normal associated g1.
      await accessA.open({ ...OPEN_INPUT });
      const g1 = soleRecord(store);
      expect(g1.state).toBe("associated");
      expect(g1.allocation_id).toBe("eip-1");

      // Hold a retry/reconcile open after it has entered provider.openSsh.
      let releaseRetry!: () => void;
      first.state.openGate = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      const retry = accessA.open({ ...OPEN_INPUT });
      expect(first.state.openCalls).toHaveLength(2);

      // The pre-fix triple-race prerequisite is now impossible: close cannot
      // commit g1 RELEASED while any same-target open provider effect is live.
      await expect(accessB.close({ ...CLOSE_INPUT })).rejects.toThrowError(/open\/reconcile effect in flight|concurrent close/);
      expect(first.state.closeCalls).toHaveLength(0);
      expect(store.getBreakGlassByOperation(g1.operation_id)?.state).toBe("associated");

      // A third OPEN remains legal (D001 P1-06 shared-open semantics) but it
      // must converge on the same g1, never observe a released slot and mint g2.
      const third = accessC.open({ ...OPEN_INPUT });
      expect(first.state.openCalls).toHaveLength(3);
      const during = store.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1");
      expect(during).toHaveLength(1);
      expect(during[0]?.operation_id).toBe(g1.operation_id);

      releaseRetry();
      await Promise.all([retry, third]);
      expect(cloud.allocations.size).toBe(1);
      expect(store.listNonterminalBreakGlass()).toHaveLength(1);
      expect(soleRecord(store).operation_id).toBe(g1.operation_id);

      // Once all opens have settled, close can own the target exclusively.
      first.state.openGate = null;
      await accessB.close({ ...CLOSE_INPUT });
      expect(store.getBreakGlassByOperation(g1.operation_id)?.state).toBe("released");
      expect(cloud.allocations.size).toBe(0);

      // A genuinely new lifecycle after the fenced close gets g2 normally.
      await accessC.open({ ...OPEN_INPUT });
      const rows = store.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1");
      expect(rows).toHaveLength(2);
      // Both lifecycles land in the same created_at second, so the list order
      // degenerates to the operation_id tiebreak — match rows by identity,
      // never by position.
      const g1Row = rows.find((r) => r.operation_id === g1.operation_id);
      const g2Row = rows.find((r) => r.operation_id !== g1.operation_id);
      expect(g1Row?.state).toBe("released");
      expect(g2Row?.state).toBe("associated");
    } finally {
      first.state.openGate = null;
      store.close();
    }
  });

  it("P1-04: a 'public IP now present' open result never erases the bound allocation identity", async () => {
    const store = new SqliteStore(":memory:");
    const { provider, state } = makeFakeProvider();
    const access = createSshAccess(makeSystem(store, provider));
    try {
      await access.open({ ...OPEN_INPUT });
      const record = soleRecord(store);
      expect(record.allocation_id).toBe("eip-1");
      expect(record.provider_identity).toBe(`ecf-ssh-${record.operation_id}`);

      state.nextOpenReturnsNulls = true; // instance now shows a public IP → provider returns nulls
      const again = await access.open({ ...OPEN_INPUT });
      expect(again.eipAttached).toBe(false);

      const after = soleRecord(store);
      expect(after.allocation_id).toBe("eip-1"); // monotonic: NOT erased, NOT rebound
      expect(after.provider_identity).toBe(`ecf-ssh-${after.operation_id}`);
      expect(after.state).toBe("associated");
      expect(state.cloud.allocations.size).toBe(1);
    } finally {
      store.close();
    }
  });

  it("P2-02: a secret-bearing provider exception is redacted out of durable last_error", async () => {
    const store = new SqliteStore(":memory:");
    const { provider, state } = makeFakeProvider();
    // Synthetic SDK exception carrying credential-shaped material.
    state.failNextOpen =
      'Request failed: Authorization failed. header { "Authorization": "Bearer abcdef1234567890abcdef", "SecretId": "AKIDrealsecret123456" } TENCENT_CLOUD_ACCESS_KEY_SECRET=zzq9SECRETVALUEqqq1234';
    const access = createSshAccess(makeSystem(store, provider));
    try {
      await expect(access.open({ ...OPEN_INPUT })).rejects.toThrow();
      const record = soleRecord(store);
      expect(record.state).toBe("error"); // nonterminal — retryable
      expect(record.last_error).not.toBeNull();
      expect(record.last_error).not.toContain("zzq9SECRETVALUEqqq1234");
      expect(record.last_error).not.toContain("AKIDrealsecret123456");
      expect(record.last_error).not.toContain("abcdef1234567890abcdef");
      expect(record.last_error!.length).toBeLessThanOrEqual(400); // bounded
    } finally {
      store.close();
    }
  });
});
