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
export interface JobDetailFeed {
  ok:true;observedAt:string;canCancel:boolean;
  job:{id:string;state:string;createdAt:string|null;updatedAt:string|null;
    attempt:number|null;leaseId:string|null;result:{
      state:string|null;exitCode:number|null;message:string|null
    }|null};
}
export interface JobLogsFeed {
  ok:true;observedAt:string;nextCursor:number|null;
  logs:{seq:number;stream:string;text:string;at:string|null}[];
}

export interface EnvironmentFeed { environments:unknown[] }
export interface ImageRevision {
  revision_id:string;created_at:string;build_source:string;
  images:{provider:string;region:string;image_id:string}[];
}
export interface ImageBuild {
  id:string;provider:string;region:string;name:string;state:string;
  image_id:string|null;error:string|null;
}
export interface ImagesFeed {
  ok:true;tenant:string;activeRevisionId:string|null;observedAt:string;
  revisions:ImageRevision[];builds:ImageBuild[];
  providers:{name:string;real:boolean}[];
  schema:{revision:string;fields:readonly {name:string;kind:"text"|"select";label:string;required?:boolean;
    options?:readonly {value:string;label:string}[]}[]};
}
export interface PoolNodeRow {
  id:string;status:string;cpuTotal:number;cpuAllocated:number;
  memoryGiB:number;memoryAllocatedGiB:number;arch:string|null;region:string|null;
  lastHeartbeat:string|null;
}
export interface PoolFeed {
  ok:true;nodes:PoolNodeRow[];observedAt:string;
  schema:{revision:string;fields:readonly {
    name:string;label:string;kind:"text"|"integer";required?:boolean;
  }[]};
}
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
export interface IdentityForm {revision:string;fields:readonly {
  name:string;kind:"password";label:string;required?:boolean}[]}
export interface IdentityForms {ok:true;account:IdentityForm;reset?:IdentityForm}
export interface UsersFeed {ok:true;users:UserRow[];tenant:string;schema:{revision:string;fields:readonly {
  name:string;label:string;kind:"text"|"password"|"select";required?:boolean;options?:readonly {value:string;label:string}[];
}[]}}
export interface TokenRow {id:number;name:string;role:AdminRole;createdAt:string;revoked:boolean}
export interface TokenFeed {ok:true;tokens:TokenRow[];schema:{revision:string;fields:readonly {
  name:string;label:string;kind:"text"|"select";required?:boolean;options?:readonly {value:string;label:string}[];
}[]}}
export interface SshKeyRow {
  name:string;source:"manual"|"env";isDefault:boolean;publicKeyPreview:string;
}
export interface SshKeyFeed {
  ok:true;keys:SshKeyRow[];
  schema:{revision:string;fields:readonly {name:string;label:string;
    kind:"text"|"checkbox";required?:boolean}[]};
}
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
  images: () => requestJson<ImagesFeed>("/api/v2/admin/images"),
  registerImage: (payload: {_csrf:string;revision:string;provider:string;region:string;image_id:string}) =>
    requestJson<{ok:true;revisionId:string}>("/api/v2/admin/images/register",{method:"POST",body:payload}),
  pool: () => requestJson<PoolFeed>("/api/v2/admin/pool"),
  registerPoolNode: (body:{_csrf:string;revision:string;nodeId:string;cpu:string;
    memoryGiB:string;arch:string;region:string}) =>
    requestJson<{ok:true;code:"registration_accepted";online:"unknown"}>(
      "/api/v2/admin/pool/register",{method:"POST",body}),
  leases: () => requestJson<LeaseFeed>("/api/v2/admin/leases"),
  environments: () => requestJson<EnvironmentFeed>("/api/v1/environments"),
  jobs: (state = "") => requestJson<JobFeed>("/api/v2/admin/jobs" + (state ? "?state=" + encodeURIComponent(state) : "")),
  jobDetail: (id:string) => requestJson<JobDetailFeed>(
    "/api/v2/admin/jobs/"+encodeURIComponent(id).replace(/\./g,"%2E")),
  jobLogs: (id:string,afterSeq?:number) => requestJson<JobLogsFeed>(
    "/api/v2/admin/jobs/"+encodeURIComponent(id).replace(/\./g,"%2E")+"/logs"+
    (afterSeq===undefined?"":"?after_seq="+afterSeq)),
  cancelJob: (id:string,csrf:string,expectedState:string) =>
    requestJson<{ok:true;accepted:true;code:"cancellation_requested"}>(
      "/api/v2/admin/jobs/"+encodeURIComponent(id).replace(/\./g,"%2E")+"/cancel",
      {method:"POST",body:{_csrf:csrf,expectedState}}),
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
  sshKeys: () => requestJson<SshKeyFeed>("/api/v2/admin/ssh-keys"),
  addSshKey: (body:{_csrf:string;revision:string;name:string;publicKey:string;makeDefault:boolean})=>
    requestJson<{ok:true}>("/api/v2/admin/ssh-keys",{method:"POST",body}),
  setDefaultSshKey: (name:string,csrf:string)=>
    requestJson<{ok:true}>("/api/v2/admin/ssh-keys/default",{method:"POST",body:{_csrf:csrf,name}}),
  deleteSshKey: (name:string,csrf:string)=>
    requestJson<{ok:true}>("/api/v2/admin/ssh-keys/delete",{method:"POST",body:{_csrf:csrf,name}}),
  tokens: () => requestJson<TokenFeed>("/api/v2/admin/tokens"),
  createToken: (body:{_csrf:string;revision:string;name:string;role:string}) =>
    requestJson<{ok:true;token:string}>("/api/v2/admin/tokens",{method:"POST",body}),
  revokeToken: (id:number,csrf:string) =>
    requestJson<{ok:true}>(`/api/v2/admin/tokens/${id}/revoke`,{method:"POST",body:{_csrf:csrf}}),
  users: () => requestJson<UsersFeed>("/api/v2/admin/users"),
  identityForms: () => requestJson<IdentityForms>("/api/v2/admin/identity/forms"),
  setUserStatus: (name:string,csrf:string,disabled:boolean,expectedDisabled:boolean) =>
    requestJson<{ok:true;disabled:boolean}>(
      "/api/v2/admin/users/"+encodeURIComponent(name).replace(/\./g,"%2E")+"/status",
      {method:"POST",body:{_csrf:csrf,revision:"user-status-json-v1",disabled,expectedDisabled}}),
  resetUserPassword: (name:string,csrf:string,revision:string,password:string) =>
    requestJson<{ok:true;reauthRequired:true}>(
      "/api/v2/admin/users/"+encodeURIComponent(name).replace(/\./g,"%2E")+"/password",
      {method:"POST",body:{_csrf:csrf,revision,password}}),
  changeOwnPassword: (csrf:string,revision:string,oldPassword:string,newPassword:string) =>
    requestJson<{ok:true;reauthRequired:true}>("/api/v2/admin/account/password",
      {method:"POST",body:{_csrf:csrf,revision,oldPassword,newPassword}}),
  createUser: (body: {_csrf:string;revision:string;username:string;password:string;role:string}) =>
    requestJson<{ok:true}>("/api/v2/admin/users",{method:"POST",body}),
  audit: () => requestJson<AuditFeed>("/api/v2/admin/audit"),
  settings: () => requestJson<SettingsFeed>("/api/v2/admin/settings/defaults"),
  saveSettings: (body: { _csrf: string; revision: string; provider: string; regions: string; confirmReplaceStale: boolean }) =>
    requestJson<{ok:true}>("/api/v2/admin/settings/defaults", { method:"POST", body }),
  login: (username: string, password: string) => requestJson<{ok:true}>("/api/v2/admin/login", { method:"POST", body:{username,password} }),
  logout: (csrf: string) => requestJson<{ok:true}>("/api/v2/admin/logout", { method:"POST", body:{_csrf:csrf} }),
};
