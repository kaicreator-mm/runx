/**
 * JobService tests: submit idempotency (AC8), guarded transitions (§15),
 * cancel paths, §8.4 retry requeue.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { JobService } from "../src/jobs.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { TestClock, makeSpec } from "./fakes.ts";

describe("JobService", () => {
  let store: SqliteStore;
  let clock: TestClock;
  let jobs: JobService;

  beforeEach(() => {
    store = new SqliteStore(":memory:");
    clock = new TestClock();
    jobs = new JobService({ store, clock: clock.fn });
  });

  it("submit is idempotent by (tenant, idempotency_key) — replay returns the same job unchanged (AC8)", () => {
    const spec = makeSpec({ job: { idempotency_key: "k1", tenant: "t1" } });
    const first = jobs.submit(spec);
    expect(first.created).toBe(true);
    expect(first.job.state).toBe("Queued");

    clock.advance(60);
    jobs.transition(first.job.job_id, "Placing"); // mutate state; replay must NOT reset it
    const mutated = jobs.get(first.job.job_id);

    const replay = jobs.submit(spec);
    expect(replay.created).toBe(false);
    expect(replay.job.job_id).toBe(first.job.job_id);
    expect(replay.job).toEqual(mutated); // returned unchanged
  });

  it("different tenants may reuse the same idempotency key", () => {
    const a = jobs.submit(makeSpec({ job: { idempotency_key: "shared", tenant: "t1" } }));
    const b = jobs.submit(makeSpec({ job: { idempotency_key: "shared", tenant: "t2" } }));
    expect(a.job.job_id).not.toBe(b.job.job_id);
  });

  it("walks the §15 lifecycle and stamps queued_at/started_at/finished_at", () => {
    const { job } = jobs.submit(makeSpec());
    expect(job.queued_at).toBe(clock.now);
    expect(job.started_at).toBeNull();

    jobs.transition(job.job_id, "Placing");
    jobs.transition(job.job_id, "Acquiring", { lease_id: "lease-1" });
    clock.advance(30);
    const preparing = jobs.transition(job.job_id, "Preparing");
    expect(preparing.started_at).toBe("2026-09-20T00:00:30Z");
    jobs.transition(job.job_id, "Running");
    jobs.transition(job.job_id, "Collecting");
    clock.advance(30);
    const done = jobs.transition(job.job_id, "Completed", { result: { state: "Completed", exit_code: 0, artifacts: [], attempts: 1 } });
    expect(done.state).toBe("Completed");
    expect(done.finished_at).toBe("2026-09-20T00:01:00Z");
    expect(jobs.get(job.job_id).lease_id).toBe("lease-1");
  });

  it("rejects illegal transitions with EcfError('conflict')", () => {
    const { job } = jobs.submit(makeSpec());
    try {
      jobs.transition(job.job_id, "Completed"); // Queued → Completed is illegal
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EcfError);
      expect((err as EcfError).code).toBe("conflict");
    }
    // terminal states accept nothing
    jobs.transition(job.job_id, "Cancelled");
    expect(() => jobs.transition(job.job_id, "Queued")).toThrowError(EcfError);
    // same-state transitions are allowed (idempotent events)
    const { job: j2 } = jobs.submit(makeSpec({ job: { idempotency_key: "k2" } }));
    jobs.transition(j2.job_id, "Placing");
    expect(jobs.transition(j2.job_id, "Placing").state).toBe("Placing");
  });

  it("cancel: Queued/Placing die immediately; worker-side states only flag", () => {
    const queued = jobs.submit(makeSpec({ job: { idempotency_key: "cq" } })).job;
    const cancelled = jobs.cancel(queued.job_id);
    expect(cancelled.state).toBe("Cancelled");
    expect(cancelled.cancel_requested).toBe(true);
    expect(cancelled.result?.state).toBe("Cancelled");
    expect(cancelled.finished_at).not.toBeNull();

    const running = jobs.submit(makeSpec({ job: { idempotency_key: "cr" } })).job;
    jobs.transition(running.job_id, "Placing");
    jobs.transition(running.job_id, "Acquiring");
    jobs.transition(running.job_id, "Preparing");
    jobs.transition(running.job_id, "Running");
    const flagged = jobs.cancel(running.job_id);
    expect(flagged.state).toBe("Running"); // gateway/agent path completes the cancel
    expect(flagged.cancel_requested).toBe(true);

    // cancelling a terminal job is a no-op
    const again = jobs.cancel(cancelled.job_id);
    expect(again.state).toBe("Cancelled");
  });

  it("cancel: unknown job → not_found", () => {
    expect(() => jobs.cancel("nope")).toThrowError(EcfError);
    try {
      jobs.get("nope");
      expect.unreachable();
    } catch (err) {
      expect((err as EcfError).code).toBe("not_found");
    }
  });

  it("requeueForRetry: attempt+1, lease cleared, backoff set; external side effects refused (§8.4)", () => {
    const { job } = jobs.submit(makeSpec({ execution: { command: ["x"], timeout_seconds: 60, side_effects: "none" } }));
    jobs.transition(job.job_id, "Placing");
    jobs.transition(job.job_id, "Acquiring", { lease_id: "lease-9" });
    jobs.transition(job.job_id, "Preparing");
    jobs.transition(job.job_id, "Running");

    const requeued = jobs.requeueForRetry(job.job_id, { reason: "interrupted" });
    expect(requeued.state).toBe("Queued");
    expect(requeued.attempt).toBe(2);
    expect(requeued.lease_id).toBeNull();
    expect(requeued.not_before).not.toBeNull();
    expect(requeued.queued_at).toBe(clock.now);

    const external = jobs.submit(makeSpec({
      job: { idempotency_key: "ext" },
      execution: { command: ["x"], timeout_seconds: 60, side_effects: "external" },
    })).job;
    jobs.transition(external.job_id, "Placing");
    expect(() => jobs.requeueForRetry(external.job_id)).toThrowError(EcfError);
  });

  it("requeueNoCapacity walks Acquiring→Placing→Queued with a backoff timestamp", () => {
    const { job } = jobs.submit(makeSpec());
    jobs.transition(job.job_id, "Placing");
    jobs.transition(job.job_id, "Acquiring", { lease_id: "lease-1" });
    const requeued = jobs.requeueNoCapacity(job.job_id, "no candidates", 30);
    expect(requeued.state).toBe("Queued");
    expect(requeued.attempt).toBe(1); // placement failure is not a job failure
    expect(requeued.lease_id).toBeNull();
    expect(requeued.not_before).toBe("2026-09-20T00:00:30Z");
    expect(requeued.last_error).toBe("no candidates");
  });

  it("recordResult stores the JobResult", () => {
    const { job } = jobs.submit(makeSpec());
    jobs.transition(job.job_id, "Placing");
    jobs.transition(job.job_id, "Failed");
    jobs.recordResult(job.job_id, { state: "Failed", exit_code: 3, message: "boom", artifacts: [], attempts: 1 });
    expect(jobs.get(job.job_id).result?.exit_code).toBe(3);
  });
});
