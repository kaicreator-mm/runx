/** T12 platform-matched test profile runner (F-I01/F-I02/F-I03).
 *
 * `pnpm test` runs the profile matching the current platform:
 *   - linux:   Admin-Web shell build + every package vitest suite + quality TS
 *              (CQ00) + CQ10 node:test suites + contracts import guard +
 *              restricted-source-only launcher tests + file-backed SQLite
 *              environment-store leg (RUNX_ENV002_FILE_SQLITE=1).
 *   - windows: Admin-Web shell build + every package vitest suite (POSIX-only
 *              tests are VISIBLE platform-gated skips, never deleted) + quality
 *              TS (CQ00) + CQ10 node:test suites + contracts import guard + the
 *              SAME file-backed SQLite environment-store leg
 *              (RUNX_ENV002_FILE_SQLITE=1, runs on Windows per T10/T11 evidence).
 *              Only the restricted launcher is POSIX-only and is declared
 *              NOT_RUN here with a visible notice.
 *
 * Real exit codes: each step runs with inherited stdio and the runner exits
 * with the failing step's exact code (a spawn failure / null status exits 1);
 * no pipelines, no swallowed codes.
 * Force a profile explicitly with `--profile linux|windows`.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const selfPath = fileURLToPath(import.meta.url);

const root = fileURLToPath(new URL("../", import.meta.url));
const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
const node = process.execPath;

const CQ10_AND_GUARD = [
  "scripts/quality/cq10-runtime-graph.test.mjs",
  "scripts/quality/cq10-source-quality.test.mjs",
  "scripts/quality/cq10-storage-integrity.test.mjs",
  "scripts/quality/contracts-import-guard.test.mjs",
  "verify/v0.6.3/product-parity/check-product-parity.test.mjs",
];

const PROFILES = {
  linux: [
    { name: "Admin-Web build (single-UI shell prerequisite)",
      cmd: [node, join(root, "packages", "admin-web", "scripts", "build.mjs")] },
    { name: "package suites (vitest, all projects)",
      cmd: [node, vitest, "run"] },
    { name: "quality TS (CQ00, scripts/quality)",
      cmd: [node, vitest, "run", "--config", "scripts/quality/vitest.config.ts"] },
    { name: "CQ10 node:test suites + contracts import guard",
      cmd: [node, "--test", ...CQ10_AND_GUARD] },
    { name: "restricted-source-only launcher (POSIX, nonroot semantics)",
      cmd: [node, "--test", "packages/cli/restricted-source-only.node-tests.mjs"] },
    { name: "environment-store file-backed SQLite leg (RUNX_ENV002_FILE_SQLITE=1)",
      cmd: [node, vitest, "run", "--project", "@ecf/control-plane", "test/environment-store.test.ts"],
      cwd: join(root, "packages", "control-plane"),
      env: { RUNX_ENV002_FILE_SQLITE: "1" } },
  ],
  windows: [
    { name: "Admin-Web build (single-UI shell prerequisite)",
      cmd: [node, join(root, "packages", "admin-web", "scripts", "build.mjs")] },
    { name: "package suites (vitest, all projects; POSIX-only tests are visible platform-gated skips)",
      cmd: [node, vitest, "run"] },
    { name: "quality TS (CQ00, scripts/quality)",
      cmd: [node, vitest, "run", "--config", "scripts/quality/vitest.config.ts"] },
    { name: "CQ10 node:test suites + contracts import guard",
      cmd: [node, "--test", ...CQ10_AND_GUARD] },
    { name: "environment-store file-backed SQLite leg (RUNX_ENV002_FILE_SQLITE=1, runs on Windows)",
      cmd: [node, vitest, "run", "--project", "@ecf/control-plane", "test/environment-store.test.ts"],
      cwd: join(root, "packages", "control-plane"),
      env: { RUNX_ENV002_FILE_SQLITE: "1" } },
  ],
};

const NOTICES = {
  windows: [
    "PLATFORM DECLARATION (F-I03): restricted-source-only launcher tests are",
    "  POSIX-only (permission bits, POSIX paths, nonroot semantics): NOT_RUN in",
    "  the Windows profile; they run fully in the Linux profile (`pnpm run",
    "  test:linux`). The file-backed SQLite environment-store leg DOES run here",
    "  (T10/T11 evidence, RUNX_ENV002_FILE_SQLITE=1). POSIX-gated unit tests",
    "  report as explicit skips — never deleted, never silently omitted.",
  ],
};

const argProfile = process.argv.includes("--profile")
  ? process.argv[process.argv.indexOf("--profile") + 1]
  : null;

// Selftest: prove the runner propagates a failing step's EXACT exit code
// (node scripts/test-profile.mjs --selftest → exit 0 only if the probe's 3
// survives the runner unchanged).
if (process.argv.includes("--selftest")) {
  const probe = spawnSync(node, [selfPath, "--probe-failing-step"],
    { stdio: "inherit" });
  const code = probe.status ?? 1;
  if (code === 3) {
    console.log("selftest OK: failing-step exit code preserved (3)");
    process.exit(0);
  }
  console.error(`selftest FAILED: expected exit 3, got ${code}`);
  process.exit(1);
}
if (process.argv.includes("--probe-failing-step")) {
  console.log("=== probe: single intentionally failing step (expect exit 3) ===");
  PROFILES.windows = [{ name: "probe failing step", cmd: [node, "-e", "process.exit(3)"] }];
}
const probeProfile = process.argv.includes("--probe-failing-step") ? "windows" : null;

const detected = process.platform === "win32" ? "windows" : "linux";
const profile = probeProfile ?? argProfile ?? detected;
if (!PROFILES[profile]) {
  console.error(`unknown profile: ${profile} (expected linux|windows)`);
  process.exit(2);
}

console.log(`=== runx test profile: ${profile} (detected platform: ${detected}, ` +
  `node ${process.version}) ===`);
for (const line of NOTICES[profile] ?? []) console.log(line);

let failedCode = 0;
for (const [i, step] of PROFILES[profile].entries()) {
  console.log(`\n--- [${profile} ${i + 1}/${PROFILES[profile].length}] ${step.name}`);
  const result = spawnSync(step.cmd[0], step.cmd.slice(1), {
    cwd: step.cwd ?? root,
    stdio: "inherit",
    env: { ...process.env, ...(step.env ?? {}) },
    shell: false,
  });
  // Preserve the subject's real exit code; a spawn error / null status is 1.
  const code = result.status ?? 1;
  if (code !== 0) {
    console.error(`--- step FAILED: ${step.name} (exit ${code})`);
    failedCode = code;
    break;
  }
}
if (failedCode !== 0) process.exit(failedCode);
console.log(`\n=== profile ${profile}: all steps passed ===`);
