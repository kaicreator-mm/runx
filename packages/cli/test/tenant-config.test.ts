/**
 * T01 (#263): deployment-effective tenant CLI bootstrap contract
 * (single-tenant Product amendment; L2 §4 deployment boundary).
 *
 * Covers the CLI-owned slice only: the explicit owner-specified `tenant`
 * config value, env-switch denial, precedence stability, the fresh-install
 * default, and the fail-closed diagnostic for deployments whose persisted
 * tenant identities cannot be classified from CLI-only config (CP/Admin
 * resolution is W01+). No cloud, no external network.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import {
  FRESH_DEPLOYMENT_TENANT,
  loadConfig,
  requireEffectiveTenant,
  resolveEffectiveTenant,
} from "../src/config.ts";

function withConfigFile(contents: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ecf-tenant-test-"));
  const file = path.join(dir, "ecf.config.json");
  writeFileSync(file, JSON.stringify(contents));
  return file;
}

describe("tenant config contract (T01)", () => {
  it("explicit configured effective tenant is stable across loadConfig", () => {
    const { config, source } = loadConfig("", {}, { tenant: "acme" });
    expect(config.tenant).toBe("acme");
    expect(source).toBeNull();
    expect(resolveEffectiveTenant(config, source)).toEqual({ kind: "configured", tenant: "acme" });
    expect(requireEffectiveTenant(config, source)).toBe("acme");
  });

  it("explicit configured tenant survives serialize/reload unchanged", () => {
    const first = loadConfig("", {}, { tenant: "acme", deployment: "prod" });
    const serialized = JSON.stringify(first.config);
    const second = loadConfig("", {}, JSON.parse(serialized));
    expect(second.config.tenant).toBe("acme");
    expect(resolveEffectiveTenant(second.config, second.source)).toEqual({
      kind: "configured",
      tenant: "acme",
    });
    // Resolution is deterministic across reloads.
    expect(requireEffectiveTenant(second.config, second.source)).toBe(
      requireEffectiveTenant(first.config, first.source),
    );
  });

  it("file-supplied explicit tenant resolves as configured", () => {
    const file = withConfigFile({ tenant: "file-tenant", deployment: "prod" });
    try {
      const { config, source } = loadConfig(file, {}, {});
      expect(config.tenant).toBe("file-tenant");
      expect(resolveEffectiveTenant(config, source)).toEqual({ kind: "configured", tenant: "file-tenant" });
    } finally {
      rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("applies the safe fresh default only for a fresh, known (zero-config) deployment", () => {
    // Review #286 P2-286-02: the fresh positive control must NOT depend on the
    // ambient process cwd / default SQLite absence. Bind an isolated, provably
    // empty temporary directory as the cwd for the relative default dbPath.
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-tenant-fresh-"));
    try {
      const { config, source } = loadConfig("", {}, {}, { cwd: dir });
      expect(source).toBeNull();
      expect(config.tenant ?? null).toBeNull();
      expect(config.dbPath).toBe(".ecf/ecf.sqlite");
      expect(resolveEffectiveTenant(config, source, { cwd: dir })).toEqual({
        kind: "fresh-default",
        tenant: FRESH_DEPLOYMENT_TENANT,
      });
      expect(requireEffectiveTenant(config, source, { cwd: dir })).toBe(FRESH_DEPLOYMENT_TENANT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does NOT promote an explicit existing dbPath to proven fresh (freshness UNPROVEN, fail-closed)", () => {
    // Review #271 P1-271-01: no config file + deployment=dev proves nothing
    // about persistence. An explicit dbPath pointing at an existing file may
    // hold prior (foreign/mixed/legacy) tenant rows that CLI-only config
    // cannot classify — never issue the fresh default; fail closed until the
    // W01 persisted Store verification.
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-tenant-db-"));
    const db = path.join(dir, "existing.sqlite");
    writeFileSync(db, "legacy-persisted-state");
    try {
      const { config, source } = loadConfig("", {}, { deployment: "dev", dbPath: db });
      expect(source).toBeNull();
      expect(config.tenant ?? null).toBeNull();
      const resolution = resolveEffectiveTenant(config, source);
      expect(resolution.kind).toBe("unresolved");
      expect(() => requireEffectiveTenant(config, source)).toThrowError(EcfError);
      if (resolution.kind === "unresolved") {
        // Diagnostic must name the persistence proof gap (W01 handoff), not
        // silently fall back to the fresh default tenant.
        expect(resolution.reason).toMatch(/persisted|persistence|dbPath/i);
        expect(resolution.reason).not.toBe("");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats unknown / mixed / legacy persisted DB content as freshness-UNPROVEN", () => {
    // Any pre-existing persistence file — even content the CLI cannot
    // recognize — is UNPROVEN, never fresh-known. Authoritative row
    // classification is W01's persisted Store check; the CLI must not guess.
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-tenant-legacy-"));
    try {
      for (const content of [
        "SQLite format 3\x00legacy-foreign-tenant-rows", // plausible legacy DB
        "totally-unknown-binary-garbage", // unrecognized content
      ]) {
        const db = path.join(dir, `db-${content.length}.sqlite`);
        writeFileSync(db, content);
        const { config, source } = loadConfig("", {}, { deployment: "dev", dbPath: db });
        expect(resolveEffectiveTenant(config, source).kind).toBe("unresolved");
        expect(() => requireEffectiveTenant(config, source)).toThrowError(EcfError);
      }
      // The built-in default path existing on disk is equally UNPROVEN
      // (an operator may have populated a previous zero-config dev install).
      const defaultDb = path.join(dir, ".ecf", "ecf.sqlite");
      mkdirSync(path.dirname(defaultDb), { recursive: true });
      writeFileSync(defaultDb, "SQLite format 3\x00old-rows");
      const dev = loadConfig("", {}, { dbPath: defaultDb });
      expect(dev.source).toBeNull();
      expect(resolveEffectiveTenant(dev.config, dev.source).kind).toBe("unresolved");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does NOT promote the built-in default dbPath to fresh when it exists in the bound cwd (isolated)", () => {
    // Review #286 P2-286-02: negative oracle for the built-in default path,
    // bound to an isolated cwd (never the ambient process cwd).
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-tenant-defaultdb-"));
    try {
      mkdirSync(path.join(dir, ".ecf"), { recursive: true });
      writeFileSync(path.join(dir, ".ecf", "ecf.sqlite"), "SQLite format 3\x00published-rows");
      const { config, source } = loadConfig("", {}, {}, { cwd: dir });
      expect(source).toBeNull();
      expect(config.dbPath).toBe(".ecf/ecf.sqlite");
      expect(resolveEffectiveTenant(config, source, { cwd: dir }).kind).toBe("unresolved");
      expect(() => requireEffectiveTenant(config, source, { cwd: dir })).toThrowError(EcfError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the configured dbPath cannot be inspected (parent component is a regular file)", () => {
    // Review #286 P1-286-01: an uninspectable path (traversal blocked by a
    // regular file where a directory is required) is NOT proof of absence.
    // existsSync-style checks report such paths as absent (ENOENT on Windows,
    // ENOTDIR on POSIX) and would falsely promote the deployment to fresh.
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-tenant-blocked-"));
    try {
      const blocker = path.join(dir, "blocker");
      writeFileSync(blocker, "a regular file, not a directory");
      const db = path.join(blocker, "ecf.sqlite");
      const { config, source } = loadConfig("", {}, { deployment: "dev", dbPath: db });
      const resolution = resolveEffectiveTenant(config, source);
      expect(resolution.kind).toBe("unresolved");
      if (resolution.kind === "unresolved") {
        expect(resolution.reason).toMatch(/UNPROVEN/i);
        // W01 Store evidence handoff: the diagnostic must route the authority
        // transfer to the CP/Admin authoritative source.
        expect(resolution.reason).toMatch(/CP\/Admin/);
        expect(resolution.reason).toMatch(/W01/);
      }
      expect(() => requireEffectiveTenant(config, source)).toThrowError(EcfError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the dbPath parent denies access (EACCES, POSIX-only)", (ctx) => {
    // Review #286 P1-286-01: a permission-denied parent makes dbPath
    // uninspectable; existsSync reports false (a false negative) and must
    // never yield a fresh default. Covered on POSIX only: Windows cannot
    // revoke directory search permission portably, and the same fail-closed
    // branch is exercised above via the parent-is-a-regular-file oracle.
    if (process.platform === "win32") ctx.skip();
    if (typeof process.getuid === "function" && process.getuid() === 0) ctx.skip();
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-tenant-eacces-"));
    const sealed = path.join(dir, "sealed");
    mkdirSync(sealed);
    try {
      chmodSync(sealed, 0o000); // no search permission on the parent
      const db = path.join(sealed, "ecf.sqlite");
      const { config, source } = loadConfig("", {}, { deployment: "dev", dbPath: db });
      const resolution = resolveEffectiveTenant(config, source);
      expect(resolution.kind).toBe("unresolved");
      if (resolution.kind === "unresolved") {
        expect(resolution.reason).toMatch(/UNPROVEN/i);
        expect(resolution.reason).toMatch(/W01/);
      }
      expect(() => requireEffectiveTenant(config, source)).toThrowError(EcfError);
    } finally {
      chmodSync(sealed, 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a symlinked dbPath — including a dangling link — as UNPROVEN, never fresh", () => {
    // Review #286 P1-286-01: a symlink at dbPath is a placed artifact, not an
    // untouched fresh install. A dangling link is reported as absent by
    // existsSync (stat follows the link) and must not promote freshness.
    // Junctions ("junction" type) work unprivileged on Windows and may dangle;
    // on POSIX the type is ignored and a plain symlink is created.
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-tenant-link-"));
    try {
      const dangling = path.join(dir, "dangling.sqlite");
      symlinkSync(path.join(dir, "does-not-exist.sqlite"), dangling, "junction");
      const danglingCfg = loadConfig("", {}, { deployment: "dev", dbPath: dangling });
      const dResolution = resolveEffectiveTenant(danglingCfg.config, danglingCfg.source);
      expect(dResolution.kind).toBe("unresolved");
      if (dResolution.kind === "unresolved") {
        expect(dResolution.reason).toMatch(/symlink|symbolic link/i);
        expect(dResolution.reason).toMatch(/W01/);
      }
      expect(() => requireEffectiveTenant(danglingCfg.config, danglingCfg.source)).toThrowError(EcfError);
      // A link that resolves to an existing directory is equally UNPROVEN.
      const realDir = path.join(dir, "real-dir");
      mkdirSync(realDir);
      const linked = path.join(dir, "linked.sqlite");
      symlinkSync(realDir, linked, "junction");
      const linkedCfg = loadConfig("", {}, { deployment: "dev", dbPath: linked });
      expect(resolveEffectiveTenant(linkedCfg.config, linkedCfg.source).kind).toBe("unresolved");
      expect(() => requireEffectiveTenant(linkedCfg.config, linkedCfg.source)).toThrowError(EcfError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds a relative dbPath to the explicit cwd (relative-cwd misbinding is not silently fresh)", () => {
    // Review #286 P1-286-01: a relative dbPath must be resolved (path-safe
    // absolute normalization) against an explicit cwd binding, so a caller can
    // pin existence checks to the deployment directory instead of the ambient
    // process cwd. The same relative dbPath classifies differently — and
    // deterministically — per binding.
    const dirA = mkdtempSync(path.join(tmpdir(), "ecf-tenant-cwd-a-"));
    const dirB = mkdtempSync(path.join(tmpdir(), "ecf-tenant-cwd-b-"));
    try {
      writeFileSync(path.join(dirA, "attack.sqlite"), "foreign-tenant-rows");
      const { config, source } = loadConfig("", {}, { deployment: "dev", dbPath: "attack.sqlite" });
      expect(source).toBeNull();
      // Bound to the directory that actually holds the foreign DB: fail closed.
      expect(resolveEffectiveTenant(config, source, { cwd: dirA }).kind).toBe("unresolved");
      expect(() => requireEffectiveTenant(config, source, { cwd: dirA })).toThrowError(EcfError);
      // Bound to a provably empty directory: fresh is admissible there.
      expect(resolveEffectiveTenant(config, source, { cwd: dirB })).toEqual({
        kind: "fresh-default",
        tenant: FRESH_DEPLOYMENT_TENANT,
      });
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("treats an empty dbPath as uninspectable and fails closed (no silent fresh)", () => {
    // An empty dbPath normalizes onto the cwd itself (a directory): it cannot
    // name a persistence file, so freshness is never proven from it.
    const { config, source } = loadConfig("", {}, { deployment: "dev", dbPath: "" });
    const resolution = resolveEffectiveTenant(config, source);
    expect(resolution.kind).toBe("unresolved");
    if (resolution.kind === "unresolved") {
      expect(resolution.reason).toMatch(/dbPath/i);
    }
    expect(() => requireEffectiveTenant(config, source)).toThrowError(EcfError);
  });

  it("rejects explicit tenant:null as a typed validation error (cannot erase a configured tenant)", () => {
    // Review #271 P2-271-03: explicit null on the owner identity property is
    // an erasing override, not absence. Absence (undefined / key omitted)
    // remains allowed; an explicit null is rejected at parse time.
    expect(() => loadConfig("", {}, { tenant: null })).toThrowError(/invalid ecf config/);
    const file = withConfigFile({ tenant: "file-tenant" });
    try {
      // Programmatic {tenant:null} must not clear the file-configured tenant.
      expect(() => loadConfig(file, {}, { tenant: null })).toThrowError(/invalid ecf config/);
      // ...and a file tenant of explicit null is itself rejected.
      const nullFile = withConfigFile({ tenant: null });
      try {
        expect(() => loadConfig(nullFile, {}, {})).toThrowError(/invalid ecf config/);
      } finally {
        rmSync(path.dirname(nullFile), { recursive: true, force: true });
      }
    } finally {
      rmSync(path.dirname(file), { recursive: true, force: true });
    }
    // True absence is unchanged (dev zero-config still reaches resolution).
    const absent = loadConfig("", {}, {});
    expect(absent.config.tenant ?? null).toBeNull();
    expect(resolveEffectiveTenant(absent.config, absent.source).kind).toBe("fresh-default");
  });

  it("does NOT apply the fresh default once a deployment identity is configured without a tenant (fail-closed)", () => {
    // Config file present but no tenant: persisted state may exist and cannot
    // be classified from CLI-only config.
    const file = withConfigFile({ deployment: "prod" });
    try {
      const { config, source } = loadConfig(file, {}, {});
      expect(config.tenant ?? null).toBeNull();
      expect(resolveEffectiveTenant(config, source).kind).toBe("unresolved");
      expect(() => requireEffectiveTenant(config, source)).toThrowError(EcfError);
    } finally {
      rmSync(path.dirname(file), { recursive: true, force: true });
    }
    // Same for a programmatically named deployment with no config file.
    const prog = loadConfig("", {}, { deployment: "prod" });
    expect(resolveEffectiveTenant(prog.config, prog.source).kind).toBe("unresolved");
  });

  it("rejects empty, whitespace-only, control-character and path-like tenants", () => {
    expect(() => loadConfig("", {}, { tenant: "" })).toThrowError(/invalid ecf config/);
    expect(() => loadConfig("", {}, { tenant: "   " })).toThrowError(/invalid ecf config/);
    expect(() => loadConfig("", {}, { tenant: "bad\ttenant" })).toThrowError(/invalid ecf config/);
    expect(() => loadConfig("", {}, { tenant: "a/b" })).toThrowError(/invalid ecf config/);
    expect(() => loadConfig("", {}, { tenant: ".." })).toThrowError(/invalid ecf config/);
  });

  it("denies any environment-variable tenant switch (no admin-supplied tenant via env)", () => {
    expect(() => loadConfig("", { ECF_TENANT: "other" }, {})).toThrowError(EcfError);
    expect(() => loadConfig("", { ECF_TENANT: "other" }, {})).toThrowError(/ECF_TENANT/);
    // Even an empty env value is a denied switch attempt, not a no-op.
    expect(() => loadConfig("", { ECF_TENANT: "" }, {})).toThrowError(/ECF_TENANT/);
    // An explicit config tenant is unaffected by unrelated env vars.
    const { config } = loadConfig("", { ECF_DEPLOYMENT: "renamed" }, { tenant: "acme" });
    expect(config.tenant).toBe("acme");
  });

  it("never treats the configured deployment ID as the tenant", () => {
    const file = withConfigFile({ deployment: "acme" });
    try {
      const { config, source } = loadConfig(file, {}, {});
      const resolution = resolveEffectiveTenant(config, source);
      expect(resolution.kind).not.toBe("configured");
      if (resolution.kind === "unresolved") {
        expect(resolution.reason).not.toContain("acme");
      }
      // The deployment name must never surface as an assigned tenant value.
      expect(() => requireEffectiveTenant(config, source)).toThrowError(/tenant/);
    } finally {
      rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("keeps file < programmatic precedence stable for the tenant", () => {
    const file = withConfigFile({ tenant: "file-tenant" });
    try {
      const fromFile = loadConfig(file, {}, {});
      expect(requireEffectiveTenant(fromFile.config, fromFile.source)).toBe("file-tenant");
      const overridden = loadConfig(file, {}, { tenant: "prog-tenant" });
      expect(requireEffectiveTenant(overridden.config, overridden.source)).toBe("prog-tenant");
    } finally {
      rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("fail-closed diagnostic for unclassified persisted identity: no arbitrary tenant assignment", () => {
    const file = withConfigFile({ deployment: "prod" });
    try {
      const { config, source } = loadConfig(file, {}, {});
      const resolution = resolveEffectiveTenant(config, source);
      expect(resolution.kind).toBe("unresolved");
      let message = "";
      try {
        requireEffectiveTenant(config, source);
      } catch (err) {
        expect(err).toBeInstanceOf(EcfError);
        message = err instanceof Error ? err.message : "";
      }
      expect(message).not.toBe("");
      // The diagnostic must point at the CP/Admin authoritative source and
      // must instruct against silent retagging/coalescing of legacy rows.
      expect(message).toMatch(/CP\/Admin/);
      expect(message).toMatch(/quarantine|deny|migrat/i);
      expect(message).toMatch(/never silently (retag|coalesce|merge)/i);
    } finally {
      rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("logs no sensitive secrets in resolutions, diagnostics or warnings", () => {
    const AGENT_SECRET = "sup3r-s3cret-agent-value";
    const ADMIN_TOKEN = "sup3r-s3cret-admin-token";
    const { config, source, warnings } = loadConfig("", {}, {
      deployment: "prod",
      agentSecret: AGENT_SECRET,
      adminToken: ADMIN_TOKEN,
    });
    const resolution = resolveEffectiveTenant(config, source);
    let diagnostic = "";
    try {
      requireEffectiveTenant(config, source);
    } catch (err) {
      diagnostic = err instanceof Error ? err.message : "";
    }
    const haystack = JSON.stringify({ resolution, diagnostic, warnings });
    expect(haystack).not.toContain(AGENT_SECRET);
    expect(haystack).not.toContain(ADMIN_TOKEN);
    // Fresh-default path too.
    const fresh = loadConfig("", {}, { agentSecret: AGENT_SECRET, adminToken: ADMIN_TOKEN });
    expect(JSON.stringify(resolveEffectiveTenant(fresh.config, fresh.source))).not.toContain(AGENT_SECRET);
  });
});
