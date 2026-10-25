import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EnvironmentOperationSchema,
  EnvironmentSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RuntimeConsumerReferenceSchema,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
} from "@ecf/contracts";
import type { Environment, RuntimeOwner, Timestamp } from "@ecf/contracts";
import { loadConfig } from "../src/config.ts";
import { buildSystem } from "../src/compose.ts";
import type { System } from "../src/compose.ts";
import { queryV06SshAuthorizedKeys } from "../src/v06-ssh-gateway-ipc.ts";
import type { V06SshSystemdSession } from "../src/v06-ssh-session-fencing.ts";

describe("SSH S1 trusted composition (no user-config fallback)", () => {
  it("keeps SSH admission completely disabled on ordinary legacy serve", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-ssh-disabled-"));
    try {
      const { config } = loadConfig("", { ECF_DB_PATH: join(dir, "ecf.sqlite") });
      const system = buildSystem(config, { dev: true, env: {} });
      try {
        expect(system.cp.v06SshGrantService).toBeNull();
      } finally { await system.dispose(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects even a trusted callback unless a v0.6 deployment domain exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-ssh-declined-"));
    try {
      const { config } = loadConfig("", { ECF_DB_PATH: join(dir, "ecf.sqlite") });
      const resolver = vi.fn(async () => null);
      expect(() => buildSystem(config, {
        dev: true, env: {},
        v06SshGateway: {
          gateway: { id: "gateway-a", host_key_fingerprint: "SHA256:" + "a".repeat(43) },
          resolver: { resolveTarget: resolver },
          canAccessInstance: async () => true,
          isClientGatewayKeyApproved: async () => true,
          isPrincipalCurrent: async () => true,
        },
      })).toThrow(/SSH Gateway requires proven deployment tenant/);
      expect(resolver).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
// T07 trusted composition: the full production chain through buildSystem.
// Only the Linux OS/systemd session-control ports are faked (they cannot run
// on this host); the CP store, currentness reader, grant service, session
// fencer, sweep watchdog and the authorization UDS socket are the REAL
// composed production surfaces.
// ---------------------------------------------------------------------------

const TENANT = "tenant-a";
const DEPLOYMENT = "deployment-a";
const NOW: Timestamp = "2026-10-18T09:00:00Z";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"c".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const fp = (c: string) => "SHA256:" + c.repeat(43);

function ed25519Key(fill: number) {
  const name = Buffer.from("ssh-ed25519");
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]), name,
    Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill),
  ]);
  return {
    encoded: blob.toString("base64"),
    fingerprint: "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, ""),
  };
}
const clientA = ed25519Key(7);
const clientB = ed25519Key(9);

const principal = {
  principal_id: "user-a", role: "operator" as const,
  authenticated_principal_tenant: TENANT,
  signed_assertion_tenant: TENANT,
  deployment_id: DEPLOYMENT, request_id: "request-a",
};

const unitSession = (name: string): V06SshSystemdSession => ({
  unit: "runx-ssh@" + name + ".service",
  cgroup: "/system.slice/runx-ssh@" + name + ".service",
  invocation_id: (name === "live" ? "b" : "c").repeat(32),
});

async function waitFor(predicate: () => boolean, deadlineMs: number): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("composition condition not reached in time");
}

// ---------------------------------------------------------------------------
// File-backed fake OS unit state. The watchdog child is a SEPARATE process:
// its OS driver (a trusted evidence override, like the process-independence
// suite uses) and the parent-side reconciliation control ports must observe
// ONE world, so both read/write the same JSON state file — the in-process
// Map the pre-watchdog composition used cannot cross the process boundary.
// ---------------------------------------------------------------------------

type OsUnitRecord = V06SshSystemdSession & { alive: boolean };
interface OsUnits {
  set(unit: string, session: V06SshSystemdSession): void;
  has(unit: string): boolean;
  get(unit: string): OsUnitRecord | undefined;
  /** Marks the unit dead; true when it was previously alive. */
  delete(unit: string): boolean;
  values(): V06SshSystemdSession[];
}

function createOsUnits(statePath: string): OsUnits {
  const readAll = (): Record<string, OsUnitRecord> => {
    try {
      return (JSON.parse(readFileSync(statePath, "utf8")) as { units?: Record<string, OsUnitRecord> }).units ?? {};
    } catch { return {}; }
  };
  const writeAll = (units: Record<string, OsUnitRecord>): void =>
    writeFileSync(statePath, JSON.stringify({ units }));
  return {
    set(unit, session) {
      const units = readAll();
      units[unit] = { ...session, alive: true };
      writeAll(units);
    },
    has(unit) { return readAll()[unit]?.alive === true; },
    get(unit) { const record = readAll()[unit]; return record == null ? undefined : { ...record }; },
    delete(unit) {
      const units = readAll();
      const record = units[unit];
      if (record == null || record.alive !== true) return false;
      record.alive = false;
      writeAll(units);
      return true;
    },
    values() {
      return Object.values(readAll())
        .filter((record) => record.alive === true)
        .map(({ unit, cgroup, invocation_id }) => ({ unit, cgroup, invocation_id }));
    },
  };
}

const fileOsDriverPath = fileURLToPath(
  new URL("./fixtures/v06-ssh-watchdog/file-os-driver.mjs", import.meta.url));

// A8: every composedSystem pins the fake-OS-state env var for its forked
// watchdog child; restore the previous value when the suite settles.
const envRestoreStack: Array<string | undefined> = [];
afterEach(() => {
  while (envRestoreStack.length > 0) {
    const previous = envRestoreStack.pop();
    if (previous === undefined) delete process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE;
    else process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE = previous;
  }
});
const staleListenerScript = fileURLToPath(
  new URL("./fixtures/v06-ssh-watchdog/stale-listener.mjs", import.meta.url));

/** Leave a REAL stale AF_UNIX socket file: a helper Node process binds the
 * path and is then SIGKILLed, so nothing unlinks it — the residue a crashed
 * Gateway predecessor leaves (a close()d Node server unlinks its own socket
 * on Linux, so it cannot manufacture staleness). */
async function leaveDeadListenerSocket(socketPath: string): Promise<void> {
  const helper = spawn(process.execPath, [staleListenerScript, socketPath],
    { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("stale listener did not start")), 15_000);
      helper.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("READY")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      helper.once("error", reject);
    });
  } catch (err) {
    helper.kill("SIGKILL");
    throw err;
  }
  helper.stdout?.resume();
  helper.kill("SIGKILL");
  // Settle: the kernel keeps accepting on the socket for a short window
  // after SIGKILL (the process is already a zombie while teardown drains),
  // so a cleanup probe racing that window would truthfully report "live".
  // Wait until the socket is provably dead — the state a real crashed
  // predecessor is in by the time a restart probes it.
  await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 10_000;
    const attempt = (): void => {
      const probe = createConnection(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        if (Date.now() >= deadline) reject(new Error("stale listener socket stayed live after SIGKILL"));
        else setTimeout(attempt, 25);
      });
      probe.once("error", () => resolve());
    };
    attempt();
  });
}

interface Composed {
  system: System;
  dir: string;
  socketPath: string;
  grantId: string;
  events: string[];
  activeUnits: OsUnits;
  /** Marks a unit alive WITHOUT dedicated runx-ssh ownership: it must be
   * invisible to listLiveDedicatedUnits and survive watchdog-loss
   * fallback fencing. */
  foreignSet(unit: string, session: V06SshSystemdSession): void;
  /** Arm N transient parent-side attest failures (each returns false
   * once) to exercise the watchdog-loss fallback retry. */
  flakeAttest(count: number): void;
  verifiedPeer: { value: V06SshSystemdSession | null };
  approvedKeys: Set<string>;
  pauseOk: { value: boolean };
  resolverDown: { value: boolean };
}

async function composedSystem(socketPath?: string): Promise<Composed> {
  const dir = mkdtempSync(join(tmpdir(), "runx-ssh-comp-"));
  const socket = socketPath ?? join(dir, "gateway-auth.sock");
  const { config } = loadConfig("", { ECF_DB_PATH: join(dir, "ecf.sqlite") }, {
    deployment: DEPLOYMENT,
    tenant: TENANT,
    agentSecret: "agent-secret",
    v06: { workspace: { enabled: true, profileRef: "workspace-profile-01" } },
  });

  const events: string[] = [];
  // One shared OS world for the parent-side control ports AND the watchdog
  // child process (its driver is the file-os-driver evidence override).
  const osStatePath = join(dir, "os-units.json");
  writeFileSync(osStatePath, JSON.stringify({ units: {} }));
  const activeUnits = createOsUnits(osStatePath);
  // Dedication tracking: only dedicated runx-ssh units are visible to
  // listLiveDedicatedUnits (the OS-enumeration port); foreignSet keeps a
  // unit alive WITHOUT that ownership.
  const dedicatedUnits = new Set<string>();
  const rawSet = activeUnits.set.bind(activeUnits);
  activeUnits.set = (unit: string, session: V06SshSystemdSession): void => {
    dedicatedUnits.add(unit);
    rawSet(unit, session);
  };
  const foreignSet = (unit: string, session: V06SshSystemdSession): void =>
    rawSet(unit, session);
  let attestFlakesRemaining = 0;
  envRestoreStack.push(process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE);
  process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE = osStatePath;
  const verifiedPeer: { value: V06SshSystemdSession | null } = { value: null };
  const approvedKeys = new Set<string>([clientA.fingerprint, clientB.fingerprint]);
  const pauseOk = { value: true };
  const resolverDown = { value: false };
  const control = {
    attestUnit: async (s: V06SshSystemdSession) => {
      if (attestFlakesRemaining > 0) {
        attestFlakesRemaining -= 1;
        return false; // transient probe failure (watchdog-loss retry test)
      }
      const unit = activeUnits.get(s.unit);
      return unit != null && unit.alive && unit.invocation_id === s.invocation_id;
    },
    unitAlive: async (unit: string) => activeUnits.has(unit),
    terminateUnit: async (unit: string): Promise<"TERMINATED" | "ALREADY_GONE" | "UNKNOWN"> => {
      events.push("terminate:" + unit);
      return activeUnits.delete(unit) ? "TERMINATED" : "ALREADY_GONE";
    },
    listLiveDedicatedUnits: async () =>
      activeUnits.values().filter((s) => dedicatedUnits.has(s.unit)),
    pauseAndVerifySshIntake: async () => {
      events.push("pause");
      return pauseOk.value;
    },
    resumeSshIntake: async () => {
      events.push("resume-os");
      return true;
    },
    // Trusted stand-in for the Linux SO_PEERCRED peer verifier.
    verifyUnixPeer: async () => verifiedPeer.value,
  };

  let target: Record<string, unknown> | null = null;
  const system = buildSystem(config, {
    dev: true, env: {},
    v06SshGateway: {
      gateway: { id: "gateway-a", host_key_fingerprint: fp("a") },
      resolver: {
        resolveTarget: async (instanceId: string) => {
          if (resolverDown.value || instanceId !== "instance-ssh" || target == null) return null;
          return { environment_id: "env-ssh-1", target };
        },
      },
      canAccessInstance: async () => true,
      isClientGatewayKeyApproved: async (input) =>
        approvedKeys.has(input.client_gateway_key_fingerprint),
      isPrincipalCurrent: async () => true,
    },
    v06SshSessions: {
      gatewayAccount: "runx_access",
      socketPath: socket,
      runDir: dir,
      sweepIntervalMs: 200,
      sweepBatchLimit: 8,
      watchdog: {
        heartbeatMs: 1000,
        requestTimeoutMs: 10_000,
        // Evidence OS driver override: without it the child would load the
        // production systemd driver and every OS attestation would fail
        // fail-closed on a host without systemd.
        driverModulePath: fileOsDriverPath,
      },
      control,
    },
  });

  try {
    // Seed one READY lease-owned environment through the REAL Store APIs so
    // the real CP currentness reader resolves the SSH target.
    const store = system.cp.store;
    const revision = RuntimeRevisionRecordSchema.parse({
      contract_version: "0.4.0-rt001-r1",
      revision_id: "rev-ssh-1", tenant: TENANT,
      source_kind: "prebuilt", prebuilt_index: "index-linux-amd64",
      platform: "linux/amd64", repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST, manifest_media_type: MEDIA,
      state: "READY",
      publication: { complete: true, platform_verified: true, verified_at: NOW },
      created_at: NOW,
    });
    store.insertPrebuiltReady(revision);
    const envDraft = EnvironmentSchema.parse({
      env_id: "env-ssh-1", tenant: TENANT, revision_id: revision.revision_id,
      workspace_contract: { root: "/workspace/env", contract_version: "0.4.0-chk001-r1" },
      compute: { cpu: 2, memory_gib: 4, max_seconds: 1800 },
      network: {},
      state: "CREATING", generation: 1, state_version: 0,
      current_owner_id: null, current_checkpoint_id: null,
      next_checkpoint_revision: 1, active_operation_id: null, deleted_at: null,
    });
    const operation = EnvironmentOperationSchema.parse({
      op_id: "op-ssh-1", env_id: envDraft.env_id,
      expected_generation: envDraft.generation,
      expected_state_version: envDraft.state_version,
      kind: "CREATE", idempotency_key: "create-env-ssh-1",
      input_hash: `sha256:${"1".repeat(64)}`, phase: "ADMITTED",
    });
    const claim = store.claimEnvironmentCreate({
      environment: envDraft, operation,
      operationToken: "tok-op-ssh-1",
      consumerReference: RuntimeConsumerReferenceSchema.parse({
        tenant: TENANT, revision_id: revision.revision_id,
        consumer_kind: "environment", consumer_id: envDraft.env_id,
      }),
      createdAt: NOW,
    });
    if (claim.kind !== "created") throw new Error("seed create did not converge");
    const env: Environment = claim.environment;
    const owner: RuntimeOwner = RuntimeOwnerSchema.parse({
      owner_id: "owner-ssh-1", env_id: env.env_id, generation: env.generation,
      allocation: { kind: "lease", lease_id: "lease-ssh-1", epoch: 4 },
      node_id: "agent-ssh-1", agent_incarnation_id: "inc-ssh-1",
      materialization_id: "mat-ssh-1", actual_digest: DIGEST,
      workspace_instance: "ws-ssh-1", capability_id: "cap-ssh-1",
      enforcer_id: "enf-ssh-1", ended_at: null,
    });
    store.claimAllocationIntent({
      allocation_id: "alloc-ssh-1",
      consumer_kind: "environment", consumer_id: env.env_id,
      generation: env.generation, owner_id: owner.owner_id,
      acquire_effect_key: "effect-alloc-ssh-1",
      input_hash: `sha256:${"2".repeat(64)}`,
      resource_kind: "lease", node_id: "agent-ssh-1",
      cpu: 2, memory_gib: 4,
      lease_id: "lease-ssh-1", lease_epoch: 4,
      state: "live", release_effect_key: null, release_outcome: null,
      last_error: null, created_at: NOW, updated_at: NOW,
    });
    store.recordEnvironmentAllocation({
      fence: {
        envId: env.env_id, opId: operation.op_id,
        operationToken: "tok-op-ssh-1", generation: env.generation,
        ownerId: owner.owner_id, stateVersion: env.state_version,
      },
      allocationId: "alloc-ssh-1", effectId: "effect-alloc-ssh-1",
      updatedAt: NOW,
    });
    store.commitEnvironmentReady({
      fence: {
        envId: env.env_id, opId: operation.op_id,
        operationToken: "tok-op-ssh-1", generation: env.generation,
        ownerId: null, stateVersion: env.state_version,
      },
      facts: {
        owner, revisionId: env.revision_id, actualDigest: DIGEST,
        rootMaterialized: true, enforcerReady: true,
      },
      updatedAt: NOW,
    });
    // ENV003 live agent record through the real registry poll seam.
    await system.cp.environmentAgents!.poll(
      {
        agent_id: "agent-ssh-1", agent_incarnation_id: "inc-ssh-1",
        capability: {
          capability_id: "cap-ssh-1",
          protocol: "runx-environment",
          protocol_version: "1",
          workspace_contract_version: "0.4.0-workspace-r1",
          checkpoint_contract_version: "0.4.0-chk001-r1",
          tuples: [{
            platform: "linux/amd64",
            network_enforcer: "n001-netns-nft",
            oci_runtime: "net001-gated-oci",
          }],
        },
      },
      { agent_id: "agent-ssh-1", lease_id: "node-lease-1", epoch: 1 },
    );
    target = {
      instance_id: "instance-ssh", owner_id: owner.owner_id,
      generation: env.generation, lease_id: "lease-ssh-1", epoch: 4,
      agent_incarnation_id: "inc-ssh-1", target_private_ip: "10.20.0.15",
      target_ssh_port: 22 as const,
      target_host_key_fingerprint: fp("c"), public_ip: false as const,
    };
    const issued = await system.cp.v06SshGrantService!.issue(principal, {
      instance_id: "instance-ssh",
      client_gateway_key_fingerprint: clientA.fingerprint,
    });
    if (issued.state !== "ISSUED") {
      throw new Error("seed grant issue failed: " + JSON.stringify(issued));
    }
    return {
      system, dir, socketPath: socket, grantId: issued.grant.grant_id,
      events, activeUnits, foreignSet,
      flakeAttest: (count: number) => { attestFlakesRemaining = count; },
      verifiedPeer, approvedKeys, pauseOk, resolverDown,
    };
  } catch (err) {
    await system.dispose();
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

describe("SSH S3 trusted composition through the production wiring (T07)", () => {
  it("refuses session composition without the trusted CP SSH Gateway capability", () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-ssh-comp-nogw-"));
    try {
      const { config } = loadConfig("", { ECF_DB_PATH: join(dir, "ecf.sqlite") }, {
        deployment: DEPLOYMENT, tenant: TENANT, agentSecret: "agent-secret",
        v06: { workspace: { enabled: true, profileRef: "workspace-profile-01" } },
      });
      expect(() => buildSystem(config, {
        dev: true, env: {},
        v06SshSessions: {
          gatewayAccount: "runx_access",
          socketPath: join(dir, "gw.sock"),
          runDir: join(dir, "wd-run"),
          control: {
            attestUnit: async () => true,
            unitAlive: async () => true,
            terminateUnit: async () => "TERMINATED",
            listLiveDedicatedUnits: async () => [],
            pauseAndVerifySshIntake: async () => true,
            resumeSshIntake: async () => true,
            verifyUnixPeer: async () => null,
          },
        },
      })).toThrow(/SSH session fencing requires/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps the authorization intake closed when the OS cannot prove quiescence", async () => {
    const x = await composedSystem();
    try {
      x.pauseOk.value = false;
      const start = await x.system.v06SshSessions!.start();
      expect(start.state).toBe("BLOCKED");
      expect(x.events).toEqual(["pause"]);
      expect(x.events).not.toContain("resume-os");
      expect(existsSync(x.socketPath)).toBe(false);
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, requestedAccount: "runx_access",
        keyType: "ssh-ed25519", keyBlobBase64: clientA.encoded,
      })).toBe("");
      expect(x.system.v06SshSessions!.watchdog.running()).toBe(true);
    } finally { await x.system.dispose(); rmSync(x.dir, { recursive: true, force: true }); }
  });

  // The full admission/fence/sweep chain needs a real AF_UNIX authorization
  // intake; like the peer-credentials suite it is the Linux profile. The
  // Windows profile still proves composition refusal, the fail-closed
  // startup barrier and the reconciliation ordering below.
  it.skipIf(process.platform !== "linux")("runs startup reconcile -> intake open -> peer-bound admission -> revoke-fence -> bounded watchdog sweep", async () => {
    const x = await composedSystem();
    try {
      // A previously-attested stale session outlived the last supervisor.
      const orphan = unitSession("orphan");
      x.activeUnits.set(orphan.unit, orphan);
      const start = await x.system.v06SshSessions!.start();
      expect(start).toEqual({
        state: "READY", terminated_units: ["runx-ssh@orphan.service"],
      });
      // Barrier ordering: intake paused, exact orphan terminated, OS intake
      // resumed only AFTER reconciliation proved zero survivors (and the
      // authorization UDS opened inside the watchdog-proven resume step).
      expect(x.events).toEqual(["pause", "terminate:runx-ssh@orphan.service", "resume-os"]);
      expect(x.system.v06SshSessions!.watchdog.running()).toBe(true);
      expect(existsSync(x.socketPath)).toBe(true);

      // A real sshd connection (trusted OS-attested peer identity) obtains
      // its keyline through the production auth socket + CP admission.
      const live = unitSession("live");
      x.activeUnits.set(live.unit, live);
      x.verifiedPeer.value = live;
      const requestA = {
        requestedAccount: "runx_access", keyType: "ssh-ed25519",
        keyBlobBase64: clientA.encoded,
      };
      const line = await queryV06SshAuthorizedKeys({ socketPath: x.socketPath, ...requestA });
      expect(line).toContain('permitopen="10.20.0.15:22"');
      expect(x.system.v06SshSessions!.knownUnitCount()).toBe(1);

      // Revocation through the REAL CP grant service physically fences the
      // bound OS session: the composed callback hands the revoke to the
      // INDEPENDENT watchdog child, which re-attests the exact invocation,
      // terminates through its own OS driver and verifies the kill — the
      // kill is observable in the shared unit state (not via the
      // parent-side startup-reconcile control port).
      const reply = await x.system.cp.v06SshGrantService!.revoke(principal, x.grantId);
      expect(reply).toMatchObject({ state: "REVOKED", fence: "FENCED" });
      expect(x.activeUnits.has("runx-ssh@live.service")).toBe(false);
      expect(x.system.v06SshSessions!.knownUnitCount()).toBe(0);
      expect(await queryV06SshAuthorizedKeys({ socketPath: x.socketPath, ...requestA })).toBe("");

      // The started bounded watchdog sweeps with fresh CP checks: a session
      // whose delegated key approval is withdrawn is fenced without collateral.
      const issuedB = await x.system.cp.v06SshGrantService!.issue(principal, {
        instance_id: "instance-ssh",
        client_gateway_key_fingerprint: clientB.fingerprint,
      });
      if (issuedB.state !== "ISSUED") throw new Error("second grant issue failed");
      const second = unitSession("second");
      x.activeUnits.set(second.unit, second);
      x.verifiedPeer.value = second;
      const requestB = {
        requestedAccount: "runx_access", keyType: "ssh-ed25519",
        keyBlobBase64: clientB.encoded,
      };
      expect(await queryV06SshAuthorizedKeys({ socketPath: x.socketPath, ...requestB }))
        .toContain("permitopen");
      expect(x.system.v06SshSessions!.knownUnitCount()).toBe(1);
      x.approvedKeys.delete(clientB.fingerprint);
      await waitFor(() => x.system.v06SshSessions!.knownUnitCount() === 0 &&
        !x.activeUnits.has("runx-ssh@second.service"), 8000);
      expect(x.system.v06SshSessions!.watchdog.ticks()).toBeGreaterThanOrEqual(1);

      // CP currentness outage fails closed: the sweep fences even a bound,
      // key-approved session when the authority cannot be re-proven.
      const issuedA2 = await x.system.cp.v06SshGrantService!.issue(principal, {
        instance_id: "instance-ssh",
        client_gateway_key_fingerprint: clientA.fingerprint,
      });
      if (issuedA2.state !== "ISSUED") throw new Error("third grant issue failed");
      const third = unitSession("third");
      x.activeUnits.set(third.unit, third);
      x.verifiedPeer.value = third;
      expect(await queryV06SshAuthorizedKeys({ socketPath: x.socketPath, ...requestA }))
        .toContain("permitopen");
      x.resolverDown.value = true;
      await waitFor(() => !x.activeUnits.has("runx-ssh@third.service") &&
        x.system.v06SshSessions!.knownUnitCount() === 0, 8000);
    } finally { await x.system.dispose(); rmSync(x.dir, { recursive: true, force: true }); }
  });

  // Windows-profile counterpart: reconciliation itself runs through the
  // production wiring (exact orphan terminated), and when the authorization
  // intake cannot open on this host, startup stays BLOCKED and closed.
  it.skipIf(process.platform === "linux")("terminates the exact orphan through the barrier, then stays BLOCKED with the intake closed", async () => {
    const x = await composedSystem();
    try {
      const orphan = unitSession("orphan");
      x.activeUnits.set(orphan.unit, orphan);
      const start = await x.system.v06SshSessions!.start();
      expect(start.state).toBe("BLOCKED");
      expect(start.terminated_units).toEqual(["runx-ssh@orphan.service"]);
      expect(x.events).toEqual(["pause", "terminate:runx-ssh@orphan.service"]);
      expect(x.events).not.toContain("resume-os");
      expect(x.activeUnits.has(orphan.unit)).toBe(false);
      expect(existsSync(x.socketPath)).toBe(false);
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, requestedAccount: "runx_access",
        keyType: "ssh-ed25519", keyBlobBase64: clientA.encoded,
      })).toBe("");
      expect(x.system.v06SshSessions!.watchdog.running()).toBe(true);
    } finally { await x.system.dispose(); rmSync(x.dir, { recursive: true, force: true }); }
  });

  // The full watchdog-loss fallback needs the real child process and the
  // real intake; Linux profile, like the peer-credentials suite.
  it.skipIf(process.platform !== "linux")("watchdog-loss fallback retries a transient attest failure and still verifies the kill", async () => {
    const x = await composedSystem();
    try {
      expect((await x.system.v06SshSessions!.start()).state).toBe("READY");
      // Bind the victim through the REAL admission chain (tracked binding).
      const live = unitSession("live");
      x.activeUnits.set(live.unit, live);
      x.verifiedPeer.value = live;
      expect(await queryV06SshAuthorizedKeys({
        socketPath: x.socketPath, requestedAccount: "runx_access",
        keyType: "ssh-ed25519", keyBlobBase64: clientA.encoded,
      })).toContain("permitopen");
      // The FIRST parent-side attest after the child dies fails transiently
      // — the bounded retry must NOT drop the session: it re-attests,
      // terminates and verifies.
      x.flakeAttest(1);
      const pid = x.system.v06SshSessions!.watchdog.pid();
      expect(pid).not.toBeNull();
      process.kill(pid!, "SIGKILL");
      await waitFor(() => !x.activeUnits.has(live.unit), 10_000);
      expect(x.events).toContain("terminate:" + live.unit);
      // The intake is closed fail-closed behind the dead guardian.
      expect(existsSync(x.socketPath)).toBe(false);
    } finally {
      await x.system.dispose();
      rmSync(x.dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("watchdog-loss fallback fences an untracked dedicated unit supplied ONLY by OS enumeration (lost-ack hole)", async () => {
    const x = await composedSystem();
    try {
      expect((await x.system.v06SshSessions!.start()).state).toBe("READY");
      // A dedicated unit the parent NEVER tracked — the child bound it but
      // the ack was lost — plus a foreign unit outside runx-ssh ownership.
      const orphan = unitSession("orphan");
      x.activeUnits.set(orphan.unit, orphan);
      const foreign = unitSession("foreign");
      x.foreignSet(foreign.unit, foreign);
      const pid = x.system.v06SshSessions!.watchdog.pid();
      expect(pid).not.toBeNull();
      process.kill(pid!, "SIGKILL");
      // The enumeration-supplied victim is fenced...
      await waitFor(() => !x.activeUnits.has(orphan.unit), 10_000);
      expect(x.activeUnits.has(orphan.unit)).toBe(false);
      expect(x.events).toContain("terminate:" + orphan.unit);
      // ...and the bystander outside runx-ssh ownership survives untouched.
      expect(x.activeUnits.has(foreign.unit)).toBe(true);
      expect(existsSync(x.socketPath)).toBe(false);
    } finally {
      await x.system.dispose();
      rmSync(x.dir, { recursive: true, force: true });
    }
  });

  it("never deletes a non-socket file at the intake path; startup stays BLOCKED", async () => {
    const first = await composedSystem();
    try {
      writeFileSync(first.socketPath, "definitely not a socket");
      expect((await first.system.v06SshSessions!.start()).state).toBe("BLOCKED");
      expect(existsSync(first.socketPath)).toBe(true);
      expect(await queryV06SshAuthorizedKeys({
        socketPath: first.socketPath, requestedAccount: "runx_access",
        keyType: "ssh-ed25519", keyBlobBase64: clientA.encoded,
      })).toBe("");
    } finally {
      await first.system.dispose();
      rmSync(first.dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("recovers from a stale predecessor socket file: cleanup, then READY convergence", async () => {
    const first = await composedSystem();
    const socketPath = first.socketPath;
    try {
      expect((await first.system.v06SshSessions!.start()).state).toBe("READY");
    } finally { await first.system.dispose(); }
    // dispose() closed the listener; on Linux Node unlinks its own socket at
    // close(), so a REAL stale file must come from a SIGKILLed listener —
    // the residue of a crashed Gateway predecessor.
    expect(existsSync(socketPath)).toBe(false);
    await leaveDeadListenerSocket(socketPath);
    expect(existsSync(socketPath)).toBe(true);

    const reopened = await composedSystem(socketPath);
    try {
      expect((await reopened.system.v06SshSessions!.start()).state).toBe("READY");
      // A real OS-attested peer obtains its keyline through the reopened
      // intake: admission binds through the replacement watchdog child.
      const live = unitSession("live");
      reopened.activeUnits.set(live.unit, live);
      reopened.verifiedPeer.value = live;
      expect(await queryV06SshAuthorizedKeys({
        socketPath, requestedAccount: "runx_access",
        keyType: "ssh-ed25519", keyBlobBase64: clientA.encoded,
      })).toContain("permitopen");
    } finally {
      await reopened.system.dispose();
      rmSync(first.dir, { recursive: true, force: true });
    }
  });
});
