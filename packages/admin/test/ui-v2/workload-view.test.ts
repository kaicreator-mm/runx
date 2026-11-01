import { describe, expect, it } from "vitest";
import { renderWorkloadCreate } from "../../src/ui/console-workload-create.ts";

const ready = {
  revision_id: "rev-good", tenant: "default", state: "READY",
  publication: { complete: true, platform_verified: true, verified_at: "2026-11-01T00:00:00Z" },
};
const form = {
  revisionId: "rev-good", idempotencyKey: "stable-retry-key",
  cpu: "2", memoryGiB: "0.7", maxSeconds: "600",
  timeoutSeconds: "300", argv: "node\n--version",
};
const html = () => renderWorkloadCreate({
  role: "operator", csrfFieldHtml: '<input type="hidden" name="_csrf" value="real">',
  revision: ready as never, form,
});

describe("UX03 workload create — UI-v2 fields, exact legacy API authority", () => {
  it("retains READY, POST, CSRF and idempotency while projecting typed resource fields", () => {
    const page = html();
    expect(page).toContain('data-verified-ready="true"');
    expect(page).toContain('data-ssr-workload-form');
    expect(page).toContain('method="post"');
    expect(page).toContain('action="/workloads/new"');
    expect(page).toContain('value="stable-retry-key"');
    expect(page).toContain('name="_csrf"');
    expect(page).toContain('name="cpu"');
    expect(page).toContain('name="memory_gib"');
    expect(page).toContain('name="max_seconds"');
    expect(page).toContain('name="timeout_seconds"');
    expect(page).toContain('name="argv"');
    expect(page).not.toContain('name="_form_revision"');
    expect(page).not.toContain('name="tenant"');
    expect(page).not.toContain('name="digest"');
  });
  it("does not block a C01-legal fractional memory amount with arbitrary HTML step", () => {
    expect(html()).toContain('value="0.7"');
    expect(html()).toContain('step="any"');
  });
  it("keeps viewer and unverified revisions without any POST form", () => {
    expect(renderWorkloadCreate({
      role: "viewer", csrfFieldHtml: "", revision: ready as never, form,
    })).not.toContain('data-ssr-workload-form');
    expect(renderWorkloadCreate({
      role: "operator", csrfFieldHtml: "", revision: null, form,
    })).not.toContain('data-ssr-workload-form');
  });
});
