export const JOB_FROM_REVISION_API_VERSION = "0.5.1-jfr001-r1" as const;

export interface JobFromRevisionFormInput {
  revisionId: string;
  idempotencyKey: string;
  cpu: string;
  memoryGiB: string;
  maxSeconds: string;
  timeoutSeconds: string;
  argv: string;
}

export interface JobFromRevisionWireRequest {
  api_version: typeof JOB_FROM_REVISION_API_VERSION;
  revision_id: string;
  idempotency_key: string;
  compute: { cpu: number; memory_gib: number; max_seconds: number };
  execution: {
    command: string[];
    timeout_seconds: number;
    side_effects: "none";
    env: Record<string, never>;
    workdir: null;
  };
  network: Record<string, never>;
  storage: Record<string, never>;
}

export interface VerifiedReadyRevision {
  revision_id: string;
  tenant: string;
  verified_at: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Client-side display gate only. The signed API/CP revalidates at admission. */
export function verifiedReadyRevision(value: unknown, tenant: string, revisionId: string): VerifiedReadyRevision | null {
  if (!record(value) || tenant.length === 0 || revisionId.length === 0 ||
      revisionId === "." || revisionId === ".." || revisionId.length > 256 ||
      !/^[a-zA-Z0-9._:-]+$/.test(revisionId)) return null;
  const revision = record(value["runtime_revision"]) ? value["runtime_revision"] : value;
  if (!record(revision) || revision["tenant"] !== tenant || revision["revision_id"] !== revisionId ||
      revision["state"] !== "READY") return null;
  const publication = revision["publication"];
  if (!record(publication) || publication["complete"] !== true || publication["platform_verified"] !== true ||
      typeof publication["verified_at"] !== "string" || !Number.isFinite(Date.parse(publication["verified_at"]))) {
    return null;
  }
  return {
    revision_id: revisionId,
    tenant,
    verified_at: publication["verified_at"],
  };
}

export type JobFromRevisionBuildResult =
  | { ok: true; request: JobFromRevisionWireRequest }
  | { ok: false; code: "invalid_revision" | "invalid_idempotency_key" | "invalid_compute" | "invalid_argv" };

/** Strict form parser. It never accepts tenant, role, image, digest or shell text. */
export function buildJobFromRevisionRequest(input: JobFromRevisionFormInput): JobFromRevisionBuildResult {
  if (input.revisionId.length < 1 || input.revisionId.length > 256 ||
      input.revisionId === "." || input.revisionId === ".." ||
      !/^[a-zA-Z0-9._:-]+$/.test(input.revisionId)) return { ok: false, code: "invalid_revision" };
  if (input.idempotencyKey.length < 1 || input.idempotencyKey.length > 128) {
    return { ok: false, code: "invalid_idempotency_key" };
  }
  const argv = input.argv.split(/\r?\n/).map(part => part.trim()).filter(Boolean);
  const cpu = Number(input.cpu);
  const memory = Number(input.memoryGiB);
  const maxSeconds = Number(input.maxSeconds);
  const timeoutSeconds = Number(input.timeoutSeconds);
  if (!Number.isSafeInteger(cpu) || cpu < 1 || cpu > 128 ||
      !Number.isFinite(memory) || memory < 0.5 || memory > 512 ||
      !Number.isSafeInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 86400 ||
      !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400) {
    return { ok: false, code: "invalid_compute" };
  }
  if (argv.length < 1 || argv.length > 20 || argv.some(part => part.length > 1024)) {
    return { ok: false, code: "invalid_argv" };
  }
  return {
    ok: true,
    request: {
      api_version: JOB_FROM_REVISION_API_VERSION,
      revision_id: input.revisionId,
      idempotency_key: input.idempotencyKey,
      compute: { cpu, memory_gib: memory, max_seconds: maxSeconds },
      execution: {
        command: argv,
        timeout_seconds: timeoutSeconds,
        side_effects: "none",
        env: {},
        workdir: null,
      },
      network: {},
      storage: {},
    },
  };
}

export interface AcceptedJobFromRevision {
  jobId: string;
  created: boolean;
  acceptedAt: string;
}

export function parseAcceptedJobFromRevision(
  value: unknown,
  expected: { revisionId: string; idempotencyKey: string },
): AcceptedJobFromRevision | null {
  if (!record(value) || value["api_version"] !== JOB_FROM_REVISION_API_VERSION ||
      value["revision_id"] !== expected.revisionId || value["idempotency_key"] !== expected.idempotencyKey ||
      typeof value["job_id"] !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value["job_id"]) ||
      typeof value["fingerprint"] !== "string" || !/^[0-9a-f]{64}$/.test(value["fingerprint"]) ||
      typeof value["created"] !== "boolean" || typeof value["accepted_at"] !== "string" ||
      !Number.isFinite(Date.parse(value["accepted_at"]))) return null;
  return { jobId: value["job_id"], created: value["created"], acceptedAt: value["accepted_at"] };
}
