/**
 * In-process egress enforcement tests (§10.4 gates, §10.5 budget + rate,
 * §16.6 metadata). The fetch implementation is injected — no real network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EcfError, NetworkSpecSchema, type EgressPolicy } from "@ecf/contracts";
import { DestinationClassifier } from "../src/classifier.ts";
import { ByteAccountant } from "../src/accountant.ts";
import { RateLimiter, createFetchLikeWrapper, type FetchLike, type FetchLikeResponse } from "../src/rate-limit.ts";
import { resolvePolicy } from "../src/policy.ts";

afterEach(() => {
  vi.useRealTimers();
});

const PLATFORM = {
  platformEndpoints: ["control.ecf.internal"],
  proxyEndpoints: { npm: ["npm.ecf.internal"], pypi: ["pypi.ecf.internal"] },
  internalCidrs: ["10.0.0.0/8"],
  blockedHighRisk: ["*.known-bad.example"],
};

function fakeFetch(response?: Partial<FetchLikeResponse>): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push(url);
    return {
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === "content-length" ? "100" : null) },
      body: "x".repeat(100),
      ...response,
    };
  };
  return { fetch, calls };
}

function expectEcfError(promise: Promise<unknown>, code: string, messagePart?: string): Promise<void> {
  return promise.then(
    () => {
      throw new Error(`expected rejection with EcfError(${code})`);
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(EcfError);
      expect((error as EcfError).code).toBe(code);
      if (messagePart !== undefined) expect((error as EcfError).message).toContain(messagePart);
    },
  );
}

describe("createFetchLikeWrapper", () => {
  it("passes allowed internal requests through to the injected fetch", async () => {
    const { policy, classifier } = resolvePolicy(NetworkSpecSchema.parse({ egress_class: "registries" }), PLATFORM);
    const limiter = new RateLimiter();
    const accountant = new ByteAccountant();
    const { fetch, calls } = fakeFetch();
    const wrapped = createFetchLikeWrapper(classifier, limiter, accountant, policy, {
      globalFetch: fetch,
      jobId: "job-1",
    });

    const response = await wrapped("https://control.ecf.internal/api/v1/heartbeat");
    expect(response.status).toBe(200);
    expect(calls).toEqual(["https://control.ecf.internal/api/v1/heartbeat"]);
    // internal category (platform) → recorded as internal bytes (§10.2)
    const usage = accountant.usage({ jobId: "job-1" });
    expect(usage.internal_bytes).toBe(100);
    expect(usage.external_bytes).toBe(0);
  });

  it("allows dependency-proxy traffic under registries and records it as external", async () => {
    const { policy, classifier } = resolvePolicy(NetworkSpecSchema.parse({ egress_class: "registries" }), PLATFORM);
    const accountant = new ByteAccountant();
    const { fetch } = fakeFetch();
    const wrapped = createFetchLikeWrapper(classifier, new RateLimiter(), accountant, policy, {
      globalFetch: fetch,
      jobId: "job-1",
    });
    await wrapped("https://npm.ecf.internal/lodash");
    expect(accountant.usage({ jobId: "job-1" }).external_bytes).toBe(100);
  });

  it("blocks metadata endpoints with EcfError(unauthorized) and never calls fetch (§16.6)", async () => {
    const { policy, classifier } = resolvePolicy(NetworkSpecSchema.parse({ egress_class: "internet", max_mbps: 100, max_external_bytes: "1GiB" }), PLATFORM);
    const { fetch, calls } = fakeFetch();
    const wrapped = createFetchLikeWrapper(classifier, new RateLimiter(), new ByteAccountant(), policy, {
      globalFetch: fetch,
    });
    await expectEcfError(
      wrapped("http://169.254.169.254/latest/meta-data/"),
      "unauthorized",
      "metadata endpoint blocked",
    );
    await expectEcfError(wrapped("http://100.100.100.200/latest/meta-data/"), "unauthorized", "metadata endpoint blocked");
    await expectEcfError(wrapped("http://[fd00:ec2::254]/"), "unauthorized", "metadata endpoint blocked");
    expect(calls).toEqual([]); // fetch NOT called
  });

  it("denies categories outside the egress class without calling fetch (§10.4)", async () => {
    const { policy, classifier } = resolvePolicy(NetworkSpecSchema.parse({ egress_class: "registries" }), PLATFORM);
    const { fetch, calls } = fakeFetch();
    const wrapped = createFetchLikeWrapper(classifier, new RateLimiter(), new ByteAccountant(), policy, {
      globalFetch: fetch,
    });
    await expectEcfError(wrapped("https://example.com/index.html"), "unauthorized", "does not allow category");
    await expectEcfError(wrapped("https://x.known-bad.example/payload"), "unauthorized", "blocked");
    expect(calls).toEqual([]);
  });

  it("throws budget_exceeded on over-budget external traffic with action terminate (§10.5)", async () => {
    const spec = NetworkSpecSchema.parse({
      egress_class: "internet",
      max_mbps: 100,
      max_external_bytes: 1000,
      budget_action: "terminate",
    });
    const { policy, classifier } = resolvePolicy(spec, PLATFORM);
    const violations: string[] = [];
    const accountant = new ByteAccountant({ spec, jobId: "job-1" });
    accountant.onViolation((event) => violations.push(event.verdict.action ?? "?"));
    // One 1500-byte response against a 1000-byte budget.
    const { fetch, calls } = fakeFetch({
      headers: { get: (name: string) => (name.toLowerCase() === "content-length" ? "1500" : null) },
      body: null,
    });
    const wrapped = createFetchLikeWrapper(classifier, new RateLimiter(), accountant, policy, {
      globalFetch: fetch,
      jobId: "job-1",
    });

    // A single response blows the 1000-byte budget → post-record enforcement.
    await expectEcfError(wrapped("https://example.com/big.tar"), "budget_exceeded");
    expect(calls.length).toBe(1); // bytes were fetched, then the violation surfaced
    expect(violations).toEqual(["terminate"]); // fired exactly on the crossing

    // The verdict sticks: further external requests are refused BEFORE fetching.
    const verdict = accountant.verdict(spec, { jobId: "job-1" });
    expect(verdict.allowed).toBe(false);
    expect(verdict.action).toBe("terminate");
    await expectEcfError(wrapped("https://example.com/more"), "budget_exceeded");
    expect(calls.length).toBe(1);
    // internal traffic is unaffected by the external budget (§10.3)
    await wrapped("https://control.ecf.internal/api");
    expect(calls.length).toBe(2);
  });

  it("refuses over-budget requests up front when the budget is already exhausted", async () => {
    const spec = NetworkSpecSchema.parse({
      egress_class: "internet",
      max_mbps: 100,
      max_external_bytes: 100,
      budget_action: "deny",
    });
    const { policy, classifier } = resolvePolicy(spec, PLATFORM);
    const accountant = new ByteAccountant({ spec, jobId: "job-1" });
    accountant.record("internet", 100, { jobId: "job-1" }); // budget exhausted
    const { fetch, calls } = fakeFetch();
    const wrapped = createFetchLikeWrapper(classifier, new RateLimiter(), accountant, policy, {
      globalFetch: fetch,
      jobId: "job-1",
    });
    await expectEcfError(wrapped("https://example.com/x"), "budget_exceeded");
    expect(calls).toEqual([]); // denied before any bytes flow
  });

  it("rate-limits external requests: the second fetch waits for token refill (§10.5)", async () => {
    vi.useFakeTimers();
    const spec = NetworkSpecSchema.parse({
      egress_class: "internet",
      max_mbps: 0.064, // 8000 bytes/sec, burst = 8000
      max_external_bytes: 10_000_000,
      budget_action: "deny",
    });
    const { policy, classifier } = resolvePolicy(spec, PLATFORM);
    const accountant = new ByteAccountant({ spec, jobId: "job-1" });
    const { fetch, calls } = fakeFetch({
      headers: { get: (name: string) => (name.toLowerCase() === "content-length" ? "65536" : null) },
      body: null,
    });
    const wrapped = createFetchLikeWrapper(classifier, new RateLimiter(), accountant, policy, {
      globalFetch: fetch,
      jobId: "job-1",
    });

    // First request: bucket starts full → oversized take admitted immediately (with debt).
    await wrapped("https://example.com/a");
    expect(calls.length).toBe(1);

    // Second request: bucket is in debt → reserve() sleeps ~2000ms BEFORE fetching.
    const second = wrapped("https://example.com/b");
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls.length).toBe(1); // still waiting — slept before the second call
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(calls.length).toBe(2);
    expect(accountant.usage({ jobId: "job-1" }).external_bytes).toBe(131072);
  });

  it("upgrades allowlisted domains from the compiled policy (§10.4 allowlist)", async () => {
    const spec = NetworkSpecSchema.parse({ egress_class: "allowlist", allowlist: ["*.vendor.com"] });
    const { policy, classifier } = resolvePolicy(spec, PLATFORM);
    const accountant = new ByteAccountant();
    const { fetch, calls } = fakeFetch();
    const wrapped = createFetchLikeWrapper(classifier, new RateLimiter(), accountant, policy, {
      globalFetch: fetch,
      jobId: "job-1",
    });
    await wrapped("https://api.vendor.com/data");
    expect(calls.length).toBe(1);
    expect(accountant.usage({ jobId: "job-1" }).by_category.allowlisted).toBe(100);
    await expectEcfError(wrapped("https://example.com/"), "unauthorized");
    expect(calls.length).toBe(1);
  });

  it("rejects invalid URLs with a validation error", async () => {
    const policy: EgressPolicy = {
      egress_class: "internet",
      allowed_categories: ["internet"],
      allowed_domains: [],
      blocked_endpoints: [],
      max_mbps: null,
      max_external_bytes: null,
      max_external_cost: null,
      budget_action: "deny",
    };
    const { fetch } = fakeFetch();
    const wrapped = createFetchLikeWrapper(
      new DestinationClassifier(),
      new RateLimiter(),
      new ByteAccountant(),
      policy,
      { globalFetch: fetch },
    );
    await expectEcfError(wrapped("not a url"), "validation");
  });
});
