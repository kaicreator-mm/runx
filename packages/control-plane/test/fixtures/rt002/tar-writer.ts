/**
 * Trusted fixture tar writer for RT002 build-adapter tests (ustar + pax).
 *
 * Test-only code: builds small in-memory build-context archives, including
 * deliberately malicious members for the RT002-N3 staging-containment
 * oracles. Contains no secrets and no credential-shaped strings.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export type FixtureMemberType = "file" | "dir" | "symlink" | "char" | "fifo" | "hardlink";

export interface FixtureMember {
  name: string;
  type?: FixtureMemberType;
  data?: Uint8Array;
  linkname?: string;
  mode?: number;
  /** Extra pax records applied to this member via an 'x' extended header. */
  pax?: Record<string, string>;
}

const TYPEFLAG: Record<FixtureMemberType, number> = {
  file: 0x30, // '0'
  dir: 0x35, // '5'
  symlink: 0x32, // '2'
  char: 0x63, // 'c'
  fifo: 0x70, // 'p'
  hardlink: 0x31, // '1'
};

function writeString(block: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = new TextEncoder().encode(value);
  block.set(bytes.subarray(0, Math.min(bytes.length, length)), offset);
}

function writeOctal(block: Uint8Array, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0");
  writeString(block, offset, length - 1, text);
  block[offset + length - 1] = 0;
}

function headerBlock(input: {
  name: string;
  mode: number;
  size: number;
  typeflag: number;
  linkname?: string;
}): Uint8Array {
  const block = new Uint8Array(512);
  writeString(block, 0, 100, input.name);
  writeOctal(block, 100, 8, input.mode);
  writeOctal(block, 108, 8, 0); // uid
  writeOctal(block, 116, 8, 0); // gid
  writeOctal(block, 124, 12, input.size);
  writeOctal(block, 136, 12, 0); // mtime
  block[156] = input.typeflag;
  if (input.linkname != null) writeString(block, 157, 100, input.linkname);
  writeString(block, 257, 6, "ustar");
  writeString(block, 263, 2, "00");
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0);
  }
  const checksum = sum.toString(8).padStart(6, "0");
  writeString(block, 148, 6, checksum);
  block[154] = 0;
  block[155] = 0x20;
  return block;
}

function paxRecords(records: Record<string, string>): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const [key, value] of Object.entries(records)) {
    const body = new TextEncoder().encode(` ${key}=${value}\n`);
    let length = body.length + 1;
    // The length field counts its own digits; iterate until stable.
    for (;;) {
      const digits = String(length).length;
      const total = digits + body.length;
      if (String(total).length === digits) {
        length = total;
        break;
      }
      length = total;
    }
    const head = new TextEncoder().encode(String(length));
    const record = new Uint8Array(head.length + body.length);
    record.set(head, 0);
    record.set(body, head.length);
    parts.push(record);
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function pad512(data: Uint8Array): Uint8Array {
  const remainder = data.length % 512;
  if (remainder === 0) return data;
  const out = new Uint8Array(data.length + (512 - remainder));
  out.set(data, 0);
  return out;
}

/** Build a ustar/pax archive from member specs (trusted, in-memory). */
export function buildTar(members: readonly FixtureMember[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const member of members) {
    const type = member.type ?? "file";
    const data = type === "file" ? (member.data ?? new Uint8Array(0)) : new Uint8Array(0);
    const mode = member.mode ?? (type === "dir" ? 0o755 : 0o644);
    const pax: Record<string, string> = { ...(member.pax ?? {}) };
    const nameBytes = new TextEncoder().encode(member.name);
    if (nameBytes.length > 100) pax.path = member.name;
    if (member.linkname != null && new TextEncoder().encode(member.linkname).length > 100) {
      pax.linkpath = member.linkname;
    }
    if (Object.keys(pax).length > 0) {
      const paxData = paxRecords(pax);
      chunks.push(headerBlock({ name: "PaxHeaders.0/x", mode: 0o644, size: paxData.length, typeflag: 0x78 }));
      chunks.push(pad512(paxData));
    }
    const ustarName = nameBytes.length > 100 ? member.name.slice(-100) : member.name;
    chunks.push(
      headerBlock({
        name: type === "dir" && !ustarName.endsWith("/") ? `${ustarName}/` : ustarName,
        mode,
        size: data.length,
        typeflag: TYPEFLAG[type],
        linkname: member.linkname,
      }),
    );
    if (data.length > 0) chunks.push(pad512(data));
  }
  chunks.push(new Uint8Array(1024));
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Tar a trusted on-disk fixture directory (dirs + regular files, sorted for determinism). */
export async function tarFromFixtureDir(root: string): Promise<Uint8Array> {
  const members: FixtureMember[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        members.push({ name: rel, type: "dir" });
        await walk(join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        members.push({ name: rel, type: "file", data: new Uint8Array(await readFile(join(dir, entry.name))) });
      }
    }
  }
  await walk(root, "");
  return buildTar(members);
}
