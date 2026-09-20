/**
 * Byte helpers shared by the backends. StorageBackend.put accepts either a
 * Uint8Array or an AsyncIterable<Uint8Array> (e.g. a Node Readable); backends
 * normalize + hash through these helpers so sha256/size semantics are
 * identical everywhere (P7: artifacts must be verifiable independent of the
 * machine that produced them).
 */
import { createHash } from "node:crypto";

/** Collect a Uint8Array | AsyncIterable<Uint8Array> into a single Uint8Array. */
export async function collectBytes(data: Uint8Array | AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of data) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** sha256 hex digest of raw bytes. */
export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
