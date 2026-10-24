import { describe, expect, it } from "vitest";
import {
  APPLICATION_QUERY_MAX_CHARS,
  APPLICATION_QUERY_MAX_PARAMS,
  APPLICATION_QUERY_MAX_PARAM_CHARS,
  ApplicationQueryError,
  applicationQueryIsCanonical,
  canonicalizeApplicationQuery,
} from "../src/application-api.ts";

/**
 * T02 (#605) — deterministic canonical query representation (F-B04).
 *
 * The canonical form is the shared byte representation both the Admin signer
 * and the CP verifier authenticate: parameters decoded, duplicate keys
 * rejected as ambiguous, entries sorted by key, re-serialized with the
 * standard form-urlencoded serializer. Canonicalization is idempotent and
 * bounded; every violation is a typed fail-closed error.
 */
describe("T02 — canonical application query representation", () => {
  it("exports the documented bounds", () => {
    expect(APPLICATION_QUERY_MAX_CHARS).toBe(4096);
    expect(APPLICATION_QUERY_MAX_PARAMS).toBe(64);
    expect(APPLICATION_QUERY_MAX_PARAM_CHARS).toBe(512);
  });

  it("canonicalizes deterministically: sorted keys, preserved values, idempotent", () => {
    expect(canonicalizeApplicationQuery("limit=1")).toBe("limit=1");
    expect(canonicalizeApplicationQuery("state=READY&limit=1")).toBe("limit=1&state=READY");
    expect(canonicalizeApplicationQuery("limit=1")).toBe(canonicalizeApplicationQuery(canonicalizeApplicationQuery("limit=1")));
    // Equivalent encodings collapse to one canonical form.
    expect(canonicalizeApplicationQuery("q=%20a")).toBe(canonicalizeApplicationQuery("q=+a"));
    expect(canonicalizeApplicationQuery("a=1&")).toBe("a=1");
    // Empty values are well-formed.
    expect(canonicalizeApplicationQuery("flag=")).toBe("flag=");
  });

  it("rejects the empty/absent form as malformed (absence is represented by the field, not an empty string)", () => {
    expect(() => canonicalizeApplicationQuery("")).toThrow(ApplicationQueryError);
    expect(applicationQueryIsCanonical("")).toBe(false);
  });

  it("rejects duplicate keys as ambiguous — even with identical values", () => {
    for (const raw of ["limit=1&limit=2", "limit=1&limit=1"]) {
      let caught: ApplicationQueryError | undefined;
      try {
        canonicalizeApplicationQuery(raw);
      } catch (error) {
        caught = error as ApplicationQueryError;
      }
      expect(caught, raw).toBeInstanceOf(ApplicationQueryError);
      expect(caught?.code, raw).toBe("ambiguous");
    }
    expect(applicationQueryIsCanonical("limit=1&limit=2")).toBe(false);
  });

  it("rejects oversized queries, over-wide parameter counts and over-long parameters as oversized", () => {
    expect(() => canonicalizeApplicationQuery(`pad=${"x".repeat(APPLICATION_QUERY_MAX_CHARS)}`)).toThrow(ApplicationQueryError);
    const many = Array.from({ length: APPLICATION_QUERY_MAX_PARAMS + 1 }, (_, i) => `k${i}=v`).join("&");
    let caught: ApplicationQueryError | undefined;
    try {
      canonicalizeApplicationQuery(many);
    } catch (error) {
      caught = error as ApplicationQueryError;
    }
    expect(caught?.code).toBe("oversized");
    const longValue = `k=${"x".repeat(APPLICATION_QUERY_MAX_PARAM_CHARS + 1)}`;
    caught = undefined;
    try {
      canonicalizeApplicationQuery(longValue);
    } catch (error) {
      caught = error as ApplicationQueryError;
    }
    expect(caught?.code).toBe("oversized");
  });

  it("rejects malformed forms: empty keys and structural separators", () => {
    for (const raw of ["=v", "a=1?b=2", "a=1#frag"]) {
      let caught: ApplicationQueryError | undefined;
      try {
        canonicalizeApplicationQuery(raw);
      } catch (error) {
        caught = error as ApplicationQueryError;
      }
      expect(caught, raw).toBeInstanceOf(ApplicationQueryError);
      expect(caught?.code, raw).toBe("malformed");
    }
    expect(applicationQueryIsCanonical("=v")).toBe(false);
  });

  it("applicationQueryIsCanonical accepts exactly the canonical fixed point", () => {
    expect(applicationQueryIsCanonical("limit=1&state=READY")).toBe(true);
    expect(applicationQueryIsCanonical("state=READY&limit=1")).toBe(false);
    expect(applicationQueryIsCanonical("limit=1&limit=2")).toBe(false);
  });
});
