/** UX03-settings: first real Admin form consuming UX02; does not own persistence. */
import type { SubmitDefaults } from "../../server-context.ts";
import type { FormDefinition } from "../forms/schema.ts";
import { parseFormSubmission } from "../forms/schema.ts";
import { DYNAMIC_FORM_CSS, formEsc, renderDynamicForm } from "../forms/render.ts";

export const SUBMIT_DEFAULTS_FORM_REVISION = "submit-defaults-ui-v2-r1";

/** Never infer configured providers from hardcoded UI fallbacks. */
export function submitDefaultsDefinition(providers: readonly { name: string }[], previousProvider = ""): FormDefinition {
  const unique = new Set<string>();
  const options: { value: string; label: string }[] = [];
  for (const provider of providers) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(provider.name) || unique.has(provider.name)) continue;
    unique.add(provider.name);
    options.push({ value: provider.name, label: provider.name });
  }
  return {
    id: "submit_defaults",
    revision: SUBMIT_DEFAULTS_FORM_REVISION,
    title: "提交任务的默认值",
    fields: [
      {
        name: "provider", label: "默认云厂商", kind: "select", emptyLabel: "不限",
        help: "仅显示当前运行环境实际配置的云厂商；不限表示不强制指定。",
        options,
      },
      {
        name: "regions", label: "默认区域", kind: "text", maxLength: 1024,
        help: "留空使用主地域；可用逗号、中文逗号或空格分隔多个区域。",
      },
      ...(previousProvider && !unique.has(previousProvider) ? [{
        name: "confirm_replace_stale", kind: "checkbox" as const,
        label: "我确认替换当前已失效的云厂商配置",
        help: "保存后无法通过此页面自动恢复旧配置；请先确认所选云厂商。",
      }] : []),
    ],
  };
}

export interface SettingsFormRenderInput {
  providers: readonly { name: string }[];
  defaults: SubmitDefaults;
  role: string;
  authVia: "session" | "token";
  csrf: string;
}

/** A bearer-only request cannot submit an HTML session form; show read-only. */
export function renderSubmitDefaultsSettings(input: SettingsFormRenderInput): string {
  const schema = submitDefaultsDefinition(input.providers, input.defaults.provider);
  const permitted = input.role === "admin" && input.authVia === "session";
  const known = schema.fields[0]?.kind === "select"
    ? schema.fields[0].options.some((x) => x.value === input.defaults.provider)
    : false;
  const stale = input.defaults.provider !== "" && !known;
  const warning = stale
    ? `<p class="ux-form-error" role="alert">当前保存的默认云厂商 ${formEsc(input.defaults.provider)} 已不在可用列表中。保存新设置会替换原值，请明确选择“ 不限 ”或其他可用云厂商。</p>`
    : "";
  const form = renderDynamicForm(schema, {
    action: "/settings/defaults", csrfToken: permitted ? input.csrf : "",
    canSubmit: permitted, submitLabel: "保存设置",
    disabledReason: "仅具有交互式会话的管理员可以修改提交默认值。",
    values: { provider: input.defaults.provider, regions: input.defaults.regions.join(", ") },
  });
  return `<section class="ux-settings-defaults" aria-label="任务默认值设置">
    <style>${DYNAMIC_FORM_CSS}</style>
    ${warning}${form}
  </section>`;
}

/** UI-only input projection; existing Admin role/CSRF gate and Store remain authoritative. */
export function parseSubmitDefaultsSettings(
  providers: readonly { name: string }[], body: Record<string, unknown>, previousProvider = "",
): { ok: true; value: SubmitDefaults } | { ok: false; code: string } {
  const input = body["_form_revision"] === undefined
    ? { ...body, _form_revision: SUBMIT_DEFAULTS_FORM_REVISION } : body;
  const parsed = parseFormSubmission(submitDefaultsDefinition(providers, previousProvider), input);
  if (!parsed.ok) return { ok: false, code: parsed.errors[0]?.code ?? "invalid_value" };
  const configured = providers.some((p) => p.name === previousProvider);
  if (previousProvider && !configured && parsed.values["confirm_replace_stale"] !== "true") {
    return { ok: false, code: "confirmation_required" };
  }
  const regions = (parsed.values["regions"] ?? "").split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
  return { ok: true, value: { provider: parsed.values["provider"] ?? "", regions } };
}
