/**
 * SUPPORT-A03-JOURNAL (#819) — success commits into the existing journal only.
 * No provider, lease, MCP, cloud or SQLite session-DB side effects.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { AgentTaskSuccessPublicationInput } from "../src/store/store-contract.ts";

const T0 = "2026-11-08T08:00:00Z";
const T1 = "2026-11-08T08:01:00Z";
const T2 = "2026-11-08T08:02:00Z";
const DIGEST = "c".repeat(64);
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

function pathForReopen(): string {
  const dir = mkdtempSync(join(tmpdir(), "runx-agent-task-result-"));
  temps.push(dir);
  return join(dir, "cp.sqlite");
}
function claim(store: SqliteStore, kind: "agent_task" | "image_build" = "agent_task") {
  return store.claimResourceOperation({
    opId: "op-task-1", tenant: "tenant-a", requestKey: "req-1", kind,
    inputFingerprint: "f".repeat(64), operationToken: "token-a",
    input: { task_id: "tally-task-1", lease_id: "lease-a", node_image_revision_id: "image-v1" },
    createdAt: T0,
  });
}
function start(store: SqliteStore) {
  return store.transitionResourceOperation({
    opId: "op-task-1", tenant: "tenant-a", inputFingerprint: "f".repeat(64),
    operationToken: "token-a", from: "PENDING", to: "RUNNING", updatedAt: T1,
  });
}
const verified: AgentTaskSuccessPublicationInput = {
  opId: "op-task-1", tenant: "tenant-a", inputFingerprint: "f".repeat(64),
  operationToken: "token-a", from: "RUNNING", updatedAt: T2,
  result: { task_id: "tally-task-1", result_ref: "nfs:project-a/results/task-1.json",
    result_sha256: DIGEST, result_bytes: 123 },
};
function code(fn: () => unknown) {
  try { fn(); } catch (err) {
    expect(err).toBeInstanceOf(EcfError);
    return (err as EcfError).code;
  }
  throw new Error("expected a typed failure");
}

describe("support A03 — atomic agent_task result publication in one CP journal", () => {
  it("commits result pointer and terminal SUCCEEDED together with no parallel task table", () => {
    const store = new SqliteStore();
    try {
      claim(store); start(store);
      const op = store.publishAgentTaskSuccess(verified);
      expect(op.status).toBe("SUCCEEDED");
      expect(op.kind).toBe("agent_task");
      expect(op.error).toBeNull();
      expect(op.output).toEqual({ kind: "agent_task_result", ...verified.result });
      expect(store.getResourceOperationByRequestKey("tenant-a", "req-1")?.output).toEqual(op.output);
      expect(store.listRecoverableResourceOperations("agent_task")).toEqual([]);
    } finally { store.close(); }
  });

  it("identical success retry is idempotent after a lost client response", () => {
    const store = new SqliteStore();
    try {
      claim(store); start(store);
      const initial = store.publishAgentTaskSuccess(verified);
      const replay = store.publishAgentTaskSuccess(verified);
      expect(replay).toEqual(initial);
      expect(replay.updated_at).toBe(T2);
      const resubmitted = claim(store);
      expect(resubmitted.kind).toBe("replay");
      expect(resubmitted.operation.status).toBe("SUCCEEDED");
    } finally { store.close(); }
  });

  it("different immutable result for the same operation cannot overwrite completed result", () => {
    const store = new SqliteStore();
    try {
      claim(store); start(store); store.publishAgentTaskSuccess(verified);
      expect(code(() => store.publishAgentTaskSuccess({
        ...verified, result: { ...verified.result, result_sha256: "d".repeat(64) },
      }))).toBe("conflict");
      expect(store.getResourceOperation("op-task-1")?.output).toEqual({ kind: "agent_task_result", ...verified.result });
    } finally { store.close(); }
  });

  it("cannot publish a different task result under a valid journal token", () => {
    const store = new SqliteStore();
    try {
      claim(store); start(store);
      expect(code(() => store.publishAgentTaskSuccess({
        ...verified, result: { ...verified.result, task_id: "other-task" },
      }))).toBe("conflict");
      expect(store.getResourceOperation("op-task-1")?.status).toBe("RUNNING");
    } finally { store.close(); }
  });

  it("image_build kind is never allowed to publish an agent task result", () => {
    const store = new SqliteStore();
    try {
      claim(store, "image_build"); start(store);
      expect(code(() => store.publishAgentTaskSuccess(verified))).toBe("validation");
      expect(store.getResourceOperation("op-task-1")?.status).toBe("RUNNING");
    } finally { store.close(); }
  });

  it("forged tenant, token or fingerprint cannot publish or replay success", () => {
    const store = new SqliteStore();
    try {
      claim(store); start(store);
      for (const altered of [
        { ...verified, tenant: "foreign" },
        { ...verified, operationToken: "forged" },
        { ...verified, inputFingerprint: "0".repeat(64) },
      ]) {
        expect(code(() => store.publishAgentTaskSuccess(altered))).toBe("conflict");
      }
      expect(store.getResourceOperation("op-task-1")?.status).toBe("RUNNING");
    } finally { store.close(); }
  });

  it("PENDING cannot publish a result; FAILED cannot resurrect a terminal task", () => {
    const store = new SqliteStore();
    try {
      claim(store);
      expect(code(() => store.publishAgentTaskSuccess(verified))).toBe("conflict");
      store.transitionResourceOperation({
        opId: verified.opId, tenant: verified.tenant, inputFingerprint: verified.inputFingerprint,
        operationToken: verified.operationToken, from: "PENDING", to: "FAILED", updatedAt: T1,
      });
      expect(code(() => store.publishAgentTaskSuccess(verified))).toBe("conflict");
      expect(store.getResourceOperation("op-task-1")?.status).toBe("FAILED");
    } finally { store.close(); }
  });

  it("OUTCOME_UNKNOWN requires verified result before terminal success, not blind failure", () => {
    const store = new SqliteStore();
    try {
      claim(store); start(store);
      store.transitionResourceOperation({
        opId: verified.opId, tenant: verified.tenant, inputFingerprint: verified.inputFingerprint,
        operationToken: verified.operationToken, from: "RUNNING", to: "OUTCOME_UNKNOWN",
        error: "client response lost", updatedAt: T2,
      });
      expect(store.listRecoverableResourceOperations("agent_task")).toHaveLength(1);
      const resolved = store.publishAgentTaskSuccess({ ...verified, from: "OUTCOME_UNKNOWN" });
      expect(resolved.status).toBe("SUCCEEDED");
      expect(resolved.error).toBeNull();
      expect(store.listRecoverableResourceOperations("agent_task")).toHaveLength(0);
    } finally { store.close(); }
  });

  it("rejects result pointer traversal, secrets-shaped strings, bad digest and invalid size", () => {
    const store = new SqliteStore();
    try {
      claim(store); start(store);
      const cases = [
        { ...verified.result, result_ref: "../outside" },
        { ...verified.result, result_ref: "nfs:files?token=leak" },
        { ...verified.result, result_sha256: "NOT_A_HASH" },
        { ...verified.result, result_bytes: -1 },
        { ...verified.result, result_bytes: 1.1 },
        { ...verified.result, task_id: "" },
      ];
      for (const result of cases) {
        expect(code(() => store.publishAgentTaskSuccess({ ...verified, result }))).toBe("validation");
      }
      expect(store.getResourceOperation("op-task-1")?.status).toBe("RUNNING");
    } finally { store.close(); }
  });

  it("generic journal transition remains forbidden from setting SUCCEEDED", () => {
    const store = new SqliteStore();
    try {
      claim(store); start(store);
      expect(code(() => store.transitionResourceOperation({
        opId: verified.opId, tenant: verified.tenant,
        inputFingerprint: verified.inputFingerprint, operationToken: verified.operationToken,
        from: "RUNNING", to: "SUCCEEDED", updatedAt: T2,
      }))).toBe("validation");
    } finally { store.close(); }
  });

  it("result remains durably terminal after closing and reopening real SQLite file", () => {
    const dbPath = pathForReopen();
    const writer = new SqliteStore(dbPath);
    try { claim(writer); start(writer); writer.publishAgentTaskSuccess(verified); }
    finally { writer.close(); }
    const reader = new SqliteStore(dbPath);
    try {
      expect(reader.getResourceOperation("op-task-1")?.status).toBe("SUCCEEDED");
      expect(reader.getResourceOperation("op-task-1")?.output).toEqual({ kind: "agent_task_result", ...verified.result });
      expect(reader.publishAgentTaskSuccess(verified).status).toBe("SUCCEEDED");
    } finally { reader.close(); }
  });
});
