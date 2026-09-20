/**
 * LogStreamer tests — fake timers, fake client. Covers size/timer flush,
 * monotonic seq, dedupe-safe bounded retries, flushAll, and drop-oldest with
 * a warning chunk (agent memory protection).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogStreamer } from "../src/logs.ts";
import { FakeControlPlaneClient } from "./helpers.ts";
import type { LogStreamMeta } from "../src/logs.ts";

const meta: LogStreamMeta = { job_id: "job-1", job_attempt: 1, lease_id: "lease-1", epoch: 1 };

describe("LogStreamer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes on the timer", async () => {
    const client = new FakeControlPlaneClient();
    const ls = new LogStreamer(client, meta, { flushMs: 100, maxChunkBytes: 4096 });
    ls.write("stdout", "hello ");
    ls.write("stderr", "oops");
    expect(client.logBatches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(client.logBatches).toHaveLength(1);
    const texts = client.logBatches[0]?.map((c) => `${c.stream}:${c.text}`) ?? [];
    expect(texts).toEqual(["stdout:hello ", "stderr:oops"]);
    await ls.flushAll();
  });

  it("chunks by size with monotonic seq and lossless concatenation", async () => {
    const client = new FakeControlPlaneClient();
    const ls = new LogStreamer(client, meta, { flushMs: 10_000, maxChunkBytes: 10 });
    const text = "x".repeat(25);
    ls.write("stdout", text);
    await ls.flushAll();
    const chunks = client.logBatches.flat();
    expect(chunks.length).toBe(3); // 10 + 10 + 5
    expect(chunks.map((c) => c.seq)).toEqual([0, 1, 2]);
    for (const c of chunks) expect(Buffer.byteLength(c.text, "utf8")).toBeLessThanOrEqual(10);
    expect(chunks.map((c) => c.text).join("")).toBe(text);
  });

  it("flushes immediately when the size threshold is crossed", async () => {
    const client = new FakeControlPlaneClient();
    const ls = new LogStreamer(client, meta, { flushMs: 100_000, maxChunkBytes: 8 });
    ls.write("stdout", "0123456789"); // ≥ 8 bytes → size trigger
    await vi.advanceTimersByTimeAsync(0); // let the kicked-off flush settle
    expect(client.logBatches).toHaveLength(1);
    await ls.flushAll();
  });

  it("retries within a flush and preserves seqs (dedupe-safe)", async () => {
    const client = new FakeControlPlaneClient();
    client.logFailures = 2; // fails twice, succeeds on attempt 3
    const ls = new LogStreamer(client, meta, { flushMs: 10_000, maxChunkBytes: 4096, maxAttempts: 3 });
    ls.write("stdout", "a");
    ls.write("stdout", "b");
    await ls.flush();
    expect(client.logBatches).toHaveLength(1);
    expect(client.logBatches[0]?.map((c) => c.seq)).toEqual([0, 1]);
    expect(ls.pendingCount).toBe(0);
    await ls.flushAll();
  });

  it("keeps undelivered chunks pending across flushes (bounded attempts)", async () => {
    const client = new FakeControlPlaneClient();
    client.logFailures = 1;
    const ls = new LogStreamer(client, meta, { flushMs: 10_000, maxChunkBytes: 4096, maxAttempts: 1 });
    ls.write("stdout", "first");
    await ls.flush(); // attempt fails → stays pending
    expect(client.logBatches).toHaveLength(0);
    expect(ls.pendingCount).toBe(1);
    ls.write("stdout", "second");
    await ls.flush(); // now succeeds; both chunks in one batch, seqs 0,1
    expect(client.logBatches).toHaveLength(1);
    expect(client.logBatches[0]?.map((c) => c.seq)).toEqual([0, 1]);
    await ls.flushAll();
  });

  it("drops oldest with a warning chunk on unbounded growth", async () => {
    const client = new FakeControlPlaneClient();
    client.logFailures = Number.POSITIVE_INFINITY; // control plane unreachable
    const ls = new LogStreamer(client, meta, {
      flushMs: 10_000,
      maxChunkBytes: 4096,
      maxAttempts: 1,
      maxPendingChunks: 3,
    });
    for (let i = 0; i < 5; i++) {
      ls.write("stdout", `chunk-${i}`);
      await ls.flush();
    }
    expect(ls.droppedCount).toBe(3);
    expect(ls.pendingCount).toBeLessThanOrEqual(4);
    // Recovery: delivered batch still carries the system warning + monotonic seqs.
    client.logFailures = 0;
    await ls.flush();
    const delivered = client.logBatches.flat();
    expect(delivered.map((c) => c.text).join("")).toContain("warning: dropped");
    const seqs = delivered.map((c) => c.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    await ls.flushAll();
  });

  it("flushAll delivers the tail and stops the timer", async () => {
    const client = new FakeControlPlaneClient();
    const ls = new LogStreamer(client, meta, { flushMs: 50, maxChunkBytes: 4096 });
    ls.write("stdout", "tail");
    await ls.flushAll();
    expect(client.logBatches.flat().map((c) => c.text).join("")).toContain("tail");
    const batches = client.logBatches.length;
    ls.write("stdout", "after-stop"); // stopped → ignored
    await vi.advanceTimersByTimeAsync(200);
    expect(client.logBatches).toHaveLength(batches);
  });
});
