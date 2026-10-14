/**
 * CJ1 positive/negative RT002 lease-currentness windows.
 * Scripted adapter events only; physical holder/nft/relay E3 is separate.
 */
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { executeBuild } from "../src/build-adapter/run.ts";
import type { ProcessRunner } from "../src/build-adapter/run.ts";
import { buildTar, textBytes } from "./fixtures/rt002/tar-writer.ts";
import { V06NetworkEffectReceiptSchema } from "@ecf/contracts";
import type { StorageBackend } from "@ecf/contracts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const CAPABILITY = {
  backend_id: "buildx-docker-container", backend_version: "0.30.1",
  frontend: "dockerfile.v1", secret_references: false, supported_platforms: ["linux/amd64"],
};
const profile = {
  revision: "network-1", effective_tenant: "tenant-a", cell_id: "cell-a",
  egress_class: "registries" as const, network_context: "buildkit_builder" as const,
  lease_id: "lease-1", lease_epoch: 1, source_policy_revision: "policy-1",
};
const binding = {
  profile_revision: profile.revision, ecosystem: "oci" as const,
  declared_authority_id: "relay-1", endpoint_ref: "relay-1:5000",
  source_integrity_policy: "digest-only", allowed_fallback: "none" as const,
};
const receipt = V06NetworkEffectReceiptSchema.parse({
  // Strict V06NetworkEffectReceipt: never spread V06NetworkProfile
  // (revision/egress_class are not receipt fields and would make ALL
  // observations fail before the actual lease-revocation boundaries).
  profile_revision: profile.revision,
  source_policy_revision: profile.source_policy_revision,
  effective_tenant: profile.effective_tenant,
  cell_id: profile.cell_id,
  network_context: profile.network_context,
  lease_id: profile.lease_id,
  lease_epoch: profile.lease_epoch,
  endpoint_ref: binding.endpoint_ref,
  source_integrity_policy: binding.source_integrity_policy,
  allowed_fallback: "none" as const,
  declared_authority_id: binding.declared_authority_id,
  observed_authority_id: binding.declared_authority_id,
  enforcer_id: "nft-1", installed: true, verified_destination_policy: true,
  observed_external_bytes: 0, observed_cell_bytes: 0,
});
function makeConfig(root: string) {
  return {
    capability: CAPABILITY, builder_name: "test-builder",
    registry: { endpoint: "http://127.0.0.1:5000", namespace: "tenant-a" },
    quotas: { max_context_bytes: 100000, max_context_members: 100 },
    secret_sources: {}, redact_values: [], provenance: "mode=max",
    network: null, cache_from: null, cache_to: null,
    staging_root: root, log_dir: join(root, "logs"),
    timeouts: { build_ms: 120000, verify_ms: 10000 },
  };
}

async function runScenario(revokedAtObserve: number | null) {
  const root = await mkdtemp(join(tmpdir(), "runx-revoke-"));
  try {
    const tar = buildTar([{ name: "Dockerfile", data: textBytes("FROM scratch\nCOPY keep.txt /keep.txt\n") },
                          { name: "keep.txt", data: textBytes("OK") }]);
    const ctxHash = createHash("sha256").update(tar).digest("hex");
    const request = {
      request_id: "req-revoke", source: {
        source_id: "src-1", tenant: "tenant-a", context_ref: "ctx-1",
        context_hash: ctxHash, dockerfile_path: "Dockerfile", uploaded_by: "tester",
      },
      target: null, args: {}, platform: "linux/amd64", secrets: [],
    };
    const storage = {
      scheme: "mem",
      getBytes: vi.fn(async () => tar),
    } as unknown as StorageBackend;
    let builds = 0;
    const runner: ProcessRunner = {
      async run(_file, argv) {
        if (argv[1] === "build") {
          builds++;
          const path = argv[argv.indexOf("--metadata-file") + 1] as string;
          await writeFile(path, JSON.stringify({
            "containerimage.descriptor": {
              mediaType: "application/vnd.oci.image.index.v1+json", digest: DIGEST,
            },
            "containerimage.digest": DIGEST,
          }));
        }
        return { code: 0, stdout: "", stderr: "", timed_out: false, spawn_error: null };
      },
    };
    let observations = 0;
    const ports = {
      installExact: vi.fn(async () => receipt),
      observeInstalled: vi.fn(async () => {
        observations++;
        return observations === revokedAtObserve ? null : receipt;
      }),
    };
    const fetchFn = async () => ({
      ok: true, status: 200,
      headers: { get(name: string) {
        return name.toLowerCase() === "content-type"
          ? "application/vnd.oci.image.index.v1+json"
          : name.toLowerCase() === "docker-content-digest" ? DIGEST : null;
      }},
      json: async () => ({
        schemaVersion: 2,
        manifests: [{ digest: `sha256:${"c".repeat(64)}`, platform: { os: "linux", architecture: "amd64" } }],
      }),
    });
    const result = await executeBuild({
      config: makeConfig(root) as never, storage, runner,
      fetchFn: fetchFn as never, now: () => new Date(),
      v06Network: { profile, binding, ports },
    }, request, CAPABILITY);
    return { result, builds, observations, installCalls: ports.installExact.mock.calls.length };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("CJ1 leased builder re-observation", () => {
  it("refuses revoked lease before buildx: zero build invocations", async () => {
    const x = await runScenario(2); // initial receipt = 1, pre-build = 2
    expect(x.result.kind).toBe("FAILED");
    if (x.result.kind === "FAILED") expect(x.result.error_class).toBe("ADMISSION_REJECTED");
    expect(x.builds).toBe(0);
    expect(x.observations).toBe(2); // first qualify + pre-buildx re-observation
    if (x.result.kind === "FAILED") {
      expect(x.result.message).toContain("revoked before BuildKit invocation");
    }
    expect(x.installCalls).toBe(1);
  });

  it("after successful push/verification revoked owner is AMBIGUOUS, never READY or safe FAILED", async () => {
    const x = await runScenario(3); // post-publish re-read
    expect(x.result.kind).toBe("PUBLICATION_AMBIGUOUS");
    if (x.result.kind === "PUBLICATION_AMBIGUOUS") {
      expect(x.result.observed).toContain("no longer current after potential publication");
      expect(x.result.reported_digest).toBe(DIGEST);
    }
    expect(x.builds).toBe(1);
    expect(x.observations).toBe(3); // first qualify + pre-buildx + post-publish
    expect(x.installCalls).toBe(1);
  });

  it("only fresh owner at every boundary permits SUCCEEDED_PUBLISHED", async () => {
    const x = await runScenario(null);
    expect(x.result.kind).toBe("SUCCEEDED_PUBLISHED");
    expect(x.builds).toBe(1);
    expect(x.observations).toBe(3);
    expect(x.installCalls).toBe(1);
  });
});
