/**
 * RT002-K1 — pure argv builder.
 *
 * argv is a pure function of (request, operator capability config, paths) and
 * contains only allow-listed flags. It is always an array for execFile-style
 * invocation — no shell string ever exists. No request field can map to an
 * entitlement, network, mount, builder or output-type flag: those come from
 * operator configuration only (see config.ts).
 */
import { createHash } from "node:crypto";
import type { BuildRequest } from "@ecf/contracts";
import type { BuildAdapterConfig } from "./config.ts";

export interface BuildArgvPaths {
  /** Staged context directory (backend build context). */
  context_dir: string;
  /** Dockerfile inside staging, already containment-validated. */
  dockerfile_abs: string;
  /** Metadata output path OUTSIDE the context dir. */
  metadata_file: string;
}

export class ArgvBuildError extends Error {
  readonly code = "ARGV_BUILD" as const;
  constructor(message: string) {
    super(message);
    this.name = "ArgvBuildError";
  }
}

/** Sanitize an arbitrary id into an OCI repository name component. */
function nameComponent(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  return cleaned === "" ? "x" : cleaned;
}

/**
 * Op-scoped tenant-private repository name (no mutable tag): the materialization
 * identity is repository@manifest_digest; the hash suffix keeps the scope unique
 * even when raw tenant/request ids sanitize onto the same component.
 */
export function opRepositoryName(
  config: Pick<BuildAdapterConfig, "registry">,
  tenant: string,
  requestId: string,
): string {
  const host = config.registry.endpoint.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const suffix = createHash("sha256").update(`${tenant}/${requestId}`).digest("hex").slice(0, 12);
  return `${host}/${config.registry.namespace}/${nameComponent(tenant)}/${nameComponent(requestId)}-${suffix}`;
}

/**
 * Build the buildx argv array. Allow-list (exactly these, in this order):
 *   buildx build --builder <config> -f <dockerfile> [--target T]
 *   [--build-arg k=v ... (public args, sorted keys)] --platform P
 *   [--secret id=<ref>,src=<configured path> ...] --output type=image,push
 *   --metadata-file <path> [--provenance cfg] [--network cfg]
 *   [--cache-from cfg] [--cache-to cfg] <context dir>
 */
export function buildBuildxArgv(
  request: BuildRequest,
  config: BuildAdapterConfig,
  paths: BuildArgvPaths,
): string[] {
  const argv: string[] = ["buildx", "build", "--builder", config.builder_name, "-f", paths.dockerfile_abs];
  if (request.target != null) {
    argv.push("--target", request.target);
  }
  for (const key of Object.keys(request.args).sort()) {
    argv.push("--build-arg", `${key}=${request.args[key] ?? ""}`);
  }
  argv.push("--platform", request.platform);
  for (const secret of request.secrets) {
    const src = config.secret_sources[secret.capability_slot];
    if (src == null) {
      throw new ArgvBuildError(`no configured secret source for capability slot ${secret.capability_slot}`);
    }
    // Reference form only: id + operator-configured material path, never a value.
    argv.push("--secret", `id=${secret.secret_id},src=${src}`);
  }
  const repository = opRepositoryName(config, request.source.tenant, request.request_id);
  argv.push("--output", `type=image,name=${repository},push=true`);
  argv.push("--metadata-file", paths.metadata_file);
  if (config.provenance != null) {
    argv.push("--provenance", config.provenance);
  }
  if (config.network != null) {
    argv.push("--network", config.network);
  }
  if (config.cache_from != null) {
    argv.push("--cache-from", config.cache_from);
  }
  if (config.cache_to != null) {
    argv.push("--cache-to", config.cache_to);
  }
  argv.push(paths.context_dir);
  return argv;
}
