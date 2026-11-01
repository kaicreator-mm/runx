/**
 * runx v0.6.3 UX02 — typed view-only form contract.
 *
 * This module is NOT a substitute for CP/API validation, RBAC, tenant ownership,
 * CSRF, idempotency, config revision or operation admission.
 * It has no IO, provider access, storage or effects.
 */
export type FormKind = "text" | "textarea" | "password" | "secret-textarea" | "integer" | "decimal" | "select" | "checkbox" | "secret-ref";

export interface FormCondition {
  /** A preceding select/checkbox field in the same trusted descriptor. */
  field: string;
  equals: string;
}

interface BaseField {
  name: string;
  label: string;
  help?: string;
  required?: boolean;
  showWhen?: FormCondition;
}

export type FormField =
  | (BaseField & { kind: "text" | "textarea" | "password" | "secret-textarea"; maxLength?: number; minLength?: number })
  | (BaseField & { kind: "integer" | "decimal"; min?: number; max?: number; step?: number })
  | (BaseField & { kind: "select"; emptyLabel?: string; options: readonly { value: string; label: string }[] })
  | (BaseField & { kind: "checkbox" })
  | (BaseField & { kind: "secret-ref" });

export interface FormDefinition {
  /** Trusted identifier. Never client-supplied configuration authority. */
  id: string;
  /** Form schema revision only; not a CP configRevision. */
  revision: string;
  title: string;
  fields: readonly FormField[];
}

export type FormErrorCode =
  | "invalid_definition" | "stale_form" | "unknown_field" | "invalid_type"
  | "required" | "invalid_value" | "out_of_range" | "inactive_field";

export interface FormError {
  field: string;
  code: FormErrorCode;
}

export type FormParseResult =
  | { ok: true; values: Readonly<Record<string, string>> }
  | { ok: false; errors: readonly FormError[] };

const NAME = /^[a-z][A-Za-z0-9_]{0,63}$/;
const SECRET_REF = /^secret:[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const INTEGER = /^-?(?:0|[1-9][0-9]*)$/;
const DECIMAL = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const MAX_FIELDS = 80;

function invalid(message: string): never {
  throw new Error(`invalid form definition: ${message}`);
}

/** Fail closed on developer mistakes before rendering or parsing any values. */
export function assertFormDefinition(form: FormDefinition): void {
  if (!NAME.test(form.id) || !form.revision || form.revision.length > 128 || !form.title.trim()) {
    invalid("id/revision/title");
  }
  if (form.fields.length === 0 || form.fields.length > MAX_FIELDS) invalid("field count");
  const seen = new Map<string, FormField>();
  for (const field of form.fields) {
    if (!NAME.test(field.name) || field.name.startsWith("_") || seen.has(field.name) ||
      field.name === "csrf" || field.name === "form_revision" || !field.label.trim()) {
      invalid(`field name or label: ${field.name}`);
    }
    seen.set(field.name, field);
    if (field.kind === "select") {
      if ((field.required && field.options.length === 0) || field.options.length > 200) invalid(`options: ${field.name}`);
      const options = new Set<string>();
      for (const option of field.options) {
        if (!option.value || option.value.length > 256 || !option.label.trim() || options.has(option.value)) {
          invalid(`option: ${field.name}`);
        }
        options.add(option.value);
      }
    } else if (field.kind === "integer" || field.kind === "decimal") {
      if ((field.min !== undefined && !Number.isFinite(field.min)) ||
          (field.max !== undefined && !Number.isFinite(field.max)) ||
          (field.min !== undefined && field.max !== undefined && field.min > field.max) ||
          (field.kind === "integer" && (field.min !== undefined && !Number.isSafeInteger(field.min) ||
            field.max !== undefined && !Number.isSafeInteger(field.max))) ||
          (field.step !== undefined && (!Number.isFinite(field.step) || field.step <= 0))) {
        invalid(`integer bounds: ${field.name}`);
      }
    } else if (field.kind === "text" || field.kind === "textarea" || field.kind === "password" || field.kind === "secret-textarea") {
      if ((field.minLength !== undefined && (!Number.isSafeInteger(field.minLength) || field.minLength < 0)) ||
          (field.maxLength !== undefined && (!Number.isSafeInteger(field.maxLength) || field.maxLength < 1)) ||
          (field.minLength !== undefined && field.maxLength !== undefined && field.minLength > field.maxLength)) {
        invalid(`length bounds: ${field.name}`);
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (name: string): void => {
    if (visiting.has(name)) invalid(`condition cycle: ${name}`);
    if (visited.has(name)) return;
    visiting.add(name);
    const field = seen.get(name);
    const cond = field?.showWhen;
    if (cond) {
      const parent = seen.get(cond.field);
      if (!parent || (parent.kind !== "select" && parent.kind !== "checkbox")) {
        invalid(`condition parent: ${name}`);
      }
      if (parent.kind === "select" && !parent.options.some((o) => o.value === cond.equals)) {
        invalid(`condition option: ${name}`);
      }
      if (parent.kind === "checkbox" && cond.equals !== "true" && cond.equals !== "false") {
        invalid(`condition checkbox: ${name}`);
      }
      visit(cond.field);
    }
    visiting.delete(name);
    visited.add(name);
  };
  for (const field of form.fields) visit(field.name);
}

/** Stateless conditional projection; invalid/hidden parents never activate children. */
export function activeFormFields(
  form: FormDefinition,
  values: Readonly<Record<string, unknown>>,
): readonly FormField[] {
  assertFormDefinition(form);
  const fields = new Map<string, FormField>(form.fields.map((field): [string, FormField] => [field.name, field]));
  const active = (field: FormField): boolean => {
    if (!field.showWhen) return true;
    const parent = fields.get(field.showWhen.field);
    if (!parent || !active(parent)) return false;
    const raw = values[parent.name];
    const normalized = parent.kind === "checkbox"
      ? raw === "on" || raw === "true" || raw === true ? "true" : "false"
      : raw;
    return normalized === field.showWhen.equals;
  };
  return form.fields.filter(active);
}

/**
 * UI input boundary only; caller must validate against the real API contract.
 * _csrf is permitted for the existing SSR middleware; it is never returned.
 * Missing/incorrect form revision fails closed instead of silently migrating.
 */
export function parseFormSubmission(form: FormDefinition, input: Record<string, unknown>): FormParseResult {
  assertFormDefinition(form);
  if (input["_form_revision"] !== form.revision) {
    return { ok: false, errors: [{ field: "_form_revision", code: "stale_form" }] };
  }
  const allowed = new Set(form.fields.map((f) => f.name));
  const errors: FormError[] = [];
  for (const name of Object.keys(input)) {
    if (name !== "_csrf" && name !== "_form_revision" && !allowed.has(name)) {
      errors.push({ field: name, code: "unknown_field" });
    }
  }
  const active = new Set(activeFormFields(form, input).map((f) => f.name));
  const values: Record<string, string> = {};
  for (const field of form.fields) {
    const raw = input[field.name];
    if (!active.has(field.name)) {
      if (raw !== undefined && raw !== "") errors.push({ field: field.name, code: "inactive_field" });
      continue;
    }
    if (raw !== undefined && typeof raw !== "string") {
      errors.push({ field: field.name, code: "invalid_type" });
      continue;
    }
    const value = raw ?? "";
    if (field.kind === "checkbox") {
      if (value !== "" && value !== "on" && value !== "true" && value !== "false") {
        errors.push({ field: field.name, code: "invalid_value" });
      } else {
        values[field.name] = value === "on" || value === "true" ? "true" : "false";
      }
      continue;
    }
    if (field.required && !value.trim()) {
      errors.push({ field: field.name, code: "required" });
      continue;
    }
    if (!value) continue;
    if (field.kind === "select" && !field.options.some((option) => option.value === value)) {
      errors.push({ field: field.name, code: "invalid_value" });
    } else if (field.kind === "integer" || field.kind === "decimal") {
      const number = Number(value);
      const valid = field.kind === "integer" ? INTEGER.test(value) && Number.isSafeInteger(number)
        : DECIMAL.test(value) && Number.isFinite(number);
      if (!valid) {
        errors.push({ field: field.name, code: "invalid_value" });
      } else if ((field.min !== undefined && number < field.min) ||
                 (field.max !== undefined && number > field.max) ||
                 (field.step !== undefined && Math.abs(number / field.step - Math.round(number / field.step)) > 1e-9)) {
        errors.push({ field: field.name, code: "out_of_range" });
      }
    } else if (field.kind === "secret-ref" && !SECRET_REF.test(value)) {
      errors.push({ field: field.name, code: "invalid_value" });
    } else if ((field.kind === "text" || field.kind === "textarea" || field.kind === "password" || field.kind === "secret-textarea") &&
      ((field.minLength !== undefined && value.length < field.minLength) ||
       (field.maxLength !== undefined && value.length > field.maxLength))) {
      errors.push({ field: field.name, code: "out_of_range" });
    }
    values[field.name] = value;
  }
  return errors.length ? { ok: false, errors } : { ok: true, values };
}
