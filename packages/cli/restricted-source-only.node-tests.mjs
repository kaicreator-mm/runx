import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, symlinkSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADMIN_PORT, CP_PORT, LOOPBACK, assertProtected,
  makeCleanChildEnv, makeLockedConfig, makeInertAdminConfig, readProtectedText,
} from "./restricted-source-only.mjs";

test("restricted product config forces trusted nonroot source-only capability set", () => {
  const config = makeLockedConfig("tenant_one", "/private/state");
  assert.deepEqual(config.listen, { host: "127.0.0.1", port: 8787 });
  assert.equal(CP_PORT, 8787);
  assert.equal(ADMIN_PORT, 8788);
  assert.equal(LOOPBACK, "127.0.0.1");
  assert.deepEqual(config.providers, { aliyun: null, tencent: null, fake: false });
  assert.deepEqual(config.storage, { scheme: "fs", root: "/private/state/storage" });
  assert.equal(config.network.publicIp, false);
  assert.equal(config.allowOnDemandFallback, false);
  assert.equal(config.environments.enabled, false);
  assert.equal(config.v06.workspace.enabled, false);
  assert.equal(config.v06.network.enabled, false);
  assert.equal(config.v06.nativeRuntime.enabled, false);
  assert.equal(config.v06.ingress.enabled, false);
  assert.equal(config.v06.ingress.publicExposureEnabled, false);
  const adminConfig = makeInertAdminConfig("tenant_one", "/private/state");
  assert.equal(config.dbPath, "/private/state/ecf.sqlite");
  assert.equal(adminConfig.dbPath, "/private/state/admin-inert-cp.sqlite");
  assert.notEqual(adminConfig.dbPath, config.dbPath, "Admin's inert CP must never contend for live CP SQLite lock");
  assert.deepEqual(adminConfig.listen, config.listen);
  assert.deepEqual(adminConfig.providers, config.providers);
    assert.equal(config.ssh.publicKey, "");
  assert.equal(config.adminToken, undefined); // injected only through protected child environment
  assert.throws(() => makeLockedConfig("../bad", "/private/state"), /ADMISSION_DENIED/);
  assert.throws(() => makeLockedConfig("a/b", "/private/state"), /ADMISSION_DENIED/);
});

test("child environment is immutable allowlist without inherited dangerous overrides", () => {
  const saved = process.env.ECF_LISTEN_HOST;
  const savedNode = process.env.NODE_OPTIONS;
  const savedCloud = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
  try {
    process.env.ECF_LISTEN_HOST = "0.0.0.0";
    process.env.NODE_OPTIONS = "--inspect=0.0.0.0";
    process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = "unauthorized-secret";
    const env = makeCleanChildEnv("c".repeat(40), "b".repeat(40), "/home/trusted");
    assert.deepEqual(Object.keys(env).sort(), [
      "ECF_ADMIN_BOOTSTRAP_PASSWORD", "ECF_ADMIN_TOKEN", "ECF_CP_URL",
      "HOME", "NODE_ENV", "PATH",
    ].sort());
    assert.equal(env.ECF_CP_URL, "http://127.0.0.1:8787");
    assert.equal(env.ECF_LISTEN_HOST, undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.ALIBABA_CLOUD_ACCESS_KEY_ID, undefined);
    assert.ok(Object.isFrozen(env));
    assert.throws(() => makeCleanChildEnv("short", "b".repeat(40), "/x"), /ADMISSION_DENIED/);
  } finally {
    if (saved === undefined) delete process.env.ECF_LISTEN_HOST;
    else process.env.ECF_LISTEN_HOST = saved;
    if (savedNode === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNode;
    if (savedCloud === undefined) delete process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
    else process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = savedCloud;
  }
});

test("profile and secrets reject symlinks, wrong permissions and multiline values", () => {
  const root = mkdtempSync(join(tmpdir(), "runx-v061-limited-test-"));
  try {
    const profile = join(root, "profile");
    mkdirSync(profile, { mode: 0o700 });
    assertProtected(profile, "dir");
    const good = join(profile, "good");
    writeFileSync(good, "z".repeat(40), { mode: 0o600 });
    assert.equal(readProtectedText(good, 32), "z".repeat(40));
    chmodSync(good, 0o644);
    assert.throws(() => readProtectedText(good, 32), /ADMISSION_DENIED/);
    chmodSync(good, 0o600);
    const linked = join(profile, "linked");
    symlinkSync(good, linked);
    assert.throws(() => readProtectedText(linked, 32), /ADMISSION_DENIED/);
    const multiline = join(profile, "multiline");
    writeFileSync(multiline, "z".repeat(40) + "\n", { mode: 0o600 });
    assert.throws(() => readProtectedText(multiline, 32), /ADMISSION_DENIED/);
    chmodSync(profile, 0o755);
    assert.throws(() => assertProtected(profile, "dir"), /ADMISSION_DENIED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
