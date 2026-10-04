/**
 * T-010 (#178) deferred T-003 findings — implementation oracle tests
 * (Execution Pack #178-comment-5983737286 §Deferred; T003_MERGE_RESULT
 * DEFERRED_TO_T010 list).
 *
 * Oracle ids carried in the test names: T010-DEFER-01..07
 *   01 = R1-F3-partial (undeclared-size admission bound)
 *   02 = R1-F4 (staging GC + concurrent session caps)
 *   03 = R1-F7 (evict bounded rejection instead of throw)
 *   04 = R3-F1 (abort-vs-writeStaging interleaving guard)
 *   05 = R3-F2 (degraded publish path buffer re-hash)
 *   06 = R3-F3 (same-key concurrent dedup double-count)
 *   07 = R3-F4 (EVICT-04 discriminating cases)
 *
 * This file is deliberately NEW (no existing T-003 oracle was modified); the
 * production fixes live in ../src/reuse-store.ts under T-010 comments.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  validateReusableArtifactIdentity,
  type ReusableArtifactIdentity,
  type StorageObjectMeta,
  type Timestamp,
  type ValidatedReusableArtifactIdentity,
} from "@ecf/contracts";
import { MemBackend } from "../src/mem.ts";
import { ReuseObjectStore, type ReuseObjectStoreDeps } from "../src/reuse-store.ts";
import { REUSE_V1_STAGING_PREFIX } from "../src/reuse-keys.ts";

const CONTRACT_VERSION = "0.5.0-resource-reuse-r1";

function sha256HexOf(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

function sha512HexOf(body: Uint8Array): string {
  return createHash("sha512").update(body).digest("hex");
}

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function bodyOfSize(n: number, fill = 0x61): Uint8Array {
  return Buffer.alloc(n, fill);
}

/** Public npm-tarball identity WITHOUT size_bytes (the undeclared-size case). */
function undeclaredPublicNpmIdentity(body: Uint8Array, name: string): ReusableArtifactIdentity {
  return {
    contract_version: CONTRACT_VERSION,
    ecosystem: "npm",
    object_kind: "npm_tarball",
    source_authority: {
      authority_id: "npmjs",
      canonical_origin: "https://registry.npmjs.org",
      authorization_class: "public",
    },
    protocol_identity: {
      object_kind: "npm_tarball",
      package_name: name,
      package_version: "1.0.0",
      resolved_tarball_url: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`,
    },
    integrity: { algorithm: "sha256", value: sha256HexOf(body), evidence_kind: "digest" },
    sharing_scope: "shared_public",
    size_bytes: null,
  };
}

/** Tenant-private oci-blob identity (tenant participates in the derived key). */
function tenantOciIdentity(body: Uint8Array, tenantId: string): ReusableArtifactIdentity {
  return {
    contract_version: CONTRACT_VERSION,
    ecosystem: "oci",
    object_kind: "oci_blob",
    source_authority: {
      authority_id: "docker-hub",
      canonical_origin: "https://registry-1.docker.io",
      authorization_class: "tenant_private",
    },
    protocol_identity: {
      object_kind: "oci_blob",
      digest: `sha256:${sha256HexOf(body)}`,
    },
    integrity: { algorithm: "sha256", value: sha256HexOf(body), evidence_kind: "verified_body_hash" },
    sharing_scope: "tenant_private",
    tenant_id: tenantId,
  };
}

function mustValidate(input: unknown): ValidatedReusableArtifactIdentity {
  const validated = validateReusableArtifactIdentity(input);
  if (!validated.ok) throw new Error(`fixture rejected: ${validated.code}: ${validated.reason}`);
  return validated.identity;
}

function makeStore(
  backend: MemBackend,
  deps: Omit<ReuseObjectStoreDeps, "backend"> = {},
): ReuseObjectStore {
  return new ReuseObjectStore({ backend, ...deps });
}

/** View of a bounded rejection for union-typed results (kind lives only on rejection variants). */
function rejectionOf(result: unknown): { kind: string; code: string; reason: string } {
  return result as { kind: string; code: string; reason: string };
}

/** Begin + write + complete; throws on any bounded rejection (test bug). */
async function admit(
  store: ReuseObjectStore,
  identityInput: unknown,
  body: Uint8Array,
): Promise<{ key: string; fingerprint: string; sizeBytes: number }> {
  const identity = mustValidate(identityInput);
  const begin = await store.beginStaging({ identity });
  if (begin.kind !== "started") throw new Error(`beginStaging: ${begin.kind}`);
  const write = await store.writeStaging(begin.session, body);
  if (write.kind !== "staged") throw new Error(`writeStaging: ${write.kind}`);
  const done = await store.completeStaging(begin.session);
  if (done.kind !== "published") throw new Error(`completeStaging: ${done.kind}`);
  return { key: done.key, fingerprint: done.fingerprint, sizeBytes: done.sizeBytes };
}

// ---------------------------------------------------------------------------
// T010-DEFER-01 — R1-F3-partial: bound concurrent undeclared-size admissions
// ---------------------------------------------------------------------------

describe("T010-DEFER-01 (R1-F3-partial): concurrent undeclared-size admissions are bound by the reservation", () => {
  it("the reservation participates at the budget boundary (0 retained + 600 incoming + 400 reserved == 1000 admits)", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend, {
      budgets: { globalMaxBytes: 1000, undeclaredSizeReservationBytes: 400 },
    });
    const open = await store.beginStaging({
      identity: mustValidate(undeclaredPublicNpmIdentity(bodyOfSize(1), "pkg-open-b")),
    });
    if (open.kind !== "started") throw new Error("open begin failed");
    const body = bodyOfSize(600);
    const done = await admit(store, undeclaredPublicNpmIdentity(body, "pkg-b"), body);
    expect(done.sizeBytes).toBe(600);
    await store.abortStaging(open.session);
  });

  it("the reservation is enforced on the COMPLETING session against open undeclared sessions (discriminating case)", async () => {
    const backend = new MemBackend();
    const bodyCompleting = bodyOfSize(600);
    const store = makeStore(backend, {
      budgets: { globalMaxBytes: 1000, undeclaredSizeReservationBytes: 500 },
    });
    const identityOpen = mustValidate(undeclaredPublicNpmIdentity(bodyOfSize(1), "pkg-open"));
    const identityCompleting = mustValidate(undeclaredPublicNpmIdentity(bodyCompleting, "pkg-comp"));

    // One OPEN undeclared session (no staged bytes, no declared size).
    const open = await store.beginStaging({ identity: identityOpen });
    if (open.kind !== "started") throw new Error("open begin failed");

    // The completing session stages 600 bytes, then completes: 0 retained +
    // 600 incoming + 500 reserved > 1000 => bounded quota rejection.
    const begin = await store.beginStaging({ identity: identityCompleting });
    if (begin.kind !== "started") throw new Error("completing begin failed");
    const write = await store.writeStaging(begin.session, bodyCompleting);
    if (write.kind !== "staged") throw new Error("completing write failed");
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "rejected", code: "quota_exceeded" });
    if (done.kind === "rejected") {
      expect(done.reason).toContain("reserved for in-flight admissions 500");
    }
    // Staging is cleaned by the rejection; the open (never-written) session
    // holds no staging bytes at all and aborts as a bounded no-op.
    expect(await backend.list(REUSE_V1_STAGING_PREFIX)).toEqual([]);
    await store.abortStaging(open.session);
    expect(await backend.list(REUSE_V1_STAGING_PREFIX)).toEqual([]);
  });

  it("without the reservation the documented behavior stays unbounded-during-flight (exact at completion)", async () => {
    const backend = new MemBackend();
    const body = bodyOfSize(600);
    const otherBody = bodyOfSize(600, 0x62);
    const store = makeStore(backend, { budgets: { globalMaxBytes: 1000 } });
    // Open undeclared session (different digest) reserves nothing — the
    // documented pre-bound gap: it holds zero bytes against the budgets.
    const open = await store.beginStaging({
      identity: mustValidate(undeclaredPublicNpmIdentity(otherBody, "pkg-open-nb")),
    });
    if (open.kind !== "started") throw new Error("open begin failed");
    // …so the 600-byte completion is admitted (0 + 600 + 0 <= 1000)…
    const done = await admit(store, undeclaredPublicNpmIdentity(body, "pkg-nb"), body);
    expect(done.sizeBytes).toBe(600);
    // …and the open session's own completion is still bounded by its own
    // exact byte count at completion time (600 retained + 600 incoming).
    const write = await store.writeStaging(open.session, otherBody);
    if (write.kind !== "staged") throw new Error("open write failed");
    const second = await store.completeStaging(open.session);
    expect(second).toMatchObject({ kind: "rejected", code: "quota_exceeded" });
  });
});

// ---------------------------------------------------------------------------
// T010-DEFER-02 — R1-F4: staging GC + concurrent staging session caps
// ---------------------------------------------------------------------------

describe("T010-DEFER-02 (R1-F4): staging GC is age-bounded, staging-prefix-strict, session-aware", () => {
  it("collectStagingGarbage deletes only aged orphans strictly under reuse/v1/staging/", async () => {
    // Mutable backend clock: put the aged orphan with an old timestamp.
    let backendNow = "2026-01-01T11:00:00Z" as Timestamp;
    const backend = new MemBackend({ now: () => backendNow });
    await backend.put(`${REUSE_V1_STAGING_PREFIX}orphan-aged`, bytesOf("aged-orphan-bytes"));
    backendNow = "2026-01-01T12:59:00Z" as Timestamp;
    await backend.put(`${REUSE_V1_STAGING_PREFIX}orphan-fresh`, bytesOf("fresh-orphan-bytes"));

    let storeNow = "2026-01-01T12:30:00Z" as Timestamp;
    const store = makeStore(backend, { clock: () => storeNow, stagingLimits: { gcMaxAgeSeconds: 3600 } });
    // A LIVE session owns staging bytes (must be skipped by the GC).
    const liveBody = bytesOf("live-staging-body");
    const live = await store.beginStaging({
      identity: mustValidate(undeclaredPublicNpmIdentity(liveBody, "pkg-live")),
    });
    if (live.kind !== "started") throw new Error("live begin failed");
    const liveWrite = await store.writeStaging(live.session, liveBody);
    if (liveWrite.kind !== "staged") throw new Error("live write failed");

    // A durable Product-namespace object must never be scanned or touched.
    await backend.put("jobs/durable.txt", bytesOf("durable"));

    storeNow = "2026-01-01T13:30:00Z" as Timestamp; // aged: 2.5h old; fresh: 31min old
    const report = await store.collectStagingGarbage();
    if ("reason" in report) throw new Error(`gc rejected: ${report.reason}`);
    expect(report.scanned).toBe(3);
    expect(report.skippedActive).toBe(1);
    expect(report.deleted).toBe(1);
    expect(report.freedBytes).toBe(bytesOf("aged-orphan-bytes").byteLength);
    const remaining = await backend.list(REUSE_V1_STAGING_PREFIX);
    expect(remaining).toContain(live.stagingKey);
    expect(remaining).toContain(`${REUSE_V1_STAGING_PREFIX}orphan-fresh`);
    expect(remaining).not.toContain(`${REUSE_V1_STAGING_PREFIX}orphan-aged`);
    expect(await backend.getBytes("jobs/durable.txt")).toBeDefined();
    const gcDiscarded = store
      .listAccountingEvents()
      .filter((e) => e.event === "staging_discarded" && e.reason?.includes("staging gc"));
    expect(gcDiscarded.length).toBe(1);
  });

  it("fails closed without any age bound and never deletes unaged orphans", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const unbound = await store.collectStagingGarbage();
    expect(rejectionOf(unbound)).toMatchObject({ kind: "rejected", code: "invalid_input" });

    await backend.put(`${REUSE_V1_STAGING_PREFIX}orphan-fresh`, bytesOf("fresh"));
    const bounded = await store.collectStagingGarbage({ maxAgeSeconds: 3600 });
    if ("reason" in bounded) throw new Error("gc rejected");
    expect(bounded.deleted).toBe(0);
    expect(await backend.list(REUSE_V1_STAGING_PREFIX)).toEqual([`${REUSE_V1_STAGING_PREFIX}orphan-fresh`]);
  });

  it("maxConcurrentSessions bounds simultaneously open staging sessions (fail closed)", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend, { stagingLimits: { maxConcurrentSessions: 1 } });
    const first = await store.beginStaging({
      identity: mustValidate(undeclaredPublicNpmIdentity(bytesOf("cap-body"), "pkg-cap")),
    });
    expect(first.kind).toBe("started");
    const second = await store.beginStaging({
      identity: mustValidate(undeclaredPublicNpmIdentity(bytesOf("cap-body-2"), "pkg-cap2")),
    });
    expect(second).toMatchObject({ kind: "rejected", code: "staging_failed" });
    if (second.kind === "rejected") {
      expect(second.reason).toContain("cap");
    }
  });
});

// ---------------------------------------------------------------------------
// T010-DEFER-03 — R1-F7: evict bounded rejection instead of throw
// ---------------------------------------------------------------------------

describe("T010-DEFER-03 (R1-F7): evict with out-of-vocabulary input returns a bounded rejection", () => {
  it("out-of-vocab reason => zeroed-counter invalid_input rejection, never a throw", async () => {
    const store = makeStore(new MemBackend());
    const result = await store.evict({ reason: "because-i-said-so" as never });
    expect(result).toMatchObject({
      kind: "rejected",
      code: "invalid_input",
      scanned: 0,
      deleted: 0,
      skippedInUse: 0,
      freedBytes: 0,
    } as Partial<{ kind: string; code: string; scanned: number; deleted: number; skippedInUse: number; freedBytes: number }>);
    expect(rejectionOf(result).reason).toContain("bounded vocabulary");
  });

  it("malformed numeric bounds reject the same bounded way; valid evictions keep the legacy shape", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const badTarget = await store.evict({ reason: "storage_pressure", targetFreeBytes: -5 });
    expect(rejectionOf(badTarget)).toMatchObject({ kind: "rejected", code: "invalid_input" });
    const badMax = await store.evict({ reason: "manual_policy", maxObjects: 1.5 });
    expect(rejectionOf(badMax)).toMatchObject({ kind: "rejected", code: "invalid_input" });
    const badInput = await store.evict(null as never);
    expect(rejectionOf(badInput)).toMatchObject({ kind: "rejected", code: "invalid_input" });

    // The happy path keeps its exact legacy shape (no kind field added).
    const body = bytesOf("evict-happy-body");
    await admit(store, undeclaredPublicNpmIdentity(body, "pkg-evict"), body);
    const happy = await store.evict({ reason: "storage_pressure" });
    expect(happy).toMatchObject({ reason: "storage_pressure", deleted: 1, freedBytes: body.byteLength });
    expect((happy as { kind?: unknown }).kind).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// T010-DEFER-04 — R3-F1: abort-vs-writeStaging interleaving guard
// ---------------------------------------------------------------------------

describe("T010-DEFER-04 (R3-F1): abort racing an in-flight write discards once with no orphan bytes", () => {
  it("abort during the streaming write marks aborting; the write's settle path performs the single cleanup", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("abort-race-body");
    const identity = mustValidate(undeclaredPublicNpmIdentity(body, "pkg-abort"));

    let releaseMiddle!: () => void;
    const middle = new Promise<void>((resolve) => {
      releaseMiddle = resolve;
    });
    async function* slowBody(): AsyncIterable<Uint8Array> {
      yield body.subarray(0, 5);
      await middle; // the abort happens while the write is suspended here
      yield body.subarray(5);
    }

    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    const writePromise = store.writeStaging(begin.session, slowBody());
    // Let the write consume the first chunk and suspend at the gate.
    await new Promise<void>((resolve) => setTimeout(resolve, 10));

    const aborted = await store.abortStaging(begin.session, "caller aborted mid-write");
    expect(aborted).toEqual({ kind: "aborted" });

    releaseMiddle();
    const writeResult = await writePromise;
    expect(writeResult).toMatchObject({ kind: "rejected", code: "staging_failed" });
    if (writeResult.kind === "rejected") {
      expect(writeResult.reason).toContain("aborted");
    }

    // Exactly one discard, no orphan staging bytes, no publish-key exposure.
    expect(await backend.list(REUSE_V1_STAGING_PREFIX)).toEqual([]);
    expect(await backend.list("reuse/v1/public/")).toEqual([]);
    const discarded = store.listAccountingEvents().filter((e) => e.event === "staging_discarded");
    expect(discarded.length).toBe(1);

    // The session is terminal: any further use is a bounded rejection.
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "rejected", code: "staging_failed" });
  });

  it("a completeStaging racing the aborting session is refused bounded (no double publish path)", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("abort-race-2");
    const identity = mustValidate(undeclaredPublicNpmIdentity(body, "pkg-abort2"));
    let releaseMiddle!: () => void;
    const middle = new Promise<void>((resolve) => {
      releaseMiddle = resolve;
    });
    async function* slowBody(): AsyncIterable<Uint8Array> {
      yield body;
      await middle;
    }
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    const writePromise = store.writeStaging(begin.session, slowBody());
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    await store.abortStaging(begin.session);
    const complete = await store.completeStaging(begin.session);
    expect(complete).toMatchObject({ kind: "rejected", code: "staging_failed" });
    releaseMiddle();
    await writePromise;
    expect(await backend.list(REUSE_V1_STAGING_PREFIX)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T010-DEFER-05 — R3-F2: degraded publish path buffer re-hash
// ---------------------------------------------------------------------------

/**
 * Backend that corrupts STAGING reads (simulating bit-rot / a misbehaving
 * backend) and reports no sha256 in put metadata — the degraded publish path
 * can only rely on its own re-hash.
 */
class CorruptingGetBytesBackend extends MemBackend {
  private readonly corruptWith: (key: string) => Uint8Array | undefined;

  constructor(corruptWith: (key: string) => Uint8Array | undefined) {
    super();
    this.corruptWith = corruptWith;
  }

  override async getBytes(key: string): Promise<Uint8Array | undefined> {
    if (key.startsWith(REUSE_V1_STAGING_PREFIX)) {
      const replacement = this.corruptWith(key);
      if (replacement !== undefined) {
        return new Uint8Array(replacement); // same length, different bytes
      }
    }
    return super.getBytes(key);
  }

  override async put(key: string, data: Uint8Array | AsyncIterable<Uint8Array>, contentType?: string): Promise<StorageObjectMeta> {
    const meta = await super.put(key, data, contentType);
    return { size_bytes: meta.size_bytes, last_modified: meta.last_modified };
  }
}

describe("T010-DEFER-05 (R3-F2): the degraded publish path re-hashes the fetched buffer before publishing", () => {
  it("a corrupted staged read (sha512 identity, meta-less backend) aborts before the publish key is exposed", async () => {
    const body = bytesOf("degraded-rehash-body");
    const corrupted = new Uint8Array(body.length).fill(0x5a);
    const backend = new CorruptingGetBytesBackend(() => corrupted);
    // No streamSource => degraded getBytes publish path.
    const store = makeStore(backend);
    const identity = mustValidate({
      ...undeclaredPublicNpmIdentity(body, "pkg-rehash"),
      integrity: { algorithm: "sha512" as const, value: sha512HexOf(body), evidence_kind: "digest" as const },
    });
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    const write = await store.writeStaging(begin.session, body);
    if (write.kind !== "staged") throw new Error("write failed");
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "rejected", code: "verify_failed" });
    if (done.kind === "rejected") {
      expect(done.reason).toContain("re-hash");
    }
    // The publish key was never exposed; staging was cleaned by the failure path.
    expect(await backend.list("reuse/v1/public/")).toEqual([]);
    expect(await backend.list(REUSE_V1_STAGING_PREFIX)).toEqual([]);
  });

  it("an uncorrupted degraded publish still succeeds through the re-hash (symmetric integrity, no false reject)", async () => {
    const backend = new CorruptingGetBytesBackend(() => undefined); // corruption disabled
    const store = makeStore(backend);
    const body = bytesOf("degraded-ok-body");
    const identity = mustValidate({
      ...undeclaredPublicNpmIdentity(body, "pkg-rehash-ok"),
      integrity: { algorithm: "sha512" as const, value: sha512HexOf(body), evidence_kind: "digest" as const },
    });
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    const write = await store.writeStaging(begin.session, body);
    if (write.kind !== "staged") throw new Error("write failed");
    const done = await store.completeStaging(begin.session);
    expect(done.kind).toBe("published");
    if (done.kind === "published") {
      expect(done.publishPath).toBe("degraded_getbytes");
    }
  });
});

// ---------------------------------------------------------------------------
// T010-DEFER-06 — R3-F3: same-key concurrent dedup double-count
// ---------------------------------------------------------------------------

/** Publish-key puts block on a gate, for deterministic same-key interleaving. */
class GatedPublishBackend extends MemBackend {
  private gate: Promise<void> | null = null;

  setGate(gate: Promise<void>): void {
    this.gate = gate;
  }

  override async put(key: string, data: Uint8Array | AsyncIterable<Uint8Array>, contentType?: string): Promise<StorageObjectMeta> {
    if (key.startsWith("reuse/v1/public/")) {
      const gate = this.gate;
      if (gate != null) await gate;
    }
    return super.put(key, data, contentType);
  }
}

describe("T010-DEFER-06 (R3-F3): concurrent same-key completions count the admission exactly once", () => {
  it("two staged sessions for the same identity complete concurrently: one publish, one dedup, one admit event", async () => {
    const body = bytesOf("same-key-concurrent-body");
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });
    const backend = new GatedPublishBackend();
    backend.setGate(publishGate);
    const store = makeStore(backend);
    const identity = mustValidate(undeclaredPublicNpmIdentity(body, "pkg-dup"));

    const a = await store.beginStaging({ identity, stagingToken: "tok-a" });
    const b = await store.beginStaging({ identity, stagingToken: "tok-b" });
    if (a.kind !== "started" || b.kind !== "started") throw new Error("begins failed");
    const writeA = await store.writeStaging(a.session, body);
    const writeB = await store.writeStaging(b.session, body);
    if (writeA.kind !== "staged" || writeB.kind !== "staged") throw new Error("writes failed");

    const firstPromise = store.completeStaging(a.session);
    await new Promise<void>((resolve) => setTimeout(resolve, 10)); // first parked in the gated publish
    const secondPromise = store.completeStaging(b.session);
    releasePublish();
    const first = await firstPromise;
    const second = await secondPromise;

    expect(first.kind).toBe("published");
    expect(second.kind).toBe("published");
    if (first.kind === "published" && second.kind === "published") {
      expect(first.deduplicated).toBe(false);
      expect(second.deduplicated).toBe(true);
      expect(second.publicationSync).toMatchObject({ ok: true, dedup: true });
    }
    // The admission is counted EXACTLY once (single admit accounting event and
    // a truthful in-process ledger); both staging objects are cleaned.
    const admits = store.listAccountingEvents().filter((e) => e.event === "admit");
    expect(admits.length).toBe(1);
    const snapshot = await store.accountingSnapshot();
    expect(snapshot.admitted_bytes_total).toBe(body.byteLength);
    expect(await backend.list(REUSE_V1_STAGING_PREFIX)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T010-DEFER-07 — R3-F4: EVICT-04 discriminating cases
// ---------------------------------------------------------------------------

describe("T010-DEFER-07 (R3-F4): EVICT-04 discriminating cases — same digest, different scope/tenant", () => {
  it("an out-of-band re-admission probe of a DIFFERENT tenant's same-digest copy never clears an evicted marker", async () => {
    const backend = new MemBackend();
    const body = bytesOf("discriminating-same-digest-body");
    const store = makeStore(backend);

    // Two tenant copies of the same digest under different derived keys.
    await admit(store, tenantOciIdentity(body, "tenant-a"), body);
    await admit(store, tenantOciIdentity(body, "tenant-b"), body);

    // Evict only tenant A's copy.
    const evicted = await store.evict({ reason: "storage_pressure", scope: "tenant_private", tenantId: "tenant-a" });
    expect(evicted).toMatchObject({ deleted: 1 });

    // Out-of-band activity around B's identical digest (fresh instance probing
    // B's key) must not touch A's eviction marker: markers are keyed by key.
    const store2 = makeStore(backend);
    const beginB = await store2.beginStaging({ identity: mustValidate(tenantOciIdentity(body, "tenant-b")) });
    expect(beginB).toMatchObject({ kind: "already_present" });

    // A's marker survives: A's lookup still misses with its ONE-TIME refetch signal.
    const lookupA = await store.lookup({
      identity: mustValidate(tenantOciIdentity(body, "tenant-a")),
      requesterTenant: "tenant-a",
    });
    expect(lookupA).toMatchObject({ kind: "miss", code: "not_found" });
    const signals = store
      .listAccountingEvents()
      .filter((e) => e.event === "refetch_after_eviction" && e.tenantId === "tenant-a");
    expect(signals.length).toBe(1);

    // B still serves from its own key (no cross-key interference either way).
    const lookupB = await store.lookup({
      identity: mustValidate(tenantOciIdentity(body, "tenant-b")),
      requesterTenant: "tenant-b",
    });
    expect(lookupB).toMatchObject({ kind: "hit" });
  });

  it("a tenant lookup with the WRONG tenant binding is scope_denied even when the digest exists physically", async () => {
    const backend = new MemBackend();
    const body = bytesOf("discriminating-scope-body");
    const store = makeStore(backend);
    await admit(store, tenantOciIdentity(body, "tenant-a"), body);
    const wrongTenant = await store.lookup({
      identity: mustValidate(tenantOciIdentity(body, "tenant-a")),
      requesterTenant: "tenant-b",
    });
    expect(wrongTenant).toMatchObject({ kind: "rejected", code: "scope_denied" });
    const rightTenant = await store.lookup({
      identity: mustValidate(tenantOciIdentity(body, "tenant-a")),
      requesterTenant: "tenant-a",
    });
    expect(rightTenant).toMatchObject({ kind: "hit" });
  });
});
