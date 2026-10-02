/**
 * API001 bounded repair coverage for independent review R1 findings.
 * Pure contract tests only; no route, transport, Store, CP or provider claim.
 */
import { describe, expect, it } from "vitest";
import {
  APPLICATION_API_CONTRACT_VERSION,
  type ApplicationError,
  ApplicationErrorSchema,
  ApplicationExecutionResultResponseSchema,
  ApplicationOperationOutcomeSchema,
  ApplicationOperationPollResponseSchema,
  ApplicationWorkspaceSummarySchema,
  ambiguousApplicationOutcome,
  applicationOutcomeFromOperation,
  notVisibleApplicationError,
  safeApplicationError,
} from "../src/application-api.ts";
import {
  EnvironmentExecutionSchema,
  EnvironmentOperationSchema,
  type EnvironmentOperationKind,
  type EnvironmentOperationPhase,
} from "../src/environment.ts";
import { WORKSPACE_ROOT } from "../src/checkpoint.ts";

const API_VERSION = APPLICATION_API_CONTRACT_VERSION;

function operation(
  kind: EnvironmentOperationKind,
  phase: EnvironmentOperationPhase,
  opId = `op-${kind.toLowerCase()}`,
) {
  return EnvironmentOperationSchema.parse({
    op_id: opId,
    env_id: "env-1",
    expected_generation: 1,
    expected_state_version: 3,
    kind,
    idempotency_key: `key-${opId}`,
    input_hash: `hash-${opId}`,
    phase,
    pinned_owner_id: "owner-1",
    error: phase === "FAILED" ? `${kind.toLowerCase()} failed` : null,
  });
}

function execution(status: "ACCEPTED" | "STARTED" | "TERMINAL" | "AMBIGUOUS") {
  return EnvironmentExecutionSchema.parse({
    execution_id: "execution-1",
    env_id: "env-1",
    owner_id: "owner-1",
    generation: 1,
    agent_incarnation_id: "incarnation-1",
    op_id: "op-execute",
    spec: {
      command: ["sh", "-lc", "printf hello"],
      timeout_seconds: 60,
      side_effects: "external",
    },
    status,
  });
}

function outcome(
  state: "accepted" | "running" | "succeeded" | "failed",
  operationId = "op-execute",
) {
  return ApplicationOperationOutcomeSchema.parse({
    operation_id: operationId,
    state,
    terminal: state === "succeeded" || state === "failed",
    error:
      state === "failed"
        ? safeApplicationError("operation_failure", "execution failed", {
            operation_id: operationId,
          })
        : null,
  });
}

describe("API001 R1 P1-1 lifecycle projection repair", () => {
  it("rejects FAILED SAVE projected as RELEASED", () => {
    const save = operation("SAVE", "FAILED", "op-save");
    const failed = applicationOutcomeFromOperation(save);

    expect(
      ApplicationOperationPollResponseSchema.safeParse({
        api_version: API_VERSION,
        operation: save,
        outcome: failed,
        environment_state: "READY",
      }).success,
    ).toBe(true);
    expect(
      ApplicationOperationPollResponseSchema.safeParse({
        api_version: API_VERSION,
        operation: save,
        outcome: failed,
        environment_state: "RELEASED",
      }).success,
    ).toBe(false);
  });

  it("rejects RUNNING ambiguous RELEASE projected as RELEASED", () => {
    const release = operation("RELEASE", "RUNNING", "op-release");
    const ambiguous = ambiguousApplicationOutcome(
      release.op_id,
      "checkpoint committed but ownership release is uncertain",
    );

    expect(
      ApplicationOperationPollResponseSchema.safeParse({
        api_version: API_VERSION,
        operation: release,
        outcome: ambiguous,
        environment_state: "RELEASING",
      }).success,
    ).toBe(true);
    expect(
      ApplicationOperationPollResponseSchema.safeParse({
        api_version: API_VERSION,
        operation: release,
        outcome: ambiguous,
        environment_state: "RELEASED",
      }).success,
    ).toBe(false);
  });

  it("rejects nonterminal and failed RESUME projected as READY", () => {
    const runningResume = operation("RESUME", "RUNNING", "op-resume-running");
    const failedResume = operation("RESUME", "FAILED", "op-resume-failed");

    expect(
      ApplicationOperationPollResponseSchema.safeParse({
        api_version: API_VERSION,
        operation: runningResume,
        outcome: applicationOutcomeFromOperation(runningResume),
        environment_state: "RESUMING",
      }).success,
    ).toBe(true);
    expect(
      ApplicationOperationPollResponseSchema.safeParse({
        api_version: API_VERSION,
        operation: runningResume,
        outcome: applicationOutcomeFromOperation(runningResume),
        environment_state: "READY",
      }).success,
    ).toBe(false);
    expect(
      ApplicationOperationPollResponseSchema.safeParse({
        api_version: API_VERSION,
        operation: failedResume,
        outcome: applicationOutcomeFromOperation(failedResume),
        environment_state: "READY",
      }).success,
    ).toBe(false);
  });
});

describe("API001 R1 P1-2 identity-hiding errors", () => {
  it("makes the forbidden schema unable to encode an operation identity", () => {
    expect(
      ApplicationErrorSchema.safeParse({
        code: "forbidden",
        message: "resource not visible",
        operation_id: "foreign-op-1",
        retryable: false,
      }).success,
    ).toBe(false);
    expect(() =>
      safeApplicationError("forbidden", "resource not visible", {
        operation_id: "foreign-op-1",
      }),
    ).toThrow();
    expect(
      ApplicationErrorSchema.parse({
        code: "forbidden",
        message: "resource not visible",
        retryable: false,
      }).operation_id,
    ).toBeNull();
  });

  it("rejects direct not_visible construction with identity or existence-bearing messages", () => {
    for (const message of [
      "foreign environment env-secret-42 exists",
      "operation op-foreign-77 exists in tenant acme",
      "environment env-9f2c belongs to another tenant",
    ]) {
      expect(
        ApplicationErrorSchema.safeParse({
          code: "not_visible",
          message,
          operation_id: null,
          retryable: false,
        }).success,
      ).toBe(false);
    }
  });

  it("accepts exactly the fixed not_visible literal shape", () => {
    expect(
      ApplicationErrorSchema.parse({
        code: "not_visible",
        message: "resource not visible",
        operation_id: null,
        retryable: false,
      }),
    ).toEqual({
      code: "not_visible",
      message: "resource not visible",
      operation_id: null,
      retryable: false,
    });
  });

  it("normalizes generic-constructor not_visible calls to the fixed shape", () => {
    expect(
      safeApplicationError("not_visible", "foreign environment env-secret-42 exists", {
        operation_id: "foreign-op-1",
      }),
    ).toEqual({
      code: "not_visible",
      message: "resource not visible",
      operation_id: null,
      retryable: false,
    });
    expect(notVisibleApplicationError()).toEqual({
      code: "not_visible",
      message: "resource not visible",
      operation_id: null,
      retryable: false,
    });
  });

  it("narrows the exported not_visible message type to the fixed literal", () => {
    type NotVisibleApplicationError = Extract<ApplicationError, { code: "not_visible" }>;
    type NotVisibleMessageIsLiteral = [
      NotVisibleApplicationError["message"],
    ] extends ["resource not visible"]
      ? true
      : false;
    const messageIsLiteral: NotVisibleMessageIsLiteral = true;
    expect(messageIsLiteral).toBe(true);
  });
});

describe("API001 R1 P2-1 execution/outcome truth", () => {
  it("rejects premature terminal success and preserves AMBIGUOUS truth", () => {
    for (const status of ["ACCEPTED", "STARTED"] as const) {
      expect(
        ApplicationExecutionResultResponseSchema.safeParse({
          api_version: API_VERSION,
          execution: execution(status),
          outcome: outcome("succeeded"),
        }).success,
      ).toBe(false);
    }

    expect(
      ApplicationExecutionResultResponseSchema.safeParse({
        api_version: API_VERSION,
        execution: execution("AMBIGUOUS"),
        outcome: outcome("succeeded"),
      }).success,
    ).toBe(false);

    expect(
      ApplicationExecutionResultResponseSchema.safeParse({
        api_version: API_VERSION,
        execution: execution("STARTED"),
        outcome: outcome("running"),
      }).success,
    ).toBe(true);

    expect(
      ApplicationExecutionResultResponseSchema.safeParse({
        api_version: API_VERSION,
        execution: execution("AMBIGUOUS"),
        outcome: ambiguousApplicationOutcome("op-execute"),
      }).success,
    ).toBe(true);
  });
});

describe("API001 R1 P2-2 fixed workspace exclusion projection", () => {
  const fixed = [
    "uid",
    "gid",
    "acl",
    "xattr",
    "timestamps",
    "hard_link_identity",
    "outside_root",
    "rootfs",
    "memory",
    "process",
    "foreign_mounts",
  ] as const;

  it("accepts exactly the frozen exclusion projection and rejects subsets/duplicates", () => {
    expect(
      ApplicationWorkspaceSummarySchema.safeParse({
        root: WORKSPACE_ROOT,
        excluded_metadata: fixed,
      }).success,
    ).toBe(true);

    expect(
      ApplicationWorkspaceSummarySchema.safeParse({
        root: WORKSPACE_ROOT,
        excluded_metadata: fixed.slice(0, -1),
      }).success,
    ).toBe(false);

    expect(
      ApplicationWorkspaceSummarySchema.safeParse({
        root: WORKSPACE_ROOT,
        excluded_metadata: [...fixed.slice(0, -1), "process"],
      }).success,
    ).toBe(false);
  });
});
