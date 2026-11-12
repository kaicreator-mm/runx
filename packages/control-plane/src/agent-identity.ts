/**
 * AgentIdentityService (#847 P1-B) — guest-owned heartbeat trust bootstrapping.
 *
 * A Cell worker proves its cloud origin with the provider-signed ECS instance
 * identity (IMDS `latest/dynamic/instance-identity/document` +
 * `pkcs7?audience=<one-time CP nonce>`); the CP verifies the PKCS#7 detached
 * signature against the PINNED official Alibaba certificate (never a
 * self-attested or chain-fetched cert, never `-noverify`-style leniency),
 * checks the audience challenge, binds the identity to the ONE lease the CP
 * itself created for that instance (persisted instance-id ↔ lease + epoch)
 * and returns the SAME epoch-fenced HMAC agent token the AgentGateway
 * authenticates. The guest keeps the token on local tmpfs (0600); nothing
 * secret is ever written to the shared NFS, the image, logs or GitHub.
 *
 * Revocation is the existing epoch fence: release/sweeper rolls the lease
 * epoch and every minted token instantly fails `epoch_ok`.
 *
 * Pure verification — no provider/cloud I/O, no clock reads beyond the
 * injected Clock, no persistence (challenges are process-local, single-use).
 */
import { createHash, createPublicKey, timingSafeEqual, verify as cryptoVerify, randomBytes, X509Certificate } from "node:crypto";
import { EcfError } from "@ecf/contracts";
import type { LeaseRecord } from "./store/records.ts";
import type { Clock } from "./config.ts";
import { defaultClock } from "./config.ts";

/**
 * Structural lease readback the identity service binds at attestation time
 * (implemented in-process by the CP Store; tests inject fakes). Authority
 * never flows from callers.
 */
export interface AgentIdentityLeasePort {
  listLeases(filter?: { state?: string; states?: readonly string[]; tenant?: string; purpose?: string }): LeaseRecord[];
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Pinned trust + optional provider-scope allowlists (absent = unconstrained). */
export interface AgentIdentityConfig {
  /**
   * The official Alibaba instance-identity certificate (PEM), pinned from the
   * provider's published documentation. A signature from ANY other cert is
   * refused — the pinned fingerprint is the whole chain story.
   */
  pinnedCertificatePem: string;
  /** Allowed owner account ids (identity `owner-account-id`). */
  allowedOwnerAccountIds?: string[];
  /** Allowed region ids (identity `region-id`). */
  allowedRegions?: string[];
  /** Allowed zone ids (identity `zone-id`). */
  allowedZones?: string[];
  /** Allowed image ids (identity `image-id`). */
  allowedImageIds?: string[];
  /** One-time challenge lifetime in seconds (default 60). */
  challengeTtlSeconds?: number;
  /** Max live challenges per instance id (default 1 — a fresh challenge replaces the old). */
  maxChallengesPerInstance?: number;
}

// ---------------------------------------------------------------------------
// Minimal DER (ASN.1) reader — enough for PKCS#7 SignedData
// ---------------------------------------------------------------------------

interface DerTlv {
  tag: number;
  constructed: boolean;
  /** Content octets (header stripped). */
  value: Buffer;
  /** Total bytes consumed (header + content). */
  length: number;
}

function readDer(buf: Buffer, offset: number): DerTlv {
  const tag = buf[offset];
  const firstLen = buf[offset + 1];
  if (tag === undefined || firstLen === undefined || offset + 2 > buf.length) {
    throw new Error("DER: truncated header");
  }
  if ((tag & 0x1f) === 0x1f) throw new Error("DER: multi-byte tags unsupported");
  let headerLen = 2;
  let len: number = firstLen;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || offset + 2 + n > buf.length) throw new Error("DER: unsupported length");
    len = 0;
    for (let i = 0; i < n; i += 1) {
      const b = buf[offset + 2 + i];
      if (b === undefined) throw new Error("DER: truncated length");
      len = len * 256 + b;
    }
    headerLen = 2 + n;
  }
  if (len < 0 || offset + headerLen + len > buf.length) throw new Error("DER: length overruns buffer");
  return {
    tag,
    constructed: (tag & 0x20) !== 0,
    value: buf.subarray(offset + headerLen, offset + headerLen + len),
    length: headerLen + len,
  };
}

/** Strict-index guard: every structured access fails closed, never undefined. */
function req<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}

function derChildren(seq: DerTlv): DerTlv[] {
  const out: DerTlv[] = [];
  let at = 0;
  while (at < seq.value.length) {
    const tlv = readDer(seq.value, at);
    out.push(tlv);
    at += tlv.length;
  }
  return out;
}

/** OID encoder/decoder bytes → dotted string (decode only; decodeBuffer covers both directions). */
function decodeOid(value: Buffer): string {
  if (value.length === 0) throw new Error("DER: empty OID");
  const parts: number[] = [];
  const first = value[0];
  if (first === undefined) throw new Error("DER: empty OID");
  if (first < 80) {
    parts.push(Math.floor(first / 40), first % 40);
  } else {
    parts.push(2, first - 80);
  }
  let acc = 0;
  for (let i = 1; i < value.length; i += 1) {
    const b = value[i];
    if (b === undefined) throw new Error("DER: truncated OID");
    acc = acc * 128 + (b & 0x7f);
    if ((b & 0x80) === 0) {
      parts.push(acc);
      acc = 0;
    }
  }
  return parts.join(".");
}

const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";
const OID_DATA = "1.2.840.113549.1.7.1";
const OID_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const OID_RSA_ENCRYPTION = "1.2.840.113549.1.1.1";
/** The RSA PKCS#1 v1.5 signature family (bare + digest-qualified forms). */
const OID_RSA_SIGNATURE_FAMILY: ReadonlySet<string> = new Set([
  "1.2.840.113549.1.1.1", // rsaEncryption
  "1.2.840.113549.1.1.11", // sha256WithRSAEncryption
  "1.2.840.113549.1.1.12", // sha384WithRSAEncryption
  "1.2.840.113549.1.1.13", // sha512WithRSAEncryption
]);
const DIGEST_BY_OID: Record<string, string> = {
  "2.16.840.1.101.3.4.2.1": "sha256",
  "2.16.840.1.101.3.4.2.2": "sha384",
  "2.16.840.1.101.3.4.2.3": "sha512",
  "1.3.14.3.2.26": "sha1", // recognized for verification only; never negotiated
};

// ---------------------------------------------------------------------------
// PKCS#7 SignedData verification (pinned-cert, audience-bound)
// ---------------------------------------------------------------------------

export interface ParsedInstanceIdentitySignature {
  /** The signed content bytes (document text + audience suffix). */
  content: Buffer;
  /** sha256 of the signer certificate DER (the pinned-cert identity check). */
  signerCertSha256: string;
  /** Digest algorithm node name. */
  digest: string;
  /** True when signerInfo carries signedAttrs (messageDigest covered). */
  hasSignedAttrs: boolean;
}

/**
 * Parse a PKCS#7 detached signature exactly as the provider ships it (bare
 * base64 DER, optionally wrapped in misleading CERTIFICATE PEM armor).
 * Structural only — cryptographic verification happens in
 * `verifyInstanceIdentitySignature`.
 */
export function parseInstanceIdentitySignature(input: string): ParsedInstanceIdentitySignature {
  let der: Buffer;
  const trimmed = input.trim();
  if (trimmed.startsWith("-----BEGIN")) {
    const body = trimmed.replace(/-----(BEGIN|END)[^-]*-----/g, "").replace(/\s+/g, "");
    der = Buffer.from(body, "base64");
  } else {
    der = Buffer.from(trimmed.replace(/\s+/g, ""), "base64");
  }
  const contentInfo = readDer(der, 0);
  if (contentInfo.tag !== 0x30) throw new Error("pkcs7: expected ContentInfo SEQUENCE");
  const ciFields = derChildren(contentInfo);
  const ciOid = ciFields.length >= 1 ? ciFields[0] : undefined;
  if (ciFields.length < 2 || ciOid === undefined || ciOid.tag !== 0x06 || decodeOid(ciOid.value) !== OID_SIGNED_DATA) {
    throw new Error("pkcs7: not a signedData ContentInfo");
  }
  const ciSigned = req(ciFields[1], "pkcs7: missing signedData");
  if (ciSigned.tag !== 0xa0) throw new Error("pkcs7: signedData must be [0] EXPLICIT");
  const signedData = readDer(ciSigned.value, 0);
  if (signedData.tag !== 0x30) throw new Error("pkcs7: expected SignedData SEQUENCE");
  const fields = derChildren(signedData);
  if (fields.length < 4) throw new Error("pkcs7: SignedData too short");
  // fields: version INTEGER, digestAlgorithms SET, encapContentInfo SEQUENCE, [0] certs, ... signerInfos SET
  const encap = req(fields[2], "pkcs7: missing encapContentInfo");
  if (encap.tag !== 0x30) throw new Error("pkcs7: expected encapContentInfo SEQUENCE");
  const encapFields = derChildren(encap);
  const encapOid = req(encapFields[0], "pkcs7: missing encap contentType");
  if (encapOid.tag !== 0x06 || decodeOid(encapOid.value) !== OID_DATA) {
    throw new Error("pkcs7: encapContentInfo must carry data content");
  }
  let content: Buffer | null = null;
  const encapContent = encapFields[1];
  if (encapContent != null && encapContent.tag === 0xa0) {
    const octets = readDer(encapContent.value, 0);
    if (octets.tag !== 0x04) throw new Error("pkcs7: content must be an OCTET STRING");
    content = octets.value;
  }
  // SignedData carries two SETs (digestAlgorithms first, signerInfos last).
  const signerInfosField = fields.filter((f) => f.tag === 0x31).at(-1);
  if (signerInfosField == null) throw new Error("pkcs7: missing signerInfos SET");
  const signerInfos = derChildren(signerInfosField);
  if (signerInfos.length !== 1) {
    throw new Error(`pkcs7: expected exactly one signerInfo (got ${signerInfos.length})`);
  }
  const siFields = derChildren(req(signerInfos[0], "pkcs7: empty signerInfos"));
  if (siFields.length < 5) throw new Error("pkcs7: signerInfo too short");
  const digestAlgoField = siFields.find((f) => f.tag === 0x30 && f.value.length > 0 && f.value[0] === 0x06);
  if (digestAlgoField == null) throw new Error("pkcs7: signerInfo digestAlgorithm missing");
  const digestOid = decodeOid(req(derChildren(digestAlgoField)[0], "pkcs7: digestAlgorithm without OID").value);
  const digest = DIGEST_BY_OID[digestOid];
  if (digest == null) throw new Error(`pkcs7: unsupported digest OID ${digestOid}`);
  // sid and the two AlgorithmIdentifiers are all SEQUENCEs; the signature
  // algorithm is the LAST one.
  const sigAlgoField = siFields.filter((f) => f.tag === 0x30).at(-1);
  if (sigAlgoField == null) throw new Error("pkcs7: signatureAlgorithm missing");
  const sigOid = decodeOid(req(derChildren(sigAlgoField)[0], "pkcs7: signatureAlgorithm without OID").value);
  if (!OID_RSA_SIGNATURE_FAMILY.has(sigOid)) throw new Error(`pkcs7: unsupported signature algorithm ${sigOid}`);
  const signatureField = siFields.find((f) => f.tag === 0x04);
  if (signatureField == null) throw new Error("pkcs7: signature OCTET STRING missing");
  const signature = signatureField.value;
  const signedAttrsField = siFields.find((f) => f.tag === 0xa0);
  let signedAttrs: DerTlv | null = null;
  let messageDigest: Buffer | null = null;
  if (signedAttrsField != null) {
    signedAttrs = {
      tag: 0xa0,
      constructed: true,
      value: signedAttrsField.value,
      length: signedAttrsField.length,
    };
    for (const attr of derChildren(signedAttrsField)) {
      if (attr.tag !== 0x30) continue;
      const attrFields = derChildren(attr);
      const attrOid = attrFields[0];
      if (attrFields.length >= 2 && attrOid !== undefined && attrOid.tag === 0x06 && decodeOid(attrOid.value) === OID_MESSAGE_DIGEST) {
        const digestValue = derChildren(req(attrFields[1], "pkcs7: attr without value")).find((v) => v.tag === 0x04);
        if (digestValue != null) messageDigest = digestValue.value;
      }
    }
    if (messageDigest == null) throw new Error("pkcs7: signedAttrs without messageDigest");
  }
  if (content == null && signedAttrs == null) throw new Error("pkcs7: neither detached content nor signedAttrs present");
  // Certificates [0] IMPLICIT — find the cert that verifies (pinned check by caller);
  // return the FIRST certificate's DER fingerprint (the signer by construction).
  const certsField = fields.find((f) => f.tag === 0xa0 && f !== ciFields[1] && f !== signedAttrsField && fields.indexOf(f) === 3);
  let signerCertSha256 = "";
  if (certsField != null) {
    let at = 0;
    let firstCert: Buffer | null = null;
    while (at < certsField.value.length) {
      const tlv = readDer(certsField.value, at);
      if (tlv.tag === 0x30) {
        firstCert = certsField.value.subarray(at, at + tlv.length);
        break;
      }
      at += tlv.length;
    }
    if (firstCert != null) signerCertSha256 = createHash("sha256").update(firstCert).digest("hex");
  }
  if (signature.length === 0) throw new Error("pkcs7: empty signature");
  return {
    content: content ?? Buffer.alloc(0),
    signerCertSha256,
    digest,
    hasSignedAttrs: signedAttrs != null,
    ...(signedAttrs != null ? { _signedAttrs: signedAttrs.value, _messageDigest: messageDigest ?? Buffer.alloc(0), _signature: signature } : { _signature: signature }),
  } as ParsedInstanceIdentitySignature & { _signedAttrs?: Buffer; _messageDigest?: Buffer; _signature: Buffer };
}

/**
 * Full cryptographic verification of one instance-identity attestation.
 * Fail-closed at every hop: pinned-cert fingerprint equality (NOT chain
 * probing), exact content bytes (document + audience), RSA signature over
 * the content (or over the DER re-tagged signedAttrs with messageDigest
 * covering the content).
 */
export function verifyInstanceIdentitySignature(input: {
  signature: string;
  /** The exact bytes the guest received as the identity document text. */
  documentText: string;
  /** The exact audience nonce the CP issued for this challenge. */
  audience: string;
  pinnedCertificatePem: string;
}): { ok: true } {
  const parsed = parseInstanceIdentitySignature(input.signature);
  // Provider folding (official doc example `${document%?}` + `,"audience":"x"}`):
  // the audience is inserted as the LAST JSON FIELD — the document's own
  // trailing '}' (and any trailing newline before it) is replaced.
  const documentBody = input.documentText.trimEnd();
  const foldedDocument = documentBody.endsWith("}")
    ? `${documentBody.slice(0, -1)},"audience":"${input.audience}"}`
    : `${documentBody},"audience":"${input.audience}"}`;
  const expectedContent = Buffer.from(foldedDocument, "utf8");
  // The provider's document text ends with '}' and the audience is folded in
  // before it: {...,"audience":"<nonce>"}. Two equally valid transports:
  // ATTACHED (encapContentInfo carries the bytes — require exact equality)
  // and DETACHED (the provider's openssl -content form — the signedAttrs
  // messageDigest over the locally reconstructed bytes is the binding, which
  // the attrs branch below enforces cryptographically).
  if (parsed.content.length > 0) {
    const contentOk =
      parsed.content.length === expectedContent.length &&
      timingSafeEqual(parsed.content, expectedContent);
    if (!contentOk) throw new Error("pkcs7: signed content does not match document+audience");
  }
  if (parsed.content.length === 0 && !parsed.hasSignedAttrs) {
    throw new Error("pkcs7: detached signature without signedAttrs cannot bind the document");
  }
  const pinnedDer = pemToDer(input.pinnedCertificatePem);
  const pinnedFingerprint = createHash("sha256").update(pinnedDer).digest("hex");
  // Provider shape (E3-captured): the blob carries NO embedded certificates —
  // the official verification is `openssl smime -verify -certfile <pinned>`,
  // i.e. the PIN IS the signer certificate. Fingerprint equality is enforced
  // whenever the blob DOES embed a signer cert (self-consistency defense).
  if (parsed.signerCertSha256 !== "" && parsed.signerCertSha256 !== pinnedFingerprint) {
    throw new Error("pkcs7: signer certificate is not the pinned official certificate");
  }
  const key = publicKeyFromPinnedDer(pinnedDer);
  const extras = parsed as ParsedInstanceIdentitySignature & { _signedAttrs?: Buffer; _messageDigest?: Buffer; _signature: Buffer };
  const signature = extras._signature;
  if (parsed.hasSignedAttrs) {
    const messageDigest = extras._messageDigest ?? Buffer.alloc(0);
    const actualDigest = createHash(parsed.digest).update(expectedContent).digest();
    if (messageDigest.length !== actualDigest.length || !timingSafeEqual(messageDigest, actualDigest)) {
      throw new Error("pkcs7: signedAttrs messageDigest does not cover the document+audience bytes");
    }
    // signature is over DER(SET OF Attributes): re-tag the [0] IMPLICIT to 0x31.
    const attrDer = Buffer.concat([Buffer.from([0x31, ...lengthPrefix(extras._signedAttrs ?? Buffer.alloc(0))]), extras._signedAttrs ?? Buffer.alloc(0)]);
    if (!cryptoVerify(parsed.digest, attrDer, key, signature)) {
      throw new Error("pkcs7: RSA signature over signedAttrs invalid");
    }
  } else {
    if (!cryptoVerify(parsed.digest, expectedContent, key, signature)) {
      throw new Error("pkcs7: RSA signature over content invalid");
    }
  }
  return { ok: true };
}

function lengthPrefix(value: Buffer): number[] {
  if (value.length < 0x80) return [value.length];
  const bytes: number[] = [];
  let n = value.length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return [0x80 | bytes.length, ...bytes];
}

/**
 * The pinned material may be the publisher's certificate (X.509) or a bare
 * public key — accept both, fail closed on anything else.
 */
function publicKeyFromPinnedDer(der: Buffer): ReturnType<typeof createPublicKey> {
  try {
    return createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    try {
      return new X509Certificate(der).publicKey;
    } catch {
      throw new Error("pinned certificate does not carry a usable public key");
    }
  }
}

function pemToDer(pem: string): Buffer {
  if (!/-----BEGIN (?:CERTIFICATE|PUBLIC KEY)-----[\s\S]*-----END (?:CERTIFICATE|PUBLIC KEY)-----/.test(pem)) {
    throw new Error("pinned material must be a PEM CERTIFICATE/PUBLIC KEY block");
  }
  const body = pem.replace(/-----(BEGIN|END)[^-]*-----/g, "").replace(/\s+/g, "");
  const der = Buffer.from(body, "base64");
  if (der.length === 0) throw new Error("pinned certificate PEM is empty");
  return der;
}

// ---------------------------------------------------------------------------
// Identity document
// ---------------------------------------------------------------------------

export interface InstanceIdentityDocument {
  "owner-account-id"?: string;
  "instance-id"?: string;
  "region-id"?: string;
  "zone-id"?: string;
  "image-id"?: string;
  "instance-type"?: string;
  "private-ipv4"?: string;
  "serial-number"?: string;
  mac?: string;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface AgentIdentityDeps {
  leases: AgentIdentityLeasePort;
  clock?: Clock;
  config: AgentIdentityConfig;
  /** Token minting — the SAME HMAC + epoch fence the gateway authenticates. */
  issueToken: (agentId: string, leaseId: string, epoch: number) => string;
}

export interface IdentityChallenge {
  audience: string;
  expires_at: string;
}

export interface IdentityAttestationInput {
  instance_id: string;
  document: string;
  signature: string;
  audience: string;
}

export interface IdentityAttestationResult {
  agent_token: string;
  agent_id: string;
  lease_id: string;
  epoch: number;
}

interface ChallengeRecord {
  nonce: string;
  instanceId: string;
  expiresAtMs: number;
}

const CHALLENGE_TTL_SECONDS_DEFAULT = 60;
const AGENT_ID_PREFIX = "iid-";

/**
 * One-time challenges + provider-signed attestation verification. All state
 * is process-local by design: a CP restart simply forces guests to re-attest
 * (the nonce is single-use and the token is stateless HMAC).
 */
/**
 * MCP-generated image ids are not known when a static allowedImageIds list is
 * configured. Permit ONLY an exact provider-signed image id already pinned by
 * the canonical CP lease: the unregistered quarantine candidate or a worker
 * using a separately qualified/published MCP image. All other leases keep the
 * original static provider image allowlist; no caller authority is added.
 */
export function isPinnedMcpImageIdentity(
  lease: Pick<LeaseRecord,
    "resource_id" | "resource_class" | "state" | "provider" | "purpose" |
    "node_image" | "region" | "zone">,
  document: InstanceIdentityDocument,
): boolean {
  if (lease.state !== "Bound" && lease.state !== "Active") return false;
  if (lease.resource_class !== "elastic" || lease.provider !== "aliyun") return false;
  if (!lease.resource_id || lease.resource_id !== document["instance-id"] ||
      !lease.node_image?.provider_image_id || !document["image-id"] ||
      lease.node_image.provider_image_id !== document["image-id"]) return false;
  if (lease.region !== document["region-id"] ||
      (lease.zone != null && lease.zone !== document["zone-id"])) return false;
  const revision = lease.node_image.revision_id;
  if (lease.purpose === "mcp-image-qualification") {
    return /^mcp-quarantine-[0-9a-f]{24}$/.test(revision);
  }
  if (lease.purpose === "worker") {
    return /^mcp-[0-9a-f]{24}$/.test(revision);
  }
  return false;
}

export class AgentIdentityService {
  private readonly leases: AgentIdentityLeasePort;
  private readonly clock: Clock;
  private readonly config: AgentIdentityConfig;
  private readonly issueToken: AgentIdentityDeps["issueToken"];
  private readonly challenges = new Map<string, ChallengeRecord>();

  constructor(deps: AgentIdentityDeps) {
    this.leases = deps.leases;
    this.clock = deps.clock ?? defaultClock;
    this.config = deps.config;
    this.issueToken = deps.issueToken;
    pemToDer(deps.config.pinnedCertificatePem); // fail fast on a broken pin
  }

  /** Issue (or replace) the one-time challenge for one instance. */
  createChallenge(input: { instance_id: string }): IdentityChallenge {
    const instanceId = input.instance_id?.trim() ?? "";
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(instanceId)) {
      throw new EcfError("validation", "instance_id must match [A-Za-z0-9._-]");
    }
    // Only instances the CP itself bound to a lease may even start a challenge.
    this.requireLeaseForInstance(instanceId);
    const ttl = this.config.challengeTtlSeconds ?? CHALLENGE_TTL_SECONDS_DEFAULT;
    const max = this.config.maxChallengesPerInstance ?? 1;
    this.sweepExpired();
    if (this.countFor(instanceId) >= max) {
      throw new EcfError("conflict", "challenge rate exceeded for this instance — retry after the current one expires");
    }
    const nonce = randomBytes(32).toString("base64url");
    const nowMs = Date.parse(this.clock());
    this.challenges.set(`${instanceId}:${nonce}`, {
      nonce,
      instanceId,
      expiresAtMs: nowMs + ttl * 1000,
    });
    return { audience: nonce, expires_at: new Date(nowMs + ttl * 1000).toISOString() };
  }

  /**
   * Verify one attestation: challenge single-use + expiry, pinned-cert
   * signature over document+audience, document identity fields, provider
   * allowlists and the lease binding. Success returns the epoch-fenced
   * gateway token; the challenge is consumed even on failure (no oracle).
   */
  attest(input: IdentityAttestationInput): IdentityAttestationResult {
    const instanceId = input.instance_id?.trim() ?? "";
    const key = `${instanceId}:${input.audience ?? ""}`;
    const challenge = this.challenges.get(key);
    this.challenges.delete(key); // single-use, always
    if (challenge == null) {
      throw new EcfError("unauthorized", "no live challenge for this instance/audience (replayed, unknown or consumed)");
    }
    if (Date.parse(this.clock()) > challenge.expiresAtMs) {
      throw new EcfError("unauthorized", "challenge expired — request a fresh one");
    }
    if (input.document == null || input.document.trim() === "" || input.signature == null || input.signature.trim() === "") {
      throw new EcfError("validation", "attestation requires document and signature");
    }
    let verified: { ok: true };
    try {
      verified = verifyInstanceIdentitySignature({
        signature: input.signature,
        documentText: input.document,
        audience: challenge.nonce,
        pinnedCertificatePem: this.config.pinnedCertificatePem,
      });
    } catch (err) {
      throw new EcfError("unauthorized", `instance-identity signature verification failed: ${(err as Error).message}`);
    }
    if (!verified.ok) throw new EcfError("unauthorized", "instance-identity verification failed");

    let document: InstanceIdentityDocument;
    try {
      document = JSON.parse(input.document) as InstanceIdentityDocument;
    } catch {
      throw new EcfError("unauthorized", "identity document is not valid JSON");
    }
    if (document["instance-id"] !== instanceId) {
      throw new EcfError("unauthorized", "identity document instance-id does not match the challenged instance");
    }
    const deny = (field: string, value: string | undefined, allow?: string[]): void => {
      if (allow != null && allow.length > 0 && (value == null || !allow.includes(value))) {
        throw new EcfError("unauthorized", `identity ${field} is outside the pinned deployment scope`);
      }
    };
    deny("owner-account-id", document["owner-account-id"], this.config.allowedOwnerAccountIds);
    deny("region-id", document["region-id"], this.config.allowedRegions);
    deny("zone-id", document["zone-id"], this.config.allowedZones);

    const lease = this.requireLeaseForInstance(instanceId);
    // This is NOT an image-allowlist bypass for arbitrary managed instances:
    // only the CP-owned lease's exact candidate/READY image id, verified
    // against the provider-signed document, can cross the dynamic MCP seam.
    const allowedImages = this.config.allowedImageIds;
    if (allowedImages != null && allowedImages.length > 0 &&
        (document["image-id"] == null || !allowedImages.includes(document["image-id"])) &&
        !isPinnedMcpImageIdentity(lease, document)) {
      throw new EcfError("unauthorized", "identity image-id is outside the pinned deployment scope");
    }
    const agentId = `${AGENT_ID_PREFIX}${instanceId}`;
    return {
      agent_token: this.issueToken(agentId, lease.lease_id, lease.epoch),
      agent_id: agentId,
      lease_id: lease.lease_id,
      epoch: lease.epoch,
    };
  }

  /** The persisted CP lease for one provider instance (Bound/Active only). */
  private requireLeaseForInstance(instanceId: string): LeaseRecord {
    const bound = this.leases
      .listLeases({ states: ["Bound", "Active"] })
      .filter((lease) => lease.resource_id === instanceId);
    if (bound.length !== 1) {
      throw new EcfError("unauthorized", `instance ${instanceId} is not bound to exactly one active lease`);
    }
    return req(bound[0], "pkcs7: internal lease binding race");
  }

  private countFor(instanceId: string): number {
    let n = 0;
    for (const record of this.challenges.values()) if (record.instanceId === instanceId) n += 1;
    return n;
  }

  private sweepExpired(): void {
    const nowMs = Date.parse(this.clock());
    for (const [key, record] of this.challenges) {
      if (nowMs > record.expiresAtMs) this.challenges.delete(key);
    }
  }
}
