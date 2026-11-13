/**
 * A03 (#661) — AgentTaskOperations over the ONE two-kind CP journal + the
 * headless node-agent runner semantics. Real SQLite-backed journal (incl. a
 * file-backed reopen leg); fake lease port / result sink / executor — no
 * provider, no cloud, no session-DB side effects, no paid calls.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { AgentTaskOperations } from "../src/agent-task-service.ts";
import type { AgentTaskLeasePort } from "../src/agent-task-service.ts";
import type { ResourceOperationRecord } from "../src/store/records.ts";

const T0 = "2026-11-09T09:00:00Z";
const T1 = "2026-11-09T09:01:00Z";
const LEASE = "lease-a01-1";
const REV = "rev-zcode-24.21.0";
/** Pointer for whatever task id the claim actually bound (read from the row). */
function pointerFor(op: { input: unknown }): { task_id: string; result_ref: string; result_sha256: string; result_bytes: number } {
  const task_id = (op.input as { task_id: string }).task_id;
  return { task_id, result_ref: `agent-task-results/${task_id}/result.json`, result_sha256: "c".repeat(64), result_bytes: 42 };
}
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

/** Fake canonical lease port: tenant-a's LEASE is Active and pinned to REV. */
function fakeLeases(): AgentTaskLeasePort {
  return {
    statusWorker({ tenant, leaseId }) {
      if (tenant !== "tenant-a") return undefined;
      if (leaseId === LEASE) return { lease_id: leaseId, state: "Active", node_image_revision_id: REV };
      if (leaseId === "lease-released") return { lease_id: leaseId, state: "Released", node_image_revision_id: REV };
      if (leaseId === "lease-bare") return { lease_id: leaseId, state: "Active", node_image_revision_id: null };
      return undefined;
    },
  };
}
function makeService(path?: string) {
  const store = new SqliteStore(path);
  const clock = { t: T0 };
  const service = new AgentTaskOperations({ store, clock: () => clock.t, leases: fakeLeases() });
  return { store, clock, service };
}
function create(service: AgentTaskOperations, requestKey = "req-1", request = "tally: count words in report.md") {
  return service.createAgentTask({ tenant: "tenant-a", requestKey, input: { lease_id: LEASE, request } });
}
function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EcfError);
    return (err as EcfError).code;
  }
  throw new Error("expected a typed failure");
}
function token(op: ResourceOperationRecord | undefined): string {
  if (op === undefined) throw new Error("missing journal row");
  return op.operation_token;
}

describe("A03 — create binds the canonical lease and pinned revision", () => {
  it("pins the lease's NodeImageRevision into the task identity at claim time", () => {
    const { service, store } = makeService();
    try {
      const created = create(service);
      expect(created.kind).toBe("created");
      expect(created.operation.status).toBe("PENDING");
      expect(created.operation.kind).toBe("agent_task");
      expect(created.operation.input).toMatchObject({ lease_id: LEASE, node_image_revision_id: REV, request: expect.stringContaining("tally") });
      // No second table: the journal row is the only task store.
      expect(store.getResourceOperationByRequestKey("tenant-a", "req-1")?.op_id).toBe(created.operation.op_id);
    } finally { store.close(); }
  });

  it("binds explicit tally project_id into the canonical journal and preserves legacy claim identities", () => {
    const { service, store } = makeService();
    try {
      const input = { lease_id: LEASE, request: "inspect tally knowledge.Store", project_id: "tally" };
      const createProject = () => service.createAgentTask({
        tenant: "tenant-a", requestKey: "proj-1", input,
      });
      const first = createProject();
      expect(first.kind).toBe("created");
      expect(first.operation.input).toMatchObject({
        project_id: "tally", lease_id: LEASE, node_image_revision_id: REV,
      });
      const same = createProject();
      expect(same.kind).toBe("replay");
      expect(same.operation.input_fingerprint).toBe(first.operation.input_fingerprint);
      // A project swap under an already claimed request key MUST be a conflict,
      // even when task content, lease and NodeImageRevision remain identical.
      expect(code(() => service.createAgentTask({
        tenant: "tenant-a", requestKey: "proj-1",
        input: { ...input, project_id: "other" },
      }))).toBe("conflict");
      // Legacy requests omit the new optional field entirely, preserving the
      // pre-existing JSON journal shape and request-key replay fingerprints.
      const legacy = create(service, "legacy-1", input.request);
      expect(legacy.operation.input).not.toHaveProperty("project_id");
      const replay = create(service, "legacy-1", input.request);
      expect(replay.kind).toBe("replay");
      expect(replay.operation.input_fingerprint).toBe(legacy.operation.input_fingerprint);
      expect(() => service.createAgentTask({
        tenant: "tenant-a", requestKey: "bad-project",
        input: { ...input, project_id: "../escape" },
      })).toThrow();
    } finally { store.close(); }
  });

  it("same key + identical input replays; different input is a conflict", () => {
    const { service, store } = makeService();
    try {
      const first = create(service);
      const replay = create(service);
      expect(replay.kind).toBe("replay");
      expect(replay.operation.op_id).toBe(first.operation.op_id);
      expect(code(() => create(service, "req-1", "tally: DIFFERENT request"))).toBe("conflict");
    } finally { store.close(); }
  });

  it("unknown lease, inactive lease, revision-less lease and foreign tenant fail closed", () => {
    const { service, store } = makeService();
    try {
      expect(code(() => service.createAgentTask({ tenant: "tenant-a", requestKey: "r", input: { lease_id: "lease-none", request: "x" } }))).toBe("validation");
      expect(code(() => service.createAgentTask({ tenant: "tenant-a", requestKey: "r", input: { lease_id: "lease-released", request: "x" } }))).toBe("conflict");
      expect(code(() => service.createAgentTask({ tenant: "tenant-a", requestKey: "r", input: { lease_id: "lease-bare", request: "x" } }))).toBe("conflict");
      expect(service.statusAgentTask({ tenant: "tenant-b", requestKey: "r" })).toBeUndefined();
    } finally { store.close(); }
  });
});

describe("A03 — guarded lifecycle and typed result readback", () => {
  it("start moves PENDING→RUNNING and lists the row recoverable; result readback is in-flight", () => {
    const { service, store } = makeService();
    try {
      create(service);
      const op = service.statusAgentTask({ tenant: "tenant-a", requestKey: "req-1" });
      const running = service.startAgentTask({ tenant: "tenant-a", opId: op!.op_id, operationToken: token(op) });
      expect(running.status).toBe("RUNNING");
      expect(service.recoverableAgentTasks().map(r => r.op_id)).toContain(op!.op_id);
      expect(service.resultAgentTask({ tenant: "tenant-a", requestKey: "req-1" })).toMatchObject({ found: true, status: "RUNNING", result: null });
    } finally { store.close(); }
  });

  it("publishes a verified result pointer atomically and durably (file-backed reopen)", () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-a03-"));
    temps.push(dir);
    const path = join(dir, "cp.sqlite");
    const first = makeService(path);
    try {
      create(first.service);
      const op = first.service.statusAgentTask({ tenant: "tenant-a", requestKey: "req-1" })!;
      first.service.startAgentTask({ tenant: "tenant-a", opId: op.op_id, operationToken: token(op) });
      const done = first.service.publishAgentTaskResult({ tenant: "tenant-a", opId: op.op_id, operationToken: token(op), result: pointerFor(op) });
      expect(done.status).toBe("SUCCEEDED");
      expect(done.output).toEqual({ kind: "agent_task_result", ...pointerFor(op) });
      expect(first.service.recoverableAgentTasks()).toEqual([]);
    } finally { first.store.close(); }
    const expectedPointer = pointerFor(
      (() => { const probe = makeService(path); try { return probe.service.statusAgentTask({ tenant: "tenant-a", requestKey: "req-1" })!; } finally { probe.store.close(); } })(),
    );
    const reopened = makeService(path);
    try {
      const readback = reopened.service.resultAgentTask({ tenant: "tenant-a", requestKey: "req-1" });
      expect(readback.found).toBe(true);
      expect(readback.status).toBe("SUCCEEDED");
      expect(readback.result).toEqual(expectedPointer);
    } finally { reopened.store.close(); }
  });

  it("lost response ⇒ OUTCOME_UNKNOWN stays recoverable and never auto-fails; a verified result resolves SUCCEEDED", () => {
    const { service, store } = makeService();
    try {
      create(service);
      const op = service.statusAgentTask({ tenant: "tenant-a", requestKey: "req-1" })!;
      service.startAgentTask({ tenant: "tenant-a", opId: op.op_id, operationToken: token(op) });
      service.markAgentTaskOutcomeUnknown({ tenant: "tenant-a", opId: op.op_id, operationToken: token(op), reason: "client response lost" });
      const unknown = service.statusAgentTask({ tenant: "tenant-a", requestKey: "req-1" });
      expect(unknown?.status).toBe("OUTCOME_UNKNOWN");
      expect(unknown?.error).toBe("client response lost");
      expect(service.recoverableAgentTasks().map(r => r.op_id)).toContain(op.op_id);
      const resolved = service.publishAgentTaskResult({ tenant: "tenant-a", opId: op.op_id, operationToken: token(op), result: pointerFor(op) });
      expect(resolved.status).toBe("SUCCEEDED");
      expect(resolved.error).toBeNull();
      expect(service.resultAgentTask({ tenant: "tenant-a", requestKey: "req-1" }).result).toEqual(pointerFor(op));
    } finally { store.close(); }
  });

  it("duplicate identical publish replays; conflicting pointer / PENDING / FAILED / forged identity fail closed", () => {
    const { service, store } = makeService();
    try {
      create(service);
      const op = service.statusAgentTask({ tenant: "tenant-a", requestKey: "req-1" })!;
      service.startAgentTask({ tenant: "tenant-a", opId: op.op_id, operationToken: token(op) });
      service.publishAgentTaskResult({ tenant: "tenant-a", opId: op.op_id, operationToken: token(op), result: pointerFor(op) });
      expect(service.publishAgentTaskResult({ tenant: "tenant-a", opId: op.op_id, operationToken: token(op), result: pointerFor(op) }).status).toBe("SUCCEEDED");
      expect(code(() => service.publishAgentTaskResult({ tenant: "tenant-a", opId: op.op_id, operationToken: token(op), result: { ...pointerFor(op), result_sha256: "d".repeat(64) } }))).toBe("conflict");
      // A second task still PENDING cannot publish a result.
      const second = create(service, "req-2", "second");
      expect(code(() => service.publishAgentTaskResult({ tenant: "tenant-a", opId: second.operation.op_id, operationToken: token(second.operation), result: { ...pointerFor(second.operation), result_sha256: "e".repeat(64) } }))).toBe("conflict");
      // FAILED is terminal; no resurrection.
      const third = create(service, "req-3", "third");
      service.failAgentTask({ tenant: "tenant-a", opId: third.operation.op_id, operationToken: token(third.operation), reason: "executor crash before any bytes" });
      expect(code(() => service.publishAgentTaskResult({ tenant: "tenant-a", opId: third.operation.op_id, operationToken: token(third.operation), result: { ...pointerFor(third.operation), result_sha256: "f".repeat(64) } }))).toBe("conflict");
      // Foreign tenant hides existence; forged token on a live row conflicts.
      expect(code(() => service.startAgentTask({ tenant: "tenant-x", opId: op.op_id, operationToken: token(op) }))).toBe("not_found");
      expect(code(() => service.failAgentTask({ tenant: "tenant-a", opId: second.operation.op_id, operationToken: "forged", reason: "x" }))).toBe("conflict");
    } finally { store.close(); }
  });
});
