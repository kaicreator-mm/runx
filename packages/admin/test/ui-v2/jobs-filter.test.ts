import { describe, expect, it } from "vitest";
import { isKnownJobFilter, jobFilterDefinition, renderJobListFilter } from "../../src/ui-v2/workloads/jobs-filter.ts";

describe("UX03 /jobs typed GET filter and truth", () => {
  it("uses the existing GET state parameter and no mutation metadata", () => {
    const html = renderJobListFilter({ state: "Running", canOperate: true });
    expect(html).toContain('action="/jobs"');
    expect(html).toContain('method="get"');
    expect(html).toContain('name="state"');
    expect(html).toContain('value="Running" selected');
    expect(html).toContain('href="/jobs/new"');
    expect(html).not.toContain('name="_csrf"');
    expect(html).not.toContain('name="_form_revision"');
    expect(html).toContain('aria-describedby="ux-state-help"');
  });
  it("allows viewer filtering but not creation", () => {
    const html = renderJobListFilter({ state: "Queued", canOperate: false });
    expect(html).toContain('name="state"');
    expect(html).not.toContain('href="/jobs/new"');
    expect(html).toContain("筛选");
  });
  it("represents unknown, stale and hostile URL states as invalid rather than known statuses", () => {
    for (const state of ["NEW", "UNKNOWN", '<img src=x onerror=alert(1)>']) {
      expect(isKnownJobFilter(state)).toBe(false);
      const html = renderJobListFilter({ state, canOperate: false });
      expect(html).toContain("不可识别");
      expect(html).not.toContain('<img src=x onerror=alert(1)>');
      expect(html).toContain('<option value="">全部状态</option>');
    }
  });
  it("exposes the same finite control-plane lifecycle set", () => {
    for (const s of ["", "Queued", "Placing", "Acquiring", "Preparing", "Running", "Collecting", "Completed", "Failed", "Interrupted", "Cancelled"]) {
      expect(isKnownJobFilter(s)).toBe(true);
    }
    expect(isKnownJobFilter(undefined)).toBe(false);
    expect(jobFilterDefinition.id).toBe("jobs_filter");
  });
});
