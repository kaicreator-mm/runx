/** T01 (#604) F-A04: bounded login-abuse guard.
 *
 * Two bounds, both independent of request volume:
 *  - in-flight cap on concurrent password-hash (scrypt) verifications, so the
 *    event loop never queues unbounded hashing work;
 *  - per-username failure backoff with an insertion-ordered, capacity-bounded
 *    map (oldest entry evicted), so attacker-chosen keys cannot grow memory.
 *
 * Backoff decisions key on the username only; denied attempts do NOT extend
 * the backoff (bots must not prolong windows without real verification
 * failures) and the HTTP layer answers them with the same 401 page as bad
 * credentials, preserving the no-enumeration contract.
 */
export interface LoginGuardOptions {
  /** Max concurrent hash verifications (default 4). */
  maxInFlight?: number;
  /** Consecutive failures before backoff engages (default 5). */
  maxFailures?: number;
  /** Base backoff after the threshold, doubled per extra failure (default 2000ms). */
  backoffMs?: number;
  /** Backoff ceiling (default 30000ms). */
  maxBackoffMs?: number;
  /** Bound on tracked usernames; oldest entry is evicted past this (default 1000). */
  maxTracked?: number;
}

const DEFAULTS = { maxInFlight: 4, maxFailures: 5, backoffMs: 2000, maxBackoffMs: 30_000, maxTracked: 1000 };

interface FailureEntry {
  count: number;
  /** Epoch ms after which attempts are allowed again. */
  until: number;
}

export class LoginGuard {
  private readonly opts: Required<LoginGuardOptions>;
  private readonly failures = new Map<string, FailureEntry>();
  private inFlight = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(opts: LoginGuardOptions = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  /** Number of usernames currently tracked (tests / observability). */
  get tracked(): number {
    return this.failures.size;
  }

  /** True when the key is not in backoff. */
  isAllowed(key: string, now = Date.now()): boolean {
    const entry = this.failures.get(normalize(key));
    return entry === undefined || entry.until <= now;
  }

  /** Record a real verification failure for the key. */
  recordFailure(key: string, now = Date.now()): void {
    const k = normalize(key);
    const count = (this.failures.get(k)?.count ?? 0) + 1;
    let until = now;
    if (count >= this.opts.maxFailures) {
      const over = count - this.opts.maxFailures;
      until = now + Math.min(this.opts.maxBackoffMs, this.opts.backoffMs * 2 ** over);
    }
    this.set(k, { count, until });
  }

  /** Clear backoff after a successful login. */
  recordSuccess(key: string): void {
    this.failures.delete(normalize(key));
  }

  /** Run fn under the in-flight cap; excess callers wait for a slot. */
  async runBounded<T>(fn: () => Promise<T>): Promise<T> {
    while (this.inFlight >= this.opts.maxInFlight) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.inFlight += 1;
    try {
      return await fn();
    } finally {
      this.inFlight -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  private set(key: string, entry: FailureEntry): void {
    if (!this.failures.has(key) && this.failures.size >= this.opts.maxTracked) {
      const oldest = this.failures.keys().next().value as string | undefined;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    this.failures.set(key, entry);
  }
}

function normalize(username: string): string {
  return username.toLowerCase();
}
