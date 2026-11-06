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
import net from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { describe, expect, it } from "vitest";
import type { JobAssignment, StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import type { RuntimeRevisionRecord } from "@ecf/contracts";
import type { AgentConfig } from "../src/config.ts";
import { EcfError } from "@ecf/contracts";
import { EnvironmentRunner } from "../src/environment-runner.ts";
import type { EnvironmentAgentTransport, EnvironmentOciRuntime } from "../src/environment-runner.ts";
import {
  CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE,
  RUNTIME_REVISION_LOOKUP_UNAVAILABLE,
  revisionBackedJobLane,
  wireEnvironmentRunnerHandlers,
  probeProxyConnect,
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
import { artifactBoundsFromEnv, buildExecutionSupervision, DEFAULT_ARTIFACT_BOUNDS, main, runWorkerReadiness, WorkerReadinessError } from "../src/main.ts";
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

import { environmentDrainTimeoutFromEnv, gracefulShutdownSequence } from "../src/main.ts";

describe("T08 M2 graceful shutdown ordering", () => {
  function makePorts(overrides: Partial<Parameters<typeof gracefulShutdownSequence>[0]> = {}) {
    const events: string[] = [];
    const errors: string[] = [];
    const ports = {
      loopStop: async () => {
        events.push("loop-stopped");
      },
      drainEnvironment: async () => {
        events.push("drain-started");
      },
      stopWatchdog: async () => {
        events.push("watchdog-stopped");
      },
      exit: (code: number) => {
        events.push(`exit:${code}`);
      },
      log: () => {},
      error: (m: string) => errors.push(m),
      drainTimeoutMs: 5_000,
      ...overrides,
    };
    return { ports, events, errors };
  }

  it("drains the environment BEFORE stopping the watchdog; exit(0) only after both", async () => {
    const { ports, events } = makePorts();
    let releaseDrain!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    ports.drainEnvironment = async () => {
      events.push("drain-started");
      await gate;
      events.push("drain-resolved");
    };
    const done = gracefulShutdownSequence(ports, "SIGTERM");
    await new Promise((r) => setTimeout(r, 50));
    // While the in-flight Environment teardown is still draining, the
    // watchdog is NOT stopped and the process does NOT exit.
    expect(events).toEqual(["loop-stopped", "drain-started"]);
    releaseDrain();
    await done;
    expect(events).toEqual(["loop-stopped", "drain-started", "drain-resolved", "watchdog-stopped", "exit:0"]);
  });

  it("a drain exceeding the bound logs, does NOT stop the watchdog and does NOT claim a clean shutdown", async () => {
    const { ports, events, errors } = makePorts({
      drainEnvironment: () => new Promise<void>(() => {}), // never settles
      drainTimeoutMs: 120,
    });
    await gracefulShutdownSequence(ports, "SIGTERM");
    const joined = errors.join("; ");
    expect(joined).toContain("did not settle within 120ms");
    expect(joined).toContain("not claiming a clean shutdown");
    expect(events).not.toContain("watchdog-stopped"); // stays available for diagnosis
    expect(events).not.toContain("exit:0");
  });

  it("an unverified job-loop stop never stops the watchdog and never exits clean", async () => {
    const { ports, events, errors } = makePorts({
      loopStop: async () => {
        throw new Error("holder teardown unverified");
      },
    });
    await gracefulShutdownSequence(ports, "SIGINT");
    const joined = errors.join("; ");
    expect(joined).toContain("shutdown cleanup unverified");
    expect(events).not.toContain("watchdog-stopped");
    expect(events).not.toContain("exit:0");
  });

  it("environmentDrainTimeoutFromEnv: bounded default, env override, garbage falls back", () => {
    expect(environmentDrainTimeoutFromEnv({})).toBe(30_000);
    expect(environmentDrainTimeoutFromEnv({ ECF_ENVIRONMENT_DRAIN_TIMEOUT_MS: "1234" })).toBe(1234);
    expect(environmentDrainTimeoutFromEnv({ ECF_ENVIRONMENT_DRAIN_TIMEOUT_MS: "junk" })).toBe(30_000);
    expect(environmentDrainTimeoutFromEnv({ ECF_ENVIRONMENT_DRAIN_TIMEOUT_MS: "0" })).toBe(30_000);
  });
});


const READINESS_TLS_KEY = [
  "-----BEGIN PRIVATE KEY-----",
  "MIIEuwIBADANBgkqhkiG9w0BAQEFAASCBKUwggShAgEAAoIBAQDYZ384Y7q555NX",
  "qKKEhWT35xsjIFZuhGx2PofmZdgzO/D5lMaZ2bOw4KH6MWDu4d8KC+t6gzpLxA+E",
  "VxTQAkgR8h/nzimu12JnTHdvZrsYwQ1Wk7+G6qt4rrZE5NIRGesrt2m33kOveJd4",
  "VHcda0hnbX5ej2aslGr30kyYhEwOwq2xOqyiSLredRjbOf0HrE3Kk2cTiccaSYxZ",
  "JXBqdlLxN8QExVhMNXtQXGQ9nGra2DSEECehgZN87LnIzxAWXhxmnQoZpNMHsptk",
  "oSc8djYCjWmjWIx4iGaRDZ1UGH/gY2PBujx4eM9KqaklYf0mfXwNrZwpO1PFhNkE",
  "rStux+/5AgMBAAECgf87CQD7NUynIRBNeZq/2nl5P0Dynt6Wh7a0+ES5hmINe5dc",
  "3bEJFcj+3uC5lZHh9/xrSYI1BRVJTJDN6+7rDaFSHg0mwXAf/IM0rVXQEcg4q4So",
  "lig2vJxY020l4KCPMg2TbIeKneKK59bJUrNWtZmOgS3v527vRH+1yKyjuqyFCToI",
  "ZdT1Xa1S85cZvkmc4mMvhzItUx77Rb25JOFBFdfiBVQNgnKi5QNHTMuqwXkQZLjW",
  "J7g2KuoQPYhem0TpMEKo6ingW2XnxlVbeVkX8voSQ068U9PxzGJ2Ld4ihDgLIuY0",
  "9tHrGaGPb7KR43JqxK9oOnX4wxMhakjuEFTdK+ECgYEA7v/rbgeW66ehQT0t5a7o",
  "2GG6IzZwTgqBfLQjYfWw5amYDMgpDVPUEKtpJHTllsVTEI+7NGqYXNt05yzIgr2y",
  "qqazB3EKNONLKzbbSOTMM4KMVnR1gNE2lkFzPEsTsLdkvH3Qe60R8ZJcz/aFSjW+",
  "MNj7RY6rlaMiJn+XQ4IK1pkCgYEA58wf9/lTpwtjDFLQ860NydX5HHydPgkpyu4U",
  "ZZ22dS+MekN3hAQ1snCe3yxUXKCgAiM/T4Nrj31hv4FLvc0bTAUoJFAuFim+hV21",
  "Kd44Vn8xdeOI/Ne2+Sf7Dr+NwRNLQ7JzWmr/Ki2Oi+Buf7CKG1V2DQhtH0+db9Vi",
  "eAgVoGECgYEA3kSpmfF6/PwvrrGL/sB1Ec+JQXg+Z4XDuMr64P6SnnPj0XdRHnDo",
  "lvwi02HXpykqQAu7yVqdCjaaeOggLd7ny2cutmv9VwRPgwgIVbla40i05S53nO50",
  "+rYxyk/0JvPXvqivfGWPe39ny4xzl3l1wI362Ux+7LIDb5RXg9Pr6nkCgYA7wXyw",
  "UZ9GHgJfx+3EE+XNFZNNy7ZBqt0SSoQJmjnSRfrB/iiOaQNqx+u8/tGUu3fkdS+6",
  "ENgmupz7YJqlCH4z/9RUYDMxVXufKAQvEfGWIt4eVRUYkYfC/ZKUP7+MeavafOON",
  "+K1lMy9fUfFKi7leyI5RV83B16VvkiP7a6IfoQKBgFxEdt3t+yA8ukH0eWdR4eol",
  "UZrJdMHZ7ABF658oXHcyfuFgFsIT2hLs1q43aB2JdkfzTF9KNZCghffX4mb2t4jE",
  "UZqtbNy1m4dLNtPH5+OYreeq3gqzH3nb13lFOL6Vkf1OE38sZ31MekTSAclT3iyN",
  "5/hpyDa+cGd452fJ3r0U",
  "-----END PRIVATE KEY-----",
].join("\n");

const READINESS_TLS_CERT = [
  "-----BEGIN CERTIFICATE-----",
  "MIIDJzCCAg+gAwIBAgIUPfZc9FPDpnZmhPV786E6F1xOUVgwDQYJKoZIhvcNAQEL",
  "BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTEwNjEwMjI1NFoYDzIxMjYx",
  "MDEzMTAyMjU0WjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwggEiMA0GCSqGSIb3DQEB",
  "AQUAA4IBDwAwggEKAoIBAQDYZ384Y7q555NXqKKEhWT35xsjIFZuhGx2PofmZdgz",
  "O/D5lMaZ2bOw4KH6MWDu4d8KC+t6gzpLxA+EVxTQAkgR8h/nzimu12JnTHdvZrsY",
  "wQ1Wk7+G6qt4rrZE5NIRGesrt2m33kOveJd4VHcda0hnbX5ej2aslGr30kyYhEwO",
  "wq2xOqyiSLredRjbOf0HrE3Kk2cTiccaSYxZJXBqdlLxN8QExVhMNXtQXGQ9nGra",
  "2DSEECehgZN87LnIzxAWXhxmnQoZpNMHsptkoSc8djYCjWmjWIx4iGaRDZ1UGH/g",
  "Y2PBujx4eM9KqaklYf0mfXwNrZwpO1PFhNkErStux+/5AgMBAAGjbzBtMB0GA1Ud",
  "DgQWBBRK93v1D+oBQYOrH9hgUPy1lJ9XdzAfBgNVHSMEGDAWgBRK93v1D+oBQYOr",
  "H9hgUPy1lJ9XdzAPBgNVHRMBAf8EBTADAQH/MBoGA1UdEQQTMBGHBH8AAAGCCWxv",
  "Y2FsaG9zdDANBgkqhkiG9w0BAQsFAAOCAQEAYrJCSlsgt1CKEUWKjq+BLy6QE46o",
  "uATYnJufzZcts7g2bBdOngGfnlJINAp23zuU/RCjmqCLbrrVkj6QVqDcSCflyKZL",
  "yXkCJwAQhn+MT6u+8xWQrBulPsPQkTWoV/I3SNZxS93p4AEzPT40RjCkFt82IHXR",
  "5Yan9BEUz+4RiQ+SFi/4HxyMccomYa8OpKHJhgdvxV34l1rJ3/hkqXWaKYX4o6rQ",
  "AKOhTi8ykTMUwzZWOKPRdY+CMZH0K4OqKuEOCzdwiYfNuFqynnlMmSReSUHdpTJb",
  "OT8erLx5ebTo67Hv68kU1QcNqgpXA8LjezQMXDw0/WR0DSpmsX6iS7LmYQ==",
  "-----END CERTIFICATE-----",
].join("\n");

describe("C03 worker readiness admission gate", () => {
  function readyConfig(overrides: Partial<AgentConfig> = {}) {
    return makeConfig({
      control_plane_url: "https://cp.example:9443/control",
      worker_readiness_enabled: true,
      cell_id: "cell-ready",
      cell_config_revision: "a".repeat(64),
      cell_proxy_https_url: "http://10.12.1.8:3129/",
      worker_readiness_timeout_ms: 700,
      worker_readiness_backoff_base_ms: 500,
      worker_readiness_backoff_max_ms: 2_000,
      ...overrides,
    });
  }

  async function listenTlsTarget() {
    const server = createTlsServer({ key: READINESS_TLS_KEY, cert: READINESS_TLS_CERT }, (socket) => socket.end());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    return { server, port: (server.address() as net.AddressInfo).port };
  }

  async function listenConnectProxy(targetPort: number, closeAfterConnect = false) {
    const server = net.createServer((client) => {
      let request = "";
      const onData = (chunk: Buffer): void => {
        request += chunk.toString("latin1");
        const headerEnd = request.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        client.off("data", onData);
        const firstLine = request.slice(0, request.indexOf("\r\n"));
        if (!/^CONNECT .+ HTTP\/1\.[01]$/.test(firstLine)) {
          client.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        if (closeAfterConnect) {
          client.end("HTTP/1.1 200 Connection established\r\n\r\n");
          return;
        }
        const upstream = net.connect({ host: "127.0.0.1", port: targetPort }, () => {
          client.write("HTTP/1.1 200 Connection established\r\n\r\n");
          const remainder = Buffer.from(request.slice(headerEnd + 4), "latin1");
          if (remainder.length > 0) upstream.write(remainder);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.once("error", () => client.destroy());
        client.once("error", () => upstream.destroy());
        client.once("close", () => upstream.destroy());
      };
      client.on("data", onData);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    return { server, port: (server.address() as net.AddressInfo).port };
  }

  it("requires a completed TLS handshake after a 2xx CONNECT response", async () => {
    const target = await listenTlsTarget();
    const proxy = await listenConnectProxy(target.port);
    try {
      const config = readyConfig({
        control_plane_url: "https://localhost:" + target.port + "/healthz",
        cell_proxy_https_url: "http://127.0.0.1:" + proxy.port + "/",
        worker_readiness_timeout_ms: 2_000,
      });
      await runWorkerReadiness(config, {
        probeProxyHttpsConnect: (proxyUrl, targetUrl, timeoutMs) =>
          probeProxyConnect(proxyUrl, targetUrl, timeoutMs, { ca: READINESS_TLS_CERT }),
        probeControllerTcp: async () => true,
        probeRuntimeCapability: async () => true,
        sleep: async () => {},
      });
    } finally {
      proxy.server.close();
      target.server.close();
    }
  });

  it("rejects a proxy that returns CONNECT 200 and then closes before TLS", async () => {
    const target = await listenTlsTarget();
    const proxy = await listenConnectProxy(target.port, true);
    try {
      const config = readyConfig({
        control_plane_url: "https://localhost:" + target.port + "/healthz",
        cell_proxy_https_url: "http://127.0.0.1:" + proxy.port + "/",
        worker_readiness_timeout_ms: 500,
        worker_readiness_backoff_base_ms: 100,
        worker_readiness_backoff_max_ms: 100,
      });
      await expect(runWorkerReadiness(config, {
        probeProxyHttpsConnect: (proxyUrl, targetUrl, timeoutMs) =>
          probeProxyConnect(proxyUrl, targetUrl, timeoutMs, { ca: READINESS_TLS_CERT }),
        probeControllerTcp: async () => true,
        probeRuntimeCapability: async () => true,
        sleep: async () => {},
      })).rejects.toMatchObject({ stage: "proxy_https_connect", attempts: 3 });
    } finally {
      proxy.server.close();
      target.server.close();
    }
  });

  it("probes HTTPS CONNECT, exact controller TCP endpoint, then runtime capability", async () => {
    const events: string[] = [];
    await runWorkerReadiness(readyConfig(), {
      probeProxyHttpsConnect: async (proxy, target, timeout) => {
        events.push(`proxy:${proxy}:${target}:${timeout}`);
        return true;
      },
      probeControllerTcp: async (target, timeout) => {
        const url = new URL(target);
        events.push(`controller:${url.hostname}:${url.port}:${timeout}`);
        return true;
      },
      probeRuntimeCapability: async (backend, timeout) => {
        events.push(`runtime:${backend}:${timeout}`);
        return true;
      },
    });
    expect(events).toEqual([
      "proxy:http://10.12.1.8:3129/:https://cp.example:9443/control:700",
      "controller:cp.example:9443:700",
      "runtime:process:700",
    ]);
  });

  it("fails closed on the configured controller port with bounded exponential backoff", async () => {
    const waits: number[] = [];
    let proxyCalls = 0;
    let controllerCalls = 0;
    let runtimeCalls = 0;
    await expect(runWorkerReadiness(readyConfig(), {
      probeProxyHttpsConnect: async () => { proxyCalls++; return true; },
      probeControllerTcp: async (target) => {
        controllerCalls++;
        expect(new URL(target).port).toBe("9443");
        return false;
      },
      probeRuntimeCapability: async () => { runtimeCalls++; return true; },
      sleep: async (ms) => { waits.push(ms); },
    })).rejects.toMatchObject({
      stage: "controller_tcp",
      attempts: 3,
    });
    expect(proxyCalls).toBe(3);
    expect(controllerCalls).toBe(3);
    expect(runtimeCalls).toBe(0);
    expect(waits).toEqual([500, 1_000]);
  });

  it("requires runtime capability independently of a successful heartbeat/network path", async () => {
    const waits: number[] = [];
    let runtimeCalls = 0;
    await expect(runWorkerReadiness(readyConfig(), {
      probeProxyHttpsConnect: async () => true,
      probeControllerTcp: async () => true,
      probeRuntimeCapability: async () => { runtimeCalls++; return false; },
      sleep: async (ms) => { waits.push(ms); },
    })).rejects.toBeInstanceOf(WorkerReadinessError);
    expect(runtimeCalls).toBe(3);
    expect(waits).toEqual([500, 1_000]);
  });

  it("blocks main entry before any heartbeat/claim when proxy readiness never passes", async () => {
    let attempts = 0;
    const env = {
      ECF_CONTROL_PLANE_URL: "https://cp.example:9443/control",
      ECF_AGENT_TOKEN: "agent-1:lease-1:1:0000000000000000000000000000000000000000000000000000000000000000",
      ECF_CELL_ID: "cell-ready",
      ECF_CELL_CONFIG_REVISION: "a".repeat(64),
      ECF_CELL_PROXY_HTTPS_URL: "http://10.12.1.8:3129/",
      ECF_WORKER_READINESS_ENABLED: "1",
      ECF_WORKER_READINESS_BACKOFF_BASE_MS: "100",
      ECF_WORKER_READINESS_BACKOFF_MAX_MS: "1000",
    };
    await expect(main(env, [], {
      workerReadiness: {
        probeProxyHttpsConnect: async () => { attempts++; return false; },
        sleep: async () => {},
      },
    })).rejects.toMatchObject({ stage: "proxy_https_connect" });
    expect(attempts).toBe(3);
  });
});
