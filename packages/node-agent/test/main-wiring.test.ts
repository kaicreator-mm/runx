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
  executionIdentity: JobAssignment["execution_identity"] = null,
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
    execution_identity: executionIdentity,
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
  it("WIR001-K5/K6: the revision lane resolves ONLY assignments carrying the RT003 projection; prebuilt assignments stay legacy (null)", () => {
    const lane = revisionBackedJobLane();
    // No projection ⇒ legacy prebuilt path (byte-identical, F4).
    expect(lane.resolve(assignment(null))).toBeNull();
    // With the projection: the resolution carries the RT003 identity triple
    // (name=revision_id, image=repository, digest=manifest digest) and the
    // exact job consumer identity.
    const resolution = lane.resolve(
      assignment({
        name: "runtime-rev-1",
        digest: `sha256:${"a".repeat(64)}`,
        image: "registry.test/ns/rev-1",
        arch: "x86_64",
        libc: "glibc",
        requirements: { kernel_min: null, kvm: false },
        size_bytes: null,
        description: "",
        registered_at: "2026-10-05T00:00:00Z",
      }),
    );
    expect(resolution).toEqual({
      consumer: { consumer_kind: "job", job_id: "job-1", lease_id: "node-1", epoch: 1 },
      revision: { revision_id: "runtime-rev-1", repository: "registry.test/ns/rev-1", manifest_digest: `sha256:${"a".repeat(64)}` },
    });
  });

  // -------------------------------------------------------------------------
  // Q03 repair (#375): the assignment's execution-identity projection is the
  // PRIMARY lane input. The frozen failing subject (#310): a real Dockerfile
  // build's READY revision truthfully carries requirements.libc=null, the CP
  // legacy projector refuses it (R3), so assignment.runtime was null and the
  // revision-backed job starved on the legacy lane under the gated worker.
  // -------------------------------------------------------------------------

  it("Q03: an identity-only assignment (runtime null, libc-less READY revision) resolves the revision lane with its platform", () => {
    const lane = revisionBackedJobLane();
    const digest = `sha256:${"b".repeat(64)}`;
    const resolution = lane.resolve(
      assignment(null, {
        revision_id: "rev-q03-1",
        repository: "registry.test/ns/q03",
        manifest_digest: digest,
        platform: "linux/amd64",
      }),
    );
    expect(resolution).toEqual({
      consumer: { consumer_kind: "job", job_id: "job-1", lease_id: "node-1", epoch: 1 },
      revision: { revision_id: "rev-q03-1", repository: "registry.test/ns/q03", manifest_digest: digest },
      platform: "linux/amd64",
    });
  });

  it("Q03: the execution identity is consumed BEFORE the legacy full-runtime projection when both are present", () => {
    const lane = revisionBackedJobLane();
    const resolution = lane.resolve(
      assignment(
        {
          name: "runtime-rev-legacy",
          digest: `sha256:${"c".repeat(64)}`,
          image: "registry.test/ns/legacy",
          arch: "x86_64",
          libc: "glibc",
          requirements: { kernel_min: null, kvm: false },
          size_bytes: null,
          description: "",
          registered_at: "2026-10-05T00:00:00Z",
        },
        {
          revision_id: "rev-q03-2",
          repository: "registry.test/ns/q03",
          manifest_digest: `sha256:${"b".repeat(64)}`,
          platform: "linux/amd64",
        },
      ),
    );
    // The identity triple (and platform) come from execution_identity, not
    // from the legacy projection's name/image/digest.
    expect(resolution).toEqual({
      consumer: { consumer_kind: "job", job_id: "job-1", lease_id: "node-1", epoch: 1 },
      revision: { revision_id: "rev-q03-2", repository: "registry.test/ns/q03", manifest_digest: `sha256:${"b".repeat(64)}` },
      platform: "linux/amd64",
    });
  });

  it("Q03: an assignment with neither identity nor full runtime stays on the legacy lane (fail-closed, byte-identical)", () => {
    const lane = revisionBackedJobLane();
    expect(lane.resolve(assignment(null, null))).toBeNull();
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
