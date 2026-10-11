/**
 * P2-C01-01 JIT verification (K01 / issue #274 admission gate).
 *
 * Question: does an own-JSON `execution.env.__proto__` key survive the C01
 * parse -> canonical intent -> fingerprint chain, or is it silently dropped
 * (colliding with empty env under the same idempotency key)?
 *
 * Required outcome to proceed with K01: typed rejection OR a fingerprint
 * that differs from the empty-env request. Forbidden: silent key drop with
 * identical fingerprint (replay would bind a JobSpec that does not match the
 * request), or prototype pollution.
 */
import { pathToFileURL } from "node:url";
const { JobFromRevisionRequestSchema, canonicalJobFromRevisionIntent, jobFromRevisionIntentFingerprint, parseJobFromRevisionRequest } =
  await import(
    pathToFileURL("C:/xDev/kAiCreator/runx/runx-i274-glm/packages/contracts/src/job-from-revision.ts").href
  );

const api_version = "0.5.1-jfr001-r1" as const;
const revision_id = "rev_test_0001";

function baseRequest(env: unknown) {
  return {
    api_version,
    revision_id,
    idempotency_key: "idem-1",
    compute: { cpu: 1, memory_gib: 1, max_seconds: 600 },
    execution: {
      command: ["echo", "hi"],
      timeout_seconds: 60,
      side_effects: "none",
      env,
      workdir: null,
    },
    network: {},
    storage: {},
  };
}

// ground truth of what the wire bytes said
const wireEnvProto = JSON.parse('{"__proto__":"pwn"}');
const wireEnvProtoPlus = JSON.parse('{"__proto__":"pwn","LEGIT":"1"}');
const wireEnvProtoObj = JSON.parse('{"__proto__":{"injected":true}}');

console.log("== wire own keys ==");
for (const [label, env] of [["proto", wireEnvProto], ["proto+legit", wireEnvProtoPlus], ["proto-obj", wireEnvProtoObj]] as const) {
  console.log(label, "ownKeys:", Object.getOwnPropertyNames(env), "entries:", JSON.stringify(Object.entries(env)));
}

function probe(label: string, env: unknown) {
  console.log(`\n== ${label} ==`);
  const parsed = parseJobFromRevisionRequest(baseRequest(env));
  if (!parsed.ok) {
    console.log("parse result: TYPED REJECTION ->", parsed.failure.code, "|", parsed.failure.message);
    return;
  }
  console.log("parse result: ok");
  const req = parsed.request;
  const envOwn = Object.getOwnPropertyNames(req.execution.env);
  console.log("parsed execution.env ownKeys:", envOwn, "JSON:", JSON.stringify(req.execution.env));
  const proto = Object.getPrototypeOf(req.execution.env);
  if (proto !== Object.prototype) {
    console.log("!! PARSED env PROTOTYPE POLLUTED:", proto);
  }
  let intent;
  try {
    intent = canonicalJobFromRevisionIntent(req);
  } catch (e) {
    console.log("canonical projection THREW:", (e as Error).message);
    return;
  }
  const intentEnvOwn = Object.getOwnPropertyNames(intent.execution.env);
  console.log("canonical intent env ownKeys:", intentEnvOwn, "JSON:", JSON.stringify(intent.execution.env));
  const intentProto = Object.getPrototypeOf(intent.execution.env);
  if (intentProto !== Object.prototype) {
    console.log("!! INTENT env PROTOTYPE POLLUTED:", intentProto);
  }
  let fp: string;
  try {
    fp = jobFromRevisionIntentFingerprint(req);
  } catch (e) {
    console.log("fingerprint THREW:", (e as Error).message);
    return;
  }
  console.log("fingerprint:", fp);
  return { fp, envOwn, intentEnvOwn, req };
}

const a = probe("A: empty env {}", {});
const b1 = probe("B1: env {__proto__: 'pwn'}", wireEnvProto);
const b2 = probe("B2: env {__proto__: 'pwn', LEGIT: '1'}", wireEnvProtoPlus);
const b3 = probe("B3: env {__proto__: {injected: true}}", wireEnvProtoObj);

console.log("\n== global Object.prototype pollution check ==");
console.log("({}).injected:", ({} as Record<string, unknown>).injected);

console.log("\n== verdict inputs ==");
if (a && b1) {
  console.log("A fp == B1 fp (silent drop):", a.fp === b1.fp);
  console.log("B1 parsed env ownKeys:", JSON.stringify(b1.envOwn));
}
if (a && b2) {
  console.log("A fp == B2 fp:", a.fp === b2.fp);
  console.log("B2 parsed env ownKeys (LEGIT expected):", JSON.stringify(b2.envOwn));
}
if (a && b3) {
  console.log("A fp == B3 fp:", a.fp === b3.fp);
}

console.log("\n== strict top-level request schema with __proto__ as TOP-LEVEL key (must reject) ==");
const evilTop = JSON.parse('{"api_version":"0.5.1-jfr001-r1","revision_id":"rev_test_0001","idempotency_key":"k","compute":{},"execution":{"command":["x"],"timeout_seconds":1},"__proto__":{}}');
const topParsed = JobFromRevisionRequestSchema.safeParse(evilTop);
console.log("top-level __proto__ safeParse success:", topParsed.success);

console.log("\n== replay verdict path (resolveJobFromRevisionIdempotency equivalent) ==");
if (a && b1 && a.fp === b1.fp) {
  console.log("=> B1 under key idem-1 would REPLAY A's job with created=false, binding env that never contained the requested __proto__ value => SILENT DROP");
} else if (b1) {
  console.log("=> B1 fingerprint differs from empty env => fingerprint conflict (acceptable per P2-C01-01)");
}
