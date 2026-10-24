import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  APPLICATION_QUERY_BINDING_DOMAIN,
  applicationAssertionProof,
  applicationAssertionSigningInput,
  applicationQueryBindingInput,
  applicationSubjectBindingInput,
} from "../src/application-assertion-codec.ts";

/**
 * T02 (#605) — query signing-domain codec floor.
 *
 * The historical no-query assertion bytes (CQ02) must stay BYTE-IDENTICAL
 * after the authenticated-query amendment: a payload without `query_sha256`
 * proves exactly the same bytes as before (frozen vectors re-pinned below).
 * A query-bearing payload carries its canonical-query sha256 as a dedicated
 * `query_sha256` payload field AND one additional HMAC input-domain line
 * (`application-assertion-query-v1:<digest>`), mirroring the #214 subject
 * binding. Expected bytes below are computed by an INDEPENDENT oracle
 * (hand-built canonical JSON string + direct node:HMAC), never by calling the
 * functions under test.
 */
// The CQ02 frozen payload (no query) and its fixed secret: historical bytes
// must not move, so the vectors below reuse the exact CQ02 fixture values.
const secret = "test-secret-for-cq02-fixed-v1";
const frozenPayload = {
  method: "GET", path: "/x/é\n", body_sha256: "aa",
  tenant: "缅甸", role: "viewer",
  issued_at: "I", expires_at: "E", nonce: 'N"', operation_key: "k\\1",
};
const frozenAbsentHmac = "0bf5f0e0b45bc4f5936472a045f1b0eb640d983fae1ca46b0523d0876c80b3d9";
const frozenUserHmac = "f5fd09e3e3e59d6e921ab31a6a852458b275e400546e83906978429a228ea6d9";
const frozenUser = { kind: "user" as const, subject_id: "s☃", username: "u\n" };

// ASCII-only query-bearing payload so the independent oracle can hand-build
// the canonical JSON without re-implementing JSON escaping.
const queryDigest = "b".repeat(64);
const queryPayload = {
  method: "GET",
  path: "/api/v1/environments",
  body_sha256: "a".repeat(64),
  tenant: "tenant-t02",
  role: "viewer",
  issued_at: "2026-10-05T08:00:00Z",
  expires_at: "2026-10-05T08:02:00Z",
  nonce: "nonce-t02-1",
  operation_key: "environment:list",
  query_sha256: queryDigest,
};

// Hand-built canonical serialization: keys sorted (stableStringify order),
// plain JSON.stringify for each ASCII value.
const queryCanonicalJson =
  `{"body_sha256":"${"a".repeat(64)}",` +
  `"expires_at":"2026-10-05T08:02:00Z",` +
  `"issued_at":"2026-10-05T08:00:00Z",` +
  `"method":"GET",` +
  `"nonce":"nonce-t02-1",` +
  `"operation_key":"environment:list",` +
  `"path":"/api/v1/environments",` +
  `"query_sha256":"${queryDigest}",` +
  `"role":"viewer",` +
  `"tenant":"tenant-t02"}`;

const oracleProof = (canonicalJson: string, subjectLine: string): string =>
  createHmac("sha256", secret)
    .update(canonicalJson)
    .update("\n")
    .update(subjectLine)
    .update("\n")
    .update(`application-assertion-query-v1:${queryDigest}`)
    .digest("hex");

describe("T02 — query signing domain over the frozen assertion codec", () => {
  it("keeps every historical no-query byte identical (CQ02 vectors re-pinned)", () => {
    expect(applicationAssertionProof(secret, frozenPayload)).toBe(frozenAbsentHmac);
    expect(applicationAssertionProof(secret, frozenPayload, frozenUser)).toBe(frozenUserHmac);
    expect(applicationAssertionProof(secret, frozenPayload, null)).toBe(frozenAbsentHmac);
    // The signing input of a payload without query_sha256 carries no trace of
    // the amendment.
    expect(applicationAssertionSigningInput(frozenPayload)).not.toContain("query");
  });

  it("pins the query binding domain and the canonical absent line", () => {
    expect(APPLICATION_QUERY_BINDING_DOMAIN).toBe("application-assertion-query-v1");
    expect(applicationQueryBindingInput(null)).toBe("application-assertion-query-v1:null");
    expect(applicationQueryBindingInput(undefined)).toBe("application-assertion-query-v1:null");
    expect(applicationQueryBindingInput(queryDigest)).toBe(`application-assertion-query-v1:${queryDigest}`);
  });

  it("signs a query-bearing payload over the dedicated domain line (independent byte oracle)", () => {
    expect(applicationAssertionSigningInput(queryPayload)).toBe(queryCanonicalJson);
    const expected = oracleProof(queryCanonicalJson, "application-assertion-subject-v1:null");
    expect(applicationAssertionProof(secret, queryPayload)).toBe(expected);
    expect(applicationAssertionProof(secret, queryPayload, null)).toBe(expected);
    // With a subject: payload line + \n + subject line + \n + query line.
    const expectedWithSubject = createHmac("sha256", secret)
      .update(queryCanonicalJson)
      .update("\n")
      .update(applicationSubjectBindingInput(frozenUser))
      .update("\n")
      .update(`application-assertion-query-v1:${queryDigest}`)
      .digest("hex");
    expect(applicationAssertionProof(secret, queryPayload, frozenUser)).toBe(expectedWithSubject);
    // A query-bearing proof never equals the same payload without the digest.
    const { query_sha256: _omitted, ...withoutQuery } = queryPayload;
    expect(applicationAssertionProof(secret, queryPayload)).not.toBe(applicationAssertionProof(secret, withoutQuery));
  });

  it("fails closed at byte level when the signed query digest is altered", () => {
    const tampered = { ...queryPayload, query_sha256: "c".repeat(64) };
    expect(applicationAssertionProof(secret, tampered)).not.toBe(applicationAssertionProof(secret, queryPayload));
    expect(applicationAssertionSigningInput(tampered)).not.toBe(queryCanonicalJson);
  });
});
