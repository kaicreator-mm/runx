/** T12 (F-F06 / AD-7) contracts import-boundary guard — node:test suite.
 *
 * Positive: the real repository has ZERO cross-package contracts deep imports
 * under any package src tree (sweeps all of them). Negative: a planted deep
 * import in a disposable temp fixture tree is always reported — the guard
 * can never pass on a repo that reintroduces a contracts deep import.
 * Runs in both platform profiles (node --test, real exit codes).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanContractsDeepImports } from "./contracts-import-guard.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

test("guard: real repository has zero cross-package contracts deep imports", () => {
  const violations = scanContractsDeepImports(repoRoot);
  assert.deepEqual(violations, []);
});

function fixtureTree(files) {
  const root = mkdtempSync(join(tmpdir(), "runx-import-guard-"));
  for (const [name, content] of Object.entries(files)) {
    const full = join(root, name);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return { root, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("guard: planted relative deep import is reported (value, type, re-export, depth)", () => {
  const f = fixtureTree({
    "packages/demo/src/a.ts":
      'import { V06ServiceSchema } from "../../contracts/src/v06-service.ts";\n' +
      "export const a = V06ServiceSchema;\n",
    "packages/demo/src/b.ts":
      'import type { V06Service } from "../../contracts/src/v06-service.ts";\n' +
      "export const b = 1;\n",
    "packages/demo/src/sub/c.ts":
      'export { V06ServiceSchema } from "../../../contracts/src/v06-service.ts";\n',
    "packages/deep/src/d.ts":
      'import { X } from "../../contracts/src/v06-command.ts";\nexport const d = X;\n',
    "packages/deep/src/e.ts":
      'export async function e() { return (await import("../../contracts/src/v06-service.ts")).V06ServiceSchema; }\n',
    "packages/deep/src/f.cjs":
      'const { V06ServiceSchema } = require("../../contracts/src/v06-service.ts");\nmodule.exports = V06ServiceSchema;\n',
  });
  try {
    const violations = scanContractsDeepImports(f.root);
    const keys = violations.map(v => v.file + " -> " + v.specifier).sort();
    assert.deepEqual(keys, [
      "packages/deep/src/d.ts -> ../../contracts/src/v06-command.ts",
      "packages/deep/src/e.ts -> ../../contracts/src/v06-service.ts",
      "packages/deep/src/f.cjs -> ../../contracts/src/v06-service.ts",
      "packages/demo/src/a.ts -> ../../contracts/src/v06-service.ts",
      "packages/demo/src/b.ts -> ../../contracts/src/v06-service.ts",
      "packages/demo/src/sub/c.ts -> ../../../contracts/src/v06-service.ts",
    ]);
  } finally { f.close(); }
});

test("guard: same-package and public-entrypoint imports are not flagged", () => {
  const f = fixtureTree({
    "packages/contracts/src/index.ts": "export const x = 1;\n",
    "packages/contracts/src/leaf.ts": "export const y = 1;\n",
    "packages/contracts/src/consumer.ts":
      'import { y } from "./leaf.ts";\nimport { z } from "@ecf/contracts";\nexport const c = y;\n',
    "packages/demo/src/ok.ts":
      'import { x } from "@ecf/contracts";\nexport const ok = x;\n',
  });
  try {
    assert.deepEqual(scanContractsDeepImports(f.root), []);
  } finally { f.close(); }
});
