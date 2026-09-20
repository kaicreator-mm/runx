/**
 * Small shared helpers. No SDK or cloud knowledge lives here.
 * Clocks and sleepers are injectable everywhere timing matters
 * (CONVENTIONS style rule: deterministic behavior).
 */

/** Injectable sleep for retry/poll loops (tests pass a fake — CONVENTIONS rule 7). */
export type Sleeper = (ms: number) => Promise<void>;

export const defaultSleeper: Sleeper = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Injectable clock. */
export type Clock = () => Date;

export const systemClock: Clock = () => new Date();

/**
 * `Promise.all` with a concurrency cap. The Python predecessor used
 * ThreadPoolExecutor(max_workers) to query regions in parallel; this is the
 * async equivalent (regions are queried concurrently, bounded).
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async () => {
        for (;;) {
          const i = next++;
          if (i >= items.length) return;
          // Safe: i was checked against items.length above.
          const item = items[i] as T;
          results[i] = await fn(item, i);
        }
      })(),
    );
  }
  await Promise.all(workers);
  return results;
}

/** Aliyun API timestamps: ISO-8601 UTC, seconds precision ("yyyy-MM-ddTHH:mm:ssZ"). */
export function toAliyunUtc(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** First line of an error message, truncated (SDK errors can be multi-line dumps). */
export function firstLine(text: string, max = 300): string {
  const line = text.split(/\r?\n/)[0] ?? "";
  return line.length > max ? `${line.slice(0, max)}...` : line;
}
