/**
 * RT003-P5 cold-retrieval harness — dispatch v0.4-RT003-V1, run-20261003-lv01.
 * Operator other:local-validator-01 (PLATFORM_VALIDATOR). Tested code SHA (C):
 * 9e46c0435b776d59775cb6816991e6047339ccf8 (branch head 8c9e9a5 differs from C
 * only by verify/v0.4-rt003/run-20261003-lb01/** — see 01-clone-install.txt).
 *
 * Real tuple in one process (no product source or test file is edited; writes
 * stay in this run directory (evidence) and /tmp (scratch)):
 *   (1) RT002 adapter build of a tiny digest-pinned busybox context (COPY a
 *       sentinel) pushed to a throwaway loopback registry:2 on 127.0.0.1:5000;
 *   (2) RT003 RuntimeRevisionService: requestBuild (REQUESTED->BUILDING->
 *       VERIFYING), independent registry verification (verifyPublishedManifest
 *       over HTTP, separate client from the build push), verifyAndCommitReady
 *       into a REAL file-backed SqliteStore;
 *   (3) cold retrieval in a fresh privileged docker:dind (own dockerd, empty
 *       image store, no builder image store): pull repository@digest, run it,
 *       cat the sentinel; asserts READY digest == pulled digest == registry
 *       HTTP API digest, platform linux/amd64, sentinel equality.
 *
 * Not a rerun of the five pack gates (builder B2 ran those on C); this is the
 * RT003-P5 real tuple only. Evidence-only, non-claim: this run alone is not a
 * Task PASS, not a review, not INT001/VAL001/Version-Closure/Release PASS.
 */
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BuildBackendCapability, BuildRequest, StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import { createBuildAdapter } from "../../../packages/control-plane/src/build-adapter/index.ts";
import type { BuildAdapterConfig } from "../../../packages/control-plane/src/build-adapter/config.ts";
import { execFileRunner } from "../../../packages/control-plane/src/build-adapter/run.ts";
import {
  defaultRegistryFetch,
  verifyPublishedManifest,
} from "../../../packages/control-plane/src/build-adapter/verify.ts";
import { RuntimeRevisionService } from "../../../packages/control-plane/src/runtime-revisions.ts";
import type {
  RuntimeManifestVerificationInput,
  RuntimeManifestVerificationResult,
} from "../../../packages/control-plane/src/runtime-revisions.ts";
import { SqliteStore } from "../../../packages/control-plane/src/store/sqlite.ts";
import { buildTar, textBytes } from "../../../packages/control-plane/test/fixtures/rt002/tar-writer.ts";

const RUN_ID = "run-20261003-lv01";
const DISPATCH = "v0.4-RT003-V1";
const TESTED_SHA_C = "9e46c0435b776d59775cb6816991e6047339ccf8";
const BRANCH_HEAD = "8c9e9a5363a957fdae830ed8deea69b4e99375fb";
const REGISTRY = "http://127.0.0.1:5000";
const REGISTRY_CONTAINER = "runx-rt003-p5-registry";
const BUILDER = "runx-rt003-p5-builder";
const DIND = "runx-rt003-p5-dind";
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildx-docker-container",
  backend_version: "0.30.1",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};
const BUILD_TIMEOUT_MS = 420_000;
const ACCEPT_ALL = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const runDir = fileURLToPath(new URL(".", import.meta.url));
const runner = execFileRunner();

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function cli(file: string, argv: readonly string[], timeoutMs = 60_000): Promise<CliResult> {
  const res = await runner.run(file, argv, { timeout_ms: timeoutMs });
  return { code: res.code, stdout: res.stdout, stderr: res.stderr };
}

function mustCli(res: CliResult, label: string, timeoutMs = 60_000): CliResult {
  if (res.code !== 0) {
    throw new Error(`${label} failed exit=${res.code}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  }
  console.log(`$ ${label} -> exit 0${timeoutMs >= 300_000 ? " (long)" : ""}`);
  if (res.stdout.trim() !== "") console.log(res.stdout.trimEnd());
  if (res.stderr.trim() !== "") console.log(`[stderr] ${res.stderr.trimEnd()}`);
  return res;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class MemStorage implements StorageBackend {
  readonly scheme = "mem" as const;
  readonly objects = new Map<string, Uint8Array>();
  async put(key: string, data: Uint8Array): Promise<StorageObjectMeta> {
    this.objects.set(key, data);
    return { size_bytes: data.length };
  }
  async getBytes(key: string): Promise<Uint8Array | undefined> {
    return this.objects.get(key);
  }
  async head(): Promise<StorageObjectMeta | undefined> {
    return undefined;
  }
  async delete(): Promise<void> {}
  async list(): Promise<string[]> {
    return [];
  }
  async getSignedUrl(): Promise<string | undefined> {
    return undefined;
  }
}

interface Assertion {
  name: string;
  expected: unknown;
  actual: unknown;
  pass: boolean;
}

const assertions: Assertion[] = [];

function check(name: string, expected: unknown, actual: unknown): void {
  const pass = Object.is(expected, actual) || JSON.stringify(expected) === JSON.stringify(actual);
  assertions.push({ name, expected, actual, pass });
  console.log(`ASSERT ${pass ? "PASS" : "FAIL"} ${name}: expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  if (!pass) throw new Error(`assertion failed: ${name}`);
}

function checkTrue(name: string, actual: unknown): void {
  assertions.push({ name, expected: true, actual, pass: actual === true });
  console.log(`ASSERT ${actual === true ? "PASS" : "FAIL"} ${name}`);
  if (actual !== true) throw new Error(`assertion failed: ${name}`);
}

async function dockerInspectFormat(name: string, format: string): Promise<string> {
  const res = await cli("docker", ["inspect", "--format", format, name]);
  return res.code === 0 ? res.stdout.trim() : `<inspect failed: exit ${res.code}>`;
}

const COLD_NET = "runx-rt003-p5-net";
const COLD_REGISTRY_HOST = "runx-rt003-p5-registry:5000";

async function ensureColdNetwork(): Promise<string> {
  const existing = await cli("docker", ["network", "inspect", COLD_NET]);
  if (existing.code !== 0) {
    mustCli(await cli("docker", ["network", "create", COLD_NET]), `docker network create ${COLD_NET}`);
  }
  const containers = await cli("docker", ["network", "inspect", COLD_NET, "--format", "{{json .Containers}}"]);
  if (!containers.stdout.includes(REGISTRY_CONTAINER)) {
    mustCli(
      await cli("docker", ["network", "connect", COLD_NET, REGISTRY_CONTAINER]),
      `docker network connect ${COLD_NET} ${REGISTRY_CONTAINER}`,
    );
  }
  return COLD_NET;
}

async function startDind(): Promise<{ daemonInfo: string; storageNote: string; network: string }> {
  mustCli(await cli("docker", ["pull", "docker:dind"], 300_000), "docker pull docker:dind", 300_000);
  const net = await ensureColdNetwork();
  const attempts: { extra: string[]; storageNote: string }[] = [
    { extra: [], storageNote: "inner dockerd default storage driver" },
    { extra: ["--storage-driver=vfs"], storageNote: "inner dockerd forced --storage-driver=vfs" },
  ];
  for (const attempt of attempts) {
    await cli("docker", ["rm", "-f", DIND]);
    // dind on its own bridge netns: the inner dockerd may freely create its own
    // docker0/iptables inside the container; the host network stack is untouched.
    // The registry is resolved by container name over the dedicated bridge net.
    const run = await cli("docker", [
      "run", "-d", "--privileged", "--network", net, "--name", DIND, "docker:dind",
      "dockerd", "--insecure-registry=" + COLD_REGISTRY_HOST, ...attempt.extra,
    ]);
    if (run.code !== 0) {
      console.log(`[dind] run failed (${attempt.storageNote}), stderr tail: ${run.stderr.trimEnd().slice(-400)}`);
      continue;
    }
    let info: string | undefined;
    for (let i = 0; i < 90; i++) {
      const r = await cli("docker", ["exec", DIND, "docker", "info", "--format", "{{.ServerVersion}}/{{.Driver}}"]);
      if (r.code === 0) {
        info = r.stdout.trim();
        break;
      }
      await sleep(2_000);
    }
    if (info != null) return { daemonInfo: info, storageNote: attempt.storageNote, network: net };
    console.log(`[dind] inner dockerd did not become ready (${attempt.storageNote}); trying fallback`);
  }
  throw new Error("docker:dind inner daemon never became ready");
}

async function main(): Promise<void> {
  console.log(`=== RT003-P5 harness — ${DISPATCH} ${RUN_ID} — tested_sha C=${TESTED_SHA_C} ===`);
  console.log(`node ${process.version}; cwd ${process.cwd()}`);

  // -- phase 0: tuple identity -------------------------------------------------
  const [unameR, dockerClient, dockerServer, buildxVersion] = await Promise.all([
    cli("uname", ["-r"]),
    cli("docker", ["version", "--format", "{{.Client.Version}}"]),
    cli("docker", ["version", "--format", "{{.Server.Version}}"]),
    cli("docker", ["buildx", "version"]),
  ]);
  console.log(`tuple: kernel=${unameR.stdout.trim()} docker client/server=${dockerClient.stdout.trim()}/${dockerServer.stdout.trim()} ${buildxVersion.stdout.trim()}`);

  // -- phase 1: resolve busybox digest registry-direct (no daemon image store) --
  const raw = mustCli(await cli("docker", ["buildx", "imagetools", "inspect", "--raw", "busybox:latest"]), "docker buildx imagetools inspect --raw busybox:latest");
  const busyboxDigest = `sha256:${sha256Hex(new TextEncoder().encode(raw.stdout))}`;
  console.log(`busybox:latest resolved digest (registry-direct): ${busyboxDigest}`);
  checkTrue("busybox digest is sha256:hex", /^sha256:[0-9a-f]{64}$/.test(busyboxDigest));

  // -- phase 2: build via the merged RT002 adapter ------------------------------
  const sentinel = `RUNX_RT003_P5_${RUN_ID.toUpperCase()}_${randomBytes(8).toString("hex")}`;
  const dockerfile = `FROM busybox@${busyboxDigest}\nCOPY sentinel.txt /ctx/sentinel.txt\nCMD ["cat", "/ctx/sentinel.txt"]\n`;
  const tar = buildTar([
    { name: "Dockerfile", data: textBytes(dockerfile) },
    { name: "sentinel.txt", data: textBytes(sentinel) },
  ]);
  const storage = new MemStorage();
  await storage.put("mem://ctx/p5", tar);
  const request: BuildRequest = {
    request_id: "req-rt003-p5-1",
    source: {
      source_id: "src-rt003-p5-1",
      tenant: "e2e",
      context_ref: "mem://ctx/p5",
      context_hash: sha256Hex(tar),
      dockerfile_path: "Dockerfile",
      uploaded_by: "rt003-p5-harness",
    },
    target: null,
    args: {},
    platform: "linux/amd64",
    secrets: [],
  };
  const stagingRoot = await mkdtemp(join(tmpdir(), "runx-rt003-p5-staging-"));
  const logDir = await mkdtemp(join(tmpdir(), "runx-rt003-p5-logs-"));
  const adapterConfig: BuildAdapterConfig = {
    capability: CAPABILITY,
    builder_name: BUILDER,
    registry: { endpoint: REGISTRY, namespace: "runx-rt003-p5", credentials_ref: null },
    quotas: { max_context_bytes: 16 * 1024 * 1024, max_context_members: 1000 },
    secret_sources: {},
    redact_values: [],
    provenance: null,
    network: null,
    cache_from: null,
    cache_to: null,
    staging_root: stagingRoot,
    log_dir: logDir,
    timeouts: { build_ms: BUILD_TIMEOUT_MS, verify_ms: 15_000 },
  };
  const adapter = createBuildAdapter({ config: adapterConfig, storage });

  // -- phase 3: RT003 record -> independent verify -> READY commit (file DB) ----
  const dbPath = join(tmpdir(), `runx-rt003-p5-${Date.now()}.db`);
  const store = new SqliteStore(dbPath);
  const verifier = {
    async verify(input: RuntimeManifestVerificationInput): Promise<RuntimeManifestVerificationResult> {
      const outcome = await verifyPublishedManifest(
        {
          endpoint: REGISTRY,
          repository: input.repository,
          digest: input.manifest_digest,
          media_type: input.manifest_media_type,
          platform: input.platform,
          authorization: null,
          timeout_ms: 15_000,
        },
        defaultRegistryFetch,
      );
      if (outcome.ok && outcome.platform_verified && outcome.media_type === input.manifest_media_type) {
        return {
          verified: true,
          repository: input.repository,
          manifest_digest: input.manifest_digest,
          manifest_media_type: outcome.media_type,
          platform: input.platform,
          evidence_ref: `${REGISTRY}/v2 manifest-by-digest HTTP 200 (independent verification client)`,
        };
      }
      return { verified: false, error: outcome.reason ?? "verification failed", evidence_ref: null };
    },
  };
  const service = new RuntimeRevisionService({ store, backend: adapter, capability: CAPABILITY, verifier });
  const principal = { tenant: "e2e", isAdmin: false };

  console.log("--- RT003 requestBuild (backend = RT002 adapter) ---");
  const operation = await service.requestBuild({ principal, requestKey: "rt003-p5-cold-1", request });
  console.log(`operation ${operation.operation_id} state=${operation.state}`);
  check("operation state after requestBuild is VERIFYING", "VERIFYING", operation.state);

  console.log("--- RT003 independent verification + READY commit ---");
  const outcome = await service.verifyAndCommitReady(principal, operation.operation_id);
  check("verifyAndCommitReady outcome kind", "ready", outcome.kind);
  if (outcome.kind !== "ready") throw new Error("unreachable");
  const revision = outcome.revision;
  console.log(`revision ${revision.revision_id} READY ${revision.repository}@${revision.manifest_digest} platform=${revision.platform}`);

  check("revision state READY", "READY", revision.state);
  check("revision publication complete", true, revision.publication.complete);
  check("revision platform_verified", true, revision.publication.platform_verified);
  check("revision repository has no tag (last path segment is tag-free)", true, !(revision.repository.split("/").pop() ?? "").includes(":"));
  check("revision platform", "linux/amd64", revision.platform);
  check("revision build_id == operation id", operation.operation_id, revision.build_id);
  check("revision tenant", "e2e", revision.tenant);

  const opAfter = store.getBuildOperation(operation.operation_id);
  const revAfter = store.getRevision(revision.revision_id);
  checkTrue("operation row present in the real file-backed SqliteStore", opAfter != null);
  checkTrue("revision row present in the real file-backed SqliteStore", revAfter != null);
  if (opAfter == null || revAfter == null) throw new Error("unreachable");
  check("store operation terminal state (commitReady leaves the op terminal READY)", "READY", opAfter.state);
  check("store revision digest equals service fact", revision.manifest_digest, revAfter.manifest_digest);

  // -- phase 4: cold retrieval in a fresh dind (own daemon, empty image store) --
  console.log("--- cold retrieval: fresh docker:dind, own daemon, empty image store ---");
  const dind = await startDind();
  console.log(`dind daemon: ${dind.daemonInfo} (${dind.storageNote})`);
  const dindBuildx = await cli("docker", ["exec", DIND, "docker", "buildx", "ls"]);
  console.log(`dind buildx availability: exit=${dindBuildx.code} (no builder instance exists in the cold runtime either)`);

  const emptyImages = mustCli(await cli("docker", ["exec", DIND, "docker", "images", "-a", "--no-trunc"]), "dind docker images (before pull)");
  const emptyRows = emptyImages.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("REPOSITORY"));
  check("dind image store empty before pull", 0, emptyRows.length);

  // same registry container, same repository path, same digest; the cold daemon
  // resolves the registry by container name over the dedicated bridge network
  // (host-side endpoint stays 127.0.0.1:5000 — see record deviation note)
  const repoPathOnly = revision.repository.replace(/^[^/]+\//, "");
  const ref = `${COLD_REGISTRY_HOST}/${repoPathOnly}@${revision.manifest_digest}`;
  console.log(`cold pull ref: ${ref} (build-side repository string: ${revision.repository})`);
  mustCli(await cli("docker", ["exec", DIND, "docker", "pull", ref], 300_000), `dind docker pull ${ref}`, 300_000);

  const inspect = mustCli(
    await cli("docker", ["exec", DIND, "docker", "image", "inspect", "--format", "{{json .RepoDigests}} {{.Os}}/{{.Architecture}}", ref]),
    "dind docker image inspect (RepoDigests + Os/Arch)",
  );
  check("pulled image RepoDigests contains the READY digest", true, inspect.stdout.includes(revision.manifest_digest));
  check("pulled image platform", "linux/amd64", inspect.stdout.includes("linux/amd64") ? "linux/amd64" : inspect.stdout.trim().split(" ").pop());

  const runOut = mustCli(
    await cli("docker", ["exec", DIND, "docker", "run", "--rm", ref, "cat", "/ctx/sentinel.txt"], 120_000),
    "dind docker run <ref> cat /ctx/sentinel.txt",
    120_000,
  );
  check("cold-run sentinel output equals the built sentinel", sentinel, runOut.stdout.trim());

  // -- phase 5: registry HTTP API digest cross-check ----------------------------
  console.log("--- registry HTTP API cross-check (independent of the docker daemon) ---");
  const repoPath = revision.repository.replace(/^[^/]+\//, "");
  const manifestUrl = `${REGISTRY}/v2/${repoPath}/manifests/${revision.manifest_digest}`;
  const resp = await fetch(manifestUrl, { headers: { Accept: ACCEPT_ALL } });
  check("registry manifest-by-digest HTTP status", 200, resp.status);
  const dcd = resp.headers.get("docker-content-digest");
  const body = new Uint8Array(await resp.arrayBuffer());
  const bodyDigest = `sha256:${sha256Hex(body)}`;
  check("registry Docker-Content-Digest header equals READY digest", revision.manifest_digest, dcd);
  check("registry manifest body sha256 equals READY digest", revision.manifest_digest, bodyDigest);
  const manifestJson = JSON.parse(new TextDecoder().decode(body)) as {
    manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[];
    mediaType?: string;
    architecture?: string;
    os?: string;
  };
  let registryPlatform = "unknown";
  if (Array.isArray(manifestJson.manifests)) {
    const entry = manifestJson.manifests.find((m) => m.platform?.os === "linux" && m.platform?.architecture === "amd64");
    registryPlatform = entry ? "linux/amd64" : "not-found";
  } else if (manifestJson.os != null && manifestJson.architecture != null) {
    registryPlatform = `${manifestJson.os}/${manifestJson.architecture}`;
  }
  check("registry manifest platform fact", "linux/amd64", registryPlatform);

  // -- phase 6: record ----------------------------------------------------------
  const tuple = {
    host: `WSL Ubuntu (ext4), kernel ${unameR.stdout.trim()}`,
    node: process.version,
    docker_client: dockerClient.stdout.trim(),
    docker_server: dockerServer.stdout.trim(),
    buildx: buildxVersion.stdout.trim(),
    builder: {
      name: BUILDER,
      driver: "docker-container",
      driver_opts: 'network=host; buildkitd [registry."127.0.0.1:5000"] http=true',
      inspect_tail: (await cli("docker", ["buildx", "inspect", BUILDER])).stdout.trim().split("\n").slice(0, 12).join("\n"),
    },
    registry: {
      container: REGISTRY_CONTAINER,
      image: await dockerInspectFormat(REGISTRY_CONTAINER, "{{.Config.Image}}"),
      image_id: await dockerInspectFormat(REGISTRY_CONTAINER, "{{.Image}}"),
      endpoint: REGISTRY,
      note: "throwaway loopback registry:2, no TLS, no auth, destroyed after the run",
    },
    dind: {
      container: DIND,
      image: "docker:dind",
      image_id: await dockerInspectFormat(DIND, "{{.Image}}"),
      daemon: dind.daemonInfo,
      storage_note: dind.storageNote,
      network: `dedicated user-defined bridge network ${dind.network} (own netns; the inner dockerd creates its own docker0 inside the container and never touches the host network stack)`,
      registry_alias: `${COLD_REGISTRY_HOST} — the SAME ${REGISTRY_CONTAINER} container also attached to ${COLD_NET}; host-side endpoint remains 127.0.0.1:5000`,
      note: "own dockerd, empty /var/lib/docker image store, no builder image store; destroyed after the run",
    },
    busybox: {
      requested: "busybox:latest",
      digest: busyboxDigest,
      resolution: "docker buildx imagetools inspect --raw (registry-direct, no daemon image store)",
    },
  };

  const record = {
    oracle: "RT003-P5",
    oracle_title: "independent cold digest retrieval of an RT002-built revision from a host without the builder store, recorded as build->record trace",
    run_id: RUN_ID,
    dispatch: DISPATCH,
    execution_profile: "PLATFORM_VALIDATOR",
    operator: "other:local-validator-01",
    tested_sha: TESTED_SHA_C,
    branch_head_at_run: BRANCH_HEAD,
    outcome: "PASS",
    flow: "RT002 adapter build -> RT003 requestBuild(VERIFYING) -> independent registry verification -> verifyAndCommitReady (file-backed SqliteStore) -> cold dind pull+run by repository@digest -> registry HTTP API digest cross-check",
    assertions,
    build: {
      request_id: request.request_id,
      context_sha256: request.source.context_hash,
      dockerfile: dockerfile,
      sentinel: sentinel,
      adapter_result: {
        repository: revision.repository,
        manifest_digest: revision.manifest_digest,
        manifest_media_type: revision.manifest_media_type,
        input_fingerprint: revision.input_fingerprint,
        provenance_ref: revision.provenance_ref,
        log_ref: opAfter.private_evidence_ref,
      },
    },
    rt003: {
      operation: opAfter,
      revision: revAfter,
      store: "real file-backed SqliteStore (node:sqlite DatabaseSync) on WSL ext4",
    },
    cold_retrieval: {
      build_side_repository: revision.repository,
      ref: ref,
      deviation_note: "the dispatch example used the host loopback ref 127.0.0.1:5000/<repo>@<digest>; a --network host dind deleted the host docker0 bridge (infra failure, recorded here and in the run report), so the cold daemon instead resolves the SAME registry container by name over a dedicated bridge network — identical repository path and digest, identical registry:2 instance",
      dind_images_before_pull: emptyImages.stdout.trim(),
      dind_pull_stdout: "<see 03-harness-run.txt raw pull output>",
      dind_inspect: inspect.stdout.trim(),
      dind_run_stdout: runOut.stdout.trim(),
      registry_manifest_url: manifestUrl,
      registry_docker_content_digest: dcd,
      registry_manifest_body_sha256: bodyDigest,
      registry_manifest_media_type: resp.headers.get("content-type"),
      registry_platform_fact: registryPlatform,
    },
    tuple,
    non_claims: [
      "not a rerun of the five pack gates (B2 ran those on the same tested_sha C)",
      "not a code review and not a review substitution",
      "concern-level real-tuple evidence only: not INT001/VAL001/Version-Closure/Release PASS",
      "loopback no-TLS no-auth registry tuple only - no production TLS/region registry claim",
    ],
  };
  await writeFile(join(runDir, "p5-record.json"), `${JSON.stringify(record, null, 2)}\n`);
  // the adapter's sanitized buildx log file — copy it in as raw evidence
  const buildLogPath = opAfter.private_evidence_ref;
  if (typeof buildLogPath === "string" && buildLogPath.startsWith("/")) {
    await copyFile(buildLogPath, join(runDir, "03a-buildx-log.txt")).catch(() => {});
  }
  console.log(`=== RT003-P5 outcome: PASS (${assertions.length} assertions, all true) ===`);
}

let harnessFailed = false;

main()
  .catch((error: unknown) => {
    harnessFailed = true;
    process.exitCode = 1;
    console.error(`HARNESS ERROR: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    const failed = {
      oracle: "RT003-P5",
      run_id: RUN_ID,
      dispatch: DISPATCH,
      tested_sha: TESTED_SHA_C,
      outcome: "FAIL",
      error: error instanceof Error ? error.message : String(error),
      assertions,
    };
    return writeFile(join(runDir, "p5-record.json"), `${JSON.stringify(failed, null, 2)}\n`);
  })
  .finally(async () => {
    // cold runtime must not outlive the run even on failure
    const rm = await cli("docker", ["rm", "-f", DIND]);
    console.log(`teardown dind: exit=${rm.code}`);
    await cli("docker", ["network", "disconnect", COLD_NET, REGISTRY_CONTAINER]);
    const rmNet = await cli("docker", ["network", "rm", COLD_NET]);
    console.log(`teardown network ${COLD_NET}: exit=${rmNet.code}`);
    await sleep(300); // let piped stdout/stderr drain before the explicit exit
    process.exit(harnessFailed ? 1 : 0);
  });
