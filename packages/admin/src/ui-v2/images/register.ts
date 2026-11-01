/** Typed registration view for existing Node Image Admin POST. No provider effects. */
import type { FormDefinition } from "../forms/schema.ts";
import { parseFormSubmission } from "../forms/schema.ts";
import { DYNAMIC_FORM_CSS, renderDynamicForm } from "../forms/render.ts";

export const IMAGE_REGISTER_REVISION = "image-register-ui-v2-r1";
const NAME = /^[a-z][a-z0-9_-]{0,63}$/;

export function imageRegisterDefinition(providers: readonly { name: string }[]): FormDefinition {
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];
  for (const provider of providers) {
    if (!NAME.test(provider.name) || seen.has(provider.name)) continue;
    seen.add(provider.name);
    options.push({ value: provider.name, label: provider.name });
  }
  return {
    id: "image_register",
    revision: IMAGE_REGISTER_REVISION,
    title: "登记已有云镜像",
    fields: [
      { name: "provider", kind: "select", label: "云厂商", required: options.length > 0, options,
        emptyLabel: options.length ? "请选择已配置云厂商" : "没有可用云厂商",
        help: "只列出实际配置的云厂商，不会使用演示或虚构配置。" },
      { name: "region", kind: "text", label: "区域标识", required: true, maxLength: 96,
        help: "例如 cn-hongkong；必须与现有云账号的区域对应。" },
      { name: "image_id", kind: "text", label: "已有镜像 ID", required: true, maxLength: 192,
        help: "填写云平台已存在的镜像，不会在本操作中创建云实例。" },
    ],
  };
}
export function renderImageRegister(input: {
  providers: readonly { name: string }[];
  role: string;
  authVia: "session" | "token";
  csrf: string;
}): string {
  const permitted = input.role === "admin" && input.authVia === "session" && input.providers.some(p => NAME.test(p.name));
  return `<section aria-label="登记云镜像">
    <style>${DYNAMIC_FORM_CSS}</style>
    ${renderDynamicForm(imageRegisterDefinition(input.providers), {
      action: "/images/register", csrfToken: permitted ? input.csrf : "", canSubmit: permitted,
      disabledReason: "需要已配置的云厂商，以及具有交互式会话的管理员。",
      submitLabel: "登记并激活",
    })}
  </section>`;
}

export function parseImageRegister(
  providers: readonly { name: string }[],
  raw: Record<string, unknown>,
): { ok: true; value: { provider: string; region: string; image_id: string } }
  | { ok: false; code: string } {
  const input: Record<string, unknown> = raw["_form_revision"] === undefined
    ? { ...raw, _form_revision: IMAGE_REGISTER_REVISION } : raw;
  const result = parseFormSubmission(imageRegisterDefinition(providers), input);
  if (!result.ok) return { ok: false, code: result.errors[0]?.code ?? "invalid_value" };
  const provider = result.values["provider"]?.trim();
  const region = result.values["region"]?.trim();
  const imageId = result.values["image_id"]?.trim();
  if (!provider || !region || !imageId) return { ok: false, code: "required" };
  return { ok: true, value: { provider, region, image_id: imageId } };
}
