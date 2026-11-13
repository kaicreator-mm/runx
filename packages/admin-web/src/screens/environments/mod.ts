/**
 * SEP04-B (#729) — environment/execution screen modules. Import-only; the
 * central navigation/router wiring is the SEP04 #760 composition task.
 */
export { environmentsApi } from "./client/mod.js";
export type { EnvironmentsApi, EnvironmentAccepted } from "./client/mod.js";
export {
  classifyEnvironmentState,
  classifyOutcome,
  classifyOutcomeFromStatus,
  projectEnvironmentRows,
  projectExecutionRows,
} from "./projection/mod.js";
export type { EnvironmentRow, EnvironmentRowsResult, ExecutionRow, OperationView } from "./projection/mod.js";
export { planCreateSubmission, planExecuteSubmission, planLifecycleSubmission } from "./plans/mod.js";
export type { LifecycleFormDescriptor, PlanResult } from "./plans/mod.js";
export { renderEnvironmentsScreen, renderEnvironmentDetail, renderBuildDetail } from "./pages/mod.js";
export type { ScreenSession, EnvironmentDetailSelection } from "./pages/mod.js";
