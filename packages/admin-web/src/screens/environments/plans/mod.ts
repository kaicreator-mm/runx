/**
 * SEP04-B (#729) — form submission plans for the schema-driven environment
 * forms. Pure functions: form values -> reviewed submission payload. Every
 * plan carries a human-readable review/impact section that the screen MUST
 * render before submitting; destructive actions only produce a submittable
 * plan after an explicit confirmation value. The server re-validates
 * everything — these plans only prevent honest mistakes, never authority.
 */

export type PlanErrorCode = "missing_field" | "invalid_integer" | "invalid_command" | "confirmation_required";

export type PlanResult =
  | { ok: true; payload: Record<string, unknown>; review: { label: string; value: string }[] }
  | { ok: false; code: PlanErrorCode; field?: string };

function fail(code: PlanErrorCode, field?: string): PlanResult {
  return { ok: false, code, field };
}

function requireText(values: Readonly<Record<string, string>>, name: string): string | PlanResult {
  const value = (values[name] ?? "").trim();
  if (!value) return fail("missing_field", name);
  return value;
}

function parseInteger(values: Readonly<Record<string, string>>, name: string, min: number, max: number): number | PlanResult {
  const raw = (values[name] ?? "").trim();
  if (!raw) return fail("missing_field", name);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fail("invalid_integer", name);
  return value;
}

export interface CreateFormDescriptor {
  revision: string;
  impact: string;
}

/** Plan a create submission (S0 environment:create contract surface). */
export function planCreateSubmission(
  values: Readonly<Record<string, string>>,
  form: CreateFormDescriptor,
): PlanResult {
  const revisionId = requireText(values, "revision_id");
  if (typeof revisionId !== "string") return revisionId;
  const cpu = parseInteger(values, "cpu", 1, 512);
  if (typeof cpu !== "number") return cpu;
  const memoryGiB = parseInteger(values, "memory_gib", 1, 4096);
  if (typeof memoryGiB !== "number") return memoryGiB;
  const maxSeconds = parseInteger(values, "max_seconds", 1, 86400 * 14);
  if (typeof maxSeconds !== "number") return maxSeconds;
  const egressClass = requireText(values, "egress_class");
  if (typeof egressClass !== "string") return egressClass;
  const provider = (values["provider"] ?? "").trim();
  const regions = (values["regions"] ?? "").trim();
  return {
    ok: true,
    payload: {
      revision: form.revision,
      revision_id: revisionId,
      cpu,
      memory_gib: memoryGiB,
      max_seconds: maxSeconds,
      egress_class: egressClass,
      provider,
      regions,
    },
    review: [
      { label: "影响", value: form.impact },
      { label: "运行时修订", value: revisionId },
      { label: "规格", value: `${cpu} CPU / ${memoryGiB} GiB / 最长 ${maxSeconds}s` },
      { label: "出站类别", value: egressClass },
      { label: "云厂商 / 区域", value: `${provider || "不限"} / ${regions || "不限"}` },
    ],
  };
}

export interface ExecuteFormDescriptor {
  revision: string;
  impact: string;
}

/** Plan an execute submission (S0 environment:execute contract surface). */
export function planExecuteSubmission(
  values: Readonly<Record<string, string>>,
  form: ExecuteFormDescriptor,
): PlanResult {
  const expectedGeneration = parseInteger(values, "expected_generation", 1, Number.MAX_SAFE_INTEGER);
  if (typeof expectedGeneration !== "number") return expectedGeneration;
  const expectedStateVersion = parseInteger(values, "expected_state_version", 0, Number.MAX_SAFE_INTEGER);
  if (typeof expectedStateVersion !== "number") return expectedStateVersion;
  const timeoutSeconds = parseInteger(values, "timeout_seconds", 1, 86400);
  if (typeof timeoutSeconds !== "number") return timeoutSeconds;
  const commandRaw = values["command"] ?? "";
  const command = commandRaw.split("\n").map((part) => part.trim()).filter(Boolean);
  if (command.length === 0) return fail("invalid_command", "command");
  const sideEffects = requireText(values, "side_effects");
  if (typeof sideEffects !== "string") return sideEffects;
  const workdir = (values["workdir"] ?? "").trim();
  return {
    ok: true,
    payload: {
      revision: form.revision,
      expected_generation: expectedGeneration,
      expected_state_version: expectedStateVersion,
      command: commandRaw,
      timeout_seconds: timeoutSeconds,
      side_effects: sideEffects,
      ...(workdir ? { workdir } : {}),
    },
    review: [
      { label: "影响", value: form.impact },
      { label: "代 / 状态版本栅栏", value: `generation=${expectedGeneration} / state_version=${expectedStateVersion}` },
      { label: "命令", value: command.join(" ") },
      { label: "超时 / 副作用", value: `${timeoutSeconds}s / ${sideEffects}` },
    ],
  };
}

export interface LifecycleFormDescriptor {
  revision: string;
  action: "save" | "save_then_release" | "resume_current" | "delete";
  destructive: boolean;
  impact: string;
}

/**
 * Plan a lifecycle submission. Destructive actions (save_then_release,
 * delete) require the explicit confirmation value — the plan is otherwise
 * un-submittable, so the screen can never accidentally fire them.
 */
export function planLifecycleSubmission(
  values: Readonly<Record<string, string>>,
  form: LifecycleFormDescriptor,
): PlanResult {
  const expectedGeneration = parseInteger(values, "expected_generation", 1, Number.MAX_SAFE_INTEGER);
  if (typeof expectedGeneration !== "number") return expectedGeneration;
  const expectedStateVersion = parseInteger(values, "expected_state_version", 0, Number.MAX_SAFE_INTEGER);
  if (typeof expectedStateVersion !== "number") return expectedStateVersion;
  if (form.destructive && values["confirm"] !== "true") {
    return fail("confirmation_required", "confirm");
  }
  return {
    ok: true,
    payload: {
      revision: form.revision,
      action: form.action,
      expected_generation: expectedGeneration,
      expected_state_version: expectedStateVersion,
      ...(form.destructive ? { confirm: true } : {}),
    },
    review: [
      { label: "影响", value: form.impact },
      { label: "代 / 状态版本栅栏", value: `generation=${expectedGeneration} / state_version=${expectedStateVersion}` },
      ...(form.destructive ? [{ label: "显式确认", value: "已确认执行破坏性操作" }] : []),
    ],
  };
}
