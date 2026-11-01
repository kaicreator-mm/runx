/** UX03-nodes: form-only projection, CP still owns registration and validation. */
import { parseFormSubmission } from "../forms/schema.ts";
import type { FormDefinition } from "../forms/schema.ts";
import { DYNAMIC_FORM_CSS, renderDynamicForm } from "../forms/render.ts";

export const POOL_REGISTRATION_REVISION = "pool-register-ui-v2-r1";

export const poolRegistrationDefinition: FormDefinition = {
  id: "pool_register",
  revision: POOL_REGISTRATION_REVISION,
  title: "注册固定池节点",
  fields: [
    { name: "node_id", label: "节点标识", kind: "text", required: true, maxLength: 128,
      help: "填写已有机器的唯一节点标识；注册不等于 Agent 已在线。" },
    { name: "cpu", label: "CPU 核数", kind: "integer", required: true, min: 1 },
    { name: "memory_gib", label: "内存 GiB", kind: "decimal", required: true, min: 1, step: 0.5 },
    { name: "arch", label: "CPU 架构", kind: "text", maxLength: 32, help: "留空使用 x86_64。" },
    { name: "region", label: "区域", kind: "text", maxLength: 96, help: "可选，按控制面实际支持的区域标识填写。" },
  ],
};

export function renderPoolRegistrationForm(input: {
  role: string; authVia: "session" | "token"; csrf: string;
}): string {
  const canSubmit = ["operator", "admin"].includes(input.role) && input.authVia === "session";
  const html = renderDynamicForm(poolRegistrationDefinition, {
    action: "/pool/register",
    csrfToken: canSubmit ? input.csrf : "",
    canSubmit,
    disabledReason: "仅具有交互式会话的操作员或管理员可以注册固定池节点。",
    submitLabel: "注册节点",
    values: { arch: "x86_64", cpu: "4", memory_gib: "8" },
  });
  return `<details class="ux-register-node">
    <summary>注册已有机器到固定池（高级）</summary>
    <p class="muted">此操作只向控制面注册节点信息，不会远程安装 Agent。需在对应机器单独运行受信任的 Agent 才能执行任务。</p>
    <style>${DYNAMIC_FORM_CSS}</style>
    ${html}
  </details>`;
}

export function parsePoolRegistration(raw: Record<string, unknown>):
  | { ok: true; value: { node_id: string; name: string; arch: string; cpu_total: number; memory_gib_total: number; region: string | null } }
  | { ok: false; code: string } {
  // Existing HTML clients used this exact POST without a form revision.
  // Preserve their wire contract but validate against the same typed model.
  const body: Record<string, unknown> = raw["_form_revision"] === undefined
    ? { ...raw, _form_revision: POOL_REGISTRATION_REVISION } : raw;
  const parsed = parseFormSubmission(poolRegistrationDefinition, body);
  if (!parsed.ok) return { ok: false, code: parsed.errors[0]?.code ?? "invalid_value" };
  const id = parsed.values["node_id"];
  const cpu = Number(parsed.values["cpu"]);
  const memory = Number(parsed.values["memory_gib"]);
  if (!id || !Number.isSafeInteger(cpu) || !Number.isFinite(memory)) {
    return { ok: false, code: "invalid_value" };
  }
  return {
    ok: true,
    value: {
      node_id: id, name: id, cpu_total: cpu, memory_gib_total: memory,
      arch: parsed.values["arch"] || "x86_64", region: parsed.values["region"] || null,
    },
  };
}
