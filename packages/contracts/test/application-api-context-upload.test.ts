/**
 * API001/API002 context-upload S0 amendment tests (dispatch v0.4-API002-CTX1,
 * #212 adjudication 6006947308 — AC-CTX-4 additive coverage).
 *
 * Pure schema/predicate oracles for ApplicationContextUploadRequest/Response:
 * the DTO carries NO caller-chosen key/tenant/uploader field (strict), the
 * decoded-size bound (64 MiB) is enforced without decoding, dockerfile_path is
 * the existing RT001 DockerfilePathSchema, and the response fields are exactly
 * the BuildSource-verbatim vocabulary. No HTTP, storage or CP behavior here.
 */
import { describe, expect, it } from "vitest";
import {
  APPLICATION_API_CONTRACT_VERSION,
  APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS,
  APPLICATION_CONTEXT_UPLOAD_MAX_BYTES,
  ApplicationContextUploadRequestSchema,
  ApplicationContextUploadResponseSchema,
  applicationPrincipalSubjectRef,
} from "../src/application-api.ts";
import { isApplicationMutation } from "../src/application-api.ts";

const API_VERSION = APPLICATION_API_CONTRACT_VERSION;

function uploadBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    api_version: API_VERSION,
    context_b64: Buffer.from("docker-context-bytes-fixture", "utf8").toString("base64"),
    dockerfile_path: "Dockerfile",
    ...overrides,
  };
}

describe("ApplicationContextUploadRequestSchema (S0 additive amendment)", () => {
  it("parses a valid upload request with optional source_revision", () => {
    const parsed = ApplicationContextUploadRequestSchema.parse({
      ...uploadBody(),
      source_revision: "0a308b3eafcb61a65976342500a5e4447aecdb2b",
    });
    expect(parsed.dockerfile_path).toBe("Dockerfile");
    expect(parsed.source_revision).toBe("0a308b3eafcb61a65976342500a5e4447aecdb2b");
    const plain = ApplicationContextUploadRequestSchema.parse(uploadBody());
    expect(plain.source_revision ?? null).toBeNull();
  });

  it("accepts context bytes exactly at the 64 MiB decoded bound and rejects one byte over (bound exact, no decode needed)", () => {
    // The 64 MiB bound is 1 mod 3: full 4-char groups (3 bytes each) plus a
    // two-pad tail reach exactly the bound; one more payload byte stays inside
    // the padded base64 length ceiling but decodes one byte over it.
    const fullGroups = Math.floor(APPLICATION_CONTEXT_UPLOAD_MAX_BYTES / 3);
    const atBound = "A".repeat(fullGroups * 4) + "AA==";
    expect(atBound.length).toBe(APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS);
    expect(ApplicationContextUploadRequestSchema.safeParse(uploadBody({ context_b64: atBound })).success).toBe(true);
    const overBound = "A".repeat(fullGroups * 4) + "AAA=";
    expect(overBound.length).toBe(APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS);
    expect(ApplicationContextUploadRequestSchema.safeParse(uploadBody({ context_b64: overBound })).success).toBe(false);
    // An unpadded-max string decodes above the bound and is equally rejected.
    const unpaddedMax = "A".repeat(APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS);
    expect(ApplicationContextUploadRequestSchema.safeParse(uploadBody({ context_b64: unpaddedMax })).success).toBe(false);
  });

  it("rejects malformed base64 carriers before any transport consideration", () => {
    for (const contextB64 of ["", "A", "AAAAA", "A-A=", "AA=A", "====", "A===", "AA=A="]) {
      const result = ApplicationContextUploadRequestSchema.safeParse(uploadBody({ context_b64: contextB64 }));
      expect(result.success, `context_b64=${JSON.stringify(contextB64)}`).toBe(false);
    }
  });

  it("validates dockerfile_path with the existing RT001 DockerfilePathSchema semantics", () => {
    for (const dockerfilePath of ["/etc/passwd", "C:\\Windows\\Dockerfile", "../escape/Dockerfile", "a/../../b/Dockerfile", ""]) {
      const result = ApplicationContextUploadRequestSchema.safeParse(uploadBody({ dockerfile_path: dockerfilePath }));
      expect(result.success, `dockerfile_path=${JSON.stringify(dockerfilePath)}`).toBe(false);
    }
    expect(ApplicationContextUploadRequestSchema.safeParse(uploadBody({ dockerfile_path: "apps/worker/Dockerfile" })).success).toBe(true);
  });

  it("is strict: no caller-chosen key/tenant/uploader field can enter the DTO", () => {
    for (const injected of [
      { tenant: "tenant-forge" },
      { uploaded_by: "attacker" },
      { context_ref: "build-contexts/tenants/other/sha256/x/context.bin" },
      { context_hash: "0".repeat(64) },
      { idempotency_key: "forge" },
    ]) {
      const result = ApplicationContextUploadRequestSchema.safeParse(uploadBody(injected));
      expect(result.success, JSON.stringify(injected)).toBe(false);
    }
    expect(ApplicationContextUploadRequestSchema.safeParse(uploadBody({ api_version: "0.3.0-api000-r0" })).success).toBe(false);
  });
});

describe("ApplicationContextUploadResponseSchema (S0 additive amendment)", () => {
  const response = {
    api_version: API_VERSION,
    context_ref: "build-contexts/tenants/tenant-a/sha256/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08/context.bin",
    context_hash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    uploaded_by: "user:7",
    dockerfile_path: "Dockerfile",
  };

  it("parses the CP-derived response shape and feeds BuildSource fields verbatim", () => {
    const parsed = ApplicationContextUploadResponseSchema.parse(response);
    expect(parsed.context_ref).toContain("build-contexts/tenants/tenant-a/");
    expect(parsed.uploaded_by).toBe("user:7");
  });

  it("requires a lowercase sha256 hex context_hash and rejects extra fields", () => {
    expect(ApplicationContextUploadResponseSchema.safeParse({ ...response, context_hash: "ZZZ" }).success).toBe(false);
    expect(ApplicationContextUploadResponseSchema.safeParse({ ...response, context_hash: "9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08" }).success).toBe(false);
    expect(ApplicationContextUploadResponseSchema.safeParse({ ...response, signed_url: "https://oss/signed" }).success).toBe(false);
    expect(ApplicationContextUploadResponseSchema.safeParse({ ...response, tenant: "forge" }).success).toBe(false);
  });
});

describe("context-upload action vocabulary (S0 additive amendment)", () => {
  it("registers build:context-upload as a mutation (viewer is read-only) without touching existing members", () => {
    expect(isApplicationMutation("build:context-upload")).toBe(true);
    expect(isApplicationMutation("build:create")).toBe(true);
    expect(isApplicationMutation("build:read")).toBe(false);
    expect(isApplicationMutation("runtime-revision:read")).toBe(false);
    expect(APPLICATION_CONTEXT_UPLOAD_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS).toBe(89478488);
  });
});

describe("applicationPrincipalSubjectRef", () => {
  it("derives a canonical uploader reference from the principal subject only", () => {
    expect(applicationPrincipalSubjectRef({ kind: "user", subject_id: "7", username: "operator-a" })).toBe("user:7");
    expect(applicationPrincipalSubjectRef({ kind: "user", subject_id: "7" })).toBe("user:7");
    expect(applicationPrincipalSubjectRef({ kind: "machine", subject_id: "token:ci-bot", credential_name: "ci-bot" })).toBe("machine:token:ci-bot");
    expect(applicationPrincipalSubjectRef({ kind: "machine", subject_id: "token:ci-bot" })).toBe("machine:token:ci-bot");
  });
});
