#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = join(HERE, "evidence.schema.json");
const CATALOG_PATH = join(HERE, "scenarios", "catalog.json");
const scopeOrder = ["local", "integration", "e2", "e3", "release"];
const sha40 = /^[0-9a-f]{40}$/;

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

function semanticDigest(value) {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

function jsonEqual(a, b) {
  return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
}

function matchesType(value, type) {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

/**
 * Dependency-free interpreter for the JSON-Schema keywords used by the checked-in
 * evidence schema. The schema file is the canonical structural authority; this
 * function intentionally contains no duplicated field list or evidence shape.
 */
function validateSchema(value, schema, path = "$", errors = []) {
  if (!schema || typeof schema !== "object" || Object.keys(schema).length === 0) return errors;

  if (Array.isArray(schema.anyOf)) {
    const branchErrors = schema.anyOf.map((branch) => validateSchema(value, branch, path, []));
    if (!branchErrors.some((candidate) => candidate.length === 0)) {
      errors.push(`${path}: value does not match anyOf schema branches`);
      return errors;
    }
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((type) => matchesType(value, type))) {
      errors.push(`${path}: expected type ${allowed.join("|")}`);
      return errors;
    }
  }

  if (schema.const !== undefined && !jsonEqual(value, schema.const)) {
    errors.push(`${path}: value must equal schema const`);
  }
  if (schema.enum && !schema.enum.some((candidate) => jsonEqual(value, candidate))) {
    errors.push(`${path}: value is not in schema enum`);
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: string shorter than minLength ${schema.minLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: string does not match pattern ${schema.pattern}`);
    }
  }

  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) {
    errors.push(`${path}: number below minimum ${schema.minimum}`);
  }

  if (Array.isArray(value)) {
    if (schema.uniqueItems) {
      const seen = new Set();
      for (const [i, item] of value.entries()) {
        const key = JSON.stringify(stable(item));
        if (seen.has(key)) errors.push(`${path}[${i}]: duplicate item violates uniqueItems`);
        seen.add(key);
      }
    }
    if (schema.items && typeof schema.items === "object") {
      value.forEach((item, i) => validateSchema(item, schema.items, `${path}[${i}]`, errors));
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) errors.push(`${path}: missing required property ${key}`);
    }
    for (const [key, child] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        validateSchema(child, properties[key], `${path}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: additional property is not allowed`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        validateSchema(child, schema.additionalProperties, `${path}.${key}`, errors);
      }
    }
  }

  return errors;
}

function collectStrings(value, path = "$", out = []) {
  if (typeof value === "string") out.push({ path, value });
  else if (Array.isArray(value)) value.forEach((v, i) => collectStrings(v, `${path}[${i}]`, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) collectStrings(v, `${path}.${k}`, out);
  }
  return out;
}

function collectKeys(value, path = "$", out = []) {
  if (Array.isArray(value)) value.forEach((v, i) => collectKeys(v, `${path}[${i}]`, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push({ path: `${path}.${k}`, key: k });
      collectKeys(v, `${path}.${k}`, out);
    }
  }
  return out;
}

function secretFindings(evidence) {
  const findings = [];
  const forbiddenKey = /(^|[_-])(password|passwd|secret|private[_-]?key|access[_-]?key|security[_-]?token|authorization|cookie|credential)([_-]|$)/i;
  for (const entry of collectKeys(evidence)) {
    if (forbiddenKey.test(entry.key)) findings.push(`${entry.path}: secret-shaped field name`);
  }
  const patterns = [
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private-key material"],
    [/\bBearer\s+[A-Za-z0-9._~+\/-]+=*\b/i, "bearer credential"],
    [/[?&](?:X-Amz-Signature|Signature|OSSAccessKeyId|AccessKeyId|SecurityToken)=/i, "signed URL or cloud credential"],
    [/\bAKIA[0-9A-Z]{16}\b/, "AWS-style access key"],
  ];
  for (const entry of collectStrings(evidence)) {
    for (const [pattern, label] of patterns) {
      if (pattern.test(entry.value)) findings.push(`${entry.path}: ${label}`);
    }
  }
  return findings;
}

function validateEnvelopeSemantics(e, scenario) {
  const errors = [];
  const actual = scopeOrder.indexOf(e.scope);
  const minimum = scopeOrder.indexOf(scenario.minimum_scope);
  const catalogVersion = String(scenario.version ?? "1");
  const isMeasuredVerdict = e.verdict === "PASS" || e.verdict === "FAIL";

  if (String(e.scenario_version ?? "") !== catalogVersion) {
    errors.push(`scenario_version ${String(e.scenario_version)} does not match catalog version ${catalogVersion}`);
  }

  if (Array.isArray(e.real_under_test) && typeof e.profile?.real_under_test === "boolean") {
    const hasReal = e.real_under_test.length > 0;
    if (hasReal !== e.profile.real_under_test) {
      errors.push("profile.real_under_test must match whether real_under_test[] is non-empty");
    }
  }

  if (e.verdict === "NOT_APPLICABLE" && (!Array.isArray(e.limitations) || e.limitations.length === 0)) {
    errors.push("NOT_APPLICABLE evidence requires at least one explicit limitation/applicability reason");
  }

  if (actual < minimum && e.verdict !== "BLOCKED" && e.verdict !== "NOT_APPLICABLE") {
    errors.push(`scenario ${scenario.id} requires ${scenario.minimum_scope}; ${e.scope} evidence cannot claim ${e.verdict}`);
  }
  if (actual < minimum && e.verdict === "BLOCKED" && !String(e.profile?.blocked_reason ?? "").trim()) {
    errors.push("below-minimum-scope BLOCKED evidence must include profile.blocked_reason");
  }

  if (e.scope === "e3" && isMeasuredVerdict) {
    if (e.profile?.real_under_test !== true || !Array.isArray(e.real_under_test) || e.real_under_test.length === 0) {
      errors.push("E3 PASS/FAIL requires non-empty real_under_test[] and profile.real_under_test=true");
    }
    if (!String(e.profile?.environment_id ?? "").trim()) errors.push("E3 PASS/FAIL requires profile.environment_id");
    if (!String(e.profile?.component_identity ?? "").trim()) errors.push("E3 PASS/FAIL requires profile.component_identity");
  }

  if (e.scope === "release") {
    if (!sha40.test(String(e.source?.candidate_sha ?? ""))) errors.push("release evidence requires exact source.candidate_sha");
    if (isMeasuredVerdict && (e.profile?.real_under_test !== true || !Array.isArray(e.real_under_test) || e.real_under_test.length === 0)) {
      errors.push("release PASS/FAIL requires non-empty real_under_test[] and profile.real_under_test=true");
    }
  }

  for (const field of ["started_at", "finished_at"]) {
    const value = e.timestamps?.[field];
    if (value != null && (typeof value !== "string" || Number.isNaN(Date.parse(value)))) {
      errors.push(`timestamps.${field} must be null or a parseable timestamp`);
    }
  }

  return errors;
}

function validateOne(path, catalog, schema) {
  const evidence = JSON.parse(readFileSync(path, "utf8"));
  const scenario = catalog.scenarios.find((s) => s.id === evidence.scenario_id);
  const errors = [...validateSchema(evidence, schema), ...secretFindings(evidence)];
  if (!scenario) errors.push(`unknown scenario_id: ${String(evidence.scenario_id)}`);
  else errors.push(...validateEnvelopeSemantics(evidence, scenario));
  return {
    file: path,
    valid: errors.length === 0,
    errors,
    semantic_sha256: semanticDigest(evidence),
    scenario: scenario?.id ?? null,
    scenario_version: evidence.scenario_version ?? null,
    component: evidence.component ?? null,
    scope: evidence.scope ?? null,
    verdict: evidence.verdict ?? null,
    real_under_test: Array.isArray(evidence.real_under_test) ? evidence.real_under_test.length : null,
    fakes: Array.isArray(evidence.fakes) ? evidence.fakes.length : null,
  };
}

const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
const catalog = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));
const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("usage: node verify/harness/validate-evidence.mjs <evidence.json> [...]");
  process.exit(2);
}

let failed = false;
for (const arg of args) {
  try {
    const result = validateOne(resolve(arg), catalog, schema);
    console.log(JSON.stringify(result));
    if (!result.valid) failed = true;
  } catch (error) {
    failed = true;
    console.log(JSON.stringify({ file: arg, valid: false, errors: [error instanceof Error ? error.message : String(error)] }));
  }
}
process.exitCode = failed ? 1 : 0;
