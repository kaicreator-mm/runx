/**
 * WIR001 node-entry composition wiring tests (#128): the NET001
 * revision-backed-Job lane resolver (AMENDMENT-A1 §B / WIR001-K5/K6), and the
 * CHK002 capture + CHK003/RES002 restore-install handler registration with
 * strictly the owners' ports (DC-MN-NODE-1: exactly one of each; a missing
 * port composes that capability disabled with an explicit reason — never a
 * silent fallback, never a reimplementation).
 *
 * Deliberately fs-free (in-memory structural fakes only): this file must not
 * add filesystem churn to the parallel project load.
 */
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { JobAssignment, StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import type { RuntimeRevisionRecord } from "@ecf/contracts";
import { EcfError } from "@ecf/contracts";
import { EnvironmentRunner } from "../src/environment-runner.ts";
import type { EnvironmentAgentTransport, EnvironmentOciRuntime } from "../src/environment-runner.ts";
import {
  CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE,
  RUNTIME_REVISION_LOOKUP_UNAVAILABLE,
  revisionBackedJobLane,
  wireEnvironmentRunnerHandlers,
} from "../src/main.ts";

function memStorage(): StorageBackend {
  const objects = new Map<string, Uint8Array>();
  return {
    scheme: "mem",
    async put(key, data) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array();
      objects.set(key, bytes);
      return {
        size_bytes: bytes.byteLength,
        sha256: "0".repeat(64),
        content_type: undefined,
        last_modified: new Date().toISOString(),
      } satisfies StorageObjectMeta;
    },
    async getBytes(key) {
      return objects.get(key);
    },
    async head(key) {
      const bytes = objects.get(key);
      return bytes == null ? undefined : { size_bytes: bytes.byteLength };
    },
    async delete(key) {
      objects.delete(key);
    },
    async list() {
      return [...objects.keys()].sort();
    },
    async getSignedUrl() {
      return undefined;
    },
  };
}

function assignment(
  runtime: JobAssignment["runtime"],
  runtimeRevision: JobAssignment["runtime_revision"] = null,
): JobAssignment {
  return {
    assignment_id: "job-1:a1",
    job_id: "job-1",
    job_attempt: 1,
    lease_id: "node-1",
    epoch: 1,
    issued_at: "2026-10-05T00:00:00Z",
    spec: {} as JobAssignment["spec"],
    runtime,
    runtime_revision: runtimeRevision,
    storage_credentials: null,
    artifact_prefix: "jobs/job-1/",
    network: {} as JobAssignment["network"],
    gate: null,
  };
}

function makeRunner(): EnvironmentRunner {
  const transport: EnvironmentAgentTransport = {
    async poll() {
      return null;
    },
    async result() {
      return { ack: true, disposition: "accepted", reason: null };
    },
  };
  const oci: EnvironmentOciRuntime = {
    capabilityDescriptor() {
      return {
        protocol: "runx-environment",
        protocol_version: "1",
        workspace_contract_version: "1",
        tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft" }],
      };
    },
    supports() {
      return { supported: true };
    },
    async prepare() {
      throw new Error("not used in wiring tests");
    },
    async teardown() {
      throw new Error("not used in wiring tests");
    },
  } as unknown as EnvironmentOciRuntime;
  const runner = new EnvironmentRunner({
    agentId: "agent-wir001",
    agentEpoch: 1,
    transport,
    oci,
    storage: memStorage(),
    workspaceBase: "environments-test",
    pollIntervalMs: 3_600_000,
    warn: () => undefined,
  });
  runner.stop();
  return runner;
}

const STAGING = path.join(tmpdir(), "wir001-checkpoint-restore-staging");

describe("WIR001 node wiring (K5/K6, A1 §B)", () => {
  it("WIR001-K5/K6: the revision lane prefers the narrow execution identity and keeps legacy full-runtime fallback", () => {
    const lane = revisionBackedJobLane();
    // No projection ⇒ legacy prebuilt path (byte-identical, F4).
    expect(lane.resolve(assignment(null))).toBeNull();

    // Q03/P1 repair: a READY build may truthfully have unknown libc. The
    // additive identity still selects the revision-backed gated OCI lane
    // without fabricating a full RuntimeRevision.
    const identityResolution = lane.resolve(
      assignment(null, {
        revision_id: "runtime-build-rev-1",
        repository: "registry.test/ns/rev-1",
        manifest_digest: `sha256:${"a".repeat(64)}`,
        platform: "linux/amd64",
      }),
    );
    expect(identityResolution).toEqual({
      consumer: { consumer_kind: "job", job_id: "job-1", lease_id: "node-1", epoch: 1 },
      revision: { revision_id: "runtime-build-rev-1", repository: "registry.test/ns/rev-1", manifest_digest: `sha256:${"a".repeat(64)}` },
      platform: "linux/amd64",
    });

    // Backward-compatible old assignment: full RuntimeRevision still resolves.
    const legacyResolution = lane.resolve(
      assignment({
        name: "runtime-rev-legacy",
        digest: `sha256:${"b".repeat(64)}`,
        image: "registry.test/ns/legacy",
        arch: "x86_64",
        libc: "glibc",
        requirements: { kernel_min: null, kvm: false },
        size_bytes: null,
        description: "",
        registered_at: "2026-10-05T00:00:00Z",
      }),
    );
    expect(legacyResolution).toEqual({
      consumer: { consumer_kind: "job", job_id: "job-1", lease_id: "node-1", epoch: 1 },
      revision: { revision_id: "runtime-rev-legacy", repository: "registry.test/ns/legacy", manifest_digest: `sha256:${"b".repeat(64)}` },
    });
  });

  it("CJ1 selects a verified libc-less Dockerfile OCI ticket into NET001 without legacy ProcessRuntime fallback", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const image = "registry.test/tenant/op1";
    const ticket = {
      kind: "rt003_dockerfile_oci" as const,
      revision_id: "rt003-op1", repository: image,
      manifest_digest: digest,
      platform: "linux/amd64" as const, arch: "x86_64" as const,
    };
    const input: JobAssignment = {
      ...assignment(null), spec: { runtime: { image, digest } } as JobAssignment["spec"],
      oci_runtime: ticket as JobAssignment["oci_runtime"],
    };
    const lane = revisionBackedJobLane();
    expect(lane.resolve(input)).toEqual({
      consumer: { consumer_kind: "job", job_id: "job-1", lease_id: "node-1", epoch: 1 },
      revision: { revision_id: "rt003-op1", repository: image, manifest_digest: digest },
    });
    expect(() => lane.resolve({
      ...input, spec: { runtime: { image: "foreign/other", digest } } as JobAssignment["spec"],
    })).toThrow(/qualified OCI assignment identity mismatch/);
    expect(() => lane.resolve({
      ...input, runtime: {
        name: "foreign-legacy", image, digest, arch: "x86_64", libc: "glibc",
        requirements: { kernel_min: null, kvm: false },
        size_bytes: null, description: "", registered_at: "2026-10-05T00:00:00Z",
      },
    })).toThrow(/qualified OCI assignment identity mismatch/);
    expect(lane.resolve(assignment(null))).toBeNull();
  });

  it("WIR001-DC-MN-NODE-1: both handlers register exactly once when the ports are supplied; a second registration is refused by the owner method", () => {
    const runner = makeRunner();
    const disabled = wireEnvironmentRunnerHandlers(runner, {
      storage: memStorage(),
      stagingParent: STAGING,
      checkpointPut: {
        async putCheckpointObjects() {
          throw new EcfError("internal", "test put authority never persists");
        },
      },
      resolveRuntimeRevision: (revisionId: string) => ({ revision_id: revisionId }) as RuntimeRevisionRecord,
      warn: () => undefined,
    });
    expect(disabled).toEqual([]);
    // Exactly-one is the owner method's own contract: a second registration
    // of either kind throws (never a silent replace).
    expect(() =>
      wireEnvironmentRunnerHandlers(runner, {
        storage: memStorage(),
        stagingParent: STAGING,
        checkpointPut: { async putCheckpointObjects() { throw new Error("unused"); } },
        resolveRuntimeRevision: () => undefined,
        warn: () => undefined,
      }),
    ).toThrowError(EcfError);
  });

  it("WIR001-K1 node rows: missing composition ports leave the handlers UNREGISTERED with the exact reasons (fail-closed)", async () => {
    const runner = makeRunner();
    const warnings: string[] = [];
    const disabled = wireEnvironmentRunnerHandlers(runner, {
      storage: memStorage(),
      stagingParent: STAGING,
      warn: (m) => warnings.push(m),
    });
    expect(disabled).toEqual([CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE, RUNTIME_REVISION_LOOKUP_UNAVAILABLE]);
    expect(warnings.some((w) => w.includes(CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE))).toBe(true);
    expect(warnings.some((w) => w.includes(RUNTIME_REVISION_LOOKUP_UNAVAILABLE))).toBe(true);
    // The owner handlers then refuse typed (fail-closed, not silent).
    await expect(runner.handleCheckpointSaveCapture({ command_kind: "checkpoint_save_capture" })).rejects.toThrowError(EcfError);
  });
});

// ---------------------------------------------------------------------------
// T08 (F-D03) production supervision composition: main() composes the
// independent gate watchdog service (its own OS process when started) and the
// ONE ExecutionSupervisor shared by both lanes. This composition proof is
// fs-free (no start()); the process independence itself is proven by
// watchdog-process-independence.test.ts and the service behavior by
// watchdog-service.test.ts.
// ---------------------------------------------------------------------------
import { GateWatchdogService } from "../src/supervisor/index.ts";
import { artifactBoundsFromEnv, buildExecutionSupervision, DEFAULT_ARTIFACT_BOUNDS } from "../src/main.ts";
import { makeConfig } from "./helpers.ts";

function makeAgentConfig() {
  // Pure config object (fs-free composition proof; no service is started).
  return makeConfig({ work_dir: path.join(tmpdir(), "wir001-t08-supervision") });
}

describe("T08 supervision composition (main wiring)", () => {
  it("composes ONE supervisor whose watchdog port IS the independent service", () => {
    const config = makeAgentConfig();
    const { watchdog, supervisor } = buildExecutionSupervision({}, config);
    expect(watchdog).toBeInstanceOf(GateWatchdogService);
    expect(supervisor.watchdogPort).toBe(watchdog);
    // The child heartbeat path is the GateRuntime heartbeatPath seam and the
    // watchdog state lives under this agent's work_dir.
    expect((watchdog as unknown as { heartbeatPath: string }).heartbeatPath).toBe("/run/ecf/heartbeat");
    expect((watchdog as unknown as { runDir: string }).runDir).toBe(path.join(path.resolve(config.work_dir), "watchdog"));
  });

  it("an explicit stale threshold env override reaches the service (bounded)", () => {
    const config = makeAgentConfig();
    const { watchdog } = buildExecutionSupervision({ ECF_GATE_WATCHDOG_STALE_THRESHOLD_MS: "4321" }, config);
    expect((watchdog as unknown as { staleThresholdMs: number }).staleThresholdMs).toBe(4321);
    const garbage = buildExecutionSupervision({ ECF_GATE_WATCHDOG_STALE_THRESHOLD_MS: "nope" }, config);
    expect((garbage.watchdog as unknown as { staleThresholdMs: number }).staleThresholdMs).toBe(10_000);
  });

  it("artifact bounds: production defaults exist and env overrides apply explicitly", () => {
    expect(DEFAULT_ARTIFACT_BOUNDS.maxObjects).toBeGreaterThan(0);
    expect(DEFAULT_ARTIFACT_BOUNDS.maxObjectBytes).toBeGreaterThan(0);
    expect(DEFAULT_ARTIFACT_BOUNDS.maxTotalBytes).toBeGreaterThan(0);
    expect(artifactBoundsFromEnv({})).toEqual({});
    expect(
      artifactBoundsFromEnv({
        ECF_ARTIFACT_MAX_OBJECTS: "7",
        ECF_ARTIFACT_MAX_OBJECT_BYTES: "1024",
        ECF_ARTIFACT_MAX_TOTAL_BYTES: "4096",
      }),
    ).toEqual({ maxObjects: 7, maxObjectBytes: 1024, maxTotalBytes: 4096 });
    expect(artifactBoundsFromEnv({ ECF_ARTIFACT_MAX_OBJECTS: "garbage" })).toEqual({});
  });
});
