import { describe, expect, it } from "vitest";
import { renderDynamicFields } from "../../src/ui-v2/forms/render.ts";
import {
  renderWoodpeckerConnection, woodpeckerConnectionFields,
} from "../../src/ui-v2/integrations/woodpecker-settings.ts";

const saved = {
  serverUrl: "http://woodpecker.example.invalid:8000",
  agentServerUrl: "internal:9000",
  apiToken: "SECRET_API_TOKEN_DO_NOT_ECHO",
  agentImage: "woodpeckerci/woodpecker-agent:v3@sha256:" + "a".repeat(64),
  preProvisionedTokens: ["SECRET_WORKER_TOKEN_1", "SECRET_WORKER_TOKEN_2"],
};

describe("UX03 Woodpecker secret-safe form", () => {
  it("uses the existing Admin settings POST and keeps nonsecret config visible", () => {
    const html = renderWoodpeckerConnection({
      settings: saved, role: "admin", authVia: "session",
      csrfFieldHtml: '<input name="_csrf" value="token">',
    });
    expect(html).toContain('action="/woodpecker/settings"');
    expect(html).toContain('name="_csrf"');
    expect(html).toContain('value="http://woodpecker.example.invalid:8000"');
    expect(html).toContain('name="serverUrl"');
    expect(html).toContain('name="agentServerUrl"');
    expect(html).toContain('name="agentImage"');
    expect(html).toContain('name="apiToken"');
    expect(html).toContain('type="password"');
    expect(html).toContain('name="preProvisionedTokens"');
    expect(html).toContain('data-secret-textarea');
    expect(html).toContain("已配置");
  });
  it("never echoes saved API or Agent tokens, even when supplied as view values", () => {
    const html = renderWoodpeckerConnection({
      settings: saved, role: "admin", authVia: "session", csrfFieldHtml: "",
    });
    expect(html).not.toContain("SECRET_API_TOKEN_DO_NOT_ECHO");
    expect(html).not.toContain("SECRET_WORKER_TOKEN_1");
    expect(html).not.toContain("SECRET_WORKER_TOKEN_2");
    const controls = renderDynamicFields(woodpeckerConnectionFields, {
      canSubmit: true, values: { apiToken: saved.apiToken, preProvisionedTokens: saved.preProvisionedTokens.join("\n") },
    });
    expect(controls).not.toContain("SECRET_API_TOKEN_DO_NOT_ECHO");
    expect(controls).not.toContain("SECRET_WORKER_TOKEN_1");
  });
  it("viewer and bearer-only admin cannot mutate through a rendered HTML form", () => {
    for (const input of [
      { settings: saved, role: "viewer", authVia: "session" as const, csrfFieldHtml: "csrf" },
      { settings: saved, role: "admin", authVia: "token" as const, csrfFieldHtml: "csrf" },
    ]) {
      const html = renderWoodpeckerConnection(input);
      expect(html).not.toContain('type="submit"');
      expect(html).not.toContain('name="_csrf"');
    }
  });
});
