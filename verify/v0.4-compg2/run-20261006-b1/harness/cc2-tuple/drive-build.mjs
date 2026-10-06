// COMP2 oracle (a) driver: a REAL requestBuild (not registerPrebuilt) through
// the PRODUCTION application invoke route (context-upload -> build:create) on
// the assembled stack. Oracles:
//   POS  : operation phase PUBLISHED + a committed READY runtime_revision row
//          with the digest chain intact (build_id/source/repository/digest/
//          platform/input fingerprint) and the registry still serving the
//          exact manifest digest.
//   NEG  : a broken context (COPY of a missing member) => the typed build-op
//          failure (phase FAILED, error present) and NO new revision row.
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const [CP] = process.argv.slice(2);
const root = process.env.CC2_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { applicationAssertionProof, ApplicationInvokeEnvelopeSchema } = await import(f("packages/control-plane/src/application-gateway.ts"));
const { tarFromFixtureDir } = await import(f("packages/control-plane/test/fixtures/rt002/tar-writer.ts"));

const SECRET = process.env.CC2_ASSERTION_SECRET;
const TENANT = "compg2-build";
const SUBJECT = { kind: "machine", subject_id: "compg2-driver", credential_name: "compg2-driver" };
const UPLOADED_BY = "machine:compg2-driver:compg2-driver";
const sha256Hex = (t) => createHash("sha256").update(t).digest("hex");

function envelope(method, apiPath, operationKey, body) {
  const bodyText = body == null ? "" : JSON.stringify(body);
  const issuedAt = new Date().toISOString();
  const payload = {
    method,
    path: apiPath,
    body_sha256: sha256Hex(bodyText),
    tenant: TENANT,
    role: "operator",
    issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + 60_000).toISOString(),
    nonce: `cc2-${Math.random()}`,
    operation_key: operationKey,
  };
  return ApplicationInvokeEnvelopeSchema.parse({
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(SECRET, payload, SUBJECT) },
    principal: { tenant: TENANT, role: "operator", subject: SUBJECT },
    request: { method, path: apiPath, ...(bodyText !== "" ? { body: bodyText } : {}) },
  });
}

async function invoke(method, apiPath, operationKey, body) {
  const res = await fetch(`${CP}/v1/application/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope(method, apiPath, operationKey, body)),
  });
  const text = await res.text();
  const parsed = text === "" ? null : JSON.parse(text);
  // The invoke transport returns the ApplicationInvokeResult envelope {ok, result|error}.
  return { status: res.status, body: parsed?.result ?? parsed };
}

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// -- context upload (production route; CHK002 completed-immutable-put readback inside)
const okContext = await tarFromFixtureDir(path.join(root, "packages/control-plane/test/fixtures/rt002/contexts/ok"));
const badContext = await tarFromFixtureDir(path.join(root, "packages/control-plane/test/fixtures/rt002/contexts/missing-copy"));
const upload = await invoke("POST", "/api/v1/builds/context", "build:context-upload", {
  api_version: "0.4.0-api001-r1",
  context_b64: Buffer.from(okContext).toString("base64"),
  dockerfile_path: "Dockerfile",
});
check("context-upload ok-context accepted", upload.status === 200 && upload.body?.context_ref != null, upload.body?.context_ref ?? JSON.stringify(upload.body).slice(0, 200));
const badUpload = await invoke("POST", "/api/v1/builds/context", "build:context-upload", {
  api_version: "0.4.0-api001-r1",
  context_b64: Buffer.from(badContext).toString("base64"),
  dockerfile_path: "Dockerfile",
});
check("context-upload broken-context accepted", badUpload.status === 200 && badUpload.body?.context_ref != null, badUpload.body?.context_ref ?? "");

// -- POSITIVE: the real build -> VERIFYING -> composed verifyAndCommitReady -> READY
const build = await invoke("POST", "/api/v1/builds", "build:create", {
  idempotency_key: "cc2-build-1",
  build: {
    request_id: "req-cc2-1",
    source: {
      source_id: "src-cc2-1",
      tenant: TENANT,
      context_ref: upload.body.context_ref,
      context_hash: upload.body.context_hash,
      dockerfile_path: "Dockerfile",
      uploaded_by: UPLOADED_BY,
    },
    target: null,
    args: {},
    platform: "linux/amd64",
    secrets: [],
  },
});
const operation = build.body?.operation ?? {};
const revision = build.body?.runtime_revision ?? null;
check("build:create HTTP ok", build.status === 200, `status=${build.status}`);
check("ORACLE-A: operation phase PUBLISHED (VERIFYING -> verifyAndCommitReady -> READY)", operation.phase === "PUBLISHED", `phase=${operation.phase} error=${operation.error ?? null}`);
check("ORACLE-A: runtime_revision committed (row non-null, READY)", revision != null && revision.state === "READY", revision ? `${revision.revision_id} state=${revision.state}` : "null");
if (revision != null) {
  check("digest chain: revision.build_id === operation.build_id", revision.build_id === operation.build_id, `${revision.build_id}`);
  check("digest chain: revision.source_id === source", revision.source_id === "src-cc2-1", `${revision.source_id}`);
  check("digest chain: manifest_digest is sha256:64hex", /^sha256:[0-9a-f]{64}$/.test(revision.manifest_digest ?? ""), revision.manifest_digest);
  check("digest chain: repository carries the registry host", String(revision.repository).includes(process.env.CC2_REGISTRY_HOST ?? "127.0.0.1:5000"), revision.repository);
  check("digest chain: input_fingerprint === operation.input_fingerprint", revision.input_fingerprint === operation.input_fingerprint, revision.input_fingerprint);
  check("digest chain: publication complete + platform_verified", revision.publication?.complete === true && revision.publication?.platform_verified === true, JSON.stringify(revision.publication));
  check("digest chain: evidence_ref from the composed registry verifier", revision.evidence_ref === "oci-registry-manifest-verification", revision.evidence_ref);
  const repoPath = revision.repository.replace(/^[^/]+\//, "");
  const reg = await fetch(`${process.env.CC2_REGISTRY}/v2/${repoPath}/manifests/${revision.manifest_digest}`, {
    headers: { Accept: `${revision.manifest_media_type}, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json` },
  });
  check("registry cross-check: manifest digest still served", reg.status === 200, `HTTP ${reg.status} content-type=${reg.headers.get("content-type")?.split(";")[0]}`);
  const servedDigest = reg.headers.get("docker-content-digest");
  check("registry cross-check: docker-content-digest matches", servedDigest === revision.manifest_digest, servedDigest ?? "");
}

// -- POS readback through the production build:read route (durable, post-commit)
if (operation.build_id != null) {
  const readback = await invoke("GET", `/api/v1/builds/${operation.build_id}`, "build:read", null);
  const rbOp = readback.body?.operation ?? {};
  check("production readback: build:read returns PUBLISHED + committed revision", rbOp.phase === "PUBLISHED" && readback.body?.runtime_revision != null,
    `phase=${rbOp.phase} revision=${readback.body?.runtime_revision?.revision_id ?? null}`);
}

// -- NEGATIVE: broken context => typed build-op failure, no revision row
const bad = await invoke("POST", "/api/v1/builds", "build:create", {
  idempotency_key: "cc2-build-neg",
  build: {
    request_id: "req-cc2-neg",
    source: {
      source_id: "src-cc2-neg",
      tenant: TENANT,
      context_ref: badUpload.body.context_ref,
      context_hash: badUpload.body.context_hash,
      dockerfile_path: "Dockerfile",
      uploaded_by: UPLOADED_BY,
    },
    target: null,
    args: {},
    platform: "linux/amd64",
    secrets: [],
  },
});
const badOperation = bad.body?.operation ?? {};
check("NEG backend failure: phase FAILED with typed error", badOperation.phase === "FAILED" && typeof badOperation.error === "string" && badOperation.error.length > 0, `phase=${badOperation.phase} error=${String(badOperation.error).slice(0, 120)}`);
check("NEG backend failure: runtime_revision null", bad.body?.runtime_revision == null, JSON.stringify(bad.body?.runtime_revision));
if (badOperation.build_id != null) {
  const badRead = await invoke("GET", `/api/v1/builds/${badOperation.build_id}`, "build:read", null);
  check("NEG readback: failed op stays FAILED (never READY)", badRead.body?.operation?.phase === "FAILED" && badRead.body?.runtime_revision == null,
    `phase=${badRead.body?.operation?.phase} revision=${badRead.body?.runtime_revision ?? null}`);
  const ghostRevision = await invoke("GET", `/api/v1/runtime-revisions/runtime-${badOperation.build_id}`, "runtime-revision:read", null);
  check("NEG readback: no revision row exists for the failed op", ghostRevision.body?.runtime_revision == null, `body=${JSON.stringify(ghostRevision.body).slice(0, 120)}`);
}

const failed = results.filter((r) => !r.ok);
console.log(failed.length === 0 ? "ORACLE-A BUILD-LOOP PASS" : `ORACLE-A BUILD-LOOP FAIL (${failed.length} failed checks)`);
process.exit(failed.length === 0 ? 0 : 1);
