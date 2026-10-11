#!/usr/bin/env node
/**
 * F296-manifest (R5) — verify every SHA256SUMS entry of every U02 evidence
 * round (r1..r5) against the EXACT committed Git blob bytes, never a
 * worktree rendering.
 *
 * Read-only. No dependencies. Node >= 20.
 *
 *   node verify-manifests.mjs [--rev <git-rev>]
 *
 * For each round manifest (`SHA256SUMS` inside each `rN-YYYYMMDD` directory
 * under this run's parent evidence root):
 *   - the manifest itself is read from the given git rev when present
 *     (`git cat-file blob`), else from the worktree (reported as source);
 *   - every entry digest is recomputed from `git cat-file blob <rev>:<path>`
 *     (falling back to worktree bytes only for files not yet committed,
 *     reported as source);
 *   - the worktree bytes are hashed TOO, so any Windows text-transform
 *     (CRLF) divergence between worktree and blob is surfaced explicitly.
 *
 * Exit 0 only when every git-blob-sourced entry matches its manifest line.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const evidenceRoot = path.resolve(scriptDir, "..");

const args = process.argv.slice(2);
let rev = "HEAD";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--rev") rev = args[++i];
}

function gitBytes(revRef, repoPath) {
  try {
    return execFileSync("git", ["cat-file", "blob", `${revRef}:${repoPath}`], {
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

const rounds = readdirSync(evidenceRoot, { withFileTypes: true })
  .filter((e) => e.isDirectory() && /^r\d+-\d{8}$/.test(e.name))
  .map((e) => e.name)
  .sort();

let total = 0;
let matched = 0;
let blobFailures = 0;
const lines = [];

for (const round of rounds) {
  const manifestRel = `verify/v0.5.1-u02-view/${round}/SHA256SUMS`;
  let manifestText;
  let manifestSource;
  const fromGit = gitBytes(rev, manifestRel.replace(/\\/g, "/"));
  if (fromGit !== null) {
    manifestText = fromGit.toString("utf8");
    manifestSource = `git-blob@${rev}`;
  } else {
    const p = path.join(evidenceRoot, round, "SHA256SUMS");
    if (!existsSync(p)) continue;
    manifestText = readFileSync(p, "utf8");
    manifestSource = "worktree (not committed at rev)";
  }

  for (const rawLine of manifestText.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64}) \*(.+)$/.exec(rawLine.trim());
    if (!m) continue;
    total++;
    const [, expected, relPath] = m;
    const entryRel = path.posix.normalize(`verify/v0.5.1-u02-view/${round}/${relPath}`);
    const worktreePath = path.join(evidenceRoot, round, relPath);

    let actual = null;
    let source = "git-blob";
    const blob = gitBytes(rev, entryRel);
    if (blob !== null) {
      actual = sha256(blob);
    } else if (existsSync(worktreePath)) {
      actual = sha256(readFileSync(worktreePath));
      source = "worktree (not committed at rev)";
    }

    let worktreeHash = "(missing)";
    let transform = "(no worktree file)";
    if (existsSync(worktreePath)) {
      worktreeHash = sha256(readFileSync(worktreePath));
      transform = blob !== null && worktreeHash === actual ? "worktree==blob" : "WORKTREE_DIFFERS_FROM_BLOB";
    }

    const ok = actual !== null && actual === expected;
    if (ok) matched++;
    else if (source === "git-blob") blobFailures++;
    lines.push(
      `${ok ? "OK      " : "MISMATCH"} | ${round}/${relPath} | source=${source} | manifest=${expected} | actual=${actual} | ${transform}`,
    );
  }
  console.log(`round ${round}: manifest source ${manifestSource}`);
}

for (const line of lines) console.log(line);
console.log(`SUMMARY: ${matched}/${total} entries match (git-blob first); git-blob-sourced failures: ${blobFailures}`);
process.exit(blobFailures > 0 ? 1 : 0);
