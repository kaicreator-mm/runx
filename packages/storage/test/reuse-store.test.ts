/**
 * T-003 (#171) ReuseObjectStore oracle tests — shared reuse object store,
 * physical-byte accounting and eviction core (Frozen L2 §§4.4/9.1-9.6/11).
 *
 * Oracle ids are carried in the test names: T003-KEY-01, T003-NS-01,
 * T003-ADM-01/02, T003-READ-01/02, T003-ACC-01, T003-QUOTA-01,
 * T003-EVICT-01/02/03, T003-RESTART-01, T003-DURABLE-01, T003-FAIL-01.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  validateReusableArtifactIdentity,
  type ReusableArtifactIdentity,
  type ValidatedReusableArtifactIdentity,
} from "@ecf/contracts";
import { MemBackend } from "../src/mem.ts";
import { ReuseObjectStore, type ReuseSinkResult } from "../src/reuse-store.ts";
import {
  REUSE_ROOT_PREFIX,
  REUSE_V1_PUBLIC_PREFIX,
  REUSE_V1_STAGING_PREFIX,
  REUSE_V1_TENANTS_PREFIX,
  reuseKeyForIdentity,
} from "../src/reuse-keys.ts";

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

/** Explicit-size bodies keep accounting assertions exact. */
function bodyOfSize(n: number, fill = 0x61): Uint8Array {
  return Buffer.alloc(n, fill);
}

/** Public npm-tarball identity input (T-001 valid: public authority + shared_public). */
function publicNpmIdentity(body: Uint8Array): ReusableArtifactIdentity {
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
      package_name: "left-pad",
      package_version: "1.3.0",
      resolved_tarball_url: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
    },
    integrity: { algorithm: "sha256", value: sha256HexOf(body), evidence_kind: "digest" },
    sharing_scope: "shared_public",
  };
}

/** Public npm-tarball identity carrying sha512 integrity (contract-supported). */
function publicNpmSha512Identity(body: Uint8Array): ReusableArtifactIdentity {
  return {
    ...publicNpmIdentity(body),
    integrity: { algorithm: "sha512", value: sha512HexOf(body), evidence_kind: "digest" },
  };
}

/** Tenant-private oci-blob identity input (T-001 valid: tenant binding participates). */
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
    integrity: {
      algorithm: "sha256",
      value: sha256HexOf(body),
      evidence_kind: "verified_body_hash",
    },
    sharing_scope: "tenant_private",
    tenant_id: tenantId,
  };
}

function localEphemeralIdentity(body: Uint8Array): ReusableArtifactIdentity {  return {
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
      package_name: "left-pad",
      package_version: "1.3.0",
      resolved_tarball_url: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
    },
    integrity: { algorithm: "sha256", value: sha256HexOf(body), evidence_kind: "digest" },
    sharing_scope: "local_ephemeral",
  };
}

/** Validate a fixture; a broken fixture is a test bug, not a store behavior. */
function mustValidate(input: unknown): ValidatedReusableArtifactIdentity {
  const validated = validateReusableArtifactIdentity(input);
  if (!validated.ok) throw new Error(`fixture rejected: ${validated.code}: ${validated.reason}`);
  return validated.identity;
}

interface StoreDeps {
  budgets?: ConstructorParameters<typeof ReuseObjectStore>[0]["budgets"];
  streamSource?: ConstructorParameters<typeof ReuseObjectStore>[0]["streamSource"];
  publicationSink?: ConstructorParameters<typeof ReuseObjectStore>[0]["publicationSink"];
}

function makeStore(backend: MemBackend, deps: StoreDeps = {}): ReuseObjectStore {
  return new ReuseObjectStore({ backend, ...deps });
}

/** Happy-path admission helper; throws on any bounded rejection (test bug). */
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

/** Chunks a byte array into bounded-size async pieces. */
async function* chunked(body: Uint8Array, size: number): AsyncIterable<Uint8Array> {
  for (let offset = 0; offset < body.byteLength; offset += size) {
    yield body.subarray(offset, offset + size);
  }
}

const BOUNDED_CODES = new Set([
  "staging_failed",
  "verify_failed",
  "not_found",
  "scope_denied",
  "quota_exceeded",
  "in_use",
]);

/** A backend that mirrors writes for a native-stream capability and can count read-path getBytes calls. */
class ReadProbeBackend extends MemBackend {
  getBytesCalls = 0;
  private counting = false;
  /** Public for tests: allows tampering with what a stream-capable read would serve. */
  readonly mirror = new Map<string, Uint8Array>();

  startCounting(): void {
    this.counting = true;
    this.getBytesCalls = 0;
  }

  override async put(
    key: string,
    data: Uint8Array | AsyncIterable<Uint8Array>,
    contentType?: string,
  ) {
    const meta = await super.put(key, data, contentType);
    const stored = await super.getBytes(key);
    if (stored !== undefined) this.mirror.set(key, stored);
    return meta;
  }

  override async getBytes(key: string): Promise<Uint8Array | undefined> {
    if (this.counting) this.getBytesCalls += 1;
    return super.getBytes(key);
  }

  /** Native chunked-read capability over the mirrored bytes. */
  getStream(key: string): AsyncIterable<Uint8Array> | undefined {
    const bytes = this.mirror.get(key);
    if (bytes === undefined) return undefined;
    return chunked(bytes, 16);
  }
}

// ---------------------------------------------------------------------------

describe("T003-KEY-01: versioned typed-identity-derived reuse keys (L2 §4.4)", () => {
  it("derives public keys as reuse/v1/public/{ecosystem}/{alg}/{digest}", () => {
    const body = bytesOf("public-npm-tarball-body");
    const identity = mustValidate(publicNpmIdentity(body));
    expect(reuseKeyForIdentity(identity)).toBe(
      `${REUSE_V1_PUBLIC_PREFIX}npm/sha256/${identity.integrity.value}`,
    );
    expect(reuseKeyForIdentity(identity)).toBe(
      `reuse/v1/public/npm/sha256/${sha256HexOf(body)}`,
    );
  });

  it("derives tenant keys as reuse/v1/tenants/{tenant}/{authority}/{ecosystem}/{alg}/{digest}", () => {
    const body = bytesOf("tenant-private-oci-blob-body");
    const identity = mustValidate(tenantOciIdentity(body, "tenant-a"));
    expect(reuseKeyForIdentity(identity)).toBe(
      `${REUSE_V1_TENANTS_PREFIX}tenant-a/docker-hub/oci/sha256/${identity.integrity.value}`,
    );
  });

  it("carries the integrity algorithm segment (sha512 stays distinct from sha256)", () => {
    const body = bytesOf("sha512-body");
    const raw = publicNpmIdentity(body);
    const identity = mustValidate({
      ...raw,
      integrity: { algorithm: "sha512", value: sha512HexOf(body), evidence_kind: "digest" },
    });
    expect(reuseKeyForIdentity(identity)).toBe(
      `reuse/v1/public/npm/sha512/${sha512HexOf(body)}`,
    );
  });

  it("is deterministic per validated identity and all keys live under reuse/", () => {
    const body = bytesOf("deterministic-body");
    const identity = mustValidate(tenantOciIdentity(body, "tenant-a"));
    expect(reuseKeyForIdentity(identity)).toBe(reuseKeyForIdentity(identity));
    expect(reuseKeyForIdentity(identity).startsWith(REUSE_ROOT_PREFIX)).toBe(true);
  });

  it("rejects local_ephemeral identities (never admitted to the shared store)", () => {
    const identity = mustValidate(localEphemeralIdentity(bytesOf("ephemeral")));
    expect(() => reuseKeyForIdentity(identity)).toThrowError(/local_ephemeral/);
  });

  it("physical key is never the authorization decision (key equality alone insufficient)", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("tenant-secret-body");
    const identity = mustValidate(tenantOciIdentity(body, "tenant-a"));
    const { key } = await admit(store, identity, body);
    // The physical key exists and even resolves bytes on the backend...
    expect(await backend.getBytes(key)).toBeDefined();
    // ...but a requester that only knows the key's identity with the wrong
    // tenant is still denied: the key itself grants nothing.
    const denied = await store.lookup({ identity, requesterTenant: "tenant-b" });
    expect(denied).toMatchObject({ kind: "rejected", code: "scope_denied" });
    const anonymous = await store.lookup({ identity, requesterTenant: null });
    expect(anonymous).toMatchObject({ kind: "rejected", code: "scope_denied" });
  });
});

describe("T003-NS-01: reuse namespaces live only under the dedicated reuse/ prefix", () => {
  it("reuse listing and eviction are structurally unreachable into durable Product namespaces", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);

    // Durable Product namespaces (§9.2): jobs/…, evidence/…, artifact/…, runtime/…, caches/…
    const durableKeys = [
      "jobs/j1/artifacts/out.txt",
      "jobs/j1/logs/build.log",
      "jobs/j1/source/app.tgz",
      "evidence/j1/bundle.json",
      "artifact/checkpoint/c1/state.bin",
      "runtime/r1/blob.bin",
      "caches/tenants/acme/npm/deadbeef",
    ];
    for (const key of durableKeys) {
      await backend.put(key, Buffer.from(`durable:${key}`));
    }

    const publicBody = bodyOfSize(60, 0x62);
    const tenantBody = bodyOfSize(40, 0x63);
    await admit(store, publicNpmIdentity(publicBody), publicBody);
    await admit(store, tenantOciIdentity(tenantBody, "tenant-a"), tenantBody);

    // Enumeration scope: the reuse listing surface only ever yields reuse/ keys.
    const listed = await store.listReuse();
    expect(listed.kind).toBe("ok");
    if (listed.kind !== "ok") return;
    expect(listed.keys.length).toBe(2);
    expect(listed.keys.every((k) => k.startsWith(REUSE_ROOT_PREFIX))).toBe(true);

    // Enumerating durable namespaces through the reuse surface is a bounded reject.
    for (const prefix of ["jobs/", "evidence/", "artifact/", "runtime/", "caches/", "", "jobs"]) {
      const result = await store.listReuse(prefix);
      expect(result).toMatchObject({ kind: "rejected", code: "scope_denied" });
    }

    // Pressure eviction touching "everything" still only deletes reuse/ objects.
    const eviction = await store.evict({ reason: "storage_pressure" });
    expect(eviction.deleted).toBe(2);
    const afterEviction = await store.listReuse();
    expect(afterEviction.kind === "ok" && afterEviction.keys.length === 0).toBe(true);
    for (const key of durableKeys) {
      expect(await backend.getBytes(key)).toBeDefined();
    }
  });
});

describe("T003-ADM-01: streaming admission with verify-before-publish", () => {
  it("streams body to staging while hashing; publishes only after integrity verification", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("stream-chunk-AA stream-chunk-BB stream-chunk-CC stream-chunk-DD");
    const identity = mustValidate(publicNpmIdentity(body));

    const begin = await store.beginStaging({ identity });
    expect(begin.kind).toBe("started");
    if (begin.kind !== "started") return;
    expect(begin.stagingKey.startsWith(REUSE_V1_STAGING_PREFIX)).toBe(true);

    // While staging: only the staging object exists; lookup misses.
    const staged = await store.writeStaging(begin.session, chunked(body, 16));
    expect(staged).toMatchObject({ kind: "staged", stagedBytes: body.byteLength });
    const stagingList = await store.listReuse(REUSE_V1_STAGING_PREFIX);
    expect(stagingList.kind === "ok" && stagingList.keys).toEqual([begin.stagingKey]);
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "miss",
      code: "not_found",
    });

    // Verified digest => publish; staging is cleaned and the body becomes servable.
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({
      kind: "published",
      sizeBytes: body.byteLength,
    });
    if (done.kind !== "published") return;
    expect(done.key).toBe(reuseKeyForIdentity(identity));
    expect(await backend.getBytes(begin.stagingKey)).toBeUndefined();
    const hit = await store.lookup({ identity, requesterTenant: null });
    expect(hit.kind).toBe("hit");
    const read = await store.readScoped({ identity, requesterTenant: null });
    expect(read.kind).toBe("hit");
    if (read.kind !== "hit") throw new Error("readScoped missed after publish");
    // Unconditional on the native path: a regression to undefined bytes must fail.
    expect(read.bytes).toBeDefined();
    expect(Buffer.from(read.bytes).equals(Buffer.from(body))).toBe(true);
  });

  it("unverified/incomplete staging is never published or served", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("never-completed-body");
    const identity = mustValidate(publicNpmIdentity(body));

    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    // Abandon: caller aborts instead of completing.
    await expect(store.abortStaging(begin.session, "caller changed its mind")).resolves.toMatchObject(
      { kind: "aborted" },
    );
    expect(await backend.getBytes(begin.stagingKey)).toBeUndefined();
    expect(await backend.getBytes(reuseKeyForIdentity(identity))).toBeUndefined();
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "miss",
      code: "not_found",
    });
  });

  it("admission of an already-present identity is idempotent and does not double-count bytes", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("dedup-body");
    const identity = mustValidate(publicNpmIdentity(body));
    await admit(store, identity, body);
    const before = await store.accountingSnapshot();

    const begin = await store.beginStaging({ identity });
    expect(begin).toMatchObject({ kind: "already_present", key: reuseKeyForIdentity(identity) });
    const after = await store.accountingSnapshot();
    expect(after.current_measured_physical_bytes).toBe(before.current_measured_physical_bytes);
  });
});

describe("T003-ADM-02: corrupt body => bounded reject, no publication, staging cleaned", () => {
  it("hash mismatch detected at verification rejects and cleans staging", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const expected = bytesOf("expected-body-with-known-digest");
    const identity = mustValidate(publicNpmIdentity(expected));
    const corrupt = bytesOf("totally-different-corrupt-body!!");

    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    const write = await store.writeStaging(begin.session, corrupt);
    expect(write).toMatchObject({ kind: "staged" });
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "rejected", code: "verify_failed" });
    if (done.kind !== "rejected") return;
    expect(done.reason).toEqual(expect.stringContaining("digest"));
    // No publication, staging cleaned.
    expect(await backend.getBytes(reuseKeyForIdentity(identity))).toBeUndefined();
    const stagingList = await store.listReuse(REUSE_V1_STAGING_PREFIX);
    expect(stagingList.kind === "ok" && stagingList.keys).toEqual([]);
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "miss",
    });
  });

  it("mid-stream size overflow against declared size_bytes fails fast and cleans staging", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const raw = publicNpmIdentity(bodyOfSize(16));
    const identity = mustValidate({ ...raw, size_bytes: 4 });

    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    const write = await store.writeStaging(begin.session, bodyOfSize(16));
    expect(write).toMatchObject({ kind: "rejected", code: "verify_failed" });
    if (write.kind !== "rejected") return;
    expect(write.reason).toEqual(expect.stringContaining("size_bytes"));
    const stagingList = await store.listReuse(REUSE_V1_STAGING_PREFIX);
    expect(stagingList.kind === "ok" && stagingList.keys).toEqual([]);
  });

  it("backend/source failure mid-stream surfaces as bounded staging_failed with staging cleaned", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const identity = mustValidate(publicNpmIdentity(bytesOf("source-failure-body")));

    async function* brokenSource(): AsyncIterable<Uint8Array> {
      yield bytesOf("first-chunk");
      throw new Error("simulated source I/O failure");
    }

    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    const write = await store.writeStaging(begin.session, brokenSource());
    expect(write).toMatchObject({ kind: "rejected", code: "staging_failed" });
    const stagingList = await store.listReuse(REUSE_V1_STAGING_PREFIX);
    expect(stagingList.kind === "ok" && stagingList.keys).toEqual([]);
  });
});

describe("T003-READ-01: scoped exact lookup serves only on scope+tenant match", () => {
  it("serves the matching tenant and denies cross-tenant and anonymous scope", async () => {
    const store = makeStore(new MemBackend());
    const body = bytesOf("tenant-a-only-body");
    const identity = mustValidate(tenantOciIdentity(body, "tenant-a"));
    await admit(store, identity, body);

    await expect(store.lookup({ identity, requesterTenant: "tenant-a" })).resolves.toMatchObject({
      kind: "hit",
      scope: "tenant_private",
      tenantId: "tenant-a",
      sizeBytes: body.byteLength,
    });
    await expect(store.lookup({ identity, requesterTenant: "tenant-b" })).resolves.toMatchObject({
      kind: "rejected",
      code: "scope_denied",
    });
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "rejected",
      code: "scope_denied",
    });

    const readDenied = await store.readScoped({ identity, requesterTenant: "tenant-b" });
    expect(readDenied).toMatchObject({ kind: "rejected", code: "scope_denied" });
    const readOk = await store.readScoped({ identity, requesterTenant: "tenant-a" });
    expect(readOk.kind).toBe("hit");
    if (readOk.kind !== "hit") throw new Error("readScoped missed for the owning tenant");
    expect(readOk.bytes).toBeDefined();
    expect(Buffer.from(readOk.bytes).equals(Buffer.from(body))).toBe(true);
  });

  it("cross-scope identity with the same digest never reaches the private object", async () => {
    const store = makeStore(new MemBackend());
    const body = bytesOf("private-bytes-masquerade");
    const privateIdentity = mustValidate(tenantOciIdentity(body, "tenant-a"));
    await admit(store, privateIdentity, body);

    // Same bytes, but re-branded as shared_public via a public authority: the
    // resulting physical key/fingerprint differ and the lookup must miss.
    const publicIdentity = mustValidate(publicNpmIdentity(body));
    await expect(
      store.lookup({ identity: publicIdentity, requesterTenant: null }),
    ).resolves.toMatchObject({ kind: "miss", code: "not_found" });
    // And the private object is still intact for its own tenant.
    await expect(
      store.lookup({ identity: privateIdentity, requesterTenant: "tenant-a" }),
    ).resolves.toMatchObject({ kind: "hit" });
  });

  it("shared_public objects are visible to any requester tenant", async () => {
    const store = makeStore(new MemBackend());
    const body = bytesOf("public-shared-body");
    const identity = mustValidate(publicNpmIdentity(body));
    await admit(store, identity, body);
    for (const requester of [null, "tenant-a", "tenant-b"]) {
      await expect(store.lookup({ identity, requesterTenant: requester })).resolves.toMatchObject({
        kind: "hit",
      });
    }
  });
});

describe("T003-READ-02: streaming read path exists without getBytes()", () => {
  it("openScopedStream serves through the stream source without calling getBytes", async () => {
    const backend = new ReadProbeBackend();
    const store = makeStore(backend, { streamSource: backend });
    const body = bytesOf("0123456789abcdef0123456789abcdef0123456789abcdef"); // 48 bytes
    const identity = mustValidate(publicNpmIdentity(body));
    await admit(store, identity, body);

    backend.startCounting();
    const opened = await store.openScopedStream({ identity, requesterTenant: null });
    expect(opened).toMatchObject({ kind: "hit", sizeBytes: body.byteLength });
    if (opened.kind !== "hit") return;
    expect(opened.bytes).toBeUndefined(); // no full-buffering on this path

    const collected: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of opened.stream) {
      collected.push(chunk);
      total += chunk.byteLength;
    }
    expect(total).toBe(body.byteLength);
    expect(Buffer.concat(collected.map((c) => Buffer.from(c))).equals(Buffer.from(body))).toBe(
      true,
    );
    // The serve went through the stream capability, never getBytes().
    expect(backend.getBytesCalls).toBe(0);
    // Lease auto-released after the stream completes: object evictable again.
    const eviction = await store.evict({ reason: "storage_pressure" });
    expect(eviction).toMatchObject({ deleted: 1, skippedInUse: 0, freedBytes: body.byteLength });
  });

  it("falls back to a bounded degraded stream when no native stream capability exists", async () => {
    const store = makeStore(new MemBackend());
    const body = bytesOf("degraded-fallback-body");
    const identity = mustValidate(publicNpmIdentity(body));
    await admit(store, identity, body);
    const opened = await store.openScopedStream({ identity, requesterTenant: null });
    expect(opened.kind).toBe("hit");
    if (opened.kind !== "hit") return;
    const chunks: Uint8Array[] = [];
    for await (const chunk of opened.stream) chunks.push(chunk);
    expect(Buffer.concat(chunks.map((c) => Buffer.from(c))).equals(Buffer.from(body))).toBe(true);
  });
});

describe("T003-ACC-01: physical-byte accounting on admit/evict (§9.6)", () => {
  it("records truthful retained bytes per scope and reconciles deltas with physical state", async () => {
    const store = makeStore(new MemBackend());
    const publicBody = bodyOfSize(60, 0x64);
    const tenantBody = bodyOfSize(40, 0x65);

    await admit(store, publicNpmIdentity(publicBody), publicBody);
    await admit(store, tenantOciIdentity(tenantBody, "tenant-a"), tenantBody);

    const snapshot = await store.accountingSnapshot();
    expect(snapshot.measurement_quality).toBe("exact");
    expect(snapshot.current_measured_physical_bytes).toBe(100);
    expect(snapshot.shared_public_bytes).toBe(60);
    expect(snapshot.tenant_private_bytes).toBe(40);
    expect(snapshot.per_tenant_private_bytes).toEqual({ "tenant-a": 40 });
    expect(snapshot.staging_bytes).toBe(0);
    expect(snapshot.admitted_bytes_total).toBe(100);
    // Native-observable bytes are not measurable here: null, never fabricated.
    expect(snapshot.native_observable_bytes).toBeNull();

    // Accounting events: admit deltas and running physical totals.
    const events = store.listAccountingEvents();
    const admitEvents = events.filter((e) => e.event === "admit");
    expect(admitEvents.map((e) => e.physical_retained_delta_bytes)).toEqual([60, 40]);
    expect(admitEvents.map((e) => e.current_measured_physical_bytes)).toEqual([60, 100]);

    // Eviction records freed bytes and the physical total follows truthfully.
    const eviction = await store.evict({
      reason: "storage_pressure",
      scope: "tenant_private",
    });
    expect(eviction.freedBytes).toBe(40);
    const after = await store.accountingSnapshot();
    expect(after.current_measured_physical_bytes).toBe(60);
    expect(after.tenant_private_bytes).toBe(0);
    expect(after.evicted_bytes_total).toBe(40);
  });

  it("admission events carry scope/tenant/fingerprint facts and exact quality", async () => {
    const store = makeStore(new MemBackend());
    const body = bodyOfSize(24, 0x66);
    const identity = mustValidate(tenantOciIdentity(body, "tenant-a"));
    const { fingerprint } = await admit(store, identity, body);
    // Admission events: admit deltas and running physical totals (second block re-checked below).
    const admitEvent = store.listAccountingEvents().find((e) => e.event === "admit");
    expect(admitEvent).toMatchObject({
      scope: "tenant_private",
      tenantId: "tenant-a",
      fingerprint,
      physical_retained_delta_bytes: 24,
      measurement_quality: "exact",
      eviction_reason: null,
    });
  });
});

describe("T003-QUOTA-01: per-tenant and global shared budget enforcement on admission", () => {
  it("rejects over-quota admission with a budget reason and never deletes durable state", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend, { budgets: { globalMaxBytes: 100 } });
    await backend.put("jobs/j1/artifacts/keep.txt", Buffer.from("durable"));

    await admit(store, publicNpmIdentity(bodyOfSize(60, 0x67)), bodyOfSize(60, 0x67));

    // Second admission would take the shared store to 120 > 100: bounded reject.
    const overBody = bodyOfSize(60, 0x68);
    const overIdentity = mustValidate(publicNpmIdentity(overBody));
    const begin = await store.beginStaging({ identity: overIdentity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, overBody);
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "rejected", code: "quota_exceeded" });
    if (done.kind !== "rejected") return;
    expect(done.reason).toEqual(expect.stringContaining("global"));
    // Staging cleaned; the previously admitted object and durable state remain.
    const bodies = await store.listReuse();
    expect(bodies.kind === "ok" && bodies.keys.length).toBe(1);
    expect(await backend.getBytes("jobs/j1/artifacts/keep.txt")).toBeDefined();
  });

  it("per-tenant budget is enforced per tenant without touching other tenants", async () => {
    const store = makeStore(new MemBackend(), { budgets: { perTenantMaxBytes: 50 } });
    await admit(store, tenantOciIdentity(bodyOfSize(40, 0x69), "tenant-a"), bodyOfSize(40, 0x69));

    const overA = bodyOfSize(40, 0x6a);
    const overIdentityA = mustValidate(tenantOciIdentity(overA, "tenant-a"));
    const beginA = await store.beginStaging({ identity: overIdentityA });
    if (beginA.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(beginA.session, overA);
    await expect(store.completeStaging(beginA.session)).resolves.toMatchObject({
      kind: "rejected",
      code: "quota_exceeded",
    });

    // tenant-b has its own empty budget: same-sized object admits fine.
    await admit(store, tenantOciIdentity(bodyOfSize(40, 0x6b), "tenant-b"), bodyOfSize(40, 0x6b));
    const snapshot = await store.accountingSnapshot();
    // tenant-a's first object was admitted under budget and stays; only its
    // second (over-budget) admission was rejected.
    expect(snapshot.per_tenant_private_bytes).toEqual({ "tenant-a": 40, "tenant-b": 40 });
  });

  it("per-object budget rejects oversized single admissions", async () => {
    const store = makeStore(new MemBackend(), { budgets: { maxObjectBytes: 10 } });
    const big = bodyOfSize(32, 0x6c);
    const identity = mustValidate(publicNpmIdentity(big));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, big);
    await expect(store.completeStaging(begin.session)).resolves.toMatchObject({
      kind: "rejected",
      code: "quota_exceeded",
    });
  });
});

describe("T003-EVICT-01: pressure eviction selects only reuse-namespace objects", () => {
  it("evicts LRU reuse objects with bounded reason and byte facts; durable state untouched", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    await backend.put("jobs/j9/artifacts/precious.bin", Buffer.from("durable-bytes"));

    const bodyA = bodyOfSize(30, 0x70);
    const bodyB = bodyOfSize(20, 0x71);
    const bodyC = bodyOfSize(10, 0x72);
    await admit(store, publicNpmIdentity(bodyA), bodyA);
    await admit(store, tenantOciIdentity(bodyB, "tenant-a"), bodyB);
    await admit(store, tenantOciIdentity(bodyC, "tenant-a"), bodyC);

    // Pin C so pressure eviction must skip it.
    const cIdentity = mustValidate(tenantOciIdentity(bodyC, "tenant-a"));
    const cKey = reuseKeyForIdentity(cIdentity);
    const acquired = await store.acquireLease({ key: cKey });
    expect(acquired.kind).toBe("acquired");
    if (acquired.kind !== "acquired") return;
    const lease = acquired.lease;

    const eviction = await store.evict({ reason: "storage_pressure", targetFreeBytes: 1000 });
    expect(eviction.reason).toBe("storage_pressure");
    expect(eviction.deleted).toBe(2);
    expect(eviction.skippedInUse).toBe(1);
    expect(eviction.freedBytes).toBe(50); // 30 + 20, the pinned 10-byte object survives

    expect(await backend.getBytes("jobs/j9/artifacts/precious.bin")).toBeDefined();
    expect(await backend.head(cKey)).toBeDefined();
    const bodies = await store.listReuse();
    expect(bodies.kind === "ok" && bodies.keys).toEqual([cKey]);

    const evictEvents = store.listAccountingEvents().filter((e) => e.event === "evict");
    expect(evictEvents.map((e) => e.bytes_freed).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
      20, 30,
    ]);
    expect(evictEvents.every((e) => e.eviction_reason === "storage_pressure")).toBe(true);
    expect(evictEvents.every((e) => e.measurement_quality === "exact")).toBe(true);
    lease.release();
  });
});

describe("T003-EVICT-02: in-flight lease/pin prevents truncation of an active serve", () => {
  it("physical delete is refused while pinned; serve completes; evictable after release", async () => {
    const backend = new MemBackend();
    const streamSource = {
      getStream(key: string): AsyncIterable<Uint8Array> | undefined {
        return undefined; // exercise the degraded path; pinning is what matters here
      },
    };
    const store = makeStore(backend, { streamSource });
    const body = bytesOf("in-flight-body-being-served");
    const identity = mustValidate(publicNpmIdentity(body));
    const { key } = await admit(store, identity, body);

    const opened = await store.openScopedStream({ identity, requesterTenant: null });
    expect(opened.kind).toBe("hit");
    if (opened.kind !== "hit") return;

    // While the stream lease is open, eviction and keyed delete must refuse.
    const blockedEviction = await store.evict({ reason: "storage_pressure", targetFreeBytes: 100 });
    expect(blockedEviction).toMatchObject({ deleted: 0, skippedInUse: 1 });
    expect(await backend.head(key)).toBeDefined();
    const blockedDelete = await store.deleteReuseKey(key);
    expect(blockedDelete).toMatchObject({ kind: "rejected", code: "in_use" });
    expect(await backend.head(key)).toBeDefined();

    // The serve completes in full — nothing truncated the body.
    const chunks: Uint8Array[] = [];
    for await (const chunk of opened.stream) chunks.push(chunk);
    expect(Buffer.concat(chunks.map((c) => Buffer.from(c))).equals(Buffer.from(body))).toBe(true);

    // After the stream completes the lease is gone: object becomes evictable.
    const eviction = await store.evict({ reason: "storage_quota", targetFreeBytes: body.byteLength });
    expect(eviction).toMatchObject({ deleted: 1, skippedInUse: 0, freedBytes: body.byteLength });
    expect(await backend.head(key)).toBeUndefined();
  });

  it("manual leases pin until released", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("manual-lease-body");
    const identity = mustValidate(publicNpmIdentity(body));
    const { key } = await admit(store, identity, body);

    const manualLease = await store.acquireLease({ key, holder: "resolver-task-1" });
    if (manualLease.kind !== "acquired") throw new Error("lease failed");
    await expect(store.evict({ reason: "manual_policy" })).resolves.toMatchObject({
      deleted: 0,
      skippedInUse: 1,
    });
    manualLease.lease.release();
    await expect(store.evict({ reason: "manual_policy" })).resolves.toMatchObject({
      deleted: 1,
      skippedInUse: 0,
    });
  });
});

describe("T003-EVICT-03: refetch-after-eviction signal keeps savings honest", () => {
  it("records the signal hook when an evicted identity is requested again", async () => {
    const store = makeStore(new MemBackend());
    const body = bytesOf("refetch-signal-body");
    const identity = mustValidate(publicNpmIdentity(body));
    const { fingerprint } = await admit(store, identity, body);
    await expect(store.evict({ reason: "storage_pressure" })).resolves.toMatchObject({ deleted: 1 });

    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "miss",
      code: "not_found",
    });
    const events = store.listAccountingEvents();
    const signals = events.filter((e) => e.event === "refetch_after_eviction");
    expect(signals.length).toBe(1);
    expect(signals[0]).toMatchObject({
      fingerprint,
      scope: "shared_public",
      tenantId: null,
      measurement_quality: "exact",
    });
    const snapshot = await store.accountingSnapshot();
    expect(snapshot.refetch_after_eviction_events).toBe(1);

    // Repeated misses do not multiply the signal for the same eviction...
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "miss",
    });
    expect((await store.accountingSnapshot()).refetch_after_eviction_events).toBe(1);

    // ...until re-admission resets it.
    await admit(store, identity, body);
    await expect(store.evict({ reason: "storage_quota" })).resolves.toMatchObject({ deleted: 1 });
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "miss",
    });
    const signals2 = store
      .listAccountingEvents()
      .filter((e) => e.event === "refetch_after_eviction");
    expect(signals2.length).toBe(2);
  });
});

describe("T003-RESTART-01: reopen reconciles accounting with actual stored bytes", () => {
  it("a fresh store over the same backend measures the truth without fabricating history", async () => {
    const backend = new MemBackend();
    const store1 = makeStore(backend);
    await admit(store1, publicNpmIdentity(bodyOfSize(60, 0x73)), bodyOfSize(60, 0x73));
    await admit(store1, tenantOciIdentity(bodyOfSize(40, 0x74), "tenant-a"), bodyOfSize(40, 0x74));
    await store1.evict({ reason: "manual_policy", scope: "tenant_private" });
    expect((await store1.accountingSnapshot()).current_measured_physical_bytes).toBe(60);

    // "Restart": a fresh store instance over the same (persistent) backend.
    const store2 = makeStore(backend);
    const reopened = await store2.accountingSnapshot();
    expect(reopened.measurement_quality).toBe("exact");
    expect(reopened.current_measured_physical_bytes).toBe(60); // reconciled from physical heads
    expect(reopened.shared_public_bytes).toBe(60);
    expect(reopened.tenant_private_bytes).toBe(0);
    // In-process history is unavailable after restart and stays null (never fabricated).
    expect(reopened.admitted_bytes_total).toBeNull();
    expect(reopened.evicted_bytes_total).toBeNull();
    expect(reopened.refetch_after_eviction_events).toBeNull();

    // New admissions in the reopened process are measured from real zero.
    await admit(store2, publicNpmIdentity(bodyOfSize(10, 0x75)), bodyOfSize(10, 0x75));
    const afterAdmission = await store2.accountingSnapshot();
    expect(afterAdmission.admitted_bytes_total).toBe(10);
    expect(afterAdmission.current_measured_physical_bytes).toBe(70);
  });
});

describe("T003-DURABLE-01: no API path deletes durable Product namespaces", () => {
  it("keyed deletion and enumeration outside reuse/ are bounded rejects", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const durableKeys = [
      "jobs/j1/artifacts/out.txt",
      "evidence/j1/bundle.json",
      "artifact/checkpoint/c1/state.bin",
      "runtime/r1/blob.bin",
      "caches/tenants/acme/npm/deadbeef",
    ];
    for (const key of durableKeys) await backend.put(key, Buffer.from("durable"));

    for (const key of durableKeys) {
      const result = await store.deleteReuseKey(key);
      expect(result).toMatchObject({ kind: "rejected", code: "scope_denied" });
      expect(await backend.getBytes(key)).toBeDefined();
    }
    // Absolute / traversal-shaped keys are equally refused, not coerced.
    expect(await store.deleteReuseKey("/etc/passwd")).toMatchObject({
      kind: "rejected",
      code: "scope_denied",
    });
    expect(await store.deleteReuseKey("reuse/../jobs/j1/artifacts/out.txt")).toMatchObject({
      kind: "rejected",
      code: "scope_denied",
    });
    // A syntactically valid reuse key that does not exist is a bounded miss.
    expect(await store.deleteReuseKey(`${REUSE_V1_PUBLIC_PREFIX}npm/sha256/${"0".repeat(64)}`))
      .toMatchObject({ kind: "rejected", code: "not_found" });
  });
});

describe("T003-FAIL-01: bounded failure codes; no deep errors cross the API boundary", () => {
  it("maps every store failure onto the closed code vocabulary", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend, { budgets: { globalMaxBytes: 16 } });
    const goodBody = bodyOfSize(10, 0x76);
    const goodIdentity = mustValidate(publicNpmIdentity(goodBody));
    const { key } = await admit(store, goodIdentity, goodBody);

    const observed: { op: string; code: string; reason: string }[] = [];
    function record(op: string, result: { code: string; reason: string }): void {
      observed.push({ op, code: result.code, reason: result.reason });
    }

    // staging_failed: invalid identity at admission.
    const invalidBegin = await store.beginStaging({ identity: { broken: true } });
    expect(invalidBegin.kind).toBe("rejected");
    if (invalidBegin.kind === "rejected") record("beginStaging(invalid identity)", invalidBegin);

    // staging_failed: local_ephemeral is never admitted.
    const ephemeralBegin = await store.beginStaging({
      identity: mustValidate(localEphemeralIdentity(bytesOf("x"))),
    });
    expect(ephemeralBegin.kind).toBe("rejected");
    if (ephemeralBegin.kind === "rejected") record("beginStaging(local_ephemeral)", ephemeralBegin);

    // staging_failed: completing a session that never staged a body.
    const fresh = mustValidate(publicNpmIdentity(bytesOf("fresh-body-never-written")));
    const freshBegin = await store.beginStaging({ identity: fresh });
    if (freshBegin.kind !== "started") throw new Error("begin failed");
    const emptyComplete = await store.completeStaging(freshBegin.session);
    expect(emptyComplete.kind).toBe("rejected");
    if (emptyComplete.kind === "rejected") record("completeStaging(no body)", emptyComplete);

    // verify_failed: corrupt body.
    const corruptIdentity = mustValidate(publicNpmIdentity(bytesOf("verify-fail-expected")));
    const corruptBegin = await store.beginStaging({ identity: corruptIdentity });
    if (corruptBegin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(corruptBegin.session, bytesOf("verify-fail-actual-mismatch"));
    const corruptDone = await store.completeStaging(corruptBegin.session);
    expect(corruptDone.kind).toBe("rejected");
    if (corruptDone.kind === "rejected") record("completeStaging(corrupt)", corruptDone);

    // not_found: lookup of an unknown identity.
    const unknown = await store.lookup({
      identity: mustValidate(publicNpmIdentity(bytesOf("never-admitted-body"))),
      requesterTenant: null,
    });
    expect(unknown.kind).toBe("miss");
    if (unknown.kind === "miss") record("lookup(unknown)", unknown);

    // scope_denied: cross-tenant lookup.
    const tenantBody = bodyOfSize(5, 0x78); // fits the 16-byte global budget alongside the 10-byte object
    const tenantIdentity = mustValidate(tenantOciIdentity(tenantBody, "tenant-a"));
    await admit(store, tenantIdentity, tenantBody);
    const denied = await store.lookup({ identity: tenantIdentity, requesterTenant: "tenant-b" });
    expect(denied.kind).toBe("rejected");
    if (denied.kind === "rejected") record("lookup(cross-tenant)", denied);

    // scope_denied: durable-namespace enumeration and deletion.
    const listed = await store.listReuse("jobs/");
    expect(listed.kind).toBe("rejected");
    if (listed.kind === "rejected") record("listReuse(jobs/)", listed);
    const deleted = await store.deleteReuseKey("jobs/j1/artifacts/out.txt");
    expect(deleted.kind).toBe("rejected");
    if (deleted.kind === "rejected") record("deleteReuseKey(durable)", deleted);

    // quota_exceeded: global budget.
    const overBody = bodyOfSize(32, 0x77);
    const overIdentity = mustValidate(publicNpmIdentity(overBody));
    const overBegin = await store.beginStaging({ identity: overIdentity });
    if (overBegin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(overBegin.session, overBody);
    const overDone = await store.completeStaging(overBegin.session);
    expect(overDone.kind).toBe("rejected");
    if (overDone.kind === "rejected") record("completeStaging(over quota)", overDone);

    // in_use: keyed delete of a pinned object.
    const pinned = await store.acquireLease({ key });
    if (pinned.kind !== "acquired") throw new Error("lease failed");
    const inUse = await store.deleteReuseKey(key);
    expect(inUse.kind).toBe("rejected");
    if (inUse.kind === "rejected") record("deleteReuseKey(pinned)", inUse);
    pinned.lease.release();

    // Every observed failure used the closed vocabulary with a bounded reason.
    expect(observed.length).toBeGreaterThanOrEqual(9);
    for (const failure of observed) {
      expect(BOUNDED_CODES.has(failure.code)).toBe(true);
      expect(failure.reason.length).toBeGreaterThan(0);
      expect(failure.reason.length).toBeLessThanOrEqual(512);
    }
  });
});

describe("publication sink seam (T-002 port, wired by T-010)", () => {
  it("drives recordVerification then confirmPublication with the physical bodyRef", async () => {
    const calls: string[] = [];
    const sink = {
      recordVerification(input: { fingerprint: string; stagingToken: string }): ReuseSinkResult {
        calls.push(`verify:${input.fingerprint}:${input.stagingToken}`);
        return { ok: true };
      },
      confirmPublication(input: { fingerprint: string; stagingToken: string; bodyRef: string }): ReuseSinkResult {
        calls.push(`confirm:${input.bodyRef}`);
        return { ok: true };
      },
    };
    const store = makeStore(new MemBackend(), { publicationSink: sink });
    const body = bytesOf("sink-seam-body");
    const identity = mustValidate(publicNpmIdentity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    const done = await store.completeStaging(begin.session);
    if (done.kind !== "published") throw new Error(`complete failed: ${done.kind}`);
    expect(calls).toEqual([
      `verify:${done.fingerprint}:${begin.session.stagingId}`,
      `confirm:${done.key}`,
    ]);
  });

  it("a failing sink never fails the physical publication (bounded sync report)", async () => {
    const sink = {
      recordVerification(): ReuseSinkResult {
        throw new Error("catalog unavailable");
      },
      confirmPublication(): ReuseSinkResult {
        throw new Error("catalog unavailable");
      },
    };
    const store = makeStore(new MemBackend(), { publicationSink: sink });
    const body = bytesOf("sink-failure-body");
    const identity = mustValidate(publicNpmIdentity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "published" });
    if (done.kind !== "published") return;
    expect(done.publicationSync).toMatchObject({ ok: false });
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "hit",
    });
  });
});

describe("T003-ADM-03: streaming publish — no mandatory full-buffering on the publish path", () => {
  it("publishes by re-streaming staged bytes with ZERO getBytes calls", async () => {
    const backend = new ReadProbeBackend();
    const store = makeStore(backend, { streamSource: backend });
    const body = bytesOf("oci-layer-body-published-via-restream");
    const identity = mustValidate(publicNpmIdentity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    backend.startCounting();
    await store.writeStaging(begin.session, chunked(body, 16));
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "published", publishPath: "streamed" });
    // The whole admission (stage + publish copy) never full-buffered.
    expect(backend.getBytesCalls).toBe(0);
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "hit",
    });
  });

  it("digest mismatch during the publish copy aborts without exposing the published key", async () => {
    const backend = new ReadProbeBackend();
    const store = makeStore(backend, { streamSource: backend });
    const body = bytesOf("staged-body-tampered-before-publish");
    const identity = mustValidate(publicNpmIdentity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    // Corrupt what the publish copy will stream (tampered staging content):
    // the copy's incremental digest must catch it before the key is exposed.
    backend.mirror.set(begin.stagingKey, bytesOf("tampered-bytes-with-a-different-digest"));
    const done = await store.completeStaging(begin.session);
    expect(done.kind).toBe("rejected");
    if (done.kind === "rejected") {
      expect(done.code).toBe("staging_failed");
      expect(done.reason).toEqual(expect.stringContaining("digest"));
    }
    // The publish key was never exposed and staging was cleaned.
    expect(await backend.getBytes(reuseKeyForIdentity(identity))).toBeUndefined();
    const staging = await store.listReuse(REUSE_V1_STAGING_PREFIX);
    expect(staging.kind === "ok" && staging.keys).toEqual([]);
  });

  it("degrades to an explicit getBytes fallback (reported) when no stream capability exists", async () => {
    const store = makeStore(new MemBackend());
    const body = bytesOf("degraded-publish-fallback-body");
    const identity = mustValidate(publicNpmIdentity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "published", publishPath: "degraded_getbytes" });
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "hit",
    });
  });
});

describe("T003-ADM-04: staging_discarded accounting events fire exactly once per discard", () => {
  it("abort and quota rejection each emit one bounded-reason event", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend, { budgets: { globalMaxBytes: 16 } });
    const discarded = () => store.listAccountingEvents().filter((e) => e.event === "staging_discarded");
    expect(discarded().length).toBe(0);

    const abortBody = bytesOf("abort-discard-body");
    const abortIdentity = mustValidate(publicNpmIdentity(abortBody));
    const beginAbort = await store.beginStaging({ identity: abortIdentity });
    if (beginAbort.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(beginAbort.session, abortBody);
    await store.abortStaging(beginAbort.session, "caller changed its mind");
    expect(discarded().length).toBe(1);
    expect(discarded()[0]).toMatchObject({
      reason: "caller changed its mind",
      key: beginAbort.stagingKey,
      scope: "shared_public",
      tenantId: null,
      bytes_freed: abortBody.byteLength,
      physical_retained_delta_bytes: 0,
      measurement_quality: "exact",
    });
    // Aborting an already-discarded session is idempotent: no second event.
    await store.abortStaging(beginAbort.session, "idempotent second abort");
    expect(discarded().length).toBe(1);

    const overBody = bodyOfSize(32, 0x84);
    const overIdentity = mustValidate(publicNpmIdentity(overBody));
    const beginOver = await store.beginStaging({ identity: overIdentity });
    if (beginOver.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(beginOver.session, overBody);
    await expect(store.completeStaging(beginOver.session)).resolves.toMatchObject({
      kind: "rejected",
      code: "quota_exceeded",
    });
    expect(discarded().length).toBe(2);
    expect(discarded()[1]?.reason).toEqual(expect.stringContaining("global"));
  });
});

describe("T003-EVICT-04: out-of-band re-admission clears a stale local evicted gate", () => {
  it("lookup hits again once the fingerprint physically exists on the shared backend", async () => {
    const backend = new MemBackend();
    const store1 = makeStore(backend);
    const body = bytesOf("cross-instance-readmission-body");
    const identity = mustValidate(publicNpmIdentity(body));
    await admit(store1, identity, body);
    await store1.evict({ reason: "storage_pressure" });
    await expect(store1.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "miss",
      code: "not_found",
    });

    // Another store instance over the same shared backend re-admits the same
    // fingerprint (a full admission, so it does not touch store1's state).
    const store2 = makeStore(backend);
    await admit(store2, identity, body);

    // store1's evicted marker was stale: physical truth wins, lookup hits.
    await expect(store1.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "hit",
    });
    await expect(store1.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "hit",
    });
    const signals = store1.listAccountingEvents().filter((e) => e.event === "refetch_after_eviction");
    expect(signals.length).toBe(1); // only the genuine post-eviction miss signaled
  });

  it("a same-digest copy under a DIFFERENT key never clears another entry's evicted marker", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("same-digest-two-tenants-body");
    const identityA = mustValidate(tenantOciIdentity(body, "tenant-a"));
    const identityB = mustValidate(tenantOciIdentity(body, "tenant-b"));
    await admit(store, identityA, body);
    await admit(store, identityB, body);

    // Evict only A's copy: B's copy physically remains under its own key.
    await store.evict({ reason: "storage_pressure", scope: "tenant_private", tenantId: "tenant-a" });

    // Out-of-band activity around B (fresh instance re-admitting B) must not
    // touch A's eviction marker: markers are keyed by the derived key.
    const store2 = makeStore(backend);
    await expect(store2.beginStaging({ identity: identityB })).resolves.toMatchObject({
      kind: "already_present",
    });

    // A's genuine post-eviction miss still emits its one-time refetch signal.
    await expect(store.lookup({ identity: identityA, requesterTenant: "tenant-a" })).resolves.toMatchObject({
      kind: "miss",
      code: "not_found",
    });
    const signals = store.listAccountingEvents().filter((e) => e.event === "refetch_after_eviction");
    expect(signals.length).toBe(1);
    expect(signals[0]).toMatchObject({ scope: "tenant_private", tenantId: "tenant-a" });
  });
});

describe("T003-QUOTA-02: dedup re-admission is never quota_exceeded, even at full budget", () => {
  it("begin-level already_present and concurrent-session dedup bypass the budget", async () => {
    const body = bodyOfSize(60, 0x83);
    const identity = mustValidate(publicNpmIdentity(body));

    // (a) begin-level dedup against an existing object at an exactly-full
    // budget: already_present, never quota_exceeded.
    const backendA = new MemBackend();
    const storeA = makeStore(backendA);
    await admit(storeA, identity, body);
    const fullStore = makeStore(backendA, { budgets: { globalMaxBytes: body.byteLength } });
    await expect(fullStore.beginStaging({ identity })).resolves.toMatchObject({
      kind: "already_present",
    });

    // (b) two sessions of the same identity staged before publication: the
    // second completion dedups against the first instead of being quota'd.
    const fullStore2 = makeStore(new MemBackend(), { budgets: { globalMaxBytes: body.byteLength } });
    const beginFirst = await fullStore2.beginStaging({ identity });
    if (beginFirst.kind !== "started") throw new Error("begin A failed");
    await fullStore2.writeStaging(beginFirst.session, body);
    const beginSecond = await fullStore2.beginStaging({ identity });
    if (beginSecond.kind !== "started") throw new Error("begin B failed");
    await fullStore2.writeStaging(beginSecond.session, body);
    const doneFirst = await fullStore2.completeStaging(beginFirst.session);
    expect(doneFirst).toMatchObject({ kind: "published", deduplicated: false });
    const doneSecond = await fullStore2.completeStaging(beginSecond.session);
    expect(doneSecond).toMatchObject({ kind: "published", deduplicated: true });
    // T003-SINK/F2: the dedup path makes an honest sync report — no sink was
    // invoked, so ok:true carries the explicit dedup marker (not a catalog
    // confirmation).
    if (doneSecond.kind !== "published") throw new Error("unreachable");
    expect(doneSecond.publicationSync).toEqual({ ok: true, dedup: true });
    const snapshot = await fullStore2.accountingSnapshot();
    expect(snapshot.current_measured_physical_bytes).toBe(body.byteLength); // no double count
    expect(snapshot.admitted_bytes_total).toBe(body.byteLength);
  });
});

describe("T003-QUOTA-03: in-flight reservations make concurrent admissions budget-exact", () => {
  it("jointly oversized staging admits at most the budget; the loser gets a bounded quota_exceeded", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend, { budgets: { globalMaxBytes: 100 } });
    const bodyA = bodyOfSize(60, 0x85);
    const bodyB = bodyOfSize(60, 0x86);
    const identityA = mustValidate(publicNpmIdentity(bodyA));
    const identityB = mustValidate(publicNpmIdentity(bodyB));
    expect(reuseKeyForIdentity(identityA)).not.toBe(reuseKeyForIdentity(identityB));

    const beginA = await store.beginStaging({ identity: identityA });
    if (beginA.kind !== "started") throw new Error("begin A failed");
    await store.writeStaging(beginA.session, bodyA);
    const beginB = await store.beginStaging({ identity: identityB });
    if (beginB.kind !== "started") throw new Error("begin B failed");
    await store.writeStaging(beginB.session, bodyB);

    // Both sessions are now staged and hold reservations: the first
    // completion sees the other's 60 held bytes and must refuse (60+60 > 100).
    const resultA = await store.completeStaging(beginA.session);
    expect(resultA).toMatchObject({ kind: "rejected", code: "quota_exceeded" });
    // The loser's staging is cleaned; the winner now fits and publishes.
    const resultB = await store.completeStaging(beginB.session);
    expect(resultB.kind).toBe("published");

    const snapshot = await store.accountingSnapshot();
    expect(snapshot.current_measured_physical_bytes).toBe(60); // at most the budget admitted
    const staging = await store.listReuse(REUSE_V1_STAGING_PREFIX);
    expect(staging.kind === "ok" && staging.keys).toEqual([]);
  });
});

describe("T003-SINK-01: bounded sink results surface without throwing", () => {
  it("confirmation rejected => publicationSync.ok=false with the reason surfaced", async () => {
    const calls: string[] = [];
    const sink = {
      recordVerification(): ReuseSinkResult {
        calls.push("verify");
        return { ok: true };
      },
      confirmPublication(): ReuseSinkResult {
        calls.push("confirm");
        return { ok: false, reason: "catalog rejected the publication epoch" };
      },
    };
    const store = makeStore(new MemBackend(), { publicationSink: sink });
    const body = bytesOf("sink-confirmation-rejection-body");
    const identity = mustValidate(publicNpmIdentity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "published", publicationSync: { ok: false } });
    if (done.kind !== "published") return;
    expect(done.publicationSync.reason).toEqual(expect.stringContaining("catalog rejected"));
    expect(calls).toEqual(["verify", "confirm"]);
    // The physical publication stands despite the catalog rejection.
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "hit",
    });
  });

  it("verification rejected => confirmation is skipped, sync reports the reason", async () => {
    const calls: string[] = [];
    const sink = {
      recordVerification(): ReuseSinkResult {
        calls.push("verify");
        return { ok: false, reason: "catalog refuses the verification payload" };
      },
      confirmPublication(): ReuseSinkResult {
        calls.push("confirm");
        return { ok: true };
      },
    };
    const store = makeStore(new MemBackend(), { publicationSink: sink });
    const body = bytesOf("sink-verification-rejection-body");
    const identity = mustValidate(publicNpmIdentity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "published", publicationSync: { ok: false } });
    if (done.kind !== "published") return;
    expect(done.publicationSync.reason).toEqual(expect.stringContaining("catalog refuses"));
    expect(calls).toEqual(["verify"]); // confirmation skipped after a rejected verification
  });
});

describe("T003-ADM-05: sha512 identities publish and serve (fail closed preserved)", () => {
  it("admits a sha512 identity through streamed publish and serves verified bytes", async () => {
    const backend = new ReadProbeBackend();
    const store = makeStore(backend, { streamSource: backend });
    const body = bytesOf("sha512-body-published-end-to-end");
    const identity = mustValidate(publicNpmSha512Identity(body));
    expect(identity.integrity.algorithm).toBe("sha512");
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, chunked(body, 16));
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "published", publishPath: "streamed" });
    if (done.kind !== "published") return;
    expect(done.key).toBe(reuseKeyForIdentity(identity)); // carries the sha512 algorithm segment
    const read = await store.readScoped({ identity, requesterTenant: null });
    expect(read.kind).toBe("hit");
    if (read.kind !== "hit") throw new Error("readScoped missed after sha512 publish");
    expect(Buffer.from(read.bytes).equals(Buffer.from(body))).toBe(true);
  });

  it("admits a sha512 identity through the degraded fallback too", async () => {
    const store = makeStore(new MemBackend());
    const body = bytesOf("sha512-degraded-publish-body");
    const identity = mustValidate(publicNpmSha512Identity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "published", publishPath: "degraded_getbytes" });
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "hit",
    });
  });

  it("a tampered sha512 body still aborts without exposing the published key", async () => {
    const backend = new ReadProbeBackend();
    const store = makeStore(backend, { streamSource: backend });
    const body = bytesOf("sha512-staged-body-tampered");
    const identity = mustValidate(publicNpmSha512Identity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    // Corrupt what the publish copy will stream: the incremental sha512
    // digest of the copy must catch it before the key is exposed.
    backend.mirror.set(begin.stagingKey, bytesOf("sha512-tampered-bytes-different"));
    const done = await store.completeStaging(begin.session);
    expect(done.kind).toBe("rejected");
    if (done.kind === "rejected") {
      expect(done.code).toBe("staging_failed");
      expect(done.reason).toEqual(expect.stringContaining("digest"));
    }
    expect(await backend.getBytes(reuseKeyForIdentity(identity))).toBeUndefined();
    const staging = await store.listReuse(REUSE_V1_STAGING_PREFIX);
    expect(staging.kind === "ok" && staging.keys).toEqual([]);
  });
});

describe("T003-ADM-06: completion is single-flight; abort during publish is a bounded no-op", () => {
  it("a concurrent duplicate completeStaging publishes exactly once", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("single-flight-admission-body");
    const identity = mustValidate(publicNpmIdentity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    const discarded = () => store.listAccountingEvents().filter((e) => e.event === "staging_discarded");

    // Injected interleaving: the first completion claims the session
    // synchronously ("publishing") before its first await; the duplicate
    // completion and the racing abort observe that state in the same tick.
    const first = store.completeStaging(begin.session);
    const second = store.completeStaging(begin.session);
    const aborted = await store.abortStaging(begin.session, "racing abort");
    const results = await Promise.all([first, second]);
    expect(aborted).toEqual({ kind: "aborted" }); // bounded no-op, no discard

    expect(results.filter((r) => r.kind === "published").length).toBe(1);
    expect(results.filter((r) => r.kind === "rejected").length).toBe(1);
    expect(results.find((r) => r.kind === "rejected")).toMatchObject({
      kind: "rejected",
      code: "staging_failed",
    });
    expect(discarded().length).toBe(0); // no double-emit, publish was not aborted
    const admits = store.listAccountingEvents().filter((e) => e.event === "admit");
    expect(admits.length).toBe(1); // exactly one accounting admit
    await expect(store.lookup({ identity, requesterTenant: null })).resolves.toMatchObject({
      kind: "hit",
    });
  });

  it("a duplicate completeStaging after a bounded failure discards exactly once", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend, { budgets: { globalMaxBytes: 8 } });
    const body = bodyOfSize(32, 0x87);
    const identity = mustValidate(publicNpmIdentity(body));
    const begin = await store.beginStaging({ identity });
    if (begin.kind !== "started") throw new Error("begin failed");
    await store.writeStaging(begin.session, body);
    const discarded = () => store.listAccountingEvents().filter((e) => e.event === "staging_discarded");

    const first = store.completeStaging(begin.session); // quota_exceeded + single discard
    const second = store.completeStaging(begin.session); // single-flight: already completing/completed
    const results = await Promise.all([first, second]);
    expect(results.filter((r) => r.kind === "rejected").length).toBe(2);
    expect(results[0]).toMatchObject({ kind: "rejected", code: "quota_exceeded" });
    expect(results[1]).toMatchObject({ kind: "rejected", code: "staging_failed" });
    expect(discarded().length).toBe(1); // exactly one staging_discarded emission
  });
});


describe("T003-RECOVERY-238: existing physical bytes are verified before dedup", () => {
  it("same-length bitrot is removed and the correct body self-heals instead of already_present", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("good-reuse-body-0001");
    const corrupt = bytesOf("evil-reuse-body-0001");
    expect(corrupt.byteLength).toBe(body.byteLength);
    const identity = mustValidate(publicNpmIdentity(body));
    const first = await admit(store, identity, body);

    await backend.put(first.key, corrupt);
    const begin = await store.beginStaging({ identity, stagingToken: "repair-bitrot" });
    expect(begin.kind).toBe("started");
    if (begin.kind !== "started") return;
    // Proven corrupt bytes are fenced out before the good origin body is staged.
    expect(await backend.getBytes(first.key)).toBeUndefined();

    expect(await store.writeStaging(begin.session, body)).toMatchObject({ kind: "staged" });
    const done = await store.completeStaging(begin.session);
    expect(done).toMatchObject({ kind: "published", deduplicated: false });
    const repaired = await backend.getBytes(first.key);
    expect(repaired && Buffer.from(repaired).equals(Buffer.from(body))).toBe(true);
  });

  it("a correct existing object still takes the zero-copy already_present path", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("known-good-dedup-body");
    const identity = mustValidate(publicNpmIdentity(body));
    const first = await admit(store, identity, body);

    const begin = await store.beginStaging({ identity });
    expect(begin).toMatchObject({
      kind: "already_present",
      key: first.key,
      sizeBytes: body.byteLength,
    });
  });

  it("native integrity verification does not require backend.getBytes", async () => {
    const backend = new ReadProbeBackend();
    const store = makeStore(backend, { streamSource: backend });
    const body = bytesOf("stream-verified-existing-body");
    const identity = mustValidate(publicNpmIdentity(body));
    await admit(store, identity, body);

    backend.startCounting();
    const begin = await store.beginStaging({ identity });
    expect(begin.kind).toBe("already_present");
    expect(backend.getBytesCalls).toBe(0);
  });

  it("does not delete proven-corrupt bytes while the key is pinned", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("pinned-good-body-0001");
    const corrupt = bytesOf("pinned-evil-body-0001");
    expect(corrupt.byteLength).toBe(body.byteLength);
    const identity = mustValidate(publicNpmIdentity(body));
    const first = await admit(store, identity, body);
    const leaseResult = await store.acquireLease({ key: first.key });
    if (leaseResult.kind !== "acquired") throw new Error("lease acquisition failed");

    await backend.put(first.key, corrupt);
    const blocked = await store.beginStaging({ identity, stagingToken: "repair-pinned" });
    expect(blocked).toMatchObject({ kind: "rejected", code: "in_use" });
    expect(await backend.getBytes(first.key)).toBeDefined();

    leaseResult.lease.release();
    const retry = await store.beginStaging({ identity, stagingToken: "repair-after-release" });
    expect(retry.kind).toBe("started");
    if (retry.kind === "started") await store.abortStaging(retry.session);
  });

  it("serializes concurrent repair admissions; one publish wins and the other verified-dedups", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("concurrent-good-body");
    const corrupt = bytesOf("concurrent-evil-body");
    expect(corrupt.byteLength).toBe(body.byteLength);
    const identity = mustValidate(publicNpmIdentity(body));
    const first = await admit(store, identity, body);
    await backend.put(first.key, corrupt);

    const [a, b] = await Promise.all([
      store.beginStaging({ identity, stagingToken: "repair-a" }),
      store.beginStaging({ identity, stagingToken: "repair-b" }),
    ]);
    expect(a.kind).toBe("started");
    expect(b.kind).toBe("started");
    if (a.kind !== "started" || b.kind !== "started") return;
    await Promise.all([store.writeStaging(a.session, body), store.writeStaging(b.session, body)]);
    const [one, two] = await Promise.all([store.completeStaging(a.session), store.completeStaging(b.session)]);
    expect([one, two].filter((x) => x.kind === "published" && x.deduplicated === false)).toHaveLength(1);
    expect([one, two].filter((x) => x.kind === "published" && x.deduplicated === true)).toHaveLength(1);
  });

  it("a repair delete failure is bounded and preserves the existing bytes", async () => {
    class DeleteFailBackend extends MemBackend {
      failKey: string | null = null;
      override async delete(key: string): Promise<void> {
        if (key === this.failKey) throw new Error("synthetic repair delete failure");
        return super.delete(key);
      }
    }
    const backend = new DeleteFailBackend();
    const store = new ReuseObjectStore({ backend });
    const body = bytesOf("delete-fail-good-01");
    const corrupt = bytesOf("delete-fail-evil-01");
    expect(corrupt.byteLength).toBe(body.byteLength);
    const identity = mustValidate(publicNpmIdentity(body));
    const first = await admit(store, identity, body);
    await backend.put(first.key, corrupt);
    backend.failKey = first.key;

    const begin = await store.beginStaging({ identity, stagingToken: "repair-delete-fails" });
    expect(begin).toMatchObject({ kind: "rejected", code: "staging_failed" });
    expect(await backend.getBytes(first.key)).toBeDefined();
  });

  it("tenant_private recovery keeps the tenant-derived physical key and scope", async () => {
    const backend = new MemBackend();
    const store = makeStore(backend);
    const body = bytesOf("tenant-good-body");
    const corrupt = bytesOf("tenant-evil-body");
    expect(corrupt.byteLength).toBe(body.byteLength);
    const identity = mustValidate(tenantOciIdentity(body, "tenant-recovery"));
    const first = await admit(store, identity, body);
    await backend.put(first.key, corrupt);

    const begin = await store.beginStaging({ identity, stagingToken: "repair-private" });
    expect(begin).toMatchObject({ kind: "started" });
    if (begin.kind !== "started") return;
    expect(begin.session.tenantId).toBe("tenant-recovery");
    expect(begin.session.scope).toBe("tenant_private");
    expect(begin.session.key).toBe(first.key);
  });
});
