/**
 * AgentTaskDispatchBoard (#847 P1-C) — the in-process bridge between the CP
 * AgentTask RUNNER and the lease-bound worker, over the EXISTING
 * authenticated agent channel (Bearer agent token + lease + epoch fence via
 * AgentGateway.authenticate).
 *
 * The runner's executor `offer(leaseId, {task_id, request})` registers one
 * bounded in-flight task; the guest polls `POST /v1/agent/task-next` with
 * its agent token (claim), executes, and resolves with
 * `POST /v1/agent/task-result`. The guest surface carries ONLY the task id
 * and the task request — journal op ids and tokens never reach the guest.
 *
 * There is NO second Store handle: journal state transitions stay with
 * AgentTaskOperations in the same process — this board holds process-local
 * offer/waiter state only, so the single-active SQLite admission is never
 * contended (the E3's "publication needs MCP stop/start" dance dies here).
 *
 * Fail-closed shape: one in-flight offer per lease (a second concurrent
 * offer for the same lease is a conflict, not a queue jump); claims are
 * lease-bound; results only resolve the exact claimed task; payloads are
 * bounded; waiters time out (the runner then owns the typed journal
 * transition — FAILED on definite non-execution, OUTCOME_UNKNOWN per the
 * frozen runner semantics, with the persisted sink resolving late results).
 */
import { EcfError } from "@ecf/contracts";
import type { Clock } from "./config.ts";
import { defaultClock } from "./config.ts";

/** What the guest executes: the frozen journal task spec, bounded upstream. */
export interface AgentTaskOfferPayload {
  task_id: string;
  request: string;
}

/** What the guest reports back (task-scoped; no journal internals). */
export interface AgentTaskResultInput {
  task_id: string;
  ok: boolean;
  output?: string;
  error?: string;
}

export interface AgentTaskDispatchBoardOptions {
  /** Wall-clock bound for one dispatch, default 900s (matches E3 budgets). */
  dispatchTimeoutMs?: number;
  /** Max accepted result payload bytes, default 64 KiB. */
  maxResultBytes?: number;
  clock?: Clock;
  now?: () => number;
}

interface OfferRecord {
  payload: AgentTaskOfferPayload;
  leaseId: string;
  offeredAtMs: number;
  claimed: boolean;
  resolve: (value: AgentTaskResultInput) => void;
  reject: (err: Error) => void;
}

const DEFAULT_DISPATCH_TIMEOUT_MS = 900_000;
const DEFAULT_MAX_RESULT_BYTES = 64 * 1024;
const MAX_OUTPUT_CHARS = 64 * 1024;
const MAX_REQUEST_CHARS = 8 * 1024;

export class AgentTaskDispatchBoard {
  private readonly offers = new Map<string, OfferRecord>(); // key: task_id
  private readonly leaseInFlight = new Set<string>();
  private readonly timeoutMs: number;
  private readonly maxResultBytes: number;
  private readonly clock: Clock;
  private readonly nowMs: () => number;

  constructor(options: AgentTaskDispatchBoardOptions = {}) {
    this.timeoutMs = options.dispatchTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
    this.maxResultBytes = options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
    this.clock = options.clock ?? defaultClock;
    this.nowMs = options.now ?? (() => Date.parse(this.clock()));
  }

  /**
   * Register one dispatch and await the guest's result. Resolves with the
   * guest's report; rejects on timeout (the runner decides FAILED vs
   * OUTCOME_UNKNOWN — a late result may still land in the sink and resolve
   * on the next recover pass through the persisted bytes).
   */
  offer(leaseId: string, payload: AgentTaskOfferPayload): Promise<AgentTaskResultInput> {
    if (!leaseId || payload.task_id.length === 0) {
      throw new EcfError("validation", "dispatch requires a lease id and task id");
    }
    if (payload.request.length > MAX_REQUEST_CHARS) {
      throw new EcfError("validation", `dispatch request exceeds ${MAX_REQUEST_CHARS} chars`);
    }
    if (this.offers.has(payload.task_id)) {
      throw new EcfError("conflict", `dispatch for task ${payload.task_id} is already in flight`);
    }
    if (this.leaseInFlight.has(leaseId)) {
      throw new EcfError("conflict", `lease ${leaseId} already carries one in-flight dispatch`);
    }
    return new Promise<AgentTaskResultInput>((resolve, reject) => {
      const settle = { resolve, reject } as Pick<OfferRecord, "resolve" | "reject">;
      const record: OfferRecord = {
        payload,
        leaseId,
        offeredAtMs: this.nowMs(),
        claimed: false,
        resolve: settle.resolve,
        reject: settle.reject,
      };
      this.offers.set(payload.task_id, record);
      this.leaseInFlight.add(leaseId);
      const timer = setTimeout(() => {
        const current = this.offers.get(payload.task_id);
        if (current === record) {
          this.drop(record);
          record.reject(new EcfError("conflict", `dispatch for task ${payload.task_id} timed out after ${this.timeoutMs}ms`));
        }
      }, this.timeoutMs);
      // Do not hold the process open for an abandoned dispatch.
      timer.unref?.();
      record.reject = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      record.resolve = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
    });
  }

  /**
   * Guest pull: the OLDEST unclaimed offer for exactly this lease. Returns
   * null when the lease has nothing to do. A foreign lease can never observe
   * or claim another lease's offer.
   */
  pollNext(leaseId: string): AgentTaskOfferPayload | null {
    let oldest: OfferRecord | null = null;
    for (const record of this.offers.values()) {
      if (record.leaseId !== leaseId || record.claimed) continue;
      if (oldest === null || record.offeredAtMs < oldest.offeredAtMs) oldest = record;
    }
    if (oldest === null) return null;
    oldest.claimed = true;
    return { task_id: oldest.payload.task_id, request: oldest.payload.request };
  }

  /**
   * Guest result: resolves the waiter for the task claimed by this lease.
   * A duplicate submit for an already-resolved task is ignored (never throws
   * into the guest's report loop).
   */
  submit(leaseId: string, result: AgentTaskResultInput): { accepted: boolean; reason?: string } {
    if (result.task_id.length === 0) return { accepted: false, reason: "task_id required" };
    const outputBytes = result.output != null ? Buffer.byteLength(result.output, "utf8") : 0;
    const errorBytes = result.error != null ? Buffer.byteLength(result.error, "utf8") : 0;
    if (outputBytes > this.maxResultBytes || errorBytes > this.maxResultBytes) {
      return { accepted: false, reason: `result payload exceeds ${this.maxResultBytes} bytes` };
    }
    const record = this.offers.get(result.task_id);
    if (record === undefined || record.leaseId !== leaseId) {
      return { accepted: false, reason: "no in-flight dispatch for this lease/task" };
    }
    if (!record.claimed) {
      // A result for an unclaimed task is protocol abuse, not a resolution.
      return { accepted: false, reason: "dispatch was never claimed by this lease" };
    }
    const bounded: AgentTaskResultInput = {
      task_id: result.task_id,
      ok: result.ok === true,
      ...(result.output != null ? { output: result.output.slice(0, MAX_OUTPUT_CHARS) } : {}),
      ...(result.error != null ? { error: result.error.slice(0, MAX_OUTPUT_CHARS) } : {}),
    };
    this.drop(record);
    record.resolve(bounded);
    return { accepted: true };
  }

  /** Live dispatch count (monitoring/tests). */
  get size(): number {
    return this.offers.size;
  }

  private drop(record: OfferRecord): void {
    this.offers.delete(record.payload.task_id);
    this.leaseInFlight.delete(record.leaseId);
  }
}
