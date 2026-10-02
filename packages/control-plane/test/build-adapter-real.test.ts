/**
 * RT002 real-tuple oracles — run ONLY on the dispatch-mandated tuple:
 * WSL Ubuntu, Node 24 (/usr/local/bin), docker 29.1.3, buildx 0.30.1, a
 * throwaway loopback registry:2 and a docker-container buildx builder.
 *
 * Enabled explicitly via RUNX_RT002_REAL_TUPLE=1 + RUNX_RT002_REGISTRY (e.g.
 * http://127.0.0.1:5000). Otherwise every test here skips — and a skip is
 * NOT_RUN, never a PASS. A machine-readable record is written to
 * RUNX_RT002_RECORD when set.
 *
 * RT002-P6 authenticated-registry variant (R3 repair): additionally gated on
 * RUNX_RT002_REGISTRY_AUTH (e.g. http://127.0.0.1:5001, a throwaway
 * registry:2 with htpasswd Basic auth on loopback) and
 * RUNX_RT002_DOCKER_CONFIG (path to a docker config.json carrying the auth
 * entry — the operator credential REFERENCE; values never enter tests).
 */
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { BuildBackendCapability, BuildRequest, StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import { createBuildAdapter } from "../src/build-adapter/index.ts";
import { opRepositoryName } from "../src/build-adapter/argv.ts";
import type { BuildAdapterConfig } from "../src/build-adapter/config.ts";
import { execFileRunner } from "../src/build-adapter/run.ts";
import type { BuildAdapterResult } from "../src/build-adapter/run.ts";
import type { RegistryFetch } from "../src/build-adapter/verify.ts";
import { defaultRegistryFetch } from "../src/build-adapter/verify.ts";
import { buildTar, tarFromFixtureDir, textBytes } from "./fixtures/rt002/tar-writer.ts";

const REAL = process.env.RUNX_RT002_REAL_TUPLE === "1";
const REGISTRY = process.env.RUNX_RT002_REGISTRY ?? "";
const BUILDER = process.env.RUNX_RT002_BUILDER ?? "runx-rt002-builder";
const REGISTRY_CONTAINER = process.env.RUNX_RT002_REGISTRY_CONTAINER ?? "runx-rt002-registry";
const RECORD_PATH = process.env.RUNX_RT002_RECORD ?? "";
const TUPLE = REAL && REGISTRY !== "";
// R3 repair: authenticated-registry variant (throwaway htpasswd registry:2 on loopback)
const REGISTRY_AUTH = process.env.RUNX_RT002_REGISTRY_AUTH ?? "";
const REGISTRY_AUTH_CONTAINER = process.env.RUNX_RT002_REGISTRY_AUTH_CONTAINER ?? "runx-rt002-registry-auth";
const CREDENTIALS_REF = process.env.RUNX_RT002_DOCKER_CONFIG ?? "";
const TUPLE_AUTH = TUPLE && REGISTRY_AUTH !== "" && CREDENTIALS_REF !== "";

const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildx-docker-container",
  backend_version: "0.30.1",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};

const BUILD_TIMEOUT_MS = 420_000;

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

function sha256HexBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fixtureDir(name: string): string {
  return fileURLToPath(new URL(`./fixtures/rt002/contexts/${name}`, import.meta.url));
}

const runner = execFileRunner();

interface OracleRecord {
  oracle: string;
  outcome: string;
  [key: string]: unknown;
}
const oracleRecords: OracleRecord[] = [];
const stagingRoots: { oracle: string; root: string }[] = [];

async function cli(file: string, argv: readonly string[], timeoutMs = 60_000) {
  const res = await runner.run(file, argv, { timeout_ms: timeoutMs });
  return { code: res.code, stdout: res.stdout, stderr: res.stderr };
}

function realConfig(
  stagingRoot: string,
  logDir: string,
  endpoint = REGISTRY,
  credentialsRef: string | null = null,
): BuildAdapterConfig {
  return {
    capability: CAPABILITY,
    builder_name: BUILDER,
    registry: { endpoint, namespace: "runx-rt002-e2e", credentials_ref: credentialsRef },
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
}

let seq = 0;
async function stageRequest(
  storage: MemStorage,
  fixture: string,
  overrides: { target?: string | null; args?: Record<string, string>; nonce?: string } = {},
): Promise<BuildRequest> {
  seq += 1;
  let tar = await tarFromFixtureDir(fixtureDir(fixture));
  if (overrides.nonce != null) {
    // one-byte-distinct context: append a nonce member before the end-of-archive blocks
    const base = tar.subarray(0, tar.length - 1024);
    const extra = buildTar([{ name: "nonce.txt", data: textBytes(overrides.nonce) }]);
    const combined = new Uint8Array(base.length + extra.length);
    combined.set(base, 0);
    combined.set(extra, base.length);
    tar = combined;
  }
  const ref = `mem://ctx/${seq}`;
  storage.objects.set(ref, tar);
  return {
    request_id: `req-real-${seq}`,
    source: {
      source_id: `src-real-${seq}`,
      tenant: "e2e",
      context_ref: ref,
      context_hash: sha256HexBytes(tar),
      dockerfile_path: "Dockerfile",
      uploaded_by: "rt002-real-suite",
    },
    target: overrides.target ?? null,
    args: overrides.args ?? {},
    platform: "linux/amd64",
    secrets: [],
  };
}

async function newRoots(oracle: string): Promise<{ stagingRoot: string; logDir: string }> {
  const stagingRoot = await mkdtemp(join(tmpdir(), `runx-rt002-real-${oracle}-root-`));
  const logDir = await mkdtemp(join(tmpdir(), `runx-rt002-real-${oracle}-logs-`));
  stagingRoots.push({ oracle, root: stagingRoot });
  return { stagingRoot, logDir };
}

async function fetchJson(url: string, accept: string): Promise<{ status: number; contentType: string; body: unknown }> {
  const response = await fetch(url, { headers: { Accept: accept } });
  return {
    status: response.status,
    contentType: (response.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "",
    body: await response.json(),
  };
}

const INDEX_ACCEPT =
  "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";
const MANIFEST_ACCEPT =
  "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

/** Read the pushed image config Env from the registry (index → platform manifest → config blob). */
async function fetchImageEnv(repository: string, digest: string): Promise<string[]> {
  const repoPath = repository.replace(/^[^/]+\//, "");
  const head = await fetchJson(`${REGISTRY}/v2/${repoPath}/manifests/${digest}`, `${INDEX_ACCEPT}, ${MANIFEST_ACCEPT}`);
  let manifestDigest = digest;
  let manifest = head.body as { manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[]; config?: { digest: string } };
  if (Array.isArray(manifest.manifests)) {
    const entry = manifest.manifests.find(
      (m) => m.platform?.os === "linux" && m.platform?.architecture === "amd64",
    );
    if (entry == null) throw new Error("platform manifest not found in pushed index");
    manifestDigest = entry.digest;
    manifest = await fetchJson(`${REGISTRY}/v2/${repoPath}/manifests/${manifestDigest}`, MANIFEST_ACCEPT).then(
      (r) => r.body as typeof manifest,
    );
  }
  const configDigest = manifest.config?.digest;
  if (configDigest == null) throw new Error("image config digest missing");
  const config = await fetchJson(`${REGISTRY}/v2/${repoPath}/blobs/${configDigest}`, "*/*");
  const env = (config.body as { config?: { Env?: string[] } }).config?.Env;
  if (env == null) throw new Error("image config Env missing");
  return env;
}

function mustSuccess(result: BuildAdapterResult): Extract<BuildAdapterResult, { kind: "SUCCEEDED_PUBLISHED" }> {
  if (result.kind !== "SUCCEEDED_PUBLISHED") {
    throw new Error(`expected SUCCEEDED_PUBLISHED, got ${JSON.stringify(result)}`);
  }
  return result;
}

describe.skipIf(!TUPLE)("RT002 real tuple (WSL Ubuntu, buildx + loopback registry:2)", () => {
  it(
    "RT002-P3 build with non-default target + public ARG + .dockerignore sentinel; in-run backend identity",
    async () => {
      const { stagingRoot, logDir } = await newRoots("p3");
      const storage = new MemStorage();
      const adapter = createBuildAdapter({ config: realConfig(stagingRoot, logDir), storage });
      const request = await stageRequest(storage, "multistage", {
        target: "final",
        args: { MARKER_ARG: "rt002-p3" },
      });
      const result = mustSuccess(await adapter.execute(request, CAPABILITY));
      // in-run backend/frontend identity (L2 §10 U1)
      expect(result.backend_identity.client).toMatch(/buildx 0\.30\./);
      expect(result.backend_identity.builder_name).toBe(BUILDER);
      expect(result.backend_identity.driver).toBe("docker-container");
      expect(result.backend_identity.buildkit_version ?? "").not.toBe("");
      // target + public ARG effect read back from the pushed image config
      const env = await fetchImageEnv(result.repository, result.manifest_digest);
      expect(env).toContain("STAGE=final");
      expect(env).toContain("MARKER=rt002-p3");
      // .dockerignore sentinel absence is proven by the successful build:
      // the Dockerfile runs `test ! -e /ctx/sentinel.txt` and the build passed.
      oracleRecords.push({
        oracle: "RT002-P3",
        outcome: "SUCCEEDED_PUBLISHED",
        repository: result.repository,
        manifest_digest: result.manifest_digest,
        manifest_media_type: result.manifest_media_type,
        backend_identity: result.backend_identity,
        image_env: env,
        sentinel: "absent (build-time `test ! -e /ctx/sentinel.txt` passed; .dockerignore honored by backend)",
        log_ref: result.log_ref,
      });
    },
    BUILD_TIMEOUT_MS + 120_000,
  );

  it(
    "RT002-P4 independent retrieval by repository@digest from a runtime with no builder image store",
    async () => {
      const { stagingRoot, logDir } = await newRoots("p4");
      const storage = new MemStorage();
      const adapter = createBuildAdapter({ config: realConfig(stagingRoot, logDir), storage });
      const request = await stageRequest(storage, "multistage", { target: "final", args: { MARKER_ARG: "rt002-p4" } });
      const result = mustSuccess(await adapter.execute(request, CAPABILITY));
      const ref = `${result.repository}@${result.manifest_digest}`;
      // (a) client-side registry read — no builder image store involved
      const inspect = await cli("docker", ["buildx", "imagetools", "inspect", "--raw", ref]);
      expect(inspect.code).toBe(0);
      expect(inspect.stdout.length).toBeGreaterThan(0);
      // (b) cold runtime pull into the docker daemon image store (no buildkit store)
      const run = await cli(
        "docker",
        ["run", "--rm", "--platform", "linux/amd64", ref, "sh", "-c", "test -f /ctx/keep.txt && printenv MARKER && echo COLD_PULL_OK"],
        180_000,
      );
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("rt002-p4");
      expect(run.stdout).toContain("COLD_PULL_OK");
      oracleRecords.push({
        oracle: "RT002-P4",
        outcome: "SUCCEEDED_PUBLISHED",
        ref,
        imagetools_raw: inspect.stdout,
        cold_run_stdout: run.stdout.trim(),
        note: "retrieval by digest from a runtime with no builder image store (registry HTTP + daemon cold pull)",
      });
    },
    BUILD_TIMEOUT_MS + 240_000,
  );

  it(
    "RT002-N6 missing COPY source -> FAILED with sanitized error",
    async () => {
      const { stagingRoot, logDir } = await newRoots("n6");
      const storage = new MemStorage();
      const adapter = createBuildAdapter({ config: realConfig(stagingRoot, logDir), storage });
      const request = await stageRequest(storage, "missing-copy");
      const result = await adapter.execute(request, CAPABILITY);
      expect(result.kind).toBe("FAILED");
      if (result.kind !== "FAILED") throw new Error("expected FAILED");
      expect(result.error_class).toBe("BUILD_FAILED");
      expect(result.log_ref).not.toBeNull();
      oracleRecords.push({
        oracle: "RT002-N6",
        outcome: "FAILED",
        error_class: result.error_class,
        message: result.message,
        log_ref: result.log_ref,
      });
    },
    BUILD_TIMEOUT_MS + 120_000,
  );

  it(
    "RT002-N7 changed context yields distinct build input and result record",
    async () => {
      const { stagingRoot, logDir } = await newRoots("n7");
      const storage = new MemStorage();
      const adapter = createBuildAdapter({ config: realConfig(stagingRoot, logDir), storage });
      // one-byte context change (nonce "a" vs "b"), identical public inputs
      const requestA = await stageRequest(storage, "multistage", {
        target: "final",
        args: { MARKER_ARG: "rt002-n7" },
        nonce: "a",
      });
      const requestB = await stageRequest(storage, "multistage", {
        target: "final",
        args: { MARKER_ARG: "rt002-n7" },
        nonce: "b",
      });
      expect(requestA.source.context_hash).not.toBe(requestB.source.context_hash);
      const resultA = mustSuccess(await adapter.execute(requestA, CAPABILITY));
      const resultB = mustSuccess(await adapter.execute(requestB, CAPABILITY));
      expect(resultA.input_fingerprint).not.toBe(resultB.input_fingerprint);
      expect(resultA.repository).not.toBe(resultB.repository);
      expect(resultA.manifest_digest).not.toBe(resultB.manifest_digest);
      oracleRecords.push({
        oracle: "RT002-N7",
        outcome: "SUCCEEDED_PUBLISHED x2",
        context_hash_a: requestA.source.context_hash,
        context_hash_b: requestB.source.context_hash,
        fingerprint_a: resultA.input_fingerprint,
        fingerprint_b: resultB.input_fingerprint,
        digest_a: resultA.manifest_digest,
        digest_b: resultB.manifest_digest,
        note: "one-byte context change produced distinct verified context hashes, input fingerprints and result records; no silent conflation",
      });
    },
    2 * BUILD_TIMEOUT_MS + 180_000,
  );

  it(
    "RT002-F1 dead registry -> pre-invocation PUSH_FAILED with zero buildx invocations; push reported but retrieval unverifiable -> PUBLICATION_AMBIGUOUS",
    async () => {
      // (a) unreachable registry: the pre-invocation probe fails, so the
      // adapter stops BEFORE BuildKit — no buildx process starts, publication
      // is impossible for this operation (R2-review repair: the probe is a
      // gate, never post-hoc evidence)
      const dead = await newRoots("f1a");
      const storageA = new MemStorage();
      let buildInvocationsA = 0;
      const countingRunnerA = {
        run: async (file: string, argv: readonly string[], opts: { timeout_ms: number }) => {
          if (argv[1] === "build") buildInvocationsA += 1;
          return runner.run(file, argv, opts);
        },
      };
      const adapterA = createBuildAdapter({
        config: realConfig(dead.stagingRoot, dead.logDir, "http://127.0.0.1:5999"),
        storage: storageA,
        runner: countingRunnerA,
      });
      const requestA = await stageRequest(storageA, "multistage", { target: "final", args: { MARKER_ARG: "rt002-f1a" } });
      const resultA = await adapterA.execute(requestA, CAPABILITY);
      expect(resultA.kind).toBe("FAILED");
      if (resultA.kind !== "FAILED") throw new Error("expected FAILED for dead registry");
      expect(resultA.error_class).toBe("PUSH_FAILED");
      expect(buildInvocationsA).toBe(0);
      // the per-operation log records that no backend invocation occurred
      expect(resultA.log_ref).not.toBeNull();
      const logA = await readFile(resultA.log_ref as string, "utf8");
      expect(logA).toContain("no backend invocation");
      expect(logA).not.toContain("$ docker");

      // (b) real push with a sabotaged verification client -> the probe still
      // passes (BuildKit IS invoked), the push really happens, and only the
      // manifest-by-digest retrieval is sabotaged -> PUBLICATION_AMBIGUOUS (sticky)
      const live = await newRoots("f1b");
      const storageB = new MemStorage();
      const sabotagedFetch: RegistryFetch = async (url, init) => {
        // the pre-invocation probe (/v2/) must reach the real registry —
        // otherwise the R2-review gate stops the operation before invocation
        if (url.endsWith("/v2/")) return defaultRegistryFetch(url, init);
        throw new Error("connect ECONNREFUSED 127.0.0.1:5000 (sabotaged verification client)");
      };
      let buildInvocations = 0;
      const countingRunner = {
        run: async (file: string, argv: readonly string[], opts: { timeout_ms: number }) => {
          if (argv[1] === "build") buildInvocations += 1;
          return runner.run(file, argv, opts);
        },
      };
      const adapterB = createBuildAdapter({
        config: realConfig(live.stagingRoot, live.logDir),
        storage: storageB,
        runner: countingRunner,
        fetchFn: sabotagedFetch,
      });
      const requestB = await stageRequest(storageB, "multistage", { target: "final", args: { MARKER_ARG: "rt002-f1b" } });
      const resultB = await adapterB.execute(requestB, CAPABILITY);
      expect(resultB.kind).toBe("PUBLICATION_AMBIGUOUS");
      if (resultB.kind !== "PUBLICATION_AMBIGUOUS") throw new Error("expected PUBLICATION_AMBIGUOUS");
      // never silently retried as a fresh build (RT002-K5)
      expect(buildInvocations).toBe(1);
      // the adapter told the truth: the manifest really is published and
      // retrievable by digest — only its own verification client was sabotaged
      const digest = resultB.reported_digest;
      expect(digest).not.toBeNull();
      const repoB = opRepositoryName(realConfig(live.stagingRoot, live.logDir), "e2e", requestB.request_id);
      const truth = await cli("docker", ["buildx", "imagetools", "inspect", "--raw", `${repoB}@${digest}`]);
      expect(truth.code).toBe(0);
      oracleRecords.push({
        oracle: "RT002-F1",
        outcome: "FAILED (pre-invocation gate, zero buildx invocations) + PUBLICATION_AMBIGUOUS",
        push_failure: {
          error_class: resultA.error_class,
          message: resultA.message,
          build_invocations: buildInvocationsA,
          log_records_no_backend_invocation: logA.includes("no backend invocation"),
        },
        ambiguous: {
          observed: resultB.observed,
          reported_digest: resultB.reported_digest,
          build_invocations: buildInvocations,
          truth_check: `imagetools inspect ${repoB}@${digest} exit ${truth.code} (manifest really published)`,
        },
      });
    },
    2 * BUILD_TIMEOUT_MS + 240_000,
  );

  it(
    "RT002-F2 backend unreachable -> FAILED with capability error",
    async () => {
      const { stagingRoot, logDir } = await newRoots("f2");
      const storage = new MemStorage();
      const config = realConfig(stagingRoot, logDir);
      config.builder_name = "runx-rt002-ghost-builder";
      const adapter = createBuildAdapter({ config, storage });
      const request = await stageRequest(storage, "multistage", { target: "final", args: { MARKER_ARG: "rt002-f2" } });
      const result = await adapter.execute(request, CAPABILITY);
      expect(result.kind).toBe("FAILED");
      if (result.kind !== "FAILED") throw new Error("expected FAILED");
      expect(result.error_class).toBe("BACKEND_UNREACHABLE");
      expect(result.log_ref).not.toBeNull();
      oracleRecords.push({
        oracle: "RT002-F2",
        outcome: "FAILED",
        error_class: result.error_class,
        message: result.message,
      });
    },
    BUILD_TIMEOUT_MS + 120_000,
  );

  it(
    "RT002-F3 staging removed on all outcomes",
    async () => {
      // success, failure and ambiguity outcomes above each used a dedicated
      // staging root; none may retain a runx-rt002-* staging directory.
      const listings: Record<string, string[]> = {};
      for (const { oracle, root } of stagingRoots) {
        const entries = (await readdir(root)).filter((n) => n.startsWith("runx-rt002-"));
        listings[oracle] = entries;
        expect(entries).toEqual([]);
      }
      oracleRecords.push({
        oracle: "RT002-F3",
        outcome: "staging absent on SUCCEEDED_PUBLISHED / FAILED / PUBLICATION_AMBIGUOUS",
        post_listings: listings,
      });
    },
    60_000,
  );

  // R3 repair: throwaway registry:2 + htpasswd Basic auth on loopback. The
  // operator credential reference (path to a docker config.json) is used by
  // buildx via DOCKER_CONFIG and by the independent verification client;
  // anonymous access against the same registry must fail closed.
  describe.skipIf(!TUPLE_AUTH)("RT002-P6 authenticated registry variant (htpasswd on loopback)", () => {
    it(
      "RT002-P6: credential by reference pushes and verifies; anonymous fails closed",
      async () => {
        // (a) with the operator credential reference → SUCCEEDED_PUBLISHED
        const withCred = await newRoots("p6a");
        const storageA = new MemStorage();
        const adapterA = createBuildAdapter({
          config: realConfig(withCred.stagingRoot, withCred.logDir, REGISTRY_AUTH, CREDENTIALS_REF),
          storage: storageA,
        });
        const requestA = await stageRequest(storageA, "multistage", {
          target: "final",
          args: { MARKER_ARG: "rt002-p6" },
        });
        const resultA = mustSuccess(await adapterA.execute(requestA, CAPABILITY));
        // the pushed manifest is independently retrievable with the same
        // referenced credential (config Env read back over authenticated HTTP)
        const repoPath = resultA.repository.replace(/^[^/]+\//, "");
        const authBlob = JSON.parse(await readFile(CREDENTIALS_REF, "utf8") as string) as {
          auths: Record<string, { auth?: string }>;
        };
        const host = REGISTRY_AUTH.replace(/^https?:\/\//, "").replace(/\/+$/, "");
        const auth = authBlob.auths[host]?.auth ?? authBlob.auths[`http://${host}`]?.auth;
        expect(auth ?? "").not.toBe("");
        const envRes = await fetch(
          `${REGISTRY_AUTH}/v2/${repoPath}/manifests/${resultA.manifest_digest}`,
          { headers: { Accept: `${INDEX_ACCEPT}, ${MANIFEST_ACCEPT}`, Authorization: `Basic ${auth}` } },
        );
        expect(envRes.status).toBe(200);

        // (b) anonymous against the same authenticated registry → fails
        // closed: push is denied after the push phase started and the
        // pre-invocation probe got an HTTP response, so the outcome is
        // PUBLICATION_AMBIGUOUS — never SUCCEEDED_PUBLISHED
        const anon = await newRoots("p6b");
        const storageB = new MemStorage();
        const adapterB = createBuildAdapter({
          config: realConfig(anon.stagingRoot, anon.logDir, REGISTRY_AUTH, null),
          storage: storageB,
        });
        const requestB = await stageRequest(storageB, "multistage", {
          target: "final",
          args: { MARKER_ARG: "rt002-p6-anon" },
        });
        const resultB = await adapterB.execute(requestB, CAPABILITY);
        expect(resultB.kind).not.toBe("SUCCEEDED_PUBLISHED");
        expect(resultB.kind).toBe("PUBLICATION_AMBIGUOUS");
        oracleRecords.push({
          oracle: "RT002-P6",
          outcome: "SUCCEEDED_PUBLISHED with credentials_ref + PUBLICATION_AMBIGUOUS anonymous",
          authenticated: {
            repository: resultA.repository,
            manifest_digest: resultA.manifest_digest,
            authenticated_retrieval_status: envRes.status,
            credential: "operator reference (docker config.json path) via DOCKER_CONFIG + verification Authorization header; values never in argv/result/log",
          },
          anonymous: {
            kind: resultB.kind,
            observed: resultB.kind === "PUBLICATION_AMBIGUOUS" ? resultB.observed : null,
          },
          non_claim: "loopback htpasswd tuple only — no production TLS/region registry claim",
        });
      },
      2 * BUILD_TIMEOUT_MS + 240_000,
    );
  });
});

afterAll(async () => {
  if (!TUPLE) return;
  const record: Record<string, unknown> = { oracles: oracleRecords };
  try {
    const [client, server, buildx, inspect, regImage, regDigest] = await Promise.all([
      cli("docker", ["version", "--format", "{{.Client.Version}}"]),
      cli("docker", ["version", "--format", "{{.Server.Version}}"]),
      cli("docker", ["buildx", "version"]),
      cli("docker", ["buildx", "inspect", BUILDER]),
      cli("docker", ["inspect", "--format", "{{.Config.Image}}", REGISTRY_CONTAINER]),
      cli("docker", ["inspect", "--format", "{{.Image}}", REGISTRY_CONTAINER]),
    ]);
    record.tuple = {
      host: "WSL Ubuntu",
      node: process.version,
      docker_client: client.stdout.trim(),
      docker_server: server.stdout.trim(),
      buildx: buildx.stdout.trim(),
      builder: { name: BUILDER, inspect: inspect.stdout },
      registry: {
        container: REGISTRY_CONTAINER,
        image: regImage.stdout.trim(),
        image_id: regDigest.stdout.trim(),
        endpoint: REGISTRY,
        note: "throwaway loopback registry:2, no TLS, no auth, destroyed after the run",
      },
    };
    if (TUPLE_AUTH) {
      const [authImage, authDigest] = await Promise.all([
        cli("docker", ["inspect", "--format", "{{.Config.Image}}", REGISTRY_AUTH_CONTAINER]),
        cli("docker", ["inspect", "--format", "{{.Image}}", REGISTRY_AUTH_CONTAINER]),
      ]);
      (record.tuple as Record<string, unknown>).registry_authenticated = {
        container: REGISTRY_AUTH_CONTAINER,
        image: authImage.stdout.trim(),
        image_id: authDigest.stdout.trim(),
        endpoint: REGISTRY_AUTH,
        note: "throwaway loopback registry:2 with htpasswd Basic auth, no TLS, destroyed after the run; NOT a production TLS/region tuple",
      };
    }
  } catch {
    /* tuple identity best-effort */
  }
  console.log("RT002 real-tuple record:", JSON.stringify(record, null, 2));
  if (RECORD_PATH !== "") {
    await writeFile(RECORD_PATH, `${JSON.stringify(record, null, 2)}\n`);
  }
});
