#!/usr/bin/env node
/**
 * T-009 harness self-tests (runx#177).
 *
 * Runnable standalone:  node --test verify/harness/test/v05-harness.test.mjs
 *
 * T009-SELF-01  every scenario in the v0.5 catalog parses against its own definition schema
 * T009-SELF-02  every scenario declares >= 1 positive oracle and >= 1 negative/failure oracle
 * T009-SELF-03  every fixture referenced by a scenario exists and its recorded SHA-256 matches the manifest
 * T009-SELF-04  sample evidence for each journey validates against the frozen
 *               verify/harness/evidence.schema.json with the canonical NOT_RUN
 *               representation and explicit proven/not-proven fields
 *
 * Plus fail-closed negative controls proving the harness rejects (never
 * warns-and-passes): schema violations, missing/extra fixtures, hash drift,
 * PASS-claiming "NOT_RUN" evidence and envelope violations.
 *
 * This file is validation-only: node:test based, dependency-free, no
 * production imports, and lives outside the vitest projects (packages/*).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BINDING_IDS,
  CATALOG_PATH,
  FROZEN_SCHEMA_PATH,
  FIXTURES_DIR,
  HARNESS_DIR,
  METRIC_IDS,
  REQUIRED_SCENARIO_IDS,
  collectFixtureFilesOnDisk,
  runAllChecks,
  validateEventEnvelope,
  validateFixtureCrossChecks,
  validateFixtureManifest,
  validateOraclePresence,
  validateSampleEvidence,
  validateScenarioCatalog,
} from "../validate-v05-scenarios.mjs";

const catalog = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));
const frozenSchema = JSON.parse(readFileSync(FROZEN_SCHEMA_PATH, "utf8"));
const manifest = JSON.parse(readFileSync(join(FIXTURES_DIR, "manifest.json"), "utf8"));
const filesOnDisk = collectFixtureFilesOnDisk(FIXTURES_DIR);

function loadSample(scenarioId) {
  return JSON.parse(readFileSync(join(HARNESS_DIR, "samples", "v0.5", `${scenarioId}.evidence.json`), "utf8"));
}

const fileExistsFromRepoRoot = (ref) => existsSync(join(HARNESS_DIR, "..", "..", ref));

test("T009-SELF-01: every v0.5 scenario parses against its own definition schema", () => {
  const { errors, scenarios } = validateScenarioCatalog(catalog);
  assert.deepEqual(errors, [], `catalog schema errors: ${errors.join("; ")}`);
  assert.equal(scenarios.length, 10);
  const ids = scenarios.map((s) => s.scenario_id);
  assert.deepEqual([...ids].sort(), [...REQUIRED_SCENARIO_IDS].sort());
});

test("T009-SELF-01 (negative): catalog schema violations fail closed", () => {
  const extraProperty = structuredClone(catalog);
  extraProperty.not_allowed_extra = true;
  const extraErrors = validateScenarioCatalog(extraProperty).errors;
  assert.ok(extraErrors.some((e) => e.includes("additional property")), `expected additional-property error, got: ${extraErrors.join("; ")}`);

  const badSection = structuredClone(catalog);
  // "17.3" passes the pattern but contradicts the frozen 17.2 section mapping of the OCI journey.
  badSection.scenarios[0].l2_reference = "17.3";
  const sectionErrors = validateScenarioCatalog(badSection).errors;
  assert.ok(sectionErrors.some((e) => e.includes("frozen L2 section")), `expected frozen-section error, got: ${sectionErrors.join("; ")}`);

  const missingBinding = structuredClone(catalog);
  missingBinding.scenarios[0].required_bindings[0].binding_id = "bogus_binding";
  const bindingErrors = validateScenarioCatalog(missingBinding).errors;
  assert.ok(bindingErrors.some((e) => e.includes("required_bindings") && e.includes("missing")), `expected binding-set error, got: ${bindingErrors.join("; ")}`);

  const unknownId = structuredClone(catalog);
  unknownId.scenarios[0].scenario_id = "CJ-V05-NOT-IN-FROZEN-DAG";
  const idErrors = validateScenarioCatalog(unknownId).errors;
  assert.ok(idErrors.some((e) => e.includes("scenario_id set")), `expected scenario-id-set error, got: ${idErrors.join("; ")}`);
});

test("T009-SELF-02: every scenario declares >= 1 positive and >= 1 negative oracle", () => {
  const { errors, counts } = validateOraclePresence(catalog);
  assert.deepEqual(errors, [], `oracle presence errors: ${errors.join("; ")}`);
  assert.equal(counts.length, 10);
  for (const entry of counts) {
    assert.ok(entry.positive >= 1, `${entry.scenario_id}: positive oracles ${entry.positive}`);
    assert.ok(entry.negative >= 1, `${entry.scenario_id}: negative oracles ${entry.negative}`);
  }
  const totalNegative = counts.reduce((sum, c) => sum + c.negative, 0);
  const totalPositive = counts.reduce((sum, c) => sum + c.positive, 0);
  assert.ok(totalNegative >= 10, `expected >= 10 negative oracles total, found ${totalNegative}`);
  assert.ok(totalPositive >= 10, `expected >= 10 positive oracles total, found ${totalPositive}`);
});

test("T009-SELF-02 (negative): a scenario without negative oracles fails closed", () => {
  const mutated = structuredClone(catalog);
  mutated.scenarios[0].oracles.negative = [];
  const { errors } = validateOraclePresence(mutated);
  assert.ok(errors.some((e) => e.includes("needs at least 1 negative/failure oracle")), `expected negative-oracle error, got: ${errors.join("; ")}`);
});

test("T009-SELF-03: every referenced fixture exists and its SHA-256 matches the manifest", () => {
  const { errors, checked, referenced } = validateFixtureManifest(manifest, filesOnDisk, catalog);
  assert.deepEqual(errors, [], `fixture manifest errors: ${errors.join("; ")}`);
  assert.ok(checked >= 30, `manifest checked ${checked} files`);
  assert.equal(referenced, checked, "every manifest entry must be referenced by at least one scenario");
  const crossErrors = validateFixtureCrossChecks(manifest, filesOnDisk);
  assert.deepEqual(crossErrors, [], `fixture cross-check errors: ${crossErrors.join("; ")}`);
});

test("T009-SELF-03 (negative): hash drift, missing fixture and phantom files fail closed", () => {
  const tampered = structuredClone(manifest);
  const firstRel = Object.keys(tampered.files)[0];
  tampered.files[firstRel].sha256 = "0".repeat(64);
  const tamperErrors = validateFixtureManifest(tampered, filesOnDisk, catalog).errors;
  assert.ok(tamperErrors.some((e) => e.includes(firstRel) && e.includes("sha256 mismatch")), `expected hash mismatch, got: ${tamperErrors.join("; ")}`);

  const missingFixture = new Map(filesOnDisk);
  const referencedRel = catalog.scenarios[0].fixtures[0].replace(/^verify\/harness\/fixtures\/v0\.5\//, "");
  missingFixture.delete(referencedRel);
  const missingErrors = validateFixtureManifest(manifest, missingFixture, catalog).errors;
  assert.ok(missingErrors.some((e) => e.includes(referencedRel) && e.includes("missing on disk")), `expected missing-file error, got: ${missingErrors.join("; ")}`);

  const danglingManifest = structuredClone(manifest);
  delete danglingManifest.files[referencedRel];
  const danglingErrors = validateFixtureManifest(danglingManifest, filesOnDisk, catalog).errors;
  assert.ok(danglingErrors.some((e) => e.includes(referencedRel) && e.includes("absent from manifest.files")), `expected dangling-reference error, got: ${danglingErrors.join("; ")}`);

  const phantomDisk = new Map(filesOnDisk);
  phantomDisk.set("phantom-extra-fixture.json", Buffer.from("{}\n", "utf8"));
  const phantomErrors = validateFixtureManifest(manifest, phantomDisk, catalog).errors;
  assert.ok(phantomErrors.some((e) => e.includes("phantom-extra-fixture.json") && e.includes("absent from manifest.files")), `expected phantom-file error, got: ${phantomErrors.join("; ")}`);

  const flippedBytes = new Map(filesOnDisk);
  flippedBytes.set("npm/npm-tarball-body.txt", Buffer.from("tampered body\n", "utf8"));
  const flippedErrors = validateFixtureManifest(manifest, flippedBytes, catalog).errors;
  assert.ok(flippedErrors.some((e) => e.includes("npm/npm-tarball-body.txt") && e.includes("sha256 mismatch")), "byte-level tampering must be detected by hash");
  assert.ok(validateFixtureCrossChecks(manifest, flippedBytes).length > 0, "cross-checks must also fail when a referenced body changes");
});

test("T009-SELF-04: sample evidence for each journey validates against the frozen envelope (NOT_RUN + proven/not-proven)", () => {
  for (const scenarioId of REQUIRED_SCENARIO_IDS) {
    const evidence = loadSample(scenarioId);
    const errors = validateSampleEvidence(evidence, catalog, frozenSchema, fileExistsFromRepoRoot);
    assert.deepEqual(errors, [], `${scenarioId} sample evidence errors: ${errors.join("; ")}`);
    assert.equal(evidence.identities.run_state, "NOT_RUN");
    assert.equal(evidence.verdict, "BLOCKED");
    assert.ok(evidence.expected.proven_not_proven.not_proven.length >= 1);
    assert.deepEqual(evidence.expected.proven_not_proven.proven, []);
    assert.deepEqual([...evidence.expected.required_bindings].sort(), [...BINDING_IDS].sort());
    assert.deepEqual([...evidence.expected.required_metrics].sort(), [...METRIC_IDS].sort());
  }
});

test("T009-SELF-04 (negative): NOT_RUN evidence can never claim PASS or drop not_proven", () => {
  const claimingPass = loadSample("CJ-V05-OCI-REPLACEMENT");
  claimingPass.verdict = "PASS";
  const passErrors = validateSampleEvidence(claimingPass, catalog, frozenSchema, fileExistsFromRepoRoot);
  assert.ok(passErrors.some((e) => e.includes("verdict") && e.includes("BLOCKED")), `expected verdict error, got: ${passErrors.join("; ")}`);
  const claimingPassAtScope = loadSample("CJ-V05-OCI-REPLACEMENT");
  claimingPassAtScope.verdict = "PASS";
  claimingPassAtScope.scope = "e3";
  const scopeErrors = validateSampleEvidence(claimingPassAtScope, catalog, frozenSchema, fileExistsFromRepoRoot);
  assert.ok(
    scopeErrors.some((e) => e.includes("evidence.scope") && e.includes("minimum")),
    "a not-run sample claiming e3 scope (>= minimum) must additionally violate minimum-scope semantics",
  );

  const noNotProven = loadSample("CJ-V05-PRESSURE");
  noNotProven.expected.proven_not_proven.not_proven = [];
  const pnpErrors = validateSampleEvidence(noNotProven, catalog, frozenSchema, fileExistsFromRepoRoot);
  assert.ok(pnpErrors.some((e) => e.includes("not_proven")), `expected not_proven error, got: ${pnpErrors.join("; ")}`);

  const runState = loadSample("CJ-V05-DISABLED");
  runState.identities.run_state = "RUN";
  const runErrors = validateSampleEvidence(runState, catalog, frozenSchema, fileExistsFromRepoRoot);
  assert.ok(runErrors.some((e) => e.includes("run_state")), `expected run_state error, got: ${runErrors.join("; ")}`);

  const fabricated = loadSample("CJ-V05-NPM-COLD");
  fabricated.actual = { origin_body_bytes: 12345 };
  const fabricatedErrors = validateSampleEvidence(fabricated, catalog, frozenSchema, fileExistsFromRepoRoot);
  assert.ok(fabricatedErrors.some((e) => e.includes("evidence.actual")), "fabricated actual measurements must be rejected on NOT_RUN evidence");
});

test("event fixtures: strict T-001 envelope with closed verdict/reason map", () => {
  let checked = 0;
  for (const [rel, bytes] of filesOnDisk) {
    if (!rel.startsWith("events/")) continue;
    checked += 1;
    const errors = validateEventEnvelope(JSON.parse(bytes.toString("utf8")), rel);
    assert.deepEqual(errors, [], `${rel} envelope errors: ${errors.join("; ")}`);
  }
  assert.ok(checked >= 20, `expected >= 20 event fixtures, found ${checked}`);
});

test("event fixtures (negative): envelope violations fail closed", () => {
  const base = JSON.parse(readFileSync(join(FIXTURES_DIR, "events", "npm-cold-shared-serve.json"), "utf8"));

  const escapeHatch = structuredClone(base);
  escapeHatch.metadata = { anything: "goes" };
  assert.ok(validateEventEnvelope(escapeHatch, "escape").some((e) => e.includes("no escape hatch")), "arbitrary metadata must be rejected");

  const negativeByte = structuredClone(base);
  negativeByte.artifact_body_bytes = -4096;
  assert.ok(validateEventEnvelope(negativeByte, "negative").some((e) => e.includes("artifact_body_bytes")), "negative byte measurements must be rejected");

  const fabricatedZero = structuredClone(base);
  fabricatedZero.shared_bytes_served = 1.5;
  assert.ok(validateEventEnvelope(fabricatedZero, "fractional").some((e) => e.includes("shared_bytes_served")), "fractional bytes must be rejected");

  const rejectWithoutReason = structuredClone(base);
  rejectWithoutReason.verdict = "reject";
  rejectWithoutReason.reason_code = null;
  assert.ok(validateEventEnvelope(rejectWithoutReason, "reject-null").some((e) => e.includes("must carry a bounded reason_code")), "reject without reason must be rejected");

  const badPair = structuredClone(base);
  badPair.verdict = "failure";
  badPair.reason_code = "integrity_mismatch";
  assert.ok(validateEventEnvelope(badPair, "bad-pair").some((e) => e.includes("closed map")), "verdict/reason outside the closed map must be rejected");

  const nonSentinel = structuredClone(base);
  nonSentinel.timestamp = "2026-10-04T12:00:00Z";
  assert.ok(validateEventEnvelope(nonSentinel, "clock").some((e) => e.includes("sentinel")), "non-sentinel timestamps must be rejected");

  const evictMissingReason = structuredClone(base);
  evictMissingReason.event = "reuse.evict";
  evictMissingReason.eviction_reason = null;
  assert.ok(validateEventEnvelope(evictMissingReason, "evict").some((e) => e.includes("eviction_reason")), "reuse.evict must state its eviction reason");
});

test("full harness run passes (validate-v05-scenarios entry point)", () => {
  const report = runAllChecks();
  const failed = Object.entries(report.checks)
    .filter(([, check]) => check.ok === false)
    .map(([name, check]) => `${name}: ${JSON.stringify(check.errors ?? [])}`);
  assert.equal(report.ok, true, `harness reported failures: ${failed.join(" | ")}`);
});
