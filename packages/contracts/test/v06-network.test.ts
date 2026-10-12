import { describe, expect, it } from "vitest";
import {
  V06DependencyAdapterBindingSchema,
  V06NetworkProfileSchema,
  V06NetworkEffectReceiptSchema,
  admitV06NetworkEffect,
} from "../src/v06-network.ts";

describe("C03 protocol and host/build network contract", () => {
  const profile = V06NetworkProfileSchema.parse({
    revision: "net-r1", effective_tenant: "tenant-01", cell_id: "cell-01",
    egress_class: "allowlist", network_context: "buildkit_builder",
    source_policy_revision: "sources-r1",
  });
  const binding = V06DependencyAdapterBindingSchema.parse({
    profile_revision: "net-r1", ecosystem: "npm",
    declared_authority_id: "npm-origin-01",
    endpoint_ref: "proxy:cell01-npm", source_integrity_policy: "digest-and-origin",
    allowed_fallback: "none",
  });
  const receipt = V06NetworkEffectReceiptSchema.parse({
    profile_revision: "net-r1", source_policy_revision: "sources-r1",
    effective_tenant: "tenant-01", cell_id: "cell-01",
    endpoint_ref: "proxy:cell01-npm", source_integrity_policy: "digest-and-origin",
    allowed_fallback: "none", declared_authority_id: "npm-origin-01",
    observed_authority_id: "npm-origin-01", network_context: "buildkit_builder",
    enforcer_id: "enforcer-01", installed: true, verified_destination_policy: true,
    observed_external_bytes: 128, observed_cell_bytes: 1024,
  });

  it("admits exact policy/context/source and verified installation", () => {
    expect(admitV06NetworkEffect({ profile, binding, receipt })).toEqual({
      admitted: true, profile_revision: "net-r1", enforcer_id: "enforcer-01",
    });
  });

  it("fails closed on source and profile drift", () => {
    expect(admitV06NetworkEffect({
      profile, binding, receipt: { ...receipt, observed_authority_id: "unapproved-origin" },
    })).toEqual({ admitted: false, reason: "ORIGIN_DRIFT" });
    expect(admitV06NetworkEffect({
      profile, binding: { ...binding, profile_revision: "older" }, receipt,
    })).toEqual({ admitted: false, reason: "POLICY_DRIFT" });
  });

  it("rejects endpoint, source policy, integrity and effective-tenant drift", () => {
    const drifts = [
      { profile: { ...profile, source_policy_revision: "sources-r2" }, binding, receipt },
      { profile, binding: { ...binding, source_integrity_policy: "digest-optional" }, receipt },
      { profile, binding: { ...binding, endpoint_ref: "proxy:unapproved" }, receipt },
      { profile, binding: { ...binding, allowed_fallback: "exact_authority" as const }, receipt },
      { profile, binding, receipt: { ...receipt, effective_tenant: "tenant-foreign" } },
      { profile, binding, receipt: { ...receipt, cell_id: "cell-other" } },
    ];
    for (const drift of drifts) {
      expect(admitV06NetworkEffect(drift)).toEqual({ admitted: false, reason: "POLICY_DRIFT" });
    }
  });

  it("a Job netns receipt cannot prove a BuildKit builder or host route", () => {
    expect(admitV06NetworkEffect({
      profile, binding, receipt: { ...receipt, network_context: "job" },
    })).toEqual({ admitted: false, reason: "WRONG_CONTEXT" });
    expect(admitV06NetworkEffect({
      profile: { ...profile, network_context: "cell_host" }, binding, receipt,
    }).admitted).toBe(false);
  });

  it("requires enforcer and current job Lease/epoch", () => {
    expect(admitV06NetworkEffect({
      profile, binding, receipt: { ...receipt, installed: false },
    })).toEqual({ admitted: false, reason: "ENFORCER_UNVERIFIED" });
    expect(V06NetworkProfileSchema.safeParse({
      ...profile, network_context: "job",
    }).success).toBe(false);
    const p = V06NetworkProfileSchema.parse({
      ...profile, network_context: "job", lease_id: "lease-01", lease_epoch: 3,
    });
    expect(admitV06NetworkEffect({
      profile: p, binding, receipt: {
        ...receipt, network_context: "job", lease_id: "lease-01", lease_epoch: 2,
      },
    })).toEqual({ admitted: false, reason: "STALE_OWNER" });
  });

  it("does not silently expand P0 to Git, Maven, Go or OS package proxy", () => {
    for (const ecosystem of ["git", "maven", "go", "os"]) {
      expect(V06DependencyAdapterBindingSchema.safeParse({
        ...binding, ecosystem,
      }).success).toBe(false);
    }
  });
});
