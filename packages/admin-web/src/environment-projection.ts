/**
 * API002 environment list projection for new Admin-Web.
 * Never infer healthy from missing allocation/checkpoint or foreign tenant.
 */
export interface EnvironmentListRow {
  id:string;
  state:string;
  tenant:string;
  generation:number;
  stateVersion:number;
  allocated:boolean;
  checkpointStatus:string;
  purgePending:boolean;
}
export type EnvironmentListResult =
  | {ok:true;environments:EnvironmentListRow[]}
  | {ok:false;code:"invalid_environment_response"|"tenant_mismatch"};

export function projectEnvironments(raw:unknown, tenant:string):EnvironmentListResult {
  if(!tenant || !raw || typeof raw!=="object" || Array.isArray(raw) ||
    !Array.isArray((raw as {environments?:unknown}).environments))
    return {ok:false,code:"invalid_environment_response"};
  const rows=(raw as {environments:unknown[]}).environments;
  const environments:EnvironmentListRow[]=[];
  for(const value of rows){
    if(!value || typeof value!=="object" || Array.isArray(value))
      return {ok:false,code:"invalid_environment_response"};
    const view=value as Record<string,unknown>;
    const env=view.environment;
    const alloc=view.allocation;
    const checkpoint=view.checkpoint;
    if(!env || typeof env!=="object" || Array.isArray(env) ||
       !alloc || typeof alloc!=="object" || Array.isArray(alloc) ||
       !checkpoint || typeof checkpoint!=="object" || Array.isArray(checkpoint))
      return {ok:false,code:"invalid_environment_response"};
    const e=env as Record<string,unknown>;
    const a=alloc as Record<string,unknown>;
    const c=checkpoint as Record<string,unknown>;
    if(typeof e.tenant!=="string" || e.tenant!==tenant)
      return {ok:false,code:"tenant_mismatch"};
    if(typeof e.env_id!=="string" || !e.env_id ||
       typeof e.state!=="string" || !e.state ||
       !Number.isSafeInteger(e.generation) || !Number.isSafeInteger(e.state_version) ||
       typeof a.allocated!=="boolean" || typeof c.status!=="string" ||
       typeof view.purge_pending!=="boolean")
      return {ok:false,code:"invalid_environment_response"};
    environments.push({
      id:e.env_id,state:e.state,tenant:e.tenant,
      generation:e.generation as number,stateVersion:e.state_version as number,
      allocated:a.allocated,checkpointStatus:c.status,purgePending:view.purge_pending,
    });
  }
  return {ok:true,environments};
}
