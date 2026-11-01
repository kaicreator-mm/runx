/** UX03 Woodpecker — secrets are write-only, never reflected in markup. */
import type { WoodpeckerSettings } from "../../server-types.ts";
import type { FormDefinition } from "../forms/schema.ts";
import { DYNAMIC_FORM_CSS, renderDynamicFields } from "../forms/render.ts";

export const woodpeckerConnectionFields: FormDefinition = {
  id: "woodpecker_connection", revision: "woodpecker-ui-v2-r1", title: "CI 连接配置",
  fields: [
    { name: "serverUrl", kind: "text", label: "Woodpecker 服务器地址", required: true, maxLength: 512,
      help: "管理端 HTTP API 地址，例如 http://woodpecker.local:8000。" },
    { name: "agentServerUrl", kind: "text", label: "Agent 回连地址", maxLength: 256,
      help: "Agent 的 host:9000 地址，不带 http://。留空按现有配置规则回退。" },
    { name: "apiToken", kind: "password", label: "管理 API Token", maxLength: 4096,
      help: "仅提交新 Token；留空表示保留已配置的 Token，不会回显。" },
    { name: "agentImage", kind: "text", label: "Agent 镜像（digest 锁定）", maxLength: 512,
      help: "镜像版本必须绑定受验证的 SHA256 摘要，最终由服务端校验。" },
    { name: "preProvisionedTokens", kind: "secret-textarea", label: "预置 Agent 密钥池", maxLength: 32000,
      help: "可选，一行一个。留空保持原有配置；不会将历史密钥反显到 HTML。" },
  ],
};

export function renderWoodpeckerConnection(input: {
  settings: WoodpeckerSettings | null;
  role: string;
  authVia: "session" | "token";
  csrfFieldHtml: string;
}): string {
  const canSubmit = input.role === "admin" && input.authVia === "session";
  const settings = input.settings;
  const credentialInfo = settings
    ? `<p class="muted" role="status">管理 Token：${settings.apiToken ? "已配置" : "未配置"}；预置 Agent 密钥：${settings.preProvisionedTokens.length ? "已配置" : "未配置"}。密钥仅提交一次，不会回填。</p>`
    : '<p class="muted" role="status">尚未配置 CI 连接。</p>';
  const fields = renderDynamicFields(woodpeckerConnectionFields, {
    canSubmit,
    values: {
      serverUrl: settings?.serverUrl ?? "",
      agentServerUrl: settings?.agentServerUrl ?? "",
      agentImage: settings?.agentImage ?? "",
      // Never supply apiToken or preProvisionedTokens in the view model.
    },
  });
  return `<details data-key="ci-settings"${settings ? "" : " open"}>
    <summary>连接配置${settings ? "（已配置，点击修改）" : ""}</summary>
    <style>${DYNAMIC_FORM_CSS}</style>
    ${credentialInfo}
    <form method="post" action="/woodpecker/settings" class="ux-form" novalidate>
      ${canSubmit ? input.csrfFieldHtml : ""}
      ${fields}
      ${canSubmit ? '<div class="ux-form-actions"><button type="submit">保存配置</button></div>' :
        '<p class="muted" role="status">仅具有交互式会话的管理员可以修改连接配置。</p>'}
    </form>
  </details>`;
}
