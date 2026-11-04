import { describe, expect, it } from "vitest";
import {
  classifyEnvironmentState,
  classifyBuildPhase,
  classifyOutcome,
  classifyOutcomeFromStatus,
  environmentActionsForState,
  projectEnvironmentRows,
  projectExecutionRows,
  readyRevisionForBuild,
} from "../src/screens/environments/projection/mod.js";
import {
  planBuildSubmission,
  planCreateSubmission,
  planExecuteSubmission,
  planLifecycleSubmission,
} from "../src/screens/environments/plans/mod.js";

const FIXED_EXCLUSIONS = ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"];
const view = (envId: string, tenant = "acme") => ({
  environment: {
    env_id: envId, tenant, revision_id: "rev-1",
    workspace_contract: { root: "/workspace", contract_version: "v1" },
    compute: { cpu: 2, memory_gib: 4, max_seconds: 3600 },
    state: "READY", generation: 2, state_version: 7,
    current_owner_id: null, current_checkpoint_id: null,
    next_checkpoint_revision: 1, active_operation_id: null, deleted_at: null,
  },
  owner: null,
  allocation: { allocated: true, allocation: null },
  checkpoint: { status: "absent", current_checkpoint: null },
  purge_pending: false,
  workspace: { root: "/workspace", excluded_metadata: FIXED_EXCLUSIONS },
  allocation_release_ambiguous: null,
});

describe("SEP04-B environment/execution projections", () => {
  it("keeps accepted/running/succeeded/failed/ambiguous distinct and never trusts the wire terminal flag", () => {
    expect(classifyOutcome({ state: "accepted", terminal: true })).toMatchObject({ state: "accepted", terminal: false });
    expect(classifyOutcome({ state: "running", terminal: true })).toMatchObject({ state: "running", terminal: false });
    expect(classifyOutcome({ state: "succeeded", terminal: false })).toMatchObject({ state: "succeeded", terminal: true });
    expect(classifyOutcome({ state: "failed", terminal: false })).toMatchObject({ state: "failed", terminal: true });
    expect(classifyOutcome({ state: "queued", terminal: true })).toMatchObject({ state: "queued", terminal: false });
    expect(classifyOutcome({ state: "cancelled", terminal: false })).toMatchObject({ state: "cancelled", terminal: true });
    expect(classifyOutcome({ state: "ambiguous", terminal: true })).toMatchObject({ state: "ambiguous", terminal: false });
    // HTTP acceptance alone never becomes success; unknown states land on ambiguous.
    expect(classifyOutcome(null)).toMatchObject({ state: "ambiguous", terminal: false });
    expect(classifyOutcome({ state: "weird" })).toMatchObject({ state: "ambiguous" });
    expect(classifyOutcome(undefined)).toMatchObject({ state: "ambiguous" });
  });

  it("execution statuses require an explicit terminal result and never default TERMINAL to success", () => {
    expect(classifyOutcomeFromStatus("ACCEPTED")).toMatchObject({ state: "accepted", terminal: false });
    expect(classifyOutcomeFromStatus("STARTED")).toMatchObject({ state: "running", terminal: false });
    expect(classifyOutcomeFromStatus("TERMINAL", { exitCode: 0 })).toMatchObject({ state: "succeeded", terminal: true, tone: "good" });
    expect(classifyOutcomeFromStatus("TERMINAL", { exitCode: 1 })).toMatchObject({ state: "failed", terminal: true, tone: "bad" });
    expect(classifyOutcomeFromStatus("TERMINAL", null)).toMatchObject({ state: "ambiguous", terminal: false, tone: "warn" });
    expect(classifyOutcomeFromStatus("TERMINAL", {})).toMatchObject({ state: "ambiguous", terminal: false });
    expect(classifyOutcomeFromStatus("AMBIGUOUS")).toMatchObject({ state: "ambiguous", terminal: false });
    expect(classifyOutcomeFromStatus("LOST")).toMatchObject({ state: "ambiguous", terminal: false });
  });

  it("only exposes lifecycle actions that make sense for the authoritative state", () => {
    expect(environmentActionsForState("READY", "current")).toEqual(["execute", "save", "save_then_release", "delete"]);
    expect(environmentActionsForState("READY", "current")).not.toContain("resume_current");
    expect(environmentActionsForState("RELEASED", "current")).toEqual(["resume_current", "delete"]);
    expect(environmentActionsForState("RELEASED", "absent")).toEqual(["delete"]);
    expect(environmentActionsForState("DELETED", "current")).toEqual([]);
    for (const state of ["CREATING", "SAVING", "RELEASING", "RESUMING", "DELETING", "???", null]) {
      expect(environmentActionsForState(state, "current")).toEqual([]);
    }
  });

  it("environment states: READY is usable, transitions are busy, unknown is never READY", () => {
    expect(classifyEnvironmentState("READY")).toMatchObject({ busy: false, tone: "good" });
    for (const state of ["CREATING", "SAVING", "RELEASING", "RESUMING", "DELETING"]) {
      expect(classifyEnvironmentState(state).busy).toBe(true);
    }
    expect(classifyEnvironmentState("???")).toMatchObject({ busy: true });
    expect(classifyEnvironmentState(null).label).toContain("未知");
  });

  it("build phases stay truthful and only PUBLISHED plus READY unlocks revision reuse", () => {
    expect(classifyBuildPhase("BUILDING")).toMatchObject({ state: "running", terminal: false });
    expect(classifyBuildPhase("PUSHING")).toMatchObject({ state: "running", terminal: false });
    expect(classifyBuildPhase("PUBLISHED")).toMatchObject({ state: "succeeded", terminal: true });
    expect(classifyBuildPhase("FAILED")).toMatchObject({ state: "failed", terminal: true, tone: "bad" });
    expect(classifyBuildPhase("PUBLICATION_AMBIGUOUS")).toMatchObject({ state: "ambiguous", tone: "warn" });
    expect(classifyBuildPhase("UNKNOWN")).toMatchObject({ state: "ambiguous", tone: "warn" });
    expect(readyRevisionForBuild({
      operation: { phase: "PUBLISHED" },
      runtime_revision: {
        revision_id: "rev-1", state: "READY",
        publication: { complete: true, platform_verified: true },
      },
    })).toBe("rev-1");
    expect(readyRevisionForBuild({
      operation: { phase: "PUBLISHED" },
      runtime_revision: {
        revision_id: "rev-1", state: "READY",
        publication: { complete: false, platform_verified: true },
      },
    })).toBeNull();
    expect(readyRevisionForBuild({
      operation: { phase: "PUBLISHED" }, runtime_revision: { revision_id: "rev-1", state: "BUILDING" },
    })).toBeNull();
    expect(readyRevisionForBuild({ operation: { phase: "PUBLISHED" }, runtime_revision: null })).toBeNull();
    expect(readyRevisionForBuild({
      operation: { phase: "FAILED" }, runtime_revision: { revision_id: "rev-1", state: "READY" },
    })).toBeNull();
  });

  it("projectEnvironmentRows mirrors the API002 tenant-poisoned semantics", () => {
    expect(projectEnvironmentRows({ environments: [view("env-1")] }, "acme")).toMatchObject({
      ok: true, rows: [{ id: "env-1", generation: 2, stateVersion: 7, checkpointStatus: "absent" }],
    });
    expect(projectEnvironmentRows({ environments: [view("env-1"), view("env-2", "other")] }, "acme"))
      .toEqual({ ok: false, code: "tenant_mismatch" });
    for (const bad of [null, {}, { environments: null }, { environments: [{}] },
      { environments: [{ ...view("env-1"), purge_pending: "no" }] }]) {
      expect(projectEnvironmentRows(bad, "acme").ok).toBe(false);
    }
  });

  it("projectExecutionRows keeps ids and never fabricates rows", () => {
    const execution = {
      execution_id: "exec-1", env_id: "env-1", owner_id: "o", generation: 1,
      agent_incarnation_id: "a", op_id: "op-1",
      spec: { command: ["echo"], timeout_seconds: 5 }, status: "STARTED",
    };
    expect(projectExecutionRows({ executions: [execution] })).toMatchObject({
      ok: true, rows: [{ id: "exec-1", operationId: "op-1", view: { state: "running" } }],
    });
    expect(projectExecutionRows({ executions: [{ ...execution, status: "TERMINAL", result: { exitCode: 2 } }] }))
      .toMatchObject({ ok: true, rows: [{ view: { state: "failed", tone: "bad" } }] });
    expect(projectExecutionRows({ executions: [{ ...execution, status: "TERMINAL", result: null }] }))
      .toMatchObject({ ok: true, rows: [{ view: { state: "ambiguous", tone: "warn" } }] });
    expect(projectExecutionRows({ executions: [{ execution_id: "x" }] }).ok).toBe(false);
    expect(projectExecutionRows(null).ok).toBe(false);
  });
});

describe("SEP04-B form submission plans", () => {
  const buildForm = { revision: "environment-build-json-v1", impact: "上传后异步构建" };
  const createForm = { revision: "environment-create-json-v1", impact: "创建是异步的" };
  const executeForm = { revision: "environment-execute-json-v1", impact: "受理只代表排队" };
  const deleteForm = {
    revision: "environment-lifecycle-json-v1", action: "delete" as const,
    destructive: true, impact: "删除不可撤销",
  };
  const saveForm = {
    revision: "environment-lifecycle-json-v1", action: "save" as const,
    destructive: false, impact: "保存期间不可执行",
  };

  it("build plan validates context/args and reviews metadata without echoing context bytes", () => {
    const good = planBuildSubmission({
      context_b64: "aGVsbG8=", dockerfile_path: "Dockerfile", source_revision: "src-1",
      platform: "linux/amd64", target: "runner", args: "PUBLIC_VALUE=visible",
    }, buildForm);
    expect(good).toMatchObject({
      ok: true,
      payload: {
        revision: "environment-build-json-v1", context_b64: "aGVsbG8=",
        dockerfile_path: "Dockerfile", platform: "linux/amd64", target: "runner",
      },
    });
    if (good.ok) {
      expect(good.review.map((item) => item.value).join("|")).not.toContain("aGVsbG8=");
      expect(good.review.map((item) => item.value).join("|")).toContain("PUBLIC_VALUE");
    }
    expect(planBuildSubmission({ context_b64: "not base64!", dockerfile_path: "Dockerfile", platform: "linux/amd64" }, buildForm))
      .toMatchObject({ ok: false, code: "invalid_context" });
    expect(planBuildSubmission({ context_b64: "aGVsbG8=", dockerfile_path: "../Dockerfile", platform: "linux/amd64" }, buildForm))
      .toMatchObject({ ok: false, code: "invalid_context", field: "dockerfile_path" });
    expect(planBuildSubmission({ context_b64: "aGVsbG8=", dockerfile_path: "Dockerfile", platform: "linux/amd64", args: "BROKEN" }, buildForm))
      .toMatchObject({ ok: false, code: "invalid_build_args", field: "args" });
  });

  it("create plan validates integers and echoes an impact review", () => {
    const good = planCreateSubmission({
      revision_id: "rev-1", cpu: "2", memory_gib: "4", max_seconds: "600",
      egress_class: "internal", provider: "aliyun", regions: "r1, r2",
    }, createForm);
    expect(good).toMatchObject({
      ok: true,
      payload: {
        revision: "environment-create-json-v1", revision_id: "rev-1",
        cpu: 2, memory_gib: 4, max_seconds: 600, egress_class: "internal",
        provider: "aliyun", regions: "r1, r2",
      },
    });
    if (good.ok) {
      expect(good.review.map((item) => item.label)).toContain("影响");
      expect(good.review[0]!.value).toBe("创建是异步的");
    }
    expect(planCreateSubmission({ revision_id: "rev-1", cpu: "2.5", memory_gib: "4", max_seconds: "600", egress_class: "internal" }, createForm))
      .toMatchObject({ ok: false, code: "invalid_integer", field: "cpu" });
    expect(planCreateSubmission({ revision_id: "", cpu: "2", memory_gib: "4", max_seconds: "600", egress_class: "internal" }, createForm))
      .toMatchObject({ ok: false, code: "missing_field", field: "revision_id" });
  });

  it("execute plan splits the command into review and carries the generation fence", () => {
    const good = planExecuteSubmission({
      expected_generation: "3", expected_state_version: "9",
      command: "echo\nhello world", timeout_seconds: "60",
      side_effects: "none", workdir: "/workspace",
    }, executeForm);
    expect(good).toMatchObject({
      ok: true,
      payload: {
        revision: "environment-execute-json-v1",
        expected_generation: 3, expected_state_version: 9,
        command: "echo\nhello world", timeout_seconds: 60, side_effects: "none", workdir: "/workspace",
      },
    });
    if (good.ok) expect(good.review.map((item) => item.value).join("|")).toContain("echo hello world");
    expect(planExecuteSubmission({
      expected_generation: "1", expected_state_version: "0",
      command: "   ", timeout_seconds: "60", side_effects: "none",
    }, executeForm)).toMatchObject({ ok: false, code: "invalid_command" });
    expect(planExecuteSubmission({
      expected_generation: "0", expected_state_version: "0",
      command: "x", timeout_seconds: "60", side_effects: "none",
    }, executeForm)).toMatchObject({ ok: false, code: "invalid_integer" });
  });

  it("destructive lifecycle plans are un-submittable without explicit confirmation", () => {
    const values = { expected_generation: "1", expected_state_version: "2", confirm: "false" };
    expect(planLifecycleSubmission(values, deleteForm))
      .toEqual({ ok: false, code: "confirmation_required", field: "confirm" });
    const confirmed = planLifecycleSubmission({ ...values, confirm: "true" }, deleteForm);
    expect(confirmed).toMatchObject({
      ok: true,
      payload: { action: "delete", confirm: true, expected_generation: 1, expected_state_version: 2 },
    });
    if (confirmed.ok) {
      expect(confirmed.review.map((item) => item.label)).toContain("显式确认");
      expect(confirmed.review.some((item) => item.value === "删除不可撤销")).toBe(true);
    }
    // Non-destructive save needs no confirmation but still carries the fence.
    const savePlan = planLifecycleSubmission({ expected_generation: "1", expected_state_version: "2" }, saveForm);
    expect(savePlan).toMatchObject({ ok: true, payload: { action: "save" } });
    if (savePlan.ok) expect("confirm" in savePlan.payload).toBe(false);
  });
});
