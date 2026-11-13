/**
 * M04 worker lifecycle MCP tools.
 *
 * This module is a protocol adapter only. Tenant and Cell/provider authority
 * are captured from trusted CLI composition; tool arguments can request only
 * a bounded TTL, interruptibility and opaque request/lease identifiers.
 */
import { z } from "zod";
import type { McpToolDefinition } from "../server.ts";

/** #830 handler-ACK readiness projection (ready ≠ provider Running). */
export interface WorkerReadinessProjection {
  ok: boolean;
  reason: string;
  ready: boolean | null;
  kind: string | null;
  handler_started_at: string | null;
  heartbeat_at: string | null;
  heartbeat_age_seconds: number | null;
  capabilities: Record<string, string>;
}

export interface WorkerSnapshot {
  lease_id: string;
  state: "Requested" | "Acquiring" | "Bound" | "Active" | "Interrupted" | "Lost" | "Failed" | "Releasing" | "Released";
  certainty: "KNOWN" | "UNKNOWN";
  readiness: WorkerReadinessProjection | null;
  epoch: number;
  provider: string;
  resource_class: string;
  resource_id: string | null;
  region: string | null;
  zone: string | null;
  expires_at: string;
  interruptible: boolean;
  offer_id: string | null;
  node_image_revision_id: string | null;
  cell_id: string | null;
  cell_config_revision: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkerListPage {
  items: WorkerSnapshot[];
  next_cursor: string | null;
  has_more: boolean;
}

export interface WorkerOperationsPort {
  createWorker(input: {
    tenant: string;
    requestKey: string;
    maxSeconds: number;
    interruptible?: boolean;
    /** M05: optional per-worker OpenSSH ssh-ed25519 PUBLIC management key. */
    sshPublicKey?: string;
    /** Only a same-tenant, SUCCEEDED MCP image-build request may select an inactive verified revision. */
    imageBuildRequestKey?: string;
  }): Promise<{ kind: "created" | "replay"; worker: WorkerSnapshot }>;
  statusWorker(input: { tenant: string; leaseId: string }): WorkerSnapshot | undefined;
  listWorkers(input: { tenant: string; limit?: number; cursor?: string | null }): WorkerListPage;
  releaseWorker(input: { tenant: string; leaseId: string }): Promise<{
    found: boolean;
    released: boolean;
    already_released: boolean;
    certainty: "KNOWN" | "UNKNOWN";
    state: WorkerSnapshot["state"] | null;
  }>;
}

const LEASE_STATE = z.enum([
  "Requested", "Acquiring", "Bound", "Active", "Interrupted", "Lost", "Failed", "Releasing", "Released",
]);
const CERTAINTY = z.enum(["KNOWN", "UNKNOWN"]);

const WORKER_READINESS = z.object({
  ok: z.boolean(),
  reason: z.string(),
  ready: z.boolean().nullable(),
  kind: z.string().nullable(),
  handler_started_at: z.string().nullable(),
  heartbeat_at: z.string().nullable(),
  heartbeat_age_seconds: z.number().int().nullable(),
  capabilities: z.record(z.string(), z.string()),
});

const WORKER_SNAPSHOT = z.object({
  lease_id: z.string(),
  state: LEASE_STATE,
  certainty: CERTAINTY,
  readiness: WORKER_READINESS.nullable(),
  epoch: z.number().int().positive(),
  provider: z.string(),
  resource_class: z.string(),
  resource_id: z.string().nullable(),
  region: z.string().nullable(),
  zone: z.string().nullable(),
  expires_at: z.string(),
  interruptible: z.boolean(),
  offer_id: z.string().nullable(),
  node_image_revision_id: z.string().nullable(),
  cell_id: z.string().nullable(),
  cell_config_revision: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

/**
 * Zod's MCP raw-shape wrapper strips unknown keys. Explicitly reject every
 * authority-bearing field that a caller might otherwise expect to control.
 */
const forbiddenAuthorityFields = {
  tenant: z.never().optional(),
  tenant_id: z.never().optional(),
  tenantId: z.never().optional(),
  deployment: z.never().optional(),
  deployment_id: z.never().optional(),
  deploymentId: z.never().optional(),
  principal: z.never().optional(),
  principal_id: z.never().optional(),
  principalId: z.never().optional(),
  role: z.never().optional(),
  provider: z.never().optional(),
  provider_id: z.never().optional(),
  providerId: z.never().optional(),
  backend: z.never().optional(),
  account: z.never().optional(),
  region: z.never().optional(),
  zone: z.never().optional(),
  resource_class: z.never().optional(),
  isolation: z.never().optional(),
  billing: z.never().optional(),
  cell: z.never().optional(),
  cell_id: z.never().optional(),
  cellId: z.never().optional(),
  cell_profile: z.never().optional(),
  cellProfile: z.never().optional(),
  image: z.never().optional(),
  image_ref: z.never().optional(),
  imageRef: z.never().optional(),
  node_image: z.never().optional(),
  node_image_revision_id: z.never().optional(),
  nodeImageRevisionId: z.never().optional(),
  image_build_request_key: z.never().optional(),
  required_capabilities: z.never().optional(),
  requiredCapabilities: z.never().optional(),
  capabilities: z.never().optional(),
  launch_plan: z.never().optional(),
  launchPlan: z.never().optional(),
  worker_launch_plan: z.never().optional(),
  workerLaunchPlan: z.never().optional(),
  credentials: z.never().optional(),
  access_key_id: z.never().optional(),
  access_key_secret: z.never().optional(),
  secret: z.never().optional(),
  token: z.never().optional(),
  effective_tenant: z.never().optional(),
  effectiveTenant: z.never().optional(),
  selected_tenant: z.never().optional(),
  selectedTenant: z.never().optional(),
  authenticated_principal_tenant: z.never().optional(),
  authenticatedPrincipalTenant: z.never().optional(),
  signed_assertion_tenant: z.never().optional(),
  signedAssertionTenant: z.never().optional(),
  provider_name: z.never().optional(),
  providerName: z.never().optional(),
  selected_provider: z.never().optional(),
  selectedProvider: z.never().optional(),
  region_id: z.never().optional(),
  regionId: z.never().optional(),
  zone_id: z.never().optional(),
  zoneId: z.never().optional(),
  account_id: z.never().optional(),
  accountId: z.never().optional(),
  cell_revision: z.never().optional(),
  cellRevision: z.never().optional(),
  image_revision: z.never().optional(),
  imageRevision: z.never().optional(),
  node_image_revision: z.never().optional(),
  nodeImageRevision: z.never().optional(),
  launch_spec: z.never().optional(),
  launchSpec: z.never().optional(),
  user_data: z.never().optional(),
  userData: z.never().optional(),
  ssh_key: z.never().optional(),
  sshKey: z.never().optional(),
  agent_secret: z.never().optional(),
  agentSecret: z.never().optional(),
  secret_ref: z.never().optional(),
  secretRef: z.never().optional(),
  // M05: the per-worker public key is the ONLY SSH material a caller may
  // pass, and only as a strict public key. Private-key-shaped arguments are
  // rejected outright (never stripped).
  ssh_private_key: z.never().optional(),
  sshPrivateKey: z.never().optional(),
  private_key: z.never().optional(),
  privateKey: z.never().optional(),
} satisfies z.ZodRawShape;

/** Create/status/list/release tools bound to one trusted tenant and CP service. */
export function createWorkerOperationTools(
  operations: WorkerOperationsPort,
  tenant: string,
): McpToolDefinition[] {
  if (tenant.trim() === "") throw new Error("M04 MCP worker tools require a trusted effective tenant");
  return [
    {
      name: "worker_create",
      title: "Create or replay a worker",
      description:
        "Create a Cell-bound worker lease or replay the same tenant-scoped request key. " +
        "The provider, region, image, Cell, capabilities and credentials come only from trusted CP composition. " +
        "image_build_request_key can select ONLY a same-tenant SUCCEEDED+READY MCP image revision without changing the active default. " +
        "An optional ssh_public_key (OpenSSH ssh-ed25519 public key) is structurally validated and bound to the " +
        "idempotent worker lease: the same key replays, a changed key conflicts, private-key material fails closed. " +
        "UNKNOWN means provider acquire may have succeeded and the same lease/token must be resumed.",
      inputSchema: {
        request_key: z.string().min(1).max(256),
        max_seconds: z.number().int().min(30).max(604800),
        interruptible: z.boolean().optional(),
        /** M05: optional per-worker management-account public key (public material only). */
        ssh_public_key: z.string().min(1).max(1024).optional(),
        ...forbiddenAuthorityFields,
        /** Safe journal lookup; NOT an arbitrary provider/image/revision id. */
        image_build_request_key: z.string().min(1).max(256).optional(),
      },
      outputSchema: {
        claim: z.enum(["created", "replay"]),
        worker: WORKER_SNAPSHOT,
      },
      run: async (args) => {
        const result = await operations.createWorker({
          tenant,
          requestKey: String(args["request_key"]),
          maxSeconds: Number(args["max_seconds"]),
          ...(typeof args["interruptible"] === "boolean" ? { interruptible: args["interruptible"] } : {}),
          ...(typeof args["ssh_public_key"] === "string" ? { sshPublicKey: args["ssh_public_key"] } : {}),
          ...(typeof args["image_build_request_key"] === "string"
            ? { imageBuildRequestKey: args["image_build_request_key"] } : {}),
        });
        return { claim: result.kind, worker: result.worker };
      },
    },
    {
      name: "worker_status",
      title: "Read worker status",
      description:
        "Read one tenant-scoped canonical lease snapshot. A foreign or unknown lease returns found=false.",
      inputSchema: {
        lease_id: z.string().min(1).max(256),
        ...forbiddenAuthorityFields,
      },
      outputSchema: {
        found: z.boolean(),
        worker: WORKER_SNAPSHOT.nullable(),
      },
      run: async (args) => {
        const worker = operations.statusWorker({ tenant, leaseId: String(args["lease_id"]) });
        return { found: worker !== undefined, worker: worker ?? null };
      },
    },
    {
      name: "worker_list",
      title: "List workers (bounded)",
      description:
        "List canonical worker lease snapshots for the trusted tenant using a bounded keyset page.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().min(1).max(512).nullable().optional(),
        ...forbiddenAuthorityFields,
      },
      outputSchema: {
        workers: z.array(WORKER_SNAPSHOT),
        next_cursor: z.string().nullable(),
        has_more: z.boolean(),
      },
      run: async (args) => {
        const page = operations.listWorkers({
          tenant,
          ...(typeof args["limit"] === "number" ? { limit: args["limit"] } : {}),
          ...(typeof args["cursor"] === "string" ? { cursor: args["cursor"] } : {}),
        });
        return { workers: page.items, next_cursor: page.next_cursor, has_more: page.has_more };
      },
    },
    {
      name: "worker_release",
      title: "Release a worker",
      description:
        "Idempotently release a tenant-owned worker through the canonical LeaseManager. " +
        "An Acquiring lease remains UNKNOWN and is never deleted while its provider outcome is ambiguous.",
      inputSchema: {
        lease_id: z.string().min(1).max(256),
        ...forbiddenAuthorityFields,
      },
      outputSchema: {
        found: z.boolean(),
        released: z.boolean(),
        already_released: z.boolean(),
        certainty: CERTAINTY,
        state: LEASE_STATE.nullable(),
      },
      run: async (args) => {
        const result = await operations.releaseWorker({ tenant, leaseId: String(args["lease_id"]) });
        return { ...result };
      },
    },
  ];
}
