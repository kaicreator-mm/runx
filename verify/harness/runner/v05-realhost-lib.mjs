#!/usr/bin/env node
/**
 * T-012 (#180) real-host journey harness — shared library.
 *
 * Evidence-plane ONLY (no production source is ever imported for mutation).
 * Everything here drives the REAL composed stack (composeReuseStack) on a REAL
 * fs storage backend + file-backed SQLite catalog, through REAL network origins
 * (Network-policy allowlist in force at the origin port) and REAL worker
 * toolchains (docker DinD daemons, npm CLI, pip, real local registries).
 *
 * Verdict discipline mirrors the T-011 runner:
 * - PROVEN_AT_REALHOST: the oracle element's machine assertion held on the
 *   executed real-host trace.
 * - NOT_PROVEN_AT_REALHOST: genuinely requires a property absent on this host;
 *   recorded with the exact missing capability tuple. NEVER fabricated.
 * - FAIL / DIVERGENT: the real trace violated a load-bearing expectation;
 *   recorded verbatim as a finding routed to the owning lane (never repaired).
 *
 * Frozen files imported read-only: evidence.schema.json, v0.5-catalog.json.
 */
import { createHash } from "node:crypto";
import { execSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, homedir as homeDir, platform, release, type, totalmem, freemem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const RUNNER_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(RUNNER_DIR, "..", "..", "..");
export const CATALOG_PATH = join(REPO_ROOT, "verify", "harness", "scenarios", "v0.5-catalog.json");
export const FROZEN_SCHEMA_PATH = join(REPO_ROOT, "verify", "harness", "evidence.schema.json");

export const enc = new TextEncoder();
export const bytesOf = (text) => enc.encode(text);
export const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
export const sha512Hex = (data) => createHash("sha512").update(data).digest("hex");
export const bytesEq = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
export const nowIso = () => new Date().toISOString();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const posix = (p) => String(p).split("\\").join("/");

export const importTs = (relFromRepoRoot) => import(pathToFileURL(join(REPO_ROOT, relFromRepoRoot)).href);

export function readJson(path, label) {
  if (!existsSync(path)) throw new Error(`${label}: file not found at ${path}`);
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Windows-safe recursive remove (retries on transient locks). */
export function rmRetry(target, { retries = 5, delayMs = 700 } = {}) {
  for (let i = 0; ; i++) {
    try { rmSync(target, { recursive: true, force: true }); return; }
    catch (e) { if (i >= retries) throw e; }
    atSyncSleep(delayMs);
  }
}
function atSyncSleep(ms) { execSync(`ping -n ${Math.floor(ms / 1000) + 1} 127.0.0.1 >nul`, { shell: "cmd.exe" }); }

/** Physical bytes retained under a directory (real disk, real files). */
export function dirSize(p) {
  let n = 0;
  if (!existsSync(p)) return 0;
  const stack = [p];
  while (stack.length > 0) {
    const cur = stack.pop();
    let st;
    try { st = statSync(cur); } catch { continue; }
    if (st.isDirectory()) { for (const e of readdirSync(cur)) stack.push(join(cur, e)); }
    else if (st.isFile()) n += st.size;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Process helpers (async spawn ONLY where a live server must keep serving)
// ---------------------------------------------------------------------------

const FNM_STABLE = join(homeDir(), "AppData", "Roaming", "fnm", "node-versions", "v24.21.0", "installation");
const NOCONV_ENV = { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*", PATH: `${FNM_STABLE};${process.env.PATH ?? ""}` };

/** Async spawn with captured output; NEVER blocks the event loop.
 * shell option: "none" (default; args array execs the binary directly),
 * "bash" (cmd string through Git Bash), "cmd" (cmd.exe, for .cmd shims like npm). */
export function runAsync(cmd, args, { cwd, env, timeoutMs = 600_000, shell = "none", noPathConv = false } = {}) {
  let finalCmd = cmd;
  let finalArgs = args ?? [];
  if (shell === "bash") { finalCmd = "bash"; finalArgs = ["-c", `export PATH="${FNM_STABLE}:$PATH"; ${String(cmd)}`]; }
  else if (shell === "cmd") { finalCmd = "cmd.exe"; finalArgs = ["/d", "/s", "/c", String(cmd)]; }
  return new Promise((resolvePromise) => {
    const baseEnv = { ...(env ?? process.env) };
    baseEnv.PATH = `${FNM_STABLE};${baseEnv.PATH ?? process.env.PATH ?? ""}`;
    const childEnv = noPathConv ? { ...baseEnv, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" } : baseEnv;
    const child = spawn(finalCmd, finalArgs, {
      cwd,
      env: childEnv,
      windowsHide: true,
    });
    let stdout = "", stderr = "";
    let done = false;
    const finish = (status, extra = null) => { if (!done) { done = true; resolvePromise({ status, stdout, stderr, error: extra }); } };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(-2, "timeout");
    }, timeoutMs);
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });
    child.on("error", (e) => { clearTimeout(timer); finish(-1, String(e?.message ?? e)); });
    child.on("close", (c) => { clearTimeout(timer); finish(c); });
  });
}

/** Windows-safe npm invocation: node.exe + npm-cli.js (no shell, no .cmd quirks). */
export function npmRun(args, opts = {}) {
  const npmCli = join(FNM_STABLE, "node_modules", "npm", "bin", "npm-cli.js");
  return runAsync(process.execPath, [npmCli, ...args], opts);
}

/** Host-shell command with retries for transient Windows/DinD races. */
export async function shRetry(cmd, { attempts = 4, delayMs = 1500, timeoutMs = 300_000 } = {}) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    const r = await runAsync(cmd, [], { timeoutMs, shell: "bash", noPathConv: true });
    if (r.status === 0) return r.stdout;
    last = r;
    await sleep(delayMs);
  }
  throw new Error(`command failed after ${attempts} attempts: ${cmd}\nstdout=${String(last?.stdout).slice(0, 400)}\nstderr=${String(last?.stderr).slice(0, 400)}`);
}

// ---------------------------------------------------------------------------
// Composed stack on the REAL fs backend
// ---------------------------------------------------------------------------

export const CONFIG_VERSION_COMPOSITION = "0.5.0-reuse-composition-r1";
export const CONFIG_VERSION_NPM = "0.5.0-npm-relay-r1";

export const NPM_PUBLIC_AUTHORITY = {
  authority_id: "npmjs-realhost",
  canonical_origin: "https://registry.npmjs.org",
  authorization_class: "public",
};
export const PYPI_AUTHORITY = {
  authority_id: "pypi-realhost",
  canonical_origin: "https://pypi.org",
  authorization_class: "public",
  admission_scope: "shared_public",
};
export const OCI_AUTHORITY = {
  authority_id: "registry-1.docker.io",
  canonical_origin: "https://registry-1.docker.io",
  authorization_class: "public",
};

export function baseComposition(overrides = {}) {
  return {
    contract_version: CONFIG_VERSION_COMPOSITION,
    enabled: true,
    storage: { backend: "fs", budgets: {}, staging: {} },
    endpoints: { sharedStoreEndpointId: "shared-realhost-1" },
    policy: { enabled: true, admission: { enabled: true } },
    ociSeam: {
      enabled: true,
      sharedEndpointId: "shared-realhost-1",
      originAuthority: OCI_AUTHORITY,
      tenantId: null,
      buildkitPublicCacheAllowed: false,
      originFallbackAuthorized: true,
    },
    npm: {
      contract_version: CONFIG_VERSION_NPM,
      enabled: true,
      default_authority_id: NPM_PUBLIC_AUTHORITY.authority_id,
      authorities: { [NPM_PUBLIC_AUTHORITY.authority_id]: NPM_PUBLIC_AUTHORITY },
      scope_policy: { admit_shared_public: true, admit_tenant_private: false },
      shared_store_endpoint_id: "shared-realhost-1",
      equivalence_set_ref: null,
    },
    pypi: { enabled: true, index_authorities: [PYPI_AUTHORITY] },
    telemetry: { maxEvents: 20000 },
    ...overrides,
  };
}

/**
 * One real-host composition harness: REAL FsBackend at workDir/shared-store,
 * file-backed SQLite catalog at workDir/catalog.sqlite, full event capture.
 */
export async function makeRealHarness({ workDir, composition, provideBackend = true }) {
  // composition is an OVERRIDES object merged onto the full base composition
  // (a partial override must never degrade the whole stack silently).
  const fullComposition = baseComposition(composition ?? {});
  rmRetry(workDir);
  mkdirSync(workDir, { recursive: true });
  const sharedRoot = join(workDir, "shared-store");
  if (provideBackend) mkdirSync(sharedRoot, { recursive: true });
  const { SqliteStore } = await importTs("packages/control-plane/src/store/sqlite.ts");
  const { FsBackend } = await importTs("packages/storage/src/fs.ts");
  const { composeReuseStack } = await importTs("packages/control-plane/src/reuse-composition.ts");
  const events = [];
  const backend = provideBackend ? new FsBackend(sharedRoot) : null;
  const store = new SqliteStore(join(workDir, "catalog.sqlite"));
  const stack = composeReuseStack(fullComposition, {
    catalogStore: store,
    backends: provideBackend ? { fs: () => backend } : {},
    onTelemetryEvent: (event) => events.push(event),
  });
  const dispose = () => { stack.dispose(); store.close(); };
  return { workDir, sharedRoot, backend, store, stack, events, dispose };
}

// ---------------------------------------------------------------------------
// REAL origin ports (Network policy in force)
// ---------------------------------------------------------------------------

/**
 * Real HTTPS origin fetch with a Network-policy allowlist in force: any host
 * outside the allowlist is DENIED before any connection is opened (the denial
 * throws inside the port; the relay degrades truthfully). Tallies real bytes
 * transferred from authorized public origins.
 */
export function makeRealOriginPort({ allowedHosts, label = "origin" }) {
  const allow = new Set(allowedHosts);
  const tally = { calls: 0, denied: 0, bodyBytes: 0, metaBytes: 0, statuses: [] };
  const fetchImpl = async (request) => {
    tally.calls += 1;
    const host = new URL(request.url).host;
    if (!allow.has(host)) {
      tally.denied += 1;
      throw new Error(`network policy (${label}): egress denied to ${host}`);
    }
    const method = request.method ?? "GET";
    const headers = {};
    for (const [k, v] of Object.entries(request.headers ?? {})) {
      if (v != null && k.toLowerCase() !== "host") headers[k] = v;
    }
    const r = await fetch(request.url, { method, headers });
    const body = Buffer.from(await r.arrayBuffer());
    tally.statuses.push(r.status);
    const pathname = new URL(request.url).pathname;
    if (/\.(tgz|whl|tar\.gz)$/.test(pathname)) tally.bodyBytes += body.length;
    else tally.metaBytes += body.length;
    return { status: r.status, headers: Object.fromEntries(r.headers), body: new Uint8Array(body) };
  };
  return { port: { fetch: fetchImpl }, tally };
}

/** OCI registry origin port: Docker Hub token auth + digest-pinned manifest/blob GETs. */
export function makeOciRegistryOriginPort({ repo = "library/alpine", allowedHosts = ["auth.docker.io", "registry-1.docker.io"] }) {
  const allow = new Set(allowedHosts);
  const tally = { calls: 0, denied: 0, bodyBytes: 0, metaBytes: 0, tokenFetches: 0, statuses: [] };
  let token = null;
  async function getToken() {
    tally.tokenFetches += 1;
    const host = "auth.docker.io";
    if (!allow.has(host)) { tally.denied += 1; throw new Error("network policy (oci-origin): egress denied to auth.docker.io"); }
    const r = await fetch(`https://${host}/token?service=registry.docker.io&scope=repository:${repo}:pull`);
    if (!r.ok) throw new Error(`oci token fetch failed: ${r.status}`);
    token = (await r.json()).token;
  }
  const ACCEPT = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].join(", ");
  const fetchImpl = async (ref) => {
    tally.calls += 1;
    const digest = ref?.digest ?? null;
    if (digest == null) return { status: "denied", detail: "digest required (mutable tags are not authoritative)" };
    const isManifest = digest != null && (ref?.object_kind == null || ref?.object_kind === "oci_manifest");
    const path = isManifest ? `manifests/${digest}` : `blobs/${digest}`;
    if (token == null) await getToken();
    let r = await fetch(`https://registry-1.docker.io/v2/${repo}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: isManifest ? ACCEPT : "*/*" },
    });
    if (r.status === 401) { await getToken(); r = await fetch(`https://registry-1.docker.io/v2/${repo}/${path}`, { headers: { authorization: `Bearer ${token}`, accept: isManifest ? ACCEPT : "*/*" } }); }
    tally.statuses.push(r.status);
    if (!r.ok) return { status: "denied", detail: `registry status ${r.status} for ${digest}` };
    const body = Buffer.from(await r.arrayBuffer());
    tally.bodyBytes += body.length;
    return { status: "fetched", bytes: new Uint8Array(body) };
  };
  return { port: { fetch: fetchImpl }, tally };
}

/** PyPI-adapter-shaped real origin port: { kind: "response" | "denied" | "unavailable" }. */
export function makePypiOriginPort({ allowedHosts, label = "pypi-origin" }) {
  const allow = new Set(allowedHosts);
  const tally = { calls: 0, denied: 0, bodyBytes: 0, metaBytes: 0, statuses: [] };
  const fetchImpl = async (request) => {
    tally.calls += 1;
    const host = new URL(request.url).host;
    if (!allow.has(host)) {
      tally.denied += 1;
      return { kind: "denied" };
    }
    try {
      const headers = {};
      if (request.accept != null) headers.accept = request.accept;
      const r = await fetch(request.url, { method: request.method === "HEAD" ? "HEAD" : "GET", headers });
      const body = new Uint8Array(await r.arrayBuffer());
      tally.statuses.push(r.status);
      const pathname = new URL(request.url).pathname;
      if (/\.(whl|tar\.gz|zip)$/.test(pathname)) tally.bodyBytes += body.length;
      else tally.metaBytes += body.length;
      if (r.status === 401 || r.status === 403) return { kind: "denied" };
      if (r.status < 200 || r.status > 299) return { kind: "unavailable" };
      return { kind: "response", status: r.status, content_type: r.headers.get("content-type") ?? "application/octet-stream", body };
    } catch {
      return { kind: "unavailable" };
    }
  };
  return { port: { fetch: fetchImpl }, tally };
}

// ---------------------------------------------------------------------------
// HTTP relays backed by the composed stack (real client-server path)
// ---------------------------------------------------------------------------

/** npm-protocol relay: packument passthrough (real registry) + tarball through the composed adapter. */
export async function startNpmRelay({ stack, bind = "127.0.0.1", evidenceFor, originPort }) {
  const requests = [];
  const relayDiag = [];
  let opCounter = 0;
  const server = (await import("node:http")).createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = decodeURIComponent(url.pathname);
    requests.push({ method: req.method, path });
    try {
      if (/\.tgz$/.test(path)) {
        const evidence = await evidenceFor(path);
        const result = await stack.adapters.npm.handle({
          operation_id: `relay-op-${++opCounter}`,
          workload_id: "wl-t012-realhost",
          tenant_id: evidence?.tenant_id ?? null,
          method: "GET",
          request: { kind: "tarball", url_path: path, evidence: evidence?.evidence ?? null },
          headers: evidence?.headers ?? {},
        }, { originFetch: originPort });
        if (result.outcome === "served") {
          const h = { "content-type": "application/octet-stream", "content-length": String(result.body.length) };
          res.writeHead(result.status, h);
          res.end(Buffer.from(result.body));
        } else {
          relayDiag.push({ path, outcome: result.outcome, status: result.status ?? null, decision: result.decision ?? null, events: (result.events ?? []).map((e) => `${e.event}/${e.verdict}/${e.reason_code ?? ""}`) });
          console.error(`[npm-relay] non-served tarball ${path}: outcome=${result.outcome} decision=${JSON.stringify(result.decision)}`);
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: result.decision?.reason_code ?? "relay_refused" }));
        }
        return;
      }
      // Metadata/control plane: transparent passthrough of the real registry
      // response (Network policy allowlist enforced by the origin port).
      const upstream = await originPort.fetch({ url: `https://registry.npmjs.org${path}`, method: req.method, headers: { accept: req.headers.accept ?? "application/json" }, destination_category: "public_origin" });
      const headers = { "content-type": upstream.headers["content-type"] ?? "application/json" };
      res.writeHead(upstream.status, headers);
      res.end(Buffer.from(upstream.body ?? new Uint8Array()));
    } catch (e) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`relay error: ${String(e?.message ?? e)}`);
    }
  });
  await new Promise((r) => server.listen(0, bind, r));
  const port = server.address().port;
  return { server, port, requests, relayDiag, close: () => new Promise((r) => server.close(r)) };
}

/** pypi-protocol relay: real Simple index (rewritten) + files through the composed adapter. */
export async function startPypiRelay({ stack, bind = "127.0.0.1", originPort, fileEvidenceFor }) {
  const requests = [];
  let opCounter = 0;
  const server = (await import("node:http")).createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = decodeURIComponent(url.pathname);
    requests.push({ method: req.method, path });
    try {
      if (path.startsWith("/packages/")) {
        const filename = path.slice("/packages/".length);
        const evidence = await fileEvidenceFor(filename);
        const decision = await stack.adapters.pypi.handle({
          operation_id: `relay-op-${++opCounter}`,
          workload_id: "wl-t012-realhost",
          tenant_id: null,
          locality: null,
          method: "GET",
          url: path,
          authority_id: PYPI_AUTHORITY.authority_id,
          headers: {},
          integrity_evidence: evidence,
        }, { origin: originPort });
        if (decision.action?.kind === "serve_body") {
          res.writeHead(200, { "content-type": decision.action.content_type ?? "application/octet-stream", "content-length": String(decision.action.body.length) });
          res.end(Buffer.from(decision.action.body));
        } else if (decision.action?.kind === "serve_origin_response") {
          res.writeHead(decision.action.status, { "content-type": decision.action.content_type ?? "application/octet-stream" });
          res.end(Buffer.from(decision.action.body ?? new Uint8Array()));
        } else if (decision.action?.kind === "passthrough_origin") {
          const upstream = await originPort.fetch({ url: `https://files.pythonhosted.org${path}`, method: "GET", headers: {} });
          if (upstream.kind != null && upstream.kind !== "response") { res.writeHead(502); res.end(`file upstream ${upstream.kind}`); return; }
          res.writeHead(upstream.status, { "content-type": upstream.content_type ?? upstream.headers?.["content-type"] ?? "application/octet-stream" });
          res.end(Buffer.from(upstream.body ?? new Uint8Array()));
        } else {
          res.writeHead(decision.action?.status ?? 502, { "content-type": "text/plain" });
          res.end(`pypi relay: ${decision.action?.reason_code ?? decision.verdict}`);
        }
        return;
      }
      if (path.startsWith("/simple/")) {
        const project = path.slice("/simple/".length).replace(/\/$/, "");
        const upstream = await originPort.fetch({ url: `https://pypi.org/simple/${project}/`, method: "GET", headers: { accept: req.headers.accept ?? "text/html" }, accept: req.headers.accept ?? "text/html" });
        if (upstream.kind != null && upstream.kind !== "response") { res.writeHead(502); res.end(`index upstream ${upstream.kind}`); return; }
        let body = Buffer.from(upstream.body ?? new Uint8Array()).toString("utf8");
        // Route every distribution file through this relay (gateway semantics).
        body = body.replace(/https:\/\/files\.pythonhosted\.org\//g, `http://${bind}:${server.address().port}/`);
        res.writeHead(upstream.status, { "content-type": upstream.content_type ?? upstream.headers?.["content-type"] ?? "text/html" });
        res.end(body);
        return;
      }
      res.writeHead(404); res.end("not found");
    } catch (e) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`relay error: ${String(e?.message ?? e)}`);
    }
  });
  await new Promise((r) => server.listen(0, bind, r));
  const port = server.address().port;
  return { server, port, requests, close: () => new Promise((r) => server.close(r)) };
}

// ---------------------------------------------------------------------------
// Real worker toolchain drivers
// ---------------------------------------------------------------------------

/** npm worker install on a provably-cold prefix+cache with a package.json pinning the workload. */
export async function npmWorkerInstall({ relayPort, workDir, worker, deps, extraArgs = [] }) {
  const prefix = join(workDir, `npm-${worker}`);
  const cache = join(workDir, `npm-cache-${worker}`);
  mkdirSync(prefix, { recursive: true });
  writeFileSync(join(prefix, "package.json"), JSON.stringify({ name: `t012-worker-${worker}`, version: "1.0.0", private: true, dependencies: deps }, null, 2));
  const before = { prefix: dirSize(prefix), cache: dirSize(cache), cacheExists: existsSync(cache) };
  const coldProof = before.prefix <= 200 && !before.cacheExists;
  const run = await npmRun(["install", "--no-audit", "--no-fund", "--registry", `http://127.0.0.1:${relayPort}/`, "--cache", cache, "--loglevel", "warn", ...extraArgs], { cwd: prefix, timeoutMs: 600_000 });
  const after = { prefix: dirSize(prefix), cache: dirSize(cache) };
  return { worker, ok: run.status === 0, stdout: run.stdout, stderr: run.stderr, coldProof, before, after, prefix, cache };
}

/** pip worker install into a provably-cold target dir with a cold pip cache. */
export async function pipWorkerInstall({ relayPort, workDir, worker, requirement }) {
  const home = join(workDir, `pip-${worker}`);
  const target = join(home, "site");
  const pipCache = join(home, "pip-cache");
  mkdirSync(home, { recursive: true });
  const before = { home: dirSize(home), targetExists: existsSync(target), pipCacheExists: existsSync(pipCache) };
  const coldProof = !before.targetExists && !before.pipCacheExists && before.home === 0;
  const pipRun = await runAsync("python", [
    "-m", "pip", "install", "--disable-pip-version-check",
    "--index-url", `http://127.0.0.1:${relayPort}/simple/`,
    "--cache-dir", pipCache, "--target", target, "--no-warn-script-location", requirement,
  ], { cwd: home, timeoutMs: 600_000, env: { ...process.env, PIP_CACHE_DIR: pipCache } });
  const after = { home: dirSize(home), target: dirSize(target), pipCache: dirSize(pipCache) };
  return { worker, ok: pipRun.status === 0, pipRun, coldProof, before, after, home, target, pipCache };
}

// ---------------------------------------------------------------------------
// Docker (real container runtime) helpers
// ---------------------------------------------------------------------------

/** Start a fresh privileged DinD worker daemon with a genuinely cold image store. */
export async function startDindWorker({ name, image = "docker:27-dind", network = null }) {
  await runAsync("docker", ["rm", "-f", name], { timeoutMs: 60_000 }); // best-effort
  const args = ["run", "-d", "--privileged", "--name", name, "-e", "DOCKER_TLS_CERTDIR=", image];
  const started = await runAsync("docker", args, { timeoutMs: 300_000 });
  if (started.status !== 0) throw new Error(`failed to start DinD ${name}: ${started.stderr}`);
  let ready = false;
  for (let i = 0; i < 45; i++) {
    const probe = await runAsync("docker", ["exec", name, "docker", "info", "--format", "ok"], { timeoutMs: 60_000, noPathConv: true });
    if (probe.status === 0) { ready = true; break; }
    await sleep(1000);
  }
  if (!ready) throw new Error(`DinD ${name} daemon did not become ready`);
  await sleep(1500);
  return {
    name,
    async exec(cmd, { timeoutMs = 600_000 } = {}) { return shRetry(`docker exec ${name} ${cmd}`, { timeoutMs }); },
    async imagesCount() { return Number((await shRetry(`docker exec ${name} sh -c "docker images -q | wc -l"`)).trim()); },
    async imageId(ref) { return (await shRetry(`docker exec ${name} docker image inspect --format "{{.Id}}" ${ref}`)).trim(); },
    async dataRootBytes() { return Number((await shRetry(`docker exec ${name} sh -c "du -sb /var/lib/docker 2>/dev/null | cut -f1"`)).trim()); },
    // A second DinD daemon may transiently reset the first daemon's socket
    // for 10-15s on WSL2/Docker Desktop, even after its initial ready probe.
    // Retry only this first-use handshake longer; do not mask other harness failures.
    async version() {
      return (await shRetry(`docker exec ${name} docker version --format "{{.Server.Version}}"`, {
        attempts: 12, delayMs: 3000,
      })).trim();
    },
    async remove() { await runAsync("docker", ["rm", "-f", name], { timeoutMs: 120_000 }); },
  };
}

// ---------------------------------------------------------------------------
// Oracle recording (T-011 discipline adapted to real-host depth)
// ---------------------------------------------------------------------------

export class OracleLog {
  constructor() { this.entries = []; }
  proven(id, kind, summary, actual) { this.entries.push({ id, kind, status: "PROVEN_AT_REALHOST", summary, actual }); return true; }
  notProven(id, kind, summary, missingTuple) { this.entries.push({ id, kind, status: "NOT_PROVEN_AT_REALHOST", summary, t012_missing_capability: missingTuple }); return false; }
  divergent(id, kind, expected, actual, semanticAssessment, suspectedLane) {
    this.entries.push({ id, kind, status: "DIVERGENT", summary: semanticAssessment, expected, actual, suspected_owning_lane: suspectedLane });
    return false;
  }
  fail(id, kind, expected, actual, suspectedLane) {
    this.entries.push({ id, kind, status: "FAIL", summary: "load-bearing expectation violated on the real-host trace", expected, actual, suspected_owning_lane: suspectedLane ?? null });
    return false;
  }
}

export function journeyVerdict(oracleLog, executed) {
  if (!executed) return "BLOCKED";
  const bad = oracleLog.entries.filter((e) => e.status === "DIVERGENT" || e.status === "FAIL");
  return bad.length > 0 ? "FAIL" : "PASS";
}

export function findingsFor(journeyId, oracleLog) {
  return oracleLog.entries
    .filter((e) => e.status === "DIVERGENT" || e.status === "FAIL")
    .map((e) => ({
      journey: journeyId,
      oracle_id: e.id,
      status: e.status,
      expected: e.expected ?? null,
      actual: e.actual ?? null,
      semantic_assessment: e.summary,
      suspected_owning_lane: e.suspected_owning_lane ?? null,
    }));
}

// ---------------------------------------------------------------------------
// Identity / environment
// ---------------------------------------------------------------------------

export async function repoIdentity() {
  const git = (args) => execSync(`git ${args.join(" ")}`, { cwd: REPO_ROOT, encoding: "utf8", shell: "bash" }).trim();
  return {
    repository: "kaicreator-mm/runx",
    sha: git(["rev-parse", "HEAD"]),
    tree: git(["rev-parse", "HEAD^{tree}"]),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
    dirty: git(["status", "--porcelain"]) !== "",
  };
}

export async function probeEnvironment() {
  const withRetry = async (fn, attempts = 3) => {
    let last = null;
    for (let i = 0; i < attempts; i++) {
      try { const v = await fn(); if (v != null) return v; } catch (e) { last = e; }
      await sleep(3000);
    }
    return null;
  };
  const bashVersionOf = (cmd) => withRetry(async () => {
    const r = await runAsync(`${cmd} --version`, [], { timeoutMs: 240_000, shell: "bash" });
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim().split("\n")[0] : null;
  });
  const [dockerV, dockerServerV, npmV, pnpmV, pipV, uvV, wslStatus] = await Promise.all([
    bashVersionOf("docker"),
    withRetry(async () => {
      const r = await runAsync(`docker info --format "{{.ServerVersion}} storage={{.Driver}}"`, [], { timeoutMs: 240_000, shell: "bash" });
      return r.status === 0 ? r.stdout.trim() : null;
    }),
    withRetry(async () => {
      const r = await npmRun(["--version"], { timeoutMs: 240_000 });
      return r.status === 0 && r.stdout.trim() ? r.stdout.trim().split("\n")[0] : null;
    }),
    bashVersionOf("pnpm"),
    withRetry(async () => {
      const r = await runAsync("python", ["--version"], { timeoutMs: 240_000 });
      return r.status === 0 ? r.stdout.trim() : null;
    }),
    withRetry(async () => {
      const r = await runAsync("uv", ["--version"], { timeoutMs: 240_000 });
      return r.status === 0 ? r.stdout.trim() : null;
    }),
    runAsync(`wsl.exe -l -v`, [], { timeoutMs: 120_000, shell: "bash" }).then((r) => (r.stdout || r.stderr)).catch(() => null),
  ]);
  const nodeV = `v${process.versions.node}`;
  const reachability = {};
  for (const [name, url] of [
    ["registry.npmjs.org", "https://registry.npmjs.org/left-pad/1.3.0"],
    ["pypi.org", "https://pypi.org/pypi/six/json"],
    ["auth.docker.io", "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/alpine:pull"],
  ]) {
    try {
      const r = await fetch(url, { method: "GET" });
      reachability[name] = `HTTP ${r.status}`;
    } catch (e) { reachability[name] = `unreachable: ${String(e?.cause?.message ?? e?.message ?? e).slice(0, 120)}`; }
  }
  return {
    environment_id: `windows-realhost:${platform()}-${release()}:${hostname()}`,
    platform: `${type()} ${release()} (${platform})`,
    host: hostname(),
    cpu_model: null,
    memory_total_bytes: totalmem(),
    memory_free_bytes_at_probe: freemem(),
    toolchain: { docker_cli: dockerV, docker_server: dockerServerV, node: nodeV, npm: npmV, pnpm: pnpmV, python: pipV, uv: uvV },
    wsl: wslStatus ? String(wslStatus).replace(/\0/g, "").split("\n").filter(Boolean) : null,
    network_reachability: reachability,
    probed_at: nowIso(),
  };
}

// ---------------------------------------------------------------------------
// Metric extraction through the T-008 aggregator (§12.3)
// ---------------------------------------------------------------------------

export function metricTotals(aggregate) {
  if (aggregate == null) return null;
  const cell = (c) => ({ total_bytes: c.total_bytes, measured_contribution_bytes: c.measured_contribution_bytes, measurement_quality: c.measurement_quality, contributing_event_count: c.contributing_event_count });
  return {
    origin_metadata_control_bytes: cell(aggregate.totals.origin_metadata_control_bytes),
    origin_artifact_body_bytes: cell(aggregate.totals.origin_artifact_body_bytes),
    shared_served_bytes: cell(aggregate.totals.shared_served_bytes),
    native_observed_bytes: cell(aggregate.totals.native_observed_bytes),
    physical_retained_delta_bytes: cell(aggregate.totals.physical_retained_delta_bytes),
    current_measured_physical_bytes: cell(aggregate.totals.current_measured_physical_bytes),
    eviction_accounting: aggregate.eviction_accounting,
    failure_bypass_reasons: {
      verdict_tallies: aggregate.reason_tallies.verdict,
      reason_code_tallies: aggregate.reason_tallies.reason_code,
      eviction_reason_tallies: aggregate.reason_tallies.eviction_reason ?? null,
    },
    reconciliation: aggregate.reconciliation,
    accepted_event_count: aggregate.accepted_event_count,
    provenance: aggregate.provenance,
  };
}

export const sumOriginBodyBytes = (events, filter) => events
  .filter((e) => e.event === "reuse.origin_fetch" && (!filter || filter(e)))
  .reduce((sum, e) => sum + (e.artifact_body_bytes ?? 0), 0);

export const sumSharedServedBytes = (events, filter) => events
  .filter((e) => e.event === "reuse.shared_serve" && (!filter || filter(e)))
  .reduce((sum, e) => sum + (e.shared_bytes_served ?? 0), 0);

/** Frozen-envelope helpers re-exported (imported read-only, never modified). */
export async function secretFindingsImport() {
  const mod = await import("../validate-v05-scenarios.mjs");
  return mod.secretFindings;
}
export async function validateSchemaImport() {
  const mod = await import("../validate-v05-scenarios.mjs");
  return mod.validateSchema;
}
