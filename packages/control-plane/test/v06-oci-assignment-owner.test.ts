import { describe, expect, it, vi } from "vitest";
import { RuntimeRevisionRecordSchema, type RuntimeRevisionRecord } from "@ecf/contracts";
import { resolveV06OciAssignment } from "../src/v06-oci-assignment-owner.ts";
import type { Store } from "../src/store/sqlite.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const REF = { image: "registry.internal/tenant-a/op-1", digest: DIGEST };
const DOMAIN = "tenant-a";

function ready(overrides: Partial<RuntimeRevisionRecord> = {}): RuntimeRevisionRecord {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1",
    revision_id: "revision-1", tenant: DOMAIN, visibility: "tenant",
    source_kind: "dockerfile", source_id: "source-1", build_id: "operation-1",
    prebuilt_index: null, platform: "linux/amd64",
    repository: REF.image, manifest_digest: REF.digest,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    config_image_id: null, requirements: { kernel_min: null, libc: null },
    provenance_ref: null, evidence_ref: null,
    created_at: "2026-10-14T00:00:00.000Z", state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: "2026-10-14T00:00:00.000Z" },
    build_token: "token-1", input_fingerprint: "fingerprint-1", error: null,
    ...overrides,
  });
}
function store(...records: RuntimeRevisionRecord[]) {
  const findOciRevisions = vi.fn((image: string, digest: string) => records.filter(r =>
    r.source_kind === "dockerfile" && r.repository === image && r.manifest_digest === digest));
  const listRevisions = vi.fn(() => { throw new Error("forbidden full scan"); });
  return { findOciRevisions, listRevisions } as unknown as Pick<Store, "findOciRevisions" | "listRevisions">;
}
function select(s: Pick<Store, "findOciRevisions">, tenant = DOMAIN, deployment: string | null = DOMAIN) {
  return resolveV06OciAssignment({
    store: s, ref: REF, jobTenant: tenant, deploymentTenant: deployment,
  });
}

describe("CJ1 CP RT003 Dockerfile OCI ticket admission", () => {
  it("selects one same-tenant verified READY image with immutable identity and no libc", () => {
    const result = select(store(ready()));
    expect(result).toEqual({
      kind: "qualified",
      ticket: {
        kind: "rt003_dockerfile_oci", revision_id: "revision-1",
        repository: REF.image, manifest_digest: REF.digest,
        platform: "linux/amd64", arch: "x86_64",
      },
    });
    expect(JSON.stringify(result)).not.toContain("libc");
  });

  it("denies unknown/foreign deployment BEFORE any Store read", () => {
    const s = store(ready());
    expect(select(s, "foreign")).toEqual({ kind: "blocked", reason: "DEPLOYMENT_TENANT_MISMATCH" });
    expect(select(s, DOMAIN, null)).toEqual({ kind: "blocked", reason: "DEPLOYMENT_TENANT_MISMATCH" });
    expect(s.findOciRevisions).not.toHaveBeenCalled();
  });

  it("never chooses a foreign or ambiguous build with same repository@digest", () => {
    expect(select(store(ready({ tenant: "foreign", visibility: "shared" })))).toEqual({
      kind: "blocked", reason: "AMBIGUOUS_BUILD_IDENTITY",
    });
    expect(select(store(ready(), ready({ revision_id: "revision-2" })))).toEqual({
      kind: "blocked", reason: "AMBIGUOUS_BUILD_IDENTITY",
    });
    expect(select(store(ready(), ready({ revision_id: "foreign", tenant: "foreign" })))).toEqual({
      kind: "blocked", reason: "AMBIGUOUS_BUILD_IDENTITY",
    });
  });

  it("blocks non-ready or platform-unqualified RT003 instead of falling back", () => {
    for (const candidate of [
      ready({ state: "BUILDING" }),
      ready({ publication: { complete: false, platform_verified: false, verified_at: null } }),
      ready({ build_token: null }),
      ready({ platform: "linux/riscv64" }),
    ]) {
      expect(select(store(candidate))).toEqual({ kind: "pending", reason: "BUILD_NOT_QUALIFIED" });
    }
  });

  it("preserves legacy prebuilt/non-managed runtime refs and denies Store failure", () => {
    const prebuilt = ready({
      source_kind: "prebuilt", source_id: null, build_id: null, build_token: null,
      input_fingerprint: null, prebuilt_index: "index-1",
    });
    expect(select(store(prebuilt))).toEqual({ kind: "not-managed" });
    expect(select(store())).toEqual({ kind: "not-managed" });
    const broken = { findOciRevisions: () => { throw Error("sqlite unavailable"); } } as Pick<Store, "findOciRevisions">;
    expect(select(broken)).toEqual({ kind: "unavailable", reason: "OCI_STORE_UNAVAILABLE" });
  });
});
