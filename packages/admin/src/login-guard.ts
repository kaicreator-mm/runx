/** T01 (#604) F-A04: bounded login-abuse guard.
 *
 * Bounds, all independent of request volume:
 *  - in-flight cap on concurrent password-hash (scrypt) verifications plus a
 *    BOUNDED waiter queue — excess callers are refused immediately with the
 *    typed LoginQueueSaturatedError instead of queueing forever;
 *  - per-(client, username) failure backoff, so one client cannot lock out
 *    another client's valid login for the same account;
 *  - per-client (IP) spray backoff with its own capacity bound, so password
 *    spraying across many usernames from one source is throttled too;
 *  - both failure maps are insertion-ordered and capacity-bounded (oldest
 *    entry evicted), so attacker-chosen keys cannot grow memory.
 *
 * Backoff decisions never extend on refused attempts (bots must not prolong
 * windows without real verification failures) and the HTTP layer answers
 * them with the same 401 page as bad credentials, preserving the
 * no-enumeration contract.
 */
export interface LoginGuardOptions {
  /** Max concurrent hash verifications (default 4). */
  maxInFlight?: number;
  /** Max queued verifications waiting for a slot; excess refused immediately (default 16). */
  maxWaiters?: number;
  /** Consecutive failures before backoff engages (default 5). */
  maxFailures?: number;
  /** Consecutive failures from one client before the spray backoff engages (default 10). */
  maxClientFailures?: number;
  /** Base backoff after the threshold, doubled per extra failure (default 2000ms). */
  backoffMs?: number;
  /** Backoff ceiling (default 30000ms). */
  maxBackoffMs?: number;
  /** Bound on tracked (client, username) pairs; oldest entry evicted past this (default 1000). */
  maxTracked?: number;
  /** Bound on tracked clients (per-IP spray map); oldest entry evicted past this (default 1000). */
  maxTrackedClients?: number;
}

const DEFAULTS = {
  maxInFlight: 4,
  maxWaiters: 16,
  maxFailures: 5,
  maxClientFailures: 10,
  backoffMs: 2000,
  maxBackoffMs: 30_000,
  maxTracked: 1000,
  maxTrackedClients: 1000,
};

interface FailureEntry {
  count: number;
  /** Epoch ms after which attempts are allowed again. */
  until: number;
}

/** Typed refusal when the verification queue is saturated. */
export class LoginQueueSaturatedError extends Error {
  readonly code = "login_queue_saturated" as const;
  constructor() {
    super("login verification queue saturated");
    this.name = "LoginQueueSaturatedError";
  }
}

export class LoginGuard {
  private readonly opts: Required<LoginGuardOptions>;
  private readonly failures = new Map<string, FailureEntry>();
  private readonly clientFailures = new Map<string, FailureEntry>();
  private inFlight = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(opts: LoginGuardOptions = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  /** Number of (client, username) pairs currently tracked (tests / observability). */
  get tracked(): number {
    return this.failures.size;
  }

  /** Number of clients currently tracked in the spray map (tests / observability). */
  get trackedClients(): number {
    return this.clientFailures.size;
  }

  /** Number of verifications currently waiting for a slot (tests / observability). */
  get queued(): number {
    return this.waiters.length;
  }

  /** True when neither the (client, username) pair nor the client is in backoff. */
  isAllowed(client: string, username: string, now = Date.now()): boolean {
    const entry = this.failures.get(compositeKey(client, username));
    if (entry !== undefined && entry.until > now) return false;
    const clientEntry = this.clientFailures.get(client);
    return clientEntry === undefined || clientEntry.until <= now;
  }

  /** Record a real verification failure for the (client, username) pair and the client. */
  recordFailure(client: string, username: string, now = Date.now()): void {
    const key = compositeKey(client, username);
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    this.setBounded(this.failures, key, { count, until: backoffUntil(count, this.opts.maxFailures, this.opts, now) }, this.opts.maxTracked);
    const clientCount = (this.clientFailures.get(client)?.count ?? 0) + 1;
    this.setBounded(
      this.clientFailures,
      client,
      { count: clientCount, until: backoffUntil(clientCount, this.opts.maxClientFailures, this.opts, now) },
      this.opts.maxTrackedClients,
    );
  }

  /** Clear the (client, username) backoff after a successful login. */
  recordSuccess(client: string, username: string): void {
    this.failures.delete(compositeKey(client, username));
  }

  /** Run fn under the in-flight cap; throws LoginQueueSaturatedError when the bounded queue is full. */
  async runBounded<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  /** Acquire a verification slot, waiting in the bounded queue when saturated. */
  private acquire(): Promise<void> {
    if (this.inFlight < this.opts.maxInFlight) {
      this.inFlight += 1;
      return Promise.resolve();
    }
    if (this.waiters.length >= this.opts.maxWaiters) {
      throw new LoginQueueSaturatedError();
    }
    // The slot is handed over directly on release — the waiter never counts
    // toward inFlight until woken, and every acquired slot is released by the
    // caller's finally, so waiter slots cannot leak.
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  /** Release a slot, transferring it to the longest-waiting caller when one exists. */
  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.inFlight -= 1;
  }

  private setBounded(map: Map<string, FailureEntry>, key: string, entry: FailureEntry, max: number): void {
    if (!map.has(key) && map.size >= max) {
      const oldest = map.keys().next().value as string | undefined;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, entry);
  }
}

function backoffUntil(count: number, threshold: number, opts: Required<LoginGuardOptions>, now: number): number {
  if (count < threshold) return now;
  const over = count - threshold;
  return now + Math.min(opts.maxBackoffMs, opts.backoffMs * 2 ** over);
}

function compositeKey(client: string, username: string): string {
  return `${client}|${username.toLowerCase()}`;
}
