import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { EcfError } from "@ecf/contracts";
import { FsBackend } from "../src/fs.ts";

let root: string;
let backend: FsBackend;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ecf-fs-"));
  backend = new FsBackend(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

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

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

describe("FsBackend", () => {
  it("exposes scheme fs and resolves rootDir", () => {
    expect(backend.scheme).toBe("fs");
    expect(backend.rootDir).toBe(path.resolve(root));
  });

  it("roundtrips put/get/head/delete with nested slash keys", async () => {
    const bytes = Buffer.from("hello world", "utf8");
    const meta = await backend.put("a/b/c.txt", bytes, "text/plain");
    expect(meta.size_bytes).toBe(bytes.byteLength);
    expect(meta.sha256).toBe(sha256(bytes));
    expect(meta.content_type).toBe("text/plain");
    expect(meta.last_modified).toMatch(ISO_RE);

    const got = await backend.getBytes("a/b/c.txt");
    expect(got).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(got as Uint8Array).toString("utf8")).toBe("hello world");

    const head = await backend.head("a/b/c.txt");
    expect(head?.size_bytes).toBe(bytes.byteLength);
    expect(head?.sha256).toBe(sha256(bytes));
    expect(head?.last_modified).toMatch(ISO_RE);

    // The object really lives at root/a/b/c.txt (slash keys work on Windows).
    const onDisk = await stat(path.join(root, "a", "b", "c.txt"));
    expect(onDisk.isFile()).toBe(true);

    await backend.delete("a/b/c.txt");
    expect(await backend.getBytes("a/b/c.txt")).toBeUndefined();
    expect(await backend.head("a/b/c.txt")).toBeUndefined();
  });

  it("replaces atomically: latest put wins, no tmp leftovers", async () => {
    await backend.put("k.bin", Buffer.from("v1"));
    await backend.put("k.bin", Buffer.from("v2"));
    const got = await backend.getBytes("k.bin");
    expect(Buffer.from(got as Uint8Array).toString("utf8")).toBe("v2");
    expect(await backend.list("")).toEqual(["k.bin"]);
  });

  it("streams AsyncIterable input while hashing", async () => {
    async function* chunks(): AsyncIterable<Uint8Array> {
      yield Buffer.from("part-1;");
      yield Buffer.from("part-2;");
      yield Buffer.from("part-3");
    }
    const meta = await backend.put("stream/out.bin", chunks());
    const expected = Buffer.concat([Buffer.from("part-1;"), Buffer.from("part-2;"), Buffer.from("part-3")]);
    expect(meta.size_bytes).toBe(expected.byteLength);
    expect(meta.sha256).toBe(sha256(expected));
    const onDisk = await readFile(path.join(root, "stream", "out.bin"));
    expect(onDisk.equals(expected)).toBe(true);
  });

  it("lists slash-separated keys relative to root, with prefix filtering", async () => {
    await backend.put("x/y/z.txt", Buffer.from("1"));
    await backend.put("x/y2.txt", Buffer.from("2"));
    await backend.put("top.txt", Buffer.from("3"));
    expect(await backend.list("")).toEqual(["top.txt", "x/y/z.txt", "x/y2.txt"]);
    expect(await backend.list("x/")).toEqual(["x/y/z.txt", "x/y2.txt"]);
    expect(await backend.list("x/y/")).toEqual(["x/y/z.txt"]);
    expect(await backend.list("nope/")).toEqual([]);
  });

  it("lists an empty (or missing) root as []", async () => {
    expect(await backend.list("")).toEqual([]);
    const missing = new FsBackend(path.join(root, "does-not-exist-yet"));
    expect(await missing.list("")).toEqual([]);
    expect(await missing.getBytes("a/b")).toBeUndefined();
  });

  it("returns undefined for missing keys and no-ops delete", async () => {
    expect(await backend.getBytes("missing/key")).toBeUndefined();
    expect(await backend.head("missing/key")).toBeUndefined();
    await expect(backend.delete("missing/key")).resolves.toBeUndefined();
  });

  it("never signs urls (local dev backend, §16.3)", async () => {
    expect(await backend.getSignedUrl("a.txt", 60, "read")).toBeUndefined();
  });

  it("rejects traversal attacks with EcfError(validation)", async () => {
    const attacks = ["../x", "a/../../b", "/etc/passwd", "a\\..\\b", "..", "a/../b", "x/.."];
    for (const key of attacks) {
      await expectEcfCode(backend.put(key, Buffer.from("pwn")), "validation");
      await expectEcfCode(backend.getBytes(key), "validation");
      await expectEcfCode(backend.head(key), "validation");
      await expectEcfCode(backend.delete(key), "validation");
      await expectEcfCode(backend.list(key), "validation");
    }
    // Nothing may have escaped the root: sibling files untouched/absent.
    expect(await backend.list("")).toEqual([]);
  });

  it("rejects empty keys but allows empty list prefixes", async () => {
    await expectEcfCode(backend.put("", Buffer.from("x")), "validation");
    await expectEcfCode(backend.getBytes(""), "validation");
    await expect(backend.list("")).resolves.toEqual([]);
  });
});
