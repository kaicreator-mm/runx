#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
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

function validateShape(e) {
  const errors = [];
  const required = ["schema_version", "scenario_id", "scope", "verdict", "source", "profile", "identities", "observations", "actions", "sanitization"];
  for (const key of required) if (!(key in e)) errors.push(`missing required field: ${key}`);
  if (e.schema_version !== "1") errors.push("schema_version must be 1");
  if (!/^[A-Z0-9][A-Z0-9_.-]{2,127}$/.test(String(e.scenario_id ?? ""))) errors.push("invalid scenario_id");
  if (!scopeOrder.includes(e.scope)) errors.push(`invalid scope: ${String(e.scope)}`);
  if (!["PASS", "FAIL", "BLOCKED"].includes(e.verdict)) errors.push(`invalid verdict: ${String(e.verdict)}`);
  if (!e.source || typeof e.source !== "object") errors.push("source must be object");
  else {
    if (e.source.repository !== "kaicreator-mm/runx") errors.push("source.repository must be kaicreator-mm/runx");
    if (!sha40.test(String(e.source.sha ?? ""))) errors.push("source.sha must be exact 40-hex SHA");
    if (e.source.tree != null && !sha40.test(String(e.source.tree))) errors.push("source.tree must be null or exact 40-hex SHA");
    if (e.source.candidate_sha != null && !sha40.test(String(e.source.candidate_sha))) errors.push("source.candidate_sha must be null or exact 40-hex SHA");
  }
  if (!e.profile || typeof e.profile !== "object") errors.push("profile must be object");
  else {
    if (!String(e.profile.id ?? "").trim()) errors.push("profile.id is required");
    if (typeof e.profile.real_under_test !== "boolean") errors.push("profile.real_under_test must be boolean");
  }
  if (!e.identities || Array.isArray(e.identities) || typeof e.identities !== "object") errors.push("identities must be object");
  if (!Array.isArray(e.observations)) errors.push("observations must be array");
  if (!Array.isArray(e.actions)) errors.push("actions must be array");
  if (e.sanitization?.status !== "PASS") errors.push("sanitization.status must be PASS");
  return errors;
}

function validateStrength(e, scenario) {
  const errors = [];
  const actual = scopeOrder.indexOf(e.scope);
  const minimum = scopeOrder.indexOf(scenario.minimum_scope);
  if (actual < minimum && e.verdict !== "BLOCKED") {
    errors.push(`scenario ${scenario.id} requires ${scenario.minimum_scope}; ${e.scope} evidence cannot claim ${e.verdict}`);
  }
  if (actual < minimum && e.verdict === "BLOCKED" && !String(e.profile?.blocked_reason ?? "").trim()) {
    errors.push("below-minimum-scope BLOCKED evidence must include profile.blocked_reason");
  }
  if (e.scope === "e3" && e.verdict !== "BLOCKED") {
    if (e.profile?.real_under_test !== true) errors.push("E3 PASS/FAIL requires profile.real_under_test=true");
    if (!String(e.profile?.environment_id ?? "").trim()) errors.push("E3 PASS/FAIL requires profile.environment_id");
    if (!String(e.profile?.component_identity ?? "").trim()) errors.push("E3 PASS/FAIL requires profile.component_identity");
  }
  if (e.scope === "release") {
    if (!sha40.test(String(e.source?.candidate_sha ?? ""))) errors.push("release evidence requires exact source.candidate_sha");
    if (e.profile?.real_under_test !== true) errors.push("release evidence requires profile.real_under_test=true");
  }
  return errors;
}

function validateActions(e) {
  const errors = [];
  for (const [i, action] of (e.actions ?? []).entries()) {
    if (!action || typeof action !== "object") errors.push(`actions[${i}] must be object`);
    else if (!Number.isInteger(action.count) || action.count < 0) errors.push(`actions[${i}].count must be non-negative integer`);
  }
  return errors;
}

function validateOne(path, catalog) {
  const evidence = JSON.parse(readFileSync(path, "utf8"));
  const scenario = catalog.scenarios.find((s) => s.id === evidence.scenario_id);
  const errors = [...validateShape(evidence), ...secretFindings(evidence), ...validateActions(evidence)];
  if (!scenario) errors.push(`unknown scenario_id: ${String(evidence.scenario_id)}`);
  else errors.push(...validateStrength(evidence, scenario));
  return {
    file: path,
    valid: errors.length === 0,
    errors,
    semantic_sha256: semanticDigest(evidence),
    scenario: scenario?.id ?? null,
    scope: evidence.scope ?? null,
    verdict: evidence.verdict ?? null,
  };
}

const catalog = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));
const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("usage: node verify/harness/validate-evidence.mjs <evidence.json> [...]");
  process.exit(2);
}

let failed = false;
for (const arg of args) {
  try {
    const result = validateOne(resolve(arg), catalog);
    console.log(JSON.stringify(result));
    if (!result.valid) failed = true;
  } catch (error) {
    failed = true;
    console.log(JSON.stringify({ file: arg, valid: false, errors: [error instanceof Error ? error.message : String(error)] }));
  }
}
process.exitCode = failed ? 1 : 0;
