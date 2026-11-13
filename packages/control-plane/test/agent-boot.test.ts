/**
 * #830 CP Cell boot-manifest publisher tests: atomic publication, stale
 * instance refusal, pinned handler staging with digest/mode verification,
 * delayed Acquiring reconciliation coverage, release cleanup, readiness ACK
 * projection and the legacy-path null publisher behavior.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LaunchSpecSchema } from "@ecf/contracts";
import { AgentBootPublisher, AGENT_BOOT_KINDS, pinnedHandlerDigests, agentIdentityScript, pinnedAgentIdentityDigest } from "../src/agent-boot.ts";
import { JobService } from "../src/jobs.ts";
import { LeaseManager } from "../src/leases.ts";
import { WorkerOperations } from "../src/worker-operations.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { FakeLeaseEngine, TestClock, makeOffer } from "./fakes.ts";

function launchSpec(overrides: Record<string, unknown> = {}) {
  return LaunchSpecSchema.parse({
    region: "cn-home",
    instance_type: "ecs.g7.large",
    billing: "spot",
    ttl_minutes: 45,
    labels: { "ecf:managed": "true" },
    ...overrides,
  });
}

describe("AgentBootPublisher (#830)", () => {
  let root: string;
  let clock: TestClock;
  let publisher: AgentBootPublisher;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ecf-agent-boot-"));
    clock = new TestClock();
    publisher = new AgentBootPublisher({ root, defaultKind: "cell-runtime", clock: clock.fn });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("projects guest candidate-image provenance but leaves legacy ACK fields unknown", () => {
    const ackDir = join(root, "agent-boot", "ack");
    mkdirSync(ackDir, { recursive: true });
    writeFileSync(join(ackDir, "i-proof.json"), JSON.stringify({
      ready: true, instance_id: "i-proof", lease_id: "lease-proof",
      epoch: 3, kernel: "6.6.0-ecf", node_version: "v24.21.0",
      kind: "zcode-llm-agent", handler_started_at: clock.now,
      heartbeat_at: clock.now, capabilities: { zcode_cli: "yes", gateway_heartbeat: "yes" },
    }));
    expect(publisher.readiness("i-proof")).toMatchObject({
      instance_id: "i-proof", lease_id: "lease-proof", epoch: 3,
      kernel: "6.6.0-ecf", node_version: "v24.21.0",
    });
    writeFileSync(join(ackDir, "i-proof.json"), JSON.stringify({
      ready: true, instance_id: "i-proof", lease_id: "lease-proof",
      epoch: "bad", kind: "zcode-llm-agent",
    }));
    expect(publisher.readiness("i-proof")).toMatchObject({ epoch: null, kernel: null, node_version: null });
  });

  it("publishes the manifest atomically with identity/kind/lease fields and no tmp residue", () => {
    const out = publisher.publish({
      instanceId: "i-boot-1",
      leaseId: "lease-1",
      nodeImageRevisionId: "rev-r6",
      epoch: 1,
    });
    expect(out).toMatchObject({ published: true });
    const path = join(root, "agent-boot", "i-boot-1.json");
    expect(existsSync(path)).toBe(true);
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    expect(manifest).toMatchObject({
      instance_id: "i-boot-1",
      kind: "cell-runtime",
      lease_id: "lease-1",
      node_image_revision_id: "rev-r6",
      epoch: 1,
    });
    // identity/endpoint refs ONLY — no credential-shaped field can appear
    for (const key of Object.keys(manifest)) {
      expect(/password|secret|token|api[_-]?key|private[_-]?key/i.test(key)).toBe(false);
    }
    // no partial-tmp residue under any real atomicWrite naming pattern
    const residue = readdirSync(join(root, "agent-boot")).filter((name) => name.includes(".tmp"));
    expect(residue).toEqual([]);
    // a pre-existing orphan tmp never blocks publication (unique tmp names)
    writeFileSync(join(root, "agent-boot", "i-boot-1.json.tmp-orphan"), "partial");
    const again = publisher.publish({ instanceId: "i-boot-1", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1 });
    expect(again.published).toBe(true);
    expect(JSON.parse(readFileSync(join(root, "agent-boot", "i-boot-1.json"), "utf8")).lease_id).toBe("lease-1");
  });

  it("carries the per-lease M05 PUBLIC management key; rejects private-looking material", () => {
    const pub = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIi637TestPublicKeyMaterial0123456789abcdef op@i637";
    const ok = publisher.publish({ instanceId: "i-ssh-1", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1, sshPublicKey: pub });
    expect(ok.published).toBe(true);
    const manifest = JSON.parse(readFileSync(join(root, "agent-boot", "i-ssh-1.json"), "utf8"));
    expect(manifest.ssh_public_key).toBe(pub);
    // malformed / private-looking key material never reaches the NFS
    const bad = publisher.publish({ instanceId: "i-ssh-2", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1, sshPublicKey: "-----BEGIN OPENSSH PRIVATE KEY-----" });
    expect(bad).toMatchObject({ published: false, reason: "invalid-input" });
    expect(existsSync(join(root, "agent-boot", "i-ssh-2.json"))).toBe(false);
  });

  it("overwrites a corrupt pre-existing manifest (self-healing republication)", () => {
    const dir = join(root, "agent-boot");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "i-boot-1.json"), "{ not json");
    const out = publisher.publish({ instanceId: "i-boot-1", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1 });
    expect(out.published).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "i-boot-1.json"), "utf8")).lease_id).toBe("lease-1");
  });

  it("republishes idempotently for the same lease (delayed reconciliation)", () => {
    const first = publisher.publish({ instanceId: "i-boot-1", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1 });
    const second = publisher.publish({ instanceId: "i-boot-1", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1 });
    expect(first.published).toBe(true);
    expect(second.published).toBe(true);
  });

  it("refuses to swap a manifest a different lease already owns (stale instance id)", () => {
    publisher.publish({ instanceId: "i-boot-1", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1 });
    const outcome = publisher.publish({ instanceId: "i-boot-1", leaseId: "lease-OTHER", nodeImageRevisionId: "rev-r6", epoch: 1 });
    expect(outcome).toMatchObject({ published: false, reason: "stale-manifest-for-instance" });
    const manifest = JSON.parse(readFileSync(join(root, "agent-boot", "i-boot-1.json"), "utf8"));
    expect(manifest.lease_id).toBe("lease-1");
  });

  it("rejects malformed identity inputs fail-closed", () => {
    const bad = publisher.publish({ instanceId: "i bad/id", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1 });
    expect(bad).toMatchObject({ published: false, reason: "invalid-input" });
    const badEpoch = publisher.publish({ instanceId: "i-boot-2", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 0 });
    expect(badEpoch).toMatchObject({ published: false, reason: "invalid-input" });
  });

  it("maps woodpecker-purpose leases to the woodpecker-agent handler kind", () => {
    expect(publisher.kindForLease("woodpecker")).toBe("woodpecker-agent");
    expect(publisher.kindForLease("worker")).toBe("cell-runtime");
    expect(publisher.kindForLease(undefined)).toBe("cell-runtime");
  });

  it("stages all three pinned handlers executable with verified digests", () => {
    const { staged } = publisher.stageHandlers();
    expect([...staged].sort()).toEqual([...AGENT_BOOT_KINDS].sort());
    const digests = pinnedHandlerDigests();
    for (const kind of AGENT_BOOT_KINDS) {
      const path = join(root, "agent-boot", "handlers", `${kind}.sh`);
      expect(existsSync(path)).toBe(true);
      if (process.platform !== "win32") {
        expect((statSync(path).mode & 0o111) !== 0).toBe(true);
      }
      expect(publisher.verifyHandler(kind)).toBe(true);
      // source-pinned digest is over the exact staged bytes
      expect(createHash("sha256").update(readFileSync(path, "utf8"), "utf8").digest("hex")).toBe(digests[kind]);
    }
  });

  it("restages a tampered handler — worker-written handler bytes never win", () => {
    publisher.stageHandlers();
    const path = join(root, "agent-boot", "handlers", "cell-runtime.sh");
    writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    expect(publisher.verifyHandler("cell-runtime")).toBe(false);
    const { restaged } = publisher.stageHandlers();
    expect(restaged).toContain("cell-runtime");
    expect(publisher.verifyHandler("cell-runtime")).toBe(true);
    if (process.platform !== "win32") {
      expect((statSync(path).mode & 0o111) !== 0).toBe(true);
    }
  });

  it("never reports ZCode executable readiness from PATH-only AppImage, and requires a live Cell proxy", () => {
    publisher.stageHandlers();
    const handler = readFileSync(join(root, "agent-boot", "handlers", "zcode-llm-agent.sh"), "utf8");
    // E3 #637 proved a present official AppImage can fail at launch on Alpine without FUSE.
    expect(handler).toContain("timeout 15 zcode --version");
    expect(handler).toContain('if [ "$ZCODE" != yes ]; then READY=no; fi');
    expect(handler).toContain('if [ "$PROXY" != ok ]; then READY=no; fi');
    const lines = handler.split("\n");
    const first = lines.indexOf("ZCODE=no");
    const last = lines.indexOf("READY=yes");
    expect(first).toBeGreaterThan(-1);
    expect(last).toBeGreaterThan(first);
    const probe = lines.slice(first, last).join("\n");
    // Isolate the generated POSIX probe with a synthetic installed-but-broken binary.
    // The complete script, including /cell IO, has a separate shell-syntax oracle.
    if (process.platform === "win32" || spawnSync("sh", ["-c", ":"], { encoding: "utf8" }).error) return;
    const bin = join(root, "fake-bin");
    mkdirSync(bin, { recursive: true });
    const command = join(bin, "zcode");
    const run = () => spawnSync("sh", ["-c", probe + "\nprintf '%s' \"$ZCODE\""], {
      env: { ...process.env, PATH: bin + ":" + (process.env.PATH ?? "") },
      encoding: "utf8",
      timeout: 20_000,
    });
    writeFileSync(command, "#!/bin/sh\nexit 73\n", { mode: 0o755 });
    let result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("no");
    // A truly executable CLI can pass the first gate; the model request is checked by E3.
    writeFileSync(command, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 3.16.3; exit 0; fi\nexit 73\n", { mode: 0o755 });
    result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("yes");
  });

  it("syntax-validates every pinned handler with the system POSIX shell", () => {
    const sh = spawnSync("sh", ["-c", ":"], { encoding: "utf8" });
    if (sh.error) return; // no POSIX shell on this host — the Linux CI gate covers it
    publisher.stageHandlers();
    for (const kind of AGENT_BOOT_KINDS) {
      const path = join(root, "agent-boot", "handlers", `${kind}.sh`);
      const check = spawnSync("sh", ["-n", path], { encoding: "utf8" });
      expect(check.status).toBe(0);
    }
  });

  it("treats a corrupt ACK as absent (fail-closed, never ready)", () => {
    const ackDir = join(root, "agent-boot", "ack");
    mkdirSync(ackDir, { recursive: true });
    writeFileSync(join(ackDir, "i-bad.json"), "{ truncated");
    expect(publisher.readiness("i-bad")).toBeNull();
  });

  it("projects readiness from the handler ACK (null before, parsed after)", () => {
    expect(publisher.readiness("i-boot-9")).toBeNull();
    const ackDir = join(root, "agent-boot", "ack");
    mkdirSync(ackDir, { recursive: true });
    writeFileSync(
      join(ackDir, "i-boot-9.json"),
      JSON.stringify({
        instance_id: "i-boot-9",
        lease_id: "lease-1",
        kind: "cell-runtime",
        ready: true,
        capabilities: { nfs_rw: "yes", proxy_connect: "not-configured" },
        handler_started_at: "2026-11-10T00:00:00Z",
        heartbeat_at: clock.now,
      }),
    );
    const ack = publisher.readiness("i-boot-9");
    expect(ack).not.toBeNull();
    if (ack != null && !("error" in ack)) {
      expect(ack.ready).toBe(true);
      expect(ack.kind).toBe("cell-runtime");
      expect(ack.capabilities.nfs_rw).toBe("yes");
      expect(ack.heartbeat_age_seconds).toBe(0);
    }
  });

  it("cleanup removes the manifest and ACK idempotently (TTL/release fence)", () => {
    publisher.publish({ instanceId: "i-boot-1", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1 });
    const ackDir = join(root, "agent-boot", "ack");
    mkdirSync(ackDir, { recursive: true });
    writeFileSync(join(ackDir, "i-boot-1.json"), "{}");
    publisher.cleanup("i-boot-1");
    expect(existsSync(join(root, "agent-boot", "i-boot-1.json"))).toBe(false);
    expect(existsSync(join(ackDir, "i-boot-1.json"))).toBe(false);
    expect(() => publisher.cleanup("i-boot-1")).not.toThrow();
  });

  // -- #847 P1-B: identity endpoint manifest + pinned guest client ------------------

  it("publishes the identity endpoint only when configured (identity ref, never credentials)", () => {
    const plain = new AgentBootPublisher({ root, defaultKind: "zcode-llm-agent", clock: clock.fn });
    plain.publish({ instanceId: "i-idem-0", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1 });
    expect(JSON.parse(readFileSync(join(root, "agent-boot", "i-idem-0.json"), "utf8")).identity_endpoint).toBeNull();

    const withCp = new AgentBootPublisher({ root, defaultKind: "zcode-llm-agent", clock: clock.fn, cpEndpoint: "172.30.0.10:8787" });
    withCp.publish({ instanceId: "i-idem-1", leaseId: "lease-1", nodeImageRevisionId: "rev-r6", epoch: 1 });
    const manifest = JSON.parse(readFileSync(join(root, "agent-boot", "i-idem-1.json"), "utf8"));
    expect(manifest.identity_endpoint).toBe("http://172.30.0.10:8787");
    // identity/endpoint refs ONLY — the no-secret gate still applies wholesale
    for (const key of Object.keys(manifest)) {
      expect(/password|secret|token|api[_-]?key|private[_-]?key/i.test(key)).toBe(false);
    }
    expect(() =>
      new AgentBootPublisher({ root, defaultKind: "zcode-llm-agent", clock: clock.fn, cpEndpoint: "http://x" }),
    ).toThrow(/cp_endpoint/);
  });

  it("stages the pinned identity client with verified digest and executable mode", () => {
    publisher.stageHandlers();
    const path = join(root, "agent-boot", "handlers", "agent-identity.mjs");
    const stagedBytes = readFileSync(path, "utf8");
    expect(stagedBytes).toBe(agentIdentityScript());
    expect(createHash("sha256").update(stagedBytes, "utf8").digest("hex")).toBe(pinnedAgentIdentityDigest());
    if (process.platform !== "win32") {
      expect((statSync(path).mode & 0o111) !== 0).toBe(true);
    }
    // a tampered client is restaged from pinned source, never trusted
    writeFileSync(path, "// rewritten by a compromised NFS peer\n", { mode: 0o644 });
    publisher.stageHandlers();
    expect(readFileSync(path, "utf8")).toBe(agentIdentityScript());
  });

  it("the pinned identity client is dependency-free Node, protocol-bounded, secret-safe", () => {
    const script = agentIdentityScript();
    // Node builtins only — every import starts with node:
    for (const line of script.split("\n")) {
      if (line.startsWith("import ")) {
        expect(line).toMatch(/from "node:/);
      }
    }
    // the real provider + product routes, hardened IMDS token, tmpfs 0600
    expect(script).toContain("/v1/agent-identity/challenge");
    expect(script).toContain("/v1/agent-identity/attest");
    expect(script).toContain("/v1/agent/heartbeat");
    expect(script).toContain("X-aliyun-ecs-metadata-token-ttl-seconds");
    expect(script).toContain("dynamic/instance-identity/pkcs7?audience=");
    expect(script).toContain("mode: 0o600");
    expect(script).toContain("AbortSignal.timeout");
    // syntax-valid under the runtime Node (the image ships Node >= 24)
    publisher.stageHandlers();
    const checkFile = join(root, "agent-boot", "handlers", "agent-identity.mjs");
    const check = spawnSync(process.execPath, ["--check", checkFile], { encoding: "utf8" });
    expect(check.status).toBe(0);
    // no NFS persistence of the token: the only write target is the state file
    expect(script).not.toContain("/cell/agent-state");
  });

  it("reports only a real runtime Ed25519 HOST PUBLIC key through authenticated guest heartbeat", () => {
    const script = agentIdentityScript();
    // Host-key provenance: the SSH server's current .pub, never private-key bytes.
    expect(script).toContain('readFileSync("/etc/ssh/ssh_host_ed25519_key.pub"');
    expect(script).not.toContain('readFileSync("/etc/ssh/ssh_host_ed25519_key"');
    expect(script).toContain("worker_ssh_host_key: workerHostKey");
    expect(script).toContain("workerHostKey === null ? {} :");
    const keyAt = script.indexOf("const workerHostKey = readWorkerHostKey()");
    const beatAt = script.indexOf("const beat = {");
    const heartbeatAt = script.indexOf("/v1/agent/heartbeat", beatAt);
    expect(keyAt).toBeGreaterThan(-1);
    expect(keyAt).toBeLessThan(beatAt);
    expect(beatAt).toBeLessThan(heartbeatAt);
    // Exercise the ACTUAL generated guest parser, not a duplicate test implementation.
    const start = script.indexOf("const readWorkerHostKey = () => {");
    const stop = script.indexOf("\n\ntry {", start);
    expect(start).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(start);
    const tempPub = join(root, "runtime-host-key.pub");
    const snippet = script.slice(start, stop).replace(
      '"/etc/ssh/ssh_host_ed25519_key.pub"',
      JSON.stringify(tempPub),
    );
    // The guest parser relies on the script-wide fs import (present in the
    // full generated script); the extracted snippet alone must re-declare it,
    // otherwise readFileSync throws ReferenceError that the parser's own
    // catch swallows and every fixture would return null for the wrong reason.
    const probe = () => spawnSync(process.execPath, [
      "--input-type=module", "-e",
      'import { readFileSync } from "node:fs";\n' +
      snippet + "\nprocess.stdout.write(JSON.stringify(readWorkerHostKey()))",
    ], { encoding: "utf8", timeout: 10_000 });
    // File absent -> no host trust, so the gateway invalidates prior binding.
    let out = probe();
    expect(out.status).toBe(0);
    expect(out.stdout).toBe("null");
    const wire = Buffer.alloc(51, 0x71);
    wire.writeUInt32BE(11, 0);
    wire.write("ssh-ed25519", 4, "ascii");
    wire.writeUInt32BE(32, 15);
    const pub = "ssh-ed25519 " + wire.toString("base64");
    writeFileSync(tempPub, pub + " worker@host\n");
    out = probe();
    expect(out.status).toBe(0);
    expect(out.stdout).toBe(JSON.stringify(pub));
    // Private key material is never transported as host public key.
    writeFileSync(tempPub, "-----BEGIN OPENSSH PRIVATE KEY-----\ninvalid\n");
    out = probe();
    expect(out.status).toBe(0);
    expect(out.stdout).toBe("null");
    // Truncated / malformed Ed25519 wire encoding is also rejected locally.
    writeFileSync(tempPub, "ssh-ed25519 " + Buffer.alloc(51).toString("base64"));
    out = probe();
    expect(out.status).toBe(0);
    expect(out.stdout).toBe("null");
  });

  it("the pinned identity client also carries the #847 P1-C task channel, bounded", () => {
    const script = agentIdentityScript();
    // authenticated task pull + bounded execution + result report
    expect(script).toContain("/v1/agent/task-next");
    expect(script).toContain("/v1/agent/task-result");
    expect(script).toContain('spawn("/bin/sh", ["-c", task.request]');
    expect(script).toContain("timeout: 840_000");
    // review #851 fixes: fresh-guest cwd provisioning, hard kill, BYTE-aware
    // success cap (a capped success must stay under the CP board bound)
    expect(script).toContain('mkdirSync("/root/run", { recursive: true })');
    expect(script).toContain('killSignal: "SIGKILL"');
    expect(script).toContain('Buffer.byteLength(output, "utf8") >= 65280');
    // task-next reuses the refreshed token after a re-attest
    expect(script).toContain("Bearer ${identity ? identity.agent_token : token}");
    // task execution runs only AFTER an epoch_ok heartbeat; report failures
    // never fail the heartbeat pass itself
    const fenced = script.indexOf('fail("fenced"');
    const taskPoll = script.indexOf("/v1/agent/task-next");
    expect(fenced).toBeGreaterThan(-1);
    expect(taskPoll).toBeGreaterThan(fenced);
    expect(script).toContain('stage: "task-poll"');
    // syntax-valid with the task channel too
    publisher.stageHandlers();
    const check = spawnSync(process.execPath, ["--check", join(root, "agent-boot", "handlers", "agent-identity.mjs")], { encoding: "utf8" });
    expect(check.status).toBe(0);
  });

  it("handlers drive the guest gateway heartbeat only when endpoint AND node exist", () => {
    publisher.stageHandlers();
    const handler = readFileSync(join(root, "agent-boot", "handlers", "zcode-llm-agent.sh"), "utf8");
    expect(handler).toContain('IDEP=$(jsonget identity_endpoint); GATEWAY=not-configured');
    expect(handler).toContain('if [ -n "$IDEP" ] && command -v node >/dev/null 2>&1; then');
    expect(handler).toContain("agent-identity.mjs --manifest");
    // the ACK reports the heartbeat capability next to the others
    expect(handler).toContain('\\"gateway_heartbeat\\":\\"$GATEWAY\\"');
    // ready semantics unchanged: heartbeat capability is evidence, not a ready gate
    expect(handler).toContain('if [ "$PROXY" != ok ]; then READY=no; fi');
    expect(handler).not.toContain('if [ "$GATEWAY" != yes ]; then READY=no; fi');
  });
});

describe("LeaseManager agent-boot publication (#830)", () => {
  let root: string;
  let store: SqliteStore;
  let clock: TestClock;
  let engine: FakeLeaseEngine;
  let jobs: JobService;
  let leases: LeaseManager;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ecf-agent-boot-lm-"));
    store = new SqliteStore(":memory:");
    clock = new TestClock();
    engine = new FakeLeaseEngine(clock);
    jobs = new JobService({ store, clock: clock.fn });
    leases = new LeaseManager({
      store,
      engine,
      jobs,
      clock: clock.fn,
      config: { deployment: "test-deploy", leaseTtlSeconds: 3600, renewLeadSeconds: 600, retryOnInterrupt: true },
      agentBoot: new AgentBootPublisher({ root, defaultKind: "zcode-llm-agent", clock: clock.fn }),
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function manifestFor(instanceId: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(root, "agent-boot", `${instanceId}.json`), "utf8"));
  }

  it("publishes the manifest for an image-pinned lease exactly once Bound", async () => {
    const lease = leases.createWriteAhead({
      provider: "aliyun",
      offer: makeOffer(),
      node_image: { revision_id: "rev-r6", provider_image_id: "m-r6-cn-home" },
      purpose: "worker",
    });
    await leases.acquire(lease.lease_id, launchSpec());
    const bound = leases.get(lease.lease_id);
    expect(bound.state).toBe("Bound");
    expect(bound.resource_id).toBe("i-test-1");
    expect(manifestFor("i-test-1")).toMatchObject({
      instance_id: "i-test-1",
      lease_id: lease.lease_id,
      node_image_revision_id: "rev-r6",
      kind: "zcode-llm-agent",
    });
  });

  it("delayed Acquiring reconciliation publishes on the resumed acquire too", async () => {
    const lease = leases.createWriteAhead({
      provider: "aliyun",
      node_image: { revision_id: "rev-r6", provider_image_id: "m-r6" },
      purpose: "worker",
    });
    engine.acquireResults.push({ status: "retry_later", message: "throttled" });
    await leases.acquire(lease.lease_id, launchSpec());
    expect(leases.get(lease.lease_id).state).toBe("Acquiring");
    expect(existsSync(join(root, "agent-boot", "i-test-1.json"))).toBe(false);

    engine.acquireResults.push({ status: "acquired", resource_id: "i-late-1" });
    await leases.resumeAcquire(lease.lease_id, launchSpec());
    expect(leases.get(lease.lease_id).state).toBe("Bound");
    expect(manifestFor("i-late-1")).toMatchObject({ lease_id: lease.lease_id, kind: "zcode-llm-agent" });
  });

  it("never publishes for leases without a pinned image (legacy user-data path untouched)", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(lease.lease_id, launchSpec());
    expect(leases.get(lease.lease_id).state).toBe("Bound");
    expect(existsSync(join(root, "agent-boot", "i-test-1.json"))).toBe(false);
  });

  it("a publish failure keeps the lease Bound with a traceable last_error", async () => {
    // A FILE at the agent-boot path makes every mkdir/write fail deterministically.
    const wall = join(root, "agent-boot");
    writeFileSync(wall, "not a directory");
    const lease = leases.createWriteAhead({
      provider: "aliyun",
      node_image: { revision_id: "rev-r6", provider_image_id: "m-r6" },
      purpose: "worker",
    });
    await leases.acquire(lease.lease_id, launchSpec());
    const bound = leases.get(lease.lease_id);
    expect(bound.state).toBe("Bound");
    expect(bound.last_error ?? "").toContain("agent-boot manifest");
  });

  it("release cleans the manifest and ACK of the released instance", async () => {
    const lease = leases.createWriteAhead({
      provider: "aliyun",
      node_image: { revision_id: "rev-r6", provider_image_id: "m-r6" },
      purpose: "worker",
    });
    await leases.acquire(lease.lease_id, launchSpec());
    expect(existsSync(join(root, "agent-boot", "i-test-1.json"))).toBe(true);
    await leases.release(lease.lease_id);
    expect(leases.get(lease.lease_id).state).toBe("Released");
    expect(existsSync(join(root, "agent-boot", "i-test-1.json"))).toBe(false);
  });

  it("no publisher configured: acquire/release run unchanged (no silent default)", async () => {
    const bare = new LeaseManager({
      store,
      engine,
      jobs,
      clock: clock.fn,
      config: { deployment: "test-deploy", leaseTtlSeconds: 3600, renewLeadSeconds: 600, retryOnInterrupt: true },
    });
    const lease = bare.createWriteAhead({ provider: "aliyun" });
    await bare.acquire(lease.lease_id, launchSpec());
    expect(bare.get(lease.lease_id).state).toBe("Bound");
  });
});

describe("WorkerOperations readiness projection (#830)", () => {
  let root: string;
  let store: SqliteStore;
  let clock: TestClock;
  let engine: FakeLeaseEngine;
  let leases: LeaseManager;
  let operations: WorkerOperations;
  let publisher: AgentBootPublisher;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ecf-agent-boot-wo-"));
    store = new SqliteStore(":memory:");
    clock = new TestClock();
    engine = new FakeLeaseEngine(clock);
    const jobs = new JobService({ store, clock: clock.fn });
    publisher = new AgentBootPublisher({ root, defaultKind: "cell-runtime", clock: clock.fn });
    leases = new LeaseManager({
      store,
      engine,
      jobs,
      clock: clock.fn,
      config: { deployment: "test-deploy", leaseTtlSeconds: 3600, renewLeadSeconds: 600, retryOnInterrupt: true },
      agentBoot: publisher,
    });
    // statusWorker only reads the store and the publisher; the untouched
    // deps (offer engine/registry/config) are structurally nulled for focus.
    operations = new WorkerOperations({
      store,
      leases,
      offerEngine: null as never,
      config: null as never,
      nodeImages: null as never,
      agentBoot: publisher,
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeAck(instanceId: string, body: Record<string, unknown>): void {
    const ackDir = join(root, "agent-boot", "ack");
    mkdirSync(ackDir, { recursive: true });
    writeFileSync(join(ackDir, `${instanceId}.json`), JSON.stringify(body));
  }

  it("statusWorker projects handler readiness from the ACK (NOT_READY before it)", async () => {
    const lease = leases.createWriteAhead({
      provider: "aliyun",
      tenant: "tenant-a",
      node_image: { revision_id: "rev-r6", provider_image_id: "m-r6" },
      purpose: "worker",
    });
    await leases.acquire(lease.lease_id, launchSpec());
    // before any ACK: ok=false with the traceable NOT_READY reason
    const early = operations.statusWorker({ tenant: "tenant-a", leaseId: lease.lease_id });
    expect(early?.readiness).toMatchObject({ ok: false, ready: null });

    writeAck("i-test-1", {
      instance_id: "i-test-1",
      lease_id: lease.lease_id,
      kind: "cell-runtime",
      ready: true,
      capabilities: { nfs_rw: "yes", proxy_connect: "not-configured" },
      handler_started_at: "2026-11-10T00:00:00Z",
      heartbeat_at: clock.now,
    });
    const ready = operations.statusWorker({ tenant: "tenant-a", leaseId: lease.lease_id });
    expect(ready?.readiness).toMatchObject({ ok: true, ready: true, kind: "cell-runtime" });
    expect(ready?.readiness?.capabilities.nfs_rw).toBe("yes");
  });

  it("an ACK another lease wrote is stale identity, never readiness evidence", async () => {
    const lease = leases.createWriteAhead({
      provider: "aliyun",
      tenant: "tenant-a",
      node_image: { revision_id: "rev-r6", provider_image_id: "m-r6" },
      purpose: "worker",
    });
    await leases.acquire(lease.lease_id, launchSpec());
    writeAck("i-test-1", {
      instance_id: "i-test-1",
      lease_id: "lease-OTHER",
      kind: "cell-runtime",
      ready: true,
      capabilities: { nfs_rw: "yes" },
      handler_started_at: "2026-11-10T00:00:00Z",
      heartbeat_at: clock.now,
    });
    const status = operations.statusWorker({ tenant: "tenant-a", leaseId: lease.lease_id });
    expect(status?.readiness).toMatchObject({ ok: false, ready: null });
    expect(status?.readiness?.reason).toContain("lease-OTHER");
  });

  it("a stale handler heartbeat downgrades ready (dead handler is NOT_READY)", async () => {
    const lease = leases.createWriteAhead({
      provider: "aliyun",
      tenant: "tenant-a",
      node_image: { revision_id: "rev-r6", provider_image_id: "m-r6" },
      purpose: "worker",
    });
    await leases.acquire(lease.lease_id, launchSpec());
    writeAck("i-test-1", {
      instance_id: "i-test-1",
      lease_id: lease.lease_id,
      kind: "cell-runtime",
      ready: true,
      capabilities: { nfs_rw: "yes" },
      handler_started_at: "2026-11-10T00:00:00Z",
      heartbeat_at: clock.now,
    });
    clock.advance(3600); // one hour without a heartbeat
    const status = operations.statusWorker({ tenant: "tenant-a", leaseId: lease.lease_id });
    expect(status?.readiness).toMatchObject({ ok: true, ready: false });
    expect(status?.readiness?.reason).toContain("stale");
  });

  it("a corrupt ACK file projects NOT_READY, never an exception", async () => {
    const lease = leases.createWriteAhead({
      provider: "aliyun",
      tenant: "tenant-a",
      node_image: { revision_id: "rev-r6", provider_image_id: "m-r6" },
      purpose: "worker",
    });
    await leases.acquire(lease.lease_id, launchSpec());
    const ackDir = join(root, "agent-boot", "ack");
    mkdirSync(ackDir, { recursive: true });
    writeFileSync(join(ackDir, "i-test-1.json"), "{ truncated");
    const status = operations.statusWorker({ tenant: "tenant-a", leaseId: lease.lease_id });
    expect(status?.readiness).toMatchObject({ ok: false, ready: null });
  });
});
