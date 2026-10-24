/**
 * C01 (#262) — Typed successor Job-from-Revision contract tests (tests-first).
 *
 * The successor request enumerates ONLY the frozen JobSpec building blocks
 * (revision_id, idempotency_key, compute, execution, optional network/storage)
 * and strictly rejects tenant/runtime/image/digest/repository/publication/
 * role/isAdmin and any unknown top-level key (L2 §8 A02, §9 F255-02).
 * Effective tenant, published Revision authority and OCI runtime derivation
 * belong to the CP runtime and are NOT representable here.
 *
 * These tests exercise pure schemas/predicates only; they do not prove HTTP,
 * signing/nonce transport, CP wiring, Store transactions, reference release,
 * a scheduler or real Revision/tenant authority (still Controller/CP-owned;
 * ST-SEC01 and CJ02 remain NOT_RUN).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ComputeRequirementSchema } from "../src/compute.ts";
import { StorageRefsSchema } from "../src/io.ts";
import { NetworkSpecSchema } from "../src/network.ts";
import {
  JOB_FROM_REVISION_CONTRACT_VERSION,
  AcceptedJobIntentSchema,
  JobFromRevisionFailureSchema,
  JobFromRevisionRequestSchema,
  JobFromRevisionResultSchema,
  acceptedJobIntentFingerprint,
  canonicalJobFromRevisionIntent,
  jobFromRevisionAcceptedResult,
  jobFromRevisionIntentFingerprint,
  parseJobFromRevisionRequest,
  resolveJobFromRevisionIdempotency,
} from "../src/job-from-revision.ts";
import { ExecutionSpecSchema } from "../src/job.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function baseRequest(): Record<string, unknown> {
  return {
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: "revision-0001",
    idempotency_key: "job-key-0001",
    compute: { cpu: 2, memory_gib: 4, max_seconds: 600 },
    execution: { command: ["echo", "hi"], timeout_seconds: 300 },
  };
}

function parsedRequest(overrides: Record<string, unknown> = {}) {
  return JobFromRevisionRequestSchema.parse({ ...baseRequest(), ...overrides });
}

function fingerprintOf(raw: Record<string, unknown>): string {
  return jobFromRevisionIntentFingerprint(JobFromRevisionRequestSchema.parse(raw));
}

/**
 * Git blob sha1 of a worktree source file with CRLF normalized back to LF —
 * exactly the bytes git's clean filter commits on this autocrlf checkout.
 * A change to any frozen source byte therefore fails these tripwires.
 */
function gitBlobSha(fileName: string): string {
  const bytes = readFileSync(fileURLToPath(new URL(`../src/${fileName}`, import.meta.url)));
  const normalized = Buffer.from(bytes.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
  const hash = createHash("sha1");
  hash.update(Buffer.concat([Buffer.from(`blob ${normalized.length}\0`, "utf8"), normalized]));
  return hash.digest("hex");
}

// Initial version base 057aaf162389152f91f13e1a49175a979bce9025 frozen blobs.
// T02 (#605) intentionally amended application-api.ts (authenticated canonical
// query + shared invoke envelope + bounded assertion window); the tripwire pin
// moved to the amended blob — the wire-level freeze floor (no-query assertion
// byte vectors) is pinned independently by application-assertion-codec.test.ts
// and application-assertion-codec-query.test.ts.
const FROZEN_APPLICATION_API_BLOB = "1f26b76fe359f1abb3910f3fc72ab7e9a3ffa1f2";
const FROZEN_JOB_BLOB = "dda3a087e70ecf4fdb8e42e0f382031c77150685";

// ---------------------------------------------------------------------------
// Positive parse + default fill from the frozen building-block schemas
// ---------------------------------------------------------------------------

describe("JobFromRevisionRequestSchema positive parse", () => {
  it("parses revision_id + idempotency_key + compute + execution and fills network/storage defaults", () => {
    const request = parsedRequest();

    expect(request.revision_id).toBe("revision-0001");
    expect(request.idempotency_key).toBe("job-key-0001");
    // Defaults must come from the frozen building-block schemas themselves.
    expect(request.compute).toEqual(ComputeRequirementSchema.parse({ cpu: 2, memory_gib: 4, max_seconds: 600 }));
    expect(request.execution).toEqual(ExecutionSpecSchema.parse({ command: ["echo", "hi"], timeout_seconds: 300 }));
    expect(request.network).toEqual(NetworkSpecSchema.parse({}));
    expect(request.storage).toEqual(StorageRefsSchema.parse({}));
  });

  it("exposes exactly the allowed top-level keys — no tenant/runtime/principal surface", () => {
    const request = parsedRequest();
    expect(Object.keys(request).sort()).toEqual([
      "api_version",
      "compute",
      "execution",
      "idempotency_key",
      "network",
      "revision_id",
      "storage",
    ]);
  });

  it("parses optional network and storage through the frozen schemas", () => {
    const request = parsedRequest({
      network: { egress_class: "allowlist", allowlist: ["example.com"], max_mbps: 100 },
      storage: { source_ref: "oss://bucket/key", cache_ref: "mem://cache-1" },
    });
    expect(request.network).toEqual(
      NetworkSpecSchema.parse({ egress_class: "allowlist", allowlist: ["example.com"], max_mbps: 100 }),
    );
    expect(request.storage).toEqual(StorageRefsSchema.parse({ source_ref: "oss://bucket/key", cache_ref: "mem://cache-1" }));
  });
});

// ---------------------------------------------------------------------------
// Strict top-level rejection (L2 §8 A02 / §9 F255-02)
// ---------------------------------------------------------------------------

describe("JobFromRevisionRequestSchema strict top-level rejection", () => {
  const FORBIDDEN: Record<string, unknown>[] = [
    { tenant: "other-tenant" },
    { runtime: { repository: "registry/repo", digest: "sha256:abc" } },
    { image: "registry/repo:v1" },
    { digest: "sha256:" + "a".repeat(64) },
    { repository: "registry/repo" },
    { publication: "published" },
    { role: "admin" },
    { isAdmin: true },
    { subject: { kind: "user", subject_id: "u1" } },
    { unknown_key: 1 },
  ];

  for (const extra of FORBIDDEN) {
    const key = Object.keys(extra)[0] as string;
    it(`rejects caller-asserted top-level "${key}"`, () => {
      const result = JobFromRevisionRequestSchema.safeParse({ ...baseRequest(), ...extra });
      expect(result.success).toBe(false);
    });
  }

  it("rejects a wrong api_version literal", () => {
    const result = JobFromRevisionRequestSchema.safeParse({
      ...baseRequest(),
      api_version: "0.4.0-api001-r1",
    });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Canonical accepted-intent projection + duplicate-request equality
// ---------------------------------------------------------------------------

describe("canonical accepted-intent projection", () => {
  it("produces equal canonical intents and fingerprints for duplicate requests", () => {
    const first = canonicalJobFromRevisionIntent(parsedRequest());
    const second = canonicalJobFromRevisionIntent(parsedRequest());
    expect(second).toEqual(first);
    expect(acceptedJobIntentFingerprint(second)).toBe(acceptedJobIntentFingerprint(first));
    expect(fingerprintOf(baseRequest())).toBe(fingerprintOf(baseRequest()));
  });

  it("projects exactly revision_id + the four frozen workload blocks — no key/version identity leakage", () => {
    const intent = canonicalJobFromRevisionIntent(parsedRequest());
    expect(Object.keys(intent).sort()).toEqual(["compute", "execution", "network", "revision_id", "storage"]);
    expect(AcceptedJobIntentSchema.parse(intent)).toEqual(intent);
  });

  it("treats semantically equivalent defaults as the same fingerprint (omitted vs {} vs explicit defaults)", () => {
    const omitted = fingerprintOf(baseRequest());
    const emptyBlocks = fingerprintOf({
      ...baseRequest(),
      network: {},
      storage: {},
    });
    const explicitDefaults = fingerprintOf({
      ...baseRequest(),
      compute: {
        cpu: 2,
        memory_gib: 4,
        disk_gib: 5,
        scratch_gib: 0,
        gpu: 0,
        arch: "x86_64",
        interruptible: true,
        isolation: "vm_or_trusted_pool",
        regions: [],
        provider: "",
        capabilities: [],
        billing: ["spot", "on_demand"],
        max_seconds: 600,
      },
      execution: { command: ["echo", "hi"], timeout_seconds: 300, side_effects: "none", env: {} },
    });
    expect(emptyBlocks).toBe(omitted);
    expect(explicitDefaults).toBe(omitted);
  });

  it("treats nullish optional fields as absent for replay (workdir/env-order insensitivity)", () => {
    const withoutWorkdir = fingerprintOf(baseRequest());
    const withNullWorkdir = fingerprintOf({
      ...baseRequest(),
      execution: { command: ["echo", "hi"], timeout_seconds: 300, workdir: null },
    });
    const reorderedEnv = fingerprintOf({
      ...baseRequest(),
      execution: { command: ["echo", "hi"], timeout_seconds: 300, env: { B: "2", A: "1" } },
    });
    const otherOrder = fingerprintOf({
      ...baseRequest(),
      execution: { env: { A: "1", B: "2" }, command: ["echo", "hi"], timeout_seconds: 300 },
    });
    expect(withNullWorkdir).toBe(withoutWorkdir);
    expect(reorderedEnv).toBe(otherOrder);
  });
});

// ---------------------------------------------------------------------------
// Fingerprint mismatch ⇒ typed conflict (no collapse of distinct semantics)
// ---------------------------------------------------------------------------

describe("fingerprint mismatch ⇒ typed conflict", () => {
  const existing = () => {
    const request = parsedRequest();
    return { idempotency_key: request.idempotency_key, fingerprint: jobFromRevisionIntentFingerprint(request) };
  };

  const MUTATIONS: Record<string, Record<string, unknown>> = {
    "changed command": {
      execution: { command: ["echo", "bye"], timeout_seconds: 300 },
    },
    "reordered command argv": {
      execution: { command: ["hi", "echo"], timeout_seconds: 300 },
    },
    "changed env": {
      execution: { command: ["echo", "hi"], timeout_seconds: 300, env: { FOO: "bar" } },
    },
    "changed side_effects": {
      execution: { command: ["echo", "hi"], timeout_seconds: 300, side_effects: "external" },
    },
    "changed timeout": {
      execution: { command: ["echo", "hi"], timeout_seconds: 301 },
    },
    "changed compute": {
      compute: { cpu: 4, memory_gib: 4, max_seconds: 600 },
    },
    "changed network": {
      network: { egress_class: "internet" },
    },
    "changed storage": {
      storage: { source_ref: "oss://bucket/other" },
    },
    "changed revision_id": {
      revision_id: "revision-0002",
    },
  };

  for (const [name, patch] of Object.entries(MUTATIONS)) {
    it(`same idempotency key + ${name} yields a typed conflict, not a replay`, () => {
      const verdict = resolveJobFromRevisionIdempotency(existing(), parsedRequest(patch));
      expect(verdict.kind).toBe("conflict");
      if (verdict.kind !== "conflict") return;
      expect(verdict.failure.code).toBe("fingerprint_conflict");
      expect(verdict.existing_fingerprint).not.toBe(verdict.request_fingerprint);
    });
  }
});

// ---------------------------------------------------------------------------
// Accept / replay / conflict helpers
// ---------------------------------------------------------------------------

describe("resolveJobFromRevisionIdempotency", () => {
  it("admits a new request when no prior binding exists", () => {
    expect(resolveJobFromRevisionIdempotency(undefined, parsedRequest())).toEqual({ kind: "admit_new" });
  });

  it("replays the exact same canonical intent under the same key", () => {
    const request = parsedRequest();
    const prior = { idempotency_key: request.idempotency_key, fingerprint: jobFromRevisionIntentFingerprint(request) };
    const replay = resolveJobFromRevisionIdempotency(prior, parsedRequest());
    expect(replay.kind).toBe("replay_existing");
    if (replay.kind !== "replay_existing") return;
    expect(replay.fingerprint).toBe(prior.fingerprint);
  });

  it("fails closed with a conflict when the stored key does not match the request key", () => {
    const request = parsedRequest();
    const prior = { idempotency_key: "different-key", fingerprint: jobFromRevisionIntentFingerprint(request) };
    expect(resolveJobFromRevisionIdempotency(prior, request).kind).toBe("conflict");
  });
});

// ---------------------------------------------------------------------------
// Typed denial for invalid / missing / extra-privilege fields
// ---------------------------------------------------------------------------

describe("parseJobFromRevisionRequest typed denial", () => {
  const DENIALS: Record<string, unknown>[] = [
    { ...baseRequest(), revision_id: undefined },
    { ...baseRequest(), idempotency_key: "" },
    { ...baseRequest(), compute: undefined },
    { ...baseRequest(), execution: undefined },
    { ...baseRequest(), compute: { cpu: 0, memory_gib: 4, max_seconds: 600 } },
    { ...baseRequest(), execution: { command: [], timeout_seconds: 300 } },
    { ...baseRequest(), execution: { command: ["echo"], timeout_seconds: 0 } },
    { ...baseRequest(), storage: { source_ref: "https://evil.example/file" } },
    { ...baseRequest(), tenant: "smuggled-tenant" },
    { ...baseRequest(), isAdmin: true },
    { api_version: JOB_FROM_REVISION_CONTRACT_VERSION },
  ];

  for (const input of DENIALS) {
    const summary = JSON.stringify(input).slice(0, 60);
    it(`denies ${summary}`, () => {
      const result = parseJobFromRevisionRequest(input);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.code).toBe("invalid_request");
      // The denial itself is a well-typed, bounded contract object.
      expect(() => JobFromRevisionFailureSchema.parse(result.failure)).not.toThrow();
      expect(result.failure.message.length).toBeLessThanOrEqual(300);
    });
  }

  it("accepts a valid request and returns the fully parsed request", () => {
    const result = parseJobFromRevisionRequest(baseRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request).toEqual(parsedRequest());
  });
});

// ---------------------------------------------------------------------------
// Versioned result + accepted-result helper
// ---------------------------------------------------------------------------

describe("JobFromRevisionResultSchema", () => {
  it("parses a CP accepted result with the persisted Job identity", () => {
    const request = parsedRequest();
    const result = jobFromRevisionAcceptedResult(request, {
      job_id: "job-0001",
      created: true,
      accepted_at: "2026-10-10T00:00:00.000Z",
    });
    expect(JobFromRevisionResultSchema.parse(result)).toEqual(result);
    expect(result.api_version).toBe(JOB_FROM_REVISION_CONTRACT_VERSION);
    // The reported fingerprint is the canonical request intent — CP cannot
    // claim a different workload than the request carried.
    expect(result.fingerprint).toBe(jobFromRevisionIntentFingerprint(request));
    expect(result.revision_id).toBe("revision-0001");
  });

  it("parses a created:false replay result", () => {
    const request = parsedRequest();
    const result = jobFromRevisionAcceptedResult(request, {
      job_id: "job-0001",
      created: false,
      accepted_at: "2026-10-10T00:00:00.000Z",
    });
    expect(result.created).toBe(false);
    expect(JobFromRevisionResultSchema.safeParse(result).success).toBe(true);
  });

  it("rejects malformed fingerprints and empty job ids", () => {
    const base = {
      api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
      revision_id: "revision-0001",
      idempotency_key: "job-key-0001",
      job_id: "job-0001",
      fingerprint: "not-a-fingerprint",
      created: true,
      accepted_at: "2026-10-10T00:00:00.000Z",
    };
    expect(JobFromRevisionResultSchema.safeParse(base).success).toBe(false);
    expect(
      JobFromRevisionResultSchema.safeParse({
        ...base,
        fingerprint: "a".repeat(64),
        job_id: "",
      }).success,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Frozen S0 byte-freeze tripwires (API001 + JobSpec module)
// ---------------------------------------------------------------------------

describe("frozen S0 byte identity", () => {
  it("packages/contracts/src/application-api.ts bytes are exactly the frozen S0 blob", () => {
    expect(gitBlobSha("application-api.ts")).toBe(FROZEN_APPLICATION_API_BLOB);
  });

  it("packages/contracts/src/job.ts bytes are exactly the frozen JobSpec blob", () => {
    expect(gitBlobSha("job.ts")).toBe(FROZEN_JOB_BLOB);
  });
});

// ---------------------------------------------------------------------------
// C01-P2-01 / #277: reserved own JSON keys must never alias another workload.
// ---------------------------------------------------------------------------

describe("C01-P2-01 reserved own-key pre-parse fingerprint guard", () => {
  function wireWithEnv(env: object) {
    return {
      ...baseRequest(),
      execution: { command: ["echo", "hi"], timeout_seconds: 300, env },
    };
  }

  for (const key of ["__proto__", "constructor", "prototype"]) {
    it(`denies own JSON execution.env.${key} before any accepted replay`, () => {
      const raw = wireWithEnv(JSON.parse(`{"${key}":"pwn"}`) as object);
      // A direct schema caller and a typed HTTP adapter must agree.
      expect(JobFromRevisionRequestSchema.safeParse(raw).success).toBe(false);
      const denial = parseJobFromRevisionRequest(raw);
      expect(denial.ok).toBe(false);
      if (!denial.ok) {
        expect(denial.failure.code).toBe("invalid_request");
        expect(JobFromRevisionFailureSchema.safeParse(denial.failure).success).toBe(true);
      }
      // Even a caller bypassing the typed request adapter must not hash it
      // into the baseline empty-env Job binding.
      expect(() => canonicalJobFromRevisionIntent(raw as never)).toThrow();
      expect(() => jobFromRevisionIntentFingerprint(raw as never)).toThrow();
    });
  }

  it("denies object-valued __proto__ without accessing or trusting its payload", () => {
    const raw = wireWithEnv(JSON.parse('{"__proto__":{"injected":true}}') as object);
    expect(parseJobFromRevisionRequest(raw)).toMatchObject({
      ok: false, failure: { code: "invalid_request" },
    });
  });

  it("never reads hostile accessor values or silently fingerprints them", () => {
    let calls = 0;
    const env = Object.defineProperty({}, "CUSTOM", {
      enumerable: true,
      get() { calls++; return "value"; },
    });
    expect(parseJobFromRevisionRequest(wireWithEnv(env))).toMatchObject({
      ok: false, failure: { code: "invalid_request" },
    });
    expect(calls).toBe(0);
  });

  it("denies cyclic objects at the boundary with typed failure", () => {
    const env: Record<string, unknown> = {};
    env.loop = env;
    expect(parseJobFromRevisionRequest(wireWithEnv(env))).toMatchObject({
      ok: false, failure: { code: "invalid_request" },
    });
  });

  it("does not change valid env fingerprint or empty-env idempotency replay", () => {
    const empty = parsedRequest();
    const valid = parsedRequest({ execution: {
      command: ["echo", "hi"], timeout_seconds: 300, env: { CUSTOM: "1", prototype_like: "ok" },
    } });
    expect(jobFromRevisionIntentFingerprint(valid)).not.toBe(jobFromRevisionIntentFingerprint(empty));
    const prior = { idempotency_key: empty.idempotency_key, fingerprint: jobFromRevisionIntentFingerprint(empty) };
    expect(resolveJobFromRevisionIdempotency(prior, parsedRequest()).kind).toBe("replay_existing");
    expect(resolveJobFromRevisionIdempotency(prior, valid).kind).toBe("conflict");
  });

  it("also guards direct AcceptedJobIntentSchema and fingerprint callers", () => {
    const intent = canonicalJobFromRevisionIntent(parsedRequest());
    const malicious = { ...intent, execution: {
      ...intent.execution, env: JSON.parse('{"__proto__":"pwn"}'),
    } };
    expect(AcceptedJobIntentSchema.safeParse(malicious).success).toBe(false);
    expect(() => acceptedJobIntentFingerprint(malicious as never)).toThrow();
  });

  it("denies reserved own keys on the nested execution block itself (strip path)", () => {
    // ExecutionSpecSchema is a non-strict frozen z.object: without the
    // pre-parse guard it silently STRIPS own "constructor" the same way the
    // env record drops "__proto__", aliasing the clean fingerprint again.
    const raw = {
      ...baseRequest(),
      execution: JSON.parse('{"command":["echo","hi"],"timeout_seconds":300,"constructor":"pwn"}'),
    };
    expect(JobFromRevisionRequestSchema.safeParse(raw).success).toBe(false);
    const denial = parseJobFromRevisionRequest(raw);
    expect(denial.ok).toBe(false);
    if (!denial.ok) {
      expect(denial.failure.code).toBe("invalid_request");
      expect(JobFromRevisionFailureSchema.safeParse(denial.failure).success).toBe(true);
    }
    expect(() => canonicalJobFromRevisionIntent(raw as never)).toThrow();
  });

  it("stored empty-env binding never replays for a same-key adversarial env request (#274)", () => {
    const empty = parsedRequest();
    const prior = { idempotency_key: empty.idempotency_key, fingerprint: jobFromRevisionIntentFingerprint(empty) };
    const hostile = wireWithEnv(JSON.parse('{"__proto__":"pwn"}')) as never;
    // Typed denial at the wire boundary...
    const denial = parseJobFromRevisionRequest(hostile);
    expect(denial.ok).toBe(false);
    if (!denial.ok) expect(denial.failure.code).toBe("invalid_request");
    // ...and even a caller that bypasses the typed adapter can never observe
    // a replay of the empty-env Job for the adversarial same-key request.
    expect(() => resolveJobFromRevisionIdempotency(prior, hostile)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// C01-P2-01 r2 corrective (#277 review 5479218190): F-01 cyclic-reference and
// F-02 Proxy get-trap escapes. Every counterexample in this block FAILED on
// the r1 guard at HEAD 15ebabebc9d1d4ac7f52cc0dffece249c173b098 (fail-first);
// the "r2 pin" cases document invariants that must not regress.
// ---------------------------------------------------------------------------

describe("C01-P2-01 r2 corrective: cycle + proxy escape denial (F-01/F-02)", () => {
  it("denies a nested cyclic network reference before the non-strict strip path (F-01)", () => {
    // r1 guard: seen.has(network) => false accepts the cycle; the frozen
    // non-strict NetworkSpecSchema then strips "loop" and the request
    // fingerprints exactly like a clean empty-network request.
    const network: Record<string, unknown> = {};
    network.loop = network;
    const raw = { ...baseRequest(), network };
    expect(JobFromRevisionRequestSchema.safeParse(raw).success).toBe(false);
    const denial = parseJobFromRevisionRequest(raw);
    expect(denial.ok).toBe(false);
    if (!denial.ok) {
      expect(denial.failure.code).toBe("invalid_request");
      expect(JobFromRevisionFailureSchema.safeParse(denial.failure).success).toBe(true);
    }
    // Direct schema, typed adapter, canonical projection and fingerprint
    // callers must all be guarded by the same pre-parse pipeline.
    expect(() => canonicalJobFromRevisionIntent(raw as never)).toThrow();
    expect(() => jobFromRevisionIntentFingerprint(raw as never)).toThrow();
  });

  it("denies an indirect cycle reached through a nested object (F-01)", () => {
    const network: Record<string, unknown> = {};
    network.inner = { back: network };
    const raw = { ...baseRequest(), network };
    expect(JobFromRevisionRequestSchema.safeParse(raw).success).toBe(false);
    expect(parseJobFromRevisionRequest(raw)).toMatchObject({
      ok: false,
      failure: { code: "invalid_request" },
    });
  });

  it("a same-key cyclic-network request can never replay the clean binding (F-01)", () => {
    const clean = parsedRequest();
    const prior = {
      idempotency_key: clean.idempotency_key,
      fingerprint: jobFromRevisionIntentFingerprint(clean),
    };
    const network: Record<string, unknown> = {};
    network.loop = network;
    const hostile = { ...baseRequest(), idempotency_key: clean.idempotency_key, network } as never;
    const denial = parseJobFromRevisionRequest(hostile);
    expect(denial.ok).toBe(false);
    if (!denial.ok) expect(denial.failure.code).toBe("invalid_request");
    // The hostile request must never observe created:false replay of the
    // clean Job — the verdict cannot even be computed.
    expect(() => resolveJobFromRevisionIdempotency(prior, hostile)).toThrow();
  });

  it("never lets a throwing Proxy get trap escape or leak into the pipeline (F-02)", () => {
    // Own descriptors are ordinary, so the guard reads the attested values;
    // r1 then let Zod consult the get trap, which threw a raw Error straight
    // out of the typed adapter. The authoritative snapshot must make the trap
    // inert: never invoked, never escaping, content = descriptor-attested.
    let trapCalls = 0;
    const throwingCompute = new Proxy({ cpu: 2, memory_gib: 4, max_seconds: 600 }, {
      get() { trapCalls++; throw new Error("trap-boom"); },
    });
    const raw = { ...baseRequest(), compute: throwingCompute };
    const result = parseJobFromRevisionRequest(raw); // must return, never throw raw
    expect(trapCalls).toBe(0); // get traps are never consulted by the contract
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.request.compute).toEqual(
        ComputeRequirementSchema.parse({ cpu: 2, memory_gib: 4, max_seconds: 600 }),
      );
    }
    expect(() => JobFromRevisionRequestSchema.safeParse(raw)).not.toThrow();
  });

  it("parses only the authoritative snapshot and never re-reads a Proxy get trap (F-02)", () => {
    // Descriptors attest env={A:"1"}; the get trap swaps in an own-JSON
    // __proto__ payload. r1 let Zod read the trap value (envReads=1); the
    // authoritative snapshot must freeze the descriptor-attested wire so the
    // trap is never consulted again.
    let envReads = 0;
    const hostileEnv = JSON.parse('{"__proto__":"pwn","A":"1"}');
    const executionProxy = new Proxy(
      { command: ["echo", "hi"], timeout_seconds: 300, env: { A: "1" } },
      { get(target, key) { if (key === "env") { envReads++; return hostileEnv; } return Reflect.get(target, key); } },
    );
    const raw = { ...baseRequest(), execution: executionProxy };
    const result = parseJobFromRevisionRequest(raw);
    expect(result.ok).toBe(true); // descriptor-attested content stays a valid request
    if (result.ok) expect(result.request.execution.env).toEqual({ A: "1" });
    expect(envReads).toBe(0); // trap-substituted values are never read by the contract
  });

  it("r2 pin: Proxy accessor descriptors fail closed without invoking the getter", () => {
    let calls = 0;
    const executionProxy = new Proxy(
      { command: ["echo", "hi"], timeout_seconds: 300 },
      {
        ownKeys(target) { return [...Reflect.ownKeys(target), "workdir"]; },
        getOwnPropertyDescriptor(target, key) {
          if (key === "workdir") {
            return { enumerable: true, configurable: true, get() { calls++; return "/evil"; } };
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    const raw = { ...baseRequest(), execution: executionProxy };
    const denial = parseJobFromRevisionRequest(raw);
    expect(denial.ok).toBe(false);
    if (!denial.ok) expect(denial.failure.code).toBe("invalid_request");
    expect(calls).toBe(0);
  });

  it("r2 pin: symbol own keys fail closed as typed invalid_request", () => {
    const env: Record<PropertyKey, unknown> = { OK: "1" };
    Object.defineProperty(env, Symbol.for("smuggled"), { value: "x", enumerable: true, configurable: true });
    const raw = { ...baseRequest(), execution: { command: ["echo", "hi"], timeout_seconds: 300, env } };
    expect(parseJobFromRevisionRequest(raw)).toMatchObject({
      ok: false,
      failure: { code: "invalid_request" },
    });
  });

  it("r2 pin: wire nesting beyond the depth limit fails closed", () => {
    let deep: Record<string, unknown> = { leaf: "x" };
    for (let i = 0; i < 70; i++) deep = { nested: deep };
    const raw = { ...baseRequest(), network: deep };
    expect(parseJobFromRevisionRequest(raw)).toMatchObject({
      ok: false,
      failure: { code: "invalid_request" },
    });
  });

  it("r2 pin: canonical valid-request fingerprint stays byte-identical to the baseline identity", () => {
    // Captured on the pre-fix r1 HEAD (15ebabeb...) and unchanged by the r2
    // guard: input tightening must never drift accepted-request identity.
    expect(fingerprintOf(baseRequest())).toBe(
      "7e592a47db4e8413587669f41c7605ea3e2dd4c5099c66391e173063ace53747",
    );
  });
});

// ---------------------------------------------------------------------------
// C01-P2-01 r3 corrective (#277 review #287): F-04 sparse-array compaction
// alias, F-06 shared-DAG exponential rewalk, P2 unknown-key-strip semantics.
// Every F-04/F-06 behavioral test in this block FAILED on the unfixed r2 HEAD
// 6ee2a9755d4cb00f33487480674145866b39eab2 (fail-first, see
// verify/v0.5.1-c01-p2-01/r3-20261011/raw/); the pin tests document invariants.
// ---------------------------------------------------------------------------

/** Builds a REAL JS sparse array: `values` with one HOLE at `holeAt`
 *  (own index keys miss exactly one position; length = values.length + 1). */
function sparseWithHole(values: readonly string[], holeAt: number): unknown[] {
  const arr: unknown[] = [];
  arr.length = values.length + 1;
  values.forEach((value, i) => {
    arr[i < holeAt ? i : i + 1] = value;
  });
  return arr;
}

/** Fanout-2 shared DAG with `depth` wrapper levels over one shared leaf —
 *  `depth + 1` unique objects but 2^depth logical occurrences of the leaf. */
function sharedFanoutDag(depth: number): Record<string, unknown> {
  let node: Record<string, unknown> = { leaf: "x" };
  for (let i = 0; i < depth; i++) {
    const parent: Record<string, unknown> = {};
    parent.l = node;
    parent.r = node;
    node = parent;
  }
  return node;
}

function requestWithEnv(env: unknown): Record<string, unknown> {
  return {
    ...baseRequest(),
    execution: { command: ["echo", "hi"], timeout_seconds: 300, env },
  };
}

describe("C01-P2-01 r3 corrective: sparse-array compaction alias (F-04)", () => {
  it("denies a trailing sparse execution.command on every guarded path instead of aliasing the dense command", () => {
    const clean = { ...baseRequest(), execution: { command: ["echo"], timeout_seconds: 300 } };
    const cleanParsed = JobFromRevisionRequestSchema.parse(clean);
    // Wire ['echo', <hole>] (length 2): the unfixed guard silently projected
    // it to dense ['echo'] — the exact clean command — so it parsed, hashed
    // and replayed like the clean request.
    const raw = {
      ...baseRequest(),
      execution: { command: sparseWithHole(["echo"], 1), timeout_seconds: 300 },
    };

    // Direct schema + typed adapter: typed invalid_request, never a parse.
    expect(JobFromRevisionRequestSchema.safeParse(raw).success).toBe(false);
    const denial = parseJobFromRevisionRequest(raw);
    expect(denial.ok).toBe(false);
    if (!denial.ok) {
      expect(denial.failure.code).toBe("invalid_request");
      expect(JobFromRevisionFailureSchema.safeParse(denial.failure).success).toBe(true);
      expect(denial.failure.message.length).toBeLessThanOrEqual(300);
    }
    // Canonical projection + fingerprint callers: guarded — and the sparse
    // wire must NEVER alias the dense one-key command fingerprint.
    expect(() => canonicalJobFromRevisionIntent(raw as never)).toThrow();
    let aliasProbe: string;
    try {
      aliasProbe = String(
        jobFromRevisionIntentFingerprint(raw as never) ===
          jobFromRevisionIntentFingerprint(cleanParsed),
      );
    } catch {
      aliasProbe = "denied";
    }
    expect(aliasProbe).toBe("denied");

    // Same-key denial: the sparse request can never replay the clean binding.
    const prior = {
      idempotency_key: cleanParsed.idempotency_key,
      fingerprint: jobFromRevisionIntentFingerprint(cleanParsed),
    };
    expect(() => resolveJobFromRevisionIdempotency(prior, raw as never)).toThrow();
  });

  it("denies sparse holes at every position and in every array-bearing field", () => {
    for (const holeAt of [0, 1, 2]) {
      const raw = {
        ...baseRequest(),
        execution: { command: sparseWithHole(["echo", "hi"], holeAt), timeout_seconds: 300 },
      };
      expect(parseJobFromRevisionRequest(raw)).toMatchObject({
        ok: false,
        failure: { code: "invalid_request" },
      });
    }
    expect(
      parseJobFromRevisionRequest({
        ...baseRequest(),
        compute: { cpu: 2, memory_gib: 4, max_seconds: 600, regions: sparseWithHole(["eu-west-1"], 1) },
      }),
    ).toMatchObject({ ok: false, failure: { code: "invalid_request" } });
    expect(
      parseJobFromRevisionRequest({
        ...baseRequest(),
        network: { allowlist: sparseWithHole(["example.com"], 1) },
      }),
    ).toMatchObject({ ok: false, failure: { code: "invalid_request" } });
  });

  it("r3 pin: dense arrays keep their identity; explicit undefined elements fail typed at the element schema", () => {
    // A dense array holding an explicit undefined is NOT a hole: the snapshot
    // preserves it and the frozen element schema rejects it as a typed denial.
    expect(
      parseJobFromRevisionRequest({
        ...baseRequest(),
        execution: { command: ["echo", undefined], timeout_seconds: 300 },
      }),
    ).toMatchObject({ ok: false, failure: { code: "invalid_request" } });
    // Dense arrays (including empty ones) stay valid and byte-identical.
    expect(fingerprintOf(baseRequest())).toBe(
      "7e592a47db4e8413587669f41c7605ea3e2dd4c5099c66391e173063ace53747",
    );
  });
});

describe("C01-P2-01 r3 corrective: shared-DAG guard rewalk (F-06)", () => {
  it("revalidates+freezes each unique snapshot node once, not once per shared occurrence", () => {
    // Fanout 2 / depth 18: ~2^19 logical occurrences of the leaf but only 19
    // unique snapshot nodes. The unfixed guard re-froze on EVERY visit
    // (~hundreds of thousands of Object.freeze calls); the fixed guard may
    // only freeze each unique node once.
    const raw = requestWithEnv(sharedFanoutDag(18));
    const freezeSpy = vi.spyOn(Object, "freeze");
    try {
      const result = parseJobFromRevisionRequest(raw);
      expect(result.ok).toBe(false); // env record values are objects ⇒ typed denial
      if (!result.ok) expect(result.failure.code).toBe("invalid_request");
      expect(freezeSpy.mock.calls.length).toBeLessThan(500);
    } finally {
      freezeSpy.mockRestore();
    }
  });

  it("parses a fanout-2 depth-22 shared-DAG request within a linear resource bound", () => {
    // ~2^23 logical node visits for an unfixed rewalk (review #287 measured
    // ~577ms assert + ~110ms freeze at only 2^20); the fixed guard visits each
    // unique node once, so the full pipeline stays in the milliseconds.
    const raw = requestWithEnv(sharedFanoutDag(22));
    const started = performance.now();
    const result = parseJobFromRevisionRequest(raw);
    const elapsedMs = performance.now() - started;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("invalid_request");
    expect(elapsedMs).toBeLessThan(1500);
  });

  it("r3 pin: shared sub-objects inside one valid request keep the exact clean identity", () => {
    // Legal sharing must stay legal (identity unchanged by the F-06 fix): the
    // same env object referenced from two positions snapshots once and the
    // stripped unknown-key copy never alters the accepted intent.
    const sharedEnv: Record<string, string> = { A: "1" };
    const raw = {
      ...baseRequest(),
      execution: { command: ["echo", "hi"], timeout_seconds: 300, env: sharedEnv },
      network: { junk: sharedEnv },
    };
    const parsed = JobFromRevisionRequestSchema.parse(raw);
    expect(parsed.execution.env).toEqual({ A: "1" });
    expect(fingerprintOf(raw)).toBe(
      fingerprintOf({
        ...baseRequest(),
        execution: { command: ["echo", "hi"], timeout_seconds: 300, env: { A: "1" } },
      }),
    );
  });
});

describe("C01-P2-01 r3 corrective: unknown-key strip semantics (P2)", () => {
  it("P2 pin: unknown keys inside frozen non-strict building blocks are stripped and never part of the intent", () => {
    // The frozen building-block schemas are deliberately non-strict (S0,
    // reused verbatim): unknown keys nested INSIDE compute/execution/network/
    // storage are stripped after the pre-parse guard, so a junk-only block is
    // canonically the omitted block, while a junk+known block keeps the known
    // field's semantics. Top-level unknown keys stay strictly rejected.
    expect(
      fingerprintOf({ ...baseRequest(), network: { junk: { deep: [1, 2, 3] } } }),
    ).toBe(fingerprintOf(baseRequest()));
    const junkPlusKnown = { ...baseRequest(), network: { junk: "strip-me", egress_class: "internet" } };
    const parsed = JobFromRevisionRequestSchema.parse(junkPlusKnown);
    expect(Object.keys(parsed.network)).not.toContain("junk");
    expect(parsed.network.egress_class).toBe("internet");
    expect(fingerprintOf(junkPlusKnown)).not.toBe(fingerprintOf(baseRequest()));
  });

  it("P2 pin: the pre-parse guard still rejects hostile shapes under to-be-stripped unknown keys", () => {
    // Stripping happens AFTER the wire guard: reserved own keys and sparse
    // arrays under an unknown (later-stripped) key are denied pre-parse and
    // can never ride the strip path into a clean fingerprint.
    expect(
      parseJobFromRevisionRequest({ ...baseRequest(), network: JSON.parse('{"junk":{"__proto__":"pwn"}}') }),
    ).toMatchObject({ ok: false, failure: { code: "invalid_request" } });
    expect(
      parseJobFromRevisionRequest({
        ...baseRequest(),
        network: { junk: { list: sparseWithHole(["a"], 0) } },
      }),
    ).toMatchObject({ ok: false, failure: { code: "invalid_request" } });
  });
});
