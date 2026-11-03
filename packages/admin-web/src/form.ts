/** Browser-only dynamic form renderer. Schema and input are presentation data;
 * server owns all validation, authorization, revisions and side effects.
 */
export interface UiOption { value: string; label: string }
export interface UiField {
  name: string; label: string; kind: "text" | "password" | "select" | "integer" | "checkbox" | "textarea";
  required?: boolean; help?: string; options?: readonly UiOption[];
  visibleWhen?: { field: string; value: string };
}
export interface UiFormSchema { id: string; title: string; fields: readonly UiField[] }
const SAFE_NAME = /^[a-z][A-Za-z0-9_]{0,63}$/;
export function validateUiSchema(schema: UiFormSchema): void {
  if (!SAFE_NAME.test(schema.id) || schema.fields.length === 0 || schema.fields.length > 60) throw Error("invalid_schema");
  const fields = new Map<string,UiField>();
  for (const field of schema.fields) {
    if (!SAFE_NAME.test(field.name) || fields.has(field.name) || !field.label.trim()) throw Error("invalid_field");
    fields.set(field.name,field);
    if (field.kind === "select" && (!field.options || new Set(field.options.map(o=>o.value)).size !== field.options.length))
      throw Error("invalid_options");
  }
  const visited = new Set<string>();
  const visit = (field: UiField, visiting: Set<string>): void => {
    if (visiting.has(field.name)) throw Error("condition_cycle");
    if (visited.has(field.name)) return;
    if (field.visibleWhen) {
      const parent = fields.get(field.visibleWhen.field);
      if (!parent || parent.kind !== "select") throw Error("invalid_condition");
      if (!parent.options?.some(o => o.value === field.visibleWhen?.value)) throw Error("invalid_condition_value");
      visiting.add(field.name);
      visit(parent, visiting);
      visiting.delete(field.name);
    }
    visited.add(field.name);
  };
  for (const field of schema.fields) visit(field,new Set());
}
export function renderUiForm(schema: UiFormSchema, submitLabel: string,
  onSubmit: (values: Readonly<Record<string,string>>) => Promise<void>,
  initial: Readonly<Record<string,string>> = {}): HTMLFormElement {
  validateUiSchema(schema);
  const form = document.createElement("form");
  form.className = "form-grid";
  form.autocomplete = "off";
  const controls = new Map<string,HTMLElement>();
  const areas = new Map<string,HTMLDivElement>();
  for (const field of schema.fields) {
    const area = document.createElement("div");
    area.className = "form-field";
    const label = document.createElement("label");
    label.htmlFor = `field-${schema.id}-${field.name}`;
    label.textContent = field.label;
    const input = field.kind === "select" ? document.createElement("select")
      : field.kind === "textarea" ? document.createElement("textarea") : document.createElement("input");
    input.id = label.htmlFor; input.name = field.name; input.required = field.required === true;
    if (input instanceof HTMLInputElement) {
      input.type = field.kind === "password" ? "password" : field.kind === "integer" ? "number" : field.kind === "checkbox" ? "checkbox" : "text";
      if (field.kind === "checkbox") input.checked = initial[field.name] === "true";
      else if (field.kind !== "password") input.value = initial[field.name] ?? "";
    }
    if (input instanceof HTMLTextAreaElement) { input.rows = 4; input.value = initial[field.name] ?? ""; }
    if (input instanceof HTMLSelectElement) {
      input.add(new Option("请选择", ""));
      for (const option of field.options ?? []) input.add(new Option(option.label,option.value));
      input.value = initial[field.name] ?? "";
    }
    area.append(label,input);
    if (field.help) { const help=document.createElement("small"); help.textContent=field.help; area.append(help); }
    form.append(area); controls.set(field.name,input);areas.set(field.name,area);
  }
  const update = () => {
    for (const field of schema.fields) {
      const parent=field.visibleWhen ? controls.get(field.visibleWhen.field) as HTMLSelectElement | undefined : undefined;
      const visible=!field.visibleWhen || (!!parent && !parent.disabled && parent.value===field.visibleWhen.value);
      const area=areas.get(field.name)!;
      area.hidden=!visible;
      (controls.get(field.name) as HTMLInputElement | HTMLSelectElement).disabled=!visible;
    }
  };
  form.addEventListener("change",update); update();
  const button=document.createElement("button");button.type="submit";button.textContent=submitLabel;form.append(button);
  form.addEventListener("submit",event=>{
    event.preventDefault();
    if (!form.reportValidity()) return;
    const values: Record<string,string>={};
    for(const [key,control] of controls) {
      if ((control as HTMLInputElement).disabled) continue;
      const input=control as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      values[key]=input instanceof HTMLInputElement && input.type === "checkbox" ? String(input.checked) : input.value;
    }
    button.disabled=true;
    void onSubmit(values).finally(()=>{button.disabled=false;});
  });
  return form;
}
