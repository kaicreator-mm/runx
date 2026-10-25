/** T12 (F-F06 / AD-7) contracts import-boundary scanner.
 *
 * Sweeps every package src tree (`packages/<name>/src`) and reports relative
 * import/export specifiers that reach into a `contracts/src/` module from
 * another package (the banned contracts deep-import shape, at any relative
 * depth). The public `@ecf/contracts` entrypoint is the only allowed route.
 * Pure scanner — the node:test suite lives in contracts-import-guard.test.mjs.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

// Static import/export … from forms (value, `import type`, re-export).
const STATIC_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
// Dynamic import("…") — banned deep target just the same.
const DYNAMIC_RE = /\bimport\s*\(\s*["']([^"']+)["']/g;
// require("…") — no CJS deep route around the public entrypoint either.
const REQUIRE_RE = /\brequire\s*\(\s*["']([^"']+)["']/g;
const SPECIFIER_RES = [STATIC_RE, DYNAMIC_RE, REQUIRE_RE];

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile() && /\.(?:ts|tsx|mts|cts|mjs|cjs|js)$/.test(entry.name))
      yield full;
  }
}

/** Resolve a relative specifier from `fromFile` inside a repo root. */
function resolveSpecifier(fromFile, specifier, root) {
  const target = resolve(dirname(fromFile), specifier);
  const rel = relative(resolve(root), target).split("\\").join("/");
  return { rel, inside: !rel.startsWith("..") };
}

/** True when the resolved target lives in a contracts package src tree while
 * the importing file does not (cross-package deep import). */
function isBannedDeepImport(fromFileRel, rel) {
  const m = rel.match(/^(?:packages\/)?([^/]+)\/src\//);
  if (!m) return false;
  const fromPkg = fromFileRel.match(/^(?:packages\/)?([^/]+)\//)?.[1];
  const targetPkg = m[1];
  return /(?:^|-)contracts$/.test(targetPkg) && fromPkg !== targetPkg;
}

/** Scan `root` (a repo-shaped tree). Returns violations: [{file, specifier}]. */
export function scanContractsDeepImports(root) {
  const absRoot = resolve(root);
  const packagesDir = join(absRoot, "packages");
  const violations = [];
  let pkgDirs;
  try {
    pkgDirs = readdirSync(packagesDir, { withFileTypes: true })
      .filter(e => e.isDirectory()).map(e => join(packagesDir, e.name));
  } catch {
    return violations;
  }
  for (const pkgDir of pkgDirs) {
    const srcDir = join(pkgDir, "src");
    let stat;
    try { stat = statSync(srcDir); } catch { continue; }
    if (!stat.isDirectory()) continue;
    for (const file of walk(srcDir)) {
      const text = readFileSync(file, "utf8");
      // Strip block comments so commented-out imports are not flagged.
      const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "");
      const relFile = relative(absRoot, file).split("\\").join("/");
      for (const re of SPECIFIER_RES) {
        for (const m of stripped.matchAll(re)) {
          const specifier = m[1];
          if (!specifier.startsWith(".")) continue;
          const { rel } = resolveSpecifier(file, specifier, absRoot);
          if (isBannedDeepImport(relFile, rel))
            violations.push({ file: relFile, specifier, resolved: rel });
        }
      }
    }
  }
  return violations;
}
