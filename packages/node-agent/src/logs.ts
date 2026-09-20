/**
 * Log streaming (§11). Buffers job stdout/stderr into LogChunk messages with a
 * monotonic per-job seq, flushing on size (log_chunk_max_bytes) or timer
 * (log_flush_ms). The control plane dedupes/reorders by (job_id, seq) — chunks
 * keep their seq across retries, so redelivery is safe.
 *
 * Memory protection: the un-sent (pending) queue is bounded; on unbounded
 * growth the OLDEST chunks are dropped and a system-level warning chunk is
 * enqueued instead. (Contract gap: agent LogChunk.stream only allows
 * stdout|stderr — job.ts LogEntry has "system" — so the warning rides on
 * stderr with an [ecf-agent] prefix.)
 */
import { nowIso, type LogChunk } from "@ecf/contracts";
import type { ControlPlaneClient } from "./client.ts";

export interface LogStreamMeta {
  job_id: string;
  job_attempt: number;
  lease_id: string;
  epoch: number;
}

export type TimerHandle = ReturnType<typeof setInterval>;

export interface LogStreamerOptions {
  maxChunkBytes?: number;
  flushMs?: number;
  /** Delivery attempts per flush before deferring to the next flush. Default 3. */
  maxAttempts?: number;
  /** Pending-chunk cap; oldest dropped beyond it. Default 512. */
  maxPendingChunks?: number;
  now?: () => string;
  setIntervalFn?: (cb: () => void, ms: number) => TimerHandle;
  clearIntervalFn?: (h: TimerHandle) => void;
}

/** Split text into pieces of at most maxBytes UTF-8 bytes (code-point safe). */
export function splitToBytes(text: string, maxBytes: number): string[] {
  if (text === "") return [];
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return [text];
  const out: string[] = [];
  let cur = "";
  let curBytes = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, "utf8");
    if (curBytes + b > maxBytes && cur !== "") {
      out.push(cur);
      cur = "";
      curBytes = 0;
    }
    cur += ch;
    curBytes += b;
  }
  if (cur !== "") out.push(cur);
  return out;
}

export class LogStreamer {
  private readonly client: Pick<ControlPlaneClient, "sendLogs">;
  private readonly meta: LogStreamMeta;
  private readonly maxChunkBytes: number;
  private readonly flushMs: number;
  private readonly maxAttempts: number;
  private readonly maxPendingChunks: number;
  private readonly now: () => string;
  private readonly setIntervalFn: (cb: () => void, ms: number) => TimerHandle;
  private readonly clearIntervalFn: (h: TimerHandle) => void;

  private buffer: { stream: "stdout" | "stderr"; text: string }[] = [];
  private bufferBytes = 0;
  private pending: LogChunk[] = [];
  private seq = 0;
  private droppedTotal = 0;
  private timer: TimerHandle | null = null;
  private inFlight: Promise<void> | null = null;
  private dirty = false;
  private stopped = false;

  constructor(client: Pick<ControlPlaneClient, "sendLogs">, meta: LogStreamMeta, opts: LogStreamerOptions = {}) {
    this.client = client;
    this.meta = meta;
    this.maxChunkBytes = opts.maxChunkBytes ?? 4096;
    this.flushMs = opts.flushMs ?? 250;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.maxPendingChunks = opts.maxPendingChunks ?? 512;
    this.now = opts.now ?? nowIso;
    this.setIntervalFn = opts.setIntervalFn ?? ((cb, ms) => setInterval(cb, ms));
    this.clearIntervalFn = opts.clearIntervalFn ?? ((h) => clearInterval(h));
    this.timer = this.setIntervalFn(() => {
      void this.flush();
    }, this.flushMs);
  }

  write(stream: "stdout" | "stderr", text: string): void {
    if (this.stopped || text === "") return;
    this.buffer.push({ stream, text });
    this.bufferBytes += Buffer.byteLength(text, "utf8");
    if (this.bufferBytes >= this.maxChunkBytes) {
      void this.flush();
    }
  }

  /** Serialize flushes; concurrent callers share the in-flight pass. */
  flush(): Promise<void> {
    if (this.inFlight) {
      this.dirty = true;
      return this.inFlight;
    }
    const p = this.doFlush().finally(() => {
      this.inFlight = null;
      if (this.dirty) {
        this.dirty = false;
        void this.flush();
      }
    });
    this.inFlight = p;
    return p;
  }

  /** Job-end flush: stop timer, deliver everything, then release memory. */
  async flushAll(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    await this.flush();
    if (this.pending.length > 0) await this.deliver();
    if (this.pending.length > 0) {
      this.droppedTotal += this.pending.length;
      this.pending = [];
    }
  }

  get droppedCount(): number {
    return this.droppedTotal;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  private async doFlush(): Promise<void> {
    this.chunkify();
    await this.deliver();
  }

  private chunkify(): void {
    if (this.buffer.length === 0) return;
    const entries = this.buffer;
    this.buffer = [];
    this.bufferBytes = 0;
    for (const e of entries) {
      for (const piece of splitToBytes(e.text, this.maxChunkBytes)) {
        this.pending.push({ ...this.meta, seq: this.seq++, stream: e.stream, text: piece, at: this.now() });
      }
    }
    this.enforceCap();
  }

  private enforceCap(): void {
    const over = this.pending.length - this.maxPendingChunks;
    if (over <= 0) return;
    // Drop-oldest protects agent memory when the control plane is unreachable.
    this.pending.splice(0, over);
    this.droppedTotal += over;
    this.pending.push({
      ...this.meta,
      seq: this.seq++,
      stream: "stderr",
      text: `[ecf-agent] warning: dropped ${over} log chunk(s) (pending queue overflow)\n`,
      at: this.now(),
    });
  }

  private async deliver(): Promise<void> {
    if (this.pending.length === 0) return;
    const batch = this.pending.slice();
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        // Same chunk objects (same seqs) on every retry → dedupe-safe.
        await this.client.sendLogs(batch);
        this.pending = this.pending.slice(batch.length);
        return;
      } catch {
        if (attempt === this.maxAttempts) return; // keep pending for the next flush
      }
    }
  }
}
