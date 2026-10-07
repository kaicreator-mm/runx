// INT001 harness — evidence bundle writer + sanitizer (Q4 convention;
// DC-ID-1 / DC-SAN-1 / DC-NP-1 helpers).
//
// Usage (post-run, from the harness root):
//   node lib/evidence.mjs sha256sums <runDir>
//     write SHA256SUMS over every committed blob byte (git-add-safe: sha256
//     of file bytes, WIR001 run-20261005-b1 convention)
//   node lib/evidence.mjs sanitize <runDir> [secretsJson...]
//     DC-SAN-1 gate: scan every artifact for (a) the literal secret values
//     listed in the given secrets JSON files ({key: value} maps), (b) common
//     credential shapes (authorization bearer headers with long tokens,
//     ecf_session cookie values, signed-url query params). Exit 1 on any hit
//     with the file + line; exit 0 clean. Never prints the secret itself,
//     only its key/sha256 prefix.
//   node lib/evidence.mjs np-diff <repoRoot> <candidateSha>
//     DC-NP-1: prove ZERO product-source change vs the candidate
//     (git diff --stat <sha> -- packages/ package.json pnpm-lock.yaml is empty).
import { createHash } from "node:crypto";
import { readdirSync, statSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { execFileSync } from "node:child_process";

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (entry === "screenshots" || entry === "raw") {
        out.push(p); // still recurse below (screenshots are pngs - skip content)
      }
      out.push(...walk(p));
    } else {
      out.push(p);
    }
  }
  return out.filter((p) => statSync(p).isFile());
}

function sha256sums(runDir) {
  const files = walk(runDir).filter((p) => relative(runDir, p) !== `SHA256SUMS${sep}` && relative(runDir, p) !== "SHA256SUMS");
  const lines = [];
  for (const p of files.sort()) {
    const h = createHash("sha256").update(readFileSync(p)).digest("hex");
    lines.push(`${h}  ${relative(runDir, p).replaceAll("\\", "/")}`);
  }
  writeFileSync(join(runDir, "SHA256SUMS"), `${lines.join("\n")}\n`);
  console.log(`SHA256SUMS: ${lines.length} files`);
}

const GENERIC_PATTERNS = [
  /[Aa]uthorization:\s*Bearer\s+[A-Za-z0-9._-]{24,}/,
  /ecf_session=[A-Za-z0-9._-]{24,}/,
  /[?&](signature|X-Amz-Signature|sig)=[A-Za-z0-9]{16,}/,
  /\b(?:X-Amz-Signature|X-Goog-Signature)=[A-Za-z0-9%/+]{24,}/,
];

function sanitize(runDir, secretFiles) {
  const secrets = [];
  for (const sf of secretFiles) {
    if (!existsSync(sf)) continue;
    const parsed = JSON.parse(readFileSync(sf, "utf8"));
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value.length >= 8) secrets.push({ key, value });
    }
  }
  let hits = 0;
  for (const p of walk(runDir)) {
    if (p.endsWith(".png") || p.endsWith(".sqlite") || p.endsWith(".sqlite-wal") || p.endsWith(".zip")) continue;
    const rel = relative(runDir, p);
    let text;
    try {
      text = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      for (const s of secrets) {
        if (line.includes(s.value)) {
          hits += 1;
          console.log(`SANITIZE-HIT ${rel}:${i + 1} secret=${s.key} sha256=${createHash("sha256").update(s.value).digest("hex").slice(0, 8)}`);
        }
      }
      for (const pat of GENERIC_PATTERNS) {
        if (pat.test(line) && !/SANITIZE-HIT/.test(line)) {
          hits += 1;
          console.log(`SANITIZE-HIT ${rel}:${i + 1} pattern=${String(pat).slice(0, 40)}`);
        }
      }
    });
  }
  if (hits > 0) {
    console.log(`SANITIZE FAIL: ${hits} hit(s)`);
    process.exit(1);
  }
  console.log("SANITIZE PASS: no credential-shaped content in committed artifacts");
}

function npDiff(repoRoot, candidateSha) {
  let out = "";
  try {
    out = execFileSync("git", ["-C", repoRoot, "diff", "--stat", candidateSha, "--", "packages/", "package.json", "pnpm-lock.yaml"], { encoding: "utf8" });
  } catch (error) {
    console.error(`np-diff failed: ${error.message}`);
    process.exit(1);
  }
  if (out.trim() === "") {
    console.log("DC-NP-1 PASS: zero product-source delta vs candidate");
  } else {
    console.log(`DC-NP-1 FAIL:\n${out}`);
    process.exit(1);
  }
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "sha256sums") sha256sums(args[0]);
else if (cmd === "sanitize") sanitize(args[0], args.slice(1));
else if (cmd === "np-diff") npDiff(args[0], args[1]);
else {
  console.error("usage: evidence.mjs sha256sums|sanitize|np-diff ...");
  process.exit(2);
}
