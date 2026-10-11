import { describe, expect, it } from "vitest";
import {
  V06ExposureRoutePlanSchema,
  V06ServiceExecutionControlSchema,
  V06ServiceSchema,
  admitV06IngressRequest,
  admitV06ServiceStop,
} from "../src/v06-service.ts";

describe("C05 v0.6 Service/Exposure fail-closed contracts", () => {
  const service = V06ServiceSchema.parse({
    service_id: "service-01", desired_state: "RUNNING",
    environment_id: "env-01", oci_runtime_revision_ref: "oci-rev-01",
    execution_id: "exec-01", owner_id: "owner-01", generation: 3,
    admitted_owner_lease_id: "lease-01", admitted_owner_epoch: 4,
    agent_incarnation_id: "agent-01", observed_health: "READY",
  });
  const stop = V06ServiceExecutionControlSchema.parse({
    service_id: "service-01", env_id: "env-01", execution_id: "exec-01",
    owner_id: "owner-01", generation: 3, lease_id: "lease-01", epoch: 4,
    agent_incarnation_id: "agent-01", operation: "DRAIN_AND_STOP",
    control_key: "stop:01", desired_revision: "service-rev-1",
    drain_deadline: "2026-10-12T12:00:00Z",
  });
  const route = V06ExposureRoutePlanSchema.parse({
    exposure_id: "exposure-01", service_id: "service-01",
    effective_tenant: "tenant-01", deployment_id: "deployment-01",
    visibility: "authenticated", public_visibility_approved: false,
    protocol: "https", policy_revision: "policy-01", generation: 3,
    lease_id: "lease-01", epoch: 4, owner_id: "owner-01",
    agent_incarnation_id: "agent-01", execution_id: "exec-01",
    route_target: "cell_ingress_guard",
    approved_cell_ingress_identity: "cell-guard-01",
    private_target_ref: "cell-private:service01",
    route_generation: 3, expires_at: "2026-10-12T12:00:00Z",
    receipt_nonce: "nonce-01",
  });
  const current = {
    exposure_id: "exposure-01", service_id: "service-01",
    effective_tenant: "tenant-01", deployment_id: "deployment-01",
    visibility: "authenticated" as const, protocol: "https" as const,
    public_visibility_approved: false,
    policy_revision: "policy-01", generation: 3, lease_id: "lease-01", epoch: 4,
    owner_id: "owner-01", agent_incarnation_id: "agent-01",
    execution_id: "exec-01", approved_cell_ingress_identity: "cell-guard-01",
    private_target_ref: "cell-private:service01", route_generation: 3,
  };
  const req = {
    route, now: "2026-10-12T10:00:00Z",
    cp_currentness_available: true, cell_guard_enforcing: true, current,
  };

  it("P0 Service STOP control binds exactly one current Environment execution", () => {
    expect(admitV06ServiceStop({
      service, control: stop, current_execution_id: "exec-01",
      current_lease_id: "lease-01", current_epoch: 4,
    })).toBe(true);
    expect(admitV06ServiceStop({
      service, control: stop, current_execution_id: "exec-01",
      current_lease_id: "lease-01", current_epoch: 5,
    })).toBe(false);
  });

  it("old route denied after epoch rollover even when provider withdraw fails", () => {
    expect(admitV06IngressRequest(req).admitted).toBe(true);
    expect(admitV06IngressRequest({
      ...req, current: { ...current, epoch: 5 },
    })).toEqual({ admitted: false, reason: "STALE_ROUTE" });
    expect(admitV06IngressRequest({
      ...req, current: { ...current, route_generation: 4 },
    })).toEqual({ admitted: false, reason: "STALE_ROUTE" });
  });

  it("rejects stale Service generation, private target and ingress guard identity", () => {
    expect(admitV06IngressRequest({
      ...req, current: { ...current, generation: 4 },
    })).toEqual({ admitted: false, reason: "STALE_ROUTE" });
    expect(admitV06IngressRequest({
      ...req, current: { ...current, private_target_ref: "cell-private:service02" },
    })).toEqual({ admitted: false, reason: "STALE_ROUTE" });
    expect(admitV06IngressRequest({
      ...req, current: { ...current, approved_cell_ingress_identity: "cell-guard-02" },
    })).toEqual({ admitted: false, reason: "GUARD_UNVERIFIED" });
    expect(admitV06IngressRequest({
      ...req, current: { ...current, service_id: "service-02" },
    })).toEqual({ admitted: false, reason: "POLICY_DENIED" });
    expect(admitV06IngressRequest({
      ...req, current: { ...current, visibility: "public" },
    })).toEqual({ admitted: false, reason: "POLICY_DENIED" });
  });

  it("CP outage and missing Cell data-plane guard always deny", () => {
    expect(admitV06IngressRequest({
      ...req, cp_currentness_available: false,
    })).toEqual({ admitted: false, reason: "CP_UNAVAILABLE" });
    expect(admitV06IngressRequest({
      ...req, cell_guard_enforcing: false,
    })).toEqual({ admitted: false, reason: "GUARD_UNVERIFIED" });
  });

  it("route expiry, changed policy and foreign deployment are denied", () => {
    expect(admitV06IngressRequest({
      ...req, now: "2026-10-12T12:00:00Z",
    })).toEqual({ admitted: false, reason: "ROUTE_EXPIRED" });
    expect(admitV06IngressRequest({
      ...req, current: { ...current, policy_revision: "policy-02" },
    })).toEqual({ admitted: false, reason: "POLICY_DENIED" });
    expect(admitV06IngressRequest({
      ...req, current: { ...current, effective_tenant: "tenant-foreign" },
    })).toEqual({ admitted: false, reason: "POLICY_DENIED" });
  });

  it("cannot expose arbitrary worker/public ingress or public without approval", () => {
    expect(V06ExposureRoutePlanSchema.safeParse({
      ...route, route_target: "worker_direct",
    }).success).toBe(false);
    expect(V06ExposureRoutePlanSchema.safeParse({
      ...route, private_target_ref: "https://public-worker.example",
    }).success).toBe(false);
    expect(V06ExposureRoutePlanSchema.safeParse({
      ...route, visibility: "public",
    }).success).toBe(false);
  });
});
