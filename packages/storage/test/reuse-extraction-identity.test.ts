/**
 * T11 (#614) extraction-identity oracles (F0) — storage package.
 *
 * The bounded internal extractions of ReuseObjectStore (reuse-pins.ts pin/
 * lease table and reuse-ledger.ts accounting/eviction bookkeeping) must be
 * INVISIBLE to consumers: identical pin/refusal behavior, identical bounded
 * ledger semantics and identical §9.6 totals. These oracles exercise the
 * moved code paths directly; the full reuse-store suite is the wider control.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { ReusableArtifactIdentity } from "@ecf/contracts";
import { MemBackend } from "../src/mem.ts";
import { ReuseObjectStore } from "../src/reuse-store.ts";
import { reuseKeyForIdentity } from "../src/reuse-keys.ts";

function sha256HexOf(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

function identityOf(body: Uint8Array): ReusableArtifactIdentity {
  return {
    contract_version: "0.5.0-resource-reuse-r1",
    ecosystem: "npm",
    object_kind: "npm_tarball",
    source_authority: {
      authority_id: "npmjs",
      canonical_origin: "https://registry.npmjs.org",
      authorization_class: "public",
    },
    protocol_identity: {
      object_kind: "npm_tarball",
      package_name: "left-pad",
      package_version: "1.3.0",
      resolved_tarball_url: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
    },
    integrity: { algorithm: "sha256", value: sha256HexOf(body), evidence_kind: "digest" },
    sharing_scope: "shared_public",
  };
}

async function stageComplete(store: ReuseObjectStore, identity: ReusableArtifactIdentity, body: Uint8Array) {
  const begun = await store.beginStaging({ identity });
  if (begun.kind !== "started") throw new Error(`beginStaging: ${begun.kind}`);
  const written = await store.writeStaging(begun.session, (async function* () {
    yield body;
  })());
  if (written.kind !== "staged") throw new Error(`writeStaging: ${written.kind}`);
  const completed = await store.completeStaging(begun.session);
  if (completed.kind !== "published") throw new Error(`completeStaging: ${completed.kind}`);
  return completed;
}

describe("T11 reuse-store extraction identity (F0)", () => {
  it("pin table: a pinned object refuses deletion (in_use) and is deletable after release", async () => {
    const store = new ReuseObjectStore({ backend: new MemBackend() });
    const body = Buffer.alloc(64, 0x61);
    const identity = identityOf(body);
    await stageComplete(store, identity, body);
    const key = reuseKeyForIdentity(identity as never);

    const lease = await store.acquireLease({ key, holder: "oracle" });
    if (lease.kind !== "acquired") throw new Error(`acquireLease: ${lease.kind}`);
    const refused = await store.deleteReuseKey(key);
    expect(refused).toMatchObject({ kind: "rejected", code: "in_use" });
    lease.lease.release();
    lease.lease.release(); // idempotent double release stays a no-op
    const deleted = await store.deleteReuseKey(key);
    expect(deleted).toMatchObject({ kind: "deleted", freedBytes: 64 });
  });

  it("ledger: admission/eviction totals and the bounded event ledger keep their semantics", async () => {
    const events: string[] = [];
    const store = new ReuseObjectStore({
      backend: new MemBackend(),
      onAccountingEvent: (e) => events.push(e.event),
    });
    const body = Buffer.alloc(100, 0x62);
    const identity = identityOf(body);
    await stageComplete(store, identity, body);
    expect(events).toContain("admit");

    const before = await store.accountingSnapshot();
    expect(before.measurement_quality).toBe("exact");
    expect(before.admitted_bytes_total).toBe(100);
    // Totals stay NULL until this process has an observation — never fabricated.
    expect(before.evicted_bytes_total).toBeNull();

    const evicted = await store.evict({ reason: "storage_pressure", maxObjects: 10 });
    expect(evicted).toMatchObject({ deleted: 1, freedBytes: 100 });
    expect(events).toContain("evict");

    const after = await store.accountingSnapshot();
    expect(after.evicted_bytes_total).toBe(100);

    // The §9.6 refetch-after-eviction signal fires exactly once per marker.
    const miss1 = await store.lookup({ identity, requesterTenant: null });
    expect(miss1.kind).toBe("miss");
    const miss2 = await store.lookup({ identity, requesterTenant: null });
    expect(miss2.kind).toBe("miss");
    expect(events.filter((e) => e === "refetch_after_eviction").length).toBe(1);

    // The ledger listing is the same bounded sequence the snapshot drew from.
    const ledgerEvents = store.listAccountingEvents();
    expect(ledgerEvents.length).toBeGreaterThanOrEqual(3);
    expect(ledgerEvents.map((e) => e.event)).toEqual(events);
  });
});
