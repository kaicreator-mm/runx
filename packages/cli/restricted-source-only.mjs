/**
 * runx v0.6.1 limited source-only operator launcher.
 * Qualified posture: Linux nonroot, loopback CP/Admin, local SQLite+FS.
 * This executable is intentionally not a general-purpose ecf CLI wrapper.
 *
 * Run with: node packages/cli/restricted-source-only.mjs
 * Arguments and untrusted parent ECF-prefixed, cloud and proxy environment are NEVER forwarded.
 * Operator-owned files (0600) under ~/.config/runx-v061-limited:
 *   tenant, cp-token, admin-bootstrap-password
 * All runtime state stays under that protected directory's state/ child.
 */
import { spawn } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, renameSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CP_PORT = 8787;
export const ADMIN_PORT = 8788;
export const LOOPBACK = "127.0.0.1";

function admissionError(reason) {
  const error = new Error("RESTRICTED_SOURCE_ONLY_ADMISSION_DENIED: " + reason);
  error.code = "RESTRICTED_SOURCE_ONLY_ADMISSION_DENIED";
  return error;
}

export function assertProtected(path, kind, uid = process.getuid?.()) {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || (kind === "dir" ? !st.isDirectory() : !st.isFile())) {
    throw admissionError("protected " + kind + " is missing or invalid");
  }
  if (uid == null || st.uid !== uid || (st.mode & 0o077) !== 0) {
    throw admissionError("protected " + kind + " has unsafe ownership/permissions");
  }
  return st;
}

export function readProtectedText(path, minLength, uid = process.getuid?.()) {
  const st = assertProtected(path, "file", uid);
  if (st.size === 0 || st.size > 4096) throw admissionError("protected file length invalid");
  const raw = readFileSync(path, "utf8");
  // No shell syntax, multiline credentials, embedded NULs or trailing whitespace.
  if (raw !== raw.trim() || /[\r\n\0]/.test(raw) ||
      raw.length < minLength || raw.length > 512) {
    throw admissionError("protected file value invalid");
  }
  return raw;
}

export function makeLockedConfig(tenant, stateDir) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(tenant)) {
    throw admissionError("invalid pinned deployment tenant");
  }
  return {
    deployment: "runx-v061-limited",
    tenant,
    listen: { host: LOOPBACK, port: CP_PORT },
    dbPath: join(stateDir, "ecf.sqlite"),
    storage: { scheme: "fs", root: join(stateDir, "storage") },
    providers: { aliyun: null, tencent: null, fake: false },
    allowOnDemandFallback: false,
    network: { publicIp: false },
    ssh: { publicKey: "" },
    environments: { enabled: false },
    v06: {
      workspace: { enabled: false },
      network: { enabled: false },
      nativeRuntime: { enabled: false },
      ingress: { enabled: false, publicExposureEnabled: false },
    },
  };
}

/**
 * Standalone admin builds a provider-composition CP even if providers are
 * disabled. Keep its inert store strictly separate from the LIVE CP store.
 * Never attempt to bypass the product's SQLite single-active CAS guard.
 */
export function makeInertAdminConfig(tenant, stateDir) {
  const config = makeLockedConfig(tenant, stateDir);
  config.dbPath = join(stateDir, "admin-inert-cp.sqlite");
  return config;
}

export function makeCleanChildEnv(cpToken, bootstrapPassword, trustedHome) {
  if (cpToken.length < 32 || bootstrapPassword.length < 32) {
    throw admissionError("strong CP and Admin secrets required");
  }
  // No inherited CLOUD, ECF, SSH, proxy, NODE_OPTIONS or dynamic loader variables.
  return Object.freeze({
    HOME: trustedHome,
    PATH: "/usr/bin:/bin",
    NODE_ENV: "production",
    ECF_ADMIN_TOKEN: cpToken,
    ECF_ADMIN_BOOTSTRAP_PASSWORD: bootstrapPassword,
    ECF_CP_URL: "http://" + LOOPBACK + ":" + CP_PORT,
  });
}

function createStateDirectory(profile) {
  const dir = join(profile, "state");
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  assertProtected(dir, "dir");
  return dir;
}

function writeLockedConfig(path, data) {
  const temp = path + "." + process.pid + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", {
      encoding: "utf8", flag: "wx", mode: 0o600,
    });
    renameSync(temp, path); // atomic replacement; never follow a destination symlink
    assertProtected(path, "file");
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

export async function runRestrictedLauncher() {
  if (process.platform !== "linux" || process.getuid?.() == null ||
      process.getuid() === 0) {
    throw admissionError("nonroot Linux only");
  }
  // Two argv elements are Node and this script. No passthrough of caller flags.
  if (process.argv.length !== 2) throw admissionError("no extra argv permitted");
  const user = userInfo(); // OS passwd entry, not inherited HOME
  const profile = join(user.homedir, ".config", "runx-v061-limited");
  assertProtected(profile, "dir");
  const tenant = readProtectedText(join(profile, "tenant"), 1);
  const cpToken = readProtectedText(join(profile, "cp-token"), 32);
  const bootstrap = readProtectedText(join(profile, "admin-bootstrap-password"), 32);
  if (cpToken === bootstrap) throw admissionError("CP and Admin bootstrap secrets must differ");
  const state = createStateDirectory(profile);
  const configPath = join(profile, "locked-config.json");
  writeLockedConfig(configPath, makeLockedConfig(tenant, state));
  // Standalone Admin currently composes an inert CP instance for optional
  // provider handles even when providers are disabled. Its SqliteStore MUST
  // never contend with the real CP's single-active ecf.sqlite fence.
  // The Admin UI talks to the real CP over the pinned loopback HTTP URL.
  const adminConfigPath = join(profile, "locked-admin-config.json");
  const adminConfig = makeInertAdminConfig(tenant, state);
  writeLockedConfig(adminConfigPath, adminConfig);

  const cli = join(dirname(fileURLToPath(import.meta.url)), "src", "main.ts");
  if (!existsSync(cli)) throw admissionError("source-only CLI is missing");
  const childEnv = makeCleanChildEnv(cpToken, bootstrap, user.homedir);
  const spawnFixed = (args) => spawn(process.execPath, [cli, ...args], {
    cwd: state, env: childEnv, shell: false, stdio: "inherit",
    detached: true, // dedicated process group for bounded child cleanup
  });

  // No --dev, cloud credentials, public bind, custom exposure profile or ssh daemon.
  const cp = spawnFixed(["serve", "--config", configPath,
    "--host", LOOPBACK, "--port", String(CP_PORT)]);
  const admin = spawnFixed(["admin", "--config", adminConfigPath,
    "--host", LOOPBACK, "--port", String(ADMIN_PORT),
    "--db", join(state, "admin.sqlite")]);
  const children = [cp, admin];
  let stopping = false;
  let failed = false;
  let exited = 0;
  let forceTimer;
  function signalGroup(child, signal) {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); } catch (error) {
      if (error?.code !== "ESRCH") console.error("[runx limited] failed to signal child group");
    }
  }
  function stop(signal = "SIGTERM") {
    if (stopping) return;
    stopping = true;
    for (const child of children) signalGroup(child, signal);
    forceTimer = setTimeout(() => {
      failed = true;
      for (const child of children) signalGroup(child, "SIGKILL");
    }, 10_000);
  }
  process.once("SIGTERM", () => stop());
  process.once("SIGINT", () => stop());
  for (const child of children) {
    child.once("error", () => {
      failed = true;
      stop();
    });
    child.once("close", (code, signal) => {
      exited += 1;
      if (!stopping) {
        failed = true; // early CP/Admin exit invalidates the whole deployment
        stop();
      }
      if (code !== 0 && signal !== "SIGTERM") failed = true;
      if (exited === children.length) {
        if (forceTimer) clearTimeout(forceTimer);
        process.exitCode = failed ? 2 : 0;
      }
    });
  }
}

const invokedDirectly = process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  runRestrictedLauncher().catch(error => {
    // Never print secret values or raw configuration on admission failures.
    console.error("[runx limited] " +
      (error?.code === "RESTRICTED_SOURCE_ONLY_ADMISSION_DENIED"
        ? error.message
        : "launch rejected (protected state or source unavailable)"));
    process.exitCode = 2;
  });
}
