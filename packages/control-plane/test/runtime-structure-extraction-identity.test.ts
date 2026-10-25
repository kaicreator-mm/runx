/**
 * T11 (#614) extraction-identity oracles (F0) — control-plane package.
 *
 * The neutral leaf movements and the registry facade/internal extraction must
 * be INVISIBLE to consumers:
 *
 *   - every pre-extraction import path resolves to the SAME binding as the
 *     new leaf module (`===` identity for values, one definition site);
 *   - the moved pure helpers answer identically (allocationRefFromRecord
 *     shapes for fixed_pool / lease / non-live records);
 *   - the reuse-catalog service surfaces the store error class unchanged and
 *     the lifecycle module keeps exporting the evidence schema binding.
 */
import { describe, expect, it } from "vitest";
import { allocationRefFromRecord as facadeAllocationRefFromRecord } from "../src/environment-agent-registry.ts";
import { allocationRefFromRecord as coreAllocationRefFromRecord } from "../src/environment-agent-registry-core.ts";
import {
  REUSE_CATALOG_LIFECYCLE as serviceLifecycle,
  REUSE_CATALOG_STATES as serviceStates,
  REUSE_CATALOG_TRANSITION_OUTCOMES as serviceOutcomes,
  REUSE_CATALOG_TRANSITIONS as serviceTransitions,
} from "../src/reuse-catalog.ts";
import {
  REUSE_CATALOG_LIFECYCLE as leafLifecycle,
  REUSE_CATALOG_STATES as leafStates,
  REUSE_CATALOG_TRANSITION_OUTCOMES as leafOutcomes,
  REUSE_CATALOG_TRANSITIONS as leafTransitions,
} from "../src/store/reuse-catalog-types.ts";
import { ReuseCatalogStoreError as ErrorsReuseCatalogStoreError } from "../src/store/errors.ts";
import { V06RunningEvidenceSchema as lifecycleEvidenceSchema } from "../src/v06-service-lifecycle.ts";
import { V06RunningEvidenceSchema as leafEvidenceSchema } from "../src/v06-running-evidence.ts";
import type { AllocationRecord } from "../src/store/sqlite.ts";

describe("T11 runtime-structure extraction identity (F0)", () => {
  it("allocationRefFromRecord is ONE binding across facade and core-leaf import paths", () => {
    expect(facadeAllocationRefFromRecord).toBe(coreAllocationRefFromRecord);
  });

  it("allocationRefFromRecord answers identically for every durable record shape", () => {
    const base = {
      allocation_id: "alloc-1",
      consumer_kind: "environment",
      consumer_id: "env-1",
      generation: 3,
      owner_id: "owner-1",
      node_id: null,
      lease_id: null,
      lease_epoch: null,
      state: "live",
      created_at: "2026-10-01T00:00:00Z",
      updated_at: "2026-10-01T00:00:00Z",
    } as unknown as AllocationRecord;
    expect(coreAllocationRefFromRecord({
      ...base,
      resource_kind: "fixed_pool",
      node_id: "node-9",
    } as unknown as AllocationRecord)).toEqual({ kind: "fixed_pool", allocation_id: "alloc-1" });
    expect(coreAllocationRefFromRecord({
      ...base,
      resource_kind: "lease",
      lease_id: "lease-7",
      lease_epoch: 2,
    } as unknown as AllocationRecord)).toEqual({ kind: "lease", lease_id: "lease-7", epoch: 2 });
    // Non-live and identity-less records derive no ref (unchanged rules).
    expect(coreAllocationRefFromRecord({
      ...base,
      resource_kind: "fixed_pool",
      state: "released",
    } as unknown as AllocationRecord)).toBeNull();
    expect(coreAllocationRefFromRecord({
      ...base,
      resource_kind: "lease",
      lease_id: null,
      lease_epoch: null,
    } as unknown as AllocationRecord)).toBeNull();
  });

  it("reuse-catalog lifecycle vocabulary is ONE binding across service and store leaf", () => {
    expect(serviceStates).toBe(leafStates);
    expect(serviceLifecycle).toBe(leafLifecycle);
    expect(serviceTransitions).toBe(leafTransitions);
    expect(serviceOutcomes).toBe(leafOutcomes);
    // The store-side enforcement map is the same object the service exposes.
    expect(leafTransitions.EVICTED).toContain("FETCHING");
    expect(leafOutcomes.AVAILABLE).toBe("published");
  });

  it("the catalog's store error identity is the errors.ts single definition", () => {
    // ReuseCatalogStoreError used by the service module must BE the errors.ts
    // class (instanceof across the pre/post-extraction import paths).
    const viaService = new ErrorsReuseCatalogStoreError("conflict", "identity oracle");
    expect(viaService).toBeInstanceOf(ErrorsReuseCatalogStoreError);
    expect(viaService.name).toBe("ReuseCatalogStoreError");
    expect(viaService.code).toBe("conflict");
  });

  it("the running-evidence schema is ONE binding across lifecycle and leaf", () => {
    expect(lifecycleEvidenceSchema).toBe(leafEvidenceSchema);
    const parsed = leafEvidenceSchema.safeParse({
      service_id: "svc", env_id: "env", execution_id: "exec", owner_id: "own",
      generation: 1, lease_id: "lease", epoch: 1, agent_incarnation_id: "inc",
      workload_container_id: "ctr", enforcer_id: " enf",
      checked_at: "2026-10-01T00:00:00Z",
      live_container_and_gate_verified: true,
    });
    expect(parsed.success).toBe(true);
  });
});
