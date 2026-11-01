/** Pure, browser-only search over already authorized Admin JSON feeds.
 * This is a bounded in-memory filter, not a CP-wide full-text query.
 * Missing/invalid upstream feeds must not render false "zero results".
 */
import type { JobFeed, JobRow, LeaseFeed, LeaseRow } from "./api.js";

export interface AdminSearchResult {
  jobs:readonly JobRow[];
  leases:readonly LeaseRow[];
  jobsObservedAt:string;
  leasesObservedAt:string;
}
export function validSearchQuery(raw:string):string {
  const query=raw.trim();
  if(!query||query.length>64||/[\u0000-\u001f\u007f]/.test(query))
    throw Error("invalid_search_query");
  return query;
}
export function projectAdminSearch(raw:string,jobs:JobFeed,leases:LeaseFeed):AdminSearchResult {
  const query=validSearchQuery(raw).toLowerCase();
  if(jobs?.ok!==true||leases?.ok!==true||
     !Array.isArray(jobs.jobs)||!Array.isArray(leases.leases)||
     typeof jobs.observedAt!=="string"||!jobs.observedAt||
     typeof leases.observedAt!=="string"||!leases.observedAt)
    throw Error("invalid_search_feed");
  if(jobs.jobs.some(job=>typeof job.id!=="string"||typeof job.state!=="string")||
     leases.leases.some(lease=>typeof lease.id!=="string"||typeof lease.state!=="string"||
       typeof lease.provider!=="string"||typeof lease.resourceClass!=="string"))
    throw Error("invalid_search_row");
  const has=(value:string|null|undefined)=>typeof value==="string"&&value.toLowerCase().includes(query);
  return {
    jobs:jobs.jobs.filter(job=>has(job.id)||has(job.state)),
    leases:leases.leases.filter(lease=>
      has(lease.id)||has(lease.state)||has(lease.provider)||has(lease.resourceClass)||has(lease.region)),
    jobsObservedAt:jobs.observedAt,
    leasesObservedAt:leases.observedAt,
  };
}
