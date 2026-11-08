/**
 * SEP05 (#732) single-UI cutover: the U03 server-rendered workload-create page
 * was REMOVED. The pure form helpers (parse/READY-truth) moved to
 * ./workload-create-form.ts and are re-exported here so prior import paths
 * keep resolving; the W01 POST compatibility action lives in
 * ./compat-post-routes.ts. The Admin-Web SPA is the only browser presentation.
 */
export {
  WORKLOAD_CREATE_PATH,
  ADMIN_JFR_PATH,
  allowedToSubmit,
  formFromRecord,
  parseWorkloadCreateForm,
  readVerifiedWorkloadRevision,
  readWorkloadRevisionTruth,
  verifiedReadyRevision,
  WORKLOAD_STATUS_TEXT,
} from "./workload-create-form.ts";
export type { CompatApiCall as UiApiCall, CompatApiResponse as UiApiResponse, RevisionTruth, WorkloadForm } from "./workload-create-form.ts";
