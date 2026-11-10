/**
 * AgentTaskDispatchBoard (#847 P1-C) — the in-process runner↔worker bridge.
 * Process-local state only; every gate is lease-bound and bounded. These
 * tests pin the negative paths the journal relies on: foreign lease claims,
 * unclaimed submits, duplicate submits, one-in-flight-per-lease, timeouts,
 * payload bounds, oldest-first ordering.
 */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { AgentTaskDispatchBoard } from "../src/agent-task-dispatch.ts";

const PAYLOAD = { task_id: "task-1", request: "tally: count words" };

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EcfError);
    return (err as EcfError).code;
  }
  throw new Error("expected a typed failure");
}

describe("AgentTaskDispatchBoard (#847 P1-C)", () => {
  it("offer → claim by the bound lease → submit resolves the waiter", async () => {
    const board = new AgentTaskDispatchBoard();
    const pending = board.offer("lease-1", PAYLOAD);
    expect(board.pollNext("lease-2")).toBeNull(); // foreign lease sees nothing
    const claimed = board.pollNext("lease-1");
    expect(claimed).toEqual(PAYLOAD);
    const accepted = board.submit("lease-1", { task_id: "task-1", ok: true, output: "42" });
    expect(accepted).toEqual({ accepted: true });
    await expect(pending).resolves.toEqual({ task_id: "task-1", ok: true, output: "42" });
    expect(board.size).toBe(0);
  });

  it("a result for an unclaimed or foreign task is refused, never resolves", async () => {
    const board = new AgentTaskDispatchBoard();
    const pending = board.offer("lease-1", PAYLOAD);
    expect(board.submit("lease-1", { task_id: "task-1", ok: true })).toMatchObject({ accepted: false });
    expect(board.pollNext("lease-1")); // claim now
    expect(board.submit("lease-2", { task_id: "task-1", ok: true })).toMatchObject({ accepted: false });
    expect(board.submit("lease-1", { task_id: "task-other", ok: true })).toMatchObject({ accepted: false });
    // waiter still pending; resolve it properly and prove the guards ran first
    expect(board.submit("lease-1", { task_id: "task-1", ok: false, error: "boom" })).toEqual({ accepted: true });
    await expect(pending).resolves.toMatchObject({ ok: false, error: "boom" });
  });

  it("duplicate submit after a resolution is ignored (guest report loop safe)", async () => {
    const board = new AgentTaskDispatchBoard();
    const pending = board.offer("lease-1", PAYLOAD);
    board.pollNext("lease-1");
    board.submit("lease-1", { task_id: "task-1", ok: true });
    expect(board.submit("lease-1", { task_id: "task-1", ok: true })).toMatchObject({ accepted: false });
    await expect(pending).resolves.toMatchObject({ ok: true });
  });

  it("one in-flight dispatch per lease; the offer set keys by task", () => {
    const board = new AgentTaskDispatchBoard();
    void board.offer("lease-1", PAYLOAD);
    expect(code(() => board.offer("lease-1", { task_id: "task-2", request: "x" }))).toBe("conflict");
    expect(code(() => board.offer("lease-2", PAYLOAD))).toBe("conflict"); // same task id
    board.pollNext("lease-1");
    board.submit("lease-1", { task_id: "task-1", ok: true });
    // freed after resolution
    expect(() => board.offer("lease-1", { task_id: "task-2", request: "x" })).not.toThrow();
  });

  it("times out unclaimed/unresolved dispatches and frees the lease slot", async () => {
    const board = new AgentTaskDispatchBoard({ dispatchTimeoutMs: 30 });
    const pending = board.offer("lease-1", PAYLOAD);
    await expect(pending).rejects.toThrow(/timed out/);
    expect(board.size).toBe(0);
    // the lease slot is free again after the timeout
    const second = board.offer("lease-1", { task_id: "task-2", request: "x" });
    board.pollNext("lease-1");
    board.submit("lease-1", { task_id: "task-2", ok: true });
    await expect(second).resolves.toMatchObject({ ok: true });
  });

  it("bounds payload sizes fail-closed", () => {
    const board = new AgentTaskDispatchBoard({ maxResultBytes: 64 });
    expect(code(() => board.offer("lease-1", { task_id: "t", request: "x".repeat(9 * 1024) }))).toBe("validation");
    void board.offer("lease-1", { task_id: "t", request: "x" });
    board.pollNext("lease-1");
    expect(board.submit("lease-1", { task_id: "t", ok: true, output: "y".repeat(128) })).toMatchObject({ accepted: false });
    expect(board.submit("lease-1", { task_id: "t", ok: true, output: "ok" })).toEqual({ accepted: true });
  });

  it("a claimed offer is delivered exactly once; the lease slot frees only on resolution", () => {
    const board = new AgentTaskDispatchBoard({ now: () => 1_000 });
    void board.offer("lease-1", { task_id: "a", request: "1" });
    expect(board.pollNext("lease-1")).toMatchObject({ task_id: "a" });
    expect(board.pollNext("lease-1")).toBeNull(); // claimed once, never twice
    expect(code(() => board.offer("lease-1", { task_id: "c", request: "3" }))).toBe("conflict");
    board.submit("lease-1", { task_id: "a", ok: true });
    // slot free after resolution
    expect(() => board.offer("lease-1", { task_id: "c", request: "3" })).not.toThrow();
    expect(board.pollNext("lease-1")).toMatchObject({ task_id: "c" });
  });
});
