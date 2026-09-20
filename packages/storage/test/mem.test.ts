import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { EcfError } from "@ecf/contracts";
import { MemBackend } from "../src/mem.ts";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function expectEcfCode(promise: Promise<unknown>, code: string): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err, `expected EcfError(${code})`).toBeInstanceOf(EcfError);
  expect((err as EcfError).code).toBe(code);
}

describe("MemBackend", () => {
  it("roundtrips put/get/head/delete with the shared meta contract", async () => {
    const backend = new MemBackend({ now: () => "2026-09-20T12:00:00Z" });
    const bytes = Buffer.from("payload", "utf8");
    const meta = await backend.put("jobs/j1/artifacts/a.txt", bytes, "text/plain");
    expect(meta).toEqual({
      size_bytes: bytes.byteLength,
      sha256: sha256(bytes),
      last_modified: "2026-09-20T12:00:00Z",
      content_type: "text/plain",
    });
    const got = await backend.getBytes("jobs/j1/artifacts/a.txt");
    expect(Buffer.from(got as Uint8Array).toString("utf8")).toBe("payload");
    const head = await backend.head("jobs/j1/artifacts/a.txt");
    expect(head?.sha256).toBe(sha256(bytes));
    expect(head?.size_bytes).toBe(bytes.byteLength);
    await backend.delete("jobs/j1/artifacts/a.txt");
    expect(await backend.getBytes("jobs/j1/artifacts/a.txt")).toBeUndefined();
  });

  it("accepts AsyncIterable input", async () => {
    const backend = new MemBackend();
    async function* chunks(): AsyncIterable<Uint8Array> {
      yield Buffer.from("ab");
      yield Buffer.from("cd");
    }
    const meta = await backend.put("k", chunks());
    expect(meta.size_bytes).toBe(4);
    expect(meta.sha256).toBe(sha256(Buffer.from("abcd")));
  });

  it("lists with prefix filtering, sorted; empty on miss", async () => {
    const backend = new MemBackend();
    await backend.put("b/2", Buffer.from("2"));
    await backend.put("a/1", Buffer.from("1"));
    await backend.put("a/0", Buffer.from("0"));
    expect(await backend.list("")).toEqual(["a/0", "a/1", "b/2"]);
    expect(await backend.list("a/")).toEqual(["a/0", "a/1"]);
    expect(await backend.list("zzz")).toEqual([]);
  });

  it("replaces on second put (latest wins)", async () => {
    const backend = new MemBackend();
    await backend.put("k", Buffer.from("v1"));
    await backend.put("k", Buffer.from("v2"));
    expect(Buffer.from((await backend.getBytes("k")) as Uint8Array).toString("utf8")).toBe("v2");
  });

  it("copies bytes on write and read (no aliasing)", async () => {
    const backend = new MemBackend();
    const input = Buffer.from("original");
    await backend.put("k", input);
    input[0] = 0x58; // mutate caller buffer after put
    const got = (await backend.getBytes("k")) as Uint8Array;
    expect(Buffer.from(got).toString("utf8")).toBe("original");
    got[0] = 0x59; // mutate returned buffer
    expect(Buffer.from((await backend.getBytes("k")) as Uint8Array).toString("utf8")).toBe("original");
  });

  it("missing get/head are undefined, delete is a no-op", async () => {
    const backend = new MemBackend();
    expect(await backend.getBytes("nope")).toBeUndefined();
    expect(await backend.head("nope")).toBeUndefined();
    await expect(backend.delete("nope")).resolves.toBeUndefined();
  });

  it("never signs urls", async () => {
    const backend = new MemBackend();
    expect(await backend.getSignedUrl("k", 60, "write")).toBeUndefined();
  });

  it("rejects traversal-shaped keys", async () => {
    const backend = new MemBackend();
    for (const key of ["../x", "a/../../b", "/etc/passwd", "a\\..\\b"]) {
      await expectEcfCode(backend.put(key, Buffer.from("x")), "validation");
      await expectEcfCode(backend.getBytes(key), "validation");
    }
  });

  it("clear() empties the backend", async () => {
    const backend = new MemBackend();
    await backend.put("k", Buffer.from("v"));
    backend.clear();
    expect(await backend.list("")).toEqual([]);
  });
});
