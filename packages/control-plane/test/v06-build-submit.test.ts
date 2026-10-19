import { afterEach, describe, expect, it, vi } from "vitest";
import { BuildRequestSchema, NetworkSpecSchema } from "@ecf/contracts";
import type { StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import { EnforcerIdentitySchema, JobGateTopologySchema } from "@ecf/network";
import { makeHarness } from "./fakes.ts";
import { isV06BuilderLeaseCurrent } from "../src/v06-qualified-build-owner.ts";
import type { JobRecord, LeaseRecord, Store } from "../src/store/sqlite.ts";
import type { Harness } from "./fakes.ts";

const DOMAIN = { tenant: "test-deploy", deployment_id: "test-deploy" } as const;
const OWNER = { jobId: "builder-holder-01", leaseId: "builder-lease-01", epoch: 1 };
const PROFILE = {
  revision: "builder-profile-01",
  effective_tenant: DOMAIN.tenant,
  cell_id: "cell-a",
  egress_class: "registries" as const,
  network_context: "buildkit_builder" as const,
  source_policy_revision: "installed-policy-revision-01",
};
const BINDING = {
  profile_revision: PROFILE.revision,
  ecosystem: "oci" as const,
  declared_authority_id: "relay-owner-01",
  endpoint_ref: "oci-relay:01",
  source_integrity_policy: "digest-only",
  allowed_fallback: "none" as const,
};
function host() {
  const exec = vi.fn(async () => ({ code: 1, stdout: "", stderr: "holder not found" }));
  const prepareNamespaceTarget = vi.fn(async () => { throw new Error("unqualified holder must not install"); });
  return {
    profile: PROFILE,
    adapter: BINDING,
    linux_builder_host: {
      trusted_cell_id: "cell-a",
      target: {
        holderContainerId: "builder-holder-01", namespacePid: 32156,
        namespaceInode: 4026532188, owner: { kind: "job" as const, ...OWNER },
      },
      owner: OWNER,
      spec: NetworkSpecSchema.parse({}),
      intent: {
        topology: JobGateTopologySchema.parse({
          seq: 2, resolverIps: ["10.0.0.53"], proxyEndpoints: [{ ip: "10.0.0.2", port: 3128 }],
        }),
        enforcer: EnforcerIdentitySchema.parse({
          enforcerId: "builder-nft-01", enforcerRevision: "policy-01",
        }),
      },
      observeRelay: vi.fn(async () => null),
      executor: { exec },
      runtime: { prepareNamespaceTarget },
    },
  };
}
function storage() {
  const getBytes = vi.fn(async () => undefined as Uint8Array | undefined);
  const backend: StorageBackend = {
    scheme: "mem",
    async put() {
      return {
        size_bytes: 0, sha256: "0".repeat(64),
        content_type: undefined, last_modified: new Date().toISOString(),
      } satisfies StorageObjectMeta;
    },
    getBytes,
    async head() { return undefined; },
    async delete() {},
    async list() { return []; },
    async getSignedUrl() { return undefined; },
  };
  return { backend, getBytes };
}
function buildGroup() {
  return {
    adapter: {
      capability: {
        backend_id: "buildkit-test", backend_version: "0.26.0",
        frontend: "dockerfile.v1", secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: "trusted-builder-01",
      registry: {
        endpoint: "http://127.0.0.1:5000", namespace: "test/build",
        credentials_ref: ".ecf/docker-config.json",
      },
      quotas: { max_context_bytes: 1048576, max_context_members: 512 },
      staging_root: ".ecf/build-staging", log_dir: ".ecf/build-logs",
      timeouts: { build_ms: 60000, verify_ms: 30000 },
    },
  };
}
function command() {
  return {
    kind: "build.submit" as const,
    request_id: "request-build-01",
    idempotency_key: "build-idempotency-01",
    input: BuildRequestSchema.parse({
      request_id: "request-build-01",
      source: {
        source_id: "source-build-01", tenant: DOMAIN.tenant,
        context_ref: "contexts/build-01.tar",
        context_hash: `sha256:${"c".repeat(64)}`,
        dockerfile_path: "Dockerfile", uploaded_by: "operator",
      },
      target: null, args: {}, platform: "linux/amd64", secrets: [],
    }),
  };
}
const principal = {
  principal_id: "operator-a", role: "operator" as const,
  authenticated_principal_tenant: DOMAIN.tenant,
  signed_assertion_tenant: DOMAIN.tenant,
  deployment_id: DOMAIN.deployment_id, request_id: "transport-request-01",
};

describe("CJ1 authoritative CP builder lease currentness", () => {
  const at = new Date("2026-10-14T00:00:00.000Z");
  const valid = {
    lease_id: OWNER.leaseId, epoch: OWNER.epoch,
    tenant: DOMAIN.tenant, deployment: DOMAIN.deployment_id,
    state: "Active", purpose: "job", expires_at: "2026-10-14T00:01:00.000Z",
  } as LeaseRecord;
  const boundJob = {
    job_id: OWNER.jobId,
    lease_id: OWNER.leaseId,
    state: "Running",
    cancel_requested: false,
    spec: { job: { tenant: DOMAIN.tenant } },
  } as JobRecord;
  const check = (lease: LeaseRecord | undefined, job: JobRecord | null = boundJob) =>
    isV06BuilderLeaseCurrent({
      store: {
        getLease: () => lease,
        getJob: () => job ?? undefined,
      } as Pick<Store, "getLease" | "getJob">,
      owner: OWNER, tenant: DOMAIN.tenant, deployment: DOMAIN.deployment_id, at,
    });

  it("requires the exact Active unexpired lease and running holder job from durable CP", () => {
    expect(check(valid)).toBe(true);
    expect(check(undefined)).toBe(false);
    expect(check(valid, null)).toBe(false);
    for (const mismatch of [
      { job_id: "wrong-builder-job" }, { lease_id: "wrong-lease" },
      { state: "Completed" }, { state: "Preparing" }, { state: "Cancelled" },
      { cancel_requested: true },
      { spec: { job: { tenant: "foreign-tenant" } } },
    ]) {
      expect(check(valid, { ...boundJob, ...mismatch } as JobRecord)).toBe(false);
    }
    for (const invalid of [
      { lease_id: "other-lease" }, { epoch: OWNER.epoch + 1 },
      { purpose: "unrelated" },
      { tenant: "foreign" }, { deployment: "other-deploy" },
      { state: "Releasing" }, { state: "Released" },
      { state: "Interrupted" }, { state: "Lost" },
      { expires_at: "2026-10-14T00:00:00.000Z" },
      { expires_at: "not-a-time" },
    ]) {
      expect(check({ ...valid, ...invalid } as LeaseRecord)).toBe(false);
    }
    expect(isV06BuilderLeaseCurrent({
      store: { getLease: () => { throw Error("Store unavailable"); }, getJob: () => boundJob } as Pick<Store, "getLease" | "getJob">,
      owner: OWNER, tenant: DOMAIN.tenant, deployment: DOMAIN.deployment_id, at,
    })).toBe(false);
  });
});

describe("CJ1 v0.6 qualified BuildKit owner composition", () => {
  let h: Harness | null = null;
  afterEach(async () => { if (h != null) await h.cp.close(); h = null; });

  it("keeps build.submit UNSUPPORTED even with legacy RT002 configured if the N01 trusted host is absent", async () => {
    const store = storage();
    h = makeHarness(
      { effectiveTenant: DOMAIN.tenant, build: buildGroup() },
      { v06DeploymentDomain: DOMAIN, storage: store.backend },
    );
    expect(h.cp.environmentDomain?.capabilityStatus.build.enabled).toBe(false);
    const result = await h.cp.v06CommandService!.command("http", principal, command());
    expect(result).toEqual({ status: "UNSUPPORTED" });
    expect(h.store.listRecoverableBuildOperations()).toHaveLength(0);
    expect(store.getBytes).not.toHaveBeenCalled();
  });

  it("rejects mismatched operator builder domain before registering a privileged build handler", async () => {
    const store = storage();
    const binding = host();
    h = makeHarness(
      { effectiveTenant: DOMAIN.tenant, build: buildGroup() },
      {
        v06DeploymentDomain: DOMAIN, storage: store.backend,
        v06QualifiedBuildHost: { ...binding, profile: { ...PROFILE, effective_tenant: "foreign-tenant" } },
      },
    );
    expect(h.cp.environmentDomain?.capabilityStatus.build.enabled).toBe(false);
    expect(await h.cp.v06CommandService!.command("http", principal, command()))
      .toEqual({ status: "UNSUPPORTED" });
    expect(store.getBytes).not.toHaveBeenCalled();
    expect(binding.linux_builder_host.executor.exec).not.toHaveBeenCalled();
  });

  it("passes through one RT003 owner but denies an unverified Linux daemon holder before BuildKit/storage effects", async () => {
    const store = storage();
    const binding = host();
    h = makeHarness(
      { effectiveTenant: DOMAIN.tenant, build: buildGroup() },
      { v06DeploymentDomain: DOMAIN, storage: store.backend, v06QualifiedBuildHost: binding },
    );
    expect(h.cp.environmentDomain?.capabilityStatus.build.enabled).toBe(true);
    const first = await h.cp.v06CommandService!.command("http", principal, command());
    if (first.status !== "OK") throw new Error("qualified source command unexpectedly unsupported");
    expect(first.outcome.phase).toBe("FAILED");
    expect(first.outcome.error).toEqual({
      code: "OPERATION_FAILED", safe_message: "operation failed",
    });
    expect(first.outcome).not.toHaveProperty("backend_result");
    const record = h.store.getBuildOperation(first.outcome.operation_id);
    expect(record?.state).toBe("FAILED");
    expect(record?.tenant).toBe(DOMAIN.tenant);
    // No CP Active lease row exists: deny BEFORE Docker holder inspection.
    expect(binding.linux_builder_host.executor.exec).not.toHaveBeenCalled();
    expect(binding.linux_builder_host.runtime.prepareNamespaceTarget).not.toHaveBeenCalled();
    expect(store.getBytes).not.toHaveBeenCalled();

    const second = await h.cp.v06CommandService!.command("mcp", principal, command());
    if (second.status !== "OK") throw new Error("HTTP/MCP owner parity lost");
    expect(second.outcome.operation_id).toBe(first.outcome.operation_id);
    // RT003 existing idempotency keeps one durable operation under cross-transport replay.
    expect(h.store.getBuildOperation(first.outcome.operation_id)).toEqual(record);
    expect(store.getBytes).not.toHaveBeenCalled();
  });
});
