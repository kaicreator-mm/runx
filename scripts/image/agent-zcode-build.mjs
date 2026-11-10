#!/usr/bin/env node
// agent-zcode-build.mjs — A01 official ZCode agent image build recipe (Node 24).
//
// The pinned, repeatable build for the small ZCode headless agent image
// (#633/#650), replacing the #634 CreateImage path that expanded a
// ~1.1 GiB rootfs into a 40 GiB provider snapshot. Two mutually exclusive
// lanes (#847 P1-A): the historical Alpine/musl + AppImage lane (kept as
// evidence — the #637 E3 proved the AppImage unlaunchable there without
// FUSE/glibc) and the glibc lane: Ubuntu minimal 24.04 base + the official
// publisher DEB (headless agent CLI at resources/glm/zcode.cjs under Node 24,
// locally proven headless incl. --resume) + a systemd port of the same
// #825 ecf-agent-entry protocol. The chain is:
//
//   publisher-verified Alpine cloud qcow2 (I001 trust model, musl lane)
//   or the GPG-signed dated Ubuntu minimal 24.04 cloud image (glibc lane)
//   → guest install of the sha256-pinned official Node 24 tarball (musl for
//     Alpine, glibc x64 for Ubuntu) and the official ZCode artifact (AppImage
//     for the historical lane, DEB for the glibc lane; digest measured at
//     verified download — the publisher publishes no sidecar checksums)
//   → secret-hygiene scrub (no keys, no host identity, empty logs)
//   → qemu-img convert -c -O qcow2, virtual size ≤ recipe ceiling
//   → ImportImage at the documented provider floor (DiskImageSize=5), which
//     bounds the long-term snapshot to the import size instead of the builder
//     instance's system disk
//
// This driver is dependency-free (node: builtins only) and NEVER talks to the
// network or the cloud by itself: `plan` prints the exact E3 command list,
// `verify-artifact` is the fail-closed sha256 gate for downloaded artifacts,
// and `selftest` is the deterministic fixture gate (fake inputs only — the
// real artifact download and the cloud import/boot/provenance E3 are
// separately authorized environment work, NOT_RUN here by design).
//
// Usage:
//   node scripts/image/agent-zcode-build.mjs plan --recipe <recipe.json>
//   node scripts/image/agent-zcode-build.mjs verify-artifact --recipe <r.json> --file <f>
//   node scripts/image/agent-zcode-build.mjs selftest
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SHA256_RE = /^[a-f0-9]{64}$/;
const SHA512_RE = /^[a-f0-9]{128}$/;
const GPG_FPR_RE = /^[0-9A-F]{40}$/;
const QCOW2_VIRTUAL_MAX_GIB_DEFAULT = 3;
const IMPORT_DISK_GIB = 5;
/** #847 P1-A: the glibc lane — official DEB + Ubuntu minimal base. */
const UBUNTU_BASE_URL_RE =
  /^\/minimal\/releases\/noble\/release-(\d{8})\/ubuntu-24\.04-minimal-cloudimg-amd64\.img$/;

function parseOfficialHttpsUrl(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(label + " must be a valid HTTPS URL");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(label + " must be HTTPS without credentials, port, query or fragment");
  }
  return parsed;
}

function shellQuote(value) {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error("shell argument contains a forbidden control character");
  return "'" + text.replace(/'/g, "'\\''") + "'";
}

function die(msg) {
  console.error(`agent-zcode-build: ${msg}`);
  process.exit(1);
}

function parseArgs(rest) {
  const out = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith("--")) die(`unexpected argument: ${rest[i]}`);
    out[rest[i].slice(2)] = rest[i + 1];
  }
  return out;
}

/**
 * Structural recipe validation — mirrors packages/cli/src/agent-image-recipe.ts
 * (AgentImageRecipeSchema) without pulling workspace deps into the E3 driver.
 * Extra fail-closed gates the schema cannot express: no key material anywhere
 * in the recipe document.
 */
export function validateRecipe(doc) {
  const fail = (m) => {
    throw new Error(m);
  };
  if (typeof doc !== "object" || doc === null) fail("recipe must be a JSON object");
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(String(doc.recipe_id ?? ""))) fail("recipe_id missing or invalid");
  const hasAlpine = doc.alpine_base !== undefined;
  const hasUbuntu = doc.ubuntu_base !== undefined;
  if (hasAlpine === hasUbuntu) {
    fail("exactly one of alpine_base or ubuntu_base must be pinned (mutually exclusive build lanes)");
  }
  let baseVersion = null;
  if (hasAlpine) {
    const base = doc.alpine_base ?? {};
    if (typeof base.version !== "string") fail("alpine_base.version missing");
    baseVersion = /^(\d+)\.(\d+)\.(\d+)-(x86_64|aarch64)-uefi-cloudinit-r(\d+)$/.exec(base.version);
    if (!baseVersion) fail("alpine_base.version must pin a cloud UEFI release and architecture");
    const baseUrl = parseOfficialHttpsUrl(String(base.url ?? ""), "alpine_base.url");
    const expectedBasePath = "/alpine/v" + baseVersion[1] + "." + baseVersion[2] +
      "/releases/cloud/nocloud_alpine-" + base.version + ".qcow2";
    if (baseUrl.hostname !== "dl-cdn.alpinelinux.org" || baseUrl.pathname !== expectedBasePath) {
      fail("alpine_base.url must match the pinned official Alpine cloud UEFI release path");
    }
    if (!SHA512_RE.test(String(base.trusted_sha512 ?? ""))) fail("alpine_base.trusted_sha512 must be 128 hex");
    if (!GPG_FPR_RE.test(String(base.publisher_key_fingerprint ?? ""))) {
      fail("alpine_base.publisher_key_fingerprint must be a 40-hex uppercase GPG fingerprint");
    }
    if (typeof base.publisher_key_file !== "string" ||
        !/^scripts\/image\/trust\/[A-Za-z0-9._/-]+$/.test(base.publisher_key_file) ||
        base.publisher_key_file.split("/").includes("..")) {
      fail("alpine_base.publisher_key_file must be a safe path under scripts/image/trust");
    }
  }
  if (hasUbuntu) {
    const base = doc.ubuntu_base ?? {};
    if (typeof base.version !== "string" || !/^24\.04-release-\d{8}$/.test(base.version)) {
      fail("ubuntu_base.version must pin a dated minimal noble release (24.04-release-YYYYMMDD)");
    }
    const baseUrl = parseOfficialHttpsUrl(String(base.url ?? ""), "ubuntu_base.url");
    const m = UBUNTU_BASE_URL_RE.exec(baseUrl.pathname);
    if (baseUrl.hostname !== "cloud-images.ubuntu.com" || !m || m[1] !== base.version.slice(-8)) {
      fail("ubuntu_base.url must be the dated official minimal noble cloud image path matching the pinned version");
    }
    if (!SHA256_RE.test(String(base.trusted_sha256 ?? ""))) fail("ubuntu_base.trusted_sha256 must be 64 hex");
    if (!GPG_FPR_RE.test(String(base.publisher_key_fingerprint ?? ""))) {
      fail("ubuntu_base.publisher_key_fingerprint must be a 40-hex uppercase GPG fingerprint");
    }
    if (typeof base.publisher_key_file !== "string" ||
        !/^scripts\/image\/trust\/[A-Za-z0-9._/-]+$/.test(base.publisher_key_file) ||
        base.publisher_key_file.split("/").includes("..")) {
      fail("ubuntu_base.publisher_key_file must be a safe path under scripts/image/trust");
    }
  }
  const node = doc.node ?? {};
  if (!SHA256_RE.test(String(node.sha256 ?? ""))) fail("node.sha256 must be a 64-hex digest");
  if (typeof node.version !== "string" || !/^24\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(node.version)) {
    fail("node.version must be an exact stable 24.x.y pin — Node>=24 gate");
  }
  const expectedNodeChecksum = "https://nodejs.org/dist/v" + node.version + "/SHASUMS256.txt";
  if (node.checksum_source !== expectedNodeChecksum) {
    fail("node.checksum_source must be the official checksum manifest for the pinned Node version");
  }
  const z = doc.zcode ?? {};
  if (z.kind !== "appimage" && z.kind !== "deb") {
    fail("A01 requires an official ZCode artifact: kind=appimage (Alpine/musl lane, historical) or kind=deb (#847 P1-A glibc lane)");
  }
  if (z.arch !== "x86_64") {
    fail("A01 currently pins x86_64: the official Node 24 release publishes a Linux x64 musl binary, but no Linux arm64 musl binary");
  }
  if (hasAlpine && baseVersion[4] !== "x86_64") {
    fail("A01 Alpine base architecture must match the pinned x86_64 ZCode/Node musl toolchain");
  }
  if (hasUbuntu && z.kind !== "deb") {
    fail("the ubuntu_base (glibc) lane requires the official DEB packaging (kind=deb)");
  }
  if (hasAlpine && z.kind !== "appimage") {
    fail("the alpine_base lane pins the historical AppImage packaging (kind=appimage)");
  }
  if (typeof z.version !== "string" || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(z.version)) {
    fail("zcode.version must be a pinned semantic version");
  }
  const zcodeUrl = parseOfficialHttpsUrl(String(z.url ?? ""), "zcode.url");
  const zcodeArch = z.arch === "arm64" ? "arm64" : "x64";
  const expectedZcodePath =
    "/zcode/electron/releases/" + z.version + "/linux-" + zcodeArch +
    "/ZCode-" + z.version + "-linux-" + zcodeArch + "." + (z.kind === "deb" ? "deb" : "AppImage");
  if (zcodeUrl.hostname !== "cdn-zcode.z.ai" || zcodeUrl.pathname !== expectedZcodePath) {
    fail("zcode.url must match the official cdn-zcode.z.ai release path for the pinned version, architecture and packaging kind");
  }
  if (!SHA256_RE.test(String(z.sha256 ?? ""))) {
    fail("zcode.sha256 must be the digest MEASURED at verified download time (publisher publishes no sidecar checksum) — download the artifact in the authorized E3, record sha256, then re-run plan");
  }
  if (typeof z.checksum_source !== "string" || z.checksum_source.length === 0) fail("zcode.checksum_source missing");
  const maxGib = doc.qcow2_virtual_max_gib ?? QCOW2_VIRTUAL_MAX_GIB_DEFAULT;
  if (!(typeof maxGib === "number" && maxGib > 0 && maxGib <= IMPORT_DISK_GIB)) {
    fail(`qcow2_virtual_max_gib must be within (0, ${IMPORT_DISK_GIB}]`);
  }
  if (doc.import_disk_gib !== undefined && doc.import_disk_gib !== IMPORT_DISK_GIB) {
    fail(`import_disk_gib is pinned to the provider floor ${IMPORT_DISK_GIB}`);
  }
  // No-secrets structural gate: a recipe must never embed private material.
  const text = JSON.stringify(doc);
  if (/BEGIN [A-Z ]*PRIVATE KEY/.test(text) || /"password"|"secret"|"api[_-]?key"/i.test(text)) {
    fail("recipe embeds key/password/secret material — secrets are runtime user-data, never image content");
  }
  const entry = doc.agent_entry;
  if (entry !== undefined) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      fail("agent_entry must be an object");
    }
    if (typeof entry.entry_version !== "string" || !/^[0-9A-Za-z._-]{1,32}$/.test(entry.entry_version || "")) {
      fail("agent_entry.entry_version must be 1..32 [0-9A-Za-z._-]");
    }
    if (
      typeof entry.cell_nfs_endpoint !== "string" ||
      entry.cell_nfs_endpoint.length < 3 ||
      entry.cell_nfs_endpoint.length > 256 ||
      !/^[0-9A-Za-z][0-9A-Za-z._-]*:[^\s@?]+$/.test(entry.cell_nfs_endpoint) ||
      entry.cell_nfs_endpoint.includes("://")
    ) {
      fail("agent_entry.cell_nfs_endpoint must be host:/export/path without credentials");
    }
    const timeout = entry.boot_timeout_seconds ?? 120;
    if (!Number.isSafeInteger(timeout) || timeout < 30 || timeout > 600) {
      fail("agent_entry.boot_timeout_seconds must be an integer in [30, 600]");
    }
  }
  return {
    ...doc,
    base_lane: hasUbuntu ? "ubuntu" : "alpine",
    node_flavor: hasUbuntu ? "glibc" : "musl",
    qcow2_virtual_max_gib: maxGib,
    import_disk_gib: IMPORT_DISK_GIB,
  };
}

/** Newline constant for generated guest file templates. */
const NL = "\n";

/** #825 — guest-side manifest validator (fail-closed; exit 3/4/5 = identity/kind/lease). */
export function agentManifestCheckScript() {
  return [
    "// .mjs module: ESM import only (a require() here crashed as ESM in the Cell E3)",
    "import { readFileSync } from \"node:fs\";",
    "const manifest = JSON.parse(readFileSync(process.argv[2], \"utf8\"));",
    "const kinds = [\"woodpecker-agent\", \"zcode-llm-agent\", \"cell-runtime\"];",
    "if (typeof manifest.instance_id !== \"string\" || manifest.instance_id !== process.argv[3]) process.exit(3);",
    "if (!kinds.includes(manifest.kind)) process.exit(4);",
    "if (typeof manifest.lease_id !== \"string\" || typeof manifest.node_image_revision_id !== \"string\") process.exit(5);",
  ].join(NL);
}

/** #825 — guest-side manifest kind extractor. */
export function agentManifestKindScript() {
  return [
    "import { readFileSync } from \"node:fs\";",
    "process.stdout.write(JSON.parse(readFileSync(process.argv[2], \"utf8\")).kind);",
  ].join(NL);
}

/**
 * #825 — the guest-side bootstrap entry script (POSIX ash; the image ships
 * busybox wget + Node 24). Star topology: the Cell runx instance is the ONLY
 * network + storage peer. Fail-closed at every hop; no cloud-vendor
 * user-data/cloud-init anywhere.
 * #847 P1-A: lane "ubuntu" images fetch the metadata primitive with curl
 * (glibc minimal base) instead of busybox wget; everything else is identical.
 */
export function agentEntryScript(entry, lane = "alpine") {
  const timeout = entry.boot_timeout_seconds ?? 120;
  const metaFetch =
    lane === "ubuntu"
      ? 'curl -fsS --max-time 5'
      : 'wget -qO- -T 5';
  return [
    "#!/bin/sh",
    "# ecf-agent-entry (v" + entry.entry_version + ") — Cell worker bootstrap entry (#825).",
    "# Rendezvous: the Cell's central runx instance ONLY (star topology).",
    "# No vendor-injected boot channel dependency; task kinds come from the manifest.",
    "# NOTE: every retry/test uses `if` — NEVER `[ ... ] && cmd` — because this",
    "# script runs under `set -eu` and a false test as the last command of a",
    "# compound would exit the whole entry silently (found live in the Cell E3).",
    "set -eu",
    'LOG=/var/log/ecf-agent-entry.log',
    'log(){ echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" >>"$LOG" 2>&1 || true; echo "[ecf-agent-entry] $*" >/dev/console 2>&1 || true; }',
    'fatal(){ log "FATAL $*"; exit 1; }',
    "",
    'CELL_NFS=' + shellQuote(entry.cell_nfs_endpoint),
    'BOOT_BUDGET=' + String(timeout),
    'deadline=$(( $(date +%s) + BOOT_BUDGET ))',
    "",
    "# 1. identity — the one read-only vendor primitive (metadata service).",
    'IID=""',
    'i=0',
    'while [ -z "$IID" ]; do',
    '  if [ "$i" -ge 15 ]; then break; fi',
    '  IID=$(' + metaFetch + ' http://100.100.100.200/latest/meta-data/instance-id 2>/dev/null || true)',
    '  i=$((i + 1))',
    '  if [ -z "$IID" ]; then sleep 2; fi',
    'done',
    'if [ -z "$IID" ]; then fatal "no instance id from metadata service after $i tries"; fi',
    'log "instance id: $IID"',
    "",
    "# 2. mount the Cell NFS export (the central runx instance).",
    'mkdir -p /cell',
    'mounted=no',
    'while [ "$mounted" = "no" ]; do',
    '  if [ "$(date +%s)" -ge "$deadline" ]; then fatal "cell nfs mount failed within budget: $CELL_NFS"; fi',
    '  if mount -t nfs4 -o rw,soft,timeo=50,retrans=2 "$CELL_NFS" /cell 2>>"$LOG"; then',
    '    mounted=yes',
    '  else',
    '    sleep 2',
    '  fi',
    'done',
    'log "cell nfs mounted: $CELL_NFS"',
    "",
    "# 3. read THIS worker's manifest — wait out the writer race, then fail closed.",
    'MANIFEST=/cell/agent-boot/$IID.json',
    'while [ ! -f "$MANIFEST" ]; do',
    '  if [ "$(date +%s)" -ge "$deadline" ]; then fatal "no bootstrap manifest at $MANIFEST"; fi',
    '  sleep 2',
    'done',
    'node /usr/local/lib/ecf/manifest-check.mjs "$MANIFEST" "$IID" || fatal "manifest invalid (identity/kind/lease fields)"',
    'KIND=$(node /usr/local/lib/ecf/manifest-kind.mjs "$MANIFEST")',
    'log "manifest ok, kind: $KIND"',
    "",
    "# 4. dispatch — handlers are staged on the Cell NFS by the runx control side.",
    'HANDLER=/cell/agent-boot/handlers/$KIND.sh',
    '[ -x "$HANDLER" ] || fatal "handler missing: $HANDLER"',
    'log "exec $HANDLER"',
    'exec "$HANDLER" "$MANIFEST"',
    "",
  ].join(NL);
}

function agentInitD() {
  return [
    "#!/sbin/openrc-run",
    "# ecf-agent-entry — Cell worker bootstrap (#825).",
    'description="ECF Cell agent entry (manifest-driven bootstrap)"',
    "command=/usr/local/lib/ecf/agent-entry.sh",
    "command_background=true",
    "pidfile=/run/ecf-agent-entry.pid",
    'output_log=/var/log/ecf-agent-entry.log',
    'error_log=/var/log/ecf-agent-entry.log',
    "depend() {",
    "  need localmount net",
    "  after networking",
    "}",
    "",
  ].join(NL);
}

/**
 * #847 P1-A — the systemd unit port of the same #825 entry protocol for the
 * glibc lane. Semantics identical to the OpenRC service: run the entry once
 * at boot after the network, keep its own log, no cloud-init dependency.
 */
function agentSystemdUnit() {
  return [
    "[Unit]",
    "# ecf-agent-entry — Cell worker bootstrap (#825, systemd port per #847 P1-A).",
    "Description=ECF Cell agent entry (manifest-driven bootstrap)",
    "Wants=network-online.target",
    "After=network-online.target",
    "",
    "[Service]",
    "# The entry execs the kind handler whose ACK/heartbeat loop runs for the",
    "# whole lease lifetime — a LONG-RUNNING service, never a oneshot (a",
    "# oneshot + TimeoutStartSec kills the loop at the timeout; E3-proven).",
    "Type=simple",
    "ExecStart=/usr/local/lib/ecf/agent-entry.sh",
    "Restart=on-failure",
    "RestartSec=10",
    "StandardOutput=append:/var/log/ecf-agent-entry.log",
    "StandardError=append:/var/log/ecf-agent-entry.log",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join(NL);
}

/** The four generated guest files for the entry (name -> content), by lane. */
export function emitEntryFiles(entry, lane = "alpine") {
  return {
    "agent-entry.sh": agentEntryScript(entry, lane),
    "manifest-check.mjs": agentManifestCheckScript(),
    "manifest-kind.mjs": agentManifestKindScript(),
    ...(lane === "ubuntu"
      ? { "ecf-agent-entry.service": agentSystemdUnit() }
      : { "ecf-agent-entry.initd": agentInitD() }),
  };
}

/** emit-entry — write the generated entry files for the E3 runner to --upload. */
function cmdEmitEntry(rest) {
  const args = parseArgs(rest);
  if (!args.recipe || !args.out) die("usage: emit-entry --recipe <recipe.json> --out <dir>");
  const doc = JSON.parse(readFileSync(args.recipe, "utf8"));
  const recipe = validateRecipe(doc);
  if (recipe.agent_entry === undefined) die("recipe carries no agent_entry");
  const files = emitEntryFiles(recipe.agent_entry, recipe.base_lane);
  const report = [];
  for (const [name, content] of Object.entries(files)) {
    const path = join(args.out, name);
    writeFileSync(path, content, "utf8");
    report.push({ name, sha256: createHash("sha256").update(content, "utf8").digest("hex"), bytes: Buffer.byteLength(content, "utf8") });
  }
  console.log(JSON.stringify({ out: args.out, entry_version: recipe.agent_entry.entry_version, lane: recipe.base_lane, cell_nfs_endpoint: recipe.agent_entry.cell_nfs_endpoint, files: report }, null, 2));
}
/** #825 plan steps: install nfs client (build-time) + bake the entry. #847 P1-A: lane-dependent init system. */
function buildAgentEntrySteps(recipe) {
  if (recipe.agent_entry === undefined) return [];
  const entry = recipe.agent_entry;
  const timeout = entry.boot_timeout_seconds ?? 120;
  const ubuntu = recipe.base_lane === "ubuntu";
  return [
    {
      id: "agent-entry-packages",
      cmd: ubuntu
        ? "chroot rootfs-mountpoint apt-get install -y --no-install-recommends nfs-common curl"
        : "chroot rootfs-mountpoint apk add nfs-utils",
      gate: ubuntu
        ? "NFS client + curl present in the guest (the entry mounts the Cell NFS export at boot and reads the metadata service)"
        : "NFS client present in the guest (the entry mounts the Cell NFS export at boot)",
    },
    {
      id: "agent-entry-install",
      cmd: [
        "node scripts/image/agent-zcode-build.mjs emit-entry --recipe <recipe.json> --out entry-files",
        "test -f root.qcow2 && test ! -L root.qcow2",
        "command -v virt-customize >/dev/null 2>&1",
        "virt-customize --no-network --format qcow2 -a root.qcow2 " +
          [
            "--mkdir /usr/local/lib/ecf",
            "--upload entry-files/agent-entry.sh:/usr/local/lib/ecf/agent-entry.sh",
            "--upload entry-files/manifest-check.mjs:/usr/local/lib/ecf/manifest-check.mjs",
            "--upload entry-files/manifest-kind.mjs:/usr/local/lib/ecf/manifest-kind.mjs",
            ...(ubuntu
              ? [
                  "--upload entry-files/ecf-agent-entry.service:/etc/systemd/system/ecf-agent-entry.service",
                  "--run-command " + shellQuote("chmod 0755 /usr/local/lib/ecf/agent-entry.sh /usr/local/lib/ecf/manifest-check.mjs /usr/local/lib/ecf/manifest-kind.mjs"),
                  "--run-command " + shellQuote("systemctl enable ecf-agent-entry.service"),
                ]
              : [
                  "--upload entry-files/ecf-agent-entry.initd:/etc/init.d/ecf-agent-entry",
                  "--run-command " + shellQuote("chmod 0755 /usr/local/lib/ecf/agent-entry.sh /usr/local/lib/ecf/manifest-check.mjs /usr/local/lib/ecf/manifest-kind.mjs /etc/init.d/ecf-agent-entry"),
                  "--run-command " + shellQuote("rc-update add ecf-agent-entry default"),
                ]),
          ].join(" "),
      ].join(" && "),
      gate:
        "emit-entry generates the exact guest files (digests in its output); entry v" +
        entry.entry_version +
        (ubuntu ? " baked and enabled (systemctl enable)" : " baked and enabled (rc-update default)") +
        "; boot budget " +
        timeout +
        "s; fail-closed chain metadata->nfs4 mount(" +
        entry.cell_nfs_endpoint +
        ")->manifest(identity+kind+lease)->NFS-staged handler; no cloud user-data/cloud-init anywhere",
    },
  ];
}

/** The exact ordered E3 command list — the pinned repeatable build (#634 fix). */
export function buildPlan(input) {
  const recipe = validateRecipe(input);
  const ubuntu = recipe.base_lane === "ubuntu";
  const base = ubuntu ? recipe.ubuntu_base : recipe.alpine_base;
  const baseFile = new URL(base.url).pathname.split("/").at(-1);
  const nodeArch = recipe.zcode.arch === "arm64" ? "arm64" : "x64";
  const nodeTarball = "node-v" + recipe.node.version + "-linux-" + nodeArch + (ubuntu ? "" : "-musl") + ".tar.xz";
  const zcodeFile = ubuntu ? "ZCode.deb" : "ZCode.AppImage";
  const fetchBase = ubuntu
    ? {
        id: "fetch-base",
        cmd:
          "curl -fsSLO " + shellQuote(base.url) +
          " && curl -fsSLO " + shellQuote(new URL(base.url).href.replace(/[^/]*$/, "") + "SHA256SUMS") +
          " && curl -fsSLO " + shellQuote(new URL(base.url).href.replace(/[^/]*$/, "") + "SHA256SUMS.gpg"),
        gate: `grep -E '[ *]${baseFile}$' SHA256SUMS must equal pinned ${base.trusted_sha256} for ${baseFile} (the publisher marks binary mode with '*'); equivalently sha256sum --ignore-missing -c SHA256SUMS reports OK; gpg --no-default-keyring --keyring ${shellQuote(base.publisher_key_file)} --verify SHA256SUMS.gpg SHA256SUMS shows 'Good signature' and primary key fingerprint ${base.publisher_key_fingerprint} BEFORE any mutation`,
      }
    : {
        id: "fetch-base",
        cmd:
          "curl -fsSLO " + shellQuote(base.url) + " && curl -fsSLO " + shellQuote(base.url + ".sha512") + " && curl -fsSLO " + shellQuote(base.url + ".asc"),
        gate: `sha512sum -c ${shellQuote(baseFile + ".sha512")} must equal pinned ${base.trusted_sha512}; gpgv --keyring ${shellQuote(base.publisher_key_file)} ${shellQuote(baseFile + ".asc")} ${shellQuote(baseFile)}; confirm publisher fingerprint ${base.publisher_key_fingerprint} BEFORE any mutation`,
      };
  const buildRootfs = ubuntu
    ? {
        id: "build-rootfs",
        cmd:
          `qemu-img create -f qcow2 root.qcow2 ${recipe.qcow2_virtual_max_gib}G && guestfish (or losetup+mount) copy-in base, resize root fs to <= ${recipe.qcow2_virtual_max_gib}G, chroot: ` +
          "apt-get install -y --no-install-recommends openssh-server libasound2t64; " +
          "apt-get install -y ./ZCode.deb; " +
          "tar -C /usr/local -xJf node tarball --strip-components=1; " +
          "mkdir -p /opt/ZCode/resources/glm/provider && ln -sf ../../config/provider/zcode-builtin.json /opt/ZCode/resources/glm/provider/zcode-builtin.json; " +
          "printf '#!/bin/sh\\nexec /usr/local/bin/node /opt/ZCode/resources/glm/zcode.cjs \"$@\"\\n' > /usr/local/bin/zcode && chmod 0755 /usr/local/bin/zcode; " +
          "systemctl enable ssh",
        gate:
          `chroot 'node --version' == v${recipe.node.version}; chroot 'timeout 15 zcode --version' exits 0 (the /usr/local/bin/zcode wrapper execs the bundled headless agent CLI under Node — /usr/bin/zcode is the Electron desktop main and is NOT the headless surface); the provider symlink points at the DEB's own resources/config/provider/zcode-builtin.json`,
      }
    : {
        id: "build-rootfs",
        cmd: `qemu-img create -f qcow2 root.qcow2 ${recipe.qcow2_virtual_max_gib}G && guestfish (or losetup+mount) copy-in base, resize root fs to <= ${recipe.qcow2_virtual_max_gib}G, chroot: apk add openssh sudo e2fsprogs; tar -C /usr -xf node tarball; install -m755 ZCode.AppImage /opt/zcode/ZCode.AppImage; ln -s /opt/zcode/ZCode.AppImage /usr/local/bin/zcode; rc-update add sshd`,
        gate: `chroot 'node --version' == v${recipe.node.version}; chroot 'zcode --version' == ${recipe.zcode.version}`,
      };
  const steps = [
    fetchBase,
    {
      id: "fetch-node",
      cmd: "curl -fsSLO " + shellQuote("https://nodejs.org/dist/v" + recipe.node.version + "/" + nodeTarball),
      gate: `sha256(${nodeTarball}) == ${recipe.node.sha256} (cross-check ${recipe.node.checksum_source}); flavor ${recipe.node_flavor} follows the base lane`,
    },
    {
      id: "fetch-zcode",
      cmd: "curl -fsSLo " + zcodeFile + " " + shellQuote(recipe.zcode.url),
      gate: `sha256sum ${zcodeFile} == ${recipe.zcode.sha256} (${recipe.zcode.checksum_source})`,
    },
    buildRootfs,
    ...buildAgentEntrySteps(recipe),
    {
      id: "secret-hygiene",
      cmd: [
        "test -f root.qcow2 && test ! -L root.qcow2",
        "qemu-img info root.qcow2 | grep -F 'file format: qcow2' >/dev/null",
        "command -v virt-customize >/dev/null 2>&1",
        "virt-customize --no-network --format qcow2 -a root.qcow2 " + [
          ": > /etc/machine-id",
          "rm -f /etc/ssh/ssh_host_*",
          "rm -rf /root/.ssh /home/*/.ssh",
          "find / -xdev -name authorized_keys -delete",
          "rm -rf /var/log/* /tmp/*",
        ].map((command) => "--run-command " + shellQuote(command)).join(" "),
      ].join(" && "),
      gate: "virt-customize must target the verified regular qcow2 guest image only; re-scan proves zero key material, zero host identity and zero logs inside the guest, while builder host machine-id/SSH keys/home/logs/tmp remain untouched (Q04 SECRET_ABSENT shape)",
    },
    {
      id: "compress",
      cmd: `qemu-img convert -c -O qcow2 root.qcow2 out.qcow2 && qemu-img info out.qcow2`,
      gate: `virtual size <= ${recipe.qcow2_virtual_max_gib}GiB; sha256sum out.qcow2 recorded as the revision digest`,
    },
    {
      id: "import",
      cmd: "node scripts/image/aliyun-nodeimage-smoke.mjs upload out.qcow2 <bucket> <key> && node scripts/image/aliyun-nodeimage-smoke.mjs import <region> <bucket> <key> " + shellQuote(recipe.recipe_id + "-r1"),
      gate: `ImportImage DiskDeviceMapping.1.DiskImageSize=${recipe.import_disk_gib} — the long-term snapshot is bounded by the IMPORT size, never the builder's system disk (#634)`,
    },
    {
      id: "boot-and-attribute",
      cmd: `node scripts/image/aliyun-nodeimage-smoke.mjs boot <region> <imageId> ... && node scripts/image/agent-zcode-provenance.mjs collect --region <r> --image-id <id> ... && node scripts/image/agent-zcode-provenance.mjs attribute --evidence <dir>`,
      gate: "fresh distinct instance; attribution verdict consistent_small (see agent-image-recipe.ts); no-secrets scan on the fresh boot",
    },
  ];
  return {
    recipe_id: recipe.recipe_id,
    base_lane: recipe.base_lane,
    node_version: recipe.node.version,
    zcode: `${recipe.zcode.kind} ${recipe.zcode.version} (${recipe.zcode.arch})`,
    qcow2_virtual_max_gib: recipe.qcow2_virtual_max_gib,
    import_disk_gib: recipe.import_disk_gib,
    ...(recipe.agent_entry !== undefined
      ? {
          agent_entry: {
            entry_version: recipe.agent_entry.entry_version,
            cell_nfs_endpoint: recipe.agent_entry.cell_nfs_endpoint,
            boot_timeout_seconds: recipe.agent_entry.boot_timeout_seconds ?? 120,
            entry_script_sha256: createHash("sha256").update(agentEntryScript(recipe.agent_entry, recipe.base_lane), "utf8").digest("hex"),
          },
        }
      : {}),
    steps,
  };
}

function cmdPlan(rest) {
  const args = parseArgs(rest);
  if (!args.recipe) die("usage: plan --recipe <recipe.json>");
  let doc;
  try {
    doc = JSON.parse(readFileSync(args.recipe, "utf8"));
  } catch (e) {
    die(`cannot read recipe: ${e.message}`);
  }
  let recipe;
  try {
    recipe = validateRecipe(doc);
  } catch (e) {
    die(`recipe rejected: ${e.message}`);
  }
  console.log(JSON.stringify(buildPlan(recipe), null, 2));
}

function cmdVerifyArtifact(rest) {
  const args = parseArgs(rest);
  if (!args.recipe || !args.file) die("usage: verify-artifact --recipe <recipe.json> --file <artifact>");
  const doc = JSON.parse(readFileSync(args.recipe, "utf8"));
  const recipe = validateRecipe(doc);
  const digest = createHash("sha256");
  const bytes = readFileSync(args.file);
  digest.update(bytes);
  const actual = digest.digest("hex");
  if (actual !== recipe.zcode.sha256) {
    die(`artifact digest mismatch: actual=${actual} pinned=${recipe.zcode.sha256} — refuse to build from unverified bytes`);
  }
  console.log(JSON.stringify({ ok: true, file: args.file, sha256: actual, size_bytes: bytes.length }));
}

/** Deterministic fixture gate — no network, no cloud, no real artifacts. */
export async function selftest() {
  const assert = (cond, msg) => {
    if (!cond) die(`selftest: ${msg}`);
  };
  // Node24 gate: this recipe is validated on the runtime it ships with.
  const major = Number(process.versions.node.split(".")[0]);
  assert(major >= 24, `build recipe must run on Node >= 24 (got ${process.versions.node})`);

  const tmp = await mkdtemp(join(tmpdir(), "a01-build-selftest-"));
  try {
    const fixtureRecipe = {
      recipe_id: "a01-selftest-fixture",
      alpine_base: {
        version: "3.21.0-x86_64-uefi-cloudinit-r0",
        url: "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2",
        trusted_sha512: "a".repeat(128),
        publisher_key_fingerprint: "F26ADFADBAE702EF7AF637459DA7EF23BFFCDF22",
        publisher_key_file: "scripts/image/trust/alpine-cloud-release-key.asc",
      },
      node: {
        version: "24.21.0",
        sha256: "b".repeat(64),
        checksum_source: "https://nodejs.org/dist/v24.21.0/SHASUMS256.txt",
      },
      zcode: {
        kind: "appimage",
        arch: "x86_64",
        version: "0.0.0-fixture",
        url: "https://cdn-zcode.z.ai/zcode/electron/releases/0.0.0-fixture/linux-x64/ZCode-0.0.0-fixture-linux-x64.AppImage",
        sha256: "c".repeat(64),
        checksum_source: "fixture digest (synthetic, not a real artifact pin)",
      },
      qcow2_virtual_max_gib: 3,
      import_disk_gib: 5,
      notes: "deterministic selftest fixture",
    };

    // positive: a fully pinned recipe validates and plans
    const ok = validateRecipe(structuredClone(fixtureRecipe));
    const plan = buildPlan(ok);
    assert(plan.import_disk_gib === 5, "plan must pin the import floor at 5 GiB");
    assert(plan.steps.length === 8, `plan must emit the 8 frozen steps (got ${plan.steps.length})`);
    assert(
      plan.steps.at(-1).cmd.includes("agent-zcode-provenance.mjs attribute"),
      "plan must end with provider size attribution",
    );
    const scrub = plan.steps.find((step) => step.id === "secret-hygiene");
    assert(scrub?.cmd.includes("virt-customize --no-network --format qcow2 -a root.qcow2"),
      "secret hygiene must mutate the qcow2 guest through virt-customize, never the builder root");
    assert(scrub.cmd.includes("test ! -L root.qcow2") &&
      scrub.cmd.includes("file format: qcow2") &&
      scrub.cmd.includes("command -v virt-customize"),
      "guest scrub must fail closed unless the target is a regular qcow2 and virt-customize is available");
    assert(scrub.cmd.includes("--run-command ': > /etc/machine-id'") &&
      scrub.cmd.includes("--run-command 'rm -rf /root/.ssh /home/*/.ssh'"),
      "all absolute-path secret scrub commands must be scoped inside guest --run-command arguments");
    assert(!scrub.cmd.startsWith("truncate -s 0 /etc/machine-id") &&
      !scrub.cmd.startsWith("rm -f /etc/ssh/ssh_host_"),
      "host-targeted secret scrub command shape must never be emitted");

    // negative: missing measured artifact digest fail-closes plan (#634 lesson:
    // no un-pinned artifact may enter a build)
    const noPin = structuredClone(fixtureRecipe);
    delete noPin.zcode.sha256;
    let threw = false;
    try {
      validateRecipe(noPin);
    } catch (e) {
      threw = /MEASURED at verified download/i.test(e.message);
    }
    assert(threw, "recipe without a measured zcode sha256 must be rejected");

    // negative: non-24 and shell-shaped Node versions must be rejected.
    const oldNode = structuredClone(fixtureRecipe);
    oldNode.node.version = "22.11.0";
    threw = false;
    try {
      validateRecipe(oldNode);
    } catch (e) {
      threw = /stable 24\.x\.y pin/.test(e.message);
    }
    assert(threw, "node version below 24 must be rejected by the recipe gate");

    const injectedNode = structuredClone(fixtureRecipe);
    injectedNode.node.version = "24.21.0'; touch /tmp/a01-pwn; echo '";
    threw = false;
    try {
      validateRecipe(injectedNode);
    } catch {
      threw = true;
    }
    assert(threw, "shell-shaped Node version must be rejected before plan generation");

    const mismatchedAlpinePin = structuredClone(fixtureRecipe);
    mismatchedAlpinePin.alpine_base.version = "3.22.0-x86_64-uefi-cloudinit-r0";
    threw = false;
    try {
      validateRecipe(mismatchedAlpinePin);
    } catch {
      threw = true;
    }
    assert(threw, "Alpine URL must match the exact pinned cloud UEFI version and architecture");

    const unsupportedArm64 = structuredClone(fixtureRecipe);
    unsupportedArm64.zcode.arch = "arm64";
    unsupportedArm64.zcode.url = "https://cdn-zcode.z.ai/zcode/electron/releases/0.0.0-fixture/linux-arm64/ZCode-0.0.0-fixture-linux-arm64.AppImage";
    threw = false;
    try {
      validateRecipe(unsupportedArm64);
    } catch (e) {
      threw = /official Node 24 release publishes a Linux x64 musl binary/.test(e.message);
    }
    assert(threw, "unsupported arm64 musl recipe must fail closed instead of emitting a nonexistent Node artifact URL");

    const mismatchedBaseArchitecture = structuredClone(fixtureRecipe);
    mismatchedBaseArchitecture.alpine_base.version = "3.21.0-aarch64-uefi-cloudinit-r0";
    mismatchedBaseArchitecture.alpine_base.url = "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-aarch64-uefi-cloudinit-r0.qcow2";
    threw = false;
    try {
      validateRecipe(mismatchedBaseArchitecture);
    } catch (e) {
      threw = /Alpine base architecture must match/.test(e.message);
    }
    assert(threw, "Alpine base architecture must match the verified x86_64 Node/ZCode toolchain");

    const unsafePublisherKeyPath = structuredClone(fixtureRecipe);
    unsafePublisherKeyPath.alpine_base.publisher_key_file = "scripts/image/trust/../../etc/passwd";
    threw = false;
    try {
      validateRecipe(unsafePublisherKeyPath);
    } catch {
      threw = true;
    }
    assert(threw, "publisher key path must remain under the pinned trust directory");

    // ---- #847 P1-A: the glibc lane (Ubuntu minimal + official DEB + systemd) ----
    const ubuntuFixture = {
      recipe_id: "a01-ubuntu-selftest-fixture",
      ubuntu_base: {
        version: "24.04-release-20261105",
        url: "https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261105/ubuntu-24.04-minimal-cloudimg-amd64.img",
        trusted_sha256: "d".repeat(64),
        publisher_key_fingerprint: "D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81",
        publisher_key_file: "scripts/image/trust/ubuntu-cloud-image-signing-key.asc",
      },
      node: fixtureRecipe.node,
      zcode: {
        kind: "deb",
        arch: "x86_64",
        version: "3.16.3",
        url: "https://cdn-zcode.z.ai/zcode/electron/releases/3.16.3/linux-x64/ZCode-3.16.3-linux-x64.deb",
        sha256: "e".repeat(64),
        checksum_source: "fixture digest (synthetic, not a real artifact pin)",
      },
      qcow2_virtual_max_gib: 3,
      import_disk_gib: 5,
    };

    // positive: the ubuntu/deb lane validates and plans with its own steps
    const ubuntu = validateRecipe(structuredClone(ubuntuFixture));
    assert(ubuntu.base_lane === "ubuntu" && ubuntu.node_flavor === "glibc", "ubuntu recipe must resolve lane=glibc");
    const ubuntuPlan = buildPlan(ubuntu);
    assert(ubuntuPlan.base_lane === "ubuntu", "plan must carry base_lane=ubuntu");
    assert(ubuntuPlan.steps.length === 8, `ubuntu plan must emit the same 8 frozen steps (got ${ubuntuPlan.steps.length})`);
    const ubuntuFetch = ubuntuPlan.steps.find((step) => step.id === "fetch-base");
    assert(ubuntuFetch.cmd.includes("SHA256SUMS.gpg"), "ubuntu base fetch must verify the GPG-signed SHA256SUMS");
    assert(ubuntuFetch.gate.includes("Good signature"), "ubuntu base gate must require the Good-signature verdict");
    const ubuntuNode = ubuntuPlan.steps.find((step) => step.id === "fetch-node");
    assert(ubuntuNode.cmd.includes("node-v" + ubuntuFixture.node.version + "-linux-x64.tar.xz"),
      "ubuntu fetch-node must use the glibc tarball (no -musl suffix)");
    assert(!ubuntuNode.cmd.includes("-musl"), "ubuntu fetch-node must never emit the musl tarball");
    const ubuntuZcode = ubuntuPlan.steps.find((step) => step.id === "fetch-zcode");
    assert(ubuntuZcode.cmd.includes("ZCode.deb"), "ubuntu fetch-zcode must download the DEB artifact name");
    const ubuntuRootfs = ubuntuPlan.steps.find((step) => step.id === "build-rootfs");
    assert(ubuntuRootfs.cmd.includes("apt-get install -y ./ZCode.deb"), "ubuntu rootfs must install the official DEB");
    assert(ubuntuRootfs.cmd.includes("libasound2t64"), "ubuntu rootfs must preinstall the one DEB runtime dep proven missing locally");
    assert(ubuntuRootfs.cmd.includes("/opt/ZCode/resources/glm/zcode.cjs"),
      "ubuntu rootfs must expose the bundled headless agent CLI as the zcode command");
    assert(ubuntuRootfs.cmd.includes("resources/glm/provider/zcode-builtin.json"),
      "ubuntu rootfs must link the DEB's builtin provider config into the CLI probe path");
    assert(ubuntuRootfs.gate.includes("timeout 15 zcode --version"),
      "ubuntu rootfs gate must prove the wrapper under the same bounded probe the handler uses");
    assert(!ubuntuRootfs.cmd.includes("apk add"), "ubuntu rootfs must not emit alpine apk commands");

    // positive: the ubuntu entry lane emits a systemd unit with the same fail-closed protocol
    ubuntuFixture.agent_entry = {
      entry_version: "1",
      cell_nfs_endpoint: "cell-runx.internal:/export/cell",
      boot_timeout_seconds: 120,
    };
    const ubuntuEntryPlan = buildPlan(validateRecipe(structuredClone(ubuntuFixture)));
    const ubuntuEntrySteps = ubuntuEntryPlan.steps.filter((st) => st.id.startsWith("agent-entry"));
    assert(ubuntuEntrySteps[0].cmd.includes("nfs-common curl"), "ubuntu entry packages must include nfs client + curl");
    const ubuntuInstall = ubuntuEntrySteps[1];
    assert(ubuntuInstall.cmd.includes("ecf-agent-entry.service"), "ubuntu entry must upload a systemd unit");
    assert(ubuntuInstall.cmd.includes("systemctl enable ecf-agent-entry.service"), "ubuntu entry must be enabled via systemctl");
    assert(!ubuntuInstall.cmd.includes("rc-update"), "ubuntu entry must not emit openrc commands");
    const ubuntuFiles = emitEntryFiles(ubuntuFixture.agent_entry, "ubuntu");
    assert(!("ecf-agent-entry.initd" in ubuntuFiles) && "ecf-agent-entry.service" in ubuntuFiles,
      "ubuntu entry files carry the service unit, never the openrc initd");
    const unit = ubuntuFiles["ecf-agent-entry.service"];
    assert(unit.includes("[Unit]") && unit.includes("[Install]") && unit.includes("ExecStart=/usr/local/lib/ecf/agent-entry.sh"),
      "systemd unit must run the same entry script");
    assert(!unit.includes("cloud-init") && !unit.includes("user-data"), "no cloud vendor bootstrap channel in the unit");
    const ubuntuEntryScript = agentEntryScript(ubuntuFixture.agent_entry, "ubuntu");
    assert(ubuntuEntryScript.includes("curl -fsS --max-time 5"), "ubuntu entry must fetch the metadata primitive with curl");
    assert(!ubuntuEntryScript.includes("wget"), "ubuntu entry must not rely on busybox wget");
    assert(ubuntuEntryScript.includes("fatal \"no bootstrap manifest"), "missing manifest must fail closed on both lanes");
    assert(agentEntryScript(ubuntuFixture.agent_entry, "alpine").includes("wget -qO- -T 5"), "alpine entry keeps the busybox wget fetch");

    // negative: both bases pinned
    const bothBases = structuredClone(ubuntuFixture);
    bothBases.alpine_base = fixtureRecipe.alpine_base;
    threw = false;
    try {
      validateRecipe(bothBases);
    } catch (e) {
      threw = /mutually exclusive/.test(e.message);
    }
    assert(threw, "pinning both alpine_base and ubuntu_base must be rejected");

    // negative: no base at all
    const noBase = structuredClone(ubuntuFixture);
    delete noBase.ubuntu_base;
    threw = false;
    try {
      validateRecipe(noBase);
    } catch (e) {
      threw = /exactly one/.test(e.message);
    }
    assert(threw, "a recipe with no base lane must be rejected");

    // negative: ubuntu lane with the appimage packaging
    const ubuntuAppImage = structuredClone(ubuntuFixture);
    ubuntuAppImage.zcode = structuredClone(fixtureRecipe.zcode);
    threw = false;
    try {
      validateRecipe(ubuntuAppImage);
    } catch (e) {
      threw = /glibc.*lane requires the official DEB/.test(e.message);
    }
    assert(threw, "the ubuntu lane must fail closed on appimage packaging");

    // negative: alpine lane with the deb packaging
    const alpineDeb = structuredClone(fixtureRecipe);
    alpineDeb.zcode = structuredClone(ubuntuFixture.zcode);
    threw = false;
    try {
      validateRecipe(alpineDeb);
    } catch (e) {
      threw = /alpine_base lane pins the historical AppImage/.test(e.message);
    }
    assert(threw, "the alpine lane must fail closed on deb packaging");

    // negative: deb kind with an AppImage URL shape (and vice versa)
    const debWrongExt = structuredClone(ubuntuFixture);
    debWrongExt.zcode.url = "https://cdn-zcode.z.ai/zcode/electron/releases/3.16.3/linux-x64/ZCode-3.16.3-linux-x64.AppImage";
    threw = false;
    try {
      validateRecipe(debWrongExt);
    } catch (e) {
      threw = /packaging kind/.test(e.message);
    }
    assert(threw, "deb packaging with an AppImage URL path must be rejected");

    // negative: ubuntu base must be the dated minimal image, not a moving pointer or wrong host
    const movingPointer = structuredClone(ubuntuFixture);
    movingPointer.ubuntu_base.url = "https://cloud-images.ubuntu.com/minimal/releases/noble/release/ubuntu-24.04-minimal-cloudimg-amd64.img";
    threw = false;
    try {
      validateRecipe(movingPointer);
    } catch {
      threw = true;
    }
    assert(threw, "a moving release/ pointer must be rejected — only dated immutable releases pin");

    const ubuntuWrongHost = structuredClone(ubuntuFixture);
    ubuntuWrongHost.ubuntu_base.url = "https://evil.example/minimal/releases/noble/release-20261105/ubuntu-24.04-minimal-cloudimg-amd64.img";
    threw = false;
    try {
      validateRecipe(ubuntuWrongHost);
    } catch {
      threw = true;
    }
    assert(threw, "non-publisher ubuntu base host must be rejected");

    const ubuntuBadVersion = structuredClone(ubuntuFixture);
    ubuntuBadVersion.ubuntu_base.version = "24.04-release-20261105";
    ubuntuBadVersion.ubuntu_base.url = ubuntuFixture.ubuntu_base.url.replace("release-20261105", "release-20261104");
    threw = false;
    try {
      validateRecipe(ubuntuBadVersion);
    } catch {
      threw = true;
    }
    assert(threw, "ubuntu base version/url date mismatch must be rejected");

    const wrongNodeChecksumSource = structuredClone(fixtureRecipe);
    wrongNodeChecksumSource.node.checksum_source = "https://evil.example/SHASUMS256.txt";
    threw = false;
    try {
      validateRecipe(wrongNodeChecksumSource);
    } catch {
      threw = true;
    }
    assert(threw, "Node checksum provenance must use the official manifest for the pinned version");

    const leadingZeroNode = structuredClone(fixtureRecipe);
    leadingZeroNode.node.version = "24.021.0";
    threw = false;
    try {
      validateRecipe(leadingZeroNode);
    } catch {
      threw = true;
    }
    assert(threw, "Node version pin must use canonical stable semver");

    const alternateZcodeHost = structuredClone(fixtureRecipe);
    alternateZcodeHost.zcode.url = "https://evil.example/zcode/electron/releases/0.0.0-fixture/linux-x64/ZCode-0.0.0-fixture-linux-x64.AppImage";
    threw = false;
    try {
      validateRecipe(alternateZcodeHost);
    } catch {
      threw = true;
    }
    assert(threw, "non-publisher ZCode host must be rejected");

    const injectedZcodePath = structuredClone(fixtureRecipe);
    injectedZcodePath.zcode.url = "https://cdn-zcode.z.ai/zcode/electron/releases/0.0.0-fixture/linux-x64/ZCode-0.0.0-fixture.AppImage';touch /tmp/a01-pwn;'x";
    threw = false;
    try {
      validateRecipe(injectedZcodePath);
    } catch {
      threw = true;
    }
    assert(threw, "shell-shaped ZCode path must be rejected");

    const injectedBasePath = structuredClone(fixtureRecipe);
    injectedBasePath.alpine_base.url = "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/base.qcow2';touch /tmp/a01-pwn;'x";
    threw = false;
    try {
      validateRecipe(injectedBasePath);
    } catch {
      threw = true;
    }
    assert(threw, "shell-shaped Alpine path must be rejected");

    // negative: key material anywhere in the recipe is rejected
    const withSecret = structuredClone(fixtureRecipe);
    withSecret.notes = "-----BEGIN OPENSSH PRIVATE KEY-----";
    threw = false;
    try {
      validateRecipe(withSecret);
    } catch (e) {
      threw = /key\/password\/secret material/.test(e.message);
    }
    assert(threw, "recipe embedding key material must be rejected");

    // verify-artifact gate: positive + tampered negative against a fake file
    const artifactPath = join(tmp, "zcode.AppImage");
    const bytes = Buffer.from("fixture artifact bytes");
    writeFileSync(artifactPath, bytes);
    const realDigest = createHash("sha256").update(bytes).digest("hex");
    const pinned = structuredClone(fixtureRecipe);
    pinned.zcode.sha256 = realDigest;
    const digestOf = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
    assert(digestOf(artifactPath) === pinned.zcode.sha256, "fixture digest mismatch in test setup");
    writeFileSync(join(tmp, "tampered.AppImage"), Buffer.from("tampered bytes"));
    assert(digestOf(join(tmp, "tampered.AppImage")) !== pinned.zcode.sha256, "tampered artifact must not match the pin");

    // recipe-level size gates mirror the TS contract (agent-image-recipe.ts)
    const gib = (n) => n / 2 ** 30;
    assert(gib(3 * 2 ** 30 - 1) <= pinned.qcow2_virtual_max_gib, "size gate fixture must stay under the ceiling");
    assert(gib(4 * 2 ** 30) > pinned.qcow2_virtual_max_gib, "4GiB virtual must exceed the 3GiB ceiling");

    // #825: agent entry plan steps + generated entry content (star topology, fail-closed)
    pinned.agent_entry = {
      entry_version: "1",
      cell_nfs_endpoint: "cell-runx.internal:/export/cell",
      boot_timeout_seconds: 120,
    };
    const entryPlan = buildPlan(pinned);
    assert(entryPlan.agent_entry !== undefined, "plan summary must carry agent_entry provenance");
    assert(/^[0-9a-f]{64}$/.test(entryPlan.agent_entry.entry_script_sha256), "entry_script_sha256 must be a real digest");
    assert(entryPlan.agent_entry.cell_nfs_endpoint === "cell-runx.internal:/export/cell", "endpoint passthrough");
    const entrySteps = entryPlan.steps.filter((st) => st.id.startsWith("agent-entry"));
    assert(entrySteps.length === 2, "agent-entry-packages + agent-entry-install steps must be present");
    const installStep = entrySteps[1];
    assert(installStep.cmd.includes("virt-customize --no-network"), "entry install must go through virt-customize --no-network");
    assert(installStep.cmd.includes("rc-update add ecf-agent-entry default"), "entry must be enabled at boot");
    assert(installStep.cmd.includes("/usr/local/lib/ecf/agent-entry.sh"), "entry script must be baked");
    assert(installStep.cmd.includes("manifest-check.mjs"), "fail-closed manifest validator must be baked");
    const entryScript = agentEntryScript(pinned.agent_entry);
    assert(entryScript.includes("cell-runx.internal:/export/cell"), "endpoint must be baked into the entry");
    assert(entryScript.includes("fatal \"no bootstrap manifest"), "missing manifest must fail closed");
    assert(entryScript.includes("100.100.100.200/latest/meta-data/instance-id"), "identity via the read-only metadata primitive");
    assert(!entryScript.includes("user-data") && !entryScript.includes("cloud-init"), "no cloud vendor bootstrap channel in the entry");
    assert(entryScript.includes("handlers/$KIND.sh"), "dispatch to NFS-staged handlers (task kinds live in manifests, not images)");
    const legacyPlan = buildPlan({ ...pinned, agent_entry: undefined });
    assert(legacyPlan.agent_entry === undefined, "legacy recipes (no agent_entry) keep the old plan shape");
    assert(legacyPlan.steps.every((st) => !st.id.startsWith("agent-entry")), "legacy plan has no entry steps");

    // pending manifest shape: emitted plan evidence carries the pins forward
    const manifest = {
      manifest_version: "1",
      build_script: { path: "scripts/image/agent-zcode-build.mjs", mode: "plan" },
      recipe: { recipe_id: pinned.recipe_id, node: pinned.node.version, zcode: pinned.zcode.version, import_disk_gib: pinned.import_disk_gib },
      provider_import: { status: "pending" },
    };
    assert(manifest.provider_import.status === "pending", "selftest manifest stays pending (no fake bound state)");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log("A01 build selftest: PASS (Node " + process.versions.node + ")");
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "plan") cmdPlan(rest);
  else if (cmd === "verify-artifact") cmdVerifyArtifact(rest);
  else if (cmd === "emit-entry") cmdEmitEntry(rest);
  else if (cmd === "selftest") await selftest();
  else die("unknown command — plan | verify-artifact | emit-entry | selftest");
}

main().catch((e) => die(e?.stack ?? String(e)));
