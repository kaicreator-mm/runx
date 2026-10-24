/** CQ09: one finite deadline covers fetch headers and response body, never replaying effects. */
export const DEFAULT_CP_DEADLINE_MS = 30_000;

export class RequestDeadlineExceeded extends Error {
  constructor() {
    super("control plane request exceeded its whole-request deadline; outcome may be unknown");
    this.name = "RequestDeadlineExceeded";
  }
}

export function isRequestDeadlineExceeded(error: unknown): error is RequestDeadlineExceeded {
  return error instanceof RequestDeadlineExceeded;
}

/**
 * The timeout promise races the ENTIRE work callback (including JSON body parsing).
 * Promise.race bounds even a custom fetch which ignores AbortSignal. Resolve/reject
 * is single-shot; clear the timer on both paths. Do not retry/replay the work.
 */
export async function withWholeRequestDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  requestedMs: number = DEFAULT_CP_DEADLINE_MS,
): Promise<T> {
  if (!Number.isFinite(requestedMs) || requestedMs < 1 || requestedMs > 300_000) {
    throw new RangeError("control plane deadline must be finite and between 1 and 300000 ms");
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Reject first: even if abort synchronously settles the fetch promise,
      // the deadline classification wins the race.
      reject(new RequestDeadlineExceeded());
      controller.abort();
    }, requestedMs);
  });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
