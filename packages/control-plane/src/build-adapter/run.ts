/**
 * RT002 run boundary — process invocation and outcome mapping.
 *
 * One `execute` performs: request validation → RT001 admission (fail-closed
 * secrets, platform) → context fetch + hash verification → contained staging
 * extraction → pre-invocation registry probe gate (a failed probe stops the
 * operation BEFORE BuildKit is invoked — zero backend invocations) → in-run
 * backend identity capture → pure-argv buildx invocation → metadata parsing
 * → independent manifest-by-digest verification. Staging
 * is removed on every outcome (RT002-F3). Publication that is not positively
 * verified is PUBLICATION_AMBIGUOUS — never success, never silently retried
 * (RT002-K5). The adapter never returns READY semantics and persists nothing
 * but the sanitized per-operation log file.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BuildBackendCapabilitySchema,
  BuildOperationResultSchema,
  BuildRequestSchema,
  admitBuildRequest,
  buildInputFingerprint,
  sanitizeErrorText,
  stableStringify,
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
import { dockerConfigEnv, resolveRegistryCredential } from "./credentials.ts";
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
import { probeRegistry, verifyPublishedManifest } from "./verify.ts";
import type { RegistryFetch } from "./verify.ts";
import { qualifyV06NetworkEffect, reobserveV06NetworkEffect } from "../v06-network-effect.ts";
import type { V06NetworkInstallPorts } from "../v06-network-effect.ts";
import type { V06NetworkProfile, V06DependencyAdapterBinding } from "../../../contracts/src/v06-network.ts";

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
  run(
    file: string,
    argv: readonly string[],
    opts: { timeout_ms: number; env?: Record<string, string> },
  ): Promise<ProcessRunResult>;
}

export function execFileRunner(): ProcessRunner {
  return {
    run: (file, argv, opts) =>
      new Promise((resolve) => {
        execFile(
          file,
          [...argv],
          {
            timeout: opts.timeout_ms,
            maxBuffer: 64 * 1024 * 1024,
            windowsHide: true,
            ...(opts.env != null ? { env: opts.env } : {}),
          },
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
  "CAPABILITY_MISMATCH",
  "CAPABILITY_UNSUPPORTED",
  "CREDENTIALS_UNAVAILABLE",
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
  /** v0.6 opt-in; X01 must provide real builder-specific install + readback.
   * Undefined is legacy v0.5.1 ONLY, never qualified v0.6 readiness. */
  v06Network?: {
    profile: V06NetworkProfile;
    binding: V06DependencyAdapterBinding;
    ports: V06NetworkInstallPorts;
  };
}

// ---------------------------------------------------------------------------
// Outcome classification
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Outcome classification (RT002-K5; B3 repair of review R2)
//
// The pre-invocation registry connectivity probe is a GATE, never evidence:
// if it fails, the operation returns a typed failure BEFORE BuildKit is
// invoked — no buildx process starts, so publication is impossible for this
// operation. Once BuildKit HAS been invoked, a non-zero buildx exit is
// PUBLICATION_AMBIGUOUS whenever the push phase may have started; a stale
// pre-invocation probe result is never proof of non-publication
// (time-of-check/time-of-use). The only remaining terminal-failure proof is
// result-bound and contemporaneous: the complete captured log records the
// failure before any push-phase progress marker AND carries no
// push/transport error signature (a maxBuffer-truncated log never reaches
// this path: execFile kills the process and it surfaces as
// timed_out/ambiguous). "Before publication" is NEVER asserted from
// error-string matching alone.
// ---------------------------------------------------------------------------

const UNREACHABLE_PATTERN =
  /no builder|builder .* not found|cannot connect to the docker daemon|error during connect|no such host/i;
/** buildx plain-progress step markers that only appear once the export/push
 *  phase has started (false positives fail toward AMBIGUOUS, which is safe). */
const PUSH_PHASE_PATTERN =
  /exporting to image|exporting manifest|exporting to registry|pushing layers|pushing manifest/i;
/** Push-path transport/auth error signatures: a push-phase failure is possible
 *  but never proven — their presence forbids the "before publication" proof. */
const PUSH_ERROR_PATTERN =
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
  let installedEnforcerId: string | null = null;
  const ownerCurrent = async (): Promise<boolean> => {
    const n = deps.v06Network;
    return n == null || (installedEnforcerId != null &&
      await reobserveV06NetworkEffect(n.profile, n.binding, n.ports, installedEnforcerId));
  };
  try {
    // v0.6 N01 effect entrance: BuildKit builder context is NOT a job netns.
    // The installed gate and independent fresh readback must qualify before
    // context storage access, registry probe, credentials or buildx effects.
    if (deps.v06Network != null) {
      const n = deps.v06Network;
      if (n.profile.network_context !== "buildkit_builder" ||
          (n.binding.ecosystem !== "oci" && n.binding.ecosystem !== "http")) {
        return failed("ADMISSION_REJECTED", "v0.6 builder network context unavailable");
      }
      const v = await qualifyV06NetworkEffect(n.profile, n.binding, n.ports);
      if (v.state !== "QUALIFIED") {
        return failed("ADMISSION_REJECTED", "v0.6 builder network not qualified");
      }
      installedEnforcerId = v.enforcer_id;
    }
    // 1. typed request validation (smuggled fields are stripped by the schema
    //    and can never reach argv — RT002-N1)
    const parsed = BuildRequestSchema.safeParse(requestRaw);
    if (!parsed.success) {
      return failed("INVALID_REQUEST", `build request rejected: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const request: BuildRequest = parsed.data;

    // 1b. R1 repair: the operator-configured capability descriptor is the
    //    ONLY authority for admission, argv and fingerprint. The RT001 port
    //    still carries a caller-supplied descriptor, so it must be
    //    structurally equal to the configured one — any difference fails
    //    closed before any staging fetch or backend invocation. Registry
    //    namespace/credential source are operator config only; no caller
    //    substitution path exists for them.
    const callerCapability = BuildBackendCapabilitySchema.safeParse(capability);
    if (
      !callerCapability.success ||
      stableStringify(callerCapability.data) !== stableStringify(config.capability)
    ) {
      return failed(
        "CAPABILITY_MISMATCH",
        "caller-supplied capability does not equal the operator-configured capability descriptor",
      );
    }

    // 2. RT001 admission against the operator-configured capability:
    //    platform support + fail-closed secret references, before any
    //    staging fetch or backend invocation (RT002-N4)
    const admission = admitBuildRequest(config.capability, request);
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

    // 2b. R3 repair: registry credentials come from operator configuration BY
    //     REFERENCE. An unresolvable configured reference is an operator
    //     config defect — fail closed before any side effect, never work
    //     around it. Values never enter argv/results/logs.
    const resolved = await resolveRegistryCredential(config.registry.credentials_ref, config.registry.endpoint);
    if (resolved.error != null) {
      return failed("CREDENTIALS_UNAVAILABLE", resolved.error);
    }
    const authorization = resolved.credential?.authorization ?? null;
    const credentialRedact = resolved.credential?.redact ?? [];
    const redactValues = [...config.redact_values, ...credentialRedact];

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

      // 5. pre-invocation registry connectivity probe (RT002-K5; B3 repair of
      //    review R2): a GATE, never evidence. A failed probe stops the
      //    operation BEFORE BuildKit is invoked — no buildx process starts,
      //    so publication is impossible for this operation and the failure is
      //    terminal. Once BuildKit has been invoked the probe result is never
      //    consulted again (a stale probe is not proof of non-publication).
      const probe = await probeRegistry(
        config.registry.endpoint,
        authorization,
        config.timeouts.verify_ms,
        fetchFn,
      );
      if (!probe.reachable) {
        logRef = await writeSanitizedLog(
          config,
          request.request_id,
          redactLogText(
            `[${probe.detail}]\n[no backend invocation: the pre-invocation registry probe failed, so BuildKit was never invoked and no buildx process started — publication is impossible for this operation]`,
            redactValues,
          ),
        );
        return failed(
          "PUSH_FAILED",
          `pre-invocation connectivity probe to the configured registry failed; BuildKit was never invoked (zero backend invocations) — publication impossible for this operation (${probe.detail})`,
          logRef,
        );
      }

      // 5b. in-run backend/frontend identity capture (best-effort, L2 §10 U1)
      const identity = await captureBackendIdentity(runner, config, now);

      // 6. pure allow-listed argv + execFile invocation (no shell). Registry
      //    credentials reach buildx via DOCKER_CONFIG (a reference path),
      //    never argv (RT002-K4 repair R3).
      const argv = buildBuildxArgv(request, config, {
        context_dir: contextDir,
        dockerfile_abs: dockerfileAbs,
        metadata_file: join(staging, "metadata.json"),
      });
      const dockerConfig = dockerConfigEnv(config.registry.credentials_ref);
      // Staging, credential resolution and registry probe may outlive a CP
      // Active Lease. Deny BEFORE buildx side effects if the exact trusted
      // installed holder/owner/gate has changed since its first receipt.
      if (!await ownerCurrent()) {
        return failed("ADMISSION_REJECTED", "v0.6 builder owner/network revoked before BuildKit invocation");
      }
      const run = await runner.run("docker", argv, {
        timeout_ms: config.timeouts.build_ms,
        ...(dockerConfig != null ? { env: { ...process.env, DOCKER_CONFIG: dockerConfig } } : {}),
      });
      logRef = await writeSanitizedLog(
        config,
        request.request_id,
        redactLogText(`$ docker ${argv.join(" ")}\n[${probe.detail}]\n${run.stdout}\n${run.stderr}`, redactValues),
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
        // classify on the complete captured log (buildx plain progress):
        // push-phase markers appear once the export/push phase has started;
        // the decisive ERROR line is at the end.
        const logFull = redactLogText(`${run.stdout}\n${run.stderr}`, redactValues, 64 * 1024);
        const tail = logFull.slice(-4000);
        const pushPhaseStarted = PUSH_PHASE_PATTERN.test(logFull);
        const pushErrorPossible = PUSH_ERROR_PATTERN.test(tail);
        if (!pushPhaseStarted && !pushErrorPossible) {
          // result-bound, contemporaneous proof: the complete captured log
          // records the failure before any push step started
          if (UNREACHABLE_PATTERN.test(tail)) {
            return failed("BACKEND_UNREACHABLE", `backend unreachable: ${tail}`, logRef);
          }
          return failed("BUILD_FAILED", `backend build failed before any push step started: ${tail}`, logRef);
        }
        // no positive proof: non-zero exit during/after the push phase — the
        // publication state is unknown and ambiguity is sticky (RT002-K5)
        return ambiguous(
          `buildx exited ${run.code} during/after the push phase; nothing proves the registry did not receive the publication: ${tail}`,
          logRef,
        );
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
      //    (same operator credential reference as buildx, never a value)
      const repository = opRepositoryName(config, request.source.tenant, request.request_id);
      const verification = await verifyPublishedManifest(
        {
          endpoint: config.registry.endpoint,
          repository,
          digest: metadata.digest,
          media_type: metadata.media_type,
          platform: request.platform,
          authorization,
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

      // A push may already have reached the registry. If the durable owner
      // or network enforcer was revoked while BuildKit was running, never
      // return SUCCEEDED_PUBLISHED and never claim safe terminal FAILED.
      if (!await ownerCurrent()) {
        return ambiguous(
          "v0.6 builder owner/network no longer current after potential publication; publication authority unknown",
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
          backend_id: config.capability.backend_id,
          frontend: config.capability.frontend,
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
