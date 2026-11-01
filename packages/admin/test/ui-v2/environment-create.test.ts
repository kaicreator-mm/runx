import { describe, expect, it } from "vitest";
import { renderBuildStatusPage } from "../../src/ui/environment-pages.ts";

const operation = {
  build_id: "build-uix", phase: "PUBLISHED", platform: "linux/amd64",
  backend_id: "docker", backend_version: "v1",
};
const revision = {
  revision_id: "rev-uix", tenant: "default", state: "READY",
  repository: "example.invalid/private", manifest_digest: "sha256:" + "f".repeat(64),
};
const build = (mutatable: boolean) => renderBuildStatusPage({
  operation: operation as never,
  revision: revision as never,
  mutatable,
  csrfFieldHtml: '<input type="hidden" name="_csrf" value="real">',
  createValues: { cpu: "4", memory_gib: "8.5", max_seconds: "600", egress_class: "internal" },
});

describe("UX03 Environment create resource form respects API002 authority", () => {
  it("uses typed fields but keeps exact revision, build operation, CSRF and POST path", () => {
    const page = build(true);
    expect(page.nonterminal).toBe(false);
    expect(page.html).toContain('action="/environments"');
    expect(page.html).toContain('name="_csrf"');
    expect(page.html).toContain('name="revision_id"');
    expect(page.html).toContain('name="build_op"');
    expect(page.html).toContain('name="cpu"');
    expect(page.html).toContain('name="memory_gib"');
    expect(page.html).toContain('value="8.5"');
    expect(page.html).toContain('step="0.5"');
    expect(page.html).toContain('name="egress_class"');
    expect(page.html).toContain('value="internal" selected');
    expect(page.html).not.toContain('name="_form_revision"');
    expect(page.html).not.toContain('name="tenant"');
  });
  it("keeps a viewer without any creation form even when build was published", () => {
    expect(build(false).html).not.toContain('action="/environments"');
    expect(build(false).html).toContain("只读视图");
  });
  it("an incomplete build never claims success or creates environment", () => {
    const page = renderBuildStatusPage({
      operation: { ...operation, phase: "BUILDING" } as never,
      mutatable: true, csrfFieldHtml: "",
    });
    expect(page.nonterminal).toBe(true);
    expect(page.html).not.toContain('action="/environments"');
    expect(page.html).toContain("构建进行中");
  });
});
