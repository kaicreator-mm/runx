/**
 * SEP04-B (#729) — same-origin JSON client for the environment/execution v2
 * boundary. Mirrors the shared api.ts discipline exactly: only /api/v2/admin/
 * environment paths, session cookies, JSON-only, fail closed on redirects or
 * HTML. The browser never talks to the control plane directly.
 */
import { ApiFailure } from "../../../api.js";

const PATH_PATTERN = /^\/api\/v2\/admin\/environments(?:\/[a-zA-Z0-9_.:%-]+)*(?:\/schema)?$/;

async function requestEnvironmentJson<T>(
  path: string,
  options?: { method?: "GET" | "POST"; body?: Record<string, unknown> },
): Promise<T> {
  if (!PATH_PATTERN.test(path) || path.includes("//")) {
    throw new ApiFailure(400, "invalid_api_path");
  }
  const res = await fetch(path, {
    method: options?.method ?? "GET",
    credentials: "same-origin", mode: "same-origin", redirect: "error",
    cache: "no-store",
    headers: { "Accept": "application/json", ...(options?.body ? { "Content-Type": "application/json" } : {}) },
    ...(options?.body ? { body: JSON.stringify(options.body) } : {}),
  });
  if (!res.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    throw new ApiFailure(res.status, "non_json_response");
  }
  const data: unknown = await res.json();
  if (!res.ok) {
    const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
    const code = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code : "http_error";
    const operationId = error && typeof error === "object" && "operation_id" in error &&
      typeof (error as { operation_id?: unknown }).operation_id === "string"
      ? (error as { operation_id: string }).operation_id : null;
    const failure = new ApiFailure(res.status, code) as ApiFailure & { operationId?: string | null };
    failure.operationId = operationId;
    throw failure;
  }
  return data as T;
}

const enc = (id: string): string => encodeURIComponent(id).replace(/\./g, "%2E");

export interface EnvironmentAccepted {
  ok: true; accepted: true; observedAt: string;
  operation: { op_id: string; env_id: string; kind: string; phase: string };
  outcome: { operation_id: string; state: string; terminal: boolean };
}

export interface ExecutionResult {
  ok: true; observedAt: string;
  execution: {
    execution_id: string; env_id: string; owner_id: string; generation: number;
    agent_incarnation_id: string; op_id: string; status: string;
    spec: { command: string[]; timeout_seconds: number; side_effects: string; env: Record<string, string>; workdir?: string | null };
    stdout_ref?: string | null; stderr_ref?: string | null; result?: unknown;
  };
  outcome: { operation_id: string; state: string; terminal: boolean; error?: { message?: string } | null };
}

export interface CheckpointArtifactAccess {
  ok: true; checkpoint_id: string; observedAt: string;
  artifact: { durable_ref: string; signed_url: string; expires_at: string };
}

export interface BuildContextUpload {
  ok: true; uploaded: true; observedAt: string;
  context_ref: string; context_hash: string; uploaded_by: string; dockerfile_path: string;
}

export interface BuildStatus {
  ok: true; observedAt: string;
  operation: {
    build_id: string; source_id: string; request_id: string; phase: string;
    platform: string; target?: string | null; args: Record<string, string>;
    private_log_refs: string[]; private_evidence_ref?: string | null; error?: string | null;
  };
  runtime_revision?: {
    revision_id: string; state: string; manifest_digest?: string | null;
    publication?: { complete: boolean; platform_verified: boolean; verified_at?: string | null };
  } | null;
  private_evidence?: { log_refs: string[]; evidence_ref?: string | null } | null;
}

export const environmentsApi = {
  schema: () => requestEnvironmentJson<{ ok: true; revision: string; forms: unknown }>(
    "/api/v2/admin/environments/schema"),
  list: () => requestEnvironmentJson<{ ok: true; environments: unknown[]; observedAt: string }>(
    "/api/v2/admin/environments"),
  detail: (envId: string) => requestEnvironmentJson<{ ok: true; environment: unknown; observedAt: string }>(
    `/api/v2/admin/environments/${enc(envId)}`),
  uploadBuildContext: (payload: Record<string, unknown>) =>
    requestEnvironmentJson<BuildContextUpload>("/api/v2/admin/environments/builds/context", { method: "POST", body: payload }),
  createBuild: (payload: Record<string, unknown>) =>
    requestEnvironmentJson<BuildStatus>("/api/v2/admin/environments/builds", { method: "POST", body: payload }),
  buildStatus: (operationId: string) =>
    requestEnvironmentJson<BuildStatus>(`/api/v2/admin/environments/builds/${enc(operationId)}`),
  create: (payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>("/api/v2/admin/environments", { method: "POST", body: payload }),
  execute: (envId: string, payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>(`/api/v2/admin/environments/${enc(envId)}/execute`, { method: "POST", body: payload }),
  save: (envId: string, payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>(`/api/v2/admin/environments/${enc(envId)}/save`, { method: "POST", body: payload }),
  release: (envId: string, payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>(`/api/v2/admin/environments/${enc(envId)}/release`, { method: "POST", body: payload }),
  resume: (envId: string, payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>(`/api/v2/admin/environments/${enc(envId)}/resume`, { method: "POST", body: payload }),
  delete: (envId: string, payload: Record<string, unknown>) =>
    requestEnvironmentJson<EnvironmentAccepted>(`/api/v2/admin/environments/${enc(envId)}/delete`, { method: "POST", body: payload }),
  poll: (envId: string, opId: string) =>
    requestEnvironmentJson<{ ok: true; operation: { op_id: string; phase: string }; outcome: { state: string; terminal: boolean }; environment_state: string; observedAt: string }>(
      `/api/v2/admin/environments/${enc(envId)}/operations/${enc(opId)}`),
  executions: (envId: string) =>
    requestEnvironmentJson<{ ok: true; executions: unknown[]; observedAt: string }>(
      `/api/v2/admin/environments/${enc(envId)}/executions`),
  executionResult: (envId: string, executionId: string) =>
    requestEnvironmentJson<ExecutionResult>(`/api/v2/admin/environments/${enc(envId)}/executions/${enc(executionId)}`),
  executionLogs: (envId: string, executionId: string) =>
    requestEnvironmentJson<{ ok: true; entries: { at: string; stream: string; text: string }[]; observedAt: string }>(
      `/api/v2/admin/environments/${enc(envId)}/executions/${enc(executionId)}/logs`),
  checkpoint: (envId: string) =>
    requestEnvironmentJson<{ ok: true; checkpoint: unknown; observedAt: string }>(
      `/api/v2/admin/environments/${enc(envId)}/checkpoint`),
  checkpointArtifact: (envId: string) =>
    requestEnvironmentJson<CheckpointArtifactAccess>(`/api/v2/admin/environments/${enc(envId)}/checkpoint/artifact`),
};

export type EnvironmentsApi = typeof environmentsApi;
