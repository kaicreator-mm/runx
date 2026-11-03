/**
 * Admin-Web HTTP client: ONLY same-origin /api/**, session cookies, JSON.
 * Fail closed on redirects/HTML/unknown transport; never talk directly to CP.
 */
export type AdminRole = "viewer" | "operator" | "admin";
export interface Bootstrap {
  ok: true;
  principal: { username: string; role: AdminRole; tenant: string };
  session: boolean;
  csrfToken: string | null;
  capabilities: { workloadList: boolean; v06Projection: boolean };
}
export interface JobRow { id: string; state: string; createdAt: string | null }
export interface JobFeed { ok: true; jobs: JobRow[]; observedAt: string }
export interface EnvironmentFeed { environments:unknown[] }
export interface LeaseRow { id:string; state:string; provider:string; resourceClass:string; region:string|null; expiresAt:string|null }
export interface LeaseFeed { ok:true; leases:LeaseRow[]; observedAt:string }
export interface Capability {
  label: string; configured: boolean;
  qualification: string; health: string; profile_ref?: string | null; evidence_ref?: string | null;
}
export interface CapabilityFeed {
  ok: true; deployment_id: string; effective_tenant: string;
  public_exposure_enabled: boolean; ingress_provider?: string | null;
  capabilities: Capability[];
}
export interface SettingsFeed {
  ok: true; defaults: {provider:string;regions:string[]}; providers:string[];
  schema:{revision:string;fields:readonly {name:string;label:string;kind:"select"|"text"|"checkbox";options?:readonly {value:string;label:string}[]}[]};
}
export interface UserRow {username:string;role:AdminRole;disabled:boolean;createdAt:string}
export interface UsersFeed {ok:true;users:UserRow[];tenant:string;schema:{revision:string;fields:readonly {
  name:string;label:string;kind:"text"|"password"|"select";required?:boolean;options?:readonly {value:string;label:string}[];
}[]}}
export interface TokenRow {id:number;name:string;role:AdminRole;createdAt:string;revoked:boolean}
export interface TokenFeed {ok:true;tokens:TokenRow[];schema:{revision:string;fields:readonly {
  name:string;label:string;kind:"text"|"select";required?:boolean;options?:readonly {value:string;label:string}[];
}[]}}
export interface CiConnectionFeed {
  ok:true; configured:boolean;
  values:{serverUrl:string;agentServerUrl:string;agentImage:string;
    apiTokenConfigured:boolean;preProvisionedTokensConfigured:boolean};
  schema:{revision:string;fields:readonly {
    name:string;label:string;kind:"text"|"password"|"textarea";required?:boolean;
  }[]};
}
export interface WoodpeckerStatus {ok:true;configured:"yes"|"no"|"unknown";scalerRunning:boolean|null;leaseStatus:"unknown"}
export interface AuditFeed { ok:true; entries:{at:string;actor:string;action:string;target:string;detail:string}[] }
export interface Summary { jobs_total: number; by_state: Record<string, number>; at: string }
export class ApiFailure extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
export async function requestJson<T>(
  path: string, options?: { method?: "GET" | "POST"; body?: Record<string, unknown> },
): Promise<T> {
  if (!/^\/api\/(?:v1|v2)\/[a-zA-Z0-9/_?=&%-]*$/.test(path) || path.includes("//")) {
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
    const error = data && typeof data === "object" && "error" in data ? data.error : null;
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code : "http_error";
    throw new ApiFailure(res.status, code);
  }
  return data as T;
}
export const api = {
  bootstrap: () => requestJson<Bootstrap>("/api/v2/admin/bootstrap"),
  summary: () => requestJson<Summary>("/api/v2/admin/summary"),
  leases: () => requestJson<LeaseFeed>("/api/v2/admin/leases"),
  environments: () => requestJson<EnvironmentFeed>("/api/v1/environments"),
  jobs: (state = "") => requestJson<JobFeed>("/api/v2/admin/jobs" + (state ? "?state=" + encodeURIComponent(state) : "")),
  capabilities: () => requestJson<CapabilityFeed>("/api/v2/admin/capabilities"),
  woodpeckerStatus: () => requestJson<WoodpeckerStatus>("/api/v2/admin/woodpecker/status"),
  woodpeckerSettings: () => requestJson<CiConnectionFeed>("/api/v2/admin/woodpecker/settings"),
  saveWoodpeckerSettings: (body:{_csrf:string;revision:string;serverUrl:string;agentServerUrl:string;
    agentImage:string;apiToken:string;preProvisionedTokens:string})=>
      requestJson<{ok:true}>("/api/v2/admin/woodpecker/settings",{method:"POST",body}),
  startWoodpeckerScaler: (csrf:string)=>
    requestJson<{ok:true}>("/api/v2/admin/woodpecker/scaler/start",{method:"POST",body:{_csrf:csrf}}),
  stopWoodpeckerScaler: (csrf:string)=>
    requestJson<{ok:true}>("/api/v2/admin/woodpecker/scaler/stop",{method:"POST",body:{_csrf:csrf}}),
  tokens: () => requestJson<TokenFeed>("/api/v2/admin/tokens"),
  createToken: (body:{_csrf:string;revision:string;name:string;role:string}) =>
    requestJson<{ok:true;token:string}>("/api/v2/admin/tokens",{method:"POST",body}),
  revokeToken: (id:number,csrf:string) =>
    requestJson<{ok:true}>(`/api/v2/admin/tokens/${id}/revoke`,{method:"POST",body:{_csrf:csrf}}),
  users: () => requestJson<UsersFeed>("/api/v2/admin/users"),
  createUser: (body: {_csrf:string;revision:string;username:string;password:string;role:string}) =>
    requestJson<{ok:true}>("/api/v2/admin/users",{method:"POST",body}),
  audit: () => requestJson<AuditFeed>("/api/v2/admin/audit"),
  settings: () => requestJson<SettingsFeed>("/api/v2/admin/settings/defaults"),
  saveSettings: (body: { _csrf: string; revision: string; provider: string; regions: string; confirmReplaceStale: boolean }) =>
    requestJson<{ok:true}>("/api/v2/admin/settings/defaults", { method:"POST", body }),
  login: (username: string, password: string) => requestJson<{ok:true}>("/api/v2/admin/login", { method:"POST", body:{username,password} }),
  logout: (csrf: string) => requestJson<{ok:true}>("/api/v2/admin/logout", { method:"POST", body:{_csrf:csrf} }),
};
