/**
 * AgentIdentityService (#847 P1-B) tests: the pinned-cert PKCS#7 verifier is
 * exercised against REAL signatures produced by a test-local RSA signer in
 * the exact provider shape (document + `,"audience":"<nonce>"}` detached
 * content, bare-base64 or CERTIFICATE-armored transport, with AND without
 * signedAttrs), then the service gates: one-time challenge, expiry, lease
 * binding, provider allowlists, epoch-fenced token minting, and every
 * negative path (replay, foreign cert, tampered document, wrong audience,
 * unbound instance).
 */
import { createHash, createSign, generateKeyPairSync, createPublicKey } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signAgentToken, verifyAgentToken } from "@ecf/contracts";
import { AgentIdentityService, isPinnedMcpImageIdentity, verifyInstanceIdentitySignature } from "../src/agent-identity.ts";
import type { AgentIdentityLeasePort } from "../src/agent-identity.ts";
import type { LeaseRecord } from "../src/store/records.ts";

// ---------------------------------------------------------------------------
// Minimal DER encoder + provider-shaped PKCS#7 signer (test fixture)
// ---------------------------------------------------------------------------

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  let len: Buffer;
  if (body.length < 0x80) len = Buffer.from([body.length]);
  else {
    const bytes: number[] = [];
    let n = body.length;
    while (n > 0) {
      bytes.unshift(n & 0xff);
      n = Math.floor(n / 256);
    }
    len = Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), len, body]);
}
const derOid = (dotted: string): Buffer => {
  const arcs = dotted.split(".").map(Number);
  const first = arcs[0];
  const second = arcs[1];
  if (first === undefined || second === undefined) throw new Error("fixture OID too short");
  const bytes: number[] = [first * 40 + second];
  for (let i = 2; i < arcs.length; i += 1) {
    let v = arcs[i] ?? 0;
    const stack: number[] = [v & 0x7f];
    v = Math.floor(v / 128);
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    bytes.push(...stack);
  }
  return der(0x06, Buffer.from(bytes));
};
const derNull = () => der(0x05, Buffer.alloc(0));
function derSetOf(...parts: Buffer[]): Buffer {
  return der(0x31, ...parts);
}
function derSeq(...parts: Buffer[]): Buffer {
  return der(0x30, ...parts);
}
const derOctet = (b: Buffer) => der(0x04, b);

const OID_SHA256 = "2.16.840.1.101.3.4.2.1";
const OID_RSA = "1.2.840.113549.1.1.1";
const OID_DATA = "1.2.840.113549.1.7.1";
const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";
const OID_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const OID_CONTENT_TYPE = "1.2.840.113549.1.9.3";

/** One pinned "official" signing identity for the whole suite. */
const official = generateKeyPairSync("rsa", { modulusLength: 2048 });
type RsaKeyPair = { publicKey: KeyObject; privateKey: KeyObject };
const officialSpki = official.publicKey.export({ type: "spki", format: "der" }) as Buffer;
const officialPem = `-----BEGIN CERTIFICATE-----\n${officialSpki.toString("base64").replace(/(.{64})/g, "$1\n").trim()}\n-----END CERTIFICATE-----\n`;

/**
 * The fixture "certificate" DER is the signer SPKI itself (the verifier pins
 * the exact DER bytes and extracts the public key, so SPKI-as-cert keeps the
 * fixture deterministic without a real X.509 issuer).
 */
const certDer = officialSpki;

/**
 * Produce the provider-shaped detached PKCS#7 for content, signed by key.
 * withSignedAttrs mirrors openssl smime -sign default; direct mirrors -noattr.
 */
function signPkcs7(
  content: Buffer,
  key: KeyObject,
  withSignedAttrs: boolean,
  signerSpki: Buffer = officialSpki,
  detached = false,
): string {
  let signature: Buffer;
  let signedAttrsEncoded: Buffer | null = null;
  if (withSignedAttrs) {
    const digest = createHash("sha256").update(content).digest();
    const attrs = derSetOf(
      derSeq(derOid(OID_CONTENT_TYPE), derSetOf(derOid(OID_DATA))),
      derSeq(derOid(OID_MESSAGE_DIGEST), derSetOf(derOctet(digest))),
    );
    // The signature covers the SET OF (0x31) DER form; the SignerInfo carries
    // the same bytes under the [0] IMPLICIT context tag the parser re-tags.
    const attrs31 = Buffer.concat([Buffer.from([0x31]), attrs.subarray(1)]);
    const s2 = createSign("sha256");
    s2.update(attrs31);
    signature = s2.sign(key);
    signedAttrsEncoded = Buffer.concat([Buffer.from([0xa0]), attrs.subarray(1)]);
  } else {
    const signer = createSign("sha256");
    signer.update(content);
    signature = signer.sign(key);
  }
  const digestAlgo = derSeq(derOid(OID_SHA256), derNull());
  // DETACHED transport (the provider's real shape): no embedded content.
  const encap = detached
    ? derSeq(derOid(OID_DATA))
    : derSeq(derOid(OID_DATA), der(0xa0, derOctet(content)));
  const signerInfoFields: Buffer[] = [
    der(0x02, Buffer.from([1])), // version
    derSeq(derSeq(derOid("2.5.4.6"), der(0x13, Buffer.from("Unknown"))), der(0x02, Buffer.from([1]))), // issuer+serial
    digestAlgo,
    ...(signedAttrsEncoded != null ? [signedAttrsEncoded] : []),
    derSeq(derOid(OID_RSA), derNull()),
    derOctet(signature),
  ];
  const signedData = derSeq(
    der(0x02, Buffer.from([1])), // version
    derSetOf(digestAlgo),
    encap,
    der(0xa0, signerSpki), // certificates [0] IMPLICIT (the signer's own DER)
    derSetOf(derSeq(...signerInfoFields)),
  );
  const contentInfo = derSeq(derOid(OID_SIGNED_DATA), der(0xa0, signedData));
  return contentInfo.toString("base64");
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DOCUMENT = JSON.stringify({
  "zone-id": "cn-hangzhou-h",
  "serial-number": "es4test",
  "instance-id": "i-identity-1",
  "region-id": "cn-hangzhou",
  "private-ipv4": "172.30.0.21",
  "owner-account-id": "1234567890",
  "mac": "00:11:22:33:44:55",
  "image-id": "m-ubuntu-deb-r1",
  "instance-type": "ecs.e-c1m1.large",
});

function leasePort(resourceId: string | null, epochOrGetter: number | (() => number) = 3): AgentIdentityLeasePort {
  const record = {} as unknown as LeaseRecord;
  const refresh = () => {
    const epoch = typeof epochOrGetter === "function" ? epochOrGetter() : epochOrGetter;
    Object.assign(record, { lease_id: "lease-identity-1", resource_id: resourceId, state: "Active", epoch });
  };
  return {
    listLeases: (filter?: { states?: readonly string[] }) => {
      refresh();
      return filter?.states && !filter.states.includes("Active") ? [] : [record];
    },
  };
}

const SECRET = "test-agent-secret";

function makeService(port: AgentIdentityLeasePort, over: Partial<ConstructorParameters<typeof AgentIdentityService>[0]["config"]> = {}) {
  let nowMs = Date.parse("2026-11-10T12:00:00Z");
  const service = new AgentIdentityService({
    leases: port,
    clock: () => new Date(nowMs).toISOString(),
    config: { pinnedCertificatePem: officialPem, challengeTtlSeconds: 60, ...over },
    issueToken: (agentId, leaseId, epoch) => signAgentToken({ agent_id: agentId, lease_id: leaseId, epoch }, SECRET),
  });
  return {
    service,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

/** Sign with an arbitrary key pair: the PKCS7 embeds THAT signer's SPKI. */
function signWithKey(pair: RsaKeyPair, nonce: string): string {
  const spki = pair.publicKey.export({ type: "spki", format: "der" }) as Buffer;
  return signPkcs7(Buffer.from(foldAudience(DOCUMENT, nonce)), pair.privateKey, true, spki);
}

/** Byte-exact provider folding: strip the trailing '}' and insert the
 * audience as the last JSON field (E3-captured real artifact shape). */
function foldAudience(doc: string, nonce: string): string {
  const body = doc.endsWith("\n") ? doc.slice(0, -1) : doc;
  return body.endsWith("}") ? `${body.slice(0, -1)},"audience":"${nonce}"}` : `${body},"audience":"${nonce}"}`;
}
const signFor = (nonce: string, doc: string = DOCUMENT, withAttrs = true, key = official.privateKey) =>
  signPkcs7(Buffer.from(foldAudience(doc, nonce)), key, withAttrs);
const signDetached = (nonce: string) =>
  signPkcs7(Buffer.from(foldAudience(DOCUMENT, nonce)), official.privateKey, true, officialSpki, true);

// ---------------------------------------------------------------------------
// Verifier unit tests
// ---------------------------------------------------------------------------

describe("verifyInstanceIdentitySignature (#847 P1-B)", () => {
  it("accepts the E3-captured real shape: document WITH trailing newline, audience folded as last field", () => {
    const withNewline = DOCUMENT + "\n";
    const signature = signFor("nonce-real", withNewline);
    expect(
      verifyInstanceIdentitySignature({ signature, documentText: withNewline, audience: "nonce-real", pinnedCertificatePem: officialPem }),
    ).toEqual({ ok: true });
  });

  it("accepts a provider-shaped signature with signedAttrs (openssl default)", () => {
    const signature = signFor("nonce-1");
    expect(
      verifyInstanceIdentitySignature({ signature, documentText: DOCUMENT, audience: "nonce-1", pinnedCertificatePem: officialPem }),
    ).toEqual({ ok: true });
  });

  it("accepts a direct (no-attrs) signature and CERTIFICATE-armored transport", () => {
    const direct = signFor("nonce-2", DOCUMENT, false);
    const armored = `-----BEGIN CERTIFICATE-----\n${direct.replace(/(.{64})/g, "$1\n")}\n-----END CERTIFICATE-----\n`;
    expect(
      verifyInstanceIdentitySignature({ signature: armored, documentText: DOCUMENT, audience: "nonce-2", pinnedCertificatePem: officialPem }),
    ).toEqual({ ok: true });
  });

  it("accepts the DETACHED provider transport (no embedded content; messageDigest binds)", () => {
    const signature = signDetached("nonce-d1");
    expect(
      verifyInstanceIdentitySignature({ signature, documentText: DOCUMENT, audience: "nonce-d1", pinnedCertificatePem: officialPem }),
    ).toEqual({ ok: true });
  });

  it("rejects a detached signature whose audience/document does not match the messageDigest", () => {
    const signature = signDetached("nonce-d2");
    expect(() =>
      verifyInstanceIdentitySignature({ signature, documentText: DOCUMENT, audience: "wrong", pinnedCertificatePem: officialPem }),
    ).toThrow(/messageDigest/);
    const tampered = DOCUMENT.replace("es4test", "es4evil");
    expect(() =>
      verifyInstanceIdentitySignature({ signature, documentText: tampered, audience: "nonce-d2", pinnedCertificatePem: officialPem }),
    ).toThrow(/messageDigest/);
  });

  it("rejects a wrong audience (content binds the nonce)", () => {
    const signature = signFor("nonce-3");
    expect(() =>
      verifyInstanceIdentitySignature({ signature, documentText: DOCUMENT, audience: "other", pinnedCertificatePem: officialPem }),
    ).toThrow(/document\+audience/);
  });

  it("rejects a tampered document", () => {
    const signature = signFor("nonce-4");
    expect(() =>
      verifyInstanceIdentitySignature({ signature, documentText: DOCUMENT.replace("es4test", "es4evil"), audience: "nonce-4", pinnedCertificatePem: officialPem }),
    ).toThrow(/document\+audience/);
  });

  it("rejects a foreign signer certificate (pinned-cert fingerprint equality)", () => {
    const foreign = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const signature = signWithKey(foreign, "nonce-5");
    expect(() =>
      verifyInstanceIdentitySignature({ signature, documentText: DOCUMENT, audience: "nonce-5", pinnedCertificatePem: officialPem }),
    ).toThrow(/pinned official certificate/);
  });

  it("rejects garbage that is not a PKCS#7 structure", () => {
    expect(() =>
      verifyInstanceIdentitySignature({ signature: Buffer.from("not-pkcs7").toString("base64"), documentText: DOCUMENT, audience: "x", pinnedCertificatePem: officialPem }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Service gates
// ---------------------------------------------------------------------------

describe("AgentIdentityService (#847 P1-B)", () => {
  it("round-trips attestation to an epoch-fenced gateway token for the bound lease", () => {
    const { service } = makeService(leasePort("i-identity-1", 3));
    const { audience } = service.createChallenge({ instance_id: "i-identity-1" });
    const result = service.attest({
      instance_id: "i-identity-1",
      document: DOCUMENT,
      signature: signFor(audience),
      audience,
    });
    expect(result.agent_id).toBe("iid-i-identity-1");
    expect(result.lease_id).toBe("lease-identity-1");
    expect(result.epoch).toBe(3);
    // The minted token is a REAL gateway token: HMAC-verifiable, epoch-fenced.
    expect(verifyAgentToken(result.agent_token, SECRET)).toEqual({
      agent_id: "iid-i-identity-1",
      lease_id: "lease-identity-1",
      epoch: 3,
    });
  });

  it("refuses a challenge for an instance with no bound lease (before any nonce exists)", () => {
    const { service } = makeService(leasePort("i-other"));
    expect(() => service.createChallenge({ instance_id: "i-identity-1" })).toThrow(/not bound to exactly one active lease/);
  });

  it("consumes the challenge on use — replay fails closed", () => {
    const { service } = makeService(leasePort("i-identity-1"));
    const { audience } = service.createChallenge({ instance_id: "i-identity-1" });
    const input = { instance_id: "i-identity-1", document: DOCUMENT, signature: signFor(audience), audience };
    expect(service.attest(input).agent_id).toBe("iid-i-identity-1");
    expect(() => service.attest(input)).toThrow(/no live challenge/);
  });

  it("rejects an expired challenge", () => {
    const { service, advance } = makeService(leasePort("i-identity-1"));
    const { audience } = service.createChallenge({ instance_id: "i-identity-1" });
    advance(61_000);
    expect(() =>
      service.attest({ instance_id: "i-identity-1", document: DOCUMENT, signature: signFor(audience), audience }),
    ).toThrow(/expired/);
  });

  it("rejects a document whose instance-id does not match the challenge", () => {
    const { service } = makeService(leasePort("i-identity-1"));
    const { audience } = service.createChallenge({ instance_id: "i-identity-1" });
    const foreignDoc = DOCUMENT.replace("i-identity-1", "i-someone-else");
    expect(() =>
      service.attest({ instance_id: "i-identity-1", document: foreignDoc, signature: signFor(audience, foreignDoc), audience }),
    ).toThrow(/instance-id does not match/);
  });

  it("enforces provider allowlists (account / region / zone / image)", () => {
    const { service } = makeService(leasePort("i-identity-1"), {
      allowedOwnerAccountIds: ["9999999999"],
      allowedRegions: ["cn-hangzhou"],
      allowedZones: ["cn-hangzhou-a"],
      allowedImageIds: ["m-ubuntu-deb-r1"],
    });
    const { audience } = service.createChallenge({ instance_id: "i-identity-1" });
    expect(() =>
      service.attest({ instance_id: "i-identity-1", document: DOCUMENT, signature: signFor(audience), audience }),
    ).toThrow(/owner-account-id.*outside the pinned deployment scope/);
  });

  it("accepts the same document when every allowlist matches", () => {
    const { service } = makeService(leasePort("i-identity-1"), {
      allowedOwnerAccountIds: ["1234567890"],
      allowedRegions: ["cn-hangzhou"],
      allowedZones: ["cn-hangzhou-h"],
      allowedImageIds: ["m-ubuntu-deb-r1"],
    });
    const { audience } = service.createChallenge({ instance_id: "i-identity-1" });
    expect(
      service.attest({ instance_id: "i-identity-1", document: DOCUMENT, signature: signFor(audience), audience }).epoch,
    ).toBe(3);
  });

  it("R7: admits a signed MCP quarantine image pinned by the CP lease despite static base-image allowlist", () => {
    const doc = JSON.stringify({ ...JSON.parse(DOCUMENT), "image-id": "m-candidate-1" });
    const pinned = {
      lease_id: "lease-mcp-q1", resource_id: "i-identity-1", state: "Bound",
      epoch: 3, provider: "aliyun", purpose: "mcp-image-qualification",
      region: "cn-hangzhou", zone: "cn-hangzhou-h", resource_class: "elastic",
      node_image: { revision_id: "mcp-quarantine-" + "a".repeat(24), provider_image_id: "m-candidate-1" },
    } as LeaseRecord;
    const port: AgentIdentityLeasePort = { listLeases: () => [pinned] };
    const { service } = makeService(port, {
      allowedOwnerAccountIds: ["1234567890"],
      allowedRegions: ["cn-hangzhou"], allowedZones: ["cn-hangzhou-h"],
      allowedImageIds: ["m-base-old"],
    });
    const { audience } = service.createChallenge({ instance_id: "i-identity-1" });
    const result = service.attest({
      instance_id: "i-identity-1", document: doc, signature: signFor(audience, doc), audience,
    });
    expect(result.lease_id).toBe(pinned.lease_id);
    expect(result.epoch).toBe(3);
    expect(isPinnedMcpImageIdentity(pinned, JSON.parse(doc))).toBe(true);
  });

  it("R7: admits a signed published MCP worker image pinned by its CP lease", () => {
    const doc = JSON.stringify({ ...JSON.parse(DOCUMENT), "image-id": "m-ready-1" });
    const pinned = {
      lease_id: "lease-mcp-worker", resource_id: "i-identity-1", state: "Active",
      epoch: 3, provider: "aliyun", purpose: "worker",
      region: "cn-hangzhou", zone: "cn-hangzhou-h", resource_class: "elastic",
      node_image: { revision_id: "mcp-" + "b".repeat(24), provider_image_id: "m-ready-1" },
    } as LeaseRecord;
    const { service } = makeService({ listLeases: () => [pinned] }, {
      allowedOwnerAccountIds: ["1234567890"],
      allowedRegions: ["cn-hangzhou"], allowedZones: ["cn-hangzhou-h"],
      allowedImageIds: ["m-base-old"],
    });
    const { audience } = service.createChallenge({ instance_id: "i-identity-1" });
    expect(service.attest({
      instance_id: "i-identity-1", document: doc, signature: signFor(audience, doc), audience,
    }).lease_id).toBe(pinned.lease_id);
  });

  it("R7: never weakens ordinary image allowlists, foreign provider, mismatched image/region or purpose", () => {
    const doc = JSON.parse(DOCUMENT);
    const lease = {
      lease_id: "lease-candidate", resource_id: "i-identity-1", state: "Active",
      epoch: 3, provider: "aliyun", purpose: "mcp-image-qualification",
      region: "cn-hangzhou", zone: "cn-hangzhou-h", resource_class: "elastic",
      node_image: { revision_id: "mcp-quarantine-" + "a".repeat(24), provider_image_id: doc["image-id"] },
    } as LeaseRecord;
    expect(isPinnedMcpImageIdentity(lease, doc)).toBe(true);
    const failures: Array<Partial<LeaseRecord>> = [
      { purpose: "job" }, { provider: "tencent" }, { resource_class: "fixed_pool" },
      { state: "Released" }, { region: "cn-other" }, { zone: "cn-other-a" },
      { resource_id: "i-foreign" },
      { node_image: { revision_id: "fake-revision", provider_image_id: doc["image-id"] } },
      { node_image: { revision_id: "mcp-quarantine-" + "a".repeat(24), provider_image_id: "m-other" } },
    ];
    for (const patch of failures) {
      expect(isPinnedMcpImageIdentity({ ...lease, ...patch }, doc)).toBe(false);
    }
    const staticOnly = { ...lease, purpose: "worker" };
    expect(isPinnedMcpImageIdentity(staticOnly, doc)).toBe(false);
    // Even with the exact custom lease-image match, the *other* static
    // account/region/zone pins are still enforced on the signed document.
    const { service } = makeService({ listLeases: () => [lease] }, {
      allowedOwnerAccountIds: ["foreign-account"], allowedImageIds: ["old-image"],
    });
    const { audience } = service.createChallenge({ instance_id: "i-identity-1" });
    expect(() => service.attest({
      instance_id: "i-identity-1", document: DOCUMENT, signature: signFor(audience), audience,
    })).toThrow(/owner-account-id.*outside the pinned deployment scope/);
  });

  it("re-attestation after an epoch roll mints the NEW epoch — old tokens are fenced by the gateway", () => {
    let epoch = 3;
    const { service } = makeService(leasePort("i-identity-1", () => epoch));
    const first = service.createChallenge({ instance_id: "i-identity-1" });
    const token1 = service.attest({ instance_id: "i-identity-1", document: DOCUMENT, signature: signFor(first.audience), audience: first.audience });
    expect(token1.epoch).toBe(3);
    epoch = 4; // release/sweeper rolled the lease epoch under the same id
    const second = service.createChallenge({ instance_id: "i-identity-1" });
    const token2 = service.attest({ instance_id: "i-identity-1", document: DOCUMENT, signature: signFor(second.audience), audience: second.audience });
    expect(token2.epoch).toBe(4);
    expect(verifyAgentToken(token2.agent_token, SECRET)?.epoch).toBe(4);
  });

  it("keeps at most one live challenge per instance (rate bound, replace semantics)", () => {
    const { service } = makeService(leasePort("i-identity-1"));
    const first = service.createChallenge({ instance_id: "i-identity-1" });
    // a second challenge is refused while the first is live (default max 1)
    expect(() => service.createChallenge({ instance_id: "i-identity-1" })).toThrow(/challenge rate exceeded/);
    expect(first.audience).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  });

  it("fail-closes the constructor on a broken certificate pin", () => {
    expect(() =>
      new AgentIdentityService({
        leases: leasePort("i-identity-1"),
        config: { pinnedCertificatePem: "not a pem" },
        issueToken: () => "x",
      }),
    ).toThrow();
  });
});

// The pinned public key must be the verifier's trust root — sanity for the
// fixture itself (the pinned PEM carries the signer's SPKI DER).
describe("fixture sanity (#847 P1-B)", () => {
  it("pinned PEM body is the signer SPKI and parses as a public key", () => {
    const pem = official.publicKey.export({ type: "spki", format: "pem" }) as string;
    const key = createPublicKey(pem);
    expect(key.export({ type: "spki", format: "der" })).toEqual(officialSpki);
    expect(officialPem).toContain(officialSpki.toString("base64").slice(0, 64));
  });
});
