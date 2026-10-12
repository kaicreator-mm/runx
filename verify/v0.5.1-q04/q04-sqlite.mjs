/**
 * Q04 (#311) — SQLite existing-state upgrade/open + rollback(refusal) + recovery
 * on the exact candidate version/v0.5.1@f37de9a1b202f5f486ac3e419b59eec7bd4f8720.
 *
 * Real prior-release state (created by REAL v0.3.0 / v0.5.0 serve + CLI submit,
 * hard-killed so the v0.3.0 DB carries a live rollback journal):
 *   - v0.3.0 DB: user_version=0 (unversioned) + 1 real job  → candidate must
 *     apply registry 0→2 additively and preserve state (upgrade path).
 *   - v0.5.0 DB: user_version=2 + 1 real job → same-head open, no loss.
 *   - refusal (forward-compat "rollback" guard): user_version=3 > head=2 must
 *     throw IncompatibleStoreSchemaError and leave the file byte-identical.
 *   - recovery: candidate serve on the migrated DB, submit, SIGKILL, reopen —
 *     integrity_check ok, rows intact, user_version unchanged.
 *
 * Copy-safe: every open happens on a copy under _tmp; originals untouched.
 */
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(process.argv[2] ?? ".");
const URLROOT = `file:///${ROOT.replace(/\\/g, "/")}`;
const RAW = path.join(ROOT, "verify", "v0.5.1-q04", "r1-20261012", "raw");
const TMP = "C:/xDev/kAiCreator/_tmp/q04-sqlite";
const MAIN = path.join(ROOT, "packages", "cli", "src", "main.ts");
const PORT = 18796;

const { SqliteStore } = await import(`${URLROOT}/packages/control-plane/src/store/sqlite.ts`);
const { STORE_SCHEMA_VERSION_HEAD } = await import(`${URLROOT}/packages/control-plane/src/store/migrations.ts`);

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const sha256 = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
import { readFileSync, appendFileSync } from "node:fs";
const log = (file, text) => appendFileSync(path.join(RAW, file), text + "\n");

const snap = (dbPath) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const uv = db.prepare("PRAGMA user_version").get();
    const integrity = db.prepare("PRAGMA integrity_check").get();
    let jobs = [];
    try {
      jobs = db.prepare("SELECT id, state FROM jobs ORDER BY id").all().map((r) => `${r.id}:${r.state}`);
    } catch { jobs = ["<no jobs table>"]; }
    return { user_version: uv.user_version, integrity: integrity.integrity_check, jobs };
  } finally { db.close(); }
};
const waitLine = (c, re, ms = 30000, label = "") => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const iv = setInterval(() => {
    const m = c.out().match(re);
    if (m) { clearInterval(iv); resolve(m); }
    else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error(`timeout ${label}: ${c.out().slice(-300)}`)); }
  }, 100);
});

mkdirSync(path.join(RAW), { recursive: true });
for (const f of ["sqlite-q04-checks.json", "sqlite-q04-log.jsonl"]) { try { rmSync(path.join(RAW, f), { force: true }); } catch {} }

const cases = [
  { name: "v030", src: path.join(TMP, "v030", "run", "ecf.sqlite"), srcJournal: path.join(TMP, "v030", "run", "ecf.sqlite-journal"), expectUvBefore: 0 },
  { name: "v050", src: path.join(TMP, "v050", "run", "ecf.sqlite"), srcJournal: path.join(TMP, "v050", "run", "ecf.sqlite-journal"), expectUvBefore: 1 },
];

let migratedV030 = null;
for (const c of cases) {
  const dir = path.join(TMP, "up", c.name);
  mkdirSync(dir, { recursive: true });
  const db = path.join(dir, "ecf.sqlite");
  for (const s of ["", "-journal", "-wal", "-shm"]) { try { rmSync(db + s, { force: true }); } catch {} }
  copyFileSync(c.src, db);
  if (c.srcJournal) { try { copyFileSync(c.srcJournal, db + "-journal"); } catch {} }

  const before = snap(db);
  log("sqlite-q04-log.jsonl", `${c.name}: BEFORE user_version=${before.user_version} integrity=${before.integrity} jobs=${before.jobs.join(",")}`);
  check(`${c.name}: real prior-release DB present with expected user_version=${c.expectUvBefore} (hot journal carried: ${c.srcJournal ? "yes" : "no"})`,
    before.user_version === c.expectUvBefore, `uv=${before.user_version} integrity=${before.integrity}`);

  const store = new SqliteStore(db); // constructor gates + migrates
  store.close();

  const after = snap(db);
  log("sqlite-q04-log.jsonl", `${c.name}: AFTER user_version=${after.user_version} integrity=${after.integrity} jobs=${after.jobs.join(",")}`);
  check(`${c.name}: candidate open upgrades/keeps schema at head ${STORE_SCHEMA_VERSION_HEAD} with integrity ok`,
    after.user_version === STORE_SCHEMA_VERSION_HEAD && after.integrity === "ok", `uv=${after.user_version} integrity=${after.integrity}`);
  check(`${c.name}: prior real job rows preserved byte-for-business (ids+states unchanged)`,
    after.jobs.length === before.jobs.length && after.jobs.every((j, i) => j === before.jobs[i]),
    `${before.jobs.length}→${after.jobs.length} ${after.jobs.join(",")}`);

  // idempotent double-open (no re-apply, no drift)
  const store2 = new SqliteStore(db);
  store2.close();
  const after2 = snap(db);
  check(`${c.name}: second open is a no-op (no double migration, state stable)`,
    after2.user_version === after.user_version && after2.jobs.join() === after.jobs.join() && after2.integrity === "ok", "");

  if (c.name === "v030") migratedV030 = db;
}

// ---- refusal: newer-than-head user_version must fail closed, file untouched ----
{
  const dir = path.join(TMP, "up", "refusal");
  mkdirSync(dir, { recursive: true });
  const db = path.join(dir, "ecf.sqlite");
  for (const s of ["", "-journal", "-wal", "-shm"]) { try { rmSync(db + s, { force: true }); } catch {} }
  copyFileSync(migratedV030, db);
  const raw = new DatabaseSync(db);
  raw.exec("PRAGMA user_version = 3"); // hypothetical future schema
  raw.close();
  const hBefore = sha256(db);
  let threw = null;
  try { const s = new SqliteStore(db); s.close(); } catch (e) { threw = e; }
  const hAfter = sha256(db);
  log("sqlite-q04-log.jsonl", `refusal: err=${threw?.name}:${String(threw?.message).slice(0, 120)} sha_before=${hBefore.slice(0, 16)} sha_after=${hAfter.slice(0, 16)}`);
  check("refusal: user_version=3 > head=2 rejected with IncompatibleStoreSchemaError (older binary refuses newer schema)",
    threw?.name === "IncompatibleStoreSchemaError", `${threw?.name}: ${String(threw?.message).slice(0, 80)}`);
  check("refusal: rejected open leaves the DB file byte-identical (sha256 before==after)", hBefore === hAfter, `${hBefore.slice(0, 12)}==${hAfter.slice(0, 12)}`);
}

// ---- recovery: candidate serve on migrated DB, submit, SIGKILL, reopen ------
{
  const dir = path.join(TMP, "up", "recovery");
  mkdirSync(dir, { recursive: true });
  const db = path.join(dir, "ecf.sqlite");
  for (const s of ["", "-journal", "-wal", "-shm"]) { try { rmSync(db + s, { force: true }); } catch {} }
  copyFileSync(migratedV030, db);
  const cfg = path.join(dir, "cfg.json");
  writeFileSync(cfg, JSON.stringify({ deployment: "q04-recovery", dbPath: db, listen: { host: "127.0.0.1", port: PORT } }));
  const c = spawn(process.execPath, [MAIN, "serve", "--dev", "--config", cfg], {
    cwd: dir, env: { ...process.env, ECF_AGENT_SECRET: "q04-rec-secret", ECF_ADMIN_TOKEN: "q04-rec-admin" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = [];
  c.stdout.on("data", (d) => out.push(d.toString()));
  c.stderr.on("data", (d) => out.push(d.toString()));
  c.out = () => out.join("");
  await waitLine(c, /listening on http:\/\/127\.0\.0\.1:\d+/, 30000, "recovery serve");

  // unique idempotency key — examples/job.json's fixed key would REPLAY the
  // migrated old job (idempotency AC8), we want a genuinely NEW row here
  const spec = JSON.parse(readFileSync(path.join(ROOT, "examples", "job.json"), "utf8"));
  spec.job.idempotency_key = "q04-recovery-" + Date.now();
  const submit = spawnSync(process.execPath, [MAIN, "submit", "--spec", JSON.stringify(spec), "--cp", `http://127.0.0.1:${PORT}`],
    { cwd: dir, encoding: "utf8", env: { ...process.env, ECF_ADMIN_TOKEN: "q04-rec-admin" }, timeout: 60000 });
  const jobId = (submit.stdout ?? "").match(/job_id:\s+([a-z0-9-]+)/)?.[1] ?? null;
  log("sqlite-q04-log.jsonl", `recovery: submit exit=${submit.status} job=${jobId}`);
  check("recovery: candidate serve boots on migrated old DB and accepts a new job submit", submit.status === 0 && !!jobId, `job=${jobId}`);

  // hard kill (no graceful shutdown — crash simulation), then reopen
  spawnSync("taskkill", ["/F", "/T", "/PID", String(c.pid)], { encoding: "utf8" });
  await new Promise((r) => setTimeout(r, 1500));
  const reopened = snap(db);
  log("sqlite-q04-log.jsonl", `recovery: after SIGKILL user_version=${reopened.user_version} integrity=${reopened.integrity} jobs=${reopened.jobs.join(",")}`);
  check("recovery: post-crash reopen passes integrity_check with schema head intact",
    reopened.integrity === "ok" && reopened.user_version === STORE_SCHEMA_VERSION_HEAD,
    `integrity=${reopened.integrity} uv=${reopened.user_version}`);
  check("recovery: both jobs (migrated old + new) survive the crash", reopened.jobs.length === 2, reopened.jobs.join(","));

  log("recovery-serve-stdout.log", c.out());
}

console.log(`\nSQLite-Q04 session: ${checks.filter((c) => c.ok).length}/${checks.length} PASS`);
writeFileSync(path.join(RAW, "sqlite-q04-checks.json"), JSON.stringify(checks, null, 1));
if (checks.some((c) => !c.ok)) process.exitCode = 1;
