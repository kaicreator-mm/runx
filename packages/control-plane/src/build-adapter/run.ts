/**
 * RT002 run boundary — process invocation and outcome mapping.
 *
 * One `execute` performs: request validation → RT001 admission (fail-closed
 * secrets, platform) → context fetch + hash verification → contained staging
 * extraction → in-run backend identity capture → pure-argv buildx invocation
 * → metadata parsing → independent manifest-by-digest verification. Staging
 * is removed on every outcome (RT002-F3). Publication that is not positively
 * verified is PUBLICATION_AMBIGUOUS — never success, never silently retried
 * (RT002-K5). The adapter never returns READY semantics and persists nothing
 * but the sanitized per-operation log file.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BuildOperationResultSchema,
  BuildRequestSchema,
  admitBuildRequest,
  buildInputFingerprint,
  sanitizeErrorText,
} from "@ecf/contracts";
import type {
  BuildBackendCapability,
  BuildOperationResult,
  BuildRequest,
  ManifestDigest,
  ManifestMediaType,
  StorageBackend,
} from "@ecf/contracts";
import { buildBuildxArgv, opRepositoryName } from "./argv.ts";
import type { BuildAdapterConfig } from "./config.ts";
import { captureBackendIdentity } from "./identity.ts";
import type { BackendIdentity } from "./identity.ts";
import { parseBackendMetadata } from "./metadata.ts";
import { redactLogText } from "./sanitize.ts";
import {
  StagingRejection,
  createStaging,
  extractContextTar,
  removeStaging,
  resolveDockerfilePath,
  stagingContextDir,
  verifyContextHash,
} from "./staging.ts";
import { verifyPublishedManifest } from "./verify.ts";
import type { RegistryFetch } from "./verify.ts";

// ---------------------------------------------------------------------------
// Process boundary (injected; execFile array argv — no shell string)
// ---------------------------------------------------------------------------

export interface ProcessRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  spawn_error: string | null;
}

export interface ProcessRunner {
  run(file: string, argv: readonly string[], opts: { timeout_ms: number }): Promise<ProcessRunResult>;
}

export function execFileRunner(): ProcessRunner {
  return {
    run: (file, argv, opts) =>
      new Promise((resolve) => {
        execFile(
          file,
          [...argv],
          { timeout: opts.timeout_ms, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
          (error, stdout, stderr) => {
            if (error == null) {
              resolve({ code: 0, stdout, stderr, timed_out: false, spawn_error: null });
              return;
            }
            const err = error as NodeJS.ErrnoException & { killed?: boolean };
            if (typeof err.code === "number") {
              resolve({ code: err.code, stdout, stderr, timed_out: err.killed === true, spawn_error: null });
            } else {
              resolve({
                code: null,
                stdout,
                stderr,
                timed_out: err.killed === true,
                spawn_error: sanitizeErrorText(err.message),
              });
            }
          },
        );
      }),
  };
}

// ---------------------------------------------------------------------------
// Result vocabulary (maps onto the RT001 shapes; READY is RT003's, never here)
// ---------------------------------------------------------------------------

export const BUILD_ADAPTER_ERROR_CLASSES = [
  "INVALID_REQUEST",
  "ADMISSION_REJECTED",
  "CAPABILITY_UNSUPPORTED",
  "CONTEXT_UNAVAILABLE",
  "CONTEXT_HASH_MISMATCH",
  "UNSAFE_CONTEXT",
  "DOCKERFILE_PATH_UNSAFE",
  "BACKEND_UNREACHABLE",
  "BUILD_FAILED",
  "PUSH_FAILED",
  "ADAPTER_ERROR",
] as const;
export type BuildAdapterErrorClass = (typeof BUILD_ADAPTER_ERROR_CLASSES)[number];

export interface BuildSucceededPublished {
  kind: "SUCCEEDED_PUBLISHED";
  repository: string;
  manifest_digest: ManifestDigest;
  manifest_media_type: ManifestMediaType;
  platform: string;
  backend_identity: BackendIdentity;
  provenance_ref: string | null;
  log_ref: string;
  input_fingerprint: string;
  /** RT001 BuildOperationResult-shaped success descriptor (schema-parsed). */
  result: BuildOperationResult;
}

export interface BuildFailed {
  kind: "FAILED";
  error_class: BuildAdapterErrorClass;
  /** Sanitized safe failure fact — never secret-bearing. */
  message: string;
  log_ref: string | null;
}

export interface BuildPublicationAmbiguous {
  kind: "PUBLICATION_AMBIGUOUS";
  /** What was observed (sanitized); ambiguity is sticky (RT002-K5). */
  observed: string;
  /** Backend-reported manifest digest when known — a typed field, never
   *  routed through the free-text sanitizer (which redacts 64-hex blobs). */
  reported_digest: ManifestDigest | null;
  log_ref: string | null;
}

export type BuildAdapterResult = BuildSucceededPublished | BuildFailed | BuildPublicationAmbiguous;

export interface BuildAdapterDeps {
  config: BuildAdapterConfig;
  storage: StorageBackend;
  runner: ProcessRunner;
  fetchFn: RegistryFetch;
  now: () => Date;
}

// ---------------------------------------------------------------------------
// Outcome classification
// ---------------------------------------------------------------------------

const UNREACHABLE_PATTERN =
  /no builder|builder .* not found|cannot connect to the docker daemon|error during connect|no such host/i;
const PUSH_PATTERN =
  /failed to push|push failed|denied|unauthorized|dial tcp|connection refused|i\/o timeout/i;

function failed(
  errorClass: BuildAdapterErrorClass,
  message: string,
  logRef: string | null = null,
): BuildFailed {
  return { kind: "FAILED", error_class: errorClass, message: sanitizeErrorText(message), log_ref: logRef };
}

function ambiguous(
  observed: string,
  logRef: string | null = null,
  reportedDigest: ManifestDigest | null = null,
): BuildPublicationAmbiguous {
  return {
    kind: "PUBLICATION_AMBIGUOUS",
    observed: sanitizeErrorText(observed, 600),
    reported_digest: reportedDigest,
    log_ref: logRef,
  };
}

async function writeSanitizedLog(config: BuildAdapterConfig, requestId: string, redacted: string): Promise<string> {
  await mkdir(config.log_dir, { recursive: true });
  const path = join(config.log_dir, `${requestId.replace(/[^A-Za-z0-9._-]/g, "-")}.log`);
  await writeFile(path, redacted);
  return path;
}

// ---------------------------------------------------------------------------
// execute
// ---------------------------------------------------------------------------

export async function executeBuild(
  deps: BuildAdapterDeps,
  requestRaw: unknown,
  capability: BuildBackendCapability,
): Promise<BuildAdapterResult> {
  const { config, storage, runner, fetchFn, now } = deps;
  try {
    // 1. typed request validation (smuggled fields are stripped by the schema
    //    and can never reach argv — RT002-N1)
    const parsed = BuildRequestSchema.safeParse(requestRaw);
    if (!parsed.success) {
      return failed("INVALID_REQUEST", `build request rejected: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const request: BuildRequest = parsed.data;

    // 2. RT001 admission: platform support + fail-closed secret references,
    //    before any staging fetch or backend invocation (RT002-N4)
    const admission = admitBuildRequest(capability, request);
    if (!admission.admitted) {
      return failed("ADMISSION_REJECTED", `build request not admitted: ${admission.reason}`);
    }
    for (const secret of request.secrets) {
      if (config.secret_sources[secret.capability_slot] == null) {
        return failed(
          "CAPABILITY_UNSUPPORTED",
          `no configured secret source for capability slot ${secret.capability_slot}`,
        );
      }
    }

    // 3. context fetch by reference, then hash verification before any use
    const contextBytes = await storage.getBytes(request.source.context_ref);
    if (contextBytes == null) {
      return failed("CONTEXT_UNAVAILABLE", `context object not found at ${request.source.context_ref}`);
    }
    if (!verifyContextHash(contextBytes, request.source.context_hash)) {
      return failed("CONTEXT_HASH_MISMATCH", "context object hash does not match the authorized context_hash");
    }
    const contextHash = request.source.context_hash.trim().toLowerCase().replace(/^sha256:/, "");

    // 4. staging lifecycle: fresh private per-op dir, removed on every outcome
    const staging = await createStaging(config.staging_root);
    let logRef: string | null = null;
    try {
      const contextDir = stagingContextDir(staging);
      try {
        await extractContextTar(contextBytes, contextDir, config.quotas);
      } catch (error) {
        if (error instanceof StagingRejection) {
          return failed("UNSAFE_CONTEXT", `unsafe build context rejected: ${error.message}`);
        }
        throw error;
      }
      let dockerfileAbs: string;
      try {
        dockerfileAbs = await resolveDockerfilePath(contextDir, request.source.dockerfile_path);
      } catch (error) {
        if (error instanceof StagingRejection) {
          return failed("DOCKERFILE_PATH_UNSAFE", `dockerfile path rejected: ${error.message}`);
        }
        throw error;
      }

      // 5. in-run backend/frontend identity capture (best-effort, L2 §10 U1)
      const identity = await captureBackendIdentity(runner, config, now);

      // 6. pure allow-listed argv + execFile invocation (no shell)
      const argv = buildBuildxArgv(request, config, {
        context_dir: contextDir,
        dockerfile_abs: dockerfileAbs,
        metadata_file: join(staging, "metadata.json"),
      });
      const run = await runner.run("docker", argv, { timeout_ms: config.timeouts.build_ms });
      logRef = await writeSanitizedLog(
        config,
        request.request_id,
        redactLogText(`$ docker ${argv.join(" ")}\n${run.stdout}\n${run.stderr}`, config.redact_values),
      );

      if (run.spawn_error != null) {
        return failed("BACKEND_UNREACHABLE", `backend invocation failed: ${run.spawn_error}`, logRef);
      }
      if (run.timed_out) {
        return ambiguous(
          `buildx invocation timed out after ${config.timeouts.build_ms} ms; the backend may have started publishing — publication state unknown`,
          logRef,
        );
      }
      if (run.code !== 0) {
        // classify on the tail of the full redacted log: buildx progress
        // output comes first and the decisive ERROR line is at the end
        const logFull = redactLogText(`${run.stdout}\n${run.stderr}`, config.redact_values, 64 * 1024);
        const tail = logFull.slice(-4000);
        if (UNREACHABLE_PATTERN.test(tail)) {
          return failed("BACKEND_UNREACHABLE", `backend unreachable: ${tail}`, logRef);
        }
        if (PUSH_PATTERN.test(tail)) {
          return failed("PUSH_FAILED", `registry push failed before publication: ${tail}`, logRef);
        }
        return failed("BUILD_FAILED", `backend build failed: ${tail}`, logRef);
      }

      // 7. backend metadata: manifest descriptor digest, never the config ID
      let metadata;
      try {
        const raw = await readFile(join(staging, "metadata.json"), "utf8");
        metadata = parseBackendMetadata(JSON.parse(raw));
      } catch (error) {
        return ambiguous(
          `backend reported success but its metadata is missing/invalid: ${
            error instanceof Error ? error.message : String(error)
          }`,
          logRef,
        );
      }

      // 8. independent manifest-by-digest retrieval for the selected platform
      const repository = opRepositoryName(config, request.source.tenant, request.request_id);
      const verification = await verifyPublishedManifest(
        {
          endpoint: config.registry.endpoint,
          repository,
          digest: metadata.digest,
          media_type: metadata.media_type,
          platform: request.platform,
          timeout_ms: config.timeouts.verify_ms,
        },
        fetchFn,
      );
      if (!verification.ok || verification.media_type == null) {
        return ambiguous(
          `push reported (digest ${metadata.digest}) but retrieval/platform verification failed: ${
            verification.reason ?? "unknown"
          }`,
          logRef,
          metadata.digest,
        );
      }

      // 9. positively verified publication — the only success shape
      const result: BuildOperationResult = BuildOperationResultSchema.parse({
        manifest_digest: metadata.digest,
        manifest_media_type: verification.media_type,
        publication: { complete: true, platform_verified: true },
      });
      return {
        kind: "SUCCEEDED_PUBLISHED",
        repository,
        manifest_digest: result.manifest_digest,
        manifest_media_type: result.manifest_media_type,
        platform: request.platform,
        backend_identity: identity,
        provenance_ref:
          config.provenance != null ? `${repository}@${metadata.digest} (buildx --provenance ${config.provenance})` : null,
        log_ref: logRef,
        input_fingerprint: buildInputFingerprint({
          context_hash: contextHash,
          dockerfile_path: request.source.dockerfile_path,
          target: request.target ?? null,
          args: request.args,
          platform: request.platform,
          backend_id: capability.backend_id,
          frontend: capability.frontend,
        }),
        result,
      };
    } finally {
      await removeStaging(staging);
    }
  } catch (error) {
    // fail closed on any unexpected adapter defect, sanitized
    return failed(
      "ADAPTER_ERROR",
      `adapter error: ${error instanceof Error ? error.message : String(error)}`,
      null,
    );
  }
}
