/**
 * In-run backend/frontend identity capture (L2 §10 U1 limit closure).
 *
 * Best-effort: any probe failure degrades the field to null — an identity is
 * never fabricated. Captures the buildx client version, builder name/driver/
 * status/reported BuildKit version, and the backend builder-container image
 * identity where obtainable (docker-container driver).
 */
import type { BuildAdapterConfig } from "./config.ts";
import type { ProcessRunner } from "./run.ts";

export interface BackendIdentity {
  /** buildx client version line, e.g. "github.com/docker/buildx 0.30.1 ...". */
  client: string | null;
  builder_name: string;
  driver: string | null;
  status: string | null;
  buildkit_version: string | null;
  /** Backend builder container image reference/digest where obtainable. */
  backend_image: string | null;
  captured_at: string;
}

function field(text: string, label: string): string | null {
  const line = text.split("\n").find((l) => l.trimStart().startsWith(`${label}:`));
  return line ? line.split(":", 2)[1]?.trim() || null : null;
}

export async function captureBackendIdentity(
  runner: ProcessRunner,
  config: Pick<BuildAdapterConfig, "builder_name">,
  now: () => Date = () => new Date(),
): Promise<BackendIdentity> {
  const identity: BackendIdentity = {
    client: null,
    builder_name: config.builder_name,
    driver: null,
    status: null,
    buildkit_version: null,
    backend_image: null,
    captured_at: now().toISOString(),
  };
  try {
    const version = await runner.run("docker", ["buildx", "version"], { timeout_ms: 15_000 });
    if (version.code === 0) identity.client = version.stdout.split("\n")[0]?.trim() || null;
  } catch {
    /* best-effort */
  }
  try {
    const inspect = await runner.run("docker", ["buildx", "inspect", config.builder_name], {
      timeout_ms: 15_000,
    });
    if (inspect.code === 0) {
      identity.driver = field(inspect.stdout, "Driver");
      identity.status = field(inspect.stdout, "Status");
      identity.buildkit_version = field(inspect.stdout, "BuildKit version") ?? field(inspect.stdout, "BuildKit");
    }
  } catch {
    /* best-effort */
  }
  try {
    const container = `buildx_buildkit_${config.builder_name}0`;
    const image = await runner.run("docker", ["inspect", "--format", "{{.Config.Image}}", container], {
      timeout_ms: 15_000,
    });
    if (image.code === 0 && image.stdout.trim() !== "") {
      const ref = image.stdout.trim();
      const digests = await runner.run(
        "docker",
        ["image", "inspect", "--format", "{{index .RepoDigests 0}}", ref],
        { timeout_ms: 15_000 },
      );
      const digest = digests.code === 0 ? digests.stdout.trim() : "";
      identity.backend_image = digest !== "" ? digest : ref;
    }
  } catch {
    /* best-effort */
  }
  return identity;
}
