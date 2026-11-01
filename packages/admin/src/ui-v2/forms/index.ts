/** UX02 presentation-only exports; no resource authority or IO. */
export {
  assertFormDefinition,
  activeFormFields,
  parseFormSubmission,
} from "./schema.ts";
export type {
  FormKind, FormCondition, FormField, FormDefinition, FormError, FormErrorCode, FormParseResult,
} from "./schema.ts";
export {
  formEsc,
  renderDynamicForm,
  renderDynamicFields,
  DYNAMIC_FORM_CSS,
  DYNAMIC_FORM_CLIENT_JS,
} from "./render.ts";
export type { RenderFormOptions } from "./render.ts";
