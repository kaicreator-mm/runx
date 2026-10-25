/** T12 platform-matched test profile runner (F-I01/F-I02/F-I03).
 *
 * `pnpm test` runs the profile matching the current platform:
 *   - linux:   every package vitest suite + quality TS (CQ00) + CQ10 node:test
 *              suites + contracts import guard + restricted-source-only
 *              launcher tests + file-backed SQLite environment-store leg
 *              (RUNX_ENV002_FILE_SQLITE=1).
 *   - windows: every package vitest suite (POSIX-only tests are VISIBLE
 *              platform-gated skips, never deleted) + quality TS (CQ00) +
 *              CQ10 node:test suites + contracts import guard. The restricted
 *              launcher and the file-SQLite leg are POSIX-only and are
 *              declared NOT_RUN here with a visible notice.
 *
 * Real exit codes: each step runs with inherited stdio and the runner exits
 * with the failing step's exact code; no pipelines, no swallowed codes.
 * Force a profile explicitly with `--profile linux|windows`.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
const node = process.execPath;

const CQ10_AND_GUARD = [
  "scripts/quality/cq10-runtime-graph.test.mjs",
  "scripts/quality/cq10-source-quality.test.mjs",
  "scripts/quality/cq10-storage-integrity.test.mjs",
  "scripts/quality/contracts-import-guard.test.mjs",
];

const PROFILES = {
  linux: [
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
    { name: "package suites (vitest, all projects; POSIX-only tests are visible platform-gated skips)",
      cmd: [node, vitest, "run"] },
    { name: "quality TS (CQ00, scripts/quality)",
      cmd: [node, vitest, "run", "--config", "scripts/quality/vitest.config.ts"] },
    { name: "CQ10 node:test suites + contracts import guard",
      cmd: [node, "--test", ...CQ10_AND_GUARD] },
  ],
};

const NOTICES = {
  windows: [
    "PLATFORM DECLARATION (F-I03): restricted-source-only launcher tests and the",
    "  file-backed SQLite environment-store leg are POSIX-only (permission bits,",
    "  POSIX paths): NOT_RUN in the Windows profile; they run fully in the Linux",
    "  profile (`pnpm run test:linux`). POSIX-gated unit tests above report as",
    "  explicit skips — never deleted, never silently omitted.",
  ],
};

const argProfile = process.argv.includes("--profile")
  ? process.argv[process.argv.indexOf("--profile") + 1]
  : null;
const detected = process.platform === "win32" ? "windows" : "linux";
const profile = argProfile ?? detected;
if (!PROFILES[profile]) {
  console.error(`unknown profile: ${profile} (expected linux|windows)`);
  process.exit(2);
}

console.log(`=== runx test profile: ${profile} (detected platform: ${detected}, ` +
  `node ${process.version}) ===`);
for (const line of NOTICES[profile] ?? []) console.log(line);

let failed = false;
for (const [i, step] of PROFILES[profile].entries()) {
  console.log(`\n--- [${profile} ${i + 1}/${PROFILES[profile].length}] ${step.name}`);
  const result = spawnSync(step.cmd[0], step.cmd.slice(1), {
    cwd: step.cwd ?? root,
    stdio: "inherit",
    env: { ...process.env, ...(step.env ?? {}) },
    shell: false,
  });
  const code = result.status ?? 1;
  if (code !== 0) {
    console.error(`--- step FAILED: ${step.name} (exit ${code})`);
    failed = true;
    break;
  }
}
if (failed) process.exit(1);
console.log(`\n=== profile ${profile}: all steps passed ===`);
