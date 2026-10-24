import { describe, expect, it } from "vitest";
import { EcfError, releaseSucceeded } from "@ecf/contracts";
import { InMemoryProviderRegistry } from "../src/registry.ts";
import { SpotpickLeaseEngine } from "../src/lease-engine.ts";
import { FakeProvider } from "../src/fake.ts";
import { makeLease, makeSpec, stubProvider } from "./helpers.ts";

function registryWith(...providers: Parameters<InMemoryProviderRegistry["register"]>[0][]) {
  const reg = new InMemoryProviderRegistry();
  for (const p of providers) reg.register(p);
  return reg;
}

describe("SpotpickLeaseEngine.acquire", () => {
  it("passes through to the provider when labels are managed", async () => {
    const provider = new FakeProvider({ name: "fake" });
    const engine = new SpotpickLeaseEngine(registryWith(provider));
    const res = await engine.acquire(makeLease(), makeSpec());
    expect(res.status).toBe("acquired");
    expect(res.resource_id).toBeTruthy();
    expect(provider.liveInstanceCount()).toBe(1);
  });

  it("fails fast when the spec lacks ecf:managed (would be un-sweepable)", async () => {
    const engine = new SpotpickLeaseEngine(registryWith(new FakeProvider({ name: "fake" })));
    await expect(engine.acquire(makeLease(), makeSpec({ labels: {} }))).rejects.toThrow(EcfError);
    await expect(engine.acquire(makeLease(), makeSpec({ labels: {} }))).rejects.toThrow(/ecf:managed/);
  });

  it("can downgrade the managed-label guard to pass-through", async () => {
    const engine = new SpotpickLeaseEngine(registryWith(new FakeProvider({ name: "fake" })), {
      requireManagedLabel: false,
    });
    const res = await engine.acquire(makeLease(), makeSpec({ labels: {} }));
    expect(res.status).toBe("acquired");
  });

  it("throws not_found for an unknown provider", async () => {
    const engine = new SpotpickLeaseEngine(registryWith());
    await expect(engine.acquire(makeLease({ provider: "ghost" }), makeSpec())).rejects.toThrow(/unknown provider/);
  });

  it("maps a generic transport throw to retry_later (never rethrows)", async () => {
    const broken = stubProvider("broken", {
      acquire: async () => { throw new Error("socket hang up"); },
    });
    const engine = new SpotpickLeaseEngine(registryWith(broken));
    const res = await engine.acquire(makeLease({ provider: "broken" }), makeSpec());
    expect(res.status).toBe("retry_later");
    expect(res.message).toContain("socket hang up");
  });

  it("maps provider_error/no_capacity to retry_later and validation to failed", async () => {
    const providerErr = stubProvider("perr", {
      acquire: async () => { throw new EcfError("provider_error", "throttled"); },
    });
    const noCap = stubProvider("nocap", {
      acquire: async () => { throw new EcfError("no_capacity", "sold out"); },
    });
    const validation = stubProvider("badreq", {
      acquire: async () => { throw new EcfError("validation", "bad spec"); },
    });
    const engine = new SpotpickLeaseEngine(registryWith(providerErr, noCap, validation));
    expect((await engine.acquire(makeLease({ provider: "perr" }), makeSpec())).status).toBe("retry_later");
    expect((await engine.acquire(makeLease({ provider: "nocap" }), makeSpec())).status).toBe("retry_later");
    expect((await engine.acquire(makeLease({ provider: "badreq" }), makeSpec())).status).toBe("failed");
  });
});

describe("SpotpickLeaseEngine.release", () => {
  it("treats not_found as success (idempotent release)", async () => {
    const provider = new FakeProvider({ name: "fake" });
    const engine = new SpotpickLeaseEngine(registryWith(provider));
    const res = await engine.release(makeLease({ resource_id: "fake-i-does-not-exist" }));
    expect(res.status).toBe("not_found");
    expect(releaseSucceeded(res)).toBe(true);
  });

  it("releases an acquired resource", async () => {
    const provider = new FakeProvider({ name: "fake" });
    const engine = new SpotpickLeaseEngine(registryWith(provider));
    const acq = await engine.acquire(makeLease(), makeSpec());
    const rel = await engine.release(makeLease({ resource_id: acq.resource_id! }));
    expect(rel.status).toBe("released");
    expect(releaseSucceeded(rel)).toBe(true);
    expect(provider.liveInstanceCount()).toBe(0);
  });

  it("maps a thrown not_found to a not_found result", async () => {
    const provider = stubProvider("throwy", {
      release: async () => { throw new EcfError("not_found", "gone"); },
    });
    const engine = new SpotpickLeaseEngine(registryWith(provider));
    const res = await engine.release(makeLease({ provider: "throwy" }));
    expect(res.status).toBe("not_found");
    expect(releaseSucceeded(res)).toBe(true);
  });

  // F-C04: release against an unknown provider must NOT be reported as a
  // successful resource deletion (releaseSucceeded(not_found) would be a lie).
  it("unknown provider on release is a failed result, never a proven deletion", async () => {
    const engine = new SpotpickLeaseEngine(registryWith());
    const res = await engine.release(makeLease({ provider: "ghost" }));
    expect(res.status).toBe("failed");
    expect(res.message).toContain("unknown provider");
    expect(releaseSucceeded(res)).toBe(false);
  });
});

describe("SpotpickLeaseEngine.observe/renew", () => {
  it("observe returns unknown (not a throw) for an unknown provider", async () => {
    const engine = new SpotpickLeaseEngine(registryWith());
    const res = await engine.observe(makeLease({ provider: "ghost" }));
    expect(res.status).toBe("unknown");
    expect(res.observed_at).toBeTruthy();
  });

  it("observe passes through provider state", async () => {
    const provider = new FakeProvider({ name: "fake" });
    const engine = new SpotpickLeaseEngine(registryWith(provider));
    const acq = await engine.acquire(makeLease(), makeSpec());
    const obs = await engine.observe(makeLease({ resource_id: acq.resource_id! }));
    expect(obs.status).toBe("running");
  });

  it("renew maps not_found and generic errors", async () => {
    const notFound = stubProvider("nf", { renew: async () => { throw new EcfError("not_found", "gone"); } });
    const broken = stubProvider("brk", { renew: async () => { throw new Error("net"); } });
    const engine = new SpotpickLeaseEngine(registryWith(notFound, broken));
    expect((await engine.renew(makeLease({ provider: "nf" }), "2999-01-01T00:00:00Z")).status).toBe("not_found");
    expect((await engine.renew(makeLease({ provider: "brk" }), "2999-01-01T00:00:00Z")).status).toBe("failed");
    expect((await engine.renew(makeLease({ provider: "ghost" }), "2999-01-01T00:00:00Z")).status).toBe("failed");
  });
});
