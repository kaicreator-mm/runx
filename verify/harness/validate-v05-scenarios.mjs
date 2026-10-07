#!/usr/bin/env node
/**
 * T-009 v0.5 critical-journey harness validator (runx#177).
 *
 * Dependency-free Node script that fails closed with precise reasons on:
 *   T009-SELF-01  every v0.5 scenario parses against its own definition schema
 *   T009-SELF-02  every scenario declares >= 1 positive and >= 1 negative oracle
 *   T009-SELF-03  every referenced fixture exists and its SHA-256 matches the manifest
 *   T009-SELF-04  every journey's sample evidence validates against the FROZEN
 *                 verify/harness/evidence.schema.json with the canonical NOT_RUN
 *                 representation and explicit proven/not-proven fields
 * plus fixture determinism scans, T-001 envelope-shape checks for event fixtures
 * and the recorded fixture cross-checks (OCI digests, npm SRI, PyPI hashes, tenant pair).
 *
 * Validation-only material: this script defines no production behavior, never
 * imports production code and never claims a real-host result. The evidence
 * schema file is read as the frozen structural authority and is never modified.
 *
 * The frozen envelope verdict enum is PASS|FAIL|BLOCKED|NOT_APPLICABLE. The
 * canonical machine representation of "journey not executed" used here is
 * verdict=BLOCKED + identities.run_state="NOT_RUN" + profile.blocked_reason
 * prefixed "NOT_RUN:" + null timestamps (see fixtures/v0.5/README.md).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HARNESS_DIR, "..", "..");
export const CATALOG_PATH = join(HARNESS_DIR, "scenarios", "v0.5-catalog.json");
export const FROZEN_SCHEMA_PATH = join(HARNESS_DIR, "evidence.schema.json");
export const FIXTURES_DIR = join(HARNESS_DIR, "fixtures", "v0.5");
export const SAMPLES_DIR = join(HARNESS_DIR, "samples", "v0.5");

export const REQUIRED_SCENARIO_IDS = [
  "CJ-V05-OCI-REPLACEMENT",
  "CJ-V05-NPM-COLD",
  "CJ-V05-PYPI-COLD",
  "CJ-V05-NATIVE-DELEGATION",
  "CJ-V05-PRIVATE-ISOLATION",
  "CJ-V05-SHARED-UNAVAILABLE",
  "CJ-V05-NO-SAFE-SOURCE",
  "CJ-V05-PRESSURE",
  "CJ-V05-NEGATIVE-VALUE-BYPASS",
  "CJ-V05-DISABLED",
];

export const EXPECTED_L2_SECTIONS = {
  "CJ-V05-OCI-REPLACEMENT": "17.2",
  "CJ-V05-NPM-COLD": "17.3",
  "CJ-V05-PYPI-COLD": "17.4",
  "CJ-V05-NATIVE-DELEGATION": "17.5",
  "CJ-V05-PRIVATE-ISOLATION": "17.6",
  "CJ-V05-SHARED-UNAVAILABLE": "17.7",
  "CJ-V05-NO-SAFE-SOURCE": "17.8",
  "CJ-V05-PRESSURE": "17.9",
  "CJ-V05-NEGATIVE-VALUE-BYPASS": "17.10",
  "CJ-V05-DISABLED": "17.11",
};

export const BINDING_IDS = [
  "repo_sha_tree",
  "tool_versions",
  "source_endpoints_and_network_policy",
  "tenant_scope_policy",
  "cold_clean_worker_preparation",
  "immutable_identities_requested",
];

export const METRIC_IDS = [
  "origin_metadata_control_bytes",
  "origin_immutable_body_bytes",
  "shared_served_bytes",
  "native_local_reuse_observations",
  "physical_retained_bytes_before_after",
  "eviction_refetch_bytes",
  "failure_bypass_reasons",
];

export const SENTINEL_TIMESTAMP = "1970-01-01T00:00:00Z";
export const RESOURCE_REUSE_CONTRACT_VERSION = "0.5.0-resource-reuse-r1";
const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const SCOPE_ORDER = ["local", "integration", "e2", "e3", "release"];

/** Closed T-001 vocabularies (reference copy; the frozen authority is packages/contracts/src/resource-reuse.ts). */
const ENVELOPE_EVENT_TYPES = [
  "reuse.requested", "reuse.native_observed", "reuse.resolution_required", "reuse.shared_lookup",
  "reuse.shared_serve", "reuse.shared_miss", "reuse.origin_decision", "reuse.origin_fetch",
  "reuse.admission", "reuse.bypass", "reuse.integrity_reject", "reuse.auth_reject",
  "reuse.policy_reject", "reuse.evict", "reuse.refetch_after_eviction", "reuse.storage_snapshot",
];
const ENVELOPE_PATHS = ["native", "shared", "origin", "bypass", "failure"];
const ENVELOPE_VERDICTS = ["native_hit", "shared_lookup_hit", "shared_lookup_miss", "origin_only", "bypass", "reject", "failure"];
const ENVELOPE_REASONS = [
  "native_hit", "shared_object_available", "shared_object_missing", "shared_object_unavailable",
  "reuse_policy_not_eligible", "reuse_disabled", "no_safe_shared_source", "budget_not_permitted",
  "mutable_reference_requires_resolution", "integrity_mismatch", "scope_not_authorized",
  "unsafe_source", "origin_denied", "origin_unavailable", "auth_failure", "resolution_failed",
];
const ENVELOPE_EVICTION_REASONS = ["storage_quota", "storage_pressure", "ttl_expired", "manual_policy", "tenant_policy"];
const ENVELOPE_DESTINATION_CATEGORIES = ["public_origin", "tenant_private_origin", "shared_internal"];
const ENVELOPE_BUDGET_VERDICTS = ["within_budget", "budget_exceeded", "not_evaluated"];
const ENVELOPE_MEASUREMENT_QUALITIES = ["exact", "observed", "estimated", "not_measured"];
const ENVELOPE_ECOSYSTEMS = ["oci", "npm", "pypi"];
const ENVELOPE_OBJECT_KINDS = ["oci_manifest", "oci_blob", "buildkit_cache_record", "npm_tarball", "pypi_wheel", "pypi_sdist"];
const ENVELOPE_SHARING_SCOPES = ["shared_public", "tenant_private", "local_ephemeral"];
/** verdict -> allowed reasons (REUSE_VERDICT_REASONS in T-001). */
const VERDICT_REASONS = {
  native_hit: ["native_hit"],
  shared_lookup_hit: ["shared_object_available"],
  shared_lookup_miss: ["shared_object_missing", "shared_object_unavailable"],
  origin_only: ["reuse_policy_not_eligible", "no_safe_shared_source", "budget_not_permitted", "mutable_reference_requires_resolution"],
  bypass: ["reuse_disabled", "shared_object_unavailable"],
  reject: ["integrity_mismatch", "scope_not_authorized", "unsafe_source"],
  failure: ["origin_denied", "origin_unavailable", "auth_failure", "resolution_failed"],
};
const ENVELOPE_REQUIRED_KEYS = [
  "contract_version", "event", "timestamp", "operation_id", "workload_id", "tenant_id",
  "ecosystem", "object_kind", "identity_fingerprint", "source_authority_id", "sharing_scope",
  "locality", "path", "verdict", "reason_code", "metadata_control_bytes", "artifact_body_bytes",
  "shared_bytes_served", "native_local_bytes_observed", "physical_retained_delta_bytes",
  "current_measured_physical_bytes", "measurement_quality",
];
const ENVELOPE_OPTIONAL_KEYS = ["eviction_reason", "network_destination_category", "budget_verdict"];

// ---------------------------------------------------------------------------
// Small dep-free JSON-Schema-subset interpreter (same keyword coverage style as
// validate-evidence.mjs; the schema file stays the canonical authority).
// ---------------------------------------------------------------------------

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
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

export function validateSchema(value, schema, path = "$", errors = []) {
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
    errors.push(`${path}: value must equal schema const ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum && !schema.enum.some((candidate) => jsonEqual(value, candidate))) {
    errors.push(`${path}: value is not in schema enum [${schema.enum.map((v) => JSON.stringify(v)).join(", ")}]`);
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
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: array has fewer than minItems ${schema.minItems}`);
    }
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

// ---------------------------------------------------------------------------
// v0.5 scenario catalog definition schema (T009-SELF-01)
// ---------------------------------------------------------------------------

const BINDING_METRIC_ITEM = (idProperty) => ({
  type: "object",
  additionalProperties: false,
  required: [idProperty, "requirement"],
  properties: {
    [idProperty]: { type: "string", minLength: 1 },
    requirement: { type: "string", minLength: 1 },
  },
});

const POSITIVE_ORACLE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "expectation", "predicate", "l2_reference"],
  properties: {
    id: { type: "string", minLength: 1 },
    expectation: { type: "string", minLength: 1 },
    predicate: { type: "string", minLength: 1 },
    l2_reference: { type: "string", minLength: 1 },
  },
};

const NEGATIVE_ORACLE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "expectation", "predicate", "failure_semantics", "l2_reference"],
  properties: {
    id: { type: "string", minLength: 1 },
    expectation: { type: "string", minLength: 1 },
    predicate: { type: "string", minLength: 1 },
    failure_semantics: { enum: ["fail_closed", "fail_open"] },
    l2_reference: { type: "string", minLength: 1 },
  },
};

const SCENARIO_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "scenario_id", "family", "version", "minimum_scope", "l2_reference", "summary",
    "binding_notes", "metric_notes", "required_bindings", "required_metrics", "fixtures",
    "oracles", "proven_not_proven_template",
  ],
  properties: {
    scenario_id: { type: "string", pattern: "^CJ-V05-[A-Z][A-Z0-9-]{2,63}$" },
    family: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{1,63}$" },
    version: { type: "integer", minimum: 1 },
    minimum_scope: { enum: SCOPE_ORDER },
    l2_reference: { type: "string", pattern: "^1[27]\\.[0-9]+$" },
    summary: { type: "string", minLength: 1 },
    binding_notes: { type: "string" },
    metric_notes: { type: "string" },
    required_bindings: { type: "array", minItems: 6, uniqueItems: true, items: BINDING_METRIC_ITEM("binding_id") },
    required_metrics: { type: "array", minItems: 7, uniqueItems: true, items: BINDING_METRIC_ITEM("metric_id") },
    fixtures: {
      type: "array", minItems: 1, uniqueItems: true,
      items: { type: "string", pattern: "^verify/harness/fixtures/v0\\.5/" },
    },
    oracles: {
      type: "object",
      additionalProperties: false,
      required: ["positive", "negative"],
      properties: {
        positive: { type: "array", minItems: 1, uniqueItems: true, items: POSITIVE_ORACLE_SCHEMA },
        negative: { type: "array", minItems: 1, uniqueItems: true, items: NEGATIVE_ORACLE_SCHEMA },
      },
    },
    proven_not_proven_template: {
      type: "object",
      additionalProperties: false,
      required: ["proven", "not_proven", "environment_identity", "environment_vs_defect"],
      properties: {
        proven: { type: "array", items: { type: "string" } },
        not_proven: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
        environment_identity: { type: "string" },
        environment_vs_defect: {
          type: "object",
          additionalProperties: false,
          required: ["allowed_classifications", "guidance"],
          properties: {
            allowed_classifications: {
              type: "array", minItems: 2, uniqueItems: true,
              items: { enum: ["ENVIRONMENT_LIMITATION", "DEFECT"] },
            },
            guidance: { type: "string", minLength: 1 },
          },
        },
      },
    },
  },
};

const CATALOG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "schema_version", "catalog_id", "task", "authority", "scope_floor",
    "binding_ids", "metric_ids", "not_run_convention", "scenarios",
  ],
  properties: {
    schema_version: { const: "1" },
    catalog_id: { type: "string", minLength: 1 },
    task: { type: "string", minLength: 1 },
    authority: {
      type: "object",
      additionalProperties: false,
      required: ["l2", "l2_frozen_blob", "sections", "event_contract"],
      properties: {
        l2: { type: "string", minLength: 1 },
        l2_frozen_blob: { type: "string", pattern: "^[0-9a-f]{40}$" },
        sections: { type: "array", minItems: 1, items: { type: "string" } },
        event_contract: { type: "string", minLength: 1 },
      },
    },
    scope_floor: { enum: SCOPE_ORDER },
    binding_ids: { type: "array", minItems: 6, uniqueItems: true, items: { type: "string" } },
    metric_ids: { type: "array", minItems: 7, uniqueItems: true, items: { type: "string" } },
    not_run_convention: {
      type: "object",
      additionalProperties: false,
      required: ["statement", "real_host_execution"],
      properties: {
        statement: { type: "string", minLength: 1 },
        real_host_execution: { const: "NOT_RUN" },
      },
    },
    scenarios: { type: "array", minItems: 10, uniqueItems: false, items: SCENARIO_SCHEMA },
  },
};

// ---------------------------------------------------------------------------
// T009-SELF-01 / T009-SELF-02: scenario catalog validation
// ---------------------------------------------------------------------------

function sameSet(actual, expected, label, errors) {
  const missing = expected.filter((id) => !actual.includes(id));
  const extra = actual.filter((id) => !expected.includes(id));
  if (missing.length) errors.push(`${label}: missing ${JSON.stringify(missing)}`);
  if (extra.length) errors.push(`${label}: unexpected ${JSON.stringify(extra)}`);
}

/**
 * Validates the v0.5 catalog against its definition schema plus the frozen
 * scenario-id/l2-section/binding/metric mappings.
 */
export function validateScenarioCatalog(catalog) {
  const errors = validateSchema(catalog, CATALOG_SCHEMA, "catalog");
  if (errors.length) return { errors, scenarios: [] };

  const scenarios = catalog.scenarios;
  sameSet(
    scenarios.map((s) => s.scenario_id),
    REQUIRED_SCENARIO_IDS,
    "catalog.scenarios scenario_id set",
    errors,
  );

  sameSet(catalog.binding_ids, BINDING_IDS, "catalog.binding_ids", errors);
  sameSet(catalog.metric_ids, METRIC_IDS, "catalog.metric_ids", errors);

  const oracleIds = new Set();
  for (const scenario of scenarios) {
    const id = scenario.scenario_id;
    if (EXPECTED_L2_SECTIONS[id] !== undefined && scenario.l2_reference !== EXPECTED_L2_SECTIONS[id]) {
      errors.push(`${id}: l2_reference ${scenario.l2_reference} does not match frozen L2 section ${EXPECTED_L2_SECTIONS[id]}`);
    }
    if (scenario.minimum_scope !== catalog.scope_floor) {
      errors.push(`${id}: minimum_scope ${scenario.minimum_scope} must equal catalog scope_floor ${catalog.scope_floor}`);
    }
    sameSet(
      scenario.required_bindings.map((b) => b.binding_id),
      BINDING_IDS,
      `${id}.required_bindings`,
      errors,
    );
    sameSet(
      scenario.required_metrics.map((m) => m.metric_id),
      METRIC_IDS,
      `${id}.required_metrics`,
      errors,
    );
    scenario.oracles.positive.forEach((oracle, i) => {
      const expectedId = `${id}-P${i + 1}`;
      if (oracle.id !== expectedId) errors.push(`${id}: positive oracle ${i} id ${oracle.id} must be ${expectedId}`);
      if (oracleIds.has(oracle.id)) errors.push(`${id}: duplicate oracle id ${oracle.id}`);
      oracleIds.add(oracle.id);
    });
    scenario.oracles.negative.forEach((oracle, i) => {
      const expectedId = `${id}-N${i + 1}`;
      if (oracle.id !== expectedId) errors.push(`${id}: negative oracle ${i} id ${oracle.id} must be ${expectedId}`);
      if (oracleIds.has(oracle.id)) errors.push(`${id}: duplicate oracle id ${oracle.id}`);
      oracleIds.add(oracle.id);
    });
    const guidance = scenario.proven_not_proven_template.environment_vs_defect.guidance;
    if (!guidance.includes("ENVIRONMENT_LIMITATION") || !guidance.includes("DEFECT")) {
      errors.push(`${id}: environment_vs_defect guidance must distinguish ENVIRONMENT_LIMITATION from DEFECT`);
    }
    const uniqueFixtures = new Set(scenario.fixtures);
    if (uniqueFixtures.size !== scenario.fixtures.length) {
      errors.push(`${id}: fixtures list contains duplicates`);
    }
  }

  return { errors, scenarios };
}

/** T009-SELF-02: every scenario declares >= 1 positive and >= 1 negative oracle. */
export function validateOraclePresence(catalog) {
  const errors = [];
  if (!catalog || !Array.isArray(catalog.scenarios)) {
    return { errors: ["catalog.scenarios is not an array"], counts: [] };
  }
  const counts = [];
  for (const scenario of catalog.scenarios) {
    const positive = Array.isArray(scenario.oracles?.positive) ? scenario.oracles.positive.length : 0;
    const negative = Array.isArray(scenario.oracles?.negative) ? scenario.oracles.negative.length : 0;
    counts.push({ scenario_id: scenario.scenario_id, positive, negative });
    if (positive < 1) errors.push(`${scenario.scenario_id}: needs at least 1 positive oracle, found ${positive}`);
    if (negative < 1) errors.push(`${scenario.scenario_id}: needs at least 1 negative/failure oracle, found ${negative}`);
  }
  return { errors, counts };
}

// ---------------------------------------------------------------------------
// T009-SELF-03: fixture existence + manifest hash match (+ determinism scan)
// ---------------------------------------------------------------------------

/** Hashes are computed over LF-normalized content so byte-stability is checkout-independent. */
export function lfNormalize(buffer) {
  return Buffer.from(buffer.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
}

export function sha256Lf(buffer) {
  return createHash("sha256").update(lfNormalize(buffer)).digest("hex");
}

function sha1Lf(buffer) {
  return createHash("sha1").update(lfNormalize(buffer)).digest("hex");
}

function sha512SriLf(buffer) {
  return "sha512-" + createHash("sha512").update(lfNormalize(buffer)).digest("base64");
}

export function referencedFixturePaths(catalog) {
  const refs = new Set();
  for (const scenario of catalog.scenarios ?? []) {
    for (const ref of scenario.fixtures ?? []) refs.add(ref);
  }
  return refs;
}

function walkFixtureFiles(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (statSync(full).isDirectory()) out.push(...walkFixtureFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

/** Manifest integrity: existence, hash and byte-length match, bidirectional coverage. */
export function validateFixtureManifest(manifest, filesOnDisk, catalog) {
  const errors = [];
  const structural = validateSchema(manifest, {
    type: "object",
    additionalProperties: false,
    required: ["schema_version", "manifest_id", "task", "determinism", "files", "cross_checks"],
    properties: {
      schema_version: { const: "1" },
      manifest_id: { type: "string", minLength: 1 },
      task: { type: "string", minLength: 1 },
      determinism: {
        type: "object",
        additionalProperties: false,
        required: ["rule", "hash_convention", "sentinel_timestamp", "contract_version", "forbidden"],
        properties: {
          rule: { type: "string", minLength: 1 },
          hash_convention: { type: "string", minLength: 1 },
          sentinel_timestamp: { type: "string", minLength: 1 },
          contract_version: { type: "string", minLength: 1 },
          forbidden: { type: "array", minItems: 1, items: { type: "string" } },
        },
      },
      files: { type: "object", additionalProperties: { type: "object" } },
      cross_checks: { type: "object" },
    },
  }, "manifest");
  errors.push(...structural);
  if (structural.length) return { errors, checked: 0 };

  if (!manifest.determinism.hash_convention.includes("LF-normalized")) {
    errors.push("manifest.determinism.hash_convention must document LF-normalized hashing");
  }
  if (manifest.determinism.sentinel_timestamp !== SENTINEL_TIMESTAMP) {
    errors.push(`manifest.determinism.sentinel_timestamp must be ${SENTINEL_TIMESTAMP}`);
  }
  if (manifest.determinism.contract_version !== RESOURCE_REUSE_CONTRACT_VERSION) {
    errors.push(`manifest.determinism.contract_version must be ${RESOURCE_REUSE_CONTRACT_VERSION}`);
  }

  const entries = manifest.files ?? {};
  const referenced = [...referencedFixturePaths(catalog)]
    .map((abs) => abs.replace(/^verify\/harness\/fixtures\/v0\.5\//, ""))
    .filter((rel) => !["manifest.json", "README.md"].includes(rel));

  for (const [rel, record] of Object.entries(entries)) {
    const bytes = filesOnDisk.get(rel);
    if (bytes === undefined) {
      errors.push(`manifest.files.${rel}: file missing on disk`);
      continue;
    }
    const normalized = lfNormalize(bytes);
    const hash = createHash("sha256").update(normalized).digest("hex");
    if (record.sha256 !== hash) {
      errors.push(`manifest.files.${rel}: sha256 mismatch (manifest ${record.sha256} != actual ${hash})`);
    }
    if (record.bytes !== normalized.byteLength) {
      errors.push(`manifest.files.${rel}: bytes mismatch (manifest ${record.bytes} != actual ${normalized.byteLength})`);
    }
  }

  for (const rel of referenced) {
    if (!Object.prototype.hasOwnProperty.call(entries, rel)) {
      errors.push(`fixture ${rel}: referenced by a scenario but absent from manifest.files`);
    }
  }

  const manifestCovered = new Set(Object.keys(entries));
  for (const rel of filesOnDisk.keys()) {
    if (!manifestCovered.has(rel)) {
      errors.push(`fixture ${rel}: present on disk but absent from manifest.files`);
    }
  }

  return { errors, checked: Object.keys(entries).length, referenced: referenced.length };
}

const FORBIDDEN_KEY = /(^|[_-])(password|passwd|secret|private[_-]?key|access[_-]?key|security[_-]?token|authorization|cookie|credential)([_-]|$)/i;
/**
 * Exact key allowlist for the fixture determinism scan: `authorization_class`
 * is the bounded T-001 policy enum ("public" | "tenant_private"), not a
 * credential; its name merely contains the word "authorization".
 */
const SCAN_KEY_ALLOWLIST = new Set(["authorization_class"]);
const DYNAMIC_KEY = /(generated|random|uuid|nonce)/i;
const TIMEISH_KEY = /(^|_)(at|time|ts|date)$/i;

function walkJson(value, visit, path = "$") {
  if (Array.isArray(value)) {
    value.forEach((item, i) => walkJson(item, visit, `${path}[${i}]`));
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      visit(path, key, child);
      walkJson(child, visit, `${path}.${key}`);
    }
  }
}

const ISO_IN_STRING = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/;

/** Determinism/sanitization scan over fixture payload content. */
export function scanFixtureDeterminism(rel, bytes) {
  const errors = [];
  let parsed = null;
  const text = bytes.toString("utf8");
  if (rel.endsWith(".json")) {
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return [`${rel}: unparsable JSON fixture (${error.message})`];
    }
  }
  const isoMatches = text.match(new RegExp(ISO_IN_STRING.source, "g")) ?? [];
  for (const match of isoMatches) {
    if (match !== SENTINEL_TIMESTAMP) {
      errors.push(`${rel}: non-sentinel timestamp ${match} (only ${SENTINEL_TIMESTAMP} is allowed)`);
    }
  }
  if (parsed !== null) {
    walkJson(parsed, (path, key, value) => {
      if (SCAN_KEY_ALLOWLIST.has(key)) return;
      if (FORBIDDEN_KEY.test(key)) errors.push(`${path}.${key}: secret-shaped field name`);
      if (DYNAMIC_KEY.test(key)) errors.push(`${path}.${key}: dynamic-content-shaped field name`);
      if (key !== "timestamp" && TIMEISH_KEY.test(key) && value !== null && value !== undefined) {
        errors.push(`${path}.${key}: time-ish field must be null or use the documented timestamp key`);
      }
      if (key === "timestamp" && value !== SENTINEL_TIMESTAMP) {
        errors.push(`${path}.${key}: must be the sentinel ${SENTINEL_TIMESTAMP}`);
      }
    });
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Event envelope checks (T-001 shape, reference copy — no production imports)
// ---------------------------------------------------------------------------

function checkEnum(value, allowed, label, errors) {
  if (value === null || value === undefined) return;
  if (typeof value !== "string" || !allowed.includes(value)) {
    errors.push(`${label}: ${JSON.stringify(value)} is not in the closed vocabulary [${allowed.join(", ")}]`);
  }
}

function checkByteField(value, label, errors, { nullable = false, allowNegative = false } = {}) {
  if (value === null || value === undefined) {
    if (!nullable) errors.push(`${label}: must be a non-negative safe integer (null not allowed)`);
    return;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || (!allowNegative && value < 0)) {
    errors.push(`${label}: must be a${allowNegative ? "" : " non-negative"} safe integer${nullable ? " or null" : ""}`);
  }
}

function checkIdField(value, label, errors, { nullable = true } = {}) {
  if (value === null || value === undefined) {
    if (!nullable) errors.push(`${label}: must be a non-empty string`);
    return;
  }
  if (typeof value !== "string" || value.length < 1 || value.length > 128) {
    errors.push(`${label}: must be a string of length 1..128`);
  }
}

/**
 * Validates one event fixture against the T-001 telemetry envelope shape
 * (structural reference re-implementation; the frozen authority remains
 * packages/contracts/src/resource-reuse.ts, which is intentionally not imported).
 */
export function validateEventEnvelope(event, label) {
  const errors = [];
  if (event === null || typeof event !== "object" || Array.isArray(event)) {
    return [`${label}: event fixture must be a JSON object`];
  }
  const keys = Object.keys(event);
  const allowed = new Set([...ENVELOPE_REQUIRED_KEYS, ...ENVELOPE_OPTIONAL_KEYS]);
  for (const key of ENVELOPE_REQUIRED_KEYS) {
    if (!keys.includes(key)) errors.push(`${label}.${key}: missing required envelope field`);
  }
  for (const key of keys) {
    if (!allowed.has(key)) errors.push(`${label}.${key}: not part of the strict T-001 envelope (no escape hatch)`);
  }
  if (errors.some((e) => e.includes("missing required envelope field"))) return errors;

  if (event.contract_version !== RESOURCE_REUSE_CONTRACT_VERSION) {
    errors.push(`${label}.contract_version: must be ${RESOURCE_REUSE_CONTRACT_VERSION}`);
  }
  if (typeof event.timestamp !== "string" || !ISO_UTC.test(event.timestamp) || event.timestamp !== SENTINEL_TIMESTAMP) {
    errors.push(`${label}.timestamp: must be the deterministic sentinel ${SENTINEL_TIMESTAMP}`);
  }
  checkIdField(event.operation_id, `${label}.operation_id`, errors, { nullable: false });
  checkIdField(event.workload_id, `${label}.workload_id`, errors);
  checkIdField(event.tenant_id, `${label}.tenant_id`, errors);
  checkIdField(event.source_authority_id, `${label}.source_authority_id`, errors);
  checkEnum(event.event, ENVELOPE_EVENT_TYPES, `${label}.event`, errors);
  checkEnum(event.ecosystem, ENVELOPE_ECOSYSTEMS, `${label}.ecosystem`, errors);
  checkEnum(event.object_kind, ENVELOPE_OBJECT_KINDS, `${label}.object_kind`, errors);
  checkEnum(event.sharing_scope, ENVELOPE_SHARING_SCOPES, `${label}.sharing_scope`, errors);
  checkEnum(event.path, ENVELOPE_PATHS, `${label}.path`, errors);
  checkEnum(event.verdict, ENVELOPE_VERDICTS, `${label}.verdict`, errors);
  checkEnum(event.reason_code, ENVELOPE_REASONS, `${label}.reason_code`, errors);
  checkEnum(event.eviction_reason, ENVELOPE_EVICTION_REASONS, `${label}.eviction_reason`, errors);
  checkEnum(event.network_destination_category, ENVELOPE_DESTINATION_CATEGORIES, `${label}.network_destination_category`, errors);
  checkEnum(event.budget_verdict, ENVELOPE_BUDGET_VERDICTS, `${label}.budget_verdict`, errors);
  checkEnum(event.measurement_quality, ENVELOPE_MEASUREMENT_QUALITIES, `${label}.measurement_quality`, errors);
  checkByteField(event.metadata_control_bytes, `${label}.metadata_control_bytes`, errors);
  checkByteField(event.shared_bytes_served, `${label}.shared_bytes_served`, errors);
  checkByteField(event.artifact_body_bytes, `${label}.artifact_body_bytes`, errors, { nullable: true });
  checkByteField(event.native_local_bytes_observed, `${label}.native_local_bytes_observed`, errors, { nullable: true });
  checkByteField(event.current_measured_physical_bytes, `${label}.current_measured_physical_bytes`, errors, { nullable: true });
  checkByteField(event.physical_retained_delta_bytes, `${label}.physical_retained_delta_bytes`, errors, { nullable: true, allowNegative: true });

  if (event.identity_fingerprint !== null && event.identity_fingerprint !== undefined) {
    if (typeof event.identity_fingerprint !== "string" || !SHA64.test(event.identity_fingerprint)) {
      errors.push(`${label}.identity_fingerprint: must be null or lowercase sha256 hex`);
    }
  }

  if (event.locality !== null && event.locality !== undefined) {
    if (typeof event.locality !== "object" || Array.isArray(event.locality)) {
      errors.push(`${label}.locality: must be an object or null`);
    } else {
      const localityKeys = Object.keys(event.locality);
      for (const key of localityKeys) {
        if (!["node_id", "agent_incarnation_id"].includes(key)) {
          errors.push(`${label}.locality.${key}: unknown locality field`);
        }
      }
      if (typeof event.locality.node_id !== "string" || event.locality.node_id.length < 1) {
        errors.push(`${label}.locality.node_id: must be a non-empty string`);
      }
    }
  }

  // Closed verdict/reason coherence for decision-bearing events. Scope-wide
  // events (reuse.evict, reuse.storage_snapshot) carry no request decision and
  // are exempt (they may state eviction_reason instead), mirroring T-001 where
  // the envelope itself is lenient and only ReuseDecision enforces the map.
  const scopeWide = event.event === "reuse.evict" || event.event === "storage_snapshot" || event.event === "reuse.storage_snapshot";
  if (!scopeWide && ENVELOPE_VERDICTS.includes(event.verdict)) {
    const allowedReasons = VERDICT_REASONS[event.verdict] ?? [];
    if (event.reason_code === null || event.reason_code === undefined) {
      if (event.verdict === "reject" || event.verdict === "failure") {
        errors.push(`${label}.reason_code: verdict ${event.verdict} must carry a bounded reason_code`);
      }
    } else if (!allowedReasons.includes(event.reason_code)) {
      errors.push(`${label}.reason_code: ${event.reason_code} is not allowed for verdict ${event.verdict} (closed map)`);
    }
  }
  if (event.event === "reuse.evict") {
    if (event.eviction_reason === null || event.eviction_reason === undefined) {
      errors.push(`${label}.eviction_reason: reuse.evict must state its bounded eviction reason`);
    }
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Fixture cross-checks recorded in manifest.json
// ---------------------------------------------------------------------------

function readJsonFrom(filesOnDisk, rel, label, errors) {
  const bytes = filesOnDisk.get(rel);
  if (bytes === undefined) {
    errors.push(`${label}: fixture ${rel} missing from disk/manifest`);
    return null;
  }
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    errors.push(`${label}: fixture ${rel} is not valid JSON (${error.message})`);
    return null;
  }
}

export function validateFixtureCrossChecks(manifest, filesOnDisk) {
  const errors = [];
  const cross = manifest?.cross_checks;
  if (!cross || typeof cross !== "object") {
    return ["manifest.cross_checks: missing (cross-checks are mandatory)"];
  }

  for (const [eventRel, bodyRel] of Object.entries(cross.event_identity_fingerprints ?? {})) {
    const event = readJsonFrom(filesOnDisk, eventRel, "event_identity_fingerprints", errors);
    if (event === null) continue;
    const body = filesOnDisk.get(bodyRel);
    if (body === undefined) {
      errors.push(`event_identity_fingerprints.${eventRel}: body fixture ${bodyRel} missing`);
      continue;
    }
    const expected = sha256Lf(body);
    if (event.identity_fingerprint !== expected) {
      errors.push(`event_identity_fingerprints.${eventRel}: identity_fingerprint ${event.identity_fingerprint} != sha256(${bodyRel}) ${expected}`);
    }
  }

  for (const [manifestRel, check] of Object.entries(cross.oci_manifests ?? {})) {
    const manifestJson = readJsonFrom(filesOnDisk, manifestRel, "oci_manifests", errors);
    if (manifestJson === null) continue;
    const descriptors = [];
    if (check.config_blob) {
      const body = filesOnDisk.get(check.config_blob);
      if (body === undefined) errors.push(`oci_manifests.${manifestRel}: config blob ${check.config_blob} missing`);
      else descriptors.push({ name: "config", descriptor: manifestJson.config, body });
    }
    (check.layer_blobs ?? []).forEach((blobRel, i) => {
      const body = filesOnDisk.get(blobRel);
      if (body === undefined) errors.push(`oci_manifests.${manifestRel}: layer blob ${blobRel} missing`);
      else descriptors.push({ name: `layer[${i}]`, descriptor: manifestJson.layers?.[i], body });
    });
    let matches = 0;
    for (const { name, descriptor, body } of descriptors) {
      const digest = "sha256:" + sha256Lf(body);
      const ok = descriptor?.digest === digest && descriptor?.size === lfNormalize(body).byteLength;
      if (ok) matches += 1;
      else if (check.expect_match) errors.push(`oci_manifests.${manifestRel}: ${name} digest/size does not match ${"sha256:" + sha256Lf(body)}`);
    }
    if (!check.expect_match && matches === descriptors.length) {
      errors.push(`oci_manifests.${manifestRel}: recorded as corrupt but every descriptor matches (negative fixture is not load-bearing)`);
    }
  }

  for (const [packumentRel, check] of Object.entries(cross.npm_packuments ?? {})) {
    const packument = readJsonFrom(filesOnDisk, packumentRel, "npm_packuments", errors);
    if (packument === null) continue;
    const body = filesOnDisk.get(check.tarball_body);
    if (body === undefined) {
      errors.push(`npm_packuments.${packumentRel}: tarball body ${check.tarball_body} missing`);
      continue;
    }
    const version = packument.versions?.["1.4.2"];
    const integrity = version?.dist?.integrity;
    const shasum = version?.dist?.shasum;
    const expectedIntegrity = sha512SriLf(body);
    const expectedShasum = sha1Lf(body);
    if (check.expect_match) {
      if (integrity !== expectedIntegrity) errors.push(`npm_packuments.${packumentRel}: integrity ${integrity} != ${expectedIntegrity}`);
      if (shasum !== expectedShasum) errors.push(`npm_packuments.${packumentRel}: shasum ${shasum} != ${expectedShasum}`);
    } else if (integrity === expectedIntegrity) {
      errors.push(`npm_packuments.${packumentRel}: recorded as SRI mismatch but integrity matches the body (negative fixture is not load-bearing)`);
    }
  }

  const anchorPattern = /<a\s+href="([^"]*?)"(?:\s+[^>]*)?>([^<]+)<\/a>/g;
  for (const [indexRel, check] of Object.entries(cross.pypi_indexes ?? {})) {
    const bytes = filesOnDisk.get(indexRel);
    if (bytes === undefined) {
      errors.push(`pypi_indexes.${indexRel}: fixture missing`);
      continue;
    }
    const html = lfNormalize(bytes).toString("utf8");
    const anchors = [];
    let match;
    while ((match = anchorPattern.exec(html)) !== null) {
      const href = match[1];
      const filename = match[2].trim();
      const hashMatch = /#sha256=([0-9a-f]{64})$/.exec(href);
      anchors.push({ filename, hash: hashMatch ? hashMatch[1] : null });
    }
    for (const [filename, bodyRel] of Object.entries(check.body_by_filename ?? {})) {
      const body = filesOnDisk.get(bodyRel);
      if (body === undefined) {
        errors.push(`pypi_indexes.${indexRel}: body fixture ${bodyRel} missing`);
        continue;
      }
      const expected = sha256Lf(body);
      const anchor = anchors.find((a) => a.filename === filename);
      if (!anchor) {
        errors.push(`pypi_indexes.${indexRel}: no anchor for ${filename}`);
        continue;
      }
      if (check.expect_unhashed_for?.includes(filename)) {
        if (anchor.hash !== null) {
          errors.push(`pypi_indexes.${indexRel}: ${filename} recorded as unhashed but carries #sha256=${anchor.hash}`);
        }
      } else if (check.expect_mismatch_for?.includes(filename)) {
        if (anchor.hash === expected) {
          errors.push(`pypi_indexes.${indexRel}: ${filename} recorded as mismatch but hash matches the body (negative fixture is not load-bearing)`);
        } else if (anchor.hash === null) {
          errors.push(`pypi_indexes.${indexRel}: ${filename} recorded as mismatch but has no hash fragment`);
        }
      } else if (anchor.hash !== expected) {
        errors.push(`pypi_indexes.${indexRel}: ${filename} hash ${anchor.hash} != sha256(${bodyRel}) ${expected}`);
      }
    }
  }

  const pair = cross.tenant_isolation_pair;
  if (pair) {
    const a = readJsonFrom(filesOnDisk, pair.tenant_a, "tenant_isolation_pair", errors);
    const b = readJsonFrom(filesOnDisk, pair.tenant_b, "tenant_isolation_pair", errors);
    const body = filesOnDisk.get(pair.private_body);
    if (a && b && body) {
      if (a.sharing_scope !== "tenant_private" || b.sharing_scope !== "tenant_private") {
        errors.push("tenant_isolation_pair: both identities must be tenant_private");
      }
      if (a.tenant_id === b.tenant_id) {
        errors.push("tenant_isolation_pair: tenant_id must differ between the two identities");
      }
      const aProto = a.protocol_identity ?? {};
      const bProto = b.protocol_identity ?? {};
      for (const field of ["package_name", "package_version"]) {
        if (aProto[field] !== bProto[field]) {
          errors.push(`tenant_isolation_pair: protocol_identity.${field} must match (byte-identical candidate)`);
        }
      }
      if (JSON.stringify(a.integrity) !== JSON.stringify(b.integrity)) {
        errors.push("tenant_isolation_pair: integrity must match (byte-identical candidate)");
      }
      if (a.size_bytes !== b.size_bytes) {
        errors.push("tenant_isolation_pair: size_bytes must match (byte-identical candidate)");
      }
      const expectedHash = sha256Lf(body);
      if (a.integrity?.algorithm !== "sha256" || a.integrity?.value !== expectedHash) {
        errors.push(`tenant_isolation_pair: integrity.value must be sha256(${pair.private_body}) = ${expectedHash}`);
      }
      if (a.size_bytes !== lfNormalize(body).byteLength) {
        errors.push("tenant_isolation_pair: size_bytes must equal the private body byte length");
      }
    }
  }

  return errors;
}

// ---------------------------------------------------------------------------
// T009-SELF-04: sample evidence validation against the FROZEN envelope schema
// ---------------------------------------------------------------------------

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

/** Same sanitization posture as validate-evidence.mjs (frozen harness behavior). */
export function secretFindings(evidence) {
  const findings = [];
  for (const entry of collectKeys(evidence)) {
    if (FORBIDDEN_KEY.test(entry.key)) findings.push(`${entry.path}: secret-shaped field name`);
  }
  const patterns = [
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private-key material"],
    [/\bBearer\s+[A-Za-z0-9._~+/-]+=*\b/i, "bearer credential"],
    [/[?&](?:X-Amz-Signature|Signature|OSSAccessKeyId|AccessKeyId|SecurityToken)=/i, "signed URL or cloud credential"],
    [/\bAKIA[0-9A-Z]{16}\b/, "AWS-style access key"],
  ];
  for (const entry of collectStrings(evidence)) {
    for (const [pattern, labelText] of patterns) {
      if (pattern.test(entry.value)) findings.push(`${entry.path}: ${labelText}`);
    }
  }
  return findings;
}

/**
 * Validates one sample evidence document:
 * frozen envelope schema + v0.5 journey semantics + canonical NOT_RUN
 * representation + explicit proven/not-proven fields consistent with the catalog.
 */
export function validateSampleEvidence(evidence, catalog, frozenSchema, fileExists) {
  const label = evidence?.scenario_id ?? "<unknown>";
  const errors = validateSchema(evidence, frozenSchema, "evidence");
  errors.push(...secretFindings(evidence));
  if (errors.length && errors.some((e) => e.startsWith("evidence:") === false)) {
    // keep going; semantic checks below still produce precise reasons
  }
  if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence)) {
    return errors.length ? errors : ["evidence: must be a JSON object"];
  }

  const scenario = (catalog?.scenarios ?? []).find((s) => s.scenario_id === evidence.scenario_id);
  if (!scenario) {
    errors.push(`evidence.scenario_id: ${String(evidence.scenario_id)} is not in the v0.5 catalog`);
    return errors;
  }
  if (String(evidence.scenario_version) !== String(scenario.version)) {
    errors.push(`evidence.scenario_version: ${String(evidence.scenario_version)} does not match catalog version ${scenario.version}`);
  }

  // Canonical NOT_RUN representation (frozen envelope has no NOT_RUN verdict).
  if (evidence.verdict !== "BLOCKED") {
    errors.push(`evidence.verdict: ${String(evidence.verdict)} must be BLOCKED (canonical NOT_RUN representation; the frozen enum has no NOT_RUN)`);
  }
  if (evidence.identities?.run_state !== "NOT_RUN") {
    errors.push('evidence.identities.run_state: must be "NOT_RUN"');
  }
  const blockedReason = String(evidence.profile?.blocked_reason ?? "");
  if (!blockedReason.startsWith("NOT_RUN:")) {
    errors.push('evidence.profile.blocked_reason: must start with "NOT_RUN:"');
  }
  if (evidence.profile?.real_under_test !== false) {
    errors.push("evidence.profile.real_under_test: must be false for NOT_RUN evidence");
  }
  if (!Array.isArray(evidence.real_under_test) || evidence.real_under_test.length !== 0) {
    errors.push("evidence.real_under_test: must be an empty array for NOT_RUN evidence");
  }
  if (evidence.timestamps?.started_at !== null || evidence.timestamps?.finished_at !== null) {
    errors.push("evidence.timestamps: started_at/finished_at must be null for NOT_RUN evidence");
  }
  const scopeActual = SCOPE_ORDER.indexOf(evidence.scope);
  const scopeMinimum = SCOPE_ORDER.indexOf(scenario.minimum_scope);
  if (scopeActual >= scopeMinimum) {
    errors.push(`evidence.scope: ${evidence.scope} must be below the scenario minimum ${scenario.minimum_scope} because nothing ran`);
  }

  const pnp = evidence.expected?.proven_not_proven;
  if (pnp === null || typeof pnp !== "object" || Array.isArray(pnp)) {
    errors.push("evidence.expected.proven_not_proven: missing (explicit proven/not-proven fields are mandatory)");
  } else {
    if (!Array.isArray(pnp.proven)) errors.push("evidence.expected.proven_not_proven.proven: must be an array");
    if (!Array.isArray(pnp.not_proven) || pnp.not_proven.length === 0 || pnp.not_proven.some((s) => typeof s !== "string" || !s.trim())) {
      errors.push("evidence.expected.proven_not_proven.not_proven: must be a non-empty array of non-empty strings");
    }
    if (typeof pnp.environment_identity !== "string" || !pnp.environment_identity.trim()) {
      errors.push("evidence.expected.proven_not_proven.environment_identity: must be a non-empty string (state that no environment is bound)");
    }
    if (pnp.environment_vs_defect !== "NOT_RUN") {
      errors.push('evidence.expected.proven_not_proven.environment_vs_defect: must be "NOT_RUN" for sample evidence');
    }
    if (Array.isArray(pnp.not_proven) && jsonEqual(pnp.not_proven, scenario.proven_not_proven_template.not_proven) === false) {
      errors.push("evidence.expected.proven_not_proven.not_proven: does not match the catalog proven_not_proven_template (drift)");
    }
  }

  const oracleIds = evidence.expected?.oracle_ids;
  const expectedPositive = scenario.oracles.positive.map((o) => o.id);
  const expectedNegative = scenario.oracles.negative.map((o) => o.id);
  if (!oracleIds || typeof oracleIds !== "object") {
    errors.push("evidence.expected.oracle_ids: missing");
  } else {
    if (jsonEqual(oracleIds.positive ?? null, expectedPositive) === false) {
      errors.push(`evidence.expected.oracle_ids.positive: must equal ${JSON.stringify(expectedPositive)}`);
    }
    if (jsonEqual(oracleIds.negative ?? null, expectedNegative) === false) {
      errors.push(`evidence.expected.oracle_ids.negative: must equal ${JSON.stringify(expectedNegative)}`);
    }
  }

  if (jsonEqual(evidence.expected?.required_bindings ?? null, BINDING_IDS) === false) {
    errors.push("evidence.expected.required_bindings: must equal the six frozen binding ids");
  }
  if (jsonEqual(evidence.expected?.required_metrics ?? null, METRIC_IDS) === false) {
    errors.push("evidence.expected.required_metrics: must equal the seven frozen §12.3 metric ids");
  }

  if (!Array.isArray(evidence.limitations) || evidence.limitations.length === 0 || !evidence.limitations.some((s) => typeof s === "string" && s.includes("NOT_RUN"))) {
    errors.push("evidence.limitations: must include at least one NOT_RUN limitation");
  }
  if (evidence.sanitization?.status !== "PASS") {
    errors.push("evidence.sanitization.status: must be PASS (template contains no secrets)");
  }

  const refs = Array.isArray(evidence.artifact_refs) ? evidence.artifact_refs : [];
  if (refs.length === 0) {
    errors.push("evidence.artifact_refs: must reference the journey fixtures");
  }
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref.startsWith("verify/harness/fixtures/v0.5/")) {
      errors.push(`evidence.artifact_refs.${ref}: must point under verify/harness/fixtures/v0.5/`);
      continue;
    }
    if (fileExists && !fileExists(ref)) {
      errors.push(`evidence.artifact_refs.${ref}: referenced file does not exist`);
    }
  }
  if (refs.length > 0 && jsonEqual([...refs].sort(), [...scenario.fixtures].sort()) === false) {
    errors.push("evidence.artifact_refs: must equal the scenario fixture list from the catalog");
  }

  if (evidence.actual === null || typeof evidence.actual !== "object" || Array.isArray(evidence.actual) || Object.keys(evidence.actual).length !== 0) {
    errors.push("evidence.actual: must be an empty object (nothing was observed; missing measurement is never fabricated)");
  }
  if ((Array.isArray(evidence.observations) && evidence.observations.length > 0) || (Array.isArray(evidence.actions) && evidence.actions.length > 0)) {
    errors.push("evidence.observations/actions: must be empty for NOT_RUN evidence");
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function loadJsonFile(path, label, errors) {
  if (!existsSync(path)) {
    errors.push(`${label}: file not found at ${path}`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    errors.push(`${label}: unparsable JSON (${error.message})`);
    return null;
  }
}

export function collectFixtureFilesOnDisk(fixturesDir) {
  const files = new Map();
  if (!existsSync(fixturesDir)) return files;
  for (const rel of walkFixtureFiles(fixturesDir)) {
    if (rel === "manifest.json" || rel === "README.md") continue;
    files.set(rel, readFileSync(join(fixturesDir, rel)));
  }
  return files;
}

/**
 * Runs every check group. Pure I/O wrapper around the exported validators so
 * the self-tests can exercise the same logic in-memory.
 */
export function runAllChecks({
  catalogPath = CATALOG_PATH,
  frozenSchemaPath = FROZEN_SCHEMA_PATH,
  fixturesDir = FIXTURES_DIR,
  samplesDir = SAMPLES_DIR,
} = {}) {
  const checks = {};
  let ok = true;

  const loadErrors = [];
  const catalog = loadJsonFile(catalogPath, "v0.5-catalog.json", loadErrors);
  const frozenSchema = loadJsonFile(frozenSchemaPath, "evidence.schema.json", loadErrors);
  checks.inputs = { ok: loadErrors.length === 0, errors: loadErrors };
  if (loadErrors.length) ok = false;
  if (!catalog || !frozenSchema) {
    return { ok: false, checks };
  }

  // T009-SELF-01
  const catalogResult = validateScenarioCatalog(catalog);
  checks["T009-SELF-01_scenario_schema"] = {
    ok: catalogResult.errors.length === 0,
    errors: catalogResult.errors,
    scenarios: catalogResult.scenarios.length,
  };
  if (catalogResult.errors.length) ok = false;

  // T009-SELF-02
  const oracleResult = validateOraclePresence(catalog);
  checks["T009-SELF-02_oracle_presence"] = {
    ok: oracleResult.errors.length === 0,
    errors: oracleResult.errors,
    counts: oracleResult.counts,
  };
  if (oracleResult.errors.length) ok = false;

  // T009-SELF-03
  const filesOnDisk = collectFixtureFilesOnDisk(fixturesDir);
  const manifest = loadJsonFile(join(fixturesDir, "manifest.json"), "fixtures/v0.5/manifest.json", []);
  const manifestResult = manifest
    ? validateFixtureManifest(manifest, filesOnDisk, catalog)
    : { errors: ["fixtures/v0.5/manifest.json: missing or unparsable"], checked: 0, referenced: 0 };
  checks["T009-SELF-03_fixture_manifest"] = {
    ok: manifestResult.errors.length === 0,
    errors: manifestResult.errors,
    files_checked: manifestResult.checked,
    referenced_by_scenarios: manifestResult.referenced,
  };
  if (manifestResult.errors.length) ok = false;

  // cross-checks + determinism + event envelopes
  if (manifest) {
    const crossErrors = validateFixtureCrossChecks(manifest, filesOnDisk);
    checks.fixture_cross_checks = { ok: crossErrors.length === 0, errors: crossErrors };
    if (crossErrors.length) ok = false;
  }

  const determinismErrors = [];
  for (const [rel, bytes] of filesOnDisk) {
    determinismErrors.push(...scanFixtureDeterminism(rel, bytes));
  }
  checks.fixture_determinism_scan = {
    ok: determinismErrors.length === 0,
    errors: determinismErrors,
    files_scanned: filesOnDisk.size,
  };
  if (determinismErrors.length) ok = false;

  const eventErrors = [];
  let eventsChecked = 0;
  for (const [rel, bytes] of filesOnDisk) {
    if (!rel.startsWith("events/")) continue;
    eventsChecked += 1;
    try {
      eventErrors.push(...validateEventEnvelope(JSON.parse(bytes.toString("utf8")), rel));
    } catch (error) {
      eventErrors.push(`${rel}: unparsable event fixture (${error.message})`);
    }
  }
  checks.event_envelopes = { ok: eventErrors.length === 0, errors: eventErrors, events_checked: eventsChecked };
  if (eventErrors.length) ok = false;

  // T009-SELF-04
  const sampleErrors = [];
  let samplesChecked = 0;
  const expectedSampleFiles = REQUIRED_SCENARIO_IDS.map((id) => `${id}.evidence.json`);
  for (const filename of expectedSampleFiles) {
    const path = join(samplesDir, filename);
    if (!existsSync(path)) {
      sampleErrors.push(`samples/v0.5/${filename}: missing (one sample evidence doc per journey is mandatory)`);
      continue;
    }
    samplesChecked += 1;
    try {
      const evidence = JSON.parse(readFileSync(path, "utf8"));
      sampleErrors.push(...validateSampleEvidence(evidence, catalog, frozenSchema, (ref) => existsSync(resolve(REPO_ROOT, ref))));
    } catch (error) {
      sampleErrors.push(`samples/v0.5/${filename}: unparsable JSON (${error.message})`);
    }
  }
  checks["T009-SELF-04_sample_evidence"] = {
    ok: sampleErrors.length === 0,
    errors: sampleErrors,
    docs_checked: samplesChecked,
  };
  if (sampleErrors.length) ok = false;

  return { ok, checks };
}

function main() {
  const report = runAllChecks();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    console.error("validate-v05-scenarios: FAILED (see checks with ok=false above)");
    process.exitCode = 1;
    return;
  }
  console.log("validate-v05-scenarios: PASS (scenario schema, oracle presence, fixture manifest + determinism, event envelopes, NOT_RUN sample evidence)");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
