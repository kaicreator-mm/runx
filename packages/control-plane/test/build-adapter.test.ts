/**
 * RT002 unit oracles — pure, required on every host (no docker/registry/network).
 * Every oracle test is named with its TEST_MATRIX id.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BuildBackendCapabilitySchema,
  BuildOperationResultSchema,
  BuildRequestSchema,
  buildInputFingerprint,
  sha256Hex,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import {
  BUILD_ADAPTER_MODULE_VERSION,
  createBuildAdapter,
} from "../src/build-adapter/index.ts";
import { buildBuildxArgv, opRepositoryName } from "../src/build-adapter/argv.ts";
import { parseBackendMetadata, MetadataRejection } from "../src/build-adapter/metadata.ts";
import { redactLogText } from "../src/build-adapter/sanitize.ts";
import {
  createStaging,
  extractContextTar,
  removeStaging,
  resolveDockerfilePath,
  stagingContextDir,
  verifyContextHash,
  StagingRejection,
} from "../src/build-adapter/staging.ts";
import type { ProcessRunResult, ProcessRunner } from "../src/build-adapter/run.ts";
import type { RegistryFetch } from "../src/build-adapter/verify.ts";
import { buildTar, tarFromFixtureDir, textBytes } from "./fixtures/rt002/tar-writer.ts";

const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildx-docker-container",
  backend_version: "buildx 0.30.1",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    capability: CAPABILITY,
    builder_name: "test-builder",
    registry: { endpoint: "http://127.0.0.1:5000", namespace: "runx-test" },
    quotas: { max_context_bytes: 1_000_000, max_context_members: 100 },
    secret_sources: { npmrc: "/operator/secrets/npmrc" },
    redact_values: [] as string[],
    provenance: "mode=max",
    network: null,
    cache_from: null,
    cache_to: null,
    staging_root: tmpdir(),
    log_dir: join(tmpdir(), "runx-rt002-test-logs"),
    timeouts: { build_ms: 120_000, verify_ms: 10_000 },
    ...overrides,
  };
}

const DOCKERFILE = `FROM scratch\nCOPY keep.txt /keep.txt\n`;

function makeRequest(overrides: Record<string, unknown> = {}): BuildRequest {
  return BuildRequestSchema.parse({
    request_id: "req-1",
    source: {
      source_id: "src-1",
      tenant: "t1",
      context_ref: "mem://ctx/1",
      context_hash: "0".repeat(64),
      dockerfile_path: "Dockerfile",
      uploaded_by: "tester",
    },
    target: "final",
    args: { B: "2", A: "1" },
    platform: "linux/amd64",
    secrets: [{ secret_id: "npmrc", capability_slot: "npmrc" }],
    ...overrides,
  });
}

function trustedContextTar(): Uint8Array {
  return buildTar([
    { name: "Dockerfile", data: textBytes(DOCKERFILE) },
    { name: "keep.txt", data: textBytes("keep") },
  ]);
}

class FakeStorage implements StorageBackend {
  readonly scheme = "mem" as const;
  readonly objects = new Map<string, Uint8Array>();
  getCalls = 0;
  async put(key: string, data: Uint8Array): Promise<StorageObjectMeta> {
    this.objects.set(key, data);
    return { size_bytes: data.length };
  }
  async getBytes(key: string): Promise<Uint8Array | undefined> {
    this.getCalls += 1;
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

class FakeRunner implements ProcessRunner {
  calls: { file: string; argv: readonly string[] }[] = [];
  private readonly handler: (argv: readonly string[]) => Partial<ProcessRunResult>;
  constructor(handler: (argv: readonly string[]) => Partial<ProcessRunResult>) {
    this.handler = handler;
  }
  async run(file: string, argv: readonly string[], _opts: { timeout_ms: number }): Promise<ProcessRunResult> {
    this.calls.push({ file, argv });
    const out = this.handler(argv);
    return {
      code: out.code ?? 0,
      stdout: out.stdout ?? "",
      stderr: out.stderr ?? "",
      timed_out: out.timed_out ?? false,
      spawn_error: out.spawn_error ?? null,
    };
  }
}

const VALID_DIGEST = `sha256:${"a".repeat(64)}`;

function fakeRegistryFetch(body: unknown, mediaType = "application/vnd.oci.image.index.v1+json"): RegistryFetch {
  return async () => ({
    ok: true,
    status: 200,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "content-type"
          ? mediaType
          : name.toLowerCase() === "docker-content-digest"
            ? VALID_DIGEST
            : null,
    },
    json: async () => body,
  });
}

function hostSupportsSymlink(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "runx-rt002-symprobe-"));
  try {
    symlinkSync("target", join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const SYMLINK_OK = hostSupportsSymlink();

let stagingDirs: string[] = [];

beforeEach(() => {
  stagingDirs = [];
});

afterEach(async () => {
  await Promise.all(stagingDirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function newStaging(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "runx-rt002-test-"));
  stagingDirs.push(dir);
  return dir;
}

describe("RT002-P1 argv builder for target/args/platform/secret-ref", () => {
  it("RT002-P1: argv contains only allow-listed flags with exact request values and is pure", () => {
    const request = makeRequest();
    const config = makeConfig();
    const paths = {
      context_dir: "/staging/context",
      dockerfile_abs: "/staging/context/Dockerfile",
      metadata_file: "/staging/metadata.json",
    };
    const argv = buildBuildxArgv(request, config as never, paths);

    const expectedRepo = `127.0.0.1:5000/runx-test/t1/req-1-${sha256Hex("t1/req-1").slice(0, 12)}`;
    expect(argv).toEqual([
      "buildx",
      "build",
      "--builder",
      "test-builder",
      "-f",
      "/staging/context/Dockerfile",
      "--target",
      "final",
      "--build-arg",
      "A=1",
      "--build-arg",
      "B=2",
      "--platform",
      "linux/amd64",
      "--secret",
      "id=npmrc,src=/operator/secrets/npmrc",
      "--output",
      `type=image,name=${expectedRepo},push=true`,
      "--metadata-file",
      "/staging/metadata.json",
      "--provenance",
      "mode=max",
      "/staging/context",
    ]);
    // pure: identical inputs give identical argv
    expect(buildBuildxArgv(request, config as never, paths)).toEqual(argv);
    // no shell string: discrete array elements, the last is exactly the context dir
    expect(Array.isArray(argv)).toBe(true);
    expect(argv[argv.length - 1]).toBe("/staging/context");
    // no target / no args / no secrets variants omit those flags entirely
    const bare = makeRequest({ target: null, args: {}, secrets: [] });
    const bareArgv = buildBuildxArgv(bare, config as never, paths);
    expect(bareArgv).not.toContain("--target");
    expect(bareArgv).not.toContain("--build-arg");
    expect(bareArgv).not.toContain("--secret");
    // op repository naming is host + namespace + tenant + op scope with hash suffix
    expect(opRepositoryName(config as never, "t1", "req-1")).toBe(expectedRepo);
    // operator-configured network/cache never appears when unset
    expect(argv).not.toContain("--network");
    expect(argv).not.toContain("--cache-from");
    expect(argv).not.toContain("--cache-to");
  });
});

describe("RT002-N1 forbidden fields unrepresentable or rejected", () => {
  it("RT002-N1: smuggled entitlement/network/mount/builder/output fields never reach argv", () => {
    const smuggled = {
      ...makeRequest(),
      privileged: true,
      network: "host",
      builder: "evil-builder",
      output: "type=local,dest=/tmp/escape",
      mounts: ["/var/run/docker.sock"],
      allow: ["security.insecure"],
      entitlements: ["network.host"],
    };
    const parsed = BuildRequestSchema.parse(smuggled);
    expect(Object.keys(parsed).sort()).toEqual([
      "args",
      "platform",
      "request_id",
      "secrets",
      "source",
      "target",
    ]);
    const argv = buildBuildxArgv(parsed, makeConfig() as never, {
      context_dir: "/staging/context",
      dockerfile_abs: "/staging/context/Dockerfile",
      metadata_file: "/staging/metadata.json",
    });
    const joined = argv.join(" ");
    expect(joined).not.toContain("privileged");
    expect(joined).not.toContain("evil-builder");
    expect(joined).not.toContain("type=local");
    expect(joined).not.toContain("/tmp/escape");
    expect(joined).not.toContain("/var/run/docker.sock");
    expect(joined).not.toContain("security.insecure");
    expect(argv).not.toContain("--network");
    expect(argv).not.toContain("--allow");
    expect(argv).not.toContain("--privileged");
  });
});

describe("RT002-P2 metadata parser extracts manifest digest", () => {
  it("RT002-P2: descriptor digest parses to the RT001 manifest-digest shape with media type", () => {
    const meta = parseBackendMetadata({
      "containerimage.descriptor": {
        mediaType: "application/vnd.oci.image.index.v1+json",
        digest: VALID_DIGEST,
      },
      "containerimage.digest": VALID_DIGEST,
      "containerimage.config.digest": `sha256:${"b".repeat(64)}`,
      "image.name": "127.0.0.1:5000/runx-test/t1/req-1",
    });
    expect(meta.digest).toBe(VALID_DIGEST);
    expect(meta.media_type).toBe("application/vnd.oci.image.index.v1+json");
    expect(meta.config_digest).toBe(`sha256:${"b".repeat(64)}`);
    // bare digest form without descriptor keeps media type unknown (verify step supplies it)
    const bare = parseBackendMetadata({ "containerimage.digest": VALID_DIGEST });
    expect(bare.digest).toBe(VALID_DIGEST);
    expect(bare.media_type).toBeNull();
  });
});

describe("RT002-N2 config-ID-only / tag-only / short digest metadata rejected", () => {
  it("RT002-N2: each invalid form is a typed rejection, never a success result", () => {
    // config image ID only — never the manifest digest
    expect(() =>
      parseBackendMetadata({ "containerimage.config.digest": `sha256:${"b".repeat(64)}` }),
    ).toThrow(MetadataRejection);
    // mutable tag only
    expect(() => parseBackendMetadata({ "image.name": "repo:latest" })).toThrow(MetadataRejection);
    expect(() => parseBackendMetadata({ "containerimage.digest": "latest" })).toThrow(MetadataRejection);
    // short / incomplete digest
    expect(() => parseBackendMetadata({ "containerimage.digest": "sha256:abc123" })).toThrow(
      MetadataRejection,
    );
    // bare 64-hex without the sha256: prefix (config-ID lexical form)
    expect(() => parseBackendMetadata({ "containerimage.digest": "a".repeat(64) })).toThrow(
      MetadataRejection,
    );
    // descriptor with a config media type cannot kind a manifest digest
    expect(() =>
      parseBackendMetadata({
        "containerimage.descriptor": {
          mediaType: "application/vnd.oci.image.config.v1+json",
          digest: VALID_DIGEST,
        },
      }),
    ).toThrow(MetadataRejection);
    // garbage input
    expect(() => parseBackendMetadata(null)).toThrow(MetadataRejection);
    expect(() => parseBackendMetadata("not json object")).toThrow(MetadataRejection);
  });
});

describe("RT002-N3 staging validator rejects unsafe archives", () => {
  const quotas = { max_context_bytes: 1024, max_context_members: 8 };

  async function expectRejection(members: Parameters<typeof buildTar>[0], pattern: RegExp): Promise<string> {
    const dir = await newStaging();
    const context = join(dir, "context");
    const error = await extractContextTar(buildTar(members), context, quotas).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StagingRejection);
    expect((error as Error).message).toMatch(pattern);
    // no extracted bytes survive rejection
    const leftover = await readdir(dir).catch(() => [] as string[]);
    expect(leftover.filter((n) => n !== "context")).toEqual([]);
    const contextLeftover = await readdir(context).catch(() => [] as string[]);
    expect(contextLeftover).toEqual([]);
    return (error as Error).message;
  }

  it("RT002-N3: parent-traversal member rejected", async () => {
    await expectRejection([{ name: "../evil.txt", data: textBytes("x") }], /traversal|\.\./i);
    await expectRejection([{ name: "a/../../evil.txt", data: textBytes("x") }], /traversal|\.\./i);
  });

  it("RT002-N3: absolute member rejected", async () => {
    await expectRejection([{ name: "/abs.txt", data: textBytes("x") }], /absolute/i);
    await expectRejection([{ name: "C:/evil.txt", data: textBytes("x") }], /absolute|drive/i);
  });

  it("RT002-N3: duplicate members rejected", async () => {
    await expectRejection(
      [
        { name: "dup.txt", data: textBytes("1") },
        { name: "dup.txt", data: textBytes("2") },
      ],
      /duplicate/i,
    );
  });

  it("RT002-N3: write through a symlink ancestor rejected", async () => {
    await expectRejection(
      [
        { name: "link", type: "symlink", linkname: "sub" },
        { name: "link/evil.txt", data: textBytes("x") },
      ],
      /symlink/i,
    );
  });

  it("RT002-N3: special members rejected (char device, fifo, hardlink)", async () => {
    await expectRejection([{ name: "dev0", type: "char" }], /special|device|type/i);
    await expectRejection([{ name: "pipe0", type: "fifo" }], /special|fifo|type/i);
    await expectRejection(
      [{ name: "hard.txt", type: "hardlink", linkname: "keep.txt" }],
      /special|link|type/i,
    );
  });

  it("RT002-N3: size and count quotas enforced", async () => {
    await expectRejection(
      [{ name: "big.bin", data: new Uint8Array(2048) }],
      /quota|bytes|size/i,
    );
    await expectRejection(
      Array.from({ length: 9 }, (_, i) => ({ name: `f${i}.txt`, data: textBytes("x") })),
      /quota|count|members/i,
    );
  });

  it("RT002-N3: Dockerfile missing or a directory is rejected", async () => {
    const dir = await newStaging();
    const context = join(dir, "context");
    // valid archive without a Dockerfile
    await extractContextTar(buildTar([{ name: "keep.txt", data: textBytes("k") }]), context, quotas);
    await expect(resolveDockerfilePath(context, "Dockerfile")).rejects.toThrow(StagingRejection);
    // Dockerfile as directory
    const dir2 = await newStaging();
    const context2 = join(dir2, "context");
    await extractContextTar(buildTar([{ name: "Dockerfile", type: "dir" }]), context2, quotas);
    await expect(resolveDockerfilePath(context2, "Dockerfile")).rejects.toThrow(/regular file/i);
  });

  // R4 repair: escaping symlink targets are rejected in the validation pass,
  // before anything touches disk — these oracles run on every host.
  it("RT002-N3: Dockerfile symlinked out (absolute target) rejected at extraction", async () => {
    await expectRejection(
      [{ name: "Dockerfile", type: "symlink", linkname: "/etc/passwd" }],
      /absolute|target/i,
    );
  });

  it("RT002-N3: non-Dockerfile escaping symlink rejected (absolute and ../ variants)", async () => {
    // absolute target on an ordinary member
    await expectRejection(
      [{ name: "link", type: "symlink", linkname: "/etc/passwd" }],
      /absolute|target/i,
    );
    // drive-prefixed target
    await expectRejection(
      [{ name: "link", type: "symlink", linkname: "C:\\Windows\\system32" }],
      /absolute|target|drive/i,
    );
    // ../ escape from the archive root
    await expectRejection(
      [{ name: "link", type: "symlink", linkname: "../outside" }],
      /escapes|staging root/i,
    );
    // ../ escape from a nested member (one level up is fine, two escapes)
    await expectRejection(
      [
        { name: "sub/keep.txt", data: textBytes("k") },
        { name: "sub/link", type: "symlink", linkname: "../../etc/passwd" },
      ],
      /escapes|staging root/i,
    );
  });

  // symlink fixture extraction needs host symlink support (Windows without
  // Developer Mode cannot create symlinks); the escaping-target and
  // symlink-ancestor rejections above run everywhere because they are
  // rejected in the validation pass.
  it.skipIf(!SYMLINK_OK)("RT002-N3: Dockerfile through an in-staging symlink is rejected (no link followed)", async () => {
    const dir3 = await newStaging();
    const context3 = join(dir3, "context");
    await extractContextTar(
      buildTar([
        { name: "keep.txt", data: textBytes("keep") },
        { name: "Dockerfile", type: "symlink", linkname: "keep.txt" },
      ]),
      context3,
      quotas,
    );
    await expect(resolveDockerfilePath(context3, "Dockerfile")).rejects.toThrow(/symlink/i);
  });

  it.skipIf(!SYMLINK_OK)("RT002-N3: in-staging symlink target is allowed and its realpath stays inside staging", async () => {
    const dir4 = await newStaging();
    const context4 = join(dir4, "context");
    await extractContextTar(
      buildTar([
        { name: "sub", type: "dir" },
        { name: "sub/keep.txt", data: textBytes("keep") },
        { name: "link", type: "symlink", linkname: "sub/keep.txt" },
        { name: "sub/rel-link", type: "symlink", linkname: "../sub/keep.txt" },
      ]),
      context4,
      quotas,
    );
    const rootReal = realpathSync(context4);
    expect(realpathSync(join(context4, "link")).startsWith(rootReal)).toBe(true);
    expect(realpathSync(join(context4, "sub", "rel-link")).startsWith(rootReal)).toBe(true);
  });

  it("RT002-N3: trusted archive with pax long path extracts and Dockerfile resolves", async () => {
    const dir = await newStaging();
    const context = join(dir, "context");
    const longName = `nested/${"segment-".repeat(15)}leaf.txt`;
    await extractContextTar(
      buildTar([
        { name: "Dockerfile", data: textBytes(DOCKERFILE) },
        { name: ".dockerignore", data: textBytes("sentinel.txt\n") },
        { name: longName, data: textBytes("deep") },
      ]),
      context,
      quotas,
    );
    const dockerfile = await resolveDockerfilePath(context, "Dockerfile");
    expect(dockerfile).toBe(join(context, "Dockerfile"));
    expect(await readFile(join(context, longName), "utf8")).toBe("deep");
    // .dockerignore is passed through untouched as an ordinary member
    expect(await readFile(join(context, ".dockerignore"), "utf8")).toBe("sentinel.txt\n");
  });
});

describe("RT002-N4 secret ref with unsupported capability rejected pre-invoke", () => {
  it("RT002-N4: secret-bearing request fails closed before staging fetch or backend invocation", async () => {
    const storage = new FakeStorage();
    storage.objects.set("mem://ctx/1", trustedContextTar());
    const runner = new FakeRunner(() => ({ code: 0 }));
    const fetchFn = fakeRegistryFetch({});
    // the OPERATOR-CONFIGURED capability lacks secret-reference support; the
    // caller passes the same (bound) descriptor (R1 repair)
    const noSecretsCapability: BuildBackendCapability = { ...CAPABILITY, secret_references: false };
    const adapter = createBuildAdapter({
      config: makeConfig({ capability: noSecretsCapability }) as never,
      storage,
      runner,
      fetchFn,
    });
    const result = await adapter.execute(makeRequest(), noSecretsCapability);
    expect(result.kind).toBe("FAILED");
    if (result.kind === "FAILED") expect(result.error_class).toBe("ADMISSION_REJECTED");
    expect(storage.getCalls).toBe(0);
    expect(runner.calls).toHaveLength(0);
    // unsupported platform likewise rejected pre-invoke (adapter whose bound
    // descriptor supports only linux/amd64)
    const adapter2 = createBuildAdapter({
      config: makeConfig() as never,
      storage,
      runner,
      fetchFn,
    });
    const result2 = await adapter2.execute(makeRequest({ platform: "linux/arm64", secrets: [] }), CAPABILITY);
    expect(result2.kind).toBe("FAILED");
    if (result2.kind === "FAILED") expect(result2.error_class).toBe("ADMISSION_REJECTED");
    expect(storage.getCalls).toBe(0);
  });
});

describe("RT002-N8 caller-supplied capability mismatch rejected pre-invoke (R1 repair)", () => {
  it("RT002-N8: any structural difference from the operator-configured descriptor fails closed with zero backend invocations", async () => {
    const storage = new FakeStorage();
    storage.objects.set("mem://ctx/1", trustedContextTar());
    const runner = new FakeRunner(() => ({ code: 0 }));
    const fetchFn = fakeRegistryFetch({});
    const adapter = createBuildAdapter({
      config: makeConfig() as never,
      storage,
      runner,
      fetchFn,
    });
    const mismatches: { label: string; capability: unknown }[] = [
      // a WIDER platform set is still a mismatch — the check is a binding,
      // not an admission weakening
      { label: "different supported platforms", capability: { ...CAPABILITY, supported_platforms: ["linux/amd64", "linux/arm64"] } },
      { label: "different secret support", capability: { ...CAPABILITY, secret_references: false } },
      { label: "different backend identity (namespace)", capability: { ...CAPABILITY, backend_id: "other-backend" } },
      { label: "different frontend", capability: { ...CAPABILITY, frontend: "dockerfile.v0" } },
      { label: "not a capability descriptor", capability: "buildx" },
    ];
    for (const { label, capability } of mismatches) {
      const result = await adapter.execute(makeRequest(), capability as never);
      expect(result.kind, label).toBe("FAILED");
      if (result.kind === "FAILED") expect(result.error_class, label).toBe("CAPABILITY_MISMATCH");
    }
    expect(storage.getCalls).toBe(0);
    expect(runner.calls).toHaveLength(0);
    // registry namespace/credential source exist only in operator config —
    // the caller descriptor has no field that could substitute them
    expect("namespace" in CAPABILITY).toBe(false);
    // an equal descriptor (fresh object, same values) binds and proceeds past
    // admission — it reaches context-hash verification, not CAPABILITY_MISMATCH
    const rebound = await adapter.execute(makeRequest(), BuildBackendCapabilitySchema.parse({ ...CAPABILITY }));
    expect(rebound.kind).toBe("FAILED");
    if (rebound.kind === "FAILED") expect(rebound.error_class).toBe("CONTEXT_HASH_MISMATCH");
  });
});

describe("RT002-N9 pre-invocation probe gates BuildKit; post-invocation push failure stays ambiguous (R2 repair, B3)", () => {
  const PUSH_PHASE_FAILURE = [
    "#17 exporting to image",
    "#17 pushing layers 1.2s",
    "#18 pushing manifest for 127.0.0.1:5000/runx-test/t1/req-1:latest",
    '#18 ERROR: failed to push 127.0.0.1:5000/runx-test/t1/req-1: unexpected status: 500 Internal Server Error',
    "",
  ].join("\n");

  async function runPushOutcome(opts: { stderr?: string; buildCode?: number; probeReachable: boolean }) {
    const storage = new FakeStorage();
    const tar = trustedContextTar();
    storage.objects.set("mem://ctx/1", tar);
    let buildInvocations = 0;
    const runner = new FakeRunner((argv) => {
      if (argv[1] === "build") {
        buildInvocations += 1;
        return { code: opts.buildCode ?? 1, stdout: "", stderr: opts.stderr ?? "" };
      }
      return { code: 0, stdout: "" };
    });
    const fetchFn: RegistryFetch = opts.probeReachable
      ? fakeRegistryFetch({})
      : async () => {
          throw new Error("connect ECONNREFUSED 127.0.0.1:5000");
        };
    const logDir = await newStaging();
    const adapter = createBuildAdapter({
      config: makeConfig({ log_dir: logDir }) as never,
      storage,
      runner,
      fetchFn,
    });
    const request = makeRequest({
      secrets: [],
      source: {
        source_id: "src-1",
        tenant: "t1",
        context_ref: "mem://ctx/1",
        context_hash: sha256HexBytes(tar),
        dockerfile_path: "Dockerfile",
        uploaded_by: "tester",
      },
    });
    const result = await adapter.execute(request, CAPABILITY);
    return { result, buildInvocations, runner };
  }

  it("RT002-N9(a): a failed pre-invocation probe returns a typed failure BEFORE BuildKit — zero backend invocations", async () => {
    const { result, buildInvocations, runner } = await runPushOutcome({
      stderr: PUSH_PHASE_FAILURE,
      probeReachable: false,
    });
    expect(result.kind).toBe("FAILED");
    if (result.kind === "FAILED") expect(result.error_class).toBe("PUSH_FAILED");
    // no buildx build — and no identity-capture process either: the probe
    // gates before ANY backend process starts
    expect(buildInvocations).toBe(0);
    expect(runner.calls).toHaveLength(0);
    // the per-operation log records that no backend invocation occurred
    if (result.kind !== "FAILED" || result.log_ref == null) throw new Error("expected FAILED with a log_ref");
    const log = await readFile(result.log_ref, "utf8");
    expect(log).toContain("no backend invocation");
    expect(log).not.toContain("$ docker");
  });

  it("RT002-N9(b): probe OK, then the registry fails during push with a non-zero exit → PUBLICATION_AMBIGUOUS, not FAILED", async () => {
    const { result, buildInvocations } = await runPushOutcome({
      stderr: PUSH_PHASE_FAILURE,
      probeReachable: true,
    });
    expect(result.kind).toBe("PUBLICATION_AMBIGUOUS");
    if (result.kind === "FAILED") throw new Error("push-phase failure after invocation must never be terminal FAILED");
    expect(buildInvocations).toBe(1); // never silently retried as a fresh build
  });

  it("RT002-N9(c): a failed probe with push-time registry reachability is impossible by construction — (a) stops first", async () => {
    // the fake backend WOULD have succeeded (registry reachable at push
    // time), but the failed pre-invocation probe stops the operation before
    // BuildKit is ever invoked — no code path combines a failed probe with a
    // build invocation
    const { result, buildInvocations, runner } = await runPushOutcome({
      buildCode: 0,
      probeReachable: false,
    });
    expect(result.kind).toBe("FAILED");
    if (result.kind === "FAILED") expect(result.error_class).toBe("PUSH_FAILED");
    expect(buildInvocations).toBe(0);
    expect(runner.calls).toHaveLength(0);
  });

  it("RT002-N9: build failure recorded before any push step started is FAILED/BUILD_FAILED", async () => {
    const { result } = await runPushOutcome({
      stderr: "#12 [5/5] COPY absent.txt /absent.txt\n#12 ERROR: failed to calculate checksum of ref: /absent.txt: not found\n",
      probeReachable: true,
    });
    expect(result.kind).toBe("FAILED");
    if (result.kind === "FAILED") expect(result.error_class).toBe("BUILD_FAILED");
  });

  it("RT002-N9: transport-signature error alone never asserts 'before publication'", async () => {
    // a dial/timeout signature with no push-phase marker cannot prove the
    // publication state from string matching — it must stay ambiguous once
    // BuildKit has been invoked
    const { result } = await runPushOutcome({
      stderr: "#5 [1/5] FROM docker.io/library/alpine\n#5 ERROR: failed to do request: dial tcp 10.0.0.1:443: i/o timeout\n",
      probeReachable: true,
    });
    expect(result.kind).toBe("PUBLICATION_AMBIGUOUS");
  });
});

describe("RT002-P5 registry credentials by reference (R3 repair)", () => {
  it("RT002-P5: verification succeeds with the referenced credential and fails closed without it; values never in result/log/env", async () => {
    const user = "rt002";
    const password = "s3cr3t-registry-pass";
    const authBlob = Buffer.from(`${user}:${password}`).toString("base64");
    const expectedAuth = `Basic ${authBlob}`;
    const server = createServer((req, res) => {
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="rt002-test"' });
        res.end("unauthorized");
        return;
      }
      if (req.url === "/v2/") {
        res.writeHead(200);
        res.end("{}");
        return;
      }
      res.writeHead(200, {
        "content-type": "application/vnd.oci.image.index.v1+json",
        "docker-content-digest": VALID_DIGEST,
      });
      res.end(
        JSON.stringify({
          schemaVersion: 2,
          manifests: [
            { digest: `sha256:${"c".repeat(64)}`, platform: { os: "linux", architecture: "amd64" } },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address != null ? address.port : 0;
    const endpoint = `http://127.0.0.1:${port}`;
    try {
      // the referenced docker config.json — credential values live ONLY here
      const credDir = await newStaging();
      const credPath = join(credDir, "config.json");
      await writeFile(credPath, JSON.stringify({ auths: { [`127.0.0.1:${port}`]: { auth: authBlob } } }));

      const tar = trustedContextTar();
      const request = makeRequest({
        secrets: [],
        source: {
          source_id: "src-1",
          tenant: "t1",
          context_ref: "mem://ctx/1",
          context_hash: sha256HexBytes(tar),
          dockerfile_path: "Dockerfile",
          uploaded_by: "tester",
        },
      });
      let seenDockerConfig: string | null | undefined;
      let seenEnvJson = "";
      const makeRunner = (storage: FakeStorage) => {
        storage.objects.set("mem://ctx/1", tar);
        const runner = new FakeRunner((argv) =>
          argv[1] === "build" ? { code: 0, stdout: "BUILD OK\n" } : { code: 0, stdout: "" },
        );
        const origRun = runner.run.bind(runner);
        runner.run = async (
          file: string,
          argv: readonly string[],
          opts: { timeout_ms: number; env?: Record<string, string> },
        ) => {
          const res = await origRun(file, argv, opts);
          if (argv[1] === "build") {
            seenDockerConfig = opts.env?.DOCKER_CONFIG;
            seenEnvJson = JSON.stringify(opts.env ?? {});
            const metaPath = argv[argv.indexOf("--metadata-file") + 1] as string;
            await writeFile(
              metaPath,
              JSON.stringify({
                "containerimage.descriptor": {
                  mediaType: "application/vnd.oci.image.index.v1+json",
                  digest: VALID_DIGEST,
                },
                "containerimage.digest": VALID_DIGEST,
              }),
            );
          }
          return res;
        };
        return runner;
      };
      const logDir = await newStaging();

      // (a) with the credential reference → SUCCEEDED_PUBLISHED
      const storageA = new FakeStorage();
      const withCred = createBuildAdapter({
        config: makeConfig({
          registry: { endpoint, namespace: "runx-test", credentials_ref: credPath },
          log_dir: logDir,
        }) as never,
        storage: storageA,
        runner: makeRunner(storageA),
      });
      const ok = await withCred.execute(request, CAPABILITY);
      expect(ok.kind).toBe("SUCCEEDED_PUBLISHED");
      // buildx receives the reference via DOCKER_CONFIG (a path), never argv;
      // no credential value in argv, env, result or the persisted log
      expect(seenDockerConfig).toBe(credDir);
      expect(seenEnvJson).not.toContain(password);
      expect(seenEnvJson).not.toContain(authBlob);
      const serialized = JSON.stringify(ok);
      expect(serialized).not.toContain(password);
      expect(serialized).not.toContain(authBlob);
      if (ok.kind !== "SUCCEEDED_PUBLISHED") throw new Error("expected success");
      const persisted = await readFile(ok.log_ref, "utf8");
      expect(persisted).not.toContain(password);
      expect(persisted).not.toContain(authBlob);
      expect(persisted).not.toContain(expectedAuth);

      // (b) without the reference → fails closed: the auth-required registry
      // rejects verification, so the outcome is never success
      const storageB = new FakeStorage();
      const anonymous = createBuildAdapter({
        config: makeConfig({ registry: { endpoint, namespace: "runx-test" }, log_dir: logDir }) as never,
        storage: storageB,
        runner: makeRunner(storageB),
      });
      const noCred = await anonymous.execute(request, CAPABILITY);
      expect(noCred.kind).toBe("PUBLICATION_AMBIGUOUS");

      // (c) an unresolvable configured reference is a typed pre-invocation
      // rejection — zero backend invocations, never a workaround
      const storageC = new FakeStorage();
      const runnerC = makeRunner(storageC);
      const broken = createBuildAdapter({
        config: makeConfig({
          registry: { endpoint, namespace: "runx-test", credentials_ref: join(credDir, "absent.json") },
          log_dir: logDir,
        }) as never,
        storage: storageC,
        runner: runnerC,
      });
      const missing = await broken.execute(request, CAPABILITY);
      expect(missing.kind).toBe("FAILED");
      if (missing.kind === "FAILED") expect(missing.error_class).toBe("CREDENTIALS_UNAVAILABLE");
      expect(runnerC.calls.filter((c) => c.argv[1] === "build")).toHaveLength(0);
      expect(storageC.getCalls).toBe(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("RT002-N5 sanitized log contains no configured secret/credential value", () => {
  it("RT002-N5: redaction removes configured values/URLs and secret-shaped assignments; argv and result carry none", () => {
    const secretValue = "s3cr3t-value-123";
    const credUrl = "https://user:hunter2@registry.internal/";
    const raw = [
      `pulling from ${credUrl} done`,
      "AWS_SECRET_ACCESS_KEY=abcd1234zz exported",
      `token=${secretValue} inline`,
      "ordinary log line",
    ].join("\n");
    const out = redactLogText(raw, [secretValue, credUrl]);
    expect(out).not.toContain(secretValue);
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("abcd1234zz");
    expect(out).not.toContain(credUrl);
    expect(out).toContain("[redacted]");
    // argv carries secret references only, never values
    const argv = buildBuildxArgv(makeRequest(), makeConfig({ redact_values: [secretValue] }) as never, {
      context_dir: "/staging/context",
      dockerfile_abs: "/staging/context/Dockerfile",
      metadata_file: "/staging/metadata.json",
    });
    expect(argv.join(" ")).not.toContain(secretValue);
    expect(argv.join(" ")).toContain("id=npmrc,src=/operator/secrets/npmrc");
  });

  it("RT002-N5: backend output carrying a configured secret is redacted before the log ref and result", async () => {
    const secretValue = "s3cr3t-value-123";
    const storage = new FakeStorage();
    const tar = trustedContextTar();
    storage.objects.set("mem://ctx/1", tar);
    const runner = new FakeRunner((argv) => {
      if (argv[1] === "build") {
        return { code: 1, stderr: `#12 ERROR: auth failed for ${secretValue}\n`, stdout: "" };
      }
      return { code: 0, stdout: "" };
    });
    const logDir = await newStaging();
    const adapter = createBuildAdapter({
      config: makeConfig({ redact_values: [secretValue], log_dir: logDir }) as never,
      storage,
      runner,
      fetchFn: fakeRegistryFetch({}),
    });
    const request = makeRequest({
      secrets: [],
      source: {
        source_id: "src-1",
        tenant: "t1",
        context_ref: "mem://ctx/1",
        context_hash: sha256HexBytes(tar),
        dockerfile_path: "Dockerfile",
        uploaded_by: "tester",
      },
    });
    const result = await adapter.execute(request, CAPABILITY);
    expect(result.kind).toBe("FAILED");
    if (result.kind !== "FAILED") throw new Error("expected FAILED");
    expect(result.message).not.toContain(secretValue);
    expect(result.log_ref).not.toBeNull();
    const persisted = await readFile(result.log_ref as string, "utf8");
    expect(persisted).not.toContain(secretValue);
    expect(persisted).toContain("[redacted]");
  });
});

// ---------------------------------------------------------------------------
// Supporting failure-matrix tests (non-oracle): hash verification, context
// availability, request validation, and the fake-runner happy path.
// ---------------------------------------------------------------------------

function sha256HexBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("supporting: context ingestion and outcome mapping", () => {
  it("context hash mismatch is a typed rejection before extraction; backend never invoked", async () => {
    const storage = new FakeStorage();
    storage.objects.set("mem://ctx/1", trustedContextTar());
    const runner = new FakeRunner(() => ({ code: 0 }));
    const adapter = createBuildAdapter({
      config: makeConfig() as never,
      storage,
      runner,
      fetchFn: fakeRegistryFetch({}),
    });
    // context_hash stays "000…" while the object hashes differently
    const result = await adapter.execute(makeRequest({ secrets: [] }), CAPABILITY);
    expect(result.kind).toBe("FAILED");
    if (result.kind === "FAILED") expect(result.error_class).toBe("CONTEXT_HASH_MISMATCH");
    expect(runner.calls).toHaveLength(0);
    expect(storage.getCalls).toBe(1);
  });

  it("missing context object is a typed rejection", async () => {
    const storage = new FakeStorage();
    const adapter = createBuildAdapter({
      config: makeConfig() as never,
      storage,
      runner: new FakeRunner(() => ({ code: 0 })),
      fetchFn: fakeRegistryFetch({}),
    });
    const result = await adapter.execute(makeRequest({ secrets: [] }), CAPABILITY);
    expect(result.kind).toBe("FAILED");
    if (result.kind === "FAILED") expect(result.error_class).toBe("CONTEXT_UNAVAILABLE");
  });

  it("malformed request is a typed rejection with no staging write or invocation", async () => {
    const storage = new FakeStorage();
    const runner = new FakeRunner(() => ({ code: 0 }));
    const adapter = createBuildAdapter({
      config: makeConfig() as never,
      storage,
      runner,
      fetchFn: fakeRegistryFetch({}),
    });
    const result = await adapter.execute({ not: "a request" }, CAPABILITY);
    expect(result.kind).toBe("FAILED");
    if (result.kind === "FAILED") expect(result.error_class).toBe("INVALID_REQUEST");
    expect(runner.calls).toHaveLength(0);
    expect(storage.getCalls).toBe(0);
  });

  it("fake-runner happy path: SUCCEEDED_PUBLISHED with parsed result, fingerprint and staging cleanup", async () => {
    const storage = new FakeStorage();
    const tar = trustedContextTar();
    storage.objects.set("mem://ctx/1", tar);
    const runner = new FakeRunner((argv) =>
      argv[1] === "build" ? { code: 0, stdout: "BUILD OK\n" } : { code: 0, stdout: "" },
    );
    // write the metadata file the way buildx would
    const origRun = runner.run.bind(runner);
    runner.run = async (file: string, argv: readonly string[], opts: { timeout_ms: number }) => {
      const res = await origRun(file, argv, opts);
      if (argv[1] === "build") {
        const metaPath = argv[argv.indexOf("--metadata-file") + 1] as string;
        await writeFile(
          metaPath,
          JSON.stringify({
            "containerimage.descriptor": { mediaType: "application/vnd.oci.image.index.v1+json", digest: VALID_DIGEST },
            "containerimage.digest": VALID_DIGEST,
          }),
        );
      }
      return res;
    };
    const indexBody = {
      schemaVersion: 2,
      manifests: [
        { digest: `sha256:${"c".repeat(64)}`, platform: { os: "linux", architecture: "amd64" } },
      ],
    };
    const stagingRoot = await newStaging();
    const logDir = await newStaging();
    const adapter = createBuildAdapter({
      config: makeConfig({ staging_root: stagingRoot, log_dir: logDir }) as never,
      storage,
      runner,
      fetchFn: fakeRegistryFetch(indexBody),
    });
    const request = makeRequest({
      secrets: [],
      target: null,
      args: {},
      source: {
        source_id: "src-1",
        tenant: "t1",
        context_ref: "mem://ctx/1",
        context_hash: sha256HexBytes(tar),
        dockerfile_path: "Dockerfile",
        uploaded_by: "tester",
      },
    });
    const result = await adapter.execute(request, CAPABILITY);
    expect(result.kind).toBe("SUCCEEDED_PUBLISHED");
    if (result.kind !== "SUCCEEDED_PUBLISHED") throw new Error("expected success");
    expect(result.manifest_digest).toBe(VALID_DIGEST);
    expect(result.manifest_media_type).toBe("application/vnd.oci.image.index.v1+json");
    expect(result.repository).toBe(opRepositoryName(makeConfig() as never, "t1", "req-1"));
    expect(BuildOperationResultSchema.safeParse(result.result).success).toBe(true);
    expect(result.result.publication).toEqual({ complete: true, platform_verified: true });
    expect(result.input_fingerprint).toBe(
      buildInputFingerprint({
        context_hash: sha256HexBytes(tar),
        dockerfile_path: "Dockerfile",
        target: null,
        args: {},
        platform: "linux/amd64",
        backend_id: CAPABILITY.backend_id,
        frontend: CAPABILITY.frontend,
      }),
    );
    // staging removed on success (RT002-F3 unit side)
    const leftovers = (await readdir(stagingRoot)).filter((n) => n.startsWith("runx-rt002-"));
    expect(leftovers).toEqual([]);
    // module version pinned
    expect(BUILD_ADAPTER_MODULE_VERSION).toBe("0.4.0-rt002-r2");
  });
});

describe("supporting: staging lifecycle helpers", () => {
  it("createStaging/removeStaging create a private per-op dir and remove it", async () => {
    const root = await newStaging();
    const staging = await createStaging(root);
    expect(staging.startsWith(join(root, "runx-rt002-"))).toBe(true);
    expect(await readdir(staging)).toContain("context");
    await writeFile(join(stagingContextDir(staging), "x.txt"), "x");
    await removeStaging(staging);
    await expect(readdir(staging)).rejects.toThrow();
  });

  it("verifyContextHash accepts bare hex and sha256:-prefixed forms, rejects mismatch", () => {
    const bytes = textBytes("hello");
    const hex = sha256HexBytes(bytes);
    expect(verifyContextHash(bytes, hex)).toBe(true);
    expect(verifyContextHash(bytes, `sha256:${hex}`)).toBe(true);
    expect(verifyContextHash(bytes, "0".repeat(64))).toBe(false);
  });

  it("fixture tar writer round-trips a trusted context directory", async () => {
    const tar = await tarFromFixtureDir(fileURLToPath(new URL("./fixtures/rt002/contexts/ok", import.meta.url)));
    expect(tar.length % 512).toBe(0);
  });
});
