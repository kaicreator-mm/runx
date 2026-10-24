import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { cacheKey } from "@ecf/contracts";
import { CacheManager } from "../src/cache.ts";
import { MemBackend } from "../src/mem.ts";

const T0 = Date.parse("2026-09-20T00:00:00Z");

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** MemBackend with a manually advanced clock for eviction tests. */
function createTimedCache(startMs = T0) {
  const state = { ms: startMs };
  const backend = new MemBackend({ now: () => iso(state.ms) });
  const cache = new CacheManager(backend);
  return { backend, cache, state, advance: (deltaMs: number) => void (state.ms += deltaMs) };
}

const SHA_A = createHash("sha256").update("layer-a").digest("hex");
const SHA_B = createHash("sha256").update("layer-b").digest("hex");

function shaOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("CacheManager keys and isolation (P8)", () => {
  it("uses the canonical contracts cacheKey layout", () => {
    const { cache } = createTimedCache();
    expect(cache.key("tenant", "acme", "npm", SHA_A)).toBe(`caches/tenants/acme/npm/${SHA_A}`);
    expect(cache.key("tenant", "acme", "npm", SHA_A)).toBe(cacheKey("tenant", "acme", "npm", SHA_A));
    expect(cache.key("shared_public", "whatever", "oci-layer", SHA_A)).toBe(`caches/shared/oci-layer/${SHA_A}`);
    expect(cache.key("shared_public", "whatever", "oci-layer", SHA_A)).toBe(
      cacheKey("shared_public", "whatever", "oci-layer", SHA_A),
    );
  });

  it("isolates tenants: A cannot read through B's key path", async () => {
    const { cache } = createTimedCache();
    await cache.put("tenant", "tenant-a", "deps", SHA_A, Buffer.from("A-private"));
    await cache.put("tenant", "tenant-b", "deps", SHA_A, Buffer.from("B-private"));

    // Different tenants => different keys, even for identical name+hash.
    const keyA = cache.key("tenant", "tenant-a", "deps", SHA_A);
    const keyB = cache.key("tenant", "tenant-b", "deps", SHA_A);
    expect(keyA).not.toBe(keyB);
    expect(keyA).toBe(`caches/tenants/tenant-a/deps/${SHA_A}`);
    expect(keyB).toBe(`caches/tenants/tenant-b/deps/${SHA_A}`);

    expect(Buffer.from((await cache.get("tenant", "tenant-a", "deps", SHA_A)) as Uint8Array).toString()).toBe(
      "A-private",
    );
    expect(Buffer.from((await cache.get("tenant", "tenant-b", "deps", SHA_A)) as Uint8Array).toString()).toBe(
      "B-private",
    );
    expect(await cache.get("tenant", "tenant-c", "deps", SHA_A)).toBeUndefined();
  });

  it("roundtrips put/get and reports miss as undefined", async () => {
    const { cache } = createTimedCache();
    expect(await cache.get("tenant", "acme", "pip", SHA_B)).toBeUndefined();
    const meta = await cache.put("tenant", "acme", "pip", SHA_B, Buffer.from("wheel-data"));
    expect(meta.sha256).toBe(shaOf("wheel-data"));
    const got = await cache.get("tenant", "acme", "pip", SHA_B);
    expect(Buffer.from(got as Uint8Array).toString()).toBe("wheel-data");
  });
});

describe("CacheManager shared_public guard (P8)", () => {
  it("rejects shared_public writes without the immutable flag", async () => {
    const { cache } = createTimedCache();
    const err = await cache
      .put("shared_public", "acme", "oci-layer", SHA_A, Buffer.from("x"))
      .then(() => undefined, (e: unknown) => e);
    expect(err).toMatchObject({ name: "EcfError", code: "validation" });
    expect((err as Error).message).toBe("writable/private data must not go to the shared cache (P8)");
  });

  it("rejects shared_public writes with a non-sha256 hash even when immutable", async () => {
    const { cache } = createTimedCache();
    await expect(
      cache.put("shared_public", "acme", "oci-layer", "not-a-sha", Buffer.from("x"), { immutable: true }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      cache.put("shared_public", "acme", "oci-layer", SHA_A.slice(0, 63), Buffer.from("x"), {
        immutable: true,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    // Nothing was written.
    expect((await cache.stats()).count).toBe(0);
  });

  it("accepts immutable + sha256-hashed shared entries", async () => {
    const { cache } = createTimedCache();
    const meta = await cache.put("shared_public", "-", "oci-layer", SHA_A, Buffer.from("layer-bytes"), {
      immutable: true,
    });
    expect(meta.size_bytes).toBe("layer-bytes".length);
    const got = await cache.get("shared_public", "-", "oci-layer", SHA_A);
    expect(Buffer.from(got as Uint8Array).toString()).toBe("layer-bytes");
  });

  it("does not guard tenant scope (private derived data stays writable)", async () => {
    const { cache } = createTimedCache();
    // Non-sha hash + no immutable flag is fine for a tenant-private cache.
    await expect(
      cache.put("tenant", "acme", "build-cache", "v1-dirty", Buffer.from("obj")),
    ).resolves.toBeDefined();
  });
});

describe("CacheManager stats and eviction", () => {
  it("stats counts keys via list, with optional prefix", async () => {
    const { cache } = createTimedCache();
    await cache.put("tenant", "acme", "npm", SHA_A, Buffer.from("1"));
    await cache.put("tenant", "acme", "npm", SHA_B, Buffer.from("2"));
    await cache.put("shared_public", "-", "oci", SHA_A, Buffer.from("3"), { immutable: true });

    const all = await cache.stats();
    expect(all.prefix).toBe("caches/");
    expect(all.count).toBe(3);

    const acme = await cache.stats("caches/tenants/acme/");
    expect(acme.count).toBe(2);
    expect(acme.keys.every((k) => k.startsWith("caches/tenants/acme/npm/"))).toBe(true);
  });

  it("evictOlderThan deletes stale entries and keeps fresh ones", async () => {
    const { cache, advance } = createTimedCache();
    await cache.put("tenant", "acme", "npm", SHA_A, Buffer.from("old"));
    advance(60 * 60 * 1000); // +1h
    await cache.put("tenant", "acme", "npm", SHA_B, Buffer.from("new"));

    const cutoff = iso(T0 + 30 * 60 * 1000); // 30 min after the first write
    const result = await cache.evictOlderThan(cutoff, "tenant", "acme");
    expect(result).toMatchObject({ scanned: 2, deleted: 1, skipped: 1, failed: 0 });
    expect(await cache.get("tenant", "acme", "npm", SHA_A)).toBeUndefined();
    expect(await cache.get("tenant", "acme", "npm", SHA_B)).toBeDefined();
  });

  it("evictOlderThan respects scope: shared entries survive tenant eviction", async () => {
    const { cache, advance } = createTimedCache();
    await cache.put("tenant", "acme", "npm", SHA_A, Buffer.from("t"));
    await cache.put("shared_public", "-", "oci", SHA_B, Buffer.from("s"), { immutable: true });
    advance(60 * 60 * 1000);

    const future = iso(T0 + 30 * 60 * 1000);
    const tenantOnly = await cache.evictOlderThan(future, "tenant", "acme");
    expect(tenantOnly).toMatchObject({ scanned: 1, deleted: 1 });
    expect(await cache.get("shared_public", "-", "oci", SHA_B)).toBeDefined();

    const sharedOnly = await cache.evictOlderThan(future, "shared_public");
    expect(sharedOnly).toMatchObject({ scanned: 1, deleted: 1 });
    expect(await cache.stats()).toMatchObject({ count: 0 });
  });

  it("validates the cutoff timestamp", async () => {
    const { cache } = createTimedCache();
    await expect(cache.evictOlderThan("not-a-time", "tenant", "acme")).rejects.toMatchObject({ code: "validation" });
  });

  it("rejects traversal-shaped cache identity parts", async () => {
    const { cache } = createTimedCache();
    await expect(cache.get("tenant", "../other", "npm", SHA_A)).rejects.toMatchObject({
      code: "validation",
    });
    await expect(cache.get("tenant", "acme", "../../etc", SHA_A)).rejects.toMatchObject({
      code: "validation",
    });
  });
});

describe("CacheManager explicit tenant-scoped eviction (T06 F-G01)", () => {
  it("evicting tenant A leaves tenant B and shared immutable entries intact", async () => {
    const { cache, advance } = createTimedCache();
    await cache.put("tenant", "tenant-a", "npm", SHA_A, Buffer.from("a-private"));
    await cache.put("tenant", "tenant-b", "npm", SHA_A, Buffer.from("b-private"));
    await cache.put("shared_public", "-", "oci-layer", SHA_B, Buffer.from("shared"), { immutable: true });
    advance(60 * 60 * 1000);

    const result = await cache.evictOlderThan(iso(T0 + 30 * 60 * 1000), "tenant", "tenant-a");
    expect(result).toMatchObject({ deleted: 1, failed: 0 });
    expect(await cache.get("tenant", "tenant-a", "npm", SHA_A)).toBeUndefined();
    expect(await cache.get("tenant", "tenant-b", "npm", SHA_A)).toBeDefined();
    expect(await cache.get("shared_public", "-", "oci-layer", SHA_B)).toBeDefined();
  });

  it("never applies an all-tenant wildcard: scope and tenant are required", async () => {
    const { cache, advance } = createTimedCache();
    await cache.put("tenant", "tenant-a", "npm", SHA_A, Buffer.from("a"));
    await cache.put("tenant", "tenant-b", "npm", SHA_A, Buffer.from("b"));
    advance(60 * 60 * 1000);
    const future = iso(T0 + 30 * 60 * 1000);

    // Missing scope, missing/empty/traversal tenant, unknown scope: typed
    // validation failures — never a silent whole-cache sweep.
    await expect(cache.evictOlderThan(future, undefined as never)).rejects.toMatchObject({
      code: "validation",
    });
    await expect(cache.evictOlderThan(future, "tenant")).rejects.toMatchObject({ code: "validation" });
    await expect(cache.evictOlderThan(future, "tenant", "")).rejects.toMatchObject({ code: "validation" });
    await expect(cache.evictOlderThan(future, "tenant", "../other")).rejects.toMatchObject({
      code: "validation",
    });
    await expect(cache.evictOlderThan(future, "all-tenants" as never)).rejects.toMatchObject({
      code: "validation",
    });

    // Nothing was deleted by the rejected calls.
    expect(await cache.get("tenant", "tenant-a", "npm", SHA_A)).toBeDefined();
    expect(await cache.get("tenant", "tenant-b", "npm", SHA_A)).toBeDefined();
  });

  it("shared immutable entries are evicted only when shared_public is explicitly requested", async () => {
    const { cache, advance } = createTimedCache();
    await cache.put("tenant", "tenant-a", "npm", SHA_A, Buffer.from("a"));
    await cache.put("shared_public", "-", "oci-layer", SHA_B, Buffer.from("shared"), { immutable: true });
    advance(60 * 60 * 1000);
    const future = iso(T0 + 30 * 60 * 1000);

    const tenantEvict = await cache.evictOlderThan(future, "tenant", "tenant-a");
    expect(tenantEvict).toMatchObject({ scanned: 1, deleted: 1 });
    expect(await cache.get("shared_public", "-", "oci-layer", SHA_B)).toBeDefined();

    const sharedEvict = await cache.evictOlderThan(future, "shared_public");
    expect(sharedEvict).toMatchObject({ scanned: 1, deleted: 1 });
    expect(await cache.get("tenant", "tenant-a", "npm", SHA_A)).toBeUndefined(); // already evicted above
    await cache.put("tenant", "tenant-b", "npm", SHA_A, Buffer.from("b"));
    await cache.evictOlderThan(future, "shared_public");
    expect(await cache.get("tenant", "tenant-b", "npm", SHA_A)).toBeDefined();
  });

  it("rejects a tenant argument on shared_public eviction (tenant-less explicit scope)", async () => {
    const { cache } = createTimedCache();
    await expect(cache.evictOlderThan(iso(T0), "shared_public", "tenant-a")).rejects.toMatchObject({
      code: "validation",
    });
  });
});
